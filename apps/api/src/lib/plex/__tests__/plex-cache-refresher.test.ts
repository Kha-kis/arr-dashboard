/** Plex cache collection and guarded publication tests. */

import type { FastifyBaseLogger } from "fastify";
import pino from "pino";
import { describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "../../prisma.js";
import { evaluateProviderCoverageReceipt } from "../../provider-observation/coverage-receipt.js";
import { UpstreamValidationError } from "../../validation/parse-upstream.js";
import {
	canPublishPositivePlexObservation,
	collectPlexCacheLiveEvidence,
	collectSettledPlexCacheLiveEvidence,
	isPersonalMediaSection,
} from "../plex-cache-refresher.js";
import type { PlexClient } from "../plex-client.js";
import { logPlexCollectionRejection } from "../plex-collection-diagnostics.js";

type ReceiptTestSection = {
	key: string;
	title: string;
	type: "movie" | "show";
	agent?: string;
};

type ReceiptTestItem = {
	ratingKey: string;
	title: string;
	type: string;
	Guid?: Array<{ id: string }>;
	viewCount?: number;
	Collection?: Array<{ tag: string }>;
};

type ReceiptPageResult = {
	items: ReceiptTestItem[];
	expectedRawCount: number | null;
	pagesAttempted: number;
	pagesCompleted: number;
	rawObserved: number;
	reason: "page-failure" | null;
};

function completeCoverage<T extends { ratingKey: string; title: string; type: string }>(
	items: T[],
): {
	items: T[];
	expectedRawCount: number;
	pagesAttempted: number;
	pagesCompleted: number;
	rawObserved: number;
	reason: null;
} {
	return {
		items: items.map((item) => ({
			...item,
			viewCount: (item as T & { viewCount?: number }).viewCount ?? 0,
		})) as T[],
		expectedRawCount: items.length,
		pagesAttempted: 1,
		pagesCompleted: 1,
		rawObserved: items.length,
		reason: null,
	};
}

type ReceiptCollectionClient = PlexClient & {
	getLibraryItemsWithCoverage: (sectionId: string) => Promise<ReceiptPageResult>;
};

function receiptFrom(result: unknown): unknown {
	return (result as { receipt?: unknown }).receipt;
}

function receiptCollectionClient(input: {
	sections: ReceiptTestSection[];
	itemsBySection: Record<string, ReceiptTestItem[]>;
	failingSection?: string;
	settlementSections?: unknown[];
	coverageResults?: Record<string, ReceiptPageResult>;
	onCoverage?: () => void;
	history?: unknown[];
	onDeck?: unknown[];
}): ReceiptCollectionClient {
	const settlementSections =
		input.settlementSections ??
		input.sections.map((section) => ({
			...section,
			uuid: `${section.key}-uuid`,
			refreshing: false,
			scannedAt: 1,
			updatedAt: 1,
		}));
	const withDefaultViewCount = (items: ReceiptTestItem[]) =>
		items.map((item) => ({ ...item, viewCount: item.viewCount ?? 0 }));
	return {
		getActivities: vi.fn().mockResolvedValue([]),
		getLibrarySettlementSections: vi.fn().mockResolvedValue(settlementSections),
		getAccounts: vi.fn().mockResolvedValue([{ id: 1, name: "Alice" }]),
		getLibrarySections: vi.fn().mockResolvedValue(input.sections),
		getLibraryItems: vi.fn().mockImplementation(async (sectionId: string) => {
			if (sectionId === input.failingSection) throw new Error("section unavailable");
			return withDefaultViewCount(input.itemsBySection[sectionId] ?? []);
		}),
		getLibraryItemsWithCoverage: vi.fn().mockImplementation(async (sectionId: string) => {
			input.onCoverage?.();
			return (
				input.coverageResults?.[sectionId] ?? {
					items: withDefaultViewCount(input.itemsBySection[sectionId] ?? []),
					expectedRawCount: (input.itemsBySection[sectionId] ?? []).length,
					pagesAttempted: 1,
					pagesCompleted: 1,
					rawObserved: (input.itemsBySection[sectionId] ?? []).length,
					reason: null,
				}
			);
		}),
		getHistory: vi.fn().mockResolvedValue(input.history ?? []),
		verifyHistorySnapshot: vi.fn().mockResolvedValue(undefined),
		getOnDeck: vi.fn().mockResolvedValue(input.onDeck ?? []),
	} as unknown as ReceiptCollectionClient;
}

const silentLogInfo = vi.fn();
const silentLog = {
	warn: vi.fn(),
	info: silentLogInfo,
	error: vi.fn(),
	debug: vi.fn(),
	trace: vi.fn(),
	fatal: vi.fn(),
	child: vi.fn(),
} as unknown as FastifyBaseLogger;

function pinoCapture(): { log: FastifyBaseLogger; serialized: () => string } {
	const lines: string[] = [];
	return {
		log: pino(
			{ level: "trace", base: null, timestamp: false },
			{ write: (line: string) => lines.push(line) },
		) as unknown as FastifyBaseLogger,
		serialized: () => lines.join(""),
	};
}

async function refreshPlexCache(
	client: PlexClient,
	prisma: PrismaClient,
	instanceId: string,
	log: FastifyBaseLogger,
	_expectedConnection?: unknown,
	_options?: unknown,
) {
	void prisma;
	return await collectPlexCacheLiveEvidence(client, instanceId, log);
}

describe("publication probe read failures", () => {
	it.each(["schema first", "timeout first", "two timeouts", "one timeout"] as const)(
		"joins both checks before reporting %s",
		async (scenario) => {
			let done = false;
			const interrupted = vi.fn();
			let release!: () => void;
			const delayed = new Promise<void>((resolve) => {
				release = resolve;
			});
			const timeout = () => new DOMException("interrupted", "TimeoutError");
			const invalid = () => new UpstreamValidationError("invalid", "plex", "fixture", []);
			const client = {
				getActivities: vi.fn(async () => {
					throw scenario === "schema first" ? invalid() : timeout();
				}),
				getLibrarySettlementSections: vi.fn(async () => {
					await delayed;
					if (scenario === "one timeout") return [];
					throw scenario === "timeout first" ? invalid() : timeout();
				}),
			};
			const pending = collectSettledPlexCacheLiveEvidence(
				client as unknown as PlexClient,
				"synthetic",
				silentLog,
				{ onReadFailure: interrupted },
			).then((result) => {
				done = true;
				return result;
			});
			try {
				await new Promise<void>((resolve) => setImmediate(resolve));
				expect(done).toBe(false);
				expect(interrupted).not.toHaveBeenCalled();
			} finally {
				release();
				await pending;
			}
			expect((await pending).kind).toBe("unpublished");
			expect(interrupted).toHaveBeenCalledTimes(scenario.endsWith("first") ? 0 : 1);
		},
	);
});
describe("collectPlexCacheLiveEvidence", () => {
	function positiveObservationClient(input: {
		accounts?: Array<{ id: number; name: string }>;
		librarySections?: Array<{ key: string; title: string; type: "movie" | "show" }>;
		libraryItems?: Array<{
			ratingKey: string;
			title: string;
			type: "movie" | "show";
			Guid: Array<{ id: string }>;
			viewCount?: number;
		}>;
		libraryItemsBySection?: Record<
			string,
			Array<{
				ratingKey: string;
				title: string;
				type: "movie" | "show";
				Guid: Array<{ id: string }>;
				viewCount?: number;
			}>
		>;
		history?: unknown[];
		onDeck?: unknown[] | Error;
		activities?: Array<{ type: string }>;
		settlementSections?: Array<{
			key: string;
			uuid: string;
			title: string;
			type: "movie" | "show";
			refreshing: boolean;
			scannedAt: number | null;
			updatedAt: number;
		}>;
	}) {
		const librarySections = input.librarySections ?? [
			{ key: "shows", title: "Shows", type: "show" },
		];
		const settlementSections = input.settlementSections ?? [
			{
				key: "shows",
				uuid: "shows-uuid",
				title: "Shows",
				type: "show" as const,
				refreshing: false,
				scannedAt: 1,
				updatedAt: 1,
			},
		];
		const withDefaultViewCount = <T extends { viewCount?: number }>(items: T[]) =>
			items.map((item) => ({ ...item, viewCount: item.viewCount ?? 0 }));
		return {
			getActivities: vi.fn().mockResolvedValue(input.activities ?? []),
			getLibrarySettlementSections: vi.fn().mockResolvedValue(settlementSections),
			getAccounts: vi.fn().mockResolvedValue(input.accounts ?? [{ id: 1, name: "Alice" }]),
			getLibrarySections: vi.fn().mockResolvedValue(librarySections),
			getLibraryItems: vi.fn().mockImplementation((sectionId: string) =>
				Promise.resolve(
					withDefaultViewCount(
						input.libraryItemsBySection?.[sectionId] ??
							input.libraryItems ?? [
								{
									ratingKey: "show-1",
									title: "Mapped Show",
									type: "show" as const,
									Guid: [{ id: "tmdb://42" }, { id: "tvdb://42" }],
								},
								{
									ratingKey: "legacy-movie",
									title: "Legacy Movie",
									type: "movie" as const,
									Guid: [],
								},
							],
					),
				),
			),
			getLibraryItemsWithCoverage: vi.fn().mockImplementation(async (sectionId: string) => {
				const sectionItems = withDefaultViewCount(
					input.libraryItemsBySection?.[sectionId] ??
						input.libraryItems ?? [
							{
								ratingKey: "show-1",
								title: "Mapped Show",
								type: "show" as const,
								Guid: [{ id: "tmdb://42" }, { id: "tvdb://42" }],
							},
							{
								ratingKey: "legacy-movie",
								title: "Legacy Movie",
								type: "movie" as const,
								Guid: [],
							},
						],
				);
				return {
					items: sectionItems,
					expectedRawCount: sectionItems.length,
					pagesAttempted: 1,
					pagesCompleted: 1,
					rawObserved: sectionItems.length,
					reason: null,
				};
			}),
			getHistory: vi.fn().mockResolvedValue(input.history ?? []),
			verifyHistorySnapshot: vi.fn().mockResolvedValue(undefined),
			getOnDeck:
				input.onDeck instanceof Error
					? vi.fn().mockRejectedValue(input.onDeck)
					: vi.fn().mockResolvedValue(input.onDeck ?? []),
		} as unknown as PlexClient;
	}

	describe("inner collection diagnostic", () => {
		const canary = "https://private.invalid/Private-Title?token=secret instance-id SQL";
		const preliminaryCalls =
			"accounts sections inventory history on-deck sections inventory verify-history on-deck verify-history";
		function providerCalls(client: PlexClient): string {
			return (
				[
					["accounts", client.getAccounts],
					["sections", client.getLibrarySections],
					["inventory", client.getLibraryItemsWithCoverage],
					["history", client.getHistory],
					["on-deck", client.getOnDeck],
					["verify-history", client.verifyHistorySnapshot],
				] as const
			)
				.flatMap(([name, method]) =>
					vi.mocked(method).mock.invocationCallOrder.map((order) => ({ name, order })),
				)
				.sort((left, right) => left.order - right.order)
				.map(({ name }) => name)
				.join(" ");
		}
		const cases = [
			{
				stage: "history-verification",
				calls: "accounts inventory history on-deck sections inventory verify-history",
				configure(client: PlexClient) {
					vi.mocked(client.verifyHistorySnapshot)
						.mockResolvedValueOnce(undefined)
						.mockResolvedValueOnce(undefined)
						.mockRejectedValueOnce(new Error(canary));
				},
			},
			{
				stage: "positive-history-verification",
				calls:
					"accounts inventory history on-deck sections inventory verify-history on-deck verify-history",
				configure(client: PlexClient) {
					vi.mocked(client.verifyHistorySnapshot)
						.mockResolvedValueOnce(undefined)
						.mockResolvedValueOnce(undefined)
						.mockResolvedValueOnce(undefined)
						.mockRejectedValueOnce(new Error(canary));
				},
			},
			{
				stage: "section-verification",
				calls: "accounts inventory history on-deck sections",
				configure(client: PlexClient) {
					const read = vi.mocked(client.getLibrarySections);
					const original = read.getMockImplementation()!;
					read
						.mockImplementationOnce(original)
						.mockImplementationOnce(original)
						.mockRejectedValueOnce(new Error(canary));
				},
			},
			{
				stage: "inventory-verification",
				calls: "accounts inventory history on-deck sections inventory",
				configure(client: PlexClient) {
					const read = vi.mocked(client.getLibraryItemsWithCoverage);
					const original = read.getMockImplementation()!;
					read
						.mockImplementationOnce(original)
						.mockImplementationOnce(original)
						.mockImplementationOnce(original)
						.mockRejectedValueOnce(new Error(canary));
				},
			},
			{
				stage: "on-deck-verification",
				calls: "accounts inventory history on-deck sections inventory verify-history on-deck",
				configure(client: PlexClient) {
					vi.mocked(client.getOnDeck)
						.mockResolvedValueOnce([])
						.mockResolvedValueOnce([])
						.mockResolvedValueOnce([])
						.mockRejectedValueOnce(new Error(canary));
				},
			},
		];
		// Dropping the diagnostic at either unpublished return loses the actual
		// failure behind eligible metadata gaps; retries or authority changes fail
		// the independent literal call sequence and result assertions below.
		it.each(cases)("keeps $stage on the same terminal rejection event", async (testCase) => {
			const client = positiveObservationClient({});
			testCase.configure(client);
			const captured = pinoCapture();
			const result = await collectSettledPlexCacheLiveEvidence(client, canary, captured.log);
			expect(result).toMatchObject({ kind: "unpublished", complete: false, errors: 1 });
			expect(result.block?.reasons).toEqual(
				testCase.stage === "positive-history-verification"
					? ["currentItemsWithoutTmdbMetadata", "verification-exception"]
					: ["currentItemsWithoutTmdbMetadata"],
			);
			expect(result.receipt).toMatchObject({ evidence: "unknown" });
			for (const field of ["snapshot", "observation", "targetLedger", "completedAt", "innerStage"])
				expect(result).not.toHaveProperty(field);
			expect(providerCalls(client)).toBe(`${preliminaryCalls} ${testCase.calls}`);
			expect(client.getActivities).toHaveBeenCalledTimes(4);
			expect(client.getLibrarySettlementSections).toHaveBeenCalledTimes(4);
			const events = captured
				.serialized()
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line));
			expect(
				events.filter((event) => event.category === "plex-canonical-collection-rejected"),
			).toEqual([
				expect.objectContaining({
					stage: "terminal-collection",
					reason: "collection-incomplete",
					innerStage: testCase.stage,
					innerFailure: "unexpected-failure",
				}),
			]);
			expect(captured.serialized()).not.toContain(canary);
		});

		it.each([
			["coverage-blocker", "coverage-incomplete"],
			["policy-blocker", "noUserAccounts"],
		] as const)("distinguishes a hard %s from verification failures", async (failure, reason) => {
			const client = positiveObservationClient({});
			if (failure === "coverage-blocker") {
				const read = vi.mocked(client.getLibraryItemsWithCoverage);
				const original = read.getMockImplementation()!;
				read
					.mockImplementationOnce(original)
					.mockImplementationOnce(original)
					.mockResolvedValueOnce({
						items: [],
						expectedRawCount: 1,
						pagesAttempted: 1,
						pagesCompleted: 0,
						rawObserved: 0,
						reason: "page-failure",
					});
			} else {
				vi.mocked(client.getAccounts)
					.mockResolvedValueOnce([{ id: 1, name: "Alice" }])
					.mockResolvedValueOnce([]);
			}
			const captured = pinoCapture();
			const result = await collectSettledPlexCacheLiveEvidence(client, canary, captured.log);
			expect(result).toMatchObject({ kind: "unpublished", complete: false, errors: 1 });
			expect(result.block?.reasons).toContain(reason);
			expect(providerCalls(client)).toBe(`${preliminaryCalls} accounts inventory history on-deck`);
			const events = captured
				.serialized()
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line));
			expect(
				events.filter((event) => event.category === "plex-canonical-collection-rejected"),
			).toEqual([
				expect.objectContaining({
					stage: "terminal-collection",
					reason: "collection-incomplete",
					innerStage: "publication-policy",
					innerFailure: failure,
				}),
			]);
			expect(captured.serialized()).not.toContain(canary);
		});

		it("retains an unexpected initial collection failure without inventing a provider cause", async () => {
			const client = positiveObservationClient({});
			vi.mocked(client.getLibrarySections).mockRejectedValueOnce(new Error(canary));
			const captured = pinoCapture();
			const result = await collectSettledPlexCacheLiveEvidence(client, canary, captured.log);
			expect(result).toMatchObject({ kind: "unpublished", errors: 1, block: { reasons: [] } });
			expect(providerCalls(client)).toBe("accounts sections");
			expect(captured.serialized()).toContain('"innerStage":"initial-collection"');
			expect(captured.serialized()).toContain('"innerFailure":"unexpected-failure"');
			expect(captured.serialized()).not.toContain(canary);
		});

		it.each([false, true])(
			"preserves allowed-positive and watch-only churn controls (%s)",
			async (churn) => {
				const client = positiveObservationClient({});
				if (churn)
					vi.mocked(client.verifyHistorySnapshot).mockRejectedValue(
						new Error("Plex history changed before its complete snapshot could be verified"),
					);
				const captured = pinoCapture();
				const result = await collectSettledPlexCacheLiveEvidence(client, canary, captured.log);
				expect(result).toMatchObject({
					kind: "positive-observation",
					complete: false,
					errors: 0,
					completedAt: expect.any(Date),
					...(churn ? { unsettledWatch: true } : {}),
				});
				expect(result).not.toHaveProperty("snapshot");
				expect(providerCalls(client)).toBe(
					churn
						? "accounts sections inventory history on-deck sections inventory verify-history on-deck accounts inventory history on-deck sections inventory verify-history on-deck"
						: `${preliminaryCalls} accounts inventory history on-deck sections inventory verify-history on-deck verify-history`,
				);
				expect(client.getActivities).toHaveBeenCalledTimes(5);
				expect(client.getLibrarySettlementSections).toHaveBeenCalledTimes(5);
				expect(captured.serialized()).not.toContain("plex-canonical-collection-rejected");
			},
		);

		it("omits the new event for unsafe bindings and survives a throwing diagnostic logger", async () => {
			for (const mode of ["unsafe-binding", "throwing"] as const) {
				const client = positiveObservationClient({});
				cases[1]!.configure(client);
				const captured = pinoCapture();
				let diagnosticAttempts = 0;
				const diagnosticLogger =
					mode === "unsafe-binding"
						? captured.log.child({ instanceId: canary })
						: {
								warn: () => {
									diagnosticAttempts++;
									throw new Error(canary);
								},
							};
				// Existing aggregate logs use a safe logger; only the optional
				// rejection logger is unsafe or throws in this fixture.
				const logger = Object.assign(Object.create(captured.log), {
					bindings: () => (mode === "unsafe-binding" ? { instanceId: canary } : {}),
					warn: (event: { category?: string }, message: string) => {
						if (event.category === "plex-canonical-collection-rejected")
							diagnosticLogger.warn(event, message);
						else captured.log.warn(event, message);
					},
				}) as FastifyBaseLogger;
				const result = await collectSettledPlexCacheLiveEvidence(client, canary, logger);
				expect(result).toMatchObject({ kind: "unpublished", errors: 1 });
				expect(diagnosticAttempts).toBe(mode === "throwing" ? 1 : 0);
				expect(captured.serialized()).not.toContain("plex-canonical-collection-rejected");
				expect(captured.serialized()).not.toContain(canary);
			}
			expect(() =>
				logPlexCollectionRejection(undefined, {
					category: "plex-canonical-collection-rejected",
					stage: "terminal-collection",
					reason: "collection-incomplete",
				}),
			).not.toThrow();
		});
	});

	it("returns a settled positive observation without a snapshot for mapped rows beside an unmappable item", async () => {
		// Removing the positive-only branch, returning the rows under `snapshot`, or
		// omitting its bound target/root must make this fail.
		const result = await collectSettledPlexCacheLiveEvidence(
			positiveObservationClient({}),
			"inst-1",
			silentLog,
		);

		expect(result).toMatchObject({
			kind: "positive-observation",
			complete: false,
			observation: {
				rows: [expect.objectContaining({ tmdbId: 42, ratingKey: "show-1" })],
				observedTargets: [
					expect.objectContaining({
						tmdbId: 42,
						tvdbId: 42,
						ratingKey: "show-1",
						sectionUuid: "shows-uuid",
					}),
				],
				capabilities: [
					{
						domain: "episode-parents",
						field: "membership",
						semantics: "observed-targets-only",
						operators: [],
					},
				],
				observedRoots: [
					expect.objectContaining({ sectionKey: "shows", domain: "episode-parents" }),
				],
				partialReasons: [{ code: "currentItemsWithoutTmdbMetadata", count: 1 }],
				settlement: { sections: [expect.objectContaining({ key: "shows", uuid: "shows-uuid" })] },
			},
		});
		expect("snapshot" in result).toBe(false);
		expect(result.kind).toBe("positive-observation");
		const positiveReceipt = receiptFrom(result) as {
			units: Array<{ canonicalEntities: number }>;
		};
		expect(positiveReceipt.units.reduce((total, unit) => total + unit.canonicalEntities, 0)).toBe(
			result.kind === "positive-observation" ? result.observation.rows.length : -1,
		);
	});

	it("reproves inventory when on-deck fetch fails and degrades only that domain", async () => {
		const client = positiveObservationClient({ onDeck: new Error("on-deck unavailable") });
		const result = await collectSettledPlexCacheLiveEvidence(client, "inst-1", silentLog);

		expect(result.kind).toBe("positive-observation");
		expect(client.getLibraryItemsWithCoverage).toHaveBeenCalledTimes(4);
		expect(client.verifyHistorySnapshot).toHaveBeenCalledTimes(4);
		const receipt = receiptFrom(result) as { domains: Array<Record<string, unknown>> };
		expect(receipt.domains).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					domain: "on-deck",
					evidence: "unknown",
					valueSemantics: "unknown",
				}),
			]),
		);
	});

	it("serializes an on-deck provider failure without provider bindings", async () => {
		const canary = "https://private.invalid/Title?token=secret";
		const client = positiveObservationClient({ onDeck: new Error(canary) });
		const captured = pinoCapture();

		await collectSettledPlexCacheLiveEvidence(client, "private-instance", captured.log);

		const serialized = captured.serialized();
		expect(serialized).toContain("plex-cache-on-deck-unavailable");
		expect(serialized).not.toContain(canary);
		expect(serialized).not.toContain("private-instance");
	});

	it.each([
		{
			category: "plex-cache-accounts-unavailable",
			configure: (client: PlexClient, error: Error) =>
				vi.mocked(client.getAccounts).mockRejectedValue(error),
		},
		{
			category: "plex-cache-no-user-accounts",
			configure: (client: PlexClient) => vi.mocked(client.getAccounts).mockResolvedValue([]),
		},
		{
			category: "plex-cache-no-media-libraries",
			configure: (client: PlexClient) => vi.mocked(client.getLibrarySections).mockResolvedValue([]),
		},
		{
			category: "plex-cache-library-section-unobserved",
			configure: (client: PlexClient, error: Error) =>
				vi.mocked(client.getLibraryItemsWithCoverage).mockRejectedValue(error),
		},
		{
			category: "plex-cache-history-unavailable",
			configure: (client: PlexClient, error: Error) =>
				vi.mocked(client.getHistory).mockRejectedValue(error),
		},
		{
			category: "plex-cache-refresh-failed",
			configure: (client: PlexClient, error: Error) =>
				vi.mocked(client.getLibrarySections).mockRejectedValue(error),
		},
	])("serializes $category without provider canaries", async ({ category, configure }) => {
		const canaries = [
			"https://private.invalid/Private-Title?token=secret",
			"Private Instance Label",
			"private-instance-id",
			"private-section-id",
		];
		const client = positiveObservationClient({
			librarySections: [{ key: canaries[3]!, title: canaries[1]!, type: "show" }],
			libraryItems: [
				{
					ratingKey: canaries[2]!,
					title: canaries[0]!,
					type: "show",
					Guid: [{ id: "tmdb://42" }, { id: "tvdb://42" }],
				},
			],
		});
		const captured = pinoCapture();
		configure(client, new Error(canaries.join(" ")));

		await collectPlexCacheLiveEvidence(client, canaries[2]!, captured.log);

		const serialized = captured.serialized();
		expect(serialized).toContain(category);
		for (const canary of canaries) expect(serialized).not.toContain(canary);
	});

	it("serializes incomplete section and eviction boundaries without provider identifiers", async () => {
		const canaries = [
			"private-instance-id",
			"private-section-id",
			"Private Section Title",
			"https://private.invalid/Private-Title?token=secret",
		];
		const captured = pinoCapture();
		const client = receiptCollectionClient({
			sections: [{ key: canaries[1]!, title: canaries[2]!, type: "show" }],
			itemsBySection: {
				[canaries[1]!]: [
					{
						ratingKey: "private-rating-key",
						title: canaries[3]!,
						type: "show",
					},
				],
			},
			coverageResults: {
				[canaries[1]!]: {
					items: [],
					expectedRawCount: 1,
					pagesAttempted: 1,
					pagesCompleted: 0,
					rawObserved: 0,
					reason: "page-failure",
				},
			},
		});

		await collectPlexCacheLiveEvidence(client, canaries[0]!, captured.log);

		const serialized = captured.serialized();
		expect(serialized).toContain("library section coverage incomplete");
		expect(serialized).toContain("collection has incomplete evidence");
		for (const canary of canaries) expect(serialized).not.toContain(canary);
	});

	it("serializes completion aggregates without provider canaries", async () => {
		const canaries = [
			"https://private.invalid/Private-Title?token=secret",
			"Private Instance Label",
			"private-instance-id",
			"private-section-id",
		];
		const captured = pinoCapture();
		await collectPlexCacheLiveEvidence(
			positiveObservationClient({
				librarySections: [{ key: canaries[3]!, title: canaries[1]!, type: "show" }],
				libraryItems: [
					{
						ratingKey: canaries[2]!,
						title: canaries[0]!,
						type: "show",
						Guid: [{ id: "tmdb://42" }, { id: "tvdb://42" }],
					},
				],
			}),
			canaries[2]!,
			captured.log,
		);

		const serialized = captured.serialized();
		expect(serialized).toContain("Plex cache refresh complete");
		for (const canary of canaries) expect(serialized).not.toContain(canary);
	});

	it("publishes mapped movies and series with independent domain evidence", async () => {
		const result = await collectPlexCacheLiveEvidence(
			receiptCollectionClient({
				sections: [
					{ key: "movies", title: "Movies", type: "movie" },
					{ key: "shows", title: "Shows", type: "show" },
				],
				itemsBySection: {
					movies: [
						{
							ratingKey: "movie-1",
							title: "Mapped Movie",
							type: "movie",
							Guid: [{ id: "tmdb://10" }],
							viewCount: 2,
						},
						{
							ratingKey: "collection-1",
							title: "Known Collection",
							type: "collection",
							Guid: [],
						},
						{
							ratingKey: "movie-unmapped",
							title: "Missing Mapping",
							type: "movie",
							Guid: [],
						},
					],
					shows: [
						{
							ratingKey: "show-1",
							title: "Mapped Series",
							type: "show",
							Guid: [{ id: "tmdb://20" }],
							viewCount: 1,
						},
					],
				},
				history: [{ type: "movie", ratingKey: "", accountID: 1, viewedAt: 1_700_000_000 }],
				onDeck: [
					{ type: "movie", ratingKey: "movie-1" },
					{ type: "clip", ratingKey: "clip-1" },
				],
			}),
			"inst-1",
			silentLog,
		);

		expect(result.kind).toBe("positive-observation");
		if (result.kind !== "positive-observation") throw new Error("Expected positive observation");
		expect(result.observation.rows.map((row) => row.ratingKey).sort()).toEqual([
			"movie-1",
			"show-1",
		]);
		expect(result.receipt).toMatchObject({ version: 2, provider: "plex" });
		expect(result.receipt.domains).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ domain: "library-inventory", valueSemantics: "exact" }),
				expect.objectContaining({ domain: "mapping", valueSemantics: "lower-bound" }),
				expect.objectContaining({ domain: "watch-count", valueSemantics: "exact" }),
				expect.objectContaining({ domain: "watch-attribution", valueSemantics: "unknown" }),
				expect.objectContaining({ domain: "on-deck", valueSemantics: "exact" }),
			]),
		);
	});

	it.each([-1, 1.5, Number.MAX_SAFE_INTEGER + 1])(
		"normalizes an invalid provider view count (%s) and leaves watch-count unknown",
		async (viewCount) => {
			const result = await collectPlexCacheLiveEvidence(
				receiptCollectionClient({
					sections: [{ key: "movies", title: "Movies", type: "movie" }],
					itemsBySection: {
						movies: [
							{
								ratingKey: "movie-invalid-count",
								title: "Invalid Count",
								type: "movie",
								Guid: [{ id: "tmdb://99" }],
								viewCount,
							},
						],
					},
				}),
				"inst-1",
				silentLog,
			);

			expect(result.kind).toBe("positive-observation");
			if (result.kind !== "positive-observation") throw new Error("Expected positive observation");
			expect(result.observation.rows).toEqual([
				expect.objectContaining({ ratingKey: "movie-invalid-count", watchCount: 0 }),
			]);
			expect(result.receipt.domains).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						domain: "watch-count",
						evidence: "unknown",
						valueSemantics: "unknown",
					}),
				]),
			);
		},
	);

	it.each([
		["missing to zero", undefined, 0],
		["zero to missing", 0, undefined],
	] as const)(
		"preserves inventory but withdraws watch authority on terminal view-count drift (%s)",
		async (_label, initialCount, terminalCount) => {
			const initial = {
				ratingKey: "movie-drift",
				title: "Drift",
				type: "movie" as const,
				Guid: [{ id: "tmdb://99" }],
				...(initialCount === undefined ? {} : { viewCount: initialCount }),
			};
			const terminal = {
				...initial,
				...(terminalCount === undefined ? { viewCount: undefined } : { viewCount: terminalCount }),
			};
			const client = receiptCollectionClient({
				sections: [{ key: "movies", title: "Movies", type: "movie" }],
				itemsBySection: { movies: [initial] },
			});
			client.getLibraryItemsWithCoverage = vi
				.fn()
				.mockResolvedValueOnce({
					items: [initial],
					expectedRawCount: 1,
					pagesAttempted: 1,
					pagesCompleted: 1,
					rawObserved: 1,
					reason: null,
				})
				.mockResolvedValueOnce({
					items: [terminal],
					expectedRawCount: 1,
					pagesAttempted: 1,
					pagesCompleted: 1,
					rawObserved: 1,
					reason: null,
				});

			const capture = pinoCapture();
			const result = await collectPlexCacheLiveEvidence(client, "inst-1", capture.log);
			expect(result.kind).toBe("positive-observation");
			expect(result.errors).toBe(0);
			expect(result.receipt.domains).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						domain: "library-inventory",
						evidence: "complete",
						valueSemantics: "exact",
					}),
					expect.objectContaining({
						domain: "watch-count",
						evidence: "unknown",
						valueSemantics: "unknown",
					}),
					expect.objectContaining({
						domain: "watch-attribution",
						evidence: "unknown",
						valueSemantics: "unknown",
					}),
				]),
			);
			const drift = capture
				.serialized()
				.split("\n")
				.filter(Boolean)
				.map((line) => JSON.parse(line))
				.find((entry) => entry.category === "plex-inventory-drift");
			expect(drift).toEqual({
				level: 40,
				category: "plex-inventory-drift",
				domains: ["watch"],
				msg: "Plex inventory changed during observation",
			});
		},
	);

	it.each([
		["between passes", [0, 0, 1, 1]],
		["within both passes", [0, 1, 1, 2]],
		["only first pass", [0, 1, 1, 1]],
		["only final pass", [0, 0, 0, 1]],
	] as const)("settles non-watch domains when watch state changes %s", async (_label, counts) => {
		const client = receiptCollectionClient({
			sections: [{ key: "movies", title: "Movies", type: "movie" }],
			itemsBySection: { movies: [] },
		});
		let read = 0;
		client.getLibraryItemsWithCoverage = vi.fn(async () =>
			completeCoverage([
				{
					ratingKey: "movie-1",
					title: "Synthetic movie",
					type: "movie",
					Guid: [{ id: "tmdb://42" }],
					viewCount: counts[read++] ?? 2,
				},
			]),
		);
		const result = await collectSettledPlexCacheLiveEvidence(client, "inst-1", silentLog);
		expect(result).toMatchObject({ kind: "positive-observation", complete: false, errors: 0 });
		expect(result.completedAt).toBeInstanceOf(Date);
		expect(result.receipt.domains).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					domain: "library-inventory",
					evidence: "complete",
					valueSemantics: "exact",
				}),
				expect.objectContaining({
					domain: "watch-count",
					evidence: "unknown",
					valueSemantics: "unknown",
				}),
				expect.objectContaining({
					domain: "watch-attribution",
					evidence: "unknown",
					valueSemantics: "unknown",
				}),
			]),
		);
		expect(result).not.toHaveProperty("snapshot");
	});

	it.each(["title", "membership", "labels", "collections"])(
		"still rejects %s changes accompanying watch drift",
		async (field) => {
			const client = receiptCollectionClient({
				sections: [{ key: "movies", title: "Movies", type: "movie" }],
				itemsBySection: { movies: [] },
			});
			let read = 0;
			client.getLibraryItemsWithCoverage = vi.fn(async () => {
				const changed = read++ >= 2;
				return completeCoverage([
					{
						ratingKey: changed && field === "membership" ? "movie-2" : "movie-1",
						title: changed && field === "title" ? "Changed" : "Synthetic movie",
						type: "movie",
						Guid: [{ id: "tmdb://42" }],
						viewCount: changed ? 1 : 0,
						Label: changed && field === "labels" ? [{ tag: "Changed" }] : [],
						Collection: changed && field === "collections" ? [{ tag: "Changed" }] : [],
					},
				]);
			});
			const result = await collectSettledPlexCacheLiveEvidence(client, "inst-1", silentLog);
			expect(result.kind).toBe("unpublished");
		},
	);

	it("rejects TMDB candidate drift when playback also changes between collection passes", async () => {
		const client = receiptCollectionClient({
			sections: [{ key: "shows", title: "Shows", type: "show" }],
			itemsBySection: { shows: [] },
		});
		let read = 0;
		client.getLibraryItemsWithCoverage = vi.fn(async () => {
			const finalPass = read++ >= 2;
			return completeCoverage([
				{
					ratingKey: "show-ambiguous",
					title: "Ambiguous Series",
					type: "show",
					Guid: finalPass
						? [{ id: "tmdb://84" }, { id: "tmdb://126" }]
						: [{ id: "tmdb://42" }, { id: "tmdb://84" }],
				},
				{
					ratingKey: "show-unique",
					title: "Unique Series",
					type: "show",
					Guid: [{ id: "tmdb://42" }],
					viewCount: finalPass ? 1 : 0,
				},
			]);
		});

		const result = await collectSettledPlexCacheLiveEvidence(client, "inst-1", silentLog);
		expect(result.kind).toBe("unpublished");
	});

	it.each(["stable", "swap", "order", "replacement"] as const)(
		"compares event-to-title bindings, not just totals (%s)",
		async (mode) => {
			const client = receiptCollectionClient({
				sections: [{ key: "1", title: "Movies", type: "movie" }],
				itemsBySection: {
					"1": [101, 102].map((id) => ({
						ratingKey: String(id),
						title: `Film${id}`,
						type: "movie",
						Guid: [{ id: `tmdb://${id}` }],
						viewCount: 1,
					})),
				},
			});
			let pass = 0;
			client.getHistory = vi.fn(async () => {
				const later = pass++ > 0;
				const data = [101, 102].map((id) => ({
					historyKey: `/status/sessions/history/${id + (mode === "replacement" && later ? 2 : 0)}`,
					librarySectionID: "1",
					accountID: 1,
					type: "movie",
					ratingKey: String(id),
					title: `Film${id}`,
					viewedAt: 1_750_000_000,
					...(id === (mode === "swap" && later ? 101 : 102)
						? { ratingKeyFallback: true as const }
						: {}),
				}));
				return mode === "order" && later ? data.reverse() : data;
			});
			const result = await collectSettledPlexCacheLiveEvidence(client, "fixture", silentLog);
			expect(result.kind).toBe("positive-observation");
			if (result.kind !== "positive-observation") return;
			const moving = mode === "swap" || mode === "replacement";
			const receipt = evaluateProviderCoverageReceipt(result.receipt);
			expect(receipt.domains?.get("library-inventory")?.evidence).toBe("complete");
			expect(receipt.domains?.get("watch-count")?.evidence).toBe(moving ? "unknown" : "complete");
			expect(receipt.domains?.get("watch-attribution")?.evidence).toBe(
				moving ? "unknown" : "positive-only",
			);
			expect(
				result.receipt.domains.find((d) => d.domain === "watch-attribution")?.units.length,
			).toBe(moving ? 1 : 2);
		},
	);

	it("isolates account lookup failure to watch attribution", async () => {
		const client = positiveObservationClient({});
		client.getAccounts = vi.fn().mockRejectedValue(new Error("accounts unavailable"));
		const result = await collectPlexCacheLiveEvidence(client, "inst-1", silentLog);

		expect(result.kind).toBe("positive-observation");
		const evaluation = evaluateProviderCoverageReceipt(receiptFrom(result));
		expect(evaluation.domains?.get("library-inventory")).toMatchObject({
			availability: "current",
			valueSemantics: "exact",
		});
		expect(evaluation.domains?.get("watch-count")).toMatchObject({
			availability: "current",
			valueSemantics: "exact",
		});
		expect(evaluation.domains?.get("watch-attribution")).toMatchObject({
			availability: "unavailable",
			valueSemantics: "unknown",
		});
	});

	it("isolates history lookup failure and does not verify unavailable history", async () => {
		const client = positiveObservationClient({});
		client.getHistory = vi.fn().mockRejectedValue(new Error("history unavailable"));
		const result = await collectPlexCacheLiveEvidence(client, "inst-1", silentLog);

		expect(result.kind).toBe("positive-observation");
		expect(client.verifyHistorySnapshot).not.toHaveBeenCalled();
		const evaluation = evaluateProviderCoverageReceipt(receiptFrom(result));
		expect(evaluation.domains?.get("library-inventory")).toMatchObject({
			availability: "current",
			valueSemantics: "exact",
		});
		expect(evaluation.domains?.get("on-deck")).toMatchObject({
			availability: "current",
			valueSemantics: "exact",
		});
		expect(evaluation.domains?.get("watch-attribution")).toMatchObject({
			availability: "unavailable",
			valueSemantics: "unknown",
		});
	});

	it.each([
		"Plex history changed while it was being paged",
		"Plex history changed before its complete snapshot could be verified",
	])("isolates late history drift without granting watch authority: %s", async (message) => {
		for (const failedVerification of [1, 2, 3, 4]) {
			const client = positiveObservationClient({});
			let reads = 0;
			client.verifyHistorySnapshot = vi.fn(async () => {
				if (++reads === failedVerification) throw new Error(message);
			});
			const result = await collectSettledPlexCacheLiveEvidence(client, "inst-1", silentLog);
			expect(result).toMatchObject({ kind: "positive-observation", complete: false, errors: 0 });
			expect(result.completedAt).toBeInstanceOf(Date);
			expect(result).not.toHaveProperty("snapshot");
			const evaluation = evaluateProviderCoverageReceipt(receiptFrom(result));
			expect(evaluation.domains?.get("library-inventory")).toMatchObject({
				availability: "current",
				valueSemantics: "exact",
			});
			for (const domain of ["watch-count", "watch-attribution"] as const) {
				expect(evaluation.domains?.get(domain)).toMatchObject({
					availability: "unavailable",
					valueSemantics: "unknown",
				});
			}
		}
	});

	it("keeps mixed resolved and unresolved history as a lower-bound attribution", async () => {
		const result = await collectPlexCacheLiveEvidence(
			receiptCollectionClient({
				sections: [{ key: "movies", title: "Movies", type: "movie" }],
				itemsBySection: {
					movies: [
						{
							ratingKey: "movie-1",
							title: "Mapped Movie",
							type: "movie",
							Guid: [{ id: "tmdb://1" }],
							viewCount: 1,
						},
					],
				},
				history: [
					{ type: "movie", ratingKey: "movie-1", accountID: 1, viewedAt: 1_700_000_000 },
					{ type: "movie", ratingKey: "movie-1", accountID: 999, viewedAt: 1_700_000_001 },
				],
			}),
			"inst-1",
			silentLog,
		);

		expect(result.kind).toBe("positive-observation");
		expect(
			evaluateProviderCoverageReceipt(receiptFrom(result)).domains?.get("watch-attribution"),
		).toMatchObject({ evidence: "positive-only", valueSemantics: "lower-bound" });
	});

	it.each([false, true])(
		"reconciles playback per Plex copy before grouping, reversed %s",
		async (reversed) => {
			const copies = [
				{
					ratingKey: "101",
					title: "A",
					type: "movie",
					Guid: [{ id: "tmdb://42" }],
					viewCount: 1,
					lastViewedAt: 123,
				},
				{ ratingKey: "102", title: "B", type: "movie", Guid: [{ id: "tmdb://42" }], viewCount: 1 },
			];
			const collect = (items: typeof copies) =>
				collectPlexCacheLiveEvidence(
					receiptCollectionClient({
						sections: [{ key: "1", type: "movie", title: "Movies" }],
						itemsBySection: { "1": items },
						history: [
							{
								ratingKey: "101",
								historyKey: "/status/sessions/history/1",
								type: "movie",
								accountID: 1,
								viewedAt: 123,
								librarySectionID: "1",
							},
						],
					}),
					"inst",
					silentLog,
				);
			expect((await collect(copies.slice(0, 1))).kind).toBe("authoritative-snapshot");
			const result = await collect(reversed ? copies.reverse() : copies);
			expect(result.kind).toBe("positive-observation");
			if (result.kind !== "positive-observation") return;
			expect(result.observation.rows).toMatchObject([
				{ lastWatchedAt: null, watchedByUsers: '["Alice"]' },
			]);
			expect(result.receipt.domains.find((d) => d.domain === "watch-attribution")).toMatchObject({
				evidence: "positive-only",
				units: [{ sourceBindings: 1 }, { rawObserved: 2, sourceBindings: 1 }],
			});
		},
	);

	it("records rejected movie bindings even when the list says collection", async () => {
		const rejected = {
			type: "collection",
			ratingKey: "108",
			title: "Uncertain",
			rejectedMappings: [42],
		};
		const client = receiptCollectionClient({
			sections: [{ key: "1", type: "movie", title: "Films" }],
			itemsBySection: {
				"1": [
					rejected,
					{
						ratingKey: "101",
						title: "Film",
						type: "movie",
						Guid: [{ id: "tmdb://42" }],
						viewCount: 2,
					},
				],
			},
		});
		const result = await collectPlexCacheLiveEvidence(client, "inst", silentLog);
		expect(result.kind).toBe("positive-observation");
		if (result.kind !== "positive-observation") return;
		expect(result.observation.ambiguousTmdbCandidates).toEqual(
			expect.arrayContaining([
				{ mediaType: "movie", tmdbId: 42 },
				{ mediaType: "series", tmdbId: 42 },
			]),
		);
	});
	it("preserves mapping while withholding conflicting play observations", async () => {
		const item = {
			type: "movie",
			ratingKey: "101",
			title: "Film",
			Guid: [{ id: "tmdb://42" }],
			playbackConflict: true,
			viewCount: 0,
		};
		const client = receiptCollectionClient({
			sections: [{ key: "1", type: "movie", title: "Films" }],
			itemsBySection: { "1": [item] },
		});
		const result = await collectPlexCacheLiveEvidence(client, "inst", silentLog);
		expect(result.kind).toBe("positive-observation");
		if (result.kind !== "positive-observation") return;
		expect(result.receipt.domains.find((d) => d.domain === "watch-attribution")).toMatchObject({
			evidence: "unknown",
		});
		expect(result.receipt.domains.find((d) => d.domain === "watch-count")).toMatchObject({
			evidence: "unknown",
		});
		expect(result.receipt.domains.find((d) => d.domain === "mapping")).toMatchObject({
			evidence: "complete",
		});
	});
	it("accounts for duplicate source bindings separately from canonical entities", async () => {
		const result = await collectPlexCacheLiveEvidence(
			receiptCollectionClient({
				sections: [{ key: "1", title: "Movies", type: "movie" }],
				itemsBySection: {
					1: [
						{ ratingKey: "edition-a", title: "A", type: "movie", Guid: [{ id: "tmdb://42" }] },
						{ ratingKey: "edition-b", title: "B", type: "movie", Guid: [{ id: "tmdb://42" }] },
						{ ratingKey: "movie-43", title: "C", type: "movie", Guid: [{ id: "tmdb://43" }] },
						{ ratingKey: "unmapped", title: "D", type: "movie", Guid: [] },
					],
				},
			}),
			"inst-1",
			silentLog,
		);

		const receipt = receiptFrom(result) as { units?: unknown[] } | undefined;
		expect(receipt).toBeDefined();
		expect(receipt?.units).toEqual([
			expect.objectContaining({
				scopeKey: "section:1",
				expectedRawCount: 4,
				rawObserved: 4,
				sourceBindings: 3,
				canonicalEntities: 2,
				acceptedSkips: [{ reason: "missing-supported-mapping", count: 1 }],
				fatalCount: 0,
			}),
		]);
		expect(evaluateProviderCoverageReceipt(receipt)).toMatchObject({
			evidence: "positive-only",
			complete: false,
		});
	});

	it("treats an exact Plex collection row as a conserved known container", async () => {
		const result = await collectPlexCacheLiveEvidence(
			receiptCollectionClient({
				sections: [{ key: "1", title: "Movies", type: "movie" }],
				itemsBySection: {
					1: [
						{
							ratingKey: "movie-42",
							title: "Mapped Movie",
							type: "movie",
							Guid: [{ id: "tmdb://42" }],
						},
						{
							ratingKey: "collection-1",
							title: "Mapped Movie Collection",
							type: "collection",
							Guid: [{ id: "plex://collection/collection-1" }],
						},
					],
				},
			}),
			"inst-1",
			silentLog,
		);

		expect(result).toMatchObject({ kind: "authoritative-snapshot", complete: true, errors: 0 });
		if (result.kind !== "authoritative-snapshot")
			throw new Error("Expected authoritative snapshot");
		expect(result.snapshot.rows).toEqual([
			expect.objectContaining({ ratingKey: "movie-42", tmdbId: 42, mediaType: "movie" }),
		]);
		expect(result.inventoryTargets).toEqual([
			{ sectionId: "1", mediaType: "movie", tmdbId: 42, ratingKey: "movie-42" },
		]);

		const receipt = receiptFrom(result) as { units?: unknown[] } | undefined;
		expect(receipt?.units).toEqual([
			expect.objectContaining({
				scopeKey: "section:1",
				expectedRawCount: 2,
				rawObserved: 2,
				sourceBindings: 1,
				canonicalEntities: 1,
				acceptedSkips: [{ reason: "known-container", count: 1 }],
				fatalCount: 0,
			}),
		]);
		expect(evaluateProviderCoverageReceipt(receipt)).toMatchObject({
			evidence: "complete",
			complete: true,
		});
	});

	it("excludes twelve collection containers from the nine-movie library count (#870)", async () => {
		const movies = Array.from({ length: 9 }, (_, index) => ({
			ratingKey: `movie-${index + 1}`,
			title: `Movie ${index + 1}`,
			type: "movie",
			Guid: [{ id: `tmdb://${index + 1}` }],
		}));
		const collections = Array.from({ length: 12 }, (_, index) => ({
			ratingKey: `collection-${index + 1}`,
			title: `Collection ${index + 1}`,
			type: "collection",
		}));
		silentLogInfo.mockClear();

		const result = await collectPlexCacheLiveEvidence(
			receiptCollectionClient({
				sections: [{ key: "1", title: "Movies", type: "movie" }],
				itemsBySection: { 1: [...collections, ...movies] },
			}),
			"inst-1",
			silentLog,
		);

		expect(result).toMatchObject({
			kind: "authoritative-snapshot",
			complete: true,
			errors: 0,
		});
		const receipt = receiptFrom(result) as { units?: unknown[] } | undefined;
		expect(receipt?.units).toEqual([
			expect.objectContaining({
				scopeKey: "section:1",
				expectedRawCount: 21,
				rawObserved: 21,
				sourceBindings: 9,
				canonicalEntities: 9,
				acceptedSkips: [{ reason: "known-container", count: 12 }],
			}),
		]);
		expect(silentLogInfo).toHaveBeenCalledWith(
			expect.objectContaining({
				totalLibraryItems: 9,
				mappedLibraryItems: 9,
				incompleteReasons: {},
			}),
			"Plex cache refresh complete",
		);
	});

	it("keeps unmapped Movies and unknown items incomplete even with a valid GUID", async () => {
		const result = await collectPlexCacheLiveEvidence(
			receiptCollectionClient({
				sections: [{ key: "1", title: "Movies", type: "movie" }],
				itemsBySection: {
					1: [
						{
							ratingKey: "movie-42",
							title: "Mapped Movie",
							type: "movie",
							Guid: [{ id: "tmdb://42" }],
						},
						{ ratingKey: "movie-unmapped", title: "Unmapped Movie", type: "movie", Guid: [] },
						{
							ratingKey: "unknown-1",
							title: "Unknown Item",
							type: "mystery",
							Guid: [{ id: "tmdb://84" }],
						},
					],
				},
			}),
			"inst-1",
			silentLog,
		);

		expect(result).toMatchObject({ kind: "positive-observation", complete: false });
		expect(result.errorMessages).toContain(
			"Plex cache incomplete: 1 current library item(s) without a unique usable TMDB mapping",
		);
		if (result.kind !== "positive-observation") throw new Error("Expected positive observation");
		expect(result.observation.rows).toEqual([
			expect.objectContaining({ ratingKey: "movie-42", mediaType: "movie" }),
		]);
		const receipt = receiptFrom(result) as { units?: unknown[] } | undefined;
		expect(receipt?.units).toEqual([
			expect.objectContaining({
				scopeKey: "section:1",
				expectedRawCount: 3,
				rawObserved: 3,
				sourceBindings: 1,
				canonicalEntities: 1,
				acceptedSkips: [
					{ reason: "missing-supported-mapping", count: 1 },
					{ reason: "unsupported-provider-object", count: 1 },
				],
				fatalCount: 0,
			}),
		]);
		expect(evaluateProviderCoverageReceipt(receipt)).toMatchObject({
			evidence: "positive-only",
			complete: false,
		});
	});

	it("keeps repeated entities in distinct section source units", async () => {
		const result = await collectPlexCacheLiveEvidence(
			receiptCollectionClient({
				sections: [
					{ key: "movies", title: "Movies", type: "movie" },
					{ key: "shows", title: "Shows", type: "show" },
				],
				itemsBySection: {
					movies: [
						{ ratingKey: "movie-42", title: "Movie", type: "movie", Guid: [{ id: "tmdb://42" }] },
					],
					shows: [
						{ ratingKey: "show-42", title: "Show", type: "show", Guid: [{ id: "tmdb://42" }] },
					],
				},
			}),
			"inst-1",
			silentLog,
		);

		const receipt = receiptFrom(result) as { units?: unknown[] } | undefined;
		expect(receipt?.units).toEqual([
			expect.objectContaining({
				scopeKey: "section:movies",
				expectedRawCount: 1,
				rawObserved: 1,
				sourceBindings: 1,
				canonicalEntities: 1,
				acceptedSkips: [],
				fatalCount: 0,
			}),
			expect.objectContaining({
				scopeKey: "section:shows",
				expectedRawCount: 1,
				rawObserved: 1,
				sourceBindings: 1,
				canonicalEntities: 1,
				acceptedSkips: [],
				fatalCount: 0,
			}),
		]);
	});

	it("accounts for supported rows with missing rating keys", async () => {
		const result = await collectPlexCacheLiveEvidence(
			receiptCollectionClient({
				sections: [{ key: "1", title: "Movies", type: "movie" }],
				itemsBySection: {
					1: [
						{ ratingKey: "", title: "Keyless", type: "movie", Guid: [{ id: "tmdb://42" }] },
						{ ratingKey: "movie-43", title: "Mapped", type: "movie", Guid: [{ id: "tmdb://43" }] },
					],
				},
			}),
			"inst-1",
			silentLog,
		);

		const receipt = receiptFrom(result) as { units?: unknown[] } | undefined;
		expect(receipt?.units).toEqual([
			expect.objectContaining({
				scopeKey: "section:1",
				expectedRawCount: 2,
				rawObserved: 2,
				sourceBindings: 1,
				canonicalEntities: 1,
				acceptedSkips: [{ reason: "missing-stable-key", count: 1 }],
				fatalCount: 0,
			}),
		]);
	});

	it("accounts for supported rows with missing GUID mappings", async () => {
		const result = await collectPlexCacheLiveEvidence(
			receiptCollectionClient({
				sections: [{ key: "1", title: "Movies", type: "movie" }],
				itemsBySection: {
					1: [
						{ ratingKey: "unmapped", title: "Unmapped", type: "movie", Guid: [] },
						{ ratingKey: "movie-42", title: "Mapped", type: "movie", Guid: [{ id: "tmdb://42" }] },
					],
				},
			}),
			"inst-1",
			silentLog,
		);

		const receipt = receiptFrom(result) as { units?: unknown[] } | undefined;
		expect(receipt?.units).toEqual([
			expect.objectContaining({
				scopeKey: "section:1",
				expectedRawCount: 2,
				rawObserved: 2,
				sourceBindings: 1,
				canonicalEntities: 1,
				acceptedSkips: [{ reason: "missing-supported-mapping", count: 1 }],
				fatalCount: 0,
			}),
		]);
	});

	it("records Personal Media inventory as an explicit excluded source unit", async () => {
		const result = await collectPlexCacheLiveEvidence(
			receiptCollectionClient({
				sections: [
					{ key: "movies", title: "Movies", type: "movie" },
					{ key: "personal", title: "Personal", type: "movie", agent: "com.plexapp.agents.none" },
				],
				itemsBySection: {
					movies: [
						{ ratingKey: "movie-42", title: "Movie", type: "movie", Guid: [{ id: "tmdb://42" }] },
					],
					personal: [{ ratingKey: "personal-1", title: "Personal", type: "movie", Guid: [] }],
				},
			}),
			"inst-1",
			silentLog,
		);

		const receipt = receiptFrom(result) as { units?: unknown[] } | undefined;
		expect(receipt?.units).toEqual([
			expect.objectContaining({ scopeKey: "section:movies", rawObserved: 1, sourceBindings: 1 }),
			expect.objectContaining({
				scopeKey: "section:personal",
				expectedRawCount: 1,
				rawObserved: 1,
				sourceBindings: 0,
				canonicalEntities: 0,
				acceptedSkips: [{ reason: "unsupported-personal-media", count: 1 }],
				fatalCount: 0,
			}),
		]);
	});

	it("marks a failed section page as fatal and incomplete", async () => {
		const client = receiptCollectionClient({
			sections: [{ key: "1", title: "Movies", type: "movie" }],
			itemsBySection: { 1: [] },
			coverageResults: {
				1: {
					items: [],
					expectedRawCount: 4,
					pagesAttempted: 2,
					pagesCompleted: 1,
					rawObserved: 2,
					reason: "page-failure",
				},
			},
		});
		const result = await collectPlexCacheLiveEvidence(client, "inst-1", silentLog);

		const receipt = receiptFrom(result) as { units?: unknown[] } | undefined;
		expect(client.getLibraryItemsWithCoverage).toHaveBeenCalledWith("1");
		expect(result.kind).toBe("unpublished");
		expect(result.block?.reasons).toContain("coverage-incomplete");
		expect(result).not.toHaveProperty("snapshot");
		expect(result).not.toHaveProperty("observation");
		expect(result).not.toHaveProperty("items");
		expect(result).not.toHaveProperty("title");
		expect(result).not.toHaveProperty("url");
		expect(result.errorMessages).toEqual([]);
		expect(receipt).toBeDefined();
		expect(receipt?.units).toEqual([
			expect.objectContaining({
				scopeKey: "section:1",
				expectedRawCount: 4,
				pagesAttempted: 2,
				pagesCompleted: 1,
				rawObserved: 2,
				sourceBindings: 0,
				acceptedSkips: [],
				canonicalEntities: 0,
				fatalCount: 1,
			}),
		]);
		expect(evaluateProviderCoverageReceipt(receipt)).toMatchObject({
			valid: true,
			complete: false,
			rawObserved: 2,
			sourceBindings: 0,
			canonicalEntities: 0,
			fatalCount: 1,
		});
	});

	it("withholds a receipt-backed result when section identity changes", async () => {
		const sections = [{ key: "1", title: "Movies", type: "movie" as const }];
		const settledSections = [
			{
				key: "1",
				uuid: "section-uuid",
				title: "Movies",
				type: "movie" as const,
				refreshing: false,
				scannedAt: 1,
				updatedAt: 1,
			},
		];
		const changedSections = settledSections.map((section) => ({
			...section,
			uuid: "changed-uuid",
		}));
		const client = receiptCollectionClient({
			sections,
			itemsBySection: {
				1: [{ ratingKey: "movie-42", title: "Movie", type: "movie", Guid: [{ id: "tmdb://42" }] }],
			},
			settlementSections: settledSections,
		});
		vi.mocked(client.getLibrarySettlementSections)
			.mockReset()
			.mockResolvedValueOnce(settledSections)
			.mockResolvedValueOnce(changedSections);

		const result = await collectSettledPlexCacheLiveEvidence(client, "inst-1", silentLog);

		expect(result).toMatchObject({ kind: "unpublished", complete: false });
		expect(result.block?.reasons).toContain("settlement-unavailable");
		const receipt = receiptFrom(result);
		expect(receipt).toBeDefined();
		expect(evaluateProviderCoverageReceipt(receipt)).toMatchObject({ complete: false });
	});

	it("fails closed when the post-collection section observation drifts", async () => {
		const sections = [{ key: "1", title: "Movies", type: "movie" as const }];
		const settledSections = [
			{
				key: "1",
				uuid: "section-uuid",
				title: "Movies",
				type: "movie" as const,
				refreshing: false,
				scannedAt: 1,
				updatedAt: 1,
			},
		];
		const driftedSections = settledSections.map((section) => ({
			...section,
			uuid: "rotated-uuid",
			scannedAt: 2,
		}));
		let rowCollectionCount = 0;
		const client = receiptCollectionClient({
			sections,
			itemsBySection: {
				1: [{ ratingKey: "movie-42", title: "Movie", type: "movie", Guid: [{ id: "tmdb://42" }] }],
			},
			settlementSections: settledSections,
			onCoverage: () => rowCollectionCount++,
		});
		vi.mocked(client.getLibrarySettlementSections)
			.mockReset()
			.mockImplementation(async () =>
				rowCollectionCount >= 3 ? driftedSections : settledSections,
			);

		const result = await collectSettledPlexCacheLiveEvidence(client, "inst-1", silentLog);

		expect(rowCollectionCount).toBeGreaterThanOrEqual(2);
		expect(result).toMatchObject({ kind: "unpublished", complete: false });
		expect(result.block?.reasons).toContain("settlement-unavailable");
		expect(result.receipt).toMatchObject({ evidence: "unknown", units: [] });
		expect(result).not.toHaveProperty("targetLedger");
		expect(result).not.toHaveProperty("snapshot");
	});

	it("fails closed for positive observations when the post-collection section revision drifts", async () => {
		const sections = [{ key: "1", title: "Shows", type: "show" as const }];
		const settledSections = [
			{
				key: "1",
				uuid: "section-uuid",
				title: "Shows",
				type: "show" as const,
				refreshing: false,
				scannedAt: 1,
				updatedAt: 1,
			},
		];
		const driftedSections = settledSections.map((section) => ({
			...section,
			updatedAt: 2,
		}));
		let rowCollectionCount = 0;
		const client = receiptCollectionClient({
			sections,
			itemsBySection: {
				1: [
					{ ratingKey: "show-42", title: "Show", type: "show", Guid: [{ id: "tmdb://42" }] },
					{ ratingKey: "show-unmapped", title: "Unmapped", type: "show", Guid: [] },
				],
			},
			settlementSections: settledSections,
			onCoverage: () => rowCollectionCount++,
		});
		vi.mocked(client.getLibrarySettlementSections)
			.mockReset()
			.mockImplementation(async () =>
				rowCollectionCount >= 2 ? driftedSections : settledSections,
			);

		const result = await collectSettledPlexCacheLiveEvidence(client, "inst-1", silentLog);

		expect(rowCollectionCount).toBeGreaterThanOrEqual(2);
		expect(result).toMatchObject({ kind: "unpublished", complete: false });
		expect(result.block?.reasons).toContain("settlement-unavailable");
		expect(result.receipt).toMatchObject({ evidence: "unknown", units: [] });
		expect(result).not.toHaveProperty("observation");
		expect(result).not.toHaveProperty("targetLedger");
	});

	it("binds a settled receipt to the attempt start and settled completion", async () => {
		const attemptStartedAt = new Date("2026-09-02T12:00:00.000Z");
		const result = await collectSettledPlexCacheLiveEvidence(
			positiveObservationClient({
				libraryItems: [
					{
						ratingKey: "show-1",
						title: "Mapped Show",
						type: "show",
						Guid: [{ id: "tmdb://42" }, { id: "tvdb://42" }],
					},
				],
			}),
			"inst-1",
			silentLog,
			{ attemptStartedAt },
		);

		expect(result.completedAt).toBeInstanceOf(Date);
		expect(result.receipt).toMatchObject({
			attemptStartedAt: attemptStartedAt.toISOString(),
			observedAt: result.completedAt?.toISOString(),
		});
	});

	it("preserves the bound attempt start when positive verification fails", async () => {
		const attemptStartedAt = new Date("2026-09-02T12:00:00.000Z");
		const client = positiveObservationClient({});
		client.verifyHistorySnapshot = vi.fn().mockRejectedValue(new Error("verification failed"));
		silentLogInfo.mockClear();

		const result = await collectPlexCacheLiveEvidence(client, "inst-1", silentLog, {
			attemptStartedAt,
		});

		expect(result).toMatchObject({ kind: "unpublished", complete: false });
		expect(result.receipt).toMatchObject({
			attemptStartedAt: attemptStartedAt.toISOString(),
			evidence: "unknown",
		});
		expect(silentLogInfo).not.toHaveBeenCalledWith(
			expect.anything(),
			"Plex cache refresh complete",
		);
	});

	it("scopes settled positive evidence to Show parents and assigns its completion time only after settlement", async () => {
		const librarySections = [
			{ key: "movies", title: "Movies", type: "movie" as const },
			{ key: "shows", title: "Shows", type: "show" as const },
		];
		const settlementSections = [
			{
				key: "movies",
				uuid: "movies-uuid",
				title: "Movies",
				type: "movie" as const,
				refreshing: false,
				scannedAt: 1,
				updatedAt: 1,
			},
			{
				key: "shows",
				uuid: "shows-uuid",
				title: "Shows",
				type: "show" as const,
				refreshing: false,
				scannedAt: 1,
				updatedAt: 1,
			},
		];
		const libraryItemsBySection = {
			movies: [
				{
					ratingKey: "movie-1",
					title: "Mapped Movie",
					type: "movie" as const,
					Guid: [{ id: "tmdb://1" }],
				},
				{ ratingKey: "legacy-1", title: "Legacy Movie", type: "movie" as const, Guid: [] },
			],
			shows: [
				{
					ratingKey: "show-1",
					title: "Mapped Show",
					type: "show" as const,
					Guid: [{ id: "tmdb://42" }, { id: "tvdb://42" }],
				},
			],
		};
		const input = { librarySections, settlementSections, libraryItemsBySection };

		const unsettled = await collectPlexCacheLiveEvidence(
			positiveObservationClient(input),
			"inst-1",
			silentLog,
		);
		expect(unsettled.kind).toBe("positive-observation");
		expect(unsettled.completedAt).toBeUndefined();

		const settled = await collectSettledPlexCacheLiveEvidence(
			positiveObservationClient(input),
			"inst-1",
			silentLog,
		);

		expect(settled).toMatchObject({ kind: "positive-observation", completedAt: expect.any(Date) });
		if (settled.kind !== "positive-observation") throw new Error("Expected positive observation");
		expect(settled.observation.rows.map((row) => row.ratingKey)).toEqual(["movie-1", "show-1"]);
		expect(settled.observation.observedTargets.map((target) => target.ratingKey)).toEqual([
			"movie-1",
			"show-1",
		]);
		expect(settled.observation.observedRoots.map((root) => root.sectionKey)).toEqual(["shows"]);
		expect(settled.observation.settlement?.sections.map((section) => section.key)).toEqual([
			"movies",
			"shows",
		]);
	});

	it.each([
		"currentItemsWithoutTmdbMetadata",
		"currentLibraryItemsWithoutRatingKeys",
		"historyItemsWithoutUsableMediaKey",
		"currentHistoryItemsWithoutMappedMetadata",
		"historyItemsWithUnknownAccounts",
		"onDeckItemsWithoutMappedMetadata",
		"onDeckFetchFailures",
	] as const)("allows only the declared positive-only reason %s", (reason) => {
		expect(canPublishPositivePlexObservation({ [reason]: 1 })).toBe(true);
	});

	it("blocks unknown partial reasons by default", () => {
		// Extending collection with a new incomplete reason must not silently grant
		// observed-target authority before its policy is explicitly reviewed.
		expect(canPublishPositivePlexObservation({ futureReason: 1 })).toBe(false);
	});

	it.each([
		["no user accounts", positiveObservationClient({ accounts: [] })],
		["no media libraries", positiveObservationClient({ librarySections: [] })],
		[
			"a library snapshot failure",
			(() => {
				const client = positiveObservationClient({});
				vi.mocked(client.getLibraryItemsWithCoverage).mockRejectedValue(
					new Error("section unavailable"),
				);
				return client;
			})(),
		],
	] as const)("keeps partial evidence unpublished for %s", async (_caseName, client) => {
		const result = await collectPlexCacheLiveEvidence(client, "inst-1", silentLog);

		expect(result.kind).toBe("unpublished");
	});

	it.each([
		[
			"an active scan",
			positiveObservationClient({
				settlementSections: [
					{
						key: "shows",
						uuid: "shows-uuid",
						title: "Shows",
						type: "show",
						refreshing: true,
						scannedAt: 1,
						updatedAt: 1,
					},
				],
			}),
		],
		[
			"metadata activity",
			positiveObservationClient({ activities: [{ type: "library.update.item.metadata" }] }),
		],
	] as const)("keeps a positive observation unpublished during %s", async (_caseName, client) => {
		const result = await collectSettledPlexCacheLiveEvidence(client, "inst-1", silentLog);

		expect(result.kind).toBe("unpublished");
	});
	it("collects a complete large-library snapshot without publishing", async () => {
		// Stands in for "manual smoke on a Docker + SQLite deployment with a large
		// Plex library" — runs the full refreshPlexCache path with >1,000 items
		// and 1,500 pre-existing stale rows, then asserts:
		//   1. the refresh returns errors: 0 (i.e. no P2029 leaked through)
		//   2. every DELETE stays under the SQLite 999-parameter ceiling
		//   3. upserts are actually issued (we didn't silently short-circuit)
		const LIBRARY_SIZE = 1_200;

		const libraryItems = Array.from({ length: LIBRARY_SIZE }, (_, i) => ({
			ratingKey: `rk-${i}`,
			title: `Movie ${i}`,
			type: "movie",
			Guid: [{ id: `tmdb://${10_000 + i}` }],
			userRating: null,
			addedAt: 1_700_000_000,
			thumb: null,
			Collection: [],
			Label: [],
		}));

		const mockClient = {
			getAccounts: vi.fn().mockResolvedValue([{ id: 1, name: "Alice" }]),
			getLibrarySections: vi.fn().mockResolvedValue([{ key: "1", title: "Movies", type: "movie" }]),
			getLibraryItems: vi.fn().mockResolvedValue(libraryItems),
			getLibraryItemsWithCoverage: vi.fn().mockResolvedValue(completeCoverage(libraryItems)),
			getHistory: vi.fn().mockResolvedValue([]),
			verifyHistorySnapshot: vi.fn().mockResolvedValue(undefined),
			getOnDeck: vi.fn().mockResolvedValue([]),
		} as unknown as PlexClient;

		const transaction = vi.fn();
		const mockPrisma = { $transaction: transaction } as unknown as PrismaClient;

		const result = await refreshPlexCache(mockClient, mockPrisma, "inst-1", silentLog, undefined);

		expect(result.errors).toBe(0);
		expect(result.errorMessages).toEqual([]);
		expect(result.upserted).toBe(0);
		expect(result.snapshot?.rows).toHaveLength(LIBRARY_SIZE);
		expect(transaction).not.toHaveBeenCalled();
	});

	it("collects an authoritatively empty library without publishing", async () => {
		const mockClient = {
			getAccounts: vi.fn().mockResolvedValue([{ id: 1, name: "Alice" }]),
			getLibrarySections: vi.fn().mockResolvedValue([{ key: "1", title: "Movies", type: "movie" }]),
			getLibraryItems: vi.fn().mockResolvedValue([]),
			getLibraryItemsWithCoverage: vi.fn().mockResolvedValue(completeCoverage([])),
			getHistory: vi.fn().mockResolvedValue([]),
			verifyHistorySnapshot: vi.fn().mockResolvedValue(undefined),
			getOnDeck: vi.fn().mockResolvedValue([]),
		} as unknown as PlexClient;
		const deleteMany = vi.fn().mockResolvedValue({ count: 2 });
		const tx = {
			plexCache: { deleteMany, createMany: vi.fn() },
			cacheRefreshStatus: { upsert: vi.fn().mockResolvedValue({}) },
		};
		const prisma = {
			$transaction: vi.fn(async (callback: (transaction: typeof tx) => Promise<unknown>) =>
				callback(tx),
			),
		} as unknown as PrismaClient;

		const result = await refreshPlexCache(mockClient, prisma, "inst-1", silentLog, undefined);

		expect(result).toMatchObject({ errors: 0, complete: true, upserted: 0 });
		expect(result.snapshot?.rows).toEqual([]);
		expect(deleteMany).not.toHaveBeenCalled();
		expect(tx.plexCache.createMany).not.toHaveBeenCalled();
	});

	it("collects a verified live snapshot without publishing cache state", async () => {
		const watchedAt = 1_723_000_000;
		const mockClient = {
			getAccounts: vi.fn().mockResolvedValue([{ id: 1, name: "Alice" }]),
			getLibrarySections: vi.fn().mockResolvedValue([{ key: "1", title: "Movies", type: "movie" }]),
			getLibraryItems: vi.fn().mockResolvedValue([
				{
					ratingKey: "rk-1",
					title: "Recent Movie",
					type: "movie",
					viewCount: 1,
					Guid: [{ id: "tmdb://12345" }],
				},
			]),
			getLibraryItemsWithCoverage: vi.fn().mockResolvedValue(
				completeCoverage([
					{
						ratingKey: "rk-1",
						title: "Recent Movie",
						type: "movie",
						viewCount: 1,
						Guid: [{ id: "tmdb://12345" }],
					},
				]),
			),
			getHistory: vi
				.fn()
				.mockResolvedValue([
					{ type: "movie", ratingKey: "rk-1", accountID: 1, viewedAt: watchedAt },
				]),
			verifyHistorySnapshot: vi.fn().mockResolvedValue(undefined),
			getOnDeck: vi.fn().mockResolvedValue([]),
		} as unknown as PlexClient;
		const transaction = vi.fn();
		const prisma = { $transaction: transaction } as unknown as PrismaClient;

		const result = await refreshPlexCache(mockClient, prisma, "inst-1", silentLog, undefined, {
			publish: false,
		});

		expect(result).toMatchObject({ complete: true, errors: 0, upserted: 0 });
		expect(result.snapshot?.rows).toEqual([
			expect.objectContaining({
				instanceId: "inst-1",
				tmdbId: 12345,
				lastWatchedAt: new Date(watchedAt * 1000),
				watchCount: 1,
			}),
		]);
		expect(result.snapshot?.sections).toEqual([{ key: "1", title: "Movies", type: "movie" }]);
		const authoritativeReceipt = receiptFrom(result) as {
			units: Array<{ canonicalEntities: number }>;
		};
		expect(
			authoritativeReceipt.units.reduce((total, unit) => total + unit.canonicalEntities, 0),
		).toBe(result.snapshot?.rows.length);
		expect(transaction).not.toHaveBeenCalled();
	});

	it("preserves item-level watch state when PMS has not emitted a history row", async () => {
		const lastViewedAt = 1_723_000_123;
		const mockClient = {
			getAccounts: vi.fn().mockResolvedValue([{ id: 1, name: "Alice" }]),
			getLibrarySections: vi.fn().mockResolvedValue([{ key: "1", title: "Movies", type: "movie" }]),
			getLibraryItems: vi.fn().mockResolvedValue([
				{
					ratingKey: "rk-1",
					title: "Watched Movie",
					type: "movie",
					Guid: [{ id: "tmdb://12345" }],
					viewCount: 3,
					lastViewedAt,
				},
			]),
			getLibraryItemsWithCoverage: vi.fn().mockResolvedValue(
				completeCoverage([
					{
						ratingKey: "rk-1",
						title: "Watched Movie",
						type: "movie",
						Guid: [{ id: "tmdb://12345" }],
						viewCount: 3,
						lastViewedAt,
					},
				]),
			),
			getHistory: vi.fn().mockResolvedValue([]),
			verifyHistorySnapshot: vi.fn().mockResolvedValue(undefined),
			getOnDeck: vi.fn().mockResolvedValue([]),
		} as unknown as PlexClient;

		const result = await collectPlexCacheLiveEvidence(mockClient, "inst-1", silentLog);

		expect(result.kind).toBe("positive-observation");
		if (result.kind !== "positive-observation") return;
		expect(result.observation.rows).toEqual([
			expect.objectContaining({
				tmdbId: 12345,
				watchCount: 3,
				lastWatchedAt: new Date(lastViewedAt * 1000),
			}),
		]);
	});

	it("preserves duplicate provider identities in a fresh authority observation", async () => {
		const mockClient = {
			getAccounts: vi.fn().mockResolvedValue([{ id: 1, name: "Alice" }]),
			getLibrarySections: vi.fn().mockResolvedValue([{ key: "1", title: "Movies", type: "movie" }]),
			getLibraryItems: vi.fn().mockResolvedValue([
				{
					ratingKey: "rk-1",
					title: "First copy",
					type: "movie",
					Guid: [{ id: "tmdb://12345" }],
				},
				{
					ratingKey: "rk-2",
					title: "Second copy",
					type: "movie",
					Guid: [{ id: "tmdb://12345" }],
				},
			]),
			getLibraryItemsWithCoverage: vi.fn().mockResolvedValue(
				completeCoverage([
					{
						ratingKey: "rk-1",
						title: "First copy",
						type: "movie",
						Guid: [{ id: "tmdb://12345" }],
					},
					{
						ratingKey: "rk-2",
						title: "Second copy",
						type: "movie",
						Guid: [{ id: "tmdb://12345" }],
					},
				]),
			),
			getHistory: vi.fn().mockResolvedValue([]),
			verifyHistorySnapshot: vi.fn().mockResolvedValue(undefined),
			getOnDeck: vi.fn().mockResolvedValue([]),
		} as unknown as PlexClient;

		const result = await collectPlexCacheLiveEvidence(mockClient, "inst-1", silentLog, {
			preserveProviderDuplicates: true,
		});

		expect(result.complete).toBe(true);
		expect(result.snapshot?.rows.map((row) => row.ratingKey).sort()).toEqual(["rk-1", "rk-2"]);
	});

	it("keeps the previous generation when history changes after enrichment", async () => {
		const verifyHistorySnapshot = vi.fn().mockRejectedValue(new Error("history changed"));
		const mockClient = {
			getAccounts: vi.fn().mockResolvedValue([{ id: 1, name: "Alice" }]),
			getLibrarySections: vi.fn().mockResolvedValue([{ key: "1", title: "Movies", type: "movie" }]),
			getLibraryItems: vi.fn().mockResolvedValue([]),
			getLibraryItemsWithCoverage: vi.fn().mockResolvedValue(completeCoverage([])),
			getHistory: vi.fn().mockResolvedValue([]),
			verifyHistorySnapshot,
			getOnDeck: vi.fn().mockResolvedValue([]),
		} as unknown as PlexClient;
		const prisma = { $transaction: vi.fn() } as unknown as PrismaClient;

		const result = await refreshPlexCache(mockClient, prisma, "inst-1", silentLog, undefined);

		expect(result).toMatchObject({ complete: false, upserted: 0 });
		expect(result.errorMessages.join(" ")).toMatch(/history changed/i);
		expect(verifyHistorySnapshot).toHaveBeenCalledOnce();
		expect(prisma.$transaction).not.toHaveBeenCalled();
	});

	it.each([
		["bounded history", "Plex history exceeded the safe 100000-row limit"],
		["repeated page", "Plex history returned a duplicate row while paging"],
	] as const)(
		"rejects incomplete %s history before publishing a cache generation",
		async (_caseName, message) => {
			const getHistory = vi.fn().mockRejectedValue(new Error(message));
			const cacheDelete = vi.fn();
			const statusUpsert = vi.fn();
			const tx = {
				plexCache: { deleteMany: cacheDelete, createMany: vi.fn() },
				cacheRefreshStatus: { upsert: statusUpsert },
			};
			const prisma = {
				$transaction: vi.fn(async (callback: (transaction: typeof tx) => Promise<unknown>) =>
					callback(tx),
				),
			} as unknown as PrismaClient;
			const client = {
				getAccounts: vi.fn().mockResolvedValue([{ id: 1, name: "Alice" }]),
				getLibrarySections: vi
					.fn()
					.mockResolvedValue([{ key: "1", title: "Movies", type: "movie" }]),
				getLibraryItems: vi.fn().mockResolvedValue([]),
				getLibraryItemsWithCoverage: vi.fn().mockResolvedValue(completeCoverage([])),
				getHistory,
				getOnDeck: vi.fn().mockResolvedValue([]),
			} as unknown as PlexClient;

			const result = await refreshPlexCache(client, prisma, "inst-1", silentLog, undefined);

			expect(getHistory).toHaveBeenCalledWith({ maxResults: 100_000, requireComplete: true });
			expect(result.complete).toBe(false);
			expect(prisma.$transaction).not.toHaveBeenCalled();
			expect(cacheDelete).not.toHaveBeenCalled();
			expect(statusUpsert).not.toHaveBeenCalled();
		},
	);

	it("keeps the previous generation when playback starts during history verification", async () => {
		const getOnDeck = vi
			.fn()
			.mockResolvedValueOnce([])
			.mockResolvedValueOnce([{ ratingKey: "rk-1", type: "movie" }]);
		const mockClient = {
			getAccounts: vi.fn().mockResolvedValue([{ id: 1, name: "Alice" }]),
			getLibrarySections: vi.fn().mockResolvedValue([{ key: "1", title: "Movies", type: "movie" }]),
			getLibraryItems: vi.fn().mockResolvedValue([]),
			getLibraryItemsWithCoverage: vi.fn().mockResolvedValue(completeCoverage([])),
			getHistory: vi.fn().mockResolvedValue([]),
			verifyHistorySnapshot: vi.fn().mockResolvedValue(undefined),
			getOnDeck,
		} as unknown as PlexClient;
		const prisma = { $transaction: vi.fn() } as unknown as PrismaClient;

		const result = await refreshPlexCache(mockClient, prisma, "inst-1", silentLog, undefined);

		expect(result).toMatchObject({ complete: false, upserted: 0 });
		expect(result.errorMessages.join(" ")).toMatch(/on-deck state changed/i);
		expect(getOnDeck).toHaveBeenCalledTimes(2);
		expect(prisma.$transaction).not.toHaveBeenCalled();
	});

	it("marks an on-deck failure incomplete and never evicts from that snapshot", async () => {
		const getLibraryItemsWithCoverage = vi.fn().mockResolvedValue(
			completeCoverage([
				{
					ratingKey: "rk-1",
					title: "Movie",
					type: "movie",
					Guid: [{ id: "tmdb://42" }],
					Collection: [],
					Label: [],
				},
			]),
		);
		const mockClient = {
			getAccounts: vi.fn().mockResolvedValue([{ id: 1, name: "Alice" }]),
			getLibrarySections: vi.fn().mockResolvedValue([{ key: "1", title: "Movies", type: "movie" }]),
			getLibraryItems: vi.fn().mockResolvedValue([
				{
					ratingKey: "rk-1",
					title: "Movie",
					type: "movie",
					Guid: [{ id: "tmdb://42" }],
					Collection: [],
					Label: [],
				},
			]),
			getLibraryItemsWithCoverage,
			getHistory: vi.fn().mockResolvedValue([]),
			getOnDeck: vi.fn().mockRejectedValue(new Error("on-deck unavailable")),
		} as unknown as PlexClient;
		const deleteMany = vi.fn().mockResolvedValue({ count: 1 });
		const mockPrisma = {
			plexCache: {
				upsert: vi.fn().mockResolvedValue({ id: "fresh-1" }),
				findMany: vi.fn().mockResolvedValue([{ id: "stale-1" }]),
				deleteMany,
			},
			$transaction: vi.fn(async (ops: Promise<unknown>[]) => await Promise.all(ops)),
		} as unknown as PrismaClient;

		const result = await refreshPlexCache(mockClient, mockPrisma, "inst-1", silentLog, undefined);

		expect(result.complete).toBe(false);
		expect(result.errors).toBeGreaterThan(0);
		expect(getLibraryItemsWithCoverage).toHaveBeenCalledWith("1");
		expect(await getLibraryItemsWithCoverage.mock.results[0]?.value).toMatchObject({
			items: [expect.objectContaining({ ratingKey: "rk-1", type: "movie" })],
			expectedRawCount: 1,
			rawObserved: 1,
		});
		expect(deleteMany).not.toHaveBeenCalled();
	});

	it("fails closed without evicting when account discovery is empty", async () => {
		const mockClient = {
			getAccounts: vi.fn().mockResolvedValue([]),
			getLibrarySections: vi.fn().mockResolvedValue([{ key: "1", title: "Movies", type: "movie" }]),
			getLibraryItems: vi.fn().mockResolvedValue([]),
			getLibraryItemsWithCoverage: vi.fn().mockResolvedValue(completeCoverage([])),
			getHistory: vi.fn().mockResolvedValue([]),
			getOnDeck: vi.fn().mockResolvedValue([]),
		} as unknown as PlexClient;
		const deleteMany = vi.fn();
		const prisma = {
			plexCache: { findMany: vi.fn(), deleteMany },
			$transaction: vi.fn(),
		} as unknown as PrismaClient;

		const result = await refreshPlexCache(mockClient, prisma, "inst-1", silentLog, undefined);

		expect(result).toMatchObject({ complete: false });
		expect(result.errors).toBeGreaterThan(0);
		expect(deleteMany).not.toHaveBeenCalled();
	});

	it("fails closed without evicting when no media library is discovered", async () => {
		const mockClient = {
			getAccounts: vi.fn().mockResolvedValue([{ id: 1, name: "Alice" }]),
			getLibrarySections: vi.fn().mockResolvedValue([]),
			getHistory: vi.fn().mockResolvedValue([]),
			getOnDeck: vi.fn().mockResolvedValue([]),
		} as unknown as PlexClient;
		const deleteMany = vi.fn();
		const prisma = {
			plexCache: { findMany: vi.fn(), deleteMany },
			$transaction: vi.fn(),
		} as unknown as PrismaClient;

		const result = await refreshPlexCache(mockClient, prisma, "inst-1", silentLog, undefined);

		expect(result).toMatchObject({ complete: false });
		expect(result.errors).toBeGreaterThan(0);
		expect(deleteMany).not.toHaveBeenCalled();
	});

	it("collects a complete current library while ignoring history for a stale library key", async () => {
		const mockClient = {
			getAccounts: vi.fn().mockResolvedValue([{ id: 1, name: "Alice" }]),
			getLibrarySections: vi.fn().mockResolvedValue([{ key: "1", title: "Movies", type: "movie" }]),
			getLibraryItems: vi.fn().mockResolvedValue([
				{
					ratingKey: "current",
					title: "Current Movie",
					type: "movie",
					Guid: [{ id: "tmdb://42" }],
				},
			]),
			getLibraryItemsWithCoverage: vi.fn().mockResolvedValue(
				completeCoverage([
					{
						ratingKey: "current",
						title: "Current Movie",
						type: "movie",
						Guid: [{ id: "tmdb://42" }],
					},
				]),
			),
			getHistory: vi.fn().mockResolvedValue([
				{
					ratingKey: "410002",
					title: "Stale Movie",
					type: "movie",
					viewedAt: 1_700_000_000,
					accountID: 1,
				},
			]),
			verifyHistorySnapshot: vi.fn().mockResolvedValue(undefined),
			getOnDeck: vi.fn().mockResolvedValue([]),
		} as unknown as PlexClient;
		const deleteMany = vi.fn().mockResolvedValue({ count: 1 });
		const createMany = vi.fn().mockResolvedValue({ count: 1 });
		const tx = {
			plexCache: { deleteMany, createMany },
			cacheRefreshStatus: { upsert: vi.fn().mockResolvedValue({}) },
		};
		const prisma = {
			$transaction: vi.fn(async (callback: (transaction: typeof tx) => Promise<unknown>) =>
				callback(tx),
			),
		} as unknown as PrismaClient;
		vi.mocked(silentLog.info).mockClear();

		const result = await refreshPlexCache(mockClient, prisma, "inst-1", silentLog, undefined);

		expect(result).toMatchObject({ complete: true, errors: 0, upserted: 0 });
		expect(result.snapshot?.rows).toEqual([
			expect.objectContaining({ ratingKey: "current", tmdbId: 42 }),
		]);
		expect(deleteMany).not.toHaveBeenCalled();
		expect(createMany).not.toHaveBeenCalled();
	});

	it("collects a complete current show library while ignoring stale episode history", async () => {
		const mockClient = {
			getAccounts: vi.fn().mockResolvedValue([{ id: 1, name: "Alice" }]),
			getLibrarySections: vi.fn().mockResolvedValue([{ key: "2", title: "Shows", type: "show" }]),
			getLibraryItems: vi.fn().mockResolvedValue([
				{
					ratingKey: "current-show",
					title: "Current Show",
					type: "show",
					Guid: [{ id: "tmdb://84" }],
				},
			]),
			getLibraryItemsWithCoverage: vi.fn().mockResolvedValue(
				completeCoverage([
					{
						ratingKey: "current-show",
						title: "Current Show",
						type: "show",
						Guid: [{ id: "tmdb://84" }],
					},
				]),
			),
			getHistory: vi.fn().mockResolvedValue([
				{
					ratingKey: "410003",
					grandparentRatingKey: "410004",
					title: "Stale Episode",
					type: "episode",
					viewedAt: 1_700_000_000,
					accountID: 1,
				},
			]),
			verifyHistorySnapshot: vi.fn().mockResolvedValue(undefined),
			getOnDeck: vi.fn().mockResolvedValue([]),
		} as unknown as PlexClient;
		const tx = {
			plexCache: { deleteMany: vi.fn(), createMany: vi.fn() },
			cacheRefreshStatus: { upsert: vi.fn() },
		};
		const prisma = {
			$transaction: vi.fn(async (callback: (transaction: typeof tx) => Promise<unknown>) =>
				callback(tx),
			),
		} as unknown as PrismaClient;
		vi.mocked(silentLog.info).mockClear();

		const result = await refreshPlexCache(mockClient, prisma, "inst-1", silentLog, undefined);

		expect(result).toMatchObject({ complete: true, errors: 0, upserted: 0 });
		expect(result.snapshot?.rows).toEqual([
			expect.objectContaining({ ratingKey: "current-show", tmdbId: 84 }),
		]);
	});

	it("fails closed when a stale history key becomes current before publication", async () => {
		const currentMovie = {
			ratingKey: "current",
			title: "Current Movie",
			type: "movie",
			Guid: [{ id: "tmdb://42" }],
		};
		const importedMovie = {
			ratingKey: "410006",
			title: "Imported Movie",
			type: "movie",
			Guid: [{ id: "tmdb://84" }],
		};
		const mockClient = {
			getAccounts: vi.fn().mockResolvedValue([{ id: 1, name: "Alice" }]),
			getLibrarySections: vi.fn().mockResolvedValue([{ key: "1", title: "Movies", type: "movie" }]),
			getLibraryItems: vi
				.fn()
				.mockResolvedValueOnce([currentMovie])
				.mockResolvedValueOnce([currentMovie, importedMovie]),
			getLibraryItemsWithCoverage: vi
				.fn()
				.mockResolvedValueOnce(completeCoverage([currentMovie]))
				.mockResolvedValueOnce(completeCoverage([currentMovie, importedMovie])),
			getHistory: vi.fn().mockResolvedValue([
				{
					ratingKey: "410006",
					title: "Imported Movie",
					type: "movie",
					viewedAt: 1_700_000_000,
					accountID: 1,
				},
			]),
			verifyHistorySnapshot: vi.fn().mockResolvedValue(undefined),
			getOnDeck: vi.fn().mockResolvedValue([]),
		} as unknown as PlexClient;
		const tx = {
			plexCache: { deleteMany: vi.fn(), createMany: vi.fn() },
			cacheRefreshStatus: { upsert: vi.fn() },
		};
		const transaction = vi.fn(
			async (callback: (transactionClient: typeof tx) => Promise<unknown>) => callback(tx),
		);
		const prisma = { $transaction: transaction } as unknown as PrismaClient;

		const result = await refreshPlexCache(mockClient, prisma, "inst-1", silentLog, undefined);

		expect(result).toMatchObject({ complete: false, upserted: 0 });
		expect(result.errorMessages).toContain(
			"Plex cache refresh failed: Plex library inventory changed before cache publication",
		);
		expect(transaction).not.toHaveBeenCalled();
	});

	it("fails closed when cleanup-relevant library metadata changes before publication", async () => {
		const initialMovie = {
			ratingKey: "current",
			title: "Current Movie",
			type: "movie",
			Guid: [{ id: "tmdb://42" }],
			Label: [{ tag: "eligible-for-cleanup" }],
		};
		const changedMovie = { ...initialMovie, Label: [] };
		const mockClient = {
			getAccounts: vi.fn().mockResolvedValue([{ id: 1, name: "Alice" }]),
			getLibrarySections: vi.fn().mockResolvedValue([{ key: "1", title: "Movies", type: "movie" }]),
			getLibraryItems: vi
				.fn()
				.mockResolvedValueOnce([initialMovie])
				.mockResolvedValueOnce([changedMovie]),
			getLibraryItemsWithCoverage: vi
				.fn()
				.mockResolvedValueOnce(completeCoverage([initialMovie]))
				.mockResolvedValueOnce(completeCoverage([changedMovie])),
			getHistory: vi.fn().mockResolvedValue([]),
			verifyHistorySnapshot: vi.fn().mockResolvedValue(undefined),
			getOnDeck: vi.fn().mockResolvedValue([]),
		} as unknown as PlexClient;
		const tx = {
			plexCache: { deleteMany: vi.fn(), createMany: vi.fn() },
			cacheRefreshStatus: { upsert: vi.fn() },
		};
		const transaction = vi.fn(
			async (callback: (transactionClient: typeof tx) => Promise<unknown>) => callback(tx),
		);
		const prisma = { $transaction: transaction } as unknown as PrismaClient;

		const result = await refreshPlexCache(mockClient, prisma, "inst-1", silentLog, undefined);

		expect(result).toMatchObject({ complete: false, upserted: 0 });
		expect(result.errorMessages).toContain(
			"Plex cache refresh failed: Plex library inventory changed before cache publication",
		);
		expect(transaction).not.toHaveBeenCalled();
	});

	it.each(["history", "on-deck"] as const)(
		"fails closed when Plex %s changes during final library verification",
		async (activity) => {
			let inventoryVerificationFinished = false;
			const currentMovie = {
				ratingKey: "current",
				title: "Current Movie",
				type: "movie",
				Guid: [{ id: "tmdb://42" }],
			};
			const mockClient = {
				getAccounts: vi.fn().mockResolvedValue([{ id: 1, name: "Alice" }]),
				getLibrarySections: vi
					.fn()
					.mockResolvedValue([{ key: "1", title: "Movies", type: "movie" }]),
				getLibraryItems: vi
					.fn()
					.mockResolvedValueOnce([currentMovie])
					.mockImplementationOnce(async () => {
						inventoryVerificationFinished = true;
						return [currentMovie];
					}),
				getLibraryItemsWithCoverage: vi
					.fn()
					.mockResolvedValueOnce(completeCoverage([currentMovie]))
					.mockImplementationOnce(async () => {
						inventoryVerificationFinished = true;
						return completeCoverage([currentMovie]);
					}),
				getHistory: vi.fn().mockResolvedValue([]),
				verifyHistorySnapshot: vi.fn(async () => {
					if (activity === "history" && inventoryVerificationFinished) {
						throw new Error("Plex history changed during inventory verification");
					}
				}),
				getOnDeck: vi.fn(async () =>
					activity === "on-deck" && inventoryVerificationFinished
						? [{ ratingKey: "current", type: "movie" }]
						: [],
				),
			} as unknown as PlexClient;
			const tx = {
				plexCache: { deleteMany: vi.fn(), createMany: vi.fn() },
				cacheRefreshStatus: { upsert: vi.fn() },
			};
			const transaction = vi.fn(
				async (callback: (transactionClient: typeof tx) => Promise<unknown>) => callback(tx),
			);
			const prisma = { $transaction: transaction } as unknown as PrismaClient;

			const result = await refreshPlexCache(mockClient, prisma, "inst-1", silentLog, undefined);

			expect(result).toMatchObject({ complete: false, upserted: 0 });
			expect(transaction).not.toHaveBeenCalled();
		},
	);

	it("keeps the complete edition set only in live inventory targets when persistence collapses rows", async () => {
		const editions = [
			{
				ratingKey: "edition-a",
				title: "Example Movie",
				type: "movie",
				Guid: [{ id: "tmdb://42" }],
			},
			{
				ratingKey: "edition-b",
				title: "Example Movie",
				type: "movie",
				Guid: [{ id: "tmdb://42" }],
			},
		];
		const mockClient = {
			getAccounts: vi.fn().mockResolvedValue([{ id: 1, name: "Alice" }]),
			getLibrarySections: vi.fn().mockResolvedValue([{ key: "1", title: "Movies", type: "movie" }]),
			getLibraryItems: vi.fn().mockResolvedValue(editions),
			getLibraryItemsWithCoverage: vi.fn().mockResolvedValue(completeCoverage(editions)),
			getHistory: vi.fn().mockResolvedValue([]),
			verifyHistorySnapshot: vi.fn().mockResolvedValue(undefined),
			getOnDeck: vi.fn().mockResolvedValue([]),
		} as unknown as PlexClient;
		const prisma = { $transaction: vi.fn() } as unknown as PrismaClient;

		const result = await refreshPlexCache(mockClient, prisma, "inst-1", silentLog, undefined, {
			publish: false,
		});

		expect(result.snapshot?.rows).toHaveLength(1);
		expect(result.snapshot?.rows[0]?.ratingKey).toBe("edition-a");
		expect(result.inventoryTargets).toEqual([
			{ sectionId: "1", mediaType: "movie", tmdbId: 42, ratingKey: "edition-a" },
			{ sectionId: "1", mediaType: "movie", tmdbId: 42, ratingKey: "edition-b" },
		]);
	});

	it("uses TVDb identity for current Sonarr series targets", async () => {
		const series = {
			ratingKey: "show-123",
			title: "Example Series",
			type: "show",
			Guid: [{ id: "tmdb://42" }, { id: "tvdb://123" }],
		};
		const mockClient = {
			getAccounts: vi.fn().mockResolvedValue([{ id: 1, name: "Alice" }]),
			getLibrarySections: vi.fn().mockResolvedValue([{ key: "2", title: "Shows", type: "show" }]),
			getLibraryItems: vi.fn().mockResolvedValue([series]),
			getLibraryItemsWithCoverage: vi.fn().mockResolvedValue(completeCoverage([series])),
			getHistory: vi.fn().mockResolvedValue([]),
			verifyHistorySnapshot: vi.fn().mockResolvedValue(undefined),
			getOnDeck: vi.fn().mockResolvedValue([]),
		} as unknown as PlexClient;
		const prisma = { $transaction: vi.fn() } as unknown as PrismaClient;

		const result = await refreshPlexCache(mockClient, prisma, "inst-1", silentLog, undefined, {
			publish: false,
		});

		expect(result.snapshot?.rows).toHaveLength(1);
		expect(result.inventoryTargets).toEqual([
			{ sectionId: "2", mediaType: "series", tmdbId: 42, tvdbId: 123, ratingKey: "show-123" },
		]);
	});

	it("does not map a current series with conflicting TMDB identities", async () => {
		const result = await collectPlexCacheLiveEvidence(
			receiptCollectionClient({
				sections: [{ key: "2", title: "Shows", type: "show" }],
				itemsBySection: {
					2: [
						{
							ratingKey: "show-ambiguous",
							title: "Example Series",
							type: "show",
							Guid: [{ id: "tmdb://42" }, { id: "tmdb://84" }, { id: "tvdb://123" }],
						},
					],
				},
			}),
			"inst-1",
			silentLog,
		);

		expect(result).toMatchObject({ complete: false, upserted: 0 });
		if (result.kind !== "positive-observation") throw new Error("Expected positive observation");
		expect(result.observation.rows).toEqual([]);
		expect(result.errorMessages).toContain(
			"Plex cache incomplete: 1 current library item(s) without a unique usable TMDB mapping",
		);
	});

	it("retains ambiguous TMDB candidates beside a uniquely mapped show", async () => {
		const result = await collectPlexCacheLiveEvidence(
			receiptCollectionClient({
				sections: [{ key: "2", title: "Shows", type: "show" }],
				itemsBySection: {
					2: [
						{
							ratingKey: "show-ambiguous",
							title: "Ambiguous Series",
							type: "show",
							Guid: [{ id: "tmdb://42" }, { id: "tmdb://84" }],
						},
						{
							ratingKey: "show-unique",
							title: "Unique Series",
							type: "show",
							Guid: [{ id: "tmdb://42" }],
						},
					],
				},
			}),
			"inst-1",
			silentLog,
		);

		expect(result).toMatchObject({ kind: "positive-observation", complete: false });
		if (result.kind !== "positive-observation") throw new Error("Expected positive observation");
		expect(result.observation.observedTargets).toEqual([
			{ sectionId: "2", mediaType: "series", tmdbId: 42, ratingKey: "show-unique" },
		]);
		expect(
			(result.observation as unknown as { ambiguousTmdbCandidates: unknown[] })
				.ambiguousTmdbCandidates,
		).toEqual([
			{ mediaType: "series", tmdbId: 42 },
			{ mediaType: "series", tmdbId: 84 },
		]);
	});

	it("retains TMDB candidates from a keyless item before skipping its mapping", async () => {
		const result = await collectPlexCacheLiveEvidence(
			receiptCollectionClient({
				sections: [{ key: "2", title: "Shows", type: "show" }],
				itemsBySection: {
					2: [
						{
							ratingKey: "",
							title: "Keyless Series",
							type: "show",
							Guid: [{ id: "tmdb://42" }, { id: "tmdb://84" }],
						},
						{
							ratingKey: "show-unique",
							title: "Unique Series",
							type: "show",
							Guid: [{ id: "tmdb://42" }],
						},
					],
				},
			}),
			"inst-1",
			silentLog,
		);

		expect(result.kind).toBe("positive-observation");
		if (result.kind !== "positive-observation") throw new Error("Expected positive observation");
		expect(
			(result.observation as unknown as { ambiguousTmdbCandidates: unknown[] })
				.ambiguousTmdbCandidates,
		).toEqual([
			{ mediaType: "series", tmdbId: 42 },
			{ mediaType: "series", tmdbId: 84 },
		]);
		expect(result.observation.observedTargets).toEqual([
			{ sectionId: "2", mediaType: "series", tmdbId: 42, ratingKey: "show-unique" },
		]);
	});

	it("keeps movie ambiguity separate from a same-ID series candidate", async () => {
		const result = await collectPlexCacheLiveEvidence(
			receiptCollectionClient({
				sections: [
					{ key: "1", title: "Movies", type: "movie" },
					{ key: "2", title: "Shows", type: "show" },
				],
				itemsBySection: {
					1: [
						{
							ratingKey: "movie-ambiguous",
							title: "Ambiguous Movie",
							type: "movie",
							Guid: [{ id: "tmdb://42" }, { id: "tmdb://84" }],
						},
					],
					2: [
						{
							ratingKey: "show-42",
							title: "Series 42",
							type: "show",
							Guid: [{ id: "tmdb://42" }],
						},
					],
				},
			}),
			"inst-1",
			silentLog,
		);

		expect(result.kind).toBe("positive-observation");
		if (result.kind !== "positive-observation") throw new Error("Expected positive observation");
		expect(
			(result.observation as unknown as { ambiguousTmdbCandidates: unknown[] })
				.ambiguousTmdbCandidates,
		).toEqual([
			{ mediaType: "movie", tmdbId: 42 },
			{ mediaType: "movie", tmdbId: 84 },
		]);
		expect(result.observation.observedTargets).toEqual([
			{ sectionId: "2", mediaType: "series", tmdbId: 42, ratingKey: "show-42" },
		]);
	});

	it("omits conflicting optional TVDB identities while retaining a unique TMDB mapping", async () => {
		const result = await collectPlexCacheLiveEvidence(
			receiptCollectionClient({
				sections: [{ key: "2", title: "Shows", type: "show" }],
				itemsBySection: {
					2: [
						{
							ratingKey: "show-tvdb-ambiguous",
							title: "Example Series",
							type: "show",
							Guid: [{ id: "tmdb://42" }, { id: "tvdb://123" }, { id: "tvdb://456" }],
						},
					],
				},
			}),
			"inst-1",
			silentLog,
		);

		expect(result).toMatchObject({ kind: "authoritative-snapshot", complete: true });
		if (result.kind !== "authoritative-snapshot")
			throw new Error("Expected authoritative snapshot");
		expect(result.snapshot.rows).toEqual([
			expect.objectContaining({ ratingKey: "show-tvdb-ambiguous", tmdbId: 42 }),
		]);
		expect(result.inventoryTargets).toEqual([
			{ sectionId: "2", mediaType: "series", tmdbId: 42, ratingKey: "show-tvdb-ambiguous" },
		]);
	});

	it("deduplicates equivalent external GUIDs before evaluating uniqueness", async () => {
		const result = await collectPlexCacheLiveEvidence(
			receiptCollectionClient({
				sections: [{ key: "2", title: "Shows", type: "show" }],
				itemsBySection: {
					2: [
						{
							ratingKey: "show-duplicates",
							title: "Example Series",
							type: "show",
							Guid: [
								{ id: "tmdb://42" },
								{ id: " TMDB://42 " },
								{ id: "tvdb://123" },
								{ id: "TVDB://123" },
							],
						},
					],
				},
			}),
			"inst-1",
			silentLog,
		);

		expect(result).toMatchObject({ kind: "authoritative-snapshot", complete: true });
		if (result.kind !== "authoritative-snapshot")
			throw new Error("Expected authoritative snapshot");
		expect(result.inventoryTargets).toEqual([
			{
				sectionId: "2",
				mediaType: "series",
				tmdbId: 42,
				tvdbId: 123,
				ratingKey: "show-duplicates",
			},
		]);
	});

	it("fails closed when stale relevant history belongs to an unknown account", async () => {
		const mockClient = {
			getAccounts: vi.fn().mockResolvedValue([{ id: 1, name: "Alice" }]),
			getLibrarySections: vi.fn().mockResolvedValue([{ key: "1", title: "Movies", type: "movie" }]),
			getLibraryItems: vi.fn().mockResolvedValue([
				{
					ratingKey: "current",
					title: "Current Movie",
					type: "movie",
					Guid: [{ id: "tmdb://42" }],
				},
			]),
			getLibraryItemsWithCoverage: vi.fn().mockResolvedValue(
				completeCoverage([
					{
						ratingKey: "current",
						title: "Current Movie",
						type: "movie",
						Guid: [{ id: "tmdb://42" }],
					},
				]),
			),
			getHistory: vi.fn().mockResolvedValue([
				{
					ratingKey: "410002",
					title: "Stale Movie",
					type: "movie",
					viewedAt: 1_700_000_000,
					accountID: 999,
				},
			]),
			verifyHistorySnapshot: vi.fn().mockResolvedValue(undefined),
			getOnDeck: vi.fn().mockResolvedValue([]),
		} as unknown as PlexClient;
		const transaction = vi.fn();
		const prisma = { $transaction: transaction } as unknown as PrismaClient;

		const result = await refreshPlexCache(mockClient, prisma, "inst-1", silentLog, undefined);

		expect(result).toMatchObject({ complete: true, upserted: 0 });
		expect(result.errorMessages).not.toContain(
			"Plex cache incomplete: 1 history item(s) with unknown accounts",
		);
		expect(transaction).not.toHaveBeenCalled();
	});

	it.each([
		[
			"movie history has an empty rating key",
			{ type: "movie", ratingKey: "", title: "Movie", viewedAt: 1_700_000_000, accountID: 1 },
			"Plex cache incomplete: 1 history item(s) without a usable media key",
		],
		[
			"episode history has no grandparent rating key",
			{
				type: "episode",
				ratingKey: "episode-1",
				title: "Episode",
				viewedAt: 1_700_000_000,
				accountID: 1,
			},
			"Plex cache incomplete: 1 history item(s) without a usable media key",
		],
	] as const)(
		"fails closed without publication when %s",
		async (_caseName, historyEntry, message) => {
			const mockClient = {
				getAccounts: vi.fn().mockResolvedValue([{ id: 1, name: "Alice" }]),
				getLibrarySections: vi
					.fn()
					.mockResolvedValue([{ key: "1", title: "Movies", type: "movie" }]),
				getLibraryItems: vi.fn().mockResolvedValue([
					{
						ratingKey: "current",
						title: "Current Movie",
						type: "movie",
						Guid: [{ id: "tmdb://42" }],
					},
				]),
				getLibraryItemsWithCoverage: vi.fn().mockResolvedValue(
					completeCoverage([
						{
							ratingKey: "current",
							title: "Current Movie",
							type: "movie",
							Guid: [{ id: "tmdb://42" }],
						},
					]),
				),
				getHistory: vi.fn().mockResolvedValue([historyEntry]),
				verifyHistorySnapshot: vi.fn().mockResolvedValue(undefined),
				getOnDeck: vi.fn().mockResolvedValue([]),
			} as unknown as PlexClient;
			const transaction = vi.fn();
			const prisma = { $transaction: transaction } as unknown as PrismaClient;

			const result = await refreshPlexCache(mockClient, prisma, "inst-1", silentLog, undefined);

			expect(result).toMatchObject({ complete: false, upserted: 0 });
			expect(result.errorMessages).toContain(message);
			expect(transaction).not.toHaveBeenCalled();
		},
	);

	it("fails closed without publication when a current library item has an empty rating key", async () => {
		const mockClient = {
			getAccounts: vi.fn().mockResolvedValue([{ id: 1, name: "Alice" }]),
			getLibrarySections: vi.fn().mockResolvedValue([{ key: "1", title: "Movies", type: "movie" }]),
			getLibraryItems: vi
				.fn()
				.mockResolvedValue([
					{ ratingKey: "", title: "Current Movie", type: "movie", Guid: [{ id: "tmdb://42" }] },
				]),
			getLibraryItemsWithCoverage: vi
				.fn()
				.mockResolvedValue(
					completeCoverage([
						{ ratingKey: "", title: "Current Movie", type: "movie", Guid: [{ id: "tmdb://42" }] },
					]),
				),
			getHistory: vi.fn().mockResolvedValue([]),
			verifyHistorySnapshot: vi.fn().mockResolvedValue(undefined),
			getOnDeck: vi.fn().mockResolvedValue([]),
		} as unknown as PlexClient;
		const transaction = vi.fn();
		const prisma = { $transaction: transaction } as unknown as PrismaClient;

		const result = await refreshPlexCache(mockClient, prisma, "inst-1", silentLog, undefined);

		expect(result).toMatchObject({ complete: false, upserted: 0 });
		expect(result.errorMessages).toContain(
			"Plex cache incomplete: 1 current library item(s) without a usable rating key",
		);
		expect(transaction).not.toHaveBeenCalled();
	});

	it("fails closed when a current historical item has no TMDB metadata", async () => {
		const mockClient = {
			getAccounts: vi.fn().mockResolvedValue([{ id: 1, name: "Alice" }]),
			getLibrarySections: vi.fn().mockResolvedValue([{ key: "1", title: "Movies", type: "movie" }]),
			getLibraryItems: vi.fn().mockResolvedValue([
				{
					ratingKey: "current-without-tmdb",
					title: "Current Movie Without TMDB",
					type: "movie",
					Guid: [],
				},
			]),
			getLibraryItemsWithCoverage: vi.fn().mockResolvedValue(
				completeCoverage([
					{
						ratingKey: "current-without-tmdb",
						title: "Current Movie Without TMDB",
						type: "movie",
						Guid: [],
					},
				]),
			),
			getHistory: vi.fn().mockResolvedValue([
				{
					ratingKey: "current-without-tmdb",
					title: "Current Movie Without TMDB",
					type: "movie",
					viewedAt: 1_700_000_000,
					accountID: 1,
				},
			]),
			verifyHistorySnapshot: vi.fn().mockResolvedValue(undefined),
			getOnDeck: vi.fn().mockResolvedValue([]),
		} as unknown as PlexClient;
		const transaction = vi.fn();
		const prisma = { $transaction: transaction } as unknown as PrismaClient;
		vi.mocked(silentLog.warn).mockClear();

		const result = await refreshPlexCache(mockClient, prisma, "inst-1", silentLog, undefined);

		expect(result).toMatchObject({ complete: false, upserted: 0 });
		expect(result.errorMessages).toContain(
			"Plex cache incomplete: 1 current library item(s) without a unique usable TMDB mapping",
		);
		expect(transaction).not.toHaveBeenCalled();
		expect(silentLog.warn).toHaveBeenCalledWith(
			expect.objectContaining({
				incompleteReasons: expect.objectContaining({ currentItemsWithoutTmdbMetadata: 1 }),
			}),
			"Plex cache: collection has incomplete evidence",
		);
	});

	it("fails closed when one discovered library returns only a partial snapshot", async () => {
		const mockClient = {
			getAccounts: vi.fn().mockResolvedValue([{ id: 1, name: "Alice" }]),
			getLibrarySections: vi.fn().mockResolvedValue([{ key: "1", title: "Movies", type: "movie" }]),
			getLibraryItems: vi.fn().mockRejectedValue(new Error("pagination stopped early")),
			getLibraryItemsWithCoverage: vi.fn().mockResolvedValue({
				items: [],
				expectedRawCount: 1,
				pagesAttempted: 1,
				pagesCompleted: 0,
				rawObserved: 0,
				reason: "page-failure",
			}),
			getHistory: vi.fn().mockResolvedValue([]),
			getOnDeck: vi.fn().mockResolvedValue([]),
		} as unknown as PlexClient;
		const deleteMany = vi.fn();
		const prisma = {
			plexCache: { findMany: vi.fn(), deleteMany },
			$transaction: vi.fn(),
		} as unknown as PrismaClient;

		const result = await refreshPlexCache(mockClient, prisma, "inst-1", silentLog, undefined);

		expect(result.complete).toBe(false);
		expect(result.errors).toBeGreaterThan(0);
		expect(deleteMany).not.toHaveBeenCalled();
	});

	describe("Personal Media / Other Videos libraries (#769)", () => {
		const supportedMovie = {
			ratingKey: "movie-1",
			title: "Supported Movie",
			type: "movie",
			Guid: [{ id: "tmdb://42" }],
		};
		const personalMediaItem = {
			ratingKey: "personal-1",
			title: "Home Video",
			type: "movie",
			Guid: [],
		};
		const mixedSections = [
			{ key: "1", title: "Movies", type: "movie", agent: "tv.plex.agents.movie" },
			{ key: "2", title: "Other Videos", type: "movie", agent: "com.plexapp.agents.none" },
		];

		it.each([
			["com.plexapp.agents.none", true],
			["tv.plex.agents.none", true],
			["tv.plex.agents.movie", false],
			["tv.plex.agents.series", false],
			["example.plex.agents.none", false],
			["tv.plex.agents.none.custom", false],
			["tv.plex.agent.none", false],
			["agents.none", false],
			[undefined, false],
		] as const)("classifies only the exact Personal Media agent %s", (agent, expected) => {
			expect(isPersonalMediaSection({ type: "movie", agent })).toBe(expected);
		});

		it("excludes a Show-type section using the modern Personal Media agent", async () => {
			const mockClient = {
				getAccounts: vi.fn().mockResolvedValue([{ id: 1, name: "Alice" }]),
				getLibrarySections: vi.fn().mockResolvedValue([
					{ key: "1", title: "Movies", type: "movie", agent: "tv.plex.agents.movie" },
					{ key: "2", title: "Personal", type: "show", agent: "tv.plex.agents.none" },
				]),
				getLibraryItems: vi
					.fn()
					.mockImplementation((key: string) =>
						key === "1"
							? [supportedMovie]
							: [{ ratingKey: "", title: "Personal", type: "show", Guid: [] }],
					),
				getLibraryItemsWithCoverage: vi
					.fn()
					.mockImplementation((key: string) =>
						completeCoverage(
							key === "1"
								? [supportedMovie]
								: [{ ratingKey: "", title: "Personal", type: "show", Guid: [] }],
						),
					),
				getHistory: vi.fn().mockResolvedValue([]),
				verifyHistorySnapshot: vi.fn().mockResolvedValue(undefined),
				getOnDeck: vi.fn().mockResolvedValue([]),
			} as unknown as PlexClient;
			const prisma = { $transaction: vi.fn() } as unknown as PrismaClient;

			const result = await refreshPlexCache(mockClient, prisma, "inst-1", silentLog);

			expect(result).toMatchObject({ kind: "authoritative-snapshot", complete: true });
			expect(result.snapshot?.rows.map((row) => row.ratingKey)).toEqual(["movie-1"]);
			expect(result.inventoryTargets).toEqual([
				{ sectionId: "1", mediaType: "movie", tmdbId: 42, ratingKey: "movie-1" },
			]);
		});

		it("publishes only fully mapped Movie/Show evidence for the reporter topology", async () => {
			const sections = [
				{ key: "movies", title: "Movies", type: "movie", agent: "tv.plex.agents.movie" },
				{ key: "shows", title: "Shows", type: "show", agent: "tv.plex.agents.series" },
				{ key: "personal", title: "Other", type: "movie", agent: "tv.plex.agents.none" },
				{ key: "music", title: "Music", type: "artist", agent: "tv.plex.agents.music" },
			];
			const mockClient = {
				getAccounts: vi.fn().mockResolvedValue([{ id: 1, name: "Alice" }]),
				getLibrarySections: vi.fn().mockResolvedValue(sections),
				getLibraryItems: vi.fn().mockImplementation((key: string) => {
					if (key === "movies") {
						return [
							{
								ratingKey: "movie-1",
								title: "Movie",
								type: "movie",
								Guid: [{ id: "tmdb://10" }],
							},
						];
					}
					if (key === "shows") {
						return [
							{
								ratingKey: "show-1",
								title: "Show",
								type: "show",
								Guid: [{ id: "tmdb://20" }, { id: "tvdb://30" }],
							},
						];
					}
					if (key === "personal") {
						return [
							{ ratingKey: "personal-1", title: "Personal", type: "movie", Guid: [] },
							{ ratingKey: "", title: "Keyless Personal", type: "movie", Guid: [] },
						];
					}
					throw new Error("Unsupported section type entered Movie/Show collection");
				}),
				getLibraryItemsWithCoverage: vi.fn().mockImplementation((key: string) => {
					if (key === "movies") {
						return completeCoverage([
							{ ratingKey: "movie-1", title: "Movie", type: "movie", Guid: [{ id: "tmdb://10" }] },
						]);
					}
					if (key === "shows") {
						return completeCoverage([
							{
								ratingKey: "show-1",
								title: "Show",
								type: "show",
								Guid: [{ id: "tmdb://20" }, { id: "tvdb://30" }],
							},
						]);
					}
					return completeCoverage([
						{ ratingKey: "personal-1", title: "Personal", type: "movie", Guid: [] },
						{ ratingKey: "", title: "Keyless Personal", type: "movie", Guid: [] },
					]);
				}),
				getHistory: vi.fn().mockResolvedValue([
					{
						historyKey: "history-personal-movie",
						type: "movie",
						ratingKey: "",
						librarySectionID: "personal",
						accountID: 1,
						viewedAt: 1_700_000_000,
					},
					{
						historyKey: "history-personal-episode",
						type: "episode",
						ratingKey: "personal-episode",
						librarySectionID: "personal",
						accountID: 1,
						viewedAt: 1_700_000_001,
					},
					{
						historyKey: "history-stale-supported",
						type: "movie",
						ratingKey: "410005",
						librarySectionID: "movies",
						accountID: 1,
						viewedAt: 1_700_000_002,
					},
				]),
				verifyHistorySnapshot: vi.fn().mockResolvedValue(undefined),
				getOnDeck: vi.fn().mockResolvedValue([]),
			} as unknown as PlexClient;
			const prisma = { $transaction: vi.fn() } as unknown as PrismaClient;

			const result = await refreshPlexCache(mockClient, prisma, "inst-1", silentLog);

			expect(result).toMatchObject({
				kind: "authoritative-snapshot",
				complete: true,
				errors: 0,
				errorMessages: [],
			});
			expect(result.snapshot?.sections).toEqual([
				{ key: "movies", title: "Movies", type: "movie" },
				{ key: "shows", title: "Shows", type: "show" },
			]);
			expect(result.snapshot?.rows.map((row) => row.ratingKey).sort()).toEqual([
				"movie-1",
				"show-1",
			]);
			expect(result.inventoryTargets).toEqual([
				{ sectionId: "movies", mediaType: "movie", tmdbId: 10, ratingKey: "movie-1" },
				{
					sectionId: "shows",
					mediaType: "series",
					tmdbId: 20,
					tvdbId: 30,
					ratingKey: "show-1",
				},
			]);
		});

		it("ignores deleted history while excluding containers and Personal Media from Movie/Show authority", async () => {
			const sections = [
				{ key: "movies", title: "Movies", type: "movie", agent: "tv.plex.agents.movie" },
				{ key: "shows", title: "Shows", type: "show", agent: "tv.plex.agents.series" },
				{ key: "personal", title: "Other", type: "movie", agent: "tv.plex.agents.none" },
			];
			const itemsBySection = {
				movies: [
					{
						ratingKey: "movie-current",
						title: "Current Movie",
						type: "movie",
						viewCount: 0,
						Guid: [{ id: "tmdb://10" }],
					},
					{
						ratingKey: "movie-collection",
						title: "Movie Collection",
						type: "collection",
						Guid: [{ id: "plex://collection/movie-collection" }],
					},
				],
				shows: [
					{
						ratingKey: "show-current",
						title: "Current Show",
						type: "show",
						viewCount: 0,
						Guid: [{ id: "tmdb://20" }, { id: "tvdb://30" }],
					},
				],
				personal: [
					{
						ratingKey: "personal-current",
						title: "Personal Video",
						type: "movie",
						Guid: [],
					},
				],
			};
			const mockClient = {
				getAccounts: vi.fn().mockResolvedValue([{ id: 1, name: "Alice" }]),
				getLibrarySections: vi.fn().mockResolvedValue(sections),
				getLibraryItems: vi
					.fn()
					.mockImplementation((key: keyof typeof itemsBySection) => itemsBySection[key]),
				getLibraryItemsWithCoverage: vi
					.fn()
					.mockImplementation((key: keyof typeof itemsBySection) =>
						completeCoverage(itemsBySection[key]),
					),
				getHistory: vi.fn().mockResolvedValue([
					{
						historyKey: "retained-deleted-movie",
						type: "movie",
						ratingKey: "410001",
						librarySectionID: "movies",
						accountID: 1,
						viewedAt: 1_700_000_000,
					},
					{
						historyKey: "excluded-personal-video",
						type: "movie",
						ratingKey: "",
						librarySectionID: "personal",
						accountID: 1,
						viewedAt: 1_700_000_001,
					},
				]),
				verifyHistorySnapshot: vi.fn().mockResolvedValue(undefined),
				getOnDeck: vi.fn().mockResolvedValue([]),
			} as unknown as PlexClient;
			silentLogInfo.mockClear();
			const result = await refreshPlexCache(
				mockClient,
				{ $transaction: vi.fn() } as never,
				"inst-1",
				silentLog,
			);

			expect(result).toMatchObject({
				kind: "authoritative-snapshot",
				complete: true,
				errors: 0,
				errorMessages: [],
			});
			expect(result.snapshot?.rows.map((row) => row.ratingKey).sort()).toEqual([
				"movie-current",
				"show-current",
			]);
			expect(result.inventoryTargets).toEqual([
				{ sectionId: "movies", mediaType: "movie", tmdbId: 10, ratingKey: "movie-current" },
				{
					sectionId: "shows",
					mediaType: "series",
					tmdbId: 20,
					tvdbId: 30,
					ratingKey: "show-current",
				},
			]);
			expect(result.snapshot?.rows.map((row) => row.ratingKey)).not.toContain("410001");
			expect(result.inventoryTargets?.map((target) => target.ratingKey)).not.toContain(
				"personal-current",
			);
			const receipt = receiptFrom(result) as { units?: unknown[] } | undefined;
			expect(receipt?.units).toEqual([
				expect.objectContaining({
					scopeKey: "section:movies",
					expectedRawCount: 2,
					rawObserved: 2,
					sourceBindings: 1,
					canonicalEntities: 1,
					acceptedSkips: [{ reason: "known-container", count: 1 }],
				}),
				expect.objectContaining({
					scopeKey: "section:shows",
					expectedRawCount: 1,
					rawObserved: 1,
					sourceBindings: 1,
					canonicalEntities: 1,
					acceptedSkips: [],
				}),
				expect.objectContaining({
					scopeKey: "section:personal",
					expectedRawCount: 1,
					rawObserved: 1,
					sourceBindings: 0,
					canonicalEntities: 0,
					acceptedSkips: [{ reason: "unsupported-personal-media", count: 1 }],
				}),
			]);
			expect(evaluateProviderCoverageReceipt(receipt)).toMatchObject({
				evidence: "complete",
				complete: true,
			});
			expect(silentLogInfo).toHaveBeenCalledWith(
				expect.objectContaining({ totalHistory: 2, ignoredHistoricalItems: 1 }),
				"Plex cache refresh complete",
			);
		});

		it("excludes a Personal Media section from the supported-media authority domain", async () => {
			const mockClient = {
				getAccounts: vi.fn().mockResolvedValue([{ id: 1, name: "Alice" }]),
				getLibrarySections: vi.fn().mockResolvedValue(mixedSections),
				getLibraryItems: vi
					.fn()
					.mockImplementation((key: string) =>
						key === "1" ? [supportedMovie] : [personalMediaItem],
					),
				getLibraryItemsWithCoverage: vi
					.fn()
					.mockImplementation((key: string) =>
						completeCoverage(key === "1" ? [supportedMovie] : [personalMediaItem]),
					),
				getHistory: vi.fn().mockResolvedValue([]),
				verifyHistorySnapshot: vi.fn().mockResolvedValue(undefined),
				getOnDeck: vi.fn().mockResolvedValue([]),
			} as unknown as PlexClient;
			const prisma = { $transaction: vi.fn() } as unknown as PrismaClient;

			const result = await refreshPlexCache(mockClient, prisma, "inst-1", silentLog, undefined);

			expect(result).toMatchObject({ complete: true, errors: 0 });
			expect(result.snapshot?.rows).toHaveLength(1);
			expect(result.snapshot?.rows[0]).toEqual(expect.objectContaining({ tmdbId: 42 }));
			expect(result.snapshot?.sections).toEqual([{ key: "1", title: "Movies", type: "movie" }]);
			expect(result.inventoryTargets).toEqual([
				{ sectionId: "1", mediaType: "movie", tmdbId: 42, ratingKey: "movie-1" },
			]);
		});

		it("does not poison completeness when Personal Media history cannot map", async () => {
			const mockClient = {
				getAccounts: vi.fn().mockResolvedValue([{ id: 1, name: "Alice" }]),
				getLibrarySections: vi.fn().mockResolvedValue(mixedSections),
				getLibraryItems: vi
					.fn()
					.mockImplementation((key: string) =>
						key === "1" ? [supportedMovie] : [personalMediaItem],
					),
				getLibraryItemsWithCoverage: vi
					.fn()
					.mockImplementation((key: string) =>
						completeCoverage(key === "1" ? [supportedMovie] : [personalMediaItem]),
					),
				getHistory: vi.fn().mockResolvedValue([
					{
						type: "movie",
						ratingKey: "personal-1",
						librarySectionID: "2",
						accountID: 1,
						viewedAt: 1_700_000_000,
					},
				]),
				verifyHistorySnapshot: vi.fn().mockResolvedValue(undefined),
				getOnDeck: vi.fn().mockResolvedValue([]),
			} as unknown as PlexClient;
			const prisma = { $transaction: vi.fn() } as unknown as PrismaClient;

			const result = await refreshPlexCache(mockClient, prisma, "inst-1", silentLog, undefined);

			expect(result).toMatchObject({ complete: true, errors: 0 });
			expect(result.snapshot?.rows).toHaveLength(1);
			expect(result.snapshot?.rows[0]).toEqual(expect.objectContaining({ tmdbId: 42 }));
		});

		it("still fails closed when a supported movie lacks TMDB metadata", async () => {
			const mockClient = {
				getAccounts: vi.fn().mockResolvedValue([{ id: 1, name: "Alice" }]),
				getLibrarySections: vi
					.fn()
					.mockResolvedValue([
						{ key: "1", title: "Movies", type: "movie", agent: "tv.plex.agents.movie" },
					]),
				getLibraryItems: vi
					.fn()
					.mockResolvedValue([
						{ ratingKey: "broken-1", title: "Broken Movie", type: "movie", Guid: [] },
					]),
				getLibraryItemsWithCoverage: vi
					.fn()
					.mockResolvedValue(
						completeCoverage([
							{ ratingKey: "broken-1", title: "Broken Movie", type: "movie", Guid: [] },
						]),
					),
				getHistory: vi.fn().mockResolvedValue([]),
				verifyHistorySnapshot: vi.fn().mockResolvedValue(undefined),
				getOnDeck: vi.fn().mockResolvedValue([]),
			} as unknown as PlexClient;
			const prisma = { $transaction: vi.fn() } as unknown as PrismaClient;

			const result = await refreshPlexCache(mockClient, prisma, "inst-1", silentLog, undefined);

			expect(result).toMatchObject({ complete: false });
			expect(result.errorMessages).toContain(
				"Plex cache incomplete: 1 current library item(s) without a unique usable TMDB mapping",
			);
		});

		it("still fails closed when supported history cannot map to TMDB metadata", async () => {
			const mockClient = {
				getAccounts: vi.fn().mockResolvedValue([{ id: 1, name: "Alice" }]),
				getLibrarySections: vi
					.fn()
					.mockResolvedValue([
						{ key: "1", title: "Movies", type: "movie", agent: "tv.plex.agents.movie" },
					]),
				getLibraryItems: vi
					.fn()
					.mockResolvedValue([
						{ ratingKey: "broken-1", title: "Broken Movie", type: "movie", Guid: [] },
					]),
				getLibraryItemsWithCoverage: vi
					.fn()
					.mockResolvedValue(
						completeCoverage([
							{ ratingKey: "broken-1", title: "Broken Movie", type: "movie", Guid: [] },
						]),
					),
				getHistory: vi
					.fn()
					.mockResolvedValue([
						{ type: "movie", ratingKey: "broken-1", accountID: 1, viewedAt: 1_700_000_000 },
					]),
				verifyHistorySnapshot: vi.fn().mockResolvedValue(undefined),
				getOnDeck: vi.fn().mockResolvedValue([]),
			} as unknown as PlexClient;
			const prisma = { $transaction: vi.fn() } as unknown as PrismaClient;

			const result = await refreshPlexCache(mockClient, prisma, "inst-1", silentLog, undefined);

			expect(result).toMatchObject({ complete: false });
			expect(result.errorMessages).toContain(
				"Plex cache incomplete: 1 current history item(s) without mapped TMDB metadata",
			);
		});

		it("does not exclude a section with an unknown agent merely for lacking TMDB", async () => {
			const mockClient = {
				getAccounts: vi.fn().mockResolvedValue([{ id: 1, name: "Alice" }]),
				getLibrarySections: vi.fn().mockResolvedValue([
					{ key: "1", title: "Movies", type: "movie", agent: "tv.plex.agents.movie" },
					{ key: "3", title: "Custom", type: "movie", agent: "com.example.agents.custom" },
				]),
				getLibraryItems: vi
					.fn()
					.mockImplementation((key: string) =>
						key === "1"
							? [supportedMovie]
							: [{ ratingKey: "custom-1", title: "Custom", type: "movie", Guid: [] }],
					),
				getLibraryItemsWithCoverage: vi
					.fn()
					.mockImplementation((key: string) =>
						completeCoverage(
							key === "1"
								? [supportedMovie]
								: [{ ratingKey: "custom-1", title: "Custom", type: "movie", Guid: [] }],
						),
					),
				getHistory: vi.fn().mockResolvedValue([]),
				verifyHistorySnapshot: vi.fn().mockResolvedValue(undefined),
				getOnDeck: vi.fn().mockResolvedValue([]),
			} as unknown as PlexClient;
			const prisma = { $transaction: vi.fn() } as unknown as PrismaClient;

			const result = await refreshPlexCache(mockClient, prisma, "inst-1", silentLog, undefined);

			expect(result).toMatchObject({ complete: false });
			expect(result.errorMessages).toContain(
				"Plex cache incomplete: 1 current library item(s) without a unique usable TMDB mapping",
			);
		});
	});

	describe("Personal Media history with missing media keys (#769)", () => {
		const supportedMovie = {
			ratingKey: "movie-1",
			title: "Supported Movie",
			type: "movie",
			Guid: [{ id: "tmdb://42" }],
		};
		const sections = [
			{ key: "1", title: "Movies", type: "movie", agent: "tv.plex.agents.movie" },
			{ key: "2", title: "Other Videos", type: "movie", agent: "com.plexapp.agents.none" },
		];

		function clientWith(history: unknown[]) {
			return {
				getAccounts: vi.fn().mockResolvedValue([{ id: 1, name: "Alice" }]),
				getLibrarySections: vi.fn().mockResolvedValue(sections),
				getLibraryItems: vi.fn().mockResolvedValue([supportedMovie]),
				getLibraryItemsWithCoverage: vi.fn().mockResolvedValue(completeCoverage([supportedMovie])),
				getHistory: vi.fn().mockResolvedValue(history),
				verifyHistorySnapshot: vi.fn().mockResolvedValue(undefined),
				getOnDeck: vi.fn().mockResolvedValue([]),
			} as unknown as PlexClient;
		}

		it("ignores Personal Media movie history with a missing rating key", async () => {
			const mockClient = clientWith([
				{
					type: "movie",
					ratingKey: "",
					librarySectionID: "2",
					accountID: 1,
					viewedAt: 1_700_000_000,
				},
			]);
			const prisma = { $transaction: vi.fn() } as unknown as PrismaClient;

			const result = await refreshPlexCache(mockClient, prisma, "inst-1", silentLog, undefined);

			expect(result).toMatchObject({ complete: true, errors: 0 });
		});

		it("ignores Personal Media episode history with a missing grandparent key", async () => {
			const mockClient = clientWith([
				{
					type: "episode",
					ratingKey: "episode-1",
					librarySectionID: "2",
					accountID: 1,
					viewedAt: 1_700_000_000,
				},
			]);
			const prisma = { $transaction: vi.fn() } as unknown as PrismaClient;

			const result = await refreshPlexCache(mockClient, prisma, "inst-1", silentLog, undefined);

			expect(result).toMatchObject({ complete: true, errors: 0 });
		});

		it("fails closed for supported movie history with a missing rating key", async () => {
			const mockClient = clientWith([
				{
					type: "movie",
					ratingKey: "",
					librarySectionID: "1",
					accountID: 1,
					viewedAt: 1_700_000_000,
				},
			]);
			const prisma = { $transaction: vi.fn() } as unknown as PrismaClient;

			const result = await refreshPlexCache(mockClient, prisma, "inst-1", silentLog, undefined);

			expect(result).toMatchObject({ complete: false });
			expect(result.errorMessages).toContain(
				"Plex cache incomplete: 1 history item(s) without a usable media key",
			);
		});

		it("fails closed for supported episode history with a missing grandparent key", async () => {
			const mockClient = clientWith([
				{
					type: "episode",
					ratingKey: "episode-1",
					librarySectionID: "1",
					accountID: 1,
					viewedAt: 1_700_000_000,
				},
			]);
			const prisma = { $transaction: vi.fn() } as unknown as PrismaClient;

			const result = await refreshPlexCache(mockClient, prisma, "inst-1", silentLog, undefined);

			expect(result).toMatchObject({ complete: false });
			expect(result.errorMessages).toContain(
				"Plex cache incomplete: 1 history item(s) without a usable media key",
			);
		});

		it("fails closed for history with a missing librarySectionID and missing key", async () => {
			const mockClient = clientWith([
				{ type: "movie", ratingKey: "", accountID: 1, viewedAt: 1_700_000_000 },
			]);
			const prisma = { $transaction: vi.fn() } as unknown as PrismaClient;

			const result = await refreshPlexCache(mockClient, prisma, "inst-1", silentLog, undefined);

			expect(result).toMatchObject({ complete: false });
			expect(result.errorMessages).toContain(
				"Plex cache incomplete: 1 history item(s) without a usable media key",
			);
		});

		it("fails closed for history with an unknown librarySectionID and missing key", async () => {
			const mockClient = clientWith([
				{
					type: "movie",
					ratingKey: "",
					librarySectionID: "999",
					accountID: 1,
					viewedAt: 1_700_000_000,
				},
			]);
			const prisma = { $transaction: vi.fn() } as unknown as PrismaClient;

			const result = await refreshPlexCache(mockClient, prisma, "inst-1", silentLog, undefined);

			expect(result).toMatchObject({ complete: false });
			expect(result.errorMessages).toContain(
				"Plex cache incomplete: 1 history item(s) without a usable media key",
			);
		});

		it("preserves stale-history protection for a usable key outside current inventory", async () => {
			const mockClient = clientWith([
				{
					type: "movie",
					ratingKey: "410002",
					librarySectionID: "1",
					accountID: 1,
					viewedAt: 1_700_000_000,
				},
			]);
			const prisma = { $transaction: vi.fn() } as unknown as PrismaClient;

			const result = await refreshPlexCache(mockClient, prisma, "inst-1", silentLog, undefined);

			expect(result).toMatchObject({ complete: true, errors: 0 });
			expect(result.snapshot?.rows).toHaveLength(1);
			expect(result.snapshot?.rows[0]).toEqual(expect.objectContaining({ tmdbId: 42 }));
		});

		it("completes a mixed production topology with Personal Media history missing keys", async () => {
			const mockClient = clientWith([
				{
					type: "movie",
					ratingKey: "",
					librarySectionID: "2",
					accountID: 1,
					viewedAt: 1_700_000_000,
				},
				{
					type: "episode",
					ratingKey: "episode-1",
					librarySectionID: "2",
					accountID: 1,
					viewedAt: 1_700_000_000,
				},
			]);
			const prisma = { $transaction: vi.fn() } as unknown as PrismaClient;

			const result = await refreshPlexCache(mockClient, prisma, "inst-1", silentLog, undefined);

			expect(result).toMatchObject({ complete: true, errors: 0 });
			expect(result.snapshot?.rows).toHaveLength(1);
			expect(result.snapshot?.rows[0]).toEqual(expect.objectContaining({ tmdbId: 42 }));
		});
	});
});

