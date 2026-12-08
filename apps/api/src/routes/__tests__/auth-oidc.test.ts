import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

// ---------------------------------------------------------------------------
// Module-level mocks
// ---------------------------------------------------------------------------

const { mockSessionService } = vi.hoisted(() => ({
	mockSessionService: {
		createSession: vi.fn().mockResolvedValue({
			token: "mock-session-token",
			expiresAt: new Date("2026-07-30T00:00:00.000Z"),
		}),
		createSessionIfAuthorized: vi.fn().mockResolvedValue({
			token: "mock-session-token",
			expiresAt: new Date("2026-07-30T00:00:00.000Z"),
		}),
		rotateActiveSession: vi.fn().mockResolvedValue({
			token: "mock-session-token",
			expiresAt: new Date("2026-07-30T00:00:00.000Z"),
		}),
		attachCookie: vi.fn(),
		invalidateSession: vi.fn().mockResolvedValue(undefined),
		clearCookie: vi.fn(),
		invalidateAllUserSessions: vi.fn().mockResolvedValue(undefined),
	},
}));

// Mock OIDCProvider class — avoid real discovery/HTTP calls
const { MockOIDCProvider, mockExchangeCode } = vi.hoisted(() => {
	const mockGetAuthorizationUrl = vi
		.fn()
		.mockResolvedValue(
			"https://provider.example.com/authorize?client_id=test&state=mock-state&code_challenge=mock-challenge",
		);
	const mockExchangeCode = vi.fn().mockResolvedValue({
		access_token: "mock-access-token",
		id_token: "mock-id-token",
	});
	class MockOIDCProvider {
		config: Record<string, unknown>;
		static mockGetAuthorizationUrl = mockGetAuthorizationUrl;
		constructor(config: Record<string, unknown>) {
			this.config = config;
		}
		getAuthorizationUrl = mockGetAuthorizationUrl;
		exchangeCode = mockExchangeCode;
		extractIdTokenClaims = vi.fn().mockReturnValue({ sub: "provider-user-1" });
		getUserInfo = vi.fn().mockResolvedValue({
			sub: "provider-user-1",
			preferred_username: "oidc-admin",
		});
	}
	return { MockOIDCProvider, mockExchangeCode };
});

vi.mock("../../lib/auth/oidc-provider.js", () => ({
	OIDCProvider: MockOIDCProvider,
}));

// Mock resolveCanonicalIssuer — avoid real discovery fetch
vi.mock("../../lib/auth/oidc-utils.js", () => ({
	resolveCanonicalIssuer: vi.fn().mockResolvedValue({
		issuer: "https://provider.example.com",
		source: "discovery",
	}),
}));

// Mock oauth4webapi PKCE functions
vi.mock("oauth4webapi", () => ({
	generateRandomCodeVerifier: vi.fn().mockReturnValue("mock-code-verifier"),
	calculatePKCECodeChallenge: vi.fn().mockResolvedValue("mock-code-challenge"),
}));

// Mock connection warmer
const mockWarmConnectionsForUser = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
vi.mock("../../lib/arr/connection-warmer.js", () => ({
	warmConnectionsForUser: mockWarmConnectionsForUser,
}));

// Mock session metadata
vi.mock("../../lib/auth/session-metadata.js", () => ({
	getSessionMetadata: vi.fn().mockReturnValue({ ip: "127.0.0.1", userAgent: "vitest" }),
}));

// ---------------------------------------------------------------------------
// Imports (after mocks)
// ---------------------------------------------------------------------------

import Fastify, { type FastifyRequest } from "fastify";
import { resolveCanonicalIssuer } from "../../lib/auth/oidc-utils.js";
import { registerBackupMutationGuard } from "../../lib/backup/backup-mutation-gate.js";
import { withCleanupMaintenanceGuard } from "../../lib/library-cleanup/cleanup-maintenance-gate.js";
import { registerAuthOidcRoutes } from "../auth-oidc.js";

// ---------------------------------------------------------------------------
// Mock Prisma client
// ---------------------------------------------------------------------------

function makeOidcProvider(overrides: Record<string, unknown> = {}) {
	return {
		id: 1,
		displayName: "Test Provider",
		clientId: "test-client-id",
		encryptedClientSecret: "encrypted-secret",
		clientSecretIv: "mock-iv",
		issuer: "https://provider.example.com",
		redirectUri: "http://localhost:3000/auth/oidc/callback",
		scopes: "openid,email,profile",
		enabled: true,
		createdAt: new Date("2026-07-29T00:00:00.000Z"),
		updatedAt: new Date("2026-07-29T00:00:00.000Z"),
		...overrides,
	};
}

function createMockPrisma() {
	const userMock = {
		count: vi.fn().mockResolvedValue(0),
		create: vi.fn().mockResolvedValue({
			id: "user-1",
			username: "oidc-admin",
		}),
	};

	const oidcProviderMock = {
		findFirst: vi.fn().mockResolvedValue(null),
		findUnique: vi.fn().mockResolvedValue(null),
		create: vi.fn().mockImplementation(({ data }: any) => ({
			id: 1,
			displayName: data.displayName,
			...data,
		})),
		update: vi.fn().mockImplementation(({ data }: any) => ({
			id: 1,
			...data,
		})),
		updateMany: vi.fn().mockResolvedValue({ count: 1 }),
	};

	return {
		systemSettings: {
			findUnique: vi.fn().mockResolvedValue(null),
		},
		user: userMock,
		oIDCProvider: oidcProviderMock,
		oIDCAccount: {
			findFirst: vi.fn().mockResolvedValue({ id: "linked-account-1" }),
			findUnique: vi.fn().mockResolvedValue(null),
			create: vi.fn(),
			deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
			updateMany: vi.fn().mockResolvedValue({ count: 1 }),
		},
		$executeRaw: vi.fn().mockResolvedValue(1),
		$transaction: vi.fn().mockImplementation(async (fn: any) => {
			return fn({
				user: userMock,
				oIDCProvider: oidcProviderMock,
			});
		}),
	};
}

