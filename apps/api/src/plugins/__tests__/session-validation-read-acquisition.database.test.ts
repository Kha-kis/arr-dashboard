import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import fastifyCookie from "@fastify/cookie";
import Database from "better-sqlite3";
import Fastify from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ApiEnv } from "../../config/env.js";
import { SessionService } from "../../lib/auth/session.js";
import {
	getRestoreRuntimeClientContext,
	getRestoreRuntimeShutdownStatus,
	isRestoreRuntimeContention,
} from "../../lib/backup/restore-runtime-admission.js";
import { createRuntimeSessionMetadataPrismaClient } from "../../lib/backup/restore-runtime-client.js";
import { createNotificationOutboxNativeFixture } from "../../lib/notifications/__tests__/notification-outbox-native-fixture.js";
import { registerSessionValidationHook } from "../../server.js";

// Observe the real wait, including the reason it settles on socket close.
vi.mock("node:timers/promises", { spy: true });

const hash = (token: string) => createHash("sha256").update(token).digest("hex");
const token = "synthetic-only-session-read-token";
const uncommittedToken = "synthetic-only-uncommitted-session-token";
const disposals: Array<() => Promise<void>> = [];

afterEach(async () => {
	for (const dispose of disposals.splice(0).reverse()) await dispose();
});

async function boot() {
	const native = await createNotificationOutboxNativeFixture();
	expect(native.engine).toBe("sqlite");
	const sibling = await native.createOwner();
	await native.run(async () => {
		await native.prisma.user.update({
			where: { id: native.userId },
			data: { username: "synthetic-committed-owner", mustChangePassword: false },
		});
		await native.prisma.session.create({
			data: {
				id: hash(token),
				userId: native.userId,
				expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
				lastAccessedAt: new Date(0),
			},
		});
	});
	const metadata = createRuntimeSessionMetadataPrismaClient(native.runtime);
	const app = Fastify({ logger: false });
	const sessionService = new SessionService(
		native.prisma,
		{ SESSION_COOKIE_NAME: "fixture_session" } as ApiEnv,
		app.log,
		metadata.prisma,
	);
	app.decorate("restoreRuntime", native.runtime);
	app.decorate("sessionService", sessionService);
	app.decorateRequest("currentUser", null);
	app.decorateRequest("sessionToken", null);
	await app.register(fastifyCookie, {
		secret: "synthetic-only-cookie-signing-secret-32bytes",
		hook: "onRequest",
	});
	registerSessionValidationHook(app);
	app.post("/synthetic-protected", async () => ({ ok: true }));
	app.get("/synthetic-protected", async (request, reply) => {
		if (!request.currentUser) return reply.status(401).send({ error: "Unauthenticated" });
		return {
			id: request.currentUser.id,
			username: request.currentUser.username,
			mustChangePassword: request.currentUser.mustChangePassword,
		};
	});
	app.addHook("preClose", async () => sessionService.closeValidationAdmission());
	app.addHook("onClose", async () => {
		await sessionService.drainValidations();
		await metadata.close();
	});
	await app.ready();
	disposals.push(async () => {
		await app.close();
		await native.run(async () => {
			const where = { id: { in: [native.userId, sibling.userId] } };
			expect((await native.prisma.user.deleteMany({ where })).count).toBe(2);
			expect(await native.prisma.user.count({ where })).toBe(0);
		});
		await native.close();
	});
	return {
		native,
		sibling,
		app,
		request: (value = token, invalidSignature = false) =>
			app.inject({
				url: "/synthetic-protected",
				headers: {
					cookie: `fixture_session=${encodeURIComponent(
						invalidSignature ? `${app.signCookie(value)}tampered` : app.signCookie(value),
					)}`,
				},
			}),
	};
}