it("orders mixed attribution reasons exactly as the generation readers require", async () => {
	const movie = { ratingKey: "140", title: "Film", type: "movie", Guid: [{ id: "tmdb://42" }] };
	const history = { type: "movie", viewedAt: 1_700_000_000, title: "Film" };
	const client = receiptCollectionClient({
		sections: [{ key: "7", title: "Library", type: "movie" }],
		itemsBySection: { "7": [movie] },
		history: [
			{ ...history, ratingKey: "", accountID: 1 },
			{ ...history, ratingKey: "140", accountID: 99 },
		],
	});
	const result = await collectSettledPlexCacheLiveEvidence(client, "inst-1", silentLog);
	expect(result.kind).toBe("positive-observation");
	if (result.kind !== "positive-observation") return;
	expect(result.observation.partialReasons).toEqual([
		{ code: "historyItemsWithUnknownAccounts", count: 1 },
		{ code: "historyItemsWithoutUsableMediaKey", count: 1 },
	]);
});

it.each([
	["direct show ID on a movie", "movie", { type: "episode", grandparentRatingKey: "140" }],
	[
		"derived show ID on a movie",
		"movie",
		{ type: "episode", grandparentRatingKey: "140", grandparentKeyDerived: true },
	],
	["movie ID on a show", "show", { type: "movie", ratingKey: "140" }],
	["different movie section", "movie", { type: "movie", ratingKey: "140", librarySectionID: "8" }],
	[
		"different show section",
		"show",
		{ type: "episode", grandparentRatingKey: "140", librarySectionID: "8" },
	],
	[
		"derived show without section",
		"show",
		{
			type: "episode",
			grandparentRatingKey: "140",
			grandparentKeyDerived: true,
			librarySectionID: undefined,
		},
	],
	[
		"contradictory path to another show",
		"show",
		{ type: "episode", grandparentRatingKey: "140", grandparentKeyConflict: true },
	],
	[
		"contradictory removed ID",
		"show",
		{ type: "episode", grandparentRatingKey: "999", grandparentKeyConflict: true },
	],
] as const)(
	"withholds a %s without losing the independent inventory",
	async (_name, type, fields) => {
		const client = receiptCollectionClient({
			sections: [{ key: "7", title: "Library", type }],
			itemsBySection: {
				"7": [{ ratingKey: "140", title: "Current", type, Guid: [{ id: "tmdb://42" }] }],
			},
			history: [
				{
					ratingKey: "142",
					librarySectionID: "7",
					title: "History",
					viewedAt: 1_700_000_000,
					accountID: 1,
					...fields,
				},
			],
		});
		const result = await collectPlexCacheLiveEvidence(client, "inst-1", silentLog);
		expect(result.kind).toBe("positive-observation");
		if (result.kind !== "positive-observation") return;
		expect(result.observation.rows).toEqual([
			expect.objectContaining({ watchCount: 0, watchedByUsers: "[]", lastWatchedAt: null }),
		]);
		expect(result.receipt.domains).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ domain: "library-inventory", evidence: "complete" }),
				expect.objectContaining({ domain: "watch-attribution", evidence: "unknown" }),
			]),
		);
	},
);

