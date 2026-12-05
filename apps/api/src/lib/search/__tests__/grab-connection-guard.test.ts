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
	const findHuntClaim = vi.fn().mockResolvedValue({ operationId: "possible-send" });
	const lockService = vi.fn().mockResolvedValue(1);
	const tx = {
		$executeRaw: lockService,
		serviceInstance: { findFirst: vi.fn().mockResolvedValue(current) },
		searchGrabClaim: { findFirst: vi.fn().mockResolvedValue(null) },
		huntDispatchControl: { updateMany: lockHuntingControl },
		huntDispatchClaim: { findFirst: findHuntClaim },
	} as unknown as Prisma.TransactionClient;
	return { tx, current, lockHuntingControl, findHuntClaim, lockService };
}

describe("connection mutation with a Sonarr dispatch mark", () => {
	it.each([
		{ changes: { baseUrl: "http://replacement.invalid:8989" } },
		{ changes: { enabled: false } },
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
					provider: "SONARR",
					ownerId: "owner",
					instanceId: f.current.id,
					phase: "DISPATCH_MARKED",
				},
				select: { operationId: true },
			});
		},
	);

	it("allows a no-op identity submission and an identity change with no marked offer", async () => {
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
});