describe.skipIf(process.env.NOTIFICATION_OUTBOX_TEST_ENGINE === "postgresql")(
	"session validation read acquisition",
	() => {
		// Release the real DELETE writer at a proved refusal, without racing
		// a timer. The valid session needs both fresh attempts. Revoking the
		// session instead must take effect on the first successful proof.
		it.each(["release", "revoke"] as const)(
			"checks current credentials once after contention (%s)",
			async (action) => {
				const { app, native, request } = await boot();
				const validate = vi.spyOn(app.sessionService, "validateRequest");
				const { databaseUrl } = getRestoreRuntimeClientContext(native.runtime);
				const writer = new Database(databaseUrl.slice(5), { fileMustExist: true, timeout: 0 });
				const releaseAfter = action === "release" ? 2 : 1;
				let refused = 0;
				try {
					expect(writer.pragma("journal_mode", { simple: true })).toBe("delete");
					writer.exec("BEGIN EXCLUSIVE");
					if (action === "revoke")
						writer.prepare("DELETE FROM sessions WHERE id = ?").run(hash(token));
					app.restoreRuntime = {
						...native.runtime,
						async runIndependentOperation(operation, source) {
							try {
								return await native.runtime.runIndependentOperation(operation, source);
							} catch (error) {
								if (isRestoreRuntimeContention(error)) {
									expect(source).toBe("session-validation");
									expect(validate).not.toHaveBeenCalled();
									expect(getRestoreRuntimeShutdownStatus(native.runtime).activeOperations).toBe(0);
									refused++;
									if (refused === releaseAfter) writer.exec("COMMIT");
								}
								throw error;
							}
						},
					};
					const response = await request();
					expect(refused).toBe(releaseAfter);
					expect(response.statusCode).toBe(action === "revoke" ? 401 : 200);
					expect(validate).toHaveBeenCalledTimes(1);
					if (action === "release") expect(response.json().id).toBe(native.userId);
				} finally {
					writer.close();
				}
			},
			20_000,
		);

		it.each([
			["release", 900, 0],
			["revoke", 900, 0],
			["late callback", 900, 0],
			["late writer", 650, 0],
			["release", 793, 18],
			["revoke", 793, 18],
		] as const)(
			"uses the remaining admission time after two slow refusals (%s, %i ms elapsed, %i ms late)",
			async (outcome, elapsed, timerLag) => {
				const { app, native, request } = await boot();
				const { databaseUrl } = getRestoreRuntimeClientContext(native.runtime);
				const writer = new Database(databaseUrl.slice(5), { fileMustExist: true, timeout: 0 });
				const validate = vi.spyOn(app.sessionService, "validateRequest");
				const now = performance.now.bind(performance);
				const clock = vi.spyOn(performance, "now");
				let attempts = 0;
				let firstProofAt = 0;
				try {
					writer.exec("BEGIN EXCLUSIVE");
					if (outcome === "revoke")
						writer.prepare("DELETE FROM sessions WHERE id = ?").run(hash(token));
					app.restoreRuntime = {
						...native.runtime,
						async runIndependentOperation(operation, source) {
							attempts++;
							if (attempts === 1) firstProofAt = now();
							if (attempts === 3 && outcome === "late writer") writer.exec("COMMIT");
							expect(validate).not.toHaveBeenCalled();
							if (attempts === 3 && outcome === "late callback") {
								// Time can run out inside the final proof, before validation starts.
								clock.mockImplementation(() => now() + 2_001);
							}
							try {
								return await native.runtime.runIndependentOperation(operation, source);
							} catch (error) {
								if (attempts === 2 && isRestoreRuntimeContention(error)) {
									if (outcome !== "late writer") writer.exec("COMMIT");
									// Model time spent queuing for the first two real proofs.
									const resumed = now();
									clock.mockImplementation(() => firstProofAt + elapsed + (now() - resumed));
									vi.mocked(delay).mockClear();
									if (timerLag) {
										// A 1,200 ms timer can fit by 7 ms and still wake too late.
										vi.mocked(delay).mockImplementationOnce(async (ms = 0) => {
											const wake = now();
											clock.mockImplementation(
												() => firstProofAt + elapsed + ms + timerLag + (now() - wake),
											);
										});
									}
								}
								throw error;
							}
						},
					};
					const response = await request();
					expect(attempts).toBe(3);
					if (outcome === "late writer") expect(vi.mocked(delay).mock.calls[0]?.[0]).toBe(1_200);
					expect(getRestoreRuntimeShutdownStatus(native.runtime).activeOperations).toBe(0);
					if (outcome === "late callback") {
						expect(response.statusCode).toBe(503);
						expect(validate).not.toHaveBeenCalled();
					} else {
						expect(response.statusCode).toBe(outcome === "revoke" ? 401 : 200);
						expect(validate).toHaveBeenCalledTimes(1);
						if (outcome !== "revoke") expect(response.json().id).toBe(native.userId);
					}
				} finally {
					vi.mocked(delay).mockReset();
					clock.mockRestore();
					validate.mockRestore();
					writer.close();
				}
			},
			20_000,
		);

		it.each(["POST", "HEAD"] as const)(
			"bounds %s proofs under sustained contention",
			async (method) => {
				const { app, native } = await boot();
				const { databaseUrl } = getRestoreRuntimeClientContext(native.runtime);
				const writer = new Database(databaseUrl.slice(5), { fileMustExist: true, timeout: 0 });
				const validate = vi.spyOn(app.sessionService, "validateRequest");
				let attempts = 0;
				app.restoreRuntime = {
					...native.runtime,
					runIndependentOperation(operation, source) {
						attempts++;
						return native.runtime.runIndependentOperation(operation, source);
					},
				};
				try {
					writer.exec("BEGIN EXCLUSIVE");
					const response = await app.inject({ method, url: "/synthetic-protected" });
					expect(response.statusCode).toBe(503);
					if (method === "POST") expect(attempts).toBe(1);
					else {
						expect(attempts).toBeGreaterThan(1);
						expect(attempts).toBeLessThanOrEqual(3);
					}
					expect(getRestoreRuntimeShutdownStatus(native.runtime).activeOperations).toBe(0);
					expect(validate).not.toHaveBeenCalled();
				} finally {
					writer.close();
				}
			},
			20_000,
		);

		it("does not replay validation when the proof error arrives after entry", async () => {
			const { app, native, request } = await boot();
			const { databaseUrl } = getRestoreRuntimeClientContext(native.runtime);
			const writer = new Database(databaseUrl.slice(5), { fileMustExist: true, timeout: 0 });
			let refusal: unknown;
			try {
				writer.exec("BEGIN EXCLUSIVE");
				refusal = await native.runtime
					.runIndependentOperation(() => undefined, "session-validation")
					.catch((error: unknown) => error);
				expect(isRestoreRuntimeContention(refusal)).toBe(true);
			} finally {
				writer.close();
			}
			const validate = vi.spyOn(app.sessionService, "validateRequest");
			app.restoreRuntime = {
				...native.runtime,
				async runIndependentOperation(operation, source) {
					await native.runtime.runIndependentOperation(operation, source);
					throw refusal;
				},
			};
			expect((await request()).statusCode).toBe(503);
			expect(validate).toHaveBeenCalledTimes(1);
		}, 20_000);

		it.each(["closing", "replacement"] as const)(
			"stops a waiting read on runtime %s",
			async (cause) => {
				const { app, native, request } = await boot();
				const { databaseUrl } = getRestoreRuntimeClientContext(native.runtime);
				const writer = new Database(databaseUrl.slice(5), { fileMustExist: true, timeout: 0 });
				const validate = vi.spyOn(app.sessionService, "validateRequest");
				let attempts = 0;
				let closing: Promise<void> | undefined;
				app.restoreRuntime = {
					...native.runtime,
					async runIndependentOperation(operation, source) {
						attempts++;
						try {
							return await native.runtime.runIndependentOperation(operation, source);
						} catch (error) {
							if (isRestoreRuntimeContention(error)) {
								writer.exec("ROLLBACK");
								setImmediate(() => {
									if (cause === "closing") closing = app.close();
									else app.restoreRuntime = native.runtime;
								});
							}
							throw error;
						}
					},
				};
				try {
					writer.exec("BEGIN EXCLUSIVE");
					expect((await request()).statusCode).toBe(503);
					if (cause === "closing") {
						expect(closing).toBeDefined();
						await closing;
					} else expect(app.restoreRuntime).toBe(native.runtime);
					expect(attempts).toBe(1);
					expect(validate).not.toHaveBeenCalled();
				} finally {
					writer.close();
				}
			},
			20_000,
		);

		it("cancels the admission wait when the client disconnects", async () => {
			const { app, native } = await boot();
			const { databaseUrl } = getRestoreRuntimeClientContext(native.runtime);
			const address = await app.listen({ host: "127.0.0.1", port: 0 });
			const client = new AbortController();
			const validate = vi.spyOn(app.sessionService, "validateRequest");
			const writer = new Database(databaseUrl.slice(5), { fileMustExist: true, timeout: 0 });
			const wait = vi.mocked(delay);
			let attempts = 0;
			app.restoreRuntime = {
				...native.runtime,
				async runIndependentOperation(operation, source) {
					attempts++;
					try {
						return await native.runtime.runIndependentOperation(operation, source);
					} catch (error) {
						if (isRestoreRuntimeContention(error)) {
							writer.exec("ROLLBACK");
							// Disconnect on the next turn, after the hook has armed its wait.
							wait.mockClear();
							setImmediate(() => client.abort());
						}
						throw error;
					}
				},
			};
			try {
				writer.exec("BEGIN EXCLUSIVE");
				await expect(
					fetch(`${address}/synthetic-protected`, {
						signal: AbortSignal.any([client.signal, AbortSignal.timeout(5_000)]),
						headers: { cookie: `fixture_session=${encodeURIComponent(app.signCookie(token))}` },
					}),
				).rejects.toMatchObject({ name: "AbortError" });
				// Checking for a destroyed response after a full wait would prevent
				// a second proof too. Confirm the actual timer was interrupted.
				const index = wait.mock.calls.findIndex(([ms]) => ms === 200);
				expect(index).toBeGreaterThanOrEqual(0);
				await expect(wait.mock.results[index]?.value).rejects.toMatchObject({ name: "AbortError" });
				expect(attempts).toBe(1);
				expect(validate).not.toHaveBeenCalled();
				expect(getRestoreRuntimeShutdownStatus(native.runtime).activeOperations).toBe(0);
			} finally {
				wait.mockClear();
				writer.close();
			}
		}, 20_000);

		it("does not request another proof after the admission deadline", async () => {
			const { app, native, request } = await boot();
			const { databaseUrl } = getRestoreRuntimeClientContext(native.runtime);
			const writer = new Database(databaseUrl.slice(5), { fileMustExist: true, timeout: 0 });
			const validate = vi.spyOn(app.sessionService, "validateRequest");
			const clock = vi.spyOn(performance, "now");
			let attempts = 0;
			app.restoreRuntime = {
				...native.runtime,
				async runIndependentOperation(operation, source) {
					attempts++;
					try {
						return await native.runtime.runIndependentOperation(operation, source);
					} catch (error) {
						if (isRestoreRuntimeContention(error) && attempts === 2) {
							writer.exec("ROLLBACK");
							// Advance only the monotonic clock, leaving the SQLite timers real.
							const expired = performance.now() + 2_001;
							clock.mockReturnValue(expired);
						}
						throw error;
					}
				},
			};
			try {
				writer.exec("BEGIN EXCLUSIVE");
				expect((await request()).statusCode).toBe(503);
				expect(attempts).toBe(2);
				expect(validate).not.toHaveBeenCalled();
				expect(getRestoreRuntimeShutdownStatus(native.runtime).activeOperations).toBe(0);
			} finally {
				clock.mockRestore();
				writer.close();
			}
		}, 20_000);

		// Break caught: the real pre-handler must not wait on or borrow an unrelated
		// ordinary transaction, including its uncommitted session/user changes.
		it("authenticates committed identity while an ordinary transaction holds changed session data", async () => {
			const fixture = await boot();
			let release!: () => void;
			const held = new Promise<void>((resolve) => {
				release = resolve;
			});
			let entered!: () => void;
			const started = new Promise<void>((resolve) => {
				entered = resolve;
			});
			const rollback = new Error("Synthetic transaction rollback");
			const transaction = fixture.native
				.run(() =>
					fixture.native.prisma.$transaction(
						async (tx) => {
							await tx.user.update({
								where: { id: fixture.native.userId },
								data: { username: "synthetic-uncommitted-owner", mustChangePassword: true },
							});
							await tx.session.update({
								where: { id: hash(token) },
								data: { userId: fixture.sibling.userId, expiresAt: new Date(0) },
							});
							await tx.session.create({
								data: {
									id: hash(uncommittedToken),
									userId: fixture.sibling.userId,
									expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
								},
							});
							entered();
							await held;
							throw rollback;
						},
						{ timeout: 15_000 },
					),
				)
				.catch((error: unknown) => {
					if (error !== rollback) throw error;
				});
			try {
				await started;
				const response = await fixture.request();
				expect(response.statusCode, response.body).toBe(200);
				expect(response.json()).toEqual({
					id: fixture.native.userId,
					username: "synthetic-committed-owner",
					mustChangePassword: false,
				});
				expect((await fixture.request(uncommittedToken)).statusCode).toBe(401);
			} finally {
				release();
				await transaction;
			}
		}, 20_000);

		it("rejects missing and invalid signatures, expired sessions, and committed revocation", async () => {
			const fixture = await boot();
			expect((await fixture.app.inject({ url: "/synthetic-protected" })).statusCode).toBe(401);
			expect((await fixture.request(token, true)).statusCode).toBe(401);
			expect((await fixture.request("synthetic-unknown-token")).statusCode).toBe(401);
			expect((await fixture.request()).statusCode).toBe(200);
			await fixture.native.run(() =>
				fixture.native.prisma.session.delete({ where: { id: hash(token) } }),
			);
			expect((await fixture.request()).statusCode).toBe(401);
			await fixture.native.run(() =>
				fixture.native.prisma.session.create({
					data: { id: hash(token), userId: fixture.native.userId, expiresAt: new Date(0) },
				}),
			);
			expect((await fixture.request()).statusCode).toBe(401);
			expect(
				await fixture.native.run(() =>
					fixture.native.prisma.session.findUnique({ where: { id: hash(token) } }),
				),
			).toBeNull();
		}, 20_000);
	},
);