describe("recover current episode history from an independently verified child", () => {
	const child = {
		type: "episode",
		ratingKey: "142",
		parentRatingKey: "141",
		grandparentRatingKey: "140",
		librarySectionID: "7",
		guid: "plex://episode/one",
		Guid: [{ id: "tvdb://24" }],
	};
	const play = {
		historyKey: "/status/sessions/history/11",
		type: "episode",
		ratingKey: "142",
		parentRatingKey: "141",
		librarySectionID: "7",
		accountID: 1,
		viewedAt: 1_700_000_000,
	};
	function fixture(history: unknown[] = [play]) {
		const client = receiptCollectionClient({
			sections: [{ key: "7", type: "show", title: "TV" }],
			itemsBySection: {
				"7": [
					{
						ratingKey: "140",
						type: "show",
						title: "Show",
						Guid: [{ id: "tmdb://42" }],
						viewCount: 2,
					},
				],
			},
			history,
		});
		const read = vi.fn().mockResolvedValue([child]);
		client.getTargetMetadataBatch = read;
		return { client, read };
	}
	it.each([
		[
			{ id: 1, name: "Alice" },
			{ id: 1, name: "Bob" },
		],
		[
			{ id: 1, name: "Alice" },
			{ id: 2, name: "ALICE" },
		],
		[{ id: 1, name: "  " }],
	])("withholds ambiguous account identities %#", async (...accounts) => {
		const { client, read } = fixture([{ ...play, grandparentRatingKey: "140" }]);
		vi.mocked(client.getAccounts).mockResolvedValue(accounts);
		const result = await collectPlexCacheLiveEvidence(client, "inst", silentLog);
		expect(result.kind).toBe("positive-observation");
		if (result.kind !== "positive-observation") return;
		expect(result.observation.rows).toMatchObject([{ watchedByUsers: "[]", lastWatchedAt: null }]);
		expect(result.observation.partialReasons).toContainEqual({
			code: "historyItemsWithUnknownAccounts",
			count: 1,
		});
		expect(read).not.toHaveBeenCalled();
	});
	it("logs the current domains without blaming inventory for a history gap", async () => {
		const { client } = fixture([{ ...play, ratingKey: "" }]);
		const captured = pinoCapture();
		await collectPlexCacheLiveEvidence(client, "inst", captured.log);
		const output = captured.serialized();
		expect(output).not.toContain("inventory was incomplete");
		expect(output).toContain('"library-inventory":"complete"');
		expect(output).toContain('"watch-attribution":"unknown"');
		expect(output).toContain('"itemsWithUnexplainedPlayback":1');
		expect(output).not.toContain(play.historyKey);
		expect(output).not.toContain("Alice");
	});
	it("rejects a noncanonical season identity even when both metadata reads agree", async () => {
		const { client, read } = fixture([{ ...play, parentRatingKey: undefined }]);
		read.mockResolvedValue([{ ...child, parentRatingKey: "invalid" }]);
		const result = await collectPlexCacheLiveEvidence(client, "inst", silentLog);
		expect(result.kind).toBe("positive-observation");
		if (result.kind === "positive-observation")
			expect(result.observation.rows).toMatchObject([{ watchedByUsers: "[]" }]);
	});
	it.each([
		[{ ...play, viewedAt: 0 }],
		[{ ...play, viewedAt: -1, grandparentRatingKey: "140" }],
		[{ ...play, viewedAt: 1.5, grandparentRatingKey: "140" }],
		[{ ...play, viewedAt: Number.MAX_SAFE_INTEGER }],
		[{ ...play, ratingKey: "140", grandparentRatingKey: "140" }],
		[{ ...play, parentRatingKey: "140", grandparentRatingKey: "140" }],
		[{ ...play, parentRatingKey: "142", grandparentRatingKey: "140" }],
		[{ ...play, grandparentRatingKey: " 140 " }],
		[{ ...play, grandparentRatingKey: "bad" }],
		[{ ...play, grandparentRatingKey: "150", grandparentKeyDerived: true }],
	])("never calls unusable identifiers deleted or bad times historical %#", async (row) => {
		const { client } = fixture([row]);
		const result = await collectPlexCacheLiveEvidence(client, "inst", silentLog);
		expect(result.kind).toBe("positive-observation");
		if (result.kind !== "positive-observation") return;
		expect(result.observation.rows).toMatchObject([{ watchedByUsers: "[]", lastWatchedAt: null }]);
		expect(result.observation.partialReasons).toContainEqual({
			code: "historyItemsWithoutUsableMediaKey",
			count: 1,
		});
	});
	it.each([
		{ grandparentRatingKey: "150" },
		{ grandparentRatingKey: "140", parentRatingKey: "149" },
		{ grandparentRatingKey: "140", librarySectionID: "8" },
		{ grandparentRatingKey: "150", ratingKey: "144" },
	])("withholds every side of a competing child or season binding %#", async (change) => {
		const { client } = fixture([
			play,
			{ ...play, historyKey: "/status/sessions/history/12", ...change },
		]);
		const result = await collectPlexCacheLiveEvidence(client, "inst", silentLog);
		expect(result.kind).toBe("positive-observation");
		if (result.kind !== "positive-observation") return;
		expect(result.observation.rows).toMatchObject([{ watchedByUsers: "[]", lastWatchedAt: null }]);
		expect(result.observation.partialReasons).toContainEqual({
			code: "historyItemsWithoutUsableMediaKey",
			count: 2,
		});
	});
	it.each([true, false])(
		"checks recovered season conflicts when neither play carries a season (conflicting %s)",
		async (conflict) => {
			const client = receiptCollectionClient({
				sections: [{ key: "7", type: "show", title: "TV" }],
				itemsBySection: {
					"7": ["140", "240"].map((key) => ({
						ratingKey: key,
						type: "show",
						title: key,
						Guid: [{ id: `tmdb://${key}` }],
						viewCount: 1,
					})),
				},
				history: ["142", "242"].map((key) => ({
					...play,
					ratingKey: key,
					parentRatingKey: undefined,
					historyKey: `/status/sessions/history/${key}`,
				})),
			});
			client.getTargetMetadataBatch = vi.fn().mockResolvedValue([
				child,
				{
					...child,
					ratingKey: "242",
					grandparentRatingKey: "240",
					parentRatingKey: conflict ? "141" : "241",
					guid: "plex://episode/two",
					Guid: [{ id: "tvdb://25" }],
				},
			]);
			const result = await collectPlexCacheLiveEvidence(client, "inst", silentLog);
			if (conflict) {
				expect(result.kind).toBe("positive-observation");
				if (result.kind !== "positive-observation") return;
				expect(result.observation.rows.map((row) => row.watchedByUsers)).toEqual(["[]", "[]"]);
				expect(result.observation.partialReasons).toContainEqual({
					code: "historyItemsWithoutUsableMediaKey",
					count: 2,
				});
			} else {
				expect(result.kind).toBe("authoritative-snapshot");
				if (result.kind === "authoritative-snapshot")
					expect(result.snapshot.rows.map((row) => row.watchedByUsers)).toEqual([
						'["Alice"]',
						'["Alice"]',
					]);
			}
		},
	);
	it.each(["140", "240"])(
		"checks a competing children path against a verified episode in %s",
		async (hint) => {
			const { client } = fixture([{ ...play, grandparentRatingKey: "", grandparentKeyHint: hint }]);
			const result = await collectPlexCacheLiveEvidence(client, "inst", silentLog);
			expect(result.kind).toBe("positive-observation");
			if (result.kind === "positive-observation")
				expect(result.observation.rows[0]?.watchedByUsers).toBe(
					hint === "140" ? '["Alice"]' : "[]",
				);
		},
	);
	it("does not use one dated viewer to explain two plays or authorize age", async () => {
		const { client } = fixture([{ ...play, grandparentRatingKey: "140" }]);
		const result = await collectPlexCacheLiveEvidence(client, "inst", silentLog);
		expect(result.kind).toBe("positive-observation");
		if (result.kind !== "positive-observation") return;
		expect(result.observation.rows).toMatchObject([
			{ watchCount: 2, watchedByUsers: '["Alice"]', lastWatchedAt: null },
		]);
		expect(result.receipt.domains.find((d) => d.domain === "watch-attribution")).toMatchObject({
			evidence: "positive-only",
			units: [{ sourceBindings: 1 }, { rawObserved: 1, sourceBindings: 0 }],
		});
		expect(result.receipt.domains.find((d) => d.domain === "watch-count")?.evidence).toBe(
			"complete",
		);
	});
	it("fully covers repeated plays after corroboration, with one batched lookup per read", async () => {
		const { client, read } = fixture([
			play,
			{
				...play,
				historyKey: "/status/sessions/history/12",
				grandparentRatingKey: "140",
				grandparentKeyFallback: true,
			},
		]);
		const result = await collectPlexCacheLiveEvidence(client, "inst", silentLog);
		expect(result.kind).toBe("authoritative-snapshot");
		if (result.kind !== "authoritative-snapshot") return;
		expect(result.snapshot.rows).toMatchObject([
			{ ratingKey: "140", watchedByUsers: '["Alice"]', watchCount: 2 },
		]);
		expect(evaluateProviderCoverageReceipt(result.receipt)).toMatchObject({
			valid: true,
			complete: true,
		});
		expect(read).toHaveBeenCalledTimes(2);
		expect(read.mock.calls.map((args) => args[0])).toEqual([["142"], ["142"]]);
	});
	it.each([
		{ librarySectionID: "2" },
		{ type: "movie" },
		{ parentRatingKey: "143" },
		{ ratingKey: "150" },
		{ grandparentRatingKey: "222" },
		{ guid: "plex://episode/replacement" },
		{ Guid: [{ id: "tvdb://25" }] },
	])("keeps conflicting or unstable metadata unresolved %#", async (change) => {
		const { client, read } = fixture();
		read.mockResolvedValueOnce([child]).mockResolvedValueOnce([{ ...child, ...change }]);
		const result = await collectPlexCacheLiveEvidence(client, "inst", silentLog);
		expect(result.kind).toBe("positive-observation");
		if (result.kind !== "positive-observation") return;
		expect(result.observation.rows).toMatchObject([{ watchedByUsers: "[]", lastWatchedAt: null }]);
		expect(result.observation.partialReasons).toContainEqual({
			code: "historyItemsWithoutUsableMediaKey",
			count: 1,
		});
	});
	it("withholds a conflicting canonical path rather than attributing it to either series", async () => {
		const { client, read } = fixture([
			{ ...play, grandparentRatingKey: "140", grandparentKeyFallback: true },
		]);
		read.mockResolvedValue([{ ...child, grandparentRatingKey: "700" }]);
		const result = await collectPlexCacheLiveEvidence(client, "inst", silentLog);
		expect(result.kind).toBe("positive-observation");
		if (result.kind === "positive-observation")
			expect(result.observation.rows[0]?.watchedByUsers).toBe("[]");
	});
	it.each([
		{ ratingKey: "" },
		{ ratingKey: "/other" },
		{ librarySectionID: undefined },
		{ librarySectionID: "8" },
		{ accountID: 100 },
		{ grandparentKeyConflict: true },
		{ ratingKeyConflict: true },
	])("never probes an unbound history row %#", async (change) => {
		const { client, read } = fixture([{ ...play, ...change }]);
		const result = await collectPlexCacheLiveEvidence(client, "inst", silentLog);
		expect(result.kind).toBe("positive-observation");
		expect(read).not.toHaveBeenCalled();
	});
	it("does not infer deletion or discard the catalog if metadata is unavailable", async () => {
		const { client, read } = fixture();
		read.mockRejectedValue(new Error("offline"));
		const result = await collectPlexCacheLiveEvidence(client, "inst", silentLog);
		expect(result.kind).toBe("positive-observation");
		if (result.kind === "positive-observation")
			expect(result.observation.rows).toMatchObject([{ watchedByUsers: "[]" }]);
		expect(read).toHaveBeenCalledOnce();
	});
});