// ---------------------------------------------------------------------------
// Fastify app setup
// ---------------------------------------------------------------------------

let app: ReturnType<typeof Fastify>;
let mockPrisma: ReturnType<typeof createMockPrisma>;

beforeEach(async () => {
	vi.clearAllMocks();

	// Reset the OIDCProvider mock
	MockOIDCProvider.mockGetAuthorizationUrl.mockImplementation(
		(state: string) =>
			`https://provider.example.com/authorize?client_id=test&state=${encodeURIComponent(state)}`,
	);
	mockExchangeCode.mockReset().mockResolvedValue({
		access_token: "mock-access-token",
		id_token: "mock-id-token",
	});
	mockWarmConnectionsForUser.mockReset().mockResolvedValue(undefined);

	mockPrisma = createMockPrisma();
	mockSessionService.rotateActiveSession.mockImplementation(
		async (_token, _userId, _metadata, options) => {
			await options?.onRotate?.(mockPrisma);
			return {
				token: "mock-session-token",
				expiresAt: new Date("2026-07-30T00:00:00.000Z"),
			};
		},
	);
	mockSessionService.createSessionIfAuthorized.mockImplementation(
		async (_userId, _rememberMe, _metadata, authorize) =>
			(await authorize(mockPrisma))
				? {
						token: "mock-session-token",
						expiresAt: new Date("2026-07-30T00:00:00.000Z"),
					}
				: null,
	);

	app = Fastify();

	// Decorations
	app.decorate("prisma", mockPrisma);
	app.decorate("sessionService", mockSessionService);
	app.decorate("encryptor", {
		encrypt: vi.fn().mockReturnValue({ value: "encrypted-secret", iv: "mock-iv" }),
		decrypt: vi.fn().mockReturnValue("decrypted-client-secret"),
	});
	app.decorate("config", {
		PASSWORD_POLICY: "relaxed",
		APP_URL: "http://localhost:3000",
		WEBAUTHN_ORIGIN: undefined,
		TRUST_PROXY: false,
	});

	// Request decorations
	app.decorateRequest("currentUser", null);
	app.decorateRequest("sessionToken", null);
	app.addHook("preHandler", async (request: FastifyRequest) => {
		if (request.headers["x-test-current-user"] === "admin-user") {
			request.currentUser = {
				id: "admin-user",
				username: "admin",
				mustChangePassword: false,
				createdAt: new Date(),
				updatedAt: new Date(),
			};
			request.sessionToken = "admin-session-token";
		}
	});

	// Register the production request mutation barrier before route discovery.
	registerBackupMutationGuard(app);

	// Register OIDC routes
	await app.register(registerAuthOidcRoutes, { prefix: "/auth" });
	await app.ready();
});

afterAll(async () => {
	await app?.close();
});

// ===========================================================================
// POST /auth/oidc/setup
// ===========================================================================

