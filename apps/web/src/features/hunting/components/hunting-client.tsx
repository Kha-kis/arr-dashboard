"use client";

import { Activity, RefreshCw, Settings, Target } from "lucide-react";
import { useRef, useState } from "react";
import {
	PremiumPageHeader,
	PremiumPageLoading,
	type PremiumTab,
	PremiumTabs,
} from "../../../components/layout";
import { Alert, AlertDescription, Button } from "../../../components/ui";
import { useThemeGradient } from "../../../hooks/useThemeGradient";
import { cn } from "../../../lib/utils";
import { useHuntingStatus } from "../hooks/useHuntingStatus";
import { HuntingActivity } from "./hunting-activity";
import { HuntingConfig } from "./hunting-config";
import { HuntingOverview } from "./hunting-overview";

export type HuntingTab = "overview" | "activity" | "config";

/**
 * Premium Hunting Client
 *
 * Main orchestrator for the hunting feature with:
 * - Premium gradient header
 * - Theme-aware tab navigation
 * - Staggered entrance animations
 */
export const HuntingClient = () => {
	const { gradient: _themeGradient } = useThemeGradient();

	const [activeTab, setActiveTab] = useState<HuntingTab>("overview");
	const { status, isLoading, isUnavailable, isFetching, refetch } = useHuntingStatus();
	const [isRefreshingStatus, setIsRefreshingStatus] = useState(false);
	const statusRefreshInFlight = useRef(false);

	const refreshStatus = async () => {
		if (statusRefreshInFlight.current) return;

		statusRefreshInFlight.current = true;
		setIsRefreshingStatus(true);
		try {
			await refetch({ cancelRefetch: false });
		} finally {
			statusRefreshInFlight.current = false;
			setIsRefreshingStatus(false);
		}
	};

	// Tab configuration with gradient styling
	const tabs: PremiumTab[] = [
		{
			id: "overview",
			label: "Overview",
			icon: Target,
		},
		{
			id: "activity",
			label: "Activity",
			icon: Activity,
			badge: status?.recentActivityCount,
		},
		{
			id: "config",
			label: "Configuration",
			icon: Settings,
		},
	];

	// Loading state
	if (isLoading && !isUnavailable) {
		return <PremiumPageLoading showHeader cardCount={4} />;
	}

	// Error state
	if (isUnavailable) {
		return (
			<Alert
				variant="danger"
				aria-busy={isFetching}
				className="flex flex-wrap items-center justify-between gap-3"
			>
				<AlertDescription>Unable to verify hunting status.</AlertDescription>
				<Button
					variant="secondary"
					onClick={() => void refetch({ cancelRefetch: false })}
					disabled={isFetching}
				>
					Retry
				</Button>
			</Alert>
		);
	}

	return (
		<>
			{/* Premium Header */}
			<PremiumPageHeader
				label="Automated Search"
				labelIcon={Target}
				title="Hunting"
				gradientTitle
				description="Automatically search for missing content and quality upgrades across your Sonarr and Radarr instances"
				actions={
					<Button
						variant="secondary"
						onClick={() => void refreshStatus()}
						aria-busy={isRefreshingStatus}
						aria-disabled={isRefreshingStatus}
						className="gap-2 border-border/50 bg-card/50 backdrop-blur-xs hover:bg-card/80 aria-disabled:opacity-50"
					>
						<RefreshCw className={cn("h-4 w-4", isRefreshingStatus && "animate-spin")} />
						{isRefreshingStatus ? "Refreshing…" : "Refresh"}
					</Button>
				}
			/>

			{status?.searchPauseReason && (
				<Alert variant="warning" role="status">
					<AlertDescription>{status.searchPauseReason}</AlertDescription>
				</Alert>
			)}
			{/* Premium Tab Navigation */}
			<div
				className="animate-in fade-in slide-in-from-bottom-4 duration-500"
				style={{ animationDelay: "100ms", animationFillMode: "backwards" }}
			>
				<PremiumTabs
					tabs={tabs}
					activeTab={activeTab}
					onTabChange={(tabId) => setActiveTab(tabId as HuntingTab)}
				/>
			</div>

			{/* Tab Content */}
			<div
				className="animate-in fade-in slide-in-from-bottom-4 duration-500"
				style={{ animationDelay: "200ms", animationFillMode: "backwards" }}
			>
				{activeTab === "overview" && (
					<HuntingOverview
						status={status}
						onRefresh={refetch}
						onConfigure={() => setActiveTab("config")}
					/>
				)}
				{activeTab === "activity" && <HuntingActivity />}
				{activeTab === "config" && <HuntingConfig />}
			</div>
		</>
	);
};