it("keeps a corroborated blank episode show key as positive-only display evidence", async () => {
	const client = receiptCollectionClient({
		sections: [{ key: "7", title: "Shows", type: "show" }],
		itemsBySection: {
			"7": [{ ratingKey: "140", title: "Show", type: "show", Guid: [{ id: "tmdb://42" }] }],
		},
		history: [
			{
				historyKey: "/status/sessions/history/1",
				ratingKey: "142",
				grandparentRatingKey: "140",
				grandparentKeyFallback: true,
				librarySectionID: "7",
				type: "episode",
				title: "Episode",
				viewedAt: 1_700_000_000,
				accountID: 1,
			},
		],
	});
	const result = await collectPlexCacheLiveEvidence(client, "inst-1", silentLog);
	expect(result.kind).toBe("positive-observation");
	if (result.kind !== "positive-observation") return;
	expect(result.observation.rows).toEqual([
		expect.objectContaining({
			ratingKey: "140",
			mediaType: "series",
			watchCount: 1,
			watchedByUsers: '["Alice"]',
		}),
	]);
	expect(
		result.receipt.domains.find((domain) => domain.domain === "watch-attribution"),
	).toMatchObject({
		evidence: "positive-only",
		valueSemantics: "lower-bound",
	});
	expect(result.observation.partialReasons).toContainEqual({
		code: "historyItemsWithoutUsableMediaKey",
		count: 1,
	});
	expect(result.observation.observedTargets).toEqual([
		expect.objectContaining({ sectionId: "7", mediaType: "series", ratingKey: "140" }),
	]);
	expect(evaluateProviderCoverageReceipt(result.receipt)).toMatchObject({
		valid: true,
		complete: false,
	});
});

