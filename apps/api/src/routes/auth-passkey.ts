import { randomBytes } from "node:crypto";
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from "@simplewebauthn/server";
import type { FastifyPluginCallback } from "fastify";
import { z } from "zod";
import { warmConnectionsForUser } from "../lib/arr/connection-warmer.js";
import { lockVerifiedOidcFallback } from "../lib/auth/oidc-fallback.js";
import { createPasskeyService } from "../lib/auth/passkey-service.js";
import { getSessionMetadata } from "../lib/auth/session-metadata.js";
import { withSqliteTransactionWriteIntent } from "../lib/sqlite-transaction-intent.js";
import { validateRequest } from "../lib/utils/validate.js";

/**
 * In-memory storage for passkey challenges (production: use Redis)
 * Format: Map<userId or sessionId, { challenge, expiresAt }>
 */
const challengeStore = new Map<string, { challenge: string; expiresAt: number }>();
const PASSKEY_CHALLENGE_MAX_ENTRIES = 1000;

// Clean up expired challenges every 5 minutes
setInterval(
	() => {
		const now = Date.now();
		for (const [key, data] of challengeStore.entries()) {
			if (data.expiresAt < now) {
				challengeStore.delete(key);
			}
		}
	},
	5 * 60 * 1000,
);

const passkeyRegisterOptionsSchema = z.object({
	friendlyName: z.string().max(50).optional(),
});

// WebAuthn response schemas — validate structure before passing to @simplewebauthn/server
const webAuthnResponseBaseSchema = z.object({
	id: z.string().min(1),
	rawId: z.string().min(1),
	type: z.literal("public-key"),
	response: z.record(z.string(), z.unknown()),
	clientExtensionResults: z.record(z.string(), z.unknown()).optional(),
	authenticatorAttachment: z.string().optional(),
});

const passkeyRegisterVerifySchema = z.object({
	response: webAuthnResponseBaseSchema,
	friendlyName: z.string().max(50).optional(),
});

const passkeyLoginVerifySchema = z.object({
	response: webAuthnResponseBaseSchema,
	sessionId: z.string().min(1, "Session ID required"),
});

const passkeyDeleteSchema = z.object({
	credentialId: z.string(),
});

const passkeyRenameSchema = z.object({
	credentialId: z.string(),
	friendlyName: z.string().min(1).max(50),
});

const PASSKEY_LOGIN_RATE_LIMIT = { max: 5, timeWindow: "1 minute" };
const PASSKEY_REGISTER_RATE_LIMIT = { max: 5, timeWindow: "1 minute" };

