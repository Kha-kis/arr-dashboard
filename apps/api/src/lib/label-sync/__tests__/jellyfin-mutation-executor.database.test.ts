import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { SqliteSchemaFixture } from "../../__tests__/sqlite-schema-fixture.js";
import { createTestPrismaClient } from "../../__tests__/test-prisma.js";
import { Encryptor } from "../../auth/encryption.js";
import { evidenceFingerprint } from "../../evidence-fingerprint.js";
import type { PrismaClient, ServiceInstance } from "../../prisma.js";
import * as inventory from "../../provider-observation/inventory-connection-repository.js";
import {
	beginNativeInventoryAttempt,
	type NativeInventoryRow,
	publishNativeInventoriesInTransaction,
} from "../../provider-observation/native-inventory.js";
import type { LabelSyncRuleInput } from "../execute-rule.js";
import {
	executeJellyfinMutations,
	reconcileJellyfinMutationAttempts,
} from "../jellyfin-mutation-executor.js";
import {
	JellyfinMutationRepository,
	recoverLabelSyncMutationAttempts,
} from "../jellyfin-mutation-repository.js";
import { prepareRestoredLabelSyncMutationAttempt } from "../jellyfin-mutation-restore.js";
import { registerLabelSyncMutationAdmission } from "../mutation-admission.js";
import { projectLabelSyncRecovery } from "../recovery-projection.js";

let schemaFixture: SqliteSchemaFixture | undefined;
afterAll(() => schemaFixture?.dispose());

const databases: Array<{
	directory: string;
	prisma: PrismaClient;
	closeProvider: () => Promise<void>;
	unregister: () => void;
}> = [];

const SERVER_ID = "fixture-jellyfin-server";
const ADMIN_ID = "fixture-admin";
const LIBRARY_ID = "fixture-library";
const ITEM_ID = "fixture-movie";
const TMDB_ID = 4242;
// The real HTTP executor uses the wall clock to enforce inventory freshness.
const NOW = new Date();
const encryptor = new Encryptor("01234567890123456789012345678901");
const log = pino({ level: "silent" });

type FixtureDto = {
	Id: string;
	Type: "Movie" | "Series";
	ProviderIds: { Tmdb: string; Imdb: string };
	Tags: string[];
	Name: string;
	ProductionYear: number;
	ImageTags: { Primary: string };
	CustomFixtureField: { preserved: boolean };
};

type ProviderState = {
	item: FixtureDto;
	extraItems: FixtureDto[];
	catalogReads: number;
	assignDuplicateAfterFirstPass?: boolean;
	postBodies: FixtureDto[];
	uncertainPost: boolean;
	pendingBody?: FixtureDto;
	releasePending: () => void;
	requestPaths: string[];
	readStatus?: number;
	editBeforeSend?: boolean;
	dropExistingTags?: boolean;
	failRead?: number;
};

function json(response: import("node:http").ServerResponse, status: number, body: unknown) {
	response.statusCode = status;
	response.setHeader("content-type", "application/json");
	response.end(JSON.stringify(body));
}