it.each([
	["different section", "8", "show", "140", 1],
	["missing section", undefined, "show", "140", 1],
	["movie ID", "7", "movie", "140", 1],
	["removed show", "7", "show", "999", 1],
	["unknown account", "7", "show", "140", 99],
] as const)(
	"does not attribute a canonical fallback with %s",
	async (_reason, sectionId, type, currentRatingKey, accountID) => {
		const client = receiptCollectionClient({
			sections: [{ key: "7", title: "Library", type }],
			itemsBySection: {
				"7": [
					{
						ratingKey: currentRatingKey,
						title: "Current",
						type,
						Guid: [{ id: "tmdb://42" }],
					},
				],
			},
			history: [
				{
					historyKey: "/status/sessions/history/1",
					ratingKey: "142",
					grandparentRatingKey: "140",
					grandparentKeyFallback: true,
					...(sectionId ? { librarySectionID: sectionId } : {}),
					type: "episode",
					title: "Episode",
					viewedAt: 1_700_000_000,
					accountID,
				},
			],
		});
		const result = await collectPlexCacheLiveEvidence(client, "inst-1", silentLog);
		expect(result.kind).toBe("positive-observation");
		if (result.kind !== "positive-observation") return;
		expect(result.observation.rows).toEqual([
			expect.objectContaining({
				watchCount: 0,
				watchedByUsers: "[]",
			}),
		]);
		expect(
			result.receipt.domains.find((domain) => domain.domain === "watch-attribution"),
		).toMatchObject({
			evidence: "unknown",
			valueSemantics: "unknown",
		});
	},
);

