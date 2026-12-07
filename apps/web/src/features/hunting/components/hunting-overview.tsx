"use client";

import {
	AlertCircle,
	ArrowUpCircle,
	CheckCircle2,
	ChevronDown,
	Clock,
	Download,
	Gauge,
	Loader2,
	Play,
	Search,
	Target,
	Zap,
} from "lucide-react";
import { useState } from "react";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
	InstanceCard,
	PremiumEmptyState,
	PremiumProgress,
	PremiumSection,
	StatCard,
	StatusBadge,
} from "../../../components/layout";
import { Button, toast } from "../../../components/ui";
import { useThemeGradient } from "../../../hooks/useThemeGradient";
import { getErrorMessage } from "../../../lib/error-utils";
import { SEMANTIC_COLORS } from "../../../lib/theme-gradients";
import { useManualHunt } from "../hooks/useManualHunt";
import { API_USAGE_DANGER_THRESHOLD, API_USAGE_WARNING_THRESHOLD } from "../lib/constants";
import type { HuntingStatus, InstanceHuntStatus } from "../lib/hunting-types";

interface HuntingOverviewProps {
	status: HuntingStatus | null;
	onRefresh: () => void;
	onConfigure?: () => void;
}

function huntingInstanceState(instance: InstanceHuntStatus, searchesPaused: boolean) {
	if (searchesPaused) return "Paused";
	if (instance.huntUpgradesEnabled && !instance.upgradePauseReason) return "Active";
	if (instance.huntMissingEnabled && !instance.missingPauseReason)
		return instance.missingHoldReason ? "Held" : "Active";
	if (instance.huntMissingEnabled || instance.huntUpgradesEnabled) return "Paused";
	return "Disabled";
}

/**
 * Premium Hunting Overview
 *
 * Displays global hunting stats and per-instance status cards with:
 * - Premium stat cards with gradient styling
 * - Glassmorphic instance cards with service accent
 * - Theme-aware progress bars for API usage
 */
export const HuntingOverview = ({ status, onRefresh, onConfigure }: HuntingOverviewProps) => {
	if (!status || status.instances.length === 0) {
		return (
			<PremiumEmptyState
				icon={Search}
				title="No instances configured for hunting"
				description="Configure Hunting settings for your Sonarr, Radarr, Lidarr, and Readarr instances."
				action={
					onConfigure ? (
						<Button
							variant="secondary"
							className="gap-2 border-border/50 bg-card/50"
							onClick={onConfigure}
						>
							Go to Configuration
						</Button>
					) : undefined
				}
			/>
		);
	}

	const activeInstances = status.searchPauseReason
		? status.instances.filter(
				(instance) => instance.huntMissingEnabled || instance.huntUpgradesEnabled,
			)
		: status.instances.filter((instance) => huntingInstanceState(instance, false) === "Active");
	const totalSearchesToday = status.instances.reduce((sum, i) => sum + i.searchesToday, 0);
	const totalItemsFound = status.instances.reduce((sum, i) => sum + i.itemsFoundToday, 0);

	return (
		<div className="flex flex-col gap-10">
			{/* Global Stats Grid */}
			<div className="grid gap-4 md:grid-cols-2 xl:grid-cols-4">
				<StatCard
					icon={Target}
					value={activeInstances.length}
					label={status.searchPauseReason ? "Instances With Hunting Enabled" : "Active Instances"}
					description={`of ${status.instances.length} configured`}
					animationDelay={0}
				/>
				<StatCard
					icon={Search}
					value={totalSearchesToday}
					label="Recorded Searches Today"
					description="From Hunt Activity"
					animationDelay={50}
				/>
				<StatCard
					icon={Download}
					value={totalItemsFound}
					label="Grabs Credited to Hunting"
					description="From Hunt Activity"
					animationDelay={100}
				/>
				<StatCard
					icon={Zap}
					value={
						status.searchPauseReason ? "Paused" : status.schedulerRunning ? "Running" : "Stopped"
					}
					label="Scheduler Status"
					description={status.schedulerRunning ? "Auto-hunting active" : "Hunting paused"}
					gradient={status.schedulerRunning ? SEMANTIC_COLORS.success : undefined}
					animationDelay={150}
				/>
			</div>

			{/* Instance Status Cards */}
			<PremiumSection
				title="Instance Status"
				description="Current hunting status for each configured instance"
				icon={Target}
				animationDelay={200}
			>
				<div className="grid gap-4 md:grid-cols-2">
					{status.instances.map((instance, index) => (
						<InstanceStatusCard
							key={instance.instanceId}
							instance={instance}
							searchesPaused={Boolean(status.searchPauseReason)}
							onRefresh={onRefresh}
							animationDelay={250 + index * 50}
						/>
					))}
				</div>
			</PremiumSection>
		</div>
	);
};

/* =============================================================================
   HUNT DROPDOWN
   Dropdown menu for manual hunt triggers
   ============================================================================= */

interface HuntDropdownProps {
	instance: InstanceHuntStatus;
	isTriggering: boolean;
	onTrigger: (type: "missing" | "upgrade") => void;
}

