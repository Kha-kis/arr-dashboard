import type { InstanceHuntStatus } from "../lib/hunting-types";

export function HuntHolds({ status }: { status: InstanceHuntStatus }) {
	return (
		<>
			{(
				[
					["Missing", status.missingHoldReason, status.nextMissingEligibleAt],
					["Upgrade", status.upgradeHoldReason, status.nextUpgradeEligibleAt],
				] as const
			).map(([mode, reason, next]) =>
				reason ? (
					<p key={mode} className="text-sm text-muted-foreground">
						<strong>{mode} held</strong> <span>{reason}</span>
						{next && (
							<>
								{" "}
								Next eligible <time dateTime={next}>{new Date(next).toLocaleString()}</time>.
							</>
						)}
					</p>
				) : null,
			)}
		</>
	);
}