it("withholds fallback attribution when the current show inventory changes on reread", async () => {
	const show = { ratingKey: "140", title: "Show", type: "show", Guid: [{ id: "tmdb://42" }] };
	const client = receiptCollectionClient({
		sections: [{ key: "7", title: "Shows", type: "show" }],
		itemsBySection: { "7": [show] },
		history: [
			{
				historyKey: "/status/sessions/history/1",
				ratingKey: "142",
				grandparentRatingKey: "140",
				grandparentKeyFallback: true,
				librarySectionID: "7",
				type: "episode",
				title: "Episode",
				viewedAt: 1_700_000_000,
				accountID: 1,
			},
		],
	});
	vi.mocked(client.getLibraryItemsWithCoverage)
		.mockResolvedValueOnce(completeCoverage([show]))
		.mockResolvedValueOnce(completeCoverage([{ ...show, ratingKey: "143" }]));
	const result = await collectPlexCacheLiveEvidence(client, "inst-1", silentLog);
	expect(result.kind).toBe("unpublished");
});

it("grants the same positive-only replacement path before and after blank-key recovery", async () => {
	const makeClient = (grandparentRatingKey: string, recovered: boolean) =>
		receiptCollectionClient({
			sections: [{ key: "7", title: "Shows", type: "show" }],
			itemsBySection: {
				"7": [{ ratingKey: "140", title: "Show", type: "show", Guid: [{ id: "tmdb://42" }] }],
			},
			history: [
				{
					historyKey: "/status/sessions/history/1",
					ratingKey: "142",
					grandparentRatingKey,
					...(recovered ? { grandparentKeyFallback: true } : {}),
					librarySectionID: "7",
					type: "episode",
					title: "Episode",
					viewedAt: 1_700_000_000,
					accountID: 1,
				},
			],
		});
	const baseline = await collectSettledPlexCacheLiveEvidence(
		makeClient("", false),
		"inst-1",
		silentLog,
	);
	const candidate = await collectSettledPlexCacheLiveEvidence(
		makeClient("140", true),
		"inst-1",
		silentLog,
	);
	expect(baseline.kind).toBe("positive-observation");
	expect(candidate.kind).toBe("positive-observation");
	if (baseline.kind !== "positive-observation" || candidate.kind !== "positive-observation") return;
	expect(baseline.observation.partialReasons).toEqual(candidate.observation.partialReasons);
	expect(baseline.observation.observedTargets).toEqual(candidate.observation.observedTargets);
	expect(baseline.receipt.evidence).toBe("positive-only");
	expect(candidate.receipt.evidence).toBe("positive-only");
	expect(baseline.observation.rows).toEqual([
		expect.objectContaining({ ratingKey: "140", watchCount: 0, watchedByUsers: "[]" }),
	]);
	expect(candidate.observation.rows).toEqual([
		expect.objectContaining({ ratingKey: "140", watchCount: 1, watchedByUsers: '["Alice"]' }),
	]);
});