const HuntDropdown = ({ instance, isTriggering, onTrigger }: HuntDropdownProps) => {
	const { gradient: themeGradient } = useThemeGradient();

	return (
		<DropdownMenu>
			<DropdownMenuTrigger asChild disabled={isTriggering}>
				<Button
					variant="secondary"
					size="sm"
					className="gap-2 border-border/50 bg-card/50 backdrop-blur-xs hover:bg-card/80"
				>
					{isTriggering ? (
						<Loader2 className="h-4 w-4 animate-spin" />
					) : (
						<>
							<Play className="h-4 w-4" />
							Hunt
							<ChevronDown className="h-3 w-3" />
						</>
					)}
				</Button>
			</DropdownMenuTrigger>

			<DropdownMenuContent
				align="end"
				side="bottom"
				sideOffset={8}
				className="min-w-[180px] rounded-xl border-border/50 bg-card/95 backdrop-blur-xl shadow-2xl p-0 overflow-hidden"
			>
				{instance.huntMissingEnabled && !instance.missingPauseReason && (
					<DropdownMenuItem
						disabled={Boolean(instance.nextMissingEligibleAt)}
						onSelect={() => onTrigger("missing")}
						className="flex items-center gap-3 px-4 py-3 cursor-pointer text-muted-foreground hover:text-foreground focus:text-foreground focus:bg-muted/30"
					>
						<div
							className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg"
							style={{
								background: `linear-gradient(135deg, ${themeGradient.from}20, ${themeGradient.to}20)`,
								border: `1px solid ${themeGradient.from}30`,
							}}
						>
							<Search className="h-4 w-4" style={{ color: themeGradient.from }} />
						</div>
						<div>
							<div className="font-medium text-foreground">Hunt Missing</div>
							<div className="text-xs text-muted-foreground">Search for undownloaded content</div>
						</div>
					</DropdownMenuItem>
				)}
				{instance.huntUpgradesEnabled && !instance.upgradePauseReason && (
					<DropdownMenuItem
						onSelect={() => onTrigger("upgrade")}
						className="flex items-center gap-3 px-4 py-3 cursor-pointer text-muted-foreground hover:text-foreground focus:text-foreground focus:bg-muted/30"
					>
						<div
							className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg"
							style={{
								background: `linear-gradient(135deg, ${themeGradient.from}20, ${themeGradient.to}20)`,
								border: `1px solid ${themeGradient.from}30`,
							}}
						>
							<ArrowUpCircle className="h-4 w-4" style={{ color: themeGradient.from }} />
						</div>
						<div>
							<div className="font-medium text-foreground">Hunt Upgrades</div>
							<div className="text-xs text-muted-foreground">Search for better quality</div>
						</div>
					</DropdownMenuItem>
				)}
			</DropdownMenuContent>
		</DropdownMenu>
	);
};

/* =============================================================================
   INSTANCE STATUS CARD
   Premium instance card with service gradient and hover effects
   ============================================================================= */

interface InstanceStatusCardProps {
	instance: InstanceHuntStatus;
	searchesPaused: boolean;
	onRefresh: () => void;
	animationDelay?: number;
}

