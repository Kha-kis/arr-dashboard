import { createHash, randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { FastifyBaseLogger, FastifyReply, FastifyRequest } from "fastify";
import type { ApiEnv } from "../../config/env.js";
import { Prisma, type PrismaClient } from "../../lib/prisma.js";
import {
	retainRestoreRuntimeOperation,
	withRestoreRuntimeOperation,
} from "../backup/restore-runtime-admission.js";
import {
	isRetryableSqlitePublicationStartRefusal,
	withIsolatedRuntimePrismaReadClient,
	withIsolatedRuntimePrismaTransaction,
} from "../backup/restore-runtime-client.js";
import { withSqliteTransactionWriteIntent } from "../sqlite-transaction-intent.js";

/**
 * Base cookie options for session management.
 * CSRF Protection Strategy:
 * - sameSite: "lax" provides CSRF protection for most scenarios when combined with CORS
 * - httpOnly: true prevents XSS attacks from stealing session tokens
 * - secure: auto-enabled when TRUST_PROXY is set (behind HTTPS-terminating reverse proxy)
 * - CORS origin restrictions limit which domains can make credentialed requests
 *
 * Cookie `secure` flag behavior:
 * - COOKIE_SECURE=true  → always send cookies over HTTPS only
 * - COOKIE_SECURE=false → always allow HTTP (explicit opt-out)
 * - (not set) + TRUST_PROXY=true → secure=true (proxy implies HTTPS termination)
 * - (not set) + TRUST_PROXY=false → secure=false (direct access, likely LAN/dev)
 */
const BASE_COOKIE_OPTIONS = (env: ApiEnv, maxAgeSeconds?: number) => ({
	path: "/",
	httpOnly: true,
	sameSite: "lax" as const,
	secure: env.COOKIE_SECURE ?? env.TRUST_PROXY,
	maxAge: maxAgeSeconds ?? env.SESSION_TTL_HOURS * 60 * 60,
	domain: undefined as string | undefined,
});

const REMEMBER_ME_TTL_DAYS = 30;

const generateSessionToken = () => randomBytes(32).toString("base64url");

const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");

/**
 * Options for session creation including device/location metadata
 */
export interface SessionMetadata {
	userAgent?: string;
	ipAddress?: string;
}

interface SessionRotationOptions {
	onRotate?: (tx: Prisma.TransactionClient) => Promise<void>;
	revokeOtherSessions?: boolean;
}

// The raw join keeps the session's complete shape and only the public principal
// fields. SQLite raw booleans may be 0/1; PostgreSQL returns true/false.
type SessionPrincipalRow = Prisma.SessionGetPayload<Record<string, never>> & {
	principalId: string;
	principalUsername: string;
	principalMustChangePassword: boolean | number;
	principalCreatedAt: Date;
	principalUpdatedAt: Date;
};

export class SessionService {
	private validationAdmissionClosed = false;
	private readonly pendingValidationWork = new Set<Promise<void>>();
	private readonly pendingSessionAccess = new Map<string, { latestObservedAt: Date }>();

	constructor(
		private readonly prisma: PrismaClient,
		private readonly env: ApiEnv,
		private readonly logger?: FastifyBaseLogger,
		private readonly metadataPrisma: Pick<PrismaClient, "session"> = prisma,
	) {}

	/** Stop new validation without blocking the remaining preClose hooks. */
	closeValidationAdmission(): void {
		this.validationAdmissionClosed = true;
	}

	/** Admitted lookups may still start their background metadata update. */
	async drainValidations(): Promise<void> {
		this.closeValidationAdmission();
		while (this.pendingValidationWork.size > 0) {
			await Promise.all(this.pendingValidationWork);
		}
	}

	private async trackValidationWork<T>(operation: () => PromiseLike<T>): Promise<T> {
		let settle!: () => void;
		const completion = new Promise<void>((resolve) => {
			settle = resolve;
		});
		this.pendingValidationWork.add(completion);
		try {
			return await operation();
		} finally {
			this.pendingValidationWork.delete(completion);
			settle();
		}
	}

	/** Coalesce only overlapping observations for one session; never age-throttle access data. */
	private queueSessionAccessUpdate(sessionId: string, observedAt: Date): void {
		const existing = this.pendingSessionAccess.get(sessionId);
		if (existing) {
			if (observedAt > existing.latestObservedAt) existing.latestObservedAt = observedAt;
			return;
		}

		const pending = { latestObservedAt: observedAt };
		this.pendingSessionAccess.set(sessionId, pending);
		void this.trackValidationWork(async () => {
			let retained: ReturnType<typeof retainRestoreRuntimeOperation>;
			let target = observedAt;
			try {
				retained = retainRestoreRuntimeOperation();
				while (true) {
					const update = () =>
						this.metadataPrisma.session.update({
							where: { id: sessionId, lastAccessedAt: { lt: target } },
							data: { lastAccessedAt: target },
							select: { id: true },
						});
					try {
						await (retained
							? retained.run(update)
							: withRestoreRuntimeOperation(update, { independent: true }));
					} catch (error) {
						if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2025") {
							// The row disappeared or already has an equal/newer timestamp.
							// This is a settled no-match, so joined observations are not replayed.
							if (this.pendingSessionAccess.get(sessionId) === pending)
								this.pendingSessionAccess.delete(sessionId);
							return;
						}
						throw error;
					}

					const newest = pending.latestObservedAt;
					if (newest <= target) {
						if (this.pendingSessionAccess.get(sessionId) === pending)
							this.pendingSessionAccess.delete(sessionId);
						return;
					}
					target = newest;
				}
			} catch {
				// Match the existing best-effort metadata contract. A failed attempt
				// is not replayed; a later accepted request may observe and write again.
				if (this.pendingSessionAccess.get(sessionId) === pending)
					this.pendingSessionAccess.delete(sessionId);
			} finally {
				await retained?.release();
			}
		}).catch(() => {});
	}

	/**
	 * Create a new session with optional metadata
	 */
	async createSession(
		userId: string,
		rememberMe = false,
		metadata?: SessionMetadata,
		options?: { authorizePasswordSession: (tx: Prisma.TransactionClient) => Promise<void> },
	) {
		const token = generateSessionToken();
		const hashedToken = hashToken(token);

		const ttlMs = rememberMe
			? REMEMBER_ME_TTL_DAYS * 24 * 60 * 60 * 1000
			: this.env.SESSION_TTL_HOURS * 60 * 60 * 1000;

		const expiresAt = new Date(Date.now() + ttlMs);

		// Do not borrow a connection held by an unrelated interactive transaction.
		// The token is returned only after this short guarded publication commits.
		const publish = () =>
			withSqliteTransactionWriteIntent(() =>
				withIsolatedRuntimePrismaTransaction(this.prisma, async (tx) => {
					if (options) await options.authorizePasswordSession(tx);
					await tx.session.create({
						data: {
							id: hashedToken,
							userId,
							expiresAt,
							userAgent: metadata?.userAgent,
							ipAddress: metadata?.ipAddress,
						},
					});
				}),
			);
		try {
			await publish();
		} catch (error) {
			if (
				!isRetryableSqlitePublicationStartRefusal(error, {
					includeNativeBusyTimeout: options !== undefined,
				})
			)
				throw error;
			// Only a physically settled start refusal proves replay is safe.
			// Reacquire every fence once, with the same token and expiry.
			await delay(25);
			await publish();
		}

		return { token, expiresAt };
	}

	async invalidateSession(token: string): Promise<"revoked" | "already-absent" | "unconfirmed"> {
		const hashedToken = hashToken(token);
		try {
			await this.prisma.session.delete({ where: { id: hashedToken } });
			return "revoked";
		} catch (err) {
			// Prisma's not-found result proves the session is already absent.
			if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2025") {
				return "already-absent";
			}
			// One failed attempt does not establish server-side revocation. Keep the
			// browser response independent of storage, but report the uncertainty.
			try {
				this.logger?.debug("Session deletion was not confirmed during logout");
			} catch {
				// Diagnostics cannot turn an unconfirmed revocation into a route error.
			}
			return "unconfirmed";
		}
	}

	/**
	 * Atomically replace an active session and optionally perform an authorized
	 * database mutation in the same transaction.
	 *
	 * Consuming the current session makes revocation and rotation race safely:
	 * whichever transaction removes the session first wins. The callback only
	 * runs when the exact session still belongs to the user and is unexpired.
	 */
	async rotateActiveSession(
		token: string,
		userId: string,
		metadata?: SessionMetadata,
		options?: SessionRotationOptions,
	) {
		const currentSessionId = hashToken(token);
		const replacementToken = generateSessionToken();
		const replacementSessionId = hashToken(replacementToken);

		return this.prisma.$transaction(async (tx) => {
			const currentSession = await tx.session.findUnique({
				where: { id: currentSessionId },
				select: {
					userId: true,
					expiresAt: true,
				},
			});
			const now = new Date();
			if (!currentSession || currentSession.userId !== userId || currentSession.expiresAt <= now) {
				return null;
			}

			const consumed = await tx.session.deleteMany({
				where: {
					id: currentSessionId,
					userId,
					expiresAt: { gt: now },
				},
			});

			if (consumed.count !== 1) {
				return null;
			}

			await options?.onRotate?.(tx);
			if (options?.revokeOtherSessions) {
				await tx.session.deleteMany({
					where: { userId },
				});
			}
			await tx.session.create({
				data: {
					id: replacementSessionId,
					userId,
					expiresAt: currentSession.expiresAt,
					userAgent: metadata?.userAgent,
					ipAddress: metadata?.ipAddress,
				},
			});

			return { token: replacementToken, expiresAt: currentSession.expiresAt };
		});
	}

	/**
	 * Create a session only when an authorization check succeeds inside the
	 * same transaction. The check may take a write lock on the credential row
	 * so a concurrent credential replacement can revoke the resulting session.
	 */
	async createSessionIfAuthorized(
		userId: string,
		rememberMe: boolean,
		metadata: SessionMetadata | undefined,
		authorize: (tx: Prisma.TransactionClient) => Promise<boolean>,
	) {
		const token = generateSessionToken();
		const hashedToken = hashToken(token);
		const ttlMs = rememberMe
			? REMEMBER_ME_TTL_DAYS * 24 * 60 * 60 * 1000
			: this.env.SESSION_TTL_HOURS * 60 * 60 * 1000;
		const expiresAt = new Date(Date.now() + ttlMs);

		return this.prisma.$transaction(async (tx) => {
			if (!(await authorize(tx))) {
				return null;
			}

			await tx.session.create({
				data: {
					id: hashedToken,
					userId,
					expiresAt,
					userAgent: metadata?.userAgent,
					ipAddress: metadata?.ipAddress,
				},
			});

			return { token, expiresAt };
		});
	}

	async invalidateAllUserSessions(
		userId: string,
		exceptToken?: string,
		database: Pick<Prisma.TransactionClient, "session"> = this.prisma,
	) {
		if (exceptToken) {
			// Invalidate all sessions except the current one
			const hashedExceptToken = hashToken(exceptToken);
			await database.session.deleteMany({
				where: {
					userId,
					id: { not: hashedExceptToken },
				},
			});
		} else {
			// Invalidate ALL sessions for this user
			await database.session.deleteMany({
				where: { userId },
			});
		}
	}

	async validateRequest(request: FastifyRequest) {
		if (this.validationAdmissionClosed) {
			throw Object.assign(new Error("Session validation is unavailable during shutdown"), {
				statusCode: 503,
			});
		}
		return this.trackValidationWork(() => this.resolveRequest(request));
	}

	private async resolveRequest(request: FastifyRequest) {
		const rawCookie = request.cookies?.[this.env.SESSION_COOKIE_NAME];
		if (!rawCookie) {
			return null;
		}

		const unsigned = request.unsignCookie(rawCookie);
		if (!unsigned.valid || !unsigned.value) {
			return null;
		}

		const hashedToken = hashToken(unsigned.value);
		// Validate committed session/user state without waiting on or borrowing
		// an unrelated transaction held by the ordinary SQLite connection.
		const record = await withIsolatedRuntimePrismaReadClient(this.prisma, async (prisma) => {
			// Prisma's relation include uses two separately guarded statements here.
			// One bound join reads the same committed session and user atomically.
			const [row] = await prisma.$queryRaw<SessionPrincipalRow[]>`
				SELECT s."id", s."userId", s."expiresAt", s."createdAt",
					s."lastAccessedAt", s."userAgent", s."ipAddress",
					u."id" AS "principalId", u."username" AS "principalUsername",
					u."mustChangePassword" AS "principalMustChangePassword",
					u."createdAt" AS "principalCreatedAt", u."updatedAt" AS "principalUpdatedAt"
				FROM "sessions" AS s INNER JOIN "User" AS u ON u."id" = s."userId"
				WHERE s."id" = ${hashedToken}
			`;
			if (!row) return null;
			const {
				principalId,
				principalUsername,
				principalMustChangePassword,
				principalCreatedAt,
				principalUpdatedAt,
				...session
			} = row;
			return {
				...session,
				user: {
					id: principalId,
					username: principalUsername,
					mustChangePassword: Boolean(principalMustChangePassword),
					createdAt: principalCreatedAt,
					updatedAt: principalUpdatedAt,
				},
			};
		});

		if (!record) {
			return null;
		}

		if (record.expiresAt.getTime() <= Date.now()) {
			// Best-effort cleanup — expired session is already rejected regardless
			await this.prisma.session.delete({ where: { id: hashedToken } }).catch(() => {});
			return null;
		}

		// Metadata stays nonblocking for authentication, but must settle before DB teardown.
		// Capture time at the accepted read, then let overlapping reads for this same
		// session share one writer while retaining only their newest timestamp.
		this.queueSessionAccessUpdate(hashedToken, new Date());

		return { session: record, token: unsigned.value };
	}

	/**
	 * Revoke a specific session by its hashed ID
	 * Used when user wants to sign out a specific device
	 */
	async revokeSessionById(sessionId: string, userId: string): Promise<boolean> {
		// Verify the session belongs to the user before deleting
		const session = await this.prisma.session.findFirst({
			where: { id: sessionId, userId },
		});

		if (!session) {
			return false;
		}

		await this.prisma.session.delete({ where: { id: sessionId } });
		return true;
	}

	attachCookie(reply: FastifyReply, token: string, rememberMe = false, expiresAt?: Date) {
		const maxAgeSeconds = expiresAt
			? Math.max(0, Math.ceil((expiresAt.getTime() - Date.now()) / 1000))
			: rememberMe
				? REMEMBER_ME_TTL_DAYS * 24 * 60 * 60
				: this.env.SESSION_TTL_HOURS * 60 * 60;

		const options = BASE_COOKIE_OPTIONS(this.env, maxAgeSeconds);
		reply.setCookie(this.env.SESSION_COOKIE_NAME, token, {
			...options,
			signed: true,
		});
	}

	clearCookie(reply: FastifyReply) {
		reply.clearCookie(this.env.SESSION_COOKIE_NAME, BASE_COOKIE_OPTIONS(this.env));
	}

	/**
	 * Clean up all expired sessions from the database
	 * Returns the number of sessions deleted
	 */
	async cleanupExpiredSessions(): Promise<number> {
		const result = await this.prisma.session.deleteMany({
			where: {
				expiresAt: {
					lt: new Date(),
				},
			},
		});
		return result.count;
	}

	/**
	 * Get count of active and expired sessions (for diagnostics)
	 */
	async getSessionStats(): Promise<{ total: number; expired: number; active: number }> {
		const now = new Date();
		const [total, expired] = await Promise.all([
			this.prisma.session.count(),
			this.prisma.session.count({
				where: { expiresAt: { lt: now } },
			}),
		]);
		return {
			total,
			expired,
			active: total - expired,
		};
	}
}