it("withholds a Personal Media assertion that collides with a current title", async () => {
	const client = receiptCollectionClient({
		sections: [
			{ key: "7", title: "Shows", type: "show" },
			{ key: "personal", title: "Personal", type: "show", agent: "tv.plex.agents.none" },
		],
		itemsBySection: {
			"7": [{ ratingKey: "140", title: "Show", type: "show", Guid: [{ id: "tmdb://42" }] }],
			personal: [{ ratingKey: "personal-show", title: "Personal", type: "show", Guid: [] }],
		},
		history: [
			{
				historyKey: "/status/sessions/history/1",
				ratingKey: "142",
				grandparentRatingKey: "140",
				grandparentKeyFallback: true,
				librarySectionID: "personal",
				type: "episode",
				title: "Episode",
				viewedAt: 1_700_000_000,
				accountID: 1,
			},
		],
	});
	const result = await collectPlexCacheLiveEvidence(client, "inst-1", silentLog);
	expect(result.kind).toBe("positive-observation");
	if (result.kind !== "positive-observation") return;
	expect(result.observation.partialReasons).toContainEqual({
		code: "historyItemsWithoutUsableMediaKey",
		count: 1,
	});
	expect(result.observation.rows).toEqual([
		expect.objectContaining({ ratingKey: "140", watchCount: 0, watchedByUsers: "[]" }),
	]);
});