describe("POST /auth/oidc/setup", () => {
	it("stores encrypted provider config during initial setup", async () => {
		// No users exist (default mock: count = 0)
		const res = await app.inject({
			method: "POST",
			url: "/auth/oidc/setup",
			payload: {
				displayName: "My OIDC Provider",
				clientId: "my-client-id",
				clientSecret: "my-client-secret",
				issuer: "https://provider.example.com",
			},
		});

		expect(res.statusCode).toBe(201);
		const body = JSON.parse(res.payload);
		expect(body.success).toBe(true);
		expect(body.provider.displayName).toBe("My OIDC Provider");

		// Issuer should have been resolved via discovery
		expect(resolveCanonicalIssuer).toHaveBeenCalledWith("https://provider.example.com");

		// The provider should have been created in the transaction
		expect(mockPrisma.$transaction).toHaveBeenCalled();
	});

	it("normalizes a trailing APP_URL slash when generating the callback", async () => {
		Object.assign(app.config, { APP_URL: "https://arr.example.com/dashboard/" });

		const res = await app.inject({
			method: "POST",
			url: "/auth/oidc/setup",
			payload: {
				displayName: "My OIDC Provider",
				clientId: "my-client-id",
				clientSecret: "my-client-secret",
				issuer: "https://provider.example.com",
			},
		});

		expect(res.statusCode).toBe(201);
		expect(mockPrisma.oIDCProvider.create).toHaveBeenCalledWith({
			data: expect.objectContaining({
				redirectUri: "https://arr.example.com/dashboard/auth/oidc/callback",
			}),
		});
	});

	it("uses the configured WebAuthn origin when APP_URL is still localhost", async () => {
		Object.assign(app.config, { WEBAUTHN_ORIGIN: "https://arr.example.com" });

		const res = await app.inject({
			method: "POST",
			url: "/auth/oidc/setup",
			payload: {
				displayName: "My OIDC Provider",
				clientId: "my-client-id",
				clientSecret: "my-client-secret",
				issuer: "https://provider.example.com",
			},
		});

		expect(res.statusCode).toBe(201);
		expect(mockPrisma.oIDCProvider.create).toHaveBeenCalledWith({
			data: expect.objectContaining({
				redirectUri: "https://arr.example.com/auth/oidc/callback",
			}),
		});
	});

	it("accepts a manual callback matching the configured WebAuthn origin", async () => {
		Object.assign(app.config, {
			WEBAUTHN_ORIGIN: "https://arr.example.com",
		});

		const res = await app.inject({
			method: "POST",
			url: "/auth/oidc/setup",
			payload: {
				displayName: "My OIDC Provider",
				clientId: "my-client-id",
				clientSecret: "my-client-secret",
				issuer: "https://provider.example.com",
				redirectUri: "https://arr.example.com/auth/oidc/callback",
			},
		});

		expect(res.statusCode).toBe(201);
		expect(mockPrisma.oIDCProvider.create).toHaveBeenCalledWith({
			data: expect.objectContaining({
				redirectUri: "https://arr.example.com/auth/oidc/callback",
			}),
		});
	});

	it("does not trust request forwarding headers as the public OIDC origin", async () => {
		Object.assign(app.config, { TRUST_PROXY: true });

		const res = await app.inject({
			method: "POST",
			url: "/auth/oidc/setup",
			remoteAddress: "127.0.0.1",
			headers: {
				host: "localhost:3001",
				"x-arr-dashboard-origin": "https://arr.example.com",
			},
			payload: {
				displayName: "My OIDC Provider",
				clientId: "my-client-id",
				clientSecret: "my-client-secret",
				issuer: "https://provider.example.com",
			},
		});

		expect(res.statusCode).toBe(201);
		expect(mockPrisma.oIDCProvider.create).toHaveBeenCalledWith({
			data: expect.objectContaining({
				redirectUri: "http://localhost:3000/auth/oidc/callback",
			}),
		});
	});

	it("ignores forwarded origins when proxy trust is disabled", async () => {
		const res = await app.inject({
			method: "POST",
			url: "/auth/oidc/setup",
			remoteAddress: "127.0.0.1",
			headers: {
				host: "localhost:3001",
				"x-arr-dashboard-origin": "https://attacker.example",
				"x-forwarded-host": "attacker.example",
				"x-forwarded-proto": "https",
			},
			payload: {
				displayName: "My OIDC Provider",
				clientId: "my-client-id",
				clientSecret: "my-client-secret",
				issuer: "https://provider.example.com",
			},
		});

		expect(res.statusCode).toBe(201);
		expect(mockPrisma.oIDCProvider.create).toHaveBeenCalledWith({
			data: expect.objectContaining({
				redirectUri: "http://localhost:3000/auth/oidc/callback",
			}),
		});
	});

	it("rejects a manual public callback without a matching configured origin", async () => {
		const res = await app.inject({
			method: "POST",
			url: "/auth/oidc/setup",
			remoteAddress: "127.0.0.1",
			headers: {
				"x-arr-dashboard-origin": "https://arr.example.com",
			},
			payload: {
				displayName: "My OIDC Provider",
				clientId: "my-client-id",
				clientSecret: "my-client-secret",
				issuer: "https://provider.example.com",
				redirectUri: "https://arr.example.com/auth/oidc/callback",
			},
		});

		expect(res.statusCode).toBe(400);
		expect(mockPrisma.oIDCProvider.create).not.toHaveBeenCalled();
	});

	it("prefers the persisted External URL over APP_URL and WebAuthn origin", async () => {
		Object.assign(app.config, {
			TRUST_PROXY: true,
			WEBAUTHN_ORIGIN: "https://webauthn.example.com",
		});
		mockPrisma.systemSettings.findUnique.mockResolvedValue({
			externalUrl: "https://canonical.example.com/dashboard",
		});

		const res = await app.inject({
			method: "POST",
			url: "/auth/oidc/setup",
			remoteAddress: "127.0.0.1",
			headers: {
				"x-arr-dashboard-origin": "https://incidental.example.com",
			},
			payload: {
				displayName: "My OIDC Provider",
				clientId: "my-client-id",
				clientSecret: "my-client-secret",
				issuer: "https://provider.example.com",
			},
		});

		expect(res.statusCode).toBe(201);
		expect(mockPrisma.oIDCProvider.create).toHaveBeenCalledWith({
			data: expect.objectContaining({
				redirectUri: "https://canonical.example.com/dashboard/auth/oidc/callback",
			}),
		});
	});

	it("ignores a forged proxy origin from a non-loopback peer", async () => {
		Object.assign(app.config, { TRUST_PROXY: true });

		const res = await app.inject({
			method: "POST",
			url: "/auth/oidc/setup",
			remoteAddress: "192.0.2.10",
			headers: {
				host: "localhost:3001",
				"x-arr-dashboard-origin": "https://attacker.example",
			},
			payload: {
				displayName: "My OIDC Provider",
				clientId: "my-client-id",
				clientSecret: "my-client-secret",
				issuer: "https://provider.example.com",
			},
		});

		expect(res.statusCode).toBe(201);
		expect(mockPrisma.oIDCProvider.create).toHaveBeenCalledWith({
			data: expect.objectContaining({
				redirectUri: "http://localhost:3000/auth/oidc/callback",
			}),
		});
	});

	it("keeps an explicit public APP_URL authoritative over the WebAuthn origin", async () => {
		Object.assign(app.config, {
			APP_URL: "https://configured.example.com/dashboard",
			WEBAUTHN_ORIGIN: "https://webauthn.example.com",
			TRUST_PROXY: true,
		});

		const res = await app.inject({
			method: "POST",
			url: "/auth/oidc/setup",
			remoteAddress: "127.0.0.1",
			headers: {
				host: "localhost:3001",
				"x-arr-dashboard-origin": "https://attacker.example",
			},
			payload: {
				displayName: "My OIDC Provider",
				clientId: "my-client-id",
				clientSecret: "my-client-secret",
				issuer: "https://provider.example.com",
			},
		});

		expect(res.statusCode).toBe(201);
		expect(mockPrisma.oIDCProvider.create).toHaveBeenCalledWith({
			data: expect.objectContaining({
				redirectUri: "https://configured.example.com/dashboard/auth/oidc/callback",
			}),
		});
	});

	it.each([
		"https://admin:secret@arr.example.com/",
		"ftp://arr.example.com/",
		"mailto:admin@example.com",
	])("rejects an unsafe APP_URL when generating the setup callback: %s", async (appUrl) => {
		Object.assign(app.config, { APP_URL: appUrl });

		const res = await app.inject({
			method: "POST",
			url: "/auth/oidc/setup",
			payload: {
				displayName: "My OIDC Provider",
				clientId: "my-client-id",
				clientSecret: "my-client-secret",
				issuer: "https://provider.example.com",
			},
		});

		expect(res.statusCode).toBe(400);
		expect(JSON.parse(res.payload).error).toContain("APP_URL");
		expect(mockPrisma.oIDCProvider.create).not.toHaveBeenCalled();
	});

	it("returns 403 when users already exist", async () => {
		// Make the transaction see existing users
		mockPrisma.$transaction.mockImplementation(async (fn: any) => {
			return fn({
				user: { count: vi.fn().mockResolvedValue(1) },
				oIDCProvider: mockPrisma.oIDCProvider,
			});
		});

		const res = await app.inject({
			method: "POST",
			url: "/auth/oidc/setup",
			payload: {
				displayName: "My OIDC Provider",
				clientId: "my-client-id",
				clientSecret: "my-client-secret",
				issuer: "https://provider.example.com",
			},
		});

		expect(res.statusCode).toBe(403);
		expect(JSON.parse(res.payload).error).toContain("initial setup");
	});

	it("returns 400 when issuer URL is invalid", async () => {
		vi.mocked(resolveCanonicalIssuer).mockRejectedValueOnce(
			new Error("ECONNREFUSED: could not connect"),
		);

		const res = await app.inject({
			method: "POST",
			url: "/auth/oidc/setup",
			payload: {
				displayName: "My OIDC Provider",
				clientId: "my-client-id",
				clientSecret: "my-client-secret",
				issuer: "https://invalid-provider.example.com",
			},
		});

		expect(res.statusCode).toBe(400);
		expect(JSON.parse(res.payload).error).toBe("Invalid issuer URL");
	});
});

