import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import cookie from "@fastify/cookie";
import Fastify from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ApiEnv } from "../../config/env.js";
import { Encryptor } from "../../lib/auth/encryption.js";
import { hashPassword } from "../../lib/auth/password.js";
import { SessionService } from "../../lib/auth/session.js";
import { synchronizeSqliteRuntimeSchema } from "../../lib/backup/runtime-schema-sqlite.js";
import { type Prisma, PrismaClient } from "../../lib/prisma.js";
import { createRecoverableSqliteAdapter } from "../../lib/sqlite-adapter.js";
import { registerAuthRoutes } from "../auth.js";
import { registerAuthOidcRoutes } from "../auth-oidc.js";
import { registerAuthPasskeyRoutes } from "../auth-passkey.js";
import oidcProvidersRoutes from "../oidc-providers.js";

vi.mock("../../lib/auth/oidc-provider.js", () => ({
	OIDCProvider: class {
		async getAuthorizationUrl(state: string) {
			return `https://provider.invalid/authorize?state=${encodeURIComponent(state)}`;
		}
		async exchangeCode(query: URLSearchParams) {
			const subject =
				query.get("code") === "second-synthetic-code"
					? "different-synthetic-subject"
					: "synthetic-oidc-account";
			return { access_token: subject, id_token: subject };
		}
		extractIdTokenClaims(idToken: string) {
			return { sub: idToken };
		}
		async getUserInfo(accessToken: string) {
			return { sub: accessToken };
		}
	},
}));
vi.mock("../../lib/arr/connection-warmer.js", () => ({
	warmConnectionsForUser: vi.fn().mockResolvedValue(undefined),
}));

const env = {
	APP_URL: "http://localhost:3000",
	SESSION_COOKIE_NAME: "fixture_session",
	SESSION_TTL_HOURS: 24,
	COOKIE_SECURE: false,
	TRUST_PROXY: false,
	PASSWORD_POLICY: "relaxed",
} as ApiEnv;
const identity = "synthetic-account";
const credentialId = "synthetic-passkey";
const password = "Fixture-only-password-42";
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
	for (const dispose of cleanups.splice(0)) await dispose();
});