async function provider(state: ProviderState): Promise<{
	baseUrl: string;
	close: () => Promise<void>;
}> {
	const server = createServer(async (request, response) => {
		const parsed = new URL(request.url ?? "/", "http://fixture.invalid");
		state.requestPaths.push(`${request.method ?? "GET"} ${parsed.pathname}${parsed.search}`);
		if (request.method === "GET" && parsed.pathname === "/Library/MediaFolders") {
			json(response, 200, {
				Items: [
					{
						Id: LIBRARY_ID,
						Name: "Fixture library",
						Type: "CollectionFolder",
						CollectionType: "movies",
					},
				],
				TotalRecordCount: 1,
				StartIndex: 0,
			});
			return;
		}
		if (request.method === "GET" && parsed.pathname === "/Items") {
			state.catalogReads++;
			const items = [state.item, ...state.extraItems];
			const start = Number(parsed.searchParams.get("StartIndex") ?? 0);
			json(response, 200, {
				Items: items.slice(start, start + Number(parsed.searchParams.get("Limit") ?? 1000)),
				TotalRecordCount: items.length,
				StartIndex: start,
			});
			if (state.assignDuplicateAfterFirstPass && state.catalogReads === 1)
				state.extraItems[0]!.ProviderIds.Tmdb = String(TMDB_ID);
			return;
		}

		if (request.method === "GET" && parsed.pathname === "/System/Info") {
			json(response, 200, { Id: SERVER_ID });
			return;
		}
		if (request.method === "GET" && parsed.pathname === "/Users") {
			json(response, 200, [{ Id: ADMIN_ID, Policy: { IsAdministrator: true, IsDisabled: false } }]);
			return;
		}
		if (parsed.pathname === `/Items/${ITEM_ID}/Ancestors` && request.method === "GET") {
			json(response, 200, [{ Id: LIBRARY_ID }]);
			return;
		}
		if (parsed.pathname === `/Items/${ITEM_ID}` && request.method === "GET") {
			if (
				state.editBeforeSend &&
				state.postBodies.length === 0 &&
				state.requestPaths.filter((path) => path === `GET /Items/${ITEM_ID}?userId=${ADMIN_ID}`)
					.length === 3
			) {
				state.item.Tags.push("concurrent-edit");
				state.item.ImageTags.Primary = "new-image";
			}
			json(
				response,
				state.failRead ===
					state.requestPaths.filter((path) => path === `GET /Items/${ITEM_ID}?userId=${ADMIN_ID}`)
						.length
					? 503
					: (state.readStatus ?? 200),
				state.readStatus ? { error: "fixture unavailable" } : state.item,
			);
			return;
		}
		if (parsed.pathname === `/Items/${ITEM_ID}` && request.method === "POST") {
			const chunks: Buffer[] = [];
			for await (const chunk of request) chunks.push(Buffer.from(chunk));
			const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as FixtureDto;
			state.postBodies.push(body);
			if (state.uncertainPost) {
				state.pendingBody = body;
				request.socket.destroy();
				return;
			}
			state.item = state.dropExistingTags ? { ...body, Tags: ["managed-tag"] } : body;
			response.statusCode = 204;
			response.end();
			return;
		}
		json(response, 404, { error: "not found" });
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("fixture server did not bind");
	return {
		baseUrl: `http://127.0.0.1:${address.port}`,
		close: async () =>
			await new Promise<void>((resolve, reject) =>
				server.close((error) => (error ? reject(error) : resolve())),
			),
	};
}

function initialDto(tags: string[] = ["prior-tag"]): FixtureDto {
	return {
		Id: ITEM_ID,
		Type: "Movie",
		ProviderIds: { Tmdb: String(TMDB_ID), Imdb: "tt0424200" },
		Tags: [...tags],
		Name: "Fixture Movie",
		ProductionYear: 2026,
		ImageTags: { Primary: "keep-this-image" },
		CustomFixtureField: { preserved: true },
	};
}

function row(): NativeInventoryRow {
	return {
		nativeId: ITEM_ID,
		mediaType: "movie",
		libraryIds: [LIBRARY_ID],
		parentNativeId: null,
		seasonNumber: null,
		episodeNumber: null,
		title: "Fixture Movie",
		externalIds: { tmdb: [TMDB_ID] },
	};
}

async function publishCatalog(prisma: PrismaClient, instance: ServiceInstance, rows = [row()]) {
	const begun = await beginNativeInventoryAttempt(prisma, {
		userId: instance.userId,
		instance,
		domains: ["library"],
		now: NOW,
	});
	if (begun.status !== "acquired") throw new Error("native fixture claim unavailable");
	const published = await prisma.$transaction((tx) =>
		publishNativeInventoriesInTransaction(tx, {
			userId: instance.userId,
			authority: begun.authority,
			attempt: begun.attempt,
			now: NOW,
			snapshots: [{ domain: "library", scopeKeys: [LIBRARY_ID], rows }],
		}),
	);
	if (published.status !== "published") throw new Error("native fixture publication superseded");
}

async function createFixture(options: { tags?: string[]; uncertainPost?: boolean } = {}) {
	const directory = mkdtempSync(join(tmpdir(), "jellyfin-mutation-executor-"));
	const dbPath = join(directory, "fixture.db");
	if (!schemaFixture) {
		schemaFixture = new SqliteSchemaFixture();
		schemaFixture.initialize();
	}
	schemaFixture.copyTo(dbPath);
	const state: ProviderState = {
		item: initialDto(options.tags),
		extraItems: [],
		catalogReads: 0,
		postBodies: [],
		uncertainPost: options.uncertainPost ?? false,
		releasePending: () => undefined,
		requestPaths: [],
	};
	state.releasePending = () => {
		if (state.pendingBody) state.item = state.pendingBody;
	};
	const runningProvider = await provider(state);
	const prisma = createTestPrismaClient(dbPath);
	const credentials = encryptor.encrypt("fixture-api-key");
	await prisma.user.create({ data: { id: "fixture-owner", username: "fixture-owner" } });
	const instance = await prisma.serviceInstance.create({
		data: {
			id: "fixture-destination",
			userId: "fixture-owner",
			service: "JELLYFIN",
			label: "Fixture Jellyfin",
			baseUrl: runningProvider.baseUrl,
			encryptedApiKey: credentials.value,
			encryptionIv: credentials.iv,
			identityStatus: "VERIFIED",
			identityKind: "JELLYFIN_SERVER_ID",
			expectedIdentity: SERVER_ID,
			identityVerifiedAt: NOW,
			connectionGeneration: 3,
			identityGeneration: 4,
		},
	});
	const rule = await prisma.labelSyncRule.create({
		data: {
			id: "fixture-rule",
			userId: "fixture-owner",
			name: "Fixture rule",
			sourceService: "radarr",
			sourceInstanceId: null,
			sourceTagName: "source-tag",
			destService: "jellyfin",
			destInstanceId: instance.id,
			destTagName: "managed-tag",
		},
	});
	await publishCatalog(prisma, instance);
	let admitted = true;
	const unregister = registerLabelSyncMutationAdmission(prisma, { isOpen: () => admitted });
	const fixture = {
		prisma,
		instance,
		rule: rule as LabelSyncRuleInput,
		state,
		encryptor,
		setAdmitted: (value: boolean) => {
			admitted = value;
		},
		closeProvider: runningProvider.close,
		unregister,
	};
	databases.push({ directory, prisma, closeProvider: runningProvider.close, unregister });
	return fixture;
}

function execute(
	fixture: Awaited<ReturnType<typeof createFixture>>,
	rule = fixture.rule,
	instance = fixture.instance,
) {
	return executeJellyfinMutations({
		rule,
		destInstance: instance,
		candidates: [{ tmdbId: TMDB_ID, mediaType: "movie", title: "Fixture Movie" }],
		prisma: fixture.prisma,
		encryptor: fixture.encryptor,
		log: log as never,
	});
}

async function restoreClaimedFixture(
	fixture: Awaited<ReturnType<typeof createFixture>>,
	tmdbId = TMDB_ID,
) {
	const ruleFingerprint = evidenceFingerprint({
		id: fixture.rule.id,
		userId: fixture.rule.userId,
		sourceService: fixture.rule.sourceService,
		sourceInstanceId: fixture.rule.sourceInstanceId,
		sourceTagName: fixture.rule.sourceTagName,
		destService: fixture.rule.destService,
		destInstanceId: fixture.rule.destInstanceId,
		destTagName: fixture.rule.destTagName,
	});
	const repository = new JellyfinMutationRepository(fixture.prisma);
	const claim = await repository.claim({
		userId: fixture.instance.userId,
		ruleId: fixture.rule.id,
		destinationInstanceId: fixture.instance.id,
		provider: "jellyfin",
		mediaType: "movie",
		tmdbId,
		connectionGeneration: fixture.instance.connectionGeneration,
		identityGeneration: fixture.instance.identityGeneration,
		targetItemId: ITEM_ID,
		libraryId: LIBRARY_ID,
		intentFingerprint: "fixture-restored-intent",
		ruleFingerprint,
		destinationTag: fixture.rule.destTagName,
	});
	if (claim.kind !== "acquired") throw new Error("fixture claim unavailable");
	const source = await fixture.prisma.labelSyncMutationAttempt.findUniqueOrThrow({
		where: { id: claim.id },
	});
	const held = prepareRestoredLabelSyncMutationAttempt(source);
	await fixture.prisma.$executeRawUnsafe(
		'UPDATE "label_sync_mutation_attempts" SET "status" = ?, "reasonCode" = ?, "claimToken" = NULL, "restoreEvidence" = ? WHERE "id" = ?',
		held.status,
		held.reasonCode,
		held.restoreEvidence,
		claim.id,
	);
	return held;
}

function reconcile(fixture: Awaited<ReturnType<typeof createFixture>>, limit?: number) {
	return reconcileJellyfinMutationAttempts({
		prisma: fixture.prisma,
		encryptor: fixture.encryptor,
		log: log as never,
		limit,
	});
}

afterEach(async () => {
	for (const fixture of databases.splice(0)) {
		fixture.unregister();
		await fixture.prisma.$disconnect();
		await fixture.closeProvider().catch(() => undefined);
		rmSync(fixture.directory, { recursive: true, force: true });
	}
});

describe("Jellyfin mutation executor against disposable native publication", {
	timeout: 30_000,
}, () => {
	it("observes restored pre-send desired state without POST or invented labelsApplied", async () => {
		const fixture = await createFixture({ tags: ["prior-tag", "managed-tag"] });
		const held = await restoreClaimedFixture(fixture);
		await expect(execute(fixture)).resolves.toEqual({
			matchesFound: 1,
			labelsApplied: 0,
			failures: 1,
		});
		await expect(reconcile(fixture)).resolves.toMatchObject({
			examined: 1,
			verified: 1,
			unknown: 0,
		});
		expect(
			await fixture.prisma.labelSyncMutationAttempt.findUniqueOrThrow({ where: { id: held.id } }),
		).toMatchObject({
			status: "reconciled",
			reasonCode: "desired_state_observed",
			sendAttemptCount: 0,
			requestStartedAt: null,
			restoreEvidence: held.restoreEvidence,
			activeOperationKey: null,
			lastObservedAt: expect.any(Date),
		});
		expect(
			(await projectLabelSyncRecovery(fixture.prisma, fixture.rule.userId, [fixture.rule.id])).get(
				fixture.rule.id,
			),
		).toMatchObject({
			availability: "known",
			state: "reconciled",
			lastCheckAt: expect.any(String),
		});
		expect(fixture.state.postBodies).toHaveLength(0);
		expect(fixture.state.requestPaths.some((path) => path.startsWith("POST "))).toBe(false);
	});
	it.each(
		[
			"absent",
			"unavailable",
			"identity-drift",
			"generation-drift",
			"ambiguous-cache",
			"missing-inventory",
		].flatMap((category) =>
			[null, "2026-09-05T00:00:00.000Z"].map((previous) => ({ category, previous })),
		),
	)(
		"keeps held observation truthful after $category with previous=$previous",
		async ({ category, previous }) => {
			const fixture = await createFixture({
				tags: category === "absent" ? ["prior-tag"] : ["managed-tag"],
			});
			const held = await restoreClaimedFixture(fixture);
			if (previous !== null)
				await fixture.prisma.labelSyncMutationAttempt.update({
					where: { id: held.id },
					data: { lastObservedAt: new Date(previous) },
				});
			if (category === "unavailable") fixture.state.readStatus = 503;
			if (category === "identity-drift") fixture.state.item.ProviderIds.Tmdb = "9999";
			if (category === "generation-drift")
				await fixture.prisma.serviceInstance.update({
					where: { id: fixture.instance.id },
					data: { connectionGeneration: { increment: 1 } },
				});
			if (category === "ambiguous-cache")
				await publishCatalog(fixture.prisma, fixture.instance, [
					row(),
					{ ...row(), nativeId: "duplicate-fixture" },
				]);
			if (category === "missing-inventory")
				await fixture.prisma.providerNativeInventorySnapshot.deleteMany({
					where: { instanceId: fixture.instance.id },
				});
			await expect(reconcile(fixture)).resolves.toMatchObject({
				examined: 1,
				verified: 0,
				unknown: 1,
			});
			expect(
				await fixture.prisma.labelSyncMutationAttempt.findUniqueOrThrow({ where: { id: held.id } }),
			).toMatchObject({
				status: "restored-held",
				reasonCode: "reconciliation_unavailable",
				sendAttemptCount: 0,
				requestStartedAt: null,
				claimToken: null,
				activeOperationKey: held.activeOperationKey,
				restoreEvidence: held.restoreEvidence,
			});
			const persisted = await fixture.prisma.labelSyncMutationAttempt.findUniqueOrThrow({
				where: { id: held.id },
			});
			const expectedObservation =
				category === "absent" ? persisted.lastObservedAt?.toISOString() : previous;
			if (category === "absent") {
				expect(persisted.lastObservedAt).toBeInstanceOf(Date);
				expect(persisted.lastObservedAt!.getTime()).toBeGreaterThan(
					new Date(previous ?? 0).getTime(),
				);
			} else {
				expect(persisted.lastObservedAt?.toISOString() ?? null).toBe(previous);
			}
			expect(
				(
					await projectLabelSyncRecovery(fixture.prisma, fixture.rule.userId, [fixture.rule.id])
				).get(fixture.rule.id),
			).toMatchObject({
				availability: "known",
				state: "restored-held",
				lastCheckAt: expectedObservation,
			});
			if (category !== "absent") {
				await reconcile(fixture);
				expect(
					await fixture.prisma.labelSyncMutationAttempt.findUniqueOrThrow({
						where: { id: held.id },
					}),
				).toMatchObject({
					lastObservedAt: previous === null ? null : new Date(previous),
					reconcileAttemptCount: 2,
					claimToken: null,
					activeOperationKey: held.activeOperationKey,
				});
				expect(
					(
						await projectLabelSyncRecovery(fixture.prisma, fixture.rule.userId, [fixture.rule.id])
					).get(fixture.rule.id),
				).toMatchObject({ lastCheckAt: previous });
			}
			if (
				category === "generation-drift" ||
				category === "ambiguous-cache" ||
				category === "missing-inventory"
			)
				expect(fixture.state.requestPaths).toHaveLength(0);
			expect(fixture.state.postBodies).toHaveLength(0);
		},
	);
	it("rotates bounded read selection instead of starving the next restored hold", async () => {
		const fixture = await createFixture();
		const first = await restoreClaimedFixture(fixture);
		const second = await restoreClaimedFixture(fixture, TMDB_ID + 1);
		await fixture.prisma.labelSyncMutationAttempt.update({
			where: { id: first.id },
			data: { updatedAt: new Date(0) },
		});
		await fixture.prisma.labelSyncMutationAttempt.update({
			where: { id: second.id },
			data: { updatedAt: new Date(1) },
		});
		await reconcile(fixture, 1);
		await reconcile(fixture, 1);
		const rows = await fixture.prisma.labelSyncMutationAttempt.findMany();
		expect(rows.map((attempt) => attempt.reconcileAttemptCount)).toEqual([1, 1]);
		expect(rows.every((attempt) => attempt.status === "restored-held")).toBe(true);
		expect(fixture.state.postBodies).toHaveLength(0);
	});
	it("does not observe or send restored work before startup admission opens", async () => {
		const fixture = await createFixture();
		const held = await restoreClaimedFixture(fixture);
		fixture.setAdmitted(false);
		await expect(reconcile(fixture)).resolves.toEqual({
			examined: 0,
			verified: 0,
			failed: 0,
			unknown: 0,
		});
		expect(
			await fixture.prisma.labelSyncMutationAttempt.findUniqueOrThrow({ where: { id: held.id } }),
		).toMatchObject({ status: "restored-held", reconcileAttemptCount: 0 });
		expect(fixture.state.requestPaths).toHaveLength(0);
	});

	it.each([
		"reservation",
		"binding",
		"stale-source",
		"replaced-instance",
		"late-metadata",
		"stale-item",
		"already-added",
	] as const)(
		"refreshes Jellyfin delivery evidence across the durable %s boundary",
		async (boundary) => {
			const fixture = await createFixture();
			let allowed = true;
			let reservedId: string | undefined;
			let reservedIntent: string | undefined;
			const removed = vi.fn();
			const changed = vi.fn();
			const original = JellyfinMutationRepository.prototype.bindJellyfinTagSet;
			const bind = vi
				.spyOn(JellyfinMutationRepository.prototype, "bindJellyfinTagSet")
				.mockImplementationOnce(async function (this: JellyfinMutationRepository, ...args) {
					const applied = await original.apply(this, args);
					if (boundary === "binding") fixture.state.item.Tags.push("external");
					if (boundary === "stale-item") fixture.state.item.ProviderIds.Tmdb = "4243";
					if (boundary === "already-added") fixture.state.item.Tags.push("managed-tag");
					if (boundary === "late-metadata") fixture.state.item.Name = "Updated after binding";
					if (boundary === "stale-source") allowed = false;
					return applied;
				});
			try {
				const result = await executeJellyfinMutations({
					rule: fixture.rule,
					destInstance: fixture.instance,
					candidates: [{ tmdbId: TMDB_ID, mediaType: "movie", title: "Fixture Movie" }],
					prisma: fixture.prisma,
					encryptor: fixture.encryptor,
					log: log as never,
					eligible: async () => allowed,
					delivery: {
						reserve: async (_rule, _item, onRetired, id) => {
							reservedId = id;
							onRetired(removed);
							// The app can wait on this local write while somebody edits the server.
							reservedIntent = (await fixture.prisma.labelSyncMutationAttempt.findFirstOrThrow())
								.intentFingerprint;
							if (boundary === "reservation") {
								fixture.state.item.Tags.push("external");
								fixture.state.item.Name = "Edited during delivery";
							}
							if (boundary === "replaced-instance") {
								await fixture.prisma.serviceInstance.update({
									where: { id: fixture.instance.id },
									data: { connectionGeneration: { increment: 1 } },
								});
							}
							return true;
						},
						readFailed: changed,
					},
				});
				const row = await fixture.prisma.labelSyncMutationAttempt.findFirstOrThrow();
				if (boundary === "reservation" || boundary === "late-metadata") {
					expect(fixture.state.postBodies).toEqual([
						{
							...initialDto(),
							Name: boundary === "reservation" ? "Edited during delivery" : "Updated after binding",
							Tags:
								boundary === "reservation"
									? ["prior-tag", "external", "managed-tag"]
									: ["prior-tag", "managed-tag"],
						},
					]);
					expect(result.labelsApplied).toBe(1);
					expect(row).toMatchObject({ status: "verified", sendAttemptCount: 1 });
					expect(changed).not.toHaveBeenCalled();
					expect(removed).not.toHaveBeenCalled();
				} else {
					expect(fixture.state.postBodies).toHaveLength(0);
					expect(result.failures).toBe(1);
					expect(row).toMatchObject({
						status: "blocked",
						sendAttemptCount: 0,
						requestStartedAt: null,
						activeOperationKey: null,
					});
					expect(removed).toHaveBeenCalledOnce();
					expect(changed).toHaveBeenCalledOnce();
				}
				expect(reservedId).toBe(row.id);
				expect(reservedIntent).toMatch(/^union-v1:[0-9a-f]{64}:pending$/);
			} finally {
				bind.mockRestore();
			}
		},
	);
	it("preserves edits made before the final send check and verifies the full tag union", async () => {
		const fixture = await createFixture();
		fixture.state.editBeforeSend = true;
		const expected = {
			...initialDto(),
			ImageTags: { Primary: "new-image" },
			Tags: ["prior-tag", "concurrent-edit", "managed-tag"],
		};
		await expect(execute(fixture)).resolves.toEqual({
			matchesFound: 1,
			labelsApplied: 1,
			failures: 0,
		});
		expect(fixture.state.postBodies).toEqual([expected]);
		expect(
			fixture.state.requestPaths.filter(
				(path) => path === `GET /Items/${ITEM_ID}?userId=${ADMIN_ID}`,
			),
		).toHaveLength(5);
		expect(
			fixture.state.requestPaths.filter(
				(path) => path === `GET /Items/${ITEM_ID}/Ancestors?userId=${ADMIN_ID}`,
			),
		).toHaveLength(5);
		expect(fixture.state.item).toEqual(expected);
		expect(await fixture.prisma.labelSyncMutationAttempt.findFirst()).toMatchObject({
			status: "verified",
			reasonCode: "applied",
			sendAttemptCount: 1,
		});
	});

	it.each([false, true])(
		"holds an incomplete tag union through read-only reconciliation after a restart (restored %s)",
		async (restored) => {
			const fixture = await createFixture();
			fixture.state.dropExistingTags = true;
			await expect(execute(fixture)).resolves.toMatchObject({ labelsApplied: 0, failures: 1 });
			expect(fixture.state.item.Tags).toEqual(["managed-tag"]);
			const row = await fixture.prisma.labelSyncMutationAttempt.findFirstOrThrow();
			expect(row.intentFingerprint).toMatch(/^union-v1:[0-9a-f]{64}:[0-9a-f]{64}$/);
			if (restored) {
				const held = prepareRestoredLabelSyncMutationAttempt(row);
				expect(held.intentFingerprint).toBe(row.intentFingerprint);
				await fixture.prisma.labelSyncMutationAttempt.update({
					where: { id: row.id },
					data: {
						status: held.status,
						reasonCode: held.reasonCode,
						claimToken: null,
						restoreEvidence: held.restoreEvidence,
					},
				});
			}
			await fixture.prisma.$disconnect();
			await expect(reconcile(fixture)).resolves.toMatchObject({
				examined: 1,
				unknown: 1,
				verified: 0,
			});
			expect(
				(await fixture.prisma.labelSyncMutationAttempt.findFirstOrThrow()).activeOperationKey,
			).toBeTruthy();
			fixture.state.item.Tags.push("prior-tag");
			await expect(reconcile(fixture)).resolves.toMatchObject({
				examined: 1,
				unknown: 0,
				verified: 1,
			});
			expect(fixture.state.postBodies).toHaveLength(1);
			expect((await fixture.prisma.labelSyncMutationAttempt.findFirstOrThrow()).status).toBe(
				restored ? "reconciled" : "verified",
			);
		},
	);

	it("keeps a failed preclaim catalog read recoverable without a write", async () => {
		const fixture = await createFixture();
		const readFailed = vi.fn();
		const reserve = vi.fn(async () => true);
		const read = vi
			.spyOn(inventory, "readCompleteNativeLibrary")
			.mockRejectedValueOnce(new Error("catalog unavailable"));
		try {
			const result = await executeJellyfinMutations({
				rule: fixture.rule,
				destInstance: fixture.instance,
				candidates: [{ tmdbId: TMDB_ID, mediaType: "movie", title: "Fixture Movie" }],
				prisma: fixture.prisma,
				encryptor: fixture.encryptor,
				log: log as never,
				delivery: { reserve, readFailed },
			});
			expect(result.failures).toBe(1);
			expect(read).toHaveBeenCalledOnce();
			expect(readFailed).toHaveBeenCalledOnce();
			expect(reserve).not.toHaveBeenCalled();
			expect(await fixture.prisma.labelSyncMutationAttempt.count()).toBe(0);
			expect(fixture.state.postBodies).toHaveLength(0);
		} finally {
			read.mockRestore();
		}
		expect((await execute(fixture)).labelsApplied).toBe(1);
		expect(fixture.state.postBodies).toHaveLength(1);
	});
	it.each([1, 2, 3, 4])(
		"retires a proved no-send at read %i for later recovery",
		async (failRead) => {
			const fixture = await createFixture();
			fixture.state.failRead = failRead;
			let readsFailed = 0;
			const attempt = () =>
				executeJellyfinMutations({
					rule: fixture.rule,
					destInstance: fixture.instance,
					candidates: [{ tmdbId: TMDB_ID, mediaType: "movie", title: "Fixture Movie" }],
					prisma: fixture.prisma,
					encryptor: fixture.encryptor,
					log: log as never,
					delivery: {
						reserve: async () => true,
						readFailed: () => {
							readsFailed++;
						},
					},
				});
			expect((await attempt()).failures).toBe(1);
			expect(
				(await fixture.prisma.labelSyncMutationAttempt.findFirstOrThrow()).sendAttemptCount,
			).toBe(0);
			expect(fixture.state.postBodies).toHaveLength(0);
			expect(readsFailed).toBe(1);
			expect((await attempt()).labelsApplied).toBe(1);
			expect(fixture.state.postBodies).toHaveLength(1);
		},
	);
	it.each([false, true])(
		"recovers a stopped Jellyfin worker only before the tag set is bound (bound %s)",
		async (bound) => {
			const fixture = await createFixture();
			const original = JellyfinMutationRepository.prototype.bindJellyfinTagSet;
			const bind = vi
				.spyOn(JellyfinMutationRepository.prototype, "bindJellyfinTagSet")
				.mockImplementationOnce(async function (this: JellyfinMutationRepository, ...args) {
					// Stop at the durable boundary. Neither path passes the token back
					// to the sender. Recovery must not rely on knowing that.
					if (bound) await original.apply(this, args);
					throw new Error("worker departed");
				});
			const retire = vi
				.spyOn(JellyfinMutationRepository.prototype, "startIfCurrent")
				.mockImplementationOnce(async function (this: JellyfinMutationRepository, input, check) {
					if ((await this.markSending(input)).kind !== "applied") return false;
					await check();
					return false;
				});
			try {
				await execute(fixture);
				expect(bind).toHaveBeenCalledOnce();
			} finally {
				bind.mockRestore();
				retire.mockRestore();
			}
			expect(fixture.state.postBodies).toHaveLength(0);
			const pending = await fixture.prisma.labelSyncMutationAttempt.findFirstOrThrow();
			expect(pending.status).toBe("sending");
			expect(pending.intentFingerprint.endsWith(":pending")).toBe(!bound);
			await fixture.prisma.$disconnect();
			expect(await recoverLabelSyncMutationAttempts(fixture.prisma)).toBe(1);
			expect(await recoverLabelSyncMutationAttempts(fixture.prisma)).toBe(0);
			const attempt = await fixture.prisma.labelSyncMutationAttempt.findFirstOrThrow();
			expect(attempt.status).toBe(bound ? "unknown" : "failed");
			expect(attempt.sendAttemptCount).toBe(bound ? 1 : 0);
			expect(!!attempt.activeOperationKey).toBe(bound);
			await execute(fixture);
			await execute(fixture);
			expect(fixture.state.postBodies).toHaveLength(bound ? 0 : 1);
		},
	);
	it("blocks a live duplicate introduced after the stored unique catalog", async () => {
		const fixture = await createFixture();
		fixture.state.extraItems.push({ ...initialDto(), Id: "new-duplicate" });
		await expect(execute(fixture)).resolves.toEqual({
			matchesFound: 1,
			labelsApplied: 0,
			failures: 1,
		});
		expect(fixture.state.postBodies).toHaveLength(0);
		expect(await fixture.prisma.labelSyncMutationAttempt.findFirst()).toMatchObject({
			status: "blocked",
			reasonCode: "target_changed",
			sendAttemptCount: 0,
		});
	});

	it("does not hide a duplicate whose identifier appears between live passes", async () => {
		const fixture = await createFixture();
		fixture.state.extraItems.push({
			...initialDto(),
			Id: "new-duplicate",
			ProviderIds: { Tmdb: "", Imdb: "ttduplicate" },
		});
		fixture.state.assignDuplicateAfterFirstPass = true;
		await expect(execute(fixture)).resolves.toEqual({
			matchesFound: 1,
			labelsApplied: 0,
			failures: 1,
		});
		expect(fixture.state.postBodies).toHaveLength(0);
		expect(fixture.state.catalogReads).toBe(3);
	});

	it("records an existing desired tag as a no-op without posting", async () => {
		const fixture = await createFixture({ tags: ["prior-tag", "managed-tag"] });
		await expect(execute(fixture)).resolves.toEqual({
			matchesFound: 1,
			labelsApplied: 0,
			failures: 0,
		});
		expect(fixture.state.postBodies).toHaveLength(0);
		expect(await fixture.prisma.labelSyncMutationAttempt.findFirst()).toMatchObject({
			status: "noop",
			reasonCode: "already_applied",
			sendAttemptCount: 0,
		});
	});

	it("keeps an uncertain delayed send unknown, blocks lifecycle edits, and reconciles read-only", async () => {
		const fixture = await createFixture({ uncertainPost: true });
		await expect(execute(fixture)).resolves.toEqual({
			matchesFound: 1,
			labelsApplied: 0,
			failures: 1,
		});
		expect(fixture.state.postBodies).toHaveLength(1);
		const attempt = await fixture.prisma.labelSyncMutationAttempt.findFirstOrThrow();
		expect(attempt).toMatchObject({ status: "unknown", sendAttemptCount: 1 });
		const repository = new JellyfinMutationRepository(fixture.prisma);
		await expect(
			fixture.prisma.$transaction((tx) =>
				repository.guardDestinationInTransaction(tx, {
					userId: fixture.instance.userId,
					destinationInstanceId: fixture.instance.id,
				}),
			),
		).rejects.toThrow();

		await expect(execute(fixture)).resolves.toEqual({
			matchesFound: 1,
			labelsApplied: 0,
			failures: 1,
		});
		expect(fixture.state.postBodies).toHaveLength(1);
		await expect(
			reconcileJellyfinMutationAttempts({
				prisma: fixture.prisma,
				encryptor: fixture.encryptor,
				log: log as never,
			}),
		).resolves.toMatchObject({ examined: 1, verified: 0, unknown: 1 });
		expect(fixture.state.postBodies).toHaveLength(1);

		fixture.state.releasePending();
		await expect(
			reconcileJellyfinMutationAttempts({
				prisma: fixture.prisma,
				encryptor: fixture.encryptor,
				log: log as never,
			}),
		).resolves.toMatchObject({ examined: 1, verified: 1, unknown: 0 });
		expect(fixture.state.postBodies).toHaveLength(1);
		await expect(
			fixture.prisma.$transaction((tx) =>
				repository.guardDestinationInTransaction(tx, {
					userId: fixture.instance.userId,
					destinationInstanceId: fixture.instance.id,
				}),
			),
		).resolves.toBeUndefined();
	});

	it("preserves tag union for sequential and concurrent alias rules", async () => {
		const fixture = await createFixture();
		const credentials = encryptor.encrypt("fixture-api-key");
		const alias = await fixture.prisma.serviceInstance.create({
			data: {
				id: "fixture-alias",
				userId: fixture.instance.userId,
				service: "JELLYFIN",
				label: "Fixture alias",
				baseUrl: fixture.instance.baseUrl,
				encryptedApiKey: credentials.value,
				encryptionIv: credentials.iv,
				identityStatus: "VERIFIED",
				identityKind: "JELLYFIN_SERVER_ID",
				expectedIdentity: SERVER_ID,
				identityVerifiedAt: NOW,
				connectionGeneration: 3,
				identityGeneration: 4,
			},
		});
		await prismaRule(fixture.prisma, "fixture-rule-a", fixture.instance.id, "alias-a");
		const ruleB = await prismaRule(fixture.prisma, "fixture-rule-b", alias.id, "alias-b");
		await publishCatalog(fixture.prisma, alias);

		const ruleA = (await fixture.prisma.labelSyncRule.findUniqueOrThrow({
			where: { id: "fixture-rule-a" },
		})) as LabelSyncRuleInput;
		const executeAlias = (rule: LabelSyncRuleInput, instance: ServiceInstance) =>
			execute(fixture, rule, instance);
		await expect(executeAlias(ruleA, fixture.instance)).resolves.toEqual({
			matchesFound: 1,
			labelsApplied: 1,
			failures: 0,
		});
		await expect(executeAlias(ruleB as LabelSyncRuleInput, alias)).resolves.toEqual({
			matchesFound: 1,
			labelsApplied: 1,
			failures: 0,
		});
		expect(fixture.state.item.Tags).toEqual(["prior-tag", "alias-a", "alias-b"]);

		fixture.state.item = initialDto();
		await expect(
			Promise.all([
				executeAlias(ruleA, fixture.instance),
				executeAlias(ruleB as LabelSyncRuleInput, alias),
			]),
		).resolves.toEqual([
			{ matchesFound: 1, labelsApplied: 1, failures: 0 },
			{ matchesFound: 1, labelsApplied: 1, failures: 0 },
		]);
		expect(fixture.state.item.Tags).toEqual(["prior-tag", "alias-a", "alias-b"]);
		expect(fixture.state.postBodies).toHaveLength(4);
	});
});

async function prismaRule(
	prisma: PrismaClient,
	id: string,
	destinationInstanceId: string,
	tag: string,
) {
	return await prisma.labelSyncRule.create({
		data: {
			id,
			userId: "fixture-owner",
			name: id,
			sourceService: "radarr",
			sourceTagName: "source-tag",
			destService: "jellyfin",
			destInstanceId: destinationInstanceId,
			destTagName: tag,
		},
	});
}