// ===========================================================================
// POST /auth/oidc/login
// ===========================================================================

describe("POST /auth/oidc/login", () => {
	it("returns authorization URL when provider is configured", async () => {
		mockPrisma.oIDCProvider.findFirst.mockResolvedValue(makeOidcProvider());

		const res = await app.inject({
			method: "POST",
			url: "/auth/oidc/login",
		});

		expect(res.statusCode).toBe(200);
		const body = JSON.parse(res.payload);
		expect(body.authorizationUrl).toBeDefined();
		expect(body.authorizationUrl).toContain("provider.example.com");

		// OIDCProvider should have been constructed with decrypted secret
		expect(MockOIDCProvider.mockGetAuthorizationUrl).toHaveBeenCalled();
	});

	it("returns 400 when no OIDC provider is configured", async () => {
		mockPrisma.oIDCProvider.findFirst.mockResolvedValue(null);

		const res = await app.inject({
			method: "POST",
			url: "/auth/oidc/login",
		});

		expect(res.statusCode).toBe(400);
		expect(JSON.parse(res.payload).error).toContain("not configured");
	});

	it("returns 500 when authorization URL generation fails", async () => {
		mockPrisma.oIDCProvider.findFirst.mockResolvedValue(makeOidcProvider());
		MockOIDCProvider.mockGetAuthorizationUrl.mockRejectedValueOnce(
			new Error("Discovery endpoint unreachable"),
		);

		const res = await app.inject({
			method: "POST",
			url: "/auth/oidc/login",
		});

		expect(res.statusCode).toBe(500);
		expect(JSON.parse(res.payload).error).toContain("Failed to initiate OIDC login");
		expect(JSON.parse(res.payload).hint).toBeDefined();
	});
});

// ===========================================================================
// GET /auth/oidc/callback — state validation
// ===========================================================================