async function fixture(passwordBacked = true) {
	const directory = mkdtempSync(join(tmpdir(), "arr-oidc-fallback-"));
	const database = join(directory, "auth.db");
	const app = Fastify();
	const prisma = new PrismaClient({ adapter: createRecoverableSqliteAdapter({ url: database }) });
	const sessions = new SessionService(prisma, env);
	cleanups.push(async () => {
		try {
			await app.close();
			await sessions.drainValidations();
			await prisma.$disconnect();
		} finally {
			rmSync(directory, { recursive: true });
		}
	});
	await synchronizeSqliteRuntimeSchema(`file:${database}`);
	await prisma.user.create({
		data: {
			id: identity,
			username: identity,
			hashedPassword: passwordBacked ? await hashPassword(password) : null,
		},
	});
	const encryptor = new Encryptor(Buffer.alloc(32, 64).toString("base64"));
	const clientSecret = encryptor.encrypt("synthetic-client-secret");
	await prisma.oIDCProvider.create({
		data: {
			id: 1,
			displayName: "Synthetic OIDC",
			clientId: "synthetic-client",
			encryptedClientSecret: clientSecret.value,
			clientSecretIv: clientSecret.iv,
			issuer: "https://provider.invalid",
			redirectUri: "http://localhost:3000/auth/oidc/callback",
			enabled: true,
		},
	});
	await prisma.oIDCAccount.create({
		data: { id: "synthetic-link", providerUserId: "synthetic-oidc-account", userId: identity },
	});
	await prisma.webAuthnCredential.create({
		data: { id: credentialId, userId: identity, publicKey: "synthetic-public-material" },
	});

	app.decorate("prisma", prisma);
	app.decorate("config", env);
	app.decorate("sessionService", sessions);
	app.decorate("encryptor", encryptor);
	app.decorateRequest("currentUser", null);
	app.decorateRequest("sessionToken", null);
	await app.register(cookie, { secret: "synthetic-signing-key-for-route-fixture" });
	app.addHook("onRequest", async (request) => {
		const auth = await sessions.validateRequest(request);
		request.currentUser = auth?.session.user ?? null;
		request.sessionToken = auth?.token ?? null;
	});
	await app.register(registerAuthRoutes, { prefix: "/auth" });
	await app.register(registerAuthOidcRoutes, { prefix: "/auth" });
	await app.register(registerAuthPasskeyRoutes, { prefix: "/auth" });
	await app.register(oidcProvidersRoutes);
	await app.ready();

	const makeCookie = async (userId = identity) => {
		const session = await sessions.createSession(userId, false);
		return `${env.SESSION_COOKIE_NAME}=${encodeURIComponent(app.signCookie(session.token))}`;
	};
	const actor = await makeCookie();
	const peer = await makeCookie();
	async function verify(
		intent: "test" | "link" | "login",
		initiatingCookie?: string,
		code = "synthetic-code",
	) {
		const headers = initiatingCookie ? { cookie: initiatingCookie } : {};
		const login = await app.inject({
			method: "POST",
			url: "/auth/oidc/login",
			headers,
			payload: { intent },
		});
		expect(login.statusCode).toBe(200);
		const state = new URL(login.json().authorizationUrl).searchParams.get("state");
		const callback = await app.inject({
			method: "GET",
			url: "/auth/oidc/callback",
			query: { code, state: state! },
			headers,
		});
		expect(callback.statusCode).toBe(302);
		expect(callback.headers.location).toBe(intent === "login" ? "/" : "/settings#authentication");
		const setCookie = callback.headers["set-cookie"];
		const header = Array.isArray(setCookie) ? setCookie[0] : setCookie;
		const [sessionCookie] = header?.split(";") ?? [];
		if (!sessionCookie) throw new Error("Expected an ordinary OIDC session cookie");
		return sessionCookie;
	}
	function removePassword(cook: string) {
		return app.inject({
			method: "DELETE",
			url: "/auth/password",
			headers: { cookie: cook },
			payload: { currentPassword: password },
		});
	}
	function removePasskey(cook: string) {
		return app.inject({
			method: "DELETE",
			url: "/auth/passkey/credentials",
			headers: { cookie: cook },
			payload: { credentialId },
		});
	}
	function status(cook: string) {
		return app.inject({ method: "GET", url: "/auth/me", headers: { cookie: cook } });
	}
	async function readback<T>(read: (db: PrismaClient) => Promise<T>): Promise<T> {
		const reader = new PrismaClient({ adapter: createRecoverableSqliteAdapter({ url: database }) });
		try {
			return await read(reader);
		} finally {
			await reader.$disconnect();
		}
	}
	return {
		app,
		prisma,
		actor,
		peer,
		makeCookie,
		verify,
		removePassword,
		removePasskey,
		status,
		readback,
	};
}

function beforePasswordTransaction(prisma: PrismaClient, before: () => Promise<void>) {
	const transaction = prisma.$transaction.bind(prisma);
	return vi.spyOn(prisma, "$transaction").mockImplementationOnce(async (operation, options) => {
		await before();
		return transaction(operation, options);
	});
}

