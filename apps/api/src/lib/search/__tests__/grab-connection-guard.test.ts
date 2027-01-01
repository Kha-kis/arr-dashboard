import { describe, expect, it, vi } from "vitest";
import type { Prisma } from "../../prisma.js";
import { assertSearchGrabConnectionMutation } from "../grab-connection-guard.js";

function sonarrConnectionFixture() {
	const current = {
		id: "bound-sonarr",
		service: "SONARR" as const,
		enabled: true,
		baseUrl: "http://sonarr.invalid:8989",
		encryptedApiKey: "synthetic-key",
		encryptionIv: "synthetic-iv",
		encryptedHttpAuthCredentials: null,
		httpAuthEncryptionIv: null,
	};
	const lockHuntingControl = vi.fn().mockResolvedValue({ count: 1 });
	const findHuntClaim = vi.fn().mockResolvedValue({ phase: "DISPATCH_MARKED" });
	const lockService = vi.fn().mockResolvedValue(1);
	const tx = {
		$executeRaw: lockService,
		serviceInstance: { findFirst: vi.fn().mockResolvedValue(current) },
		searchGrabClaim: { findFirst: vi.fn().mockResolvedValue(null) },
		huntDispatchControl: { updateMany: lockHuntingControl },
		huntDispatchClaim: { findFirst: findHuntClaim },
		huntMovieDispatchClaim: { findFirst: vi.fn().mockResolvedValue(null) },
	} as unknown as Prisma.TransactionClient;
	return { tx, current, lockHuntingControl, findHuntClaim, lockService };
}

describe("connection mutation with an unsettled Sonarr claim", () => {
	it.each([
		{ changes: { baseUrl: "http://replacement.invalid:8989" } },
		{ changes: { enabled: false } },
		{ changes: { encryptedApiKey: "replacement-key", encryptionIv: "replacement-iv" } },
		{ deleting: true },
	])(
		"withholds an identity change while the offer outcome is unresolved (%j)",
		async (mutation) => {
			const f = sonarrConnectionFixture();
			await expect(
				assertSearchGrabConnectionMutation(f.tx, {
					userId: "owner",
					expected: f.current,
					...mutation,
				}),
			).rejects.toThrow("unconfirmed Hunting submission");
			expect(f.lockHuntingControl).toHaveBeenCalledBefore(f.findHuntClaim);
			expect(f.findHuntClaim).toHaveBeenCalledWith({
				where: {
					ownerId: "owner",
					instanceId: f.current.id,
					phase: { in: ["PREPARED", "DISPATCH_MARKED"] },
				},
				select: { phase: true },
			});
		},
	);

	it("allows a no-op identity submission and an identity change with no unsettled offer", async () => {
		const f = sonarrConnectionFixture();
		await assertSearchGrabConnectionMutation(f.tx, { userId: "owner", expected: f.current });
		expect(f.lockHuntingControl).not.toHaveBeenCalled();
		f.lockService.mockClear();
		f.findHuntClaim.mockResolvedValue(null);
		await expect(
			assertSearchGrabConnectionMutation(f.tx, {
				userId: "owner",
				expected: f.current,
				changes: { baseUrl: "http://replacement.invalid:8989" },
			}),
		).resolves.toBeUndefined();
		expect(f.lockHuntingControl).toHaveBeenCalledBefore(f.lockService);
	});

	it("allows a cosmetic equivalent Sonarr URL save while an offer is marked", async () => {
		const f = sonarrConnectionFixture();
		f.current.baseUrl = "http://sonarr.invalid:8989/";
		await expect(
			assertSearchGrabConnectionMutation(f.tx, {
				userId: "owner",
				expected: f.current,
				changes: { baseUrl: "http://sonarr.invalid:8989" },
			}),
		).resolves.toBeUndefined();
		expect(f.lockHuntingControl).toHaveBeenCalledBefore(f.lockService);
		expect(f.findHuntClaim).not.toHaveBeenCalled();
	});

	it("holds canonical spellings that still change the Sonarr command path", async () => {
		const f = sonarrConnectionFixture();
		f.current.baseUrl = "http://sonarr.invalid:8989/sonarr//";
		await expect(
			assertSearchGrabConnectionMutation(f.tx, {
				userId: "owner",
				expected: f.current,
				changes: { baseUrl: "http://sonarr.invalid:8989/sonarr" },
			}),
		).rejects.toThrow("unconfirmed Hunting submission");
	});

	it("still holds a real Sonarr retarget while an offer is marked", async () => {
		const f = sonarrConnectionFixture();
		await expect(
			assertSearchGrabConnectionMutation(f.tx, {
				userId: "owner",
				expected: f.current,
				changes: { baseUrl: "http://replacement.invalid:8989" },
			}),
		).rejects.toThrow("unconfirmed Hunting submission");
		expect(f.findHuntClaim).toHaveBeenCalledOnce();
	});
});

it("keeps ordinary unheld non-Prowlarr mutations independent of legacy endpoint spelling", async () => {
	const f = sonarrConnectionFixture();
	f.findHuntClaim.mockResolvedValue(null);
	const legacy = { ...f.current, service: "RADARR" as const, baseUrl: "legacy-url" };
	vi.mocked(f.tx.serviceInstance.findFirst).mockResolvedValue(legacy as never);
	await expect(
		assertSearchGrabConnectionMutation(f.tx, {
			userId: "owner",
			expected: legacy,
			deleting: true,
		}),
	).resolves.toBeUndefined();
	expect(f.lockHuntingControl).toHaveBeenCalledBefore(f.lockService);
	expect(f.tx.huntMovieDispatchClaim.findFirst).toHaveBeenCalledOnce();
});