describe("GET /auth/oidc/callback", () => {
	it("holds the restore barrier while stale OIDC provider authority is in flight", async () => {
		mockPrisma.oIDCProvider.findFirst.mockResolvedValue(makeOidcProvider());
		let releaseExchange: ((tokens: { access_token: string; id_token: string }) => void) | undefined;
		mockExchangeCode.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					releaseExchange = resolve;
				}),
		);

		const login = await app.inject({
			method: "POST",
			url: "/auth/oidc/login",
		});
		const authorizationUrl = new URL(JSON.parse(login.payload).authorizationUrl);
		const state = authorizationUrl.searchParams.get("state");

		const callback = app.inject({
			method: "GET",
			url: `/auth/oidc/callback?code=mock-auth-code&state=${encodeURIComponent(state ?? "")}`,
		});
		try {
			await vi.waitFor(() => expect(mockExchangeCode).toHaveBeenCalledOnce());

			const restoreWork = vi.fn();
			await expect(withCleanupMaintenanceGuard(async () => restoreWork())).rejects.toMatchObject({
				statusCode: 409,
			});
			expect(restoreWork).not.toHaveBeenCalled();
		} finally {
			releaseExchange?.({
				access_token: "mock-access-token",
				id_token: "mock-id-token",
			});
			await callback;
		}
	});

	it("keeps restore excluded while detached connection warming retains old authority", async () => {
		mockPrisma.oIDCProvider.findFirst.mockResolvedValue(makeOidcProvider());
		let releaseWarmup!: () => void;
		const warmupBlocked = new Promise<void>((resolve) => {
			releaseWarmup = resolve;
		});
		mockWarmConnectionsForUser.mockReturnValueOnce(warmupBlocked);

		const login = await app.inject({
			method: "POST",
			url: "/auth/oidc/login",
		});
		const authorizationUrl = new URL(JSON.parse(login.payload).authorizationUrl);
		const state = authorizationUrl.searchParams.get("state");

		let callbackStatus: number | undefined;
		const callback = app
			.inject({
				method: "GET",
				url: `/auth/oidc/callback?code=mock-auth-code&state=${encodeURIComponent(state ?? "")}`,
			})
			.then((response: { statusCode: number }) => {
				callbackStatus = response.statusCode;
				return response;
			});
		const restoreWork = vi.fn();
		try {
			await vi.waitFor(() => expect(callbackStatus).toBe(302));
			expect(mockWarmConnectionsForUser).toHaveBeenCalledOnce();
			await expect(withCleanupMaintenanceGuard(async () => restoreWork())).rejects.toMatchObject({
				statusCode: 409,
			});
			expect(restoreWork).not.toHaveBeenCalled();
		} finally {
			releaseWarmup();
			await warmupBlocked;
			await callback;
		}

		await vi.waitFor(async () => {
			await expect(withCleanupMaintenanceGuard(restoreWork)).resolves.toBeUndefined();
		});
		expect(restoreWork).toHaveBeenCalledOnce();
	});

	it("links the OIDC identity to the authenticated admin who initiated the flow", async () => {
		mockPrisma.oIDCProvider.findFirst.mockResolvedValue(makeOidcProvider());
		mockPrisma.oIDCAccount.create.mockResolvedValue({
			providerUserId: "provider-user-1",
			user: { id: "admin-user", username: "admin" },
		});

		const login = await app.inject({
			method: "POST",
			url: "/auth/oidc/login",
			headers: { "x-test-current-user": "admin-user" },
			payload: { intent: "link" },
		});
		const authorizationUrl = new URL(JSON.parse(login.payload).authorizationUrl);
		const state = authorizationUrl.searchParams.get("state");

		const callback = await app.inject({
			method: "GET",
			url: `/auth/oidc/callback?code=mock-auth-code&state=${encodeURIComponent(state ?? "")}`,
			headers: { "x-test-current-user": "admin-user" },
		});

		expect(callback.statusCode).toBe(302);
		expect(callback.headers.location).toBe("/settings#authentication");
		expect(mockPrisma.oIDCProvider.updateMany).toHaveBeenCalledWith({
			where: {
				id: 1,
				enabled: true,
				clientId: "test-client-id",
				encryptedClientSecret: "encrypted-secret",
				clientSecretIv: "mock-iv",
				issuer: "https://provider.example.com",
				redirectUri: "http://localhost:3000/auth/oidc/callback",
				scopes: "openid,email,profile",
				createdAt: new Date("2026-07-29T00:00:00.000Z"),
			},
			data: { updatedAt: expect.any(Date) },
		});
		expect(mockPrisma.oIDCAccount.deleteMany).toHaveBeenCalledWith({
			where: { userId: "admin-user" },
		});
		expect(mockPrisma.oIDCAccount.create).toHaveBeenCalledWith({
			data: {
				providerUserId: "provider-user-1",
				userId: "admin-user",
			},
		});
		expect(mockSessionService.rotateActiveSession).toHaveBeenCalledWith(
			"admin-session-token",
			"admin-user",
			expect.any(Object),
			{
				onRotate: expect.any(Function),
				revokeOtherSessions: true,
			},
		);
	});

	it("does not recreate an OIDC link after the provider changes or is deleted", async () => {
		mockPrisma.oIDCProvider.findFirst.mockResolvedValue(makeOidcProvider());
		mockPrisma.oIDCProvider.updateMany.mockResolvedValueOnce({ count: 0 });

		const login = await app.inject({
			method: "POST",
			url: "/auth/oidc/login",
			headers: { "x-test-current-user": "admin-user" },
			payload: { intent: "link" },
		});
		const authorizationUrl = new URL(JSON.parse(login.payload).authorizationUrl);
		const state = authorizationUrl.searchParams.get("state");

		const callback = await app.inject({
			method: "GET",
			url: `/auth/oidc/callback?code=mock-auth-code&state=${encodeURIComponent(state ?? "")}`,
			headers: { "x-test-current-user": "admin-user" },
		});

		expect(callback.statusCode).toBe(409);
		expect(JSON.parse(callback.payload).error).toContain("provider changed");
		expect(mockPrisma.oIDCAccount.deleteMany).not.toHaveBeenCalled();
		expect(mockPrisma.oIDCAccount.create).not.toHaveBeenCalled();
		expect(mockSessionService.attachCookie).not.toHaveBeenCalled();
	});

	it("invalidates a pending account link when the initiating session is no longer active", async () => {
		mockPrisma.oIDCProvider.findFirst.mockResolvedValue(makeOidcProvider());

		const login = await app.inject({
			method: "POST",
			url: "/auth/oidc/login",
			headers: { "x-test-current-user": "admin-user" },
			payload: { intent: "link" },
		});
		const authorizationUrl = new URL(JSON.parse(login.payload).authorizationUrl);
		const state = authorizationUrl.searchParams.get("state");

		const callback = await app.inject({
			method: "GET",
			url: `/auth/oidc/callback?code=mock-auth-code&state=${encodeURIComponent(state ?? "")}`,
		});

		expect(callback.statusCode).toBe(401);
		expect(JSON.parse(callback.payload).error).toContain("session is no longer active");
		expect(mockPrisma.oIDCAccount.create).not.toHaveBeenCalled();
		expect(mockSessionService.createSession).not.toHaveBeenCalled();
	});

	it("does not link or mint a session when the initiating session is revoked during the OIDC exchange", async () => {
		mockPrisma.oIDCProvider.findFirst.mockResolvedValue(makeOidcProvider());
		mockSessionService.rotateActiveSession.mockResolvedValueOnce(null);

		const login = await app.inject({
			method: "POST",
			url: "/auth/oidc/login",
			headers: { "x-test-current-user": "admin-user" },
			payload: { intent: "link" },
		});
		const authorizationUrl = new URL(JSON.parse(login.payload).authorizationUrl);
		const state = authorizationUrl.searchParams.get("state");

		const callback = await app.inject({
			method: "GET",
			url: `/auth/oidc/callback?code=mock-auth-code&state=${encodeURIComponent(state ?? "")}`,
			headers: { "x-test-current-user": "admin-user" },
		});

		expect(callback.statusCode).toBe(401);
		expect(JSON.parse(callback.payload).error).toContain("session is no longer active");
		expect(mockPrisma.oIDCAccount.deleteMany).not.toHaveBeenCalled();
		expect(mockPrisma.oIDCAccount.create).not.toHaveBeenCalled();
		expect(mockSessionService.createSession).not.toHaveBeenCalled();
		expect(mockSessionService.attachCookie).not.toHaveBeenCalled();
	});

	it("tests only an OIDC identity already linked to the authenticated admin", async () => {
		mockPrisma.oIDCProvider.findFirst.mockResolvedValue(makeOidcProvider());

		const login = await app.inject({
			method: "POST",
			url: "/auth/oidc/login",
			headers: { "x-test-current-user": "admin-user" },
			payload: { intent: "test" },
		});
		const authorizationUrl = new URL(JSON.parse(login.payload).authorizationUrl);
		const state = authorizationUrl.searchParams.get("state");

		const callback = await app.inject({
			method: "GET",
			url: `/auth/oidc/callback?code=mock-auth-code&state=${encodeURIComponent(state ?? "")}`,
			headers: { "x-test-current-user": "admin-user" },
		});

		expect(callback.statusCode).toBe(401);
		expect(JSON.parse(callback.payload).error).toContain("not linked");
		expect(mockPrisma.oIDCAccount.create).not.toHaveBeenCalled();
		expect(mockSessionService.createSession).not.toHaveBeenCalled();
	});

	it("successfully tests an OIDC identity already linked to the authenticated admin", async () => {
		mockPrisma.oIDCProvider.findFirst.mockResolvedValue(makeOidcProvider());
		mockPrisma.oIDCAccount.findUnique.mockResolvedValue({
			id: "linked-account-1",
			userId: "admin-user",
			providerUserId: "provider-user-1",
			user: { id: "admin-user", username: "admin" },
		});

		const login = await app.inject({
			method: "POST",
			url: "/auth/oidc/login",
			headers: { "x-test-current-user": "admin-user" },
			payload: { intent: "test" },
		});
		const authorizationUrl = new URL(JSON.parse(login.payload).authorizationUrl);
		const state = authorizationUrl.searchParams.get("state");

		const callback = await app.inject({
			method: "GET",
			url: `/auth/oidc/callback?code=mock-auth-code&state=${encodeURIComponent(state ?? "")}`,
			headers: { "x-test-current-user": "admin-user" },
		});

		expect(callback.statusCode).toBe(302);
		expect(callback.headers.location).toBe("/settings#authentication");
		expect(mockPrisma.oIDCAccount.create).not.toHaveBeenCalled();
		expect(mockSessionService.rotateActiveSession).toHaveBeenCalledWith(
			"admin-session-token",
			"admin-user",
			expect.any(Object),
			{ onRotate: expect.any(Function) },
		);
		expect(mockPrisma.oIDCProvider.updateMany).toHaveBeenCalledWith({
			where: {
				id: 1,
				enabled: true,
				clientId: "test-client-id",
				encryptedClientSecret: "encrypted-secret",
				clientSecretIv: "mock-iv",
				issuer: "https://provider.example.com",
				redirectUri: "http://localhost:3000/auth/oidc/callback",
				scopes: "openid,email,profile",
				createdAt: new Date("2026-07-29T00:00:00.000Z"),
			},
			data: { updatedAt: expect.any(Date) },
		});
		expect(mockSessionService.attachCookie).toHaveBeenCalledWith(
			expect.anything(),
			"mock-session-token",
			true,
			new Date("2026-07-30T00:00:00.000Z"),
		);
	});

	it("does not report a successful account test after the provider changes", async () => {
		mockPrisma.oIDCProvider.findFirst.mockResolvedValue(makeOidcProvider());
		mockPrisma.oIDCAccount.findUnique.mockResolvedValue({
			id: "linked-account-1",
			userId: "admin-user",
			providerUserId: "provider-user-1",
			user: { id: "admin-user", username: "admin" },
		});
		mockPrisma.oIDCProvider.updateMany.mockResolvedValueOnce({ count: 0 });

		const login = await app.inject({
			method: "POST",
			url: "/auth/oidc/login",
			headers: { "x-test-current-user": "admin-user" },
			payload: { intent: "test" },
		});
		const authorizationUrl = new URL(JSON.parse(login.payload).authorizationUrl);
		const state = authorizationUrl.searchParams.get("state");

		const callback = await app.inject({
			method: "GET",
			url: `/auth/oidc/callback?code=mock-auth-code&state=${encodeURIComponent(state ?? "")}`,
			headers: { "x-test-current-user": "admin-user" },
		});

		expect(callback.statusCode).toBe(409);
		expect(JSON.parse(callback.payload).error).toContain("provider changed");
		expect(mockSessionService.attachCookie).not.toHaveBeenCalled();
	});

	it("revalidates an ordinary OIDC login in the session-creation transaction", async () => {
		mockPrisma.oIDCProvider.findFirst.mockResolvedValue(makeOidcProvider());
		mockPrisma.oIDCAccount.findUnique.mockResolvedValue({
			id: "linked-account-1",
			userId: "admin-user",
			providerUserId: "provider-user-1",
			user: { id: "admin-user", username: "admin" },
		});

		const login = await app.inject({
			method: "POST",
			url: "/auth/oidc/login",
		});
		const authorizationUrl = new URL(JSON.parse(login.payload).authorizationUrl);
		const state = authorizationUrl.searchParams.get("state");

		const callback = await app.inject({
			method: "GET",
			url: `/auth/oidc/callback?code=mock-auth-code&state=${encodeURIComponent(state ?? "")}`,
		});

		expect(callback.statusCode).toBe(302);
		expect(mockPrisma.oIDCAccount.updateMany).toHaveBeenCalledWith({
			where: {
				id: "linked-account-1",
				providerUserId: "provider-user-1",
				userId: "admin-user",
			},
			data: { updatedAt: expect.any(Date) },
		});
		expect(mockPrisma.$executeRaw).toHaveBeenCalledTimes(1);
		expect(mockPrisma.oIDCProvider.updateMany).not.toHaveBeenCalled();
		expect(mockPrisma.oIDCProvider.findFirst).toHaveBeenLastCalledWith({
			where: {
				id: 1,
				enabled: true,
				clientId: "test-client-id",
				encryptedClientSecret: "encrypted-secret",
				clientSecretIv: "mock-iv",
				issuer: "https://provider.example.com",
				redirectUri: "http://localhost:3000/auth/oidc/callback",
				scopes: "openid,email,profile",
				createdAt: new Date("2026-07-29T00:00:00.000Z"),
			},
			select: { updatedAt: true },
		});
		expect(mockSessionService.createSessionIfAuthorized).toHaveBeenCalledWith(
			"admin-user",
			true,
			expect.any(Object),
			expect.any(Function),
		);
	});

	it("does not mint an ordinary login session after Relink removes the old identity", async () => {
		mockPrisma.oIDCProvider.findFirst.mockResolvedValue(makeOidcProvider());
		mockPrisma.oIDCAccount.findUnique.mockResolvedValue({
			id: "linked-account-1",
			userId: "admin-user",
			providerUserId: "provider-user-1",
			user: { id: "admin-user", username: "admin" },
		});
		mockPrisma.oIDCAccount.updateMany.mockResolvedValueOnce({ count: 0 });

		const login = await app.inject({
			method: "POST",
			url: "/auth/oidc/login",
		});
		const authorizationUrl = new URL(JSON.parse(login.payload).authorizationUrl);
		const state = authorizationUrl.searchParams.get("state");

		const callback = await app.inject({
			method: "GET",
			url: `/auth/oidc/callback?code=mock-auth-code&state=${encodeURIComponent(state ?? "")}`,
		});

		expect(callback.statusCode).toBe(401);
		expect(JSON.parse(callback.payload).error).toContain("no longer linked");
		expect(mockSessionService.createSession).not.toHaveBeenCalled();
		expect(mockSessionService.attachCookie).not.toHaveBeenCalled();
	});

	it("does not mint an ordinary login session after the provider configuration changes", async () => {
		mockPrisma.oIDCProvider.findFirst.mockResolvedValue(makeOidcProvider());
		mockPrisma.oIDCAccount.findUnique.mockResolvedValue({
			id: "linked-account-1",
			userId: "admin-user",
			providerUserId: "provider-user-1",
			user: { id: "admin-user", username: "admin" },
		});

		const login = await app.inject({
			method: "POST",
			url: "/auth/oidc/login",
		});
		const authorizationUrl = new URL(JSON.parse(login.payload).authorizationUrl);
		const state = authorizationUrl.searchParams.get("state");

		mockPrisma.oIDCProvider.findFirst
			.mockResolvedValueOnce(makeOidcProvider())
			.mockResolvedValueOnce(null);
		const callback = await app.inject({
			method: "GET",
			url: `/auth/oidc/callback?code=mock-auth-code&state=${encodeURIComponent(state ?? "")}`,
		});

		expect(callback.statusCode).toBe(401);
		expect(JSON.parse(callback.payload).error).toContain("no longer linked");
		expect(mockPrisma.$executeRaw).toHaveBeenCalledTimes(1);
		expect(mockPrisma.oIDCAccount.updateMany).not.toHaveBeenCalled();
		expect(mockSessionService.attachCookie).not.toHaveBeenCalled();
	});

	it("allows simultaneous callbacks from the same unchanged provider snapshot", async () => {
		mockPrisma.oIDCProvider.findFirst.mockResolvedValue(makeOidcProvider());
		mockPrisma.oIDCAccount.findUnique.mockResolvedValue({
			id: "linked-account-1",
			userId: "admin-user",
			providerUserId: "provider-user-1",
			user: { id: "admin-user", username: "admin" },
		});

		const firstLogin = await app.inject({
			method: "POST",
			url: "/auth/oidc/login",
		});
		const secondLogin = await app.inject({
			method: "POST",
			url: "/auth/oidc/login",
		});
		const firstState = new URL(JSON.parse(firstLogin.payload).authorizationUrl).searchParams.get(
			"state",
		);
		const secondState = new URL(JSON.parse(secondLogin.payload).authorizationUrl).searchParams.get(
			"state",
		);

		const [firstCallback, secondCallback] = await Promise.all([
			app.inject({
				method: "GET",
				url: `/auth/oidc/callback?code=first-code&state=${encodeURIComponent(firstState ?? "")}`,
			}),
			app.inject({
				method: "GET",
				url: `/auth/oidc/callback?code=second-code&state=${encodeURIComponent(secondState ?? "")}`,
			}),
		]);

		expect(firstCallback.statusCode).toBe(302);
		expect(secondCallback.statusCode).toBe(302);
		expect(mockPrisma.$executeRaw).toHaveBeenCalledTimes(2);
		expect(mockPrisma.oIDCProvider.updateMany).not.toHaveBeenCalled();
	});

	it("still refuses an unlinked OIDC identity when no authenticated admin initiated the flow", async () => {
		mockPrisma.oIDCProvider.findFirst.mockResolvedValue(makeOidcProvider());
		mockPrisma.user.count.mockResolvedValue(1);

		const login = await app.inject({
			method: "POST",
			url: "/auth/oidc/login",
		});
		const authorizationUrl = new URL(JSON.parse(login.payload).authorizationUrl);
		const state = authorizationUrl.searchParams.get("state");

		const callback = await app.inject({
			method: "GET",
			url: `/auth/oidc/callback?code=mock-auth-code&state=${encodeURIComponent(state ?? "")}`,
		});

		expect(callback.statusCode).toBe(401);
		expect(JSON.parse(callback.payload).error).toContain(
			"Cannot sign in with an unlinked OIDC account",
		);
		expect(mockPrisma.oIDCAccount.create).not.toHaveBeenCalled();
	});

	it("refuses to relink an OIDC identity owned by a different account", async () => {
		mockPrisma.oIDCProvider.findFirst.mockResolvedValue(makeOidcProvider());
		mockPrisma.oIDCAccount.findUnique.mockResolvedValue({
			id: "linked-account-1",
			userId: "admin-user",
			providerUserId: "provider-user-1",
			user: { id: "different-user", username: "different-admin" },
		});

		const login = await app.inject({
			method: "POST",
			url: "/auth/oidc/login",
			headers: { "x-test-current-user": "admin-user" },
			payload: { intent: "link" },
		});
		const authorizationUrl = new URL(JSON.parse(login.payload).authorizationUrl);
		const state = authorizationUrl.searchParams.get("state");

		const callback = await app.inject({
			method: "GET",
			url: `/auth/oidc/callback?code=mock-auth-code&state=${encodeURIComponent(state ?? "")}`,
			headers: { "x-test-current-user": "admin-user" },
		});

		expect(callback.statusCode).toBe(409);
		expect(JSON.parse(callback.payload).error).toContain("already linked");
		expect(mockPrisma.oIDCAccount.create).not.toHaveBeenCalled();
		expect(mockSessionService.createSession).not.toHaveBeenCalled();
	});

	it("returns 400 with invalid state (CSRF protection)", async () => {
		const res = await app.inject({
			method: "GET",
			url: "/auth/oidc/callback?code=mock-auth-code&state=invalid-state-value",
		});

		expect(res.statusCode).toBe(400);
		expect(JSON.parse(res.payload).error).toContain("Invalid or expired state");

		// No session should have been created
		expect(mockSessionService.createSession).not.toHaveBeenCalled();
	});

	it("returns 400 when code is missing from callback", async () => {
		const res = await app.inject({
			method: "GET",
			url: "/auth/oidc/callback?state=some-state",
		});

		expect(res.statusCode).toBe(400);
		expect(JSON.parse(res.payload).error).toContain("Invalid callback parameters");
	});

	it.each([
		"/auth/oidc/callback?error=access_denied&error_description=provider-detail",
		"/auth/oidc/callback?code=private-code&state=invalid-state-value",
	])("shows a safe return action for a failed browser callback %s", async (url) => {
		const res = await app.inject({
			method: "GET",
			url,
			headers: { "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" },
		});

		expect(res.statusCode).toBe(400);
		expect(res.headers["content-type"]).toContain("text/html");
		expect(res.headers["cache-control"]).toBe("no-store");
		expect(res.headers["referrer-policy"]).toBe("no-referrer");
		expect(res.payload).toContain("Sign-in could not be completed");
		expect(res.payload).toContain('<a href="/">Return to Arr Dashboard</a>');
		expect(res.payload).not.toMatch(/provider-detail|private-code|invalid-state-value/);
		expect(mockSessionService.createSession).not.toHaveBeenCalled();
	});

	it("returns 400 when provider returns an error", async () => {
		const res = await app.inject({
			method: "GET",
			url: "/auth/oidc/callback?error=access_denied&error_description=User+denied+access",
		});

		expect(res.statusCode).toBe(400);
		expect(JSON.parse(res.payload).error).toContain("access_denied");
		expect(JSON.parse(res.payload).details).toContain("User denied access");
	});
});