const authPasskeyRoutes: FastifyPluginCallback = (app, _opts, done) => {
	const passkeyService = createPasskeyService(app);

	/**
	 * POST /auth/passkey/register/options
	 * Generate registration options for creating a new passkey
	 * User must be authenticated
	 */
	app.post(
		"/passkey/register/options",
		{ config: { rateLimit: PASSKEY_REGISTER_RATE_LIMIT } },
		async (request, reply) => {
			if (!request.currentUser) {
				return reply.status(401).send({ error: "Unauthorized" });
			}

			// Check if user has a password - passkeys require password authentication
			const user = await app.prisma.user.findUnique({
				where: { id: request.currentUser.id },
				select: { hashedPassword: true },
			});

			if (!user?.hashedPassword) {
				return reply.status(403).send({
					error: "Passkeys require password authentication. Please set up a password first.",
				});
			}

			validateRequest(passkeyRegisterOptionsSchema, request.body);

			const options = await passkeyService.generateRegistrationOptions(
				request.currentUser.id,
				request.currentUser.username,
				undefined, // email field removed from User model
			);

			// Evict oldest entry if map exceeds cap (defense against challenge exhaustion)
			if (challengeStore.size >= PASSKEY_CHALLENGE_MAX_ENTRIES) {
				const oldestKey = challengeStore.keys().next().value;
				if (oldestKey) {
					const evicted = challengeStore.get(oldestKey);
					if (evicted && evicted.expiresAt > Date.now()) {
						request.log.warn(
							{ storeSize: challengeStore.size },
							"Passkey challenge store full — evicted a non-expired challenge",
						);
					}
					challengeStore.delete(oldestKey);
				}
			}

			// Store challenge for verification
			challengeStore.set(request.currentUser.id, {
				challenge: options.challenge,
				expiresAt: Date.now() + 5 * 60 * 1000, // 5 minutes
			});

			return reply.send(options);
		},
	);

	/**
	 * POST /auth/passkey/register/verify
	 * Verify registration response and store new passkey
	 * User must be authenticated
	 */
	app.post(
		"/passkey/register/verify",
		{ config: { rateLimit: PASSKEY_REGISTER_RATE_LIMIT } },
		async (request, reply) => {
			if (!request.currentUser) {
				return reply.status(401).send({ error: "Unauthorized" });
			}

			const parsed = validateRequest(passkeyRegisterVerifySchema, request.body);

			const storedChallenge = challengeStore.get(request.currentUser.id);
			if (!storedChallenge) {
				return reply.status(400).send({ error: "Challenge not found or expired" });
			}

			// Remove challenge to prevent replay, including when it has expired.
			challengeStore.delete(request.currentUser.id);
			if (storedChallenge.expiresAt <= Date.now()) {
				return reply.status(400).send({ error: "Challenge not found or expired" });
			}

			try {
				const response = parsed.response as unknown as RegistrationResponseJSON;
				await passkeyService.verifyRegistration(
					request.currentUser.id,
					response,
					storedChallenge.challenge,
					parsed.friendlyName,
				);

				request.log.info("Passkey registered");
				return reply.send({ success: true, message: "Passkey registered successfully" });
			} catch (error) {
				request.log.error({ err: error }, "Passkey registration verification failed");
				return reply.status(400).send({ error: "Registration verification failed" });
			}
		},
	);

	/**
	 * POST /auth/passkey/login/options
	 * Generate authentication options for passkey login
	 * Public endpoint (no authentication required)
	 */
	app.post(
		"/passkey/login/options",
		{ config: { rateLimit: PASSKEY_LOGIN_RATE_LIMIT } },
		async (request, reply) => {
			const options = await passkeyService.generateAuthenticationOptions();

			// Generate temporary session ID for challenge storage
			const tempSessionId = randomBytes(32).toString("base64url");

			// Evict oldest entry if map exceeds cap (defense against challenge exhaustion)
			if (challengeStore.size >= PASSKEY_CHALLENGE_MAX_ENTRIES) {
				const oldestKey = challengeStore.keys().next().value;
				if (oldestKey) {
					const evicted = challengeStore.get(oldestKey);
					if (evicted && evicted.expiresAt > Date.now()) {
						request.log.warn(
							{ storeSize: challengeStore.size },
							"Passkey challenge store full — evicted a non-expired challenge",
						);
					}
					challengeStore.delete(oldestKey);
				}
			}

			// Store challenge for verification
			challengeStore.set(tempSessionId, {
				challenge: options.challenge,
				expiresAt: Date.now() + 5 * 60 * 1000, // 5 minutes
			});

			return reply.send({
				options,
				sessionId: tempSessionId, // Client must send this back
			});
		},
	);

	/**
	 * POST /auth/passkey/login/verify
	 * Verify authentication response and create session
	 * Public endpoint (no authentication required)
	 */
	app.post(
		"/passkey/login/verify",
		{ config: { rateLimit: PASSKEY_LOGIN_RATE_LIMIT } },
		async (request, reply) => {
			const parsed = validateRequest(passkeyLoginVerifySchema, request.body);

			const storedChallenge = challengeStore.get(parsed.sessionId);
			if (!storedChallenge) {
				return reply.status(400).send({ error: "Challenge not found or expired" });
			}

			// Remove challenge to prevent replay, including when it has expired.
			challengeStore.delete(parsed.sessionId);
			if (storedChallenge.expiresAt <= Date.now()) {
				return reply.status(400).send({ error: "Challenge not found or expired" });
			}

			try {
				const response = parsed.response as unknown as AuthenticationResponseJSON;
				const verification = await passkeyService.verifyAuthentication(
					response,
					storedChallenge.challenge,
				);

				if (!verification.verified) {
					request.log.warn({ ip: request.ip }, "Passkey login failed");
					return reply.status(401).send({ error: "Authentication failed" });
				}

				// Get user details
				const user = await app.prisma.user.findUnique({
					where: { id: verification.userId },
				});

				if (!user) {
					return reply.status(404).send({ error: "User not found" });
				}

				// Create session with metadata
				const metadata = getSessionMetadata(request);
				const session = await app.sessionService.createSession(user.id, true, metadata);
				app.sessionService.attachCookie(reply, session.token, true);

				// Pre-warm connections to ARR instances in background (don't await)
				warmConnectionsForUser(app, user.id).catch((err) => {
					request.log.debug({ err }, "Connection warm-up wrapper error (non-critical)");
				});

				request.log.info({ username: user.username, ip: request.ip }, "User logged in via passkey");

				return reply.send({
					user: {
						id: user.id,
						username: user.username,
						mustChangePassword: user.mustChangePassword,
						createdAt: user.createdAt,
					},
				});
			} catch (error) {
				request.log.error({ err: error }, "Passkey authentication verification failed");
				return reply.status(401).send({ error: "Authentication failed" });
			}
		},
	);

	/**
	 * GET /auth/passkey/credentials
	 * List user's registered passkeys
	 * User must be authenticated
	 */
	app.get("/passkey/credentials", async (request, reply) => {
		if (!request.currentUser) {
			return reply.status(401).send({ error: "Unauthorized" });
		}

		const credentials = await passkeyService.listUserCredentials(request.currentUser.id);
		return reply.send({ credentials });
	});

	/**
	 * DELETE /auth/passkey/credentials
	 * Delete a passkey credential (requires alternative auth method)
	 * User must be authenticated
	 */
	app.delete("/passkey/credentials", async (request, reply) => {
		if (!request.currentUser) {
			return reply.status(401).send({ error: "Unauthorized" });
		}

		const parsed = validateRequest(passkeyDeleteSchema, request.body);

		const userId = request.currentUser.id;
		const outcome = await withSqliteTransactionWriteIntent(() =>
			app.prisma.$transaction(async (tx) => {
				const verifiedOidc = await lockVerifiedOidcFallback(tx, app.sessionService, userId);
				// Serialize credential removals before reading the remaining alternatives.
				const locked = await tx.$executeRaw`UPDATE "User" SET "id" = "id" WHERE "id" = ${userId}`;
				if (locked !== 1) return "not-found";

				const count = await tx.webAuthnCredential.count({ where: { userId } });
				if (count === 1) {
					const user = await tx.user.findUnique({
						where: { id: userId },
						select: { hashedPassword: true },
					});
					if (!user?.hashedPassword && !verifiedOidc) return "verification-required";
				}

				return (await passkeyService.deleteCredential(userId, parsed.credentialId, tx))
					? "removed"
					: "not-found";
			}),
		);
		if (outcome === "verification-required") {
			return reply.status(400).send({
				error:
					"Cannot delete the last passkey without another sign-in method. Add a password or verify your linked OIDC sign-in with Test Account.",
			});
		}
		if (outcome === "not-found") {
			return reply.status(404).send({ error: "Credential not found" });
		}

		// Invalidate all other sessions (keep current session)
		if (request.sessionToken) {
			await app.sessionService.invalidateAllUserSessions(
				request.currentUser.id,
				request.sessionToken,
			);
		} else {
			// Fallback: invalidate all sessions if sessionToken is somehow unavailable
			await app.sessionService.invalidateAllUserSessions(request.currentUser.id);
		}

		request.log.info("Passkey deleted");
		return reply.send({ success: true, message: "Passkey deleted successfully" });
	});

	/**
	 * PATCH /auth/passkey/credentials
	 * Rename a passkey credential
	 * User must be authenticated
	 */
	app.patch("/passkey/credentials", async (request, reply) => {
		if (!request.currentUser) {
			return reply.status(401).send({ error: "Unauthorized" });
		}

		const parsed = validateRequest(passkeyRenameSchema, request.body);

		const updated = await passkeyService.renameCredential(
			request.currentUser.id,
			parsed.credentialId,
			parsed.friendlyName,
		);

		if (!updated) {
			return reply.status(404).send({ error: "Credential not found" });
		}

		request.log.info({ friendlyName: parsed.friendlyName }, "Passkey renamed");
		return reply.send({ success: true, message: "Passkey renamed successfully" });
	});

	done();
};

export const registerAuthPasskeyRoutes = authPasskeyRoutes;
