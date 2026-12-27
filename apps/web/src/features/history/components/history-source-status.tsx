import type { HistorySourceV2 } from "@arr/shared";
import { getLinuxInstanceName, useIncognitoMode } from "../../../lib/incognito";

export const HistorySourceStatus = ({ source }: { readonly source: HistorySourceV2 }) => {
	const [incognito] = useIncognitoMode();
	const instanceName = incognito ? getLinuxInstanceName(source.instanceName) : source.instanceName;
	const availability = source.providerStatus.availability;
	const total = source.providerTotal;
	const reported =
		availability === "last-known" ? "last reported by provider" : "reported by provider";
	const message =
		availability === "partial"
			? "Coverage is partial."
			: availability === "last-known"
				? "Using last-known retained observations."
				: availability === "unavailable"
					? "No retained observations published."
					: "Available.";
	return (
		<div
			role="status"
			className="min-w-0 space-y-1 rounded-lg border border-border/50 px-3 py-2 text-xs"
		>
			<div className="truncate font-medium">{instanceName}</div>
			<div className="flex flex-wrap gap-x-3 gap-y-1 tabular-nums">
				<span>{source.retainedObservationCount.toLocaleString()} retained</span>
				<span>
					{total == null ? "Provider total unavailable" : `${total.toLocaleString()} ${reported}`}
				</span>
			</div>
			<div className="text-muted-foreground">{message}</div>
		</div>
	);
};