describe("OIDC fallback verification at credential removal", () => {
	it("keeps the password, passkey and sessions until the link is tested", async () => {
		const { prisma, actor, peer, removePassword, status } = await fixture();
		const original = await prisma.user.findUniqueOrThrow({ where: { id: identity } });
		const removed = await removePassword(actor);
		expect(removed.statusCode).toBe(400);
		expect(removed.json().error).toContain("Test Account");
		expect((await prisma.user.findUniqueOrThrow({ where: { id: identity } })).hashedPassword).toBe(
			original.hashedPassword,
		);
		expect(await prisma.webAuthnCredential.count()).toBe(1);
		expect((await status(actor)).statusCode).toBe(200);
		expect((await status(peer)).statusCode).toBe(200);
	});

	it("keeps existing passkeys and the initiating session after permitted password removal", async () => {
		const { app, prisma, actor, peer, verify, removePassword, status } = await fixture();
		const verified = await verify("test", actor);
		expect((await removePassword(verified)).statusCode).toBe(200);
		expect(
			(await prisma.user.findUniqueOrThrow({ where: { id: identity } })).hashedPassword,
		).toBeNull();
		expect(
			await prisma.webAuthnCredential.findUnique({ where: { id: credentialId } }),
		).not.toBeNull();
		const passkey = await app.inject({ method: "POST", url: "/auth/passkey/login/options" });
		expect(passkey.statusCode).toBe(200);
		expect((await status(verified)).statusCode).toBe(200);
		expect((await status(peer)).statusCode).toBe(401);
	});

	it("accepts ordinary linked sign-in as proof and keeps the session removing the last passkey", async () => {
		const { prisma, actor, peer, verify, removePasskey, status } = await fixture(false);
		expect((await removePasskey(actor)).statusCode).toBe(400);
		const verified = await verify("login");
		expect((await removePasskey(actor)).statusCode).toBe(200);
		expect(await prisma.webAuthnCredential.count()).toBe(0);
		expect((await status(actor)).statusCode).toBe(200);
		expect((await status(peer)).statusCode).toBe(401);
		expect((await status(verified)).statusCode).toBe(401);
	});

	it("keeps verification scoped to the authenticated account", async () => {
		const { prisma, actor, makeCookie, verify, removePassword } = await fixture();
		const other = "different-synthetic-user";
		await prisma.user.create({
			data: { id: other, username: other, hashedPassword: await hashPassword(password) },
		});
		await prisma.oIDCAccount.create({
			data: { userId: other, providerUserId: "different-synthetic-subject" },
		});
		await verify("test", actor);
		expect((await removePassword(await makeCookie(other))).statusCode).toBe(400);
		expect(
			(await prisma.user.findUniqueOrThrow({ where: { id: other } })).hashedPassword,
		).not.toBeNull();
	});

	it.each(["password", "last passkey"] as const)(
		"keeps verification for %s removal when another linked account signs in",
		async (credential) => {
			const passwordBacked = credential === "password";
			const { prisma, actor, peer, verify, removePassword, removePasskey, status } =
				await fixture(passwordBacked);
			const other = "different-synthetic-user";
			await prisma.user.create({
				data: { id: other, username: other, hashedPassword: await hashPassword(password) },
			});
			await prisma.oIDCAccount.create({
				data: { userId: other, providerUserId: "different-synthetic-subject" },
			});
			const otherUser = await prisma.user.findUniqueOrThrow({ where: { id: other } });
			const verified = await verify("test", actor);
			const providerBefore = await prisma.oIDCProvider.findUniqueOrThrow({ where: { id: 1 } });

			const otherSession = await verify("login", undefined, "second-synthetic-code");
			expect((await status(otherSession)).json().user.id).toBe(other);
			expect((await status(verified)).json().user.id).toBe(identity);

			const remove = passwordBacked ? removePassword : removePasskey;
			expect((await remove(verified)).statusCode).toBe(200);
			expect(await prisma.oIDCProvider.findUniqueOrThrow({ where: { id: 1 } })).toEqual(
				providerBefore,
			);
			expect(
				(await prisma.user.findUniqueOrThrow({ where: { id: identity } })).hashedPassword,
			).toBeNull();
			expect(await prisma.webAuthnCredential.count({ where: { userId: identity } })).toBe(
				passwordBacked ? 1 : 0,
			);
			expect(await prisma.user.findUniqueOrThrow({ where: { id: other } })).toEqual(otherUser);
			expect(await prisma.oIDCAccount.count()).toBe(2);
			expect((await status(verified)).statusCode).toBe(200);
			expect((await status(peer)).statusCode).toBe(401);
			expect((await status(otherSession)).statusCode).toBe(200);
		},
	);

	it.each(["password", "last passkey"] as const)(
		"rolls back %s removal and peer revocation together before commit",
		async (credential) => {
			const passwordBacked = credential === "password";
			const {
				app,
				prisma,
				actor,
				peer,
				makeCookie,
				verify,
				removePassword,
				removePasskey,
				status,
				readback,
			} = await fixture(passwordBacked);
			const verified = await verify("test", actor);
			const other = "different-synthetic-user";
			await prisma.user.create({ data: { id: other, username: other } });
			const unrelated = await makeCookie(other);
			const initiatingToken = app.unsignCookie(decodeURIComponent(verified.split("=")[1]!));
			if (!initiatingToken.valid || !initiatingToken.value) {
				throw new Error("Expected a signed initiating session");
			}
			const initiatingId = createHash("sha256").update(initiatingToken.value).digest("hex");
			const state = async (
				db: Pick<Prisma.TransactionClient, "user" | "webAuthnCredential" | "session">,
			) => ({
				password: (
					await db.user.findUniqueOrThrow({
						where: { id: identity },
						select: { hashedPassword: true },
					})
				).hashedPassword,
				passkey: await db.webAuthnCredential.findUnique({
					where: { id: credentialId },
					select: { id: true, userId: true },
				}),
				sessions: await db.session.findMany({
					orderBy: { id: "asc" },
					select: { id: true, userId: true },
				}),
			});
			const before = await readback(state);
			expect(Boolean(before.password)).toBe(passwordBacked);
			expect(before.passkey).toEqual({ id: credentialId, userId: identity });
			expect(before.sessions).toHaveLength(3);
			expect(before.sessions).toContainEqual({ id: initiatingId, userId: identity });

			// Observe both tentative writes in the real transaction before forcing rollback.
			const transaction = prisma.$transaction.bind(prisma);
			let reachedBeforeCommit = false;
			const control = vi
				.spyOn(prisma, "$transaction")
				.mockImplementationOnce((operation, options) =>
					transaction(async (tx) => {
						const result = await operation(tx);
						expect(result).toBe("removed");
						expect(await state(tx)).toEqual({
							password: null,
							passkey: passwordBacked ? before.passkey : null,
							sessions: before.sessions.filter(
								(session) => session.userId !== identity || session.id === initiatingId,
							),
						});
						reachedBeforeCommit = true;
						throw new Error("Synthetic transaction rollback");
					}, options),
				);

			const remove = passwordBacked ? removePassword : removePasskey;
			const response = await remove(verified);
			expect(control).toHaveBeenCalledTimes(1);
			expect(reachedBeforeCommit).toBe(true);
			expect(response.statusCode).toBe(500);
			expect(await readback(state)).toEqual(before);
			expect((await status(verified)).statusCode).toBe(200);
			expect((await status(peer)).statusCode).toBe(200);
			expect((await status(unrelated)).statusCode).toBe(200);
		},
	);

	it("requires verification again when the session proving the fallback signs out", async () => {
		const { app, prisma, actor, verify, removePassword, status } = await fixture();
		const verified = await verify("login");
		const logout = await app.inject({
			method: "POST",
			url: "/auth/logout",
			headers: { cookie: verified },
		});
		expect(logout.statusCode).toBe(204);
		expect((await status(verified)).statusCode).toBe(401);
		expect((await removePassword(actor)).statusCode).toBe(400);
		expect(
			(await prisma.user.findUniqueOrThrow({ where: { id: identity } })).hashedPassword,
		).not.toBeNull();
		expect((await status(actor)).statusCode).toBe(200);
	});

	it("reports a settings conflict when the verified provider changes before the transaction", async () => {
		const { prisma, actor, peer, verify, removePassword, status } = await fixture();
		const verified = await verify("test", actor);
		const original = await prisma.user.findUniqueOrThrow({ where: { id: identity } });
		const transaction = beforePasswordTransaction(prisma, async () => {
			await prisma.oIDCProvider.update({
				where: { id: 1 },
				data: { clientId: "replacement-client" },
			});
		});
		const response = await removePassword(verified);
		expect(transaction).toHaveBeenCalledTimes(1);
		expect(await prisma.oIDCProvider.findUniqueOrThrow({ where: { id: 1 } })).toMatchObject({
			clientId: "replacement-client",
		});
		expect(response.statusCode).toBe(409);
		expect(response.json().error).toContain("Authentication settings changed");
		expect((await prisma.user.findUniqueOrThrow({ where: { id: identity } })).hashedPassword).toBe(
			original.hashedPassword,
		);
		expect(await prisma.webAuthnCredential.count()).toBe(1);
		expect((await status(verified)).statusCode).toBe(200);
		expect((await status(peer)).statusCode).toBe(200);
	});

	it("does not expose a settings conflict if the proving session ends before the transaction", async () => {
		const { app, prisma, actor, peer, verify, removePassword, status } = await fixture();
		const verified = await verify("login");
		const original = await prisma.user.findUniqueOrThrow({ where: { id: identity } });
		const transaction = beforePasswordTransaction(prisma, async () => {
			const logout = await app.inject({
				method: "POST",
				url: "/auth/logout",
				headers: { cookie: verified },
			});
			expect(logout.statusCode).toBe(204);
			await prisma.oIDCProvider.update({
				where: { id: 1 },
				data: { clientId: "replacement-client" },
			});
		});
		const response = await removePassword(actor);
		expect(transaction).toHaveBeenCalledTimes(1);
		expect(response.statusCode).toBe(400);
		expect(response.json().error).toContain("Test Account");
		expect((await prisma.user.findUniqueOrThrow({ where: { id: identity } })).hashedPassword).toBe(
			original.hashedPassword,
		);
		expect((await status(verified)).statusCode).toBe(401);
		expect((await status(actor)).statusCode).toBe(200);
		expect((await status(peer)).statusCode).toBe(200);
	});

	it("preserves a replacement password when the conditional write loses", async () => {
		const { prisma, actor, peer, verify, removePassword, status } = await fixture();
		const verified = await verify("test", actor);
		const replacement = await hashPassword("SyntheticReplacement-54");
		const transaction = beforePasswordTransaction(prisma, async () => {
			await prisma.user.update({
				where: { id: identity },
				data: { hashedPassword: replacement },
			});
		});
		const response = await removePassword(verified);
		expect(transaction).toHaveBeenCalledTimes(1);
		expect(response.statusCode).toBe(409);
		expect(response.json().error).toContain("Authentication settings changed");
		expect((await prisma.user.findUniqueOrThrow({ where: { id: identity } })).hashedPassword).toBe(
			replacement,
		);
		expect((await status(verified)).statusCode).toBe(200);
		expect((await status(peer)).statusCode).toBe(200);
	});

	it.each(["changes", "changes and is restored"] as const)(
		"requires verification again when the provider configuration %s",
		async (transition) => {
			const { prisma, actor, peer, verify, removePassword, status } = await fixture();
			const verified = await verify("login");
			const original = await prisma.oIDCProvider.findUniqueOrThrow({ where: { id: 1 } });
			const editedAt = new Date(original.updatedAt.getTime() + 1);
			await prisma.oIDCProvider.update({
				where: { id: 1 },
				data: { clientId: "replacement-client", updatedAt: editedAt },
			});
			if (transition === "changes and is restored") {
				await prisma.oIDCProvider.update({
					where: { id: 1 },
					data: { clientId: original.clientId, updatedAt: new Date(editedAt.getTime() + 1) },
				});
			}
			expect((await removePassword(actor)).statusCode).toBe(400);
			expect(
				(await prisma.user.findUniqueOrThrow({ where: { id: identity } })).hashedPassword,
			).not.toBeNull();
			expect(await prisma.webAuthnCredential.count()).toBe(1);
			expect((await status(actor)).statusCode).toBe(200);
			expect((await status(peer)).statusCode).toBe(200);
			expect((await status(verified)).statusCode).toBe(200);
		},
	);

	it("requires verification again after relinking the provider account", async () => {
		const { prisma, actor, verify, removePassword } = await fixture();
		const verified = await verify("test", actor);
		const relinked = await verify("link", verified);
		expect((await removePassword(relinked)).statusCode).toBe(400);
		expect(
			(await prisma.user.findUniqueOrThrow({ where: { id: identity } })).hashedPassword,
		).not.toBeNull();
	});

	it("does not allow competing provider disable and last-passkey removal to both commit", async () => {
		const { app, prisma, actor, verify, removePasskey } = await fixture(false);
		const verified = await verify("test", actor);
		const results = await Promise.all([
			removePasskey(verified),
			app.inject({
				method: "PUT",
				url: "/api/oidc-providers",
				headers: { cookie: verified },
				payload: { enabled: false },
			}),
		]);
		expect(results.map((result) => result.statusCode).sort()).toEqual([200, 400]);
		const provider = await prisma.oIDCProvider.findUniqueOrThrow({ where: { id: 1 } });
		expect(provider.enabled || (await prisma.webAuthnCredential.count()) === 1).toBe(true);
	});
});