const InstanceStatusCard = ({
	instance,
	searchesPaused,
	onRefresh,
	animationDelay = 0,
}: InstanceStatusCardProps) => {
	const state = huntingInstanceState(instance, searchesPaused);
	const modePauseReason = instance.huntMissingEnabled
		? instance.missingPauseReason
		: instance.upgradePauseReason;
	const { triggerHunt, isTriggering, isCooldownError } = useManualHunt();
	const [triggeringType, setTriggeringType] = useState<"missing" | "upgrade" | null>(null);

	const handleTriggerHunt = async (type: "missing" | "upgrade") => {
		setTriggeringType(type);
		try {
			const result = await triggerHunt(instance.instanceId, type);
			toast.success(result.message);
			onRefresh();
		} catch (error) {
			if (isCooldownError(error)) {
				toast.warning(error.message);
			} else {
				toast.error(getErrorMessage(error, "Failed to trigger hunt"));
			}
		} finally {
			setTriggeringType(null);
		}
	};

	const isCurrentlyTriggering = isTriggering && triggeringType !== null;

	return (
		<InstanceCard
			instanceName={instance.instanceName}
			service={instance.service}
			animationDelay={animationDelay}
			status={
				<div className="flex items-center gap-2 text-sm">
					<StatusBadge
						status={state === "Active" ? "success" : "default"}
						icon={state === "Active" ? CheckCircle2 : AlertCircle}
					>
						{state}
					</StatusBadge>
				</div>
			}
			actions={
				(state === "Active" || state === "Held") && (
					<HuntDropdown
						instance={instance}
						isTriggering={isCurrentlyTriggering}
						onTrigger={handleTriggerHunt}
					/>
				)
			}
			stats={
				<div className="grid grid-cols-2 gap-4 text-sm">
					{/* Missing Hunt Status */}
					<div className="space-y-2">
						<div className="flex items-center gap-2">
							<Search className="h-4 w-4 text-muted-foreground" />
							<span className="text-muted-foreground">Missing:</span>
							<StatusBadge status={instance.huntMissingEnabled ? "success" : "default"}>
								{instance.huntMissingEnabled ? "On" : "Off"}
							</StatusBadge>
						</div>
						{instance.huntMissingEnabled && instance.lastMissingHunt && (
							<div className="flex items-center gap-2 text-xs text-muted-foreground pl-6">
								<Clock className="h-3 w-3" />
								Last: {formatRelativeTime(instance.lastMissingHunt)}
							</div>
						)}
					</div>

					{/* Upgrade Hunt Status */}
					<div className="space-y-2">
						<div className="flex items-center gap-2">
							<ArrowUpCircle className="h-4 w-4 text-muted-foreground" />
							<span className="text-muted-foreground">Upgrades:</span>
							<StatusBadge status={instance.huntUpgradesEnabled ? "success" : "default"}>
								{instance.huntUpgradesEnabled ? "On" : "Off"}
							</StatusBadge>
						</div>
						{instance.huntUpgradesEnabled && instance.lastUpgradeHunt && (
							<div className="flex items-center gap-2 text-xs text-muted-foreground pl-6">
								<Clock className="h-3 w-3" />
								Last: {formatRelativeTime(instance.lastUpgradeHunt)}
							</div>
						)}
					</div>
				</div>
			}
		>
			{/* Today's Stats */}
			<div className="flex justify-between text-sm pt-3 border-t border-border/30">
				<div className="text-muted-foreground">
					<span className="font-semibold text-foreground">{instance.searchesToday}</span> recorded{" "}
					{instance.searchesToday === 1 ? "search" : "searches"}
				</div>
				<div className="text-muted-foreground">
					<span className="font-semibold text-foreground">{instance.itemsFoundToday}</span>{" "}
					{instance.itemsFoundToday === 1 ? "grab" : "grabs"} credited to Hunt
				</div>
			</div>

			{/* API Usage Indicator */}
			{instance.apiCallsThisHour !== null && (
				<ApiUsageIndicator current={instance.apiCallsThisHour} max={instance.hourlyApiCap} />
			)}
			{state === "Paused" && !searchesPaused && modePauseReason && (
				<p className="text-sm text-muted-foreground">{modePauseReason}</p>
			)}
			{instance.missingHoldReason && (
				<p className="text-sm text-muted-foreground">
					{instance.missingHoldReason}
					{instance.nextMissingEligibleAt && (
						<>
							{" "}
							Next eligible{" "}
							<time dateTime={instance.nextMissingEligibleAt}>
								{new Date(instance.nextMissingEligibleAt).toLocaleString()}
							</time>
							.
						</>
					)}
				</p>
			)}
		</InstanceCard>
	);
};

/* =============================================================================
   API USAGE INDICATOR
   Theme-aware progress bar for API usage
   ============================================================================= */

interface ApiUsageIndicatorProps {
	current: number;
	max: number;
}

const ApiUsageIndicator = ({ current, max }: ApiUsageIndicatorProps) => {
	const percentage = max > 0 ? Math.min((current / max) * 100, 100) : 0;

	// Determine variant based on usage thresholds
	const getVariant = (): "default" | "success" | "warning" | "danger" => {
		if (percentage >= API_USAGE_DANGER_THRESHOLD) return "danger";
		if (percentage >= API_USAGE_WARNING_THRESHOLD) return "warning";
		return "success";
	};

	const getStatusText = () => {
		if (percentage >= API_USAGE_DANGER_THRESHOLD) return "Near limit";
		if (percentage >= API_USAGE_WARNING_THRESHOLD) return "Moderate";
		return "Healthy";
	};

	const variant = getVariant();

	return (
		<div className="mt-4 pt-4 border-t border-border/30">
			<div className="flex items-center justify-between text-xs mb-2">
				<div className="flex items-center gap-1.5 text-muted-foreground">
					<Gauge className="h-3.5 w-3.5" />
					<span>API Usage (hourly)</span>
				</div>
				<div className="flex items-center gap-2">
					<span className="text-muted-foreground">
						<span className="font-medium text-foreground">{current}</span>/{max}
					</span>
					<StatusBadge status={variant === "danger" ? "error" : variant}>
						{getStatusText()}
					</StatusBadge>
				</div>
			</div>
			<PremiumProgress value={current} max={max} variant={variant} size="sm" />
		</div>
	);
};

/* =============================================================================
   UTILITY FUNCTIONS
   ============================================================================= */

/**
 * Format a date string into a compact, human-friendly relative time
 */
function formatRelativeTime(dateString: string): string {
	const date = new Date(dateString);
	const now = new Date();
	const diffMs = now.getTime() - date.getTime();
	const diffMins = Math.floor(diffMs / 60000);

	if (diffMins < 1) return "Just now";
	if (diffMins < 60) return `${diffMins}m ago`;

	const diffHours = Math.floor(diffMins / 60);
	if (diffHours < 24) return `${diffHours}h ago`;

	const diffDays = Math.floor(diffHours / 24);
	return `${diffDays}d ago`;
}
