"use client";

import {
	ArrowUpCircle,
	Gauge,
	Pause,
	Play,
	Power,
	RotateCcw,
	Save,
	Search,
	Settings,
	Trash2,
	Zap,
} from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { toast } from "sonner";
import {
	ConfigInput,
	ConfigSection,
	GradientButton,
	PremiumCard,
	PremiumEmptyState,
	PremiumSection,
	PremiumSkeleton,
	ServiceBadge,
	StatusBadge,
	ToggleRow,
} from "../../../components/layout";
import { Alert, AlertDescription, Button } from "../../../components/ui";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "../../../components/ui/dialog";
import { useThemeGradient } from "../../../hooks/useThemeGradient";
import { getErrorMessage } from "../../../lib/error-utils";
import { getLinuxInstanceName, useIncognitoMode } from "../../../lib/incognito";
import { getServiceGradient, SEMANTIC_COLORS } from "../../../lib/theme-gradients";
import {
	useClearSearchHistory,
	useHuntingConfigs,
	useToggleScheduler,
	useUpdateHuntConfig,
} from "../hooks/useHuntingConfig";
import { useHuntingStatus } from "../hooks/useHuntingStatus";
import { useManualHunt } from "../hooks/useManualHunt";
import {
	DEFAULT_RESEARCH_AFTER_DAYS,
	MAX_BATCH_SIZE,
	MAX_HOURLY_API_CAP,
	MAX_INTERVAL_MINS,
	MAX_QUEUE_THRESHOLD,
	MAX_RESEARCH_AFTER_DAYS,
	MIN_BATCH_SIZE,
	MIN_HOURLY_API_CAP,
	MIN_MISSING_INTERVAL_MINS,
	MIN_UPGRADE_INTERVAL_MINS,
} from "../lib/constants";
import type {
	HuntConfigUpdate,
	HuntConfigWithInstance,
	InstanceHuntStatus,
} from "../lib/hunting-types";
import { HuntHolds } from "./hunt-holds";
import { HuntingFilters } from "./hunting-filters";

/**
 * Premium Hunting Configuration
 *
 * Configuration panel with:
 * - Global automation controls
 * - Per-instance configuration cards
 * - Rate limiting settings
 * - Filter controls
 */
export const HuntingConfig = () => {
	const { gradient: themeGradient } = useThemeGradient();

	const { configs, instances, isLoading, error, refetch } = useHuntingConfigs();
	const { status, refetch: refetchStatus } = useHuntingStatus();
	const { toggleScheduler, isToggling } = useToggleScheduler();

	const handleToggleScheduler = async () => {
		try {
			const result = await toggleScheduler();
			await refetchStatus();
			if (result.running) {
				toast.success("Automation started", {
					description: "Hunting will run automatically based on each instance's schedule",
				});
			} else {
				toast.info("Automation stopped", {
					description: "Use 'Run Now' on each instance for manual hunts",
				});
			}
		} catch (err) {
			const message = getErrorMessage(err, "An unexpected error occurred");
			toast.error("Failed to toggle automation", { description: message });
		}
	};

	const schedulerRunning = status?.schedulerRunning ?? false;
	const searchesPaused = Boolean(status?.searchPauseReason);

	// Loading state
	if (isLoading) {
		return (
			<PremiumSection
				title="Hunting Configuration"
				description="Configure automated hunting for each instance"
				icon={Settings}
			>
				<div className="space-y-4">
					{["first", "second", "third"].map((key, i) => (
						<PremiumSkeleton
							key={key}
							variant="card"
							className="h-48"
							style={{ animationDelay: `${i * 50}ms` } as React.CSSProperties}
						/>
					))}
				</div>
			</PremiumSection>
		);
	}

	// Error state
	if (error) {
		return (
			<PremiumEmptyState
				icon={Settings}
				title="Failed to load configuration"
				description="Could not fetch hunting configuration. Please try again."
			/>
		);
	}

	const configuredInstances = configs.filter((c) => c !== null);
	const unconfiguredInstances = instances.filter(
		(inst) => !configs.some((c) => c?.instanceId === inst.id),
	);

	return (
		<div className="flex flex-col gap-8">
			{/* Global Automation Control */}
			<div
				className={`overflow-hidden rounded-xl border border-border/30 bg-muted/10 ${schedulerRunning ? "border-green-500/30" : ""}`}
			>
				{/* Status accent line */}
				<div
					className="h-1 rounded-t-2xl"
					style={{
						background: schedulerRunning
							? `linear-gradient(90deg, ${SEMANTIC_COLORS.success.from}, ${SEMANTIC_COLORS.success.to})`
							: `linear-gradient(90deg, ${themeGradient.from}30, ${themeGradient.to}30)`,
					}}
				/>

				<div className="p-6">
					<div className="flex items-center justify-between">
						<div className="flex items-center gap-4">
							<div
								className="flex h-12 w-12 items-center justify-center rounded-xl"
								style={{
									background: schedulerRunning
										? `linear-gradient(135deg, ${SEMANTIC_COLORS.success.from}20, ${SEMANTIC_COLORS.success.to}20)`
										: `linear-gradient(135deg, ${themeGradient.from}20, ${themeGradient.to}20)`,
									border: schedulerRunning
										? `1px solid ${SEMANTIC_COLORS.success.from}30`
										: `1px solid ${themeGradient.from}30`,
								}}
							>
								<Power
									className="h-6 w-6"
									style={{
										color: schedulerRunning ? SEMANTIC_COLORS.success.from : themeGradient.from,
									}}
								/>
							</div>
							<div>
								<div className="flex items-center gap-2">
									<h3 className="font-semibold text-lg">Automation</h3>
									<StatusBadge status={schedulerRunning ? "success" : "default"}>
										{searchesPaused ? "Paused" : schedulerRunning ? "Running" : "Stopped"}
									</StatusBadge>
								</div>
								<p className="text-sm text-muted-foreground">
									{status?.searchPauseReason ??
										(schedulerRunning
											? "Hunting runs automatically based on each instance's schedule"
											: "Automatic hunting is stopped. Use Run Now for manual hunts.")}
								</p>
							</div>
						</div>

						<Button
							variant={schedulerRunning ? "danger" : "primary"}
							onClick={() => void handleToggleScheduler()}
							disabled={isToggling || searchesPaused}
							className="gap-2"
						>
							{isToggling ? (
								<RotateCcw className="h-4 w-4 animate-spin" />
							) : schedulerRunning ? (
								<Pause className="h-4 w-4" />
							) : (
								<Play className="h-4 w-4" />
							)}
							{schedulerRunning ? "Stop Automation" : "Start Automation"}
						</Button>
					</div>
				</div>
			</div>

			{/* Configured Instances */}
			{configuredInstances.length > 0 && (
				<PremiumSection title="Configured Instances" icon={Settings} animationDelay={100}>
					<div className="space-y-4">
						{configuredInstances.map(
							(config, index) =>
								config && (
									<InstanceConfigCard
										key={config.instanceId}
										config={config}
										searchesPaused={searchesPaused}
										status={status?.instances.find(
											(instance) => instance.instanceId === config.instanceId,
										)}
										onSaved={refetch}
										animationDelay={150 + index * 50}
									/>
								),
						)}
					</div>
				</PremiumSection>
			)}

			{/* Unconfigured Instances */}
			{unconfiguredInstances.length > 0 && (
				<PremiumSection
					title="Available Instances"
					description="Configure Hunting settings for these instances."
					animationDelay={200}
				>
					<div className="grid gap-4 md:grid-cols-2">
						{unconfiguredInstances.map((instance, index) => (
							<UnconfiguredInstanceCard
								key={instance.id}
								instanceId={instance.id}
								instanceName={instance.label}
								service={instance.service}
								onConfigure={refetch}
								animationDelay={250 + index * 50}
							/>
						))}
					</div>
				</PremiumSection>
			)}

			{/* Empty State */}
			{configuredInstances.length === 0 && unconfiguredInstances.length === 0 && (
				<PremiumEmptyState
					icon={Settings}
					title="No instances available"
					description="Add Sonarr, Radarr, Lidarr, or Readarr instances in Settings to configure hunting."
					action={
						<Link href="/settings">
							<Button variant="secondary" className="gap-2 border-border/50 bg-card/50">
								Go to Settings
							</Button>
						</Link>
					}
				/>
			)}
		</div>
	);
};

/* =============================================================================
   INSTANCE CONFIG CARD
   Premium configuration card for each instance
   ============================================================================= */

type HuntConfigFormState = Required<HuntConfigUpdate>;

function configToFormState(config: HuntConfigWithInstance): HuntConfigFormState {
	return {
		huntMissingEnabled: config.huntMissingEnabled,
		huntUpgradesEnabled: config.huntUpgradesEnabled,
		missingBatchSize: config.missingBatchSize,
		missingIntervalMins: config.missingIntervalMins,
		upgradeBatchSize: config.upgradeBatchSize,
		upgradeIntervalMins: config.upgradeIntervalMins,
		hourlyApiCap: config.hourlyApiCap,
		queueThreshold: config.queueThreshold,
		researchAfterDays: config.researchAfterDays,
		filterLogic: config.filterLogic,
		monitoredOnly: config.monitoredOnly,
		includeTags: config.includeTags,
		excludeTags: config.excludeTags,
		includeQualityProfiles: config.includeQualityProfiles,
		excludeQualityProfiles: config.excludeQualityProfiles,
		includeStatuses: config.includeStatuses,
		yearMin: config.yearMin,
		yearMax: config.yearMax,
		ageThresholdDays: config.ageThresholdDays,
		preferSeasonPacks: config.preferSeasonPacks,
		upgradeSearchAll: config.upgradeSearchAll,
	};
}

function hasSameSettings(left: HuntConfigFormState, right: HuntConfigFormState): boolean {
	const fields = Object.keys(right) as (keyof HuntConfigFormState)[];
	return fields.every((field) => left[field] === right[field]);
}

interface InstanceConfigCardProps {
	config: HuntConfigWithInstance;
	searchesPaused: boolean;
	status?: InstanceHuntStatus;
	onSaved: () => void;
	animationDelay?: number;
}

const InstanceConfigCard = ({
	config,
	searchesPaused,
	status,
	onSaved,
	animationDelay = 0,
}: InstanceConfigCardProps) => {
	const [incognitoMode] = useIncognitoMode();
	const { gradient: themeGradient } = useThemeGradient();

	// Confirmation dialog state
	const [showResetConfirm, setShowResetConfirm] = useState(false);

	const savedState = configToFormState(config);
	const [draft, setDraft] = useState<HuntConfigFormState | null>(null);
	const formState = draft ?? savedState;
	const hasChanges = !hasSameSettings(formState, savedState);
	const guardedRadarrMissing =
		config.service === "radarr" && status && !searchesPaused && !status.missingPauseReason;
	const guardedUpgrade =
		(config.service === "radarr" || config.service === "sonarr") &&
		status &&
		!searchesPaused &&
		!status.upgradePauseReason;
	const useGuardedSonarrMissing =
		config.service === "sonarr" &&
		status !== undefined &&
		!searchesPaused &&
		!status.missingPauseReason;

	const { updateConfig, isUpdating, error } = useUpdateHuntConfig();
	const { triggerHunt, isTriggering, isCooldownError } = useManualHunt();
	const { clearHistory, isClearing } = useClearSearchHistory();

	const setFormState = (update: (previous: HuntConfigFormState) => HuntConfigFormState) => {
		setDraft((current) => {
			const next = update(current ?? savedState);
			return !isUpdating && hasSameSettings(next, savedState) ? null : next;
		});
	};

	const handleSave = async () => {
		if (!hasChanges || isUpdating) return;

		try {
			await updateConfig(config.instanceId, formState);
			setDraft((current) => (current === formState ? null : current));
			toast.success("Settings saved");
		} catch (err) {
			const message = getErrorMessage(err, "An unexpected error occurred");
			toast.error("Failed to save settings", { description: message });
		}
	};

	const handleRunNow = async (type: "missing" | "upgrade") => {
		try {
			const result = await triggerHunt(config.instanceId, type);
			toast.success(result.message);
		} catch (err) {
			if (isCooldownError(err)) {
				toast.warning(err.message, {
					description: "Please wait before running another hunt",
				});
			} else {
				const message = getErrorMessage(err, "An unexpected error occurred");
				toast.error(`Failed to trigger ${type} hunt`, { description: message });
			}
		}
	};

	const handleResetHistory = async () => {
		try {
			const result = await clearHistory(config.instanceId);
			setShowResetConfirm(false);
			toast.success("Search history cleared", {
				description: `Removed ${result.deleted} search history ${result.deleted === 1 ? "entry" : "entries"} for this instance.`,
			});
			onSaved();
		} catch (err) {
			setShowResetConfirm(false);
			const message = getErrorMessage(err, "An unexpected error occurred");
			toast.error("Failed to clear search history", { description: message });
		}
	};

	// Get service gradient
	const serviceGradient = getServiceGradient(config.service);

	return (
		<PremiumCard
			title={incognitoMode ? getLinuxInstanceName(config.instanceName) : config.instanceName}
			description="Configure hunting settings for this instance"
			animationDelay={animationDelay}
			showHeader={false}
		>
			{/* Header */}
			<div className="flex items-center justify-between mb-6 pb-4 border-b border-border/30">
				<div className="flex items-center gap-3">
					<div
						className="flex h-10 w-10 items-center justify-center rounded-xl"
						style={{
							background: `linear-gradient(135deg, ${serviceGradient.from}, ${serviceGradient.to})`,
							boxShadow: `0 4px 12px -4px ${serviceGradient.glow}`,
						}}
					>
						<Settings className="h-5 w-5 text-white" />
					</div>
					<div>
						<div className="flex items-center gap-2">
							<h3 className="font-semibold">
								{incognitoMode ? getLinuxInstanceName(config.instanceName) : config.instanceName}
							</h3>
							<ServiceBadge service={config.service} />
						</div>
						<p className="text-sm text-muted-foreground">
							Configure hunting settings for this instance
						</p>
					</div>
				</div>
			</div>

			{/* Error Alert */}
			{error && (
				<Alert variant="danger" className="mb-6">
					<AlertDescription>{error.message}</AlertDescription>
				</Alert>
			)}

			<div className="space-y-6">
				{/* Missing Content Settings */}
				<ConfigSection
					icon={Search}
					title="Hunt Missing Content"
					description="Search for undownloaded episodes/movies"
					enabled={formState.huntMissingEnabled ?? false}
					onToggle={(checked) => setFormState((prev) => ({ ...prev, huntMissingEnabled: checked }))}
				>
					<div className="grid grid-cols-2 gap-4">
						{guardedRadarrMissing ? (
							<p className="text-sm text-muted-foreground">
								ARR can request one available, monitored movie with no file per hunt.
							</p>
						) : useGuardedSonarrMissing ? (
							<p className="text-sm text-muted-foreground">
								ARR offers at most one search per hunt. Only complete wanted standard seasons
								qualify for a whole-season search. For anime or partly filed standard seasons, ARR
								can search for one verified missing episode.
							</p>
						) : (
							<ConfigInput
								label="Items Per Hunt"
								description="Max items to search each run"
								type="number"
								min={MIN_BATCH_SIZE}
								max={MAX_BATCH_SIZE}
								value={formState.missingBatchSize ?? 5}
								onChange={(value) => setFormState((prev) => ({ ...prev, missingBatchSize: value }))}
							/>
						)}
						<ConfigInput
							label={`Hunt Every (min ${MIN_MISSING_INTERVAL_MINS})`}
							description="Minutes between hunts"
							type="number"
							min={MIN_MISSING_INTERVAL_MINS}
							max={MAX_INTERVAL_MINS}
							value={formState.missingIntervalMins ?? 60}
							onChange={(value) =>
								setFormState((prev) => ({ ...prev, missingIntervalMins: value }))
							}
							suffix="minutes"
						/>
					</div>
				</ConfigSection>

				{/* Upgrade Settings */}
				<ConfigSection
					icon={ArrowUpCircle}
					title="Hunt Quality Upgrades"
					description="Search for better quality versions"
					enabled={formState.huntUpgradesEnabled ?? false}
					onToggle={(checked) =>
						setFormState((prev) => ({ ...prev, huntUpgradesEnabled: checked }))
					}
				>
					<div className="grid grid-cols-2 gap-4">
						{guardedUpgrade ? (
							<p className="text-sm text-muted-foreground">
								ARR can request one {config.service === "radarr" ? "movie" : "episode"} below the
								quality cutoff. Missing and Upgrade share the hourly allowance. A search
								acknowledgment does not confirm an upgrade.
							</p>
						) : (
							<ConfigInput
								label="Items Per Hunt"
								description="Max items to search each run"
								type="number"
								min={MIN_BATCH_SIZE}
								max={MAX_BATCH_SIZE}
								value={formState.upgradeBatchSize ?? 3}
								onChange={(value) => setFormState((prev) => ({ ...prev, upgradeBatchSize: value }))}
							/>
						)}
						<ConfigInput
							label={`Hunt Every (min ${MIN_UPGRADE_INTERVAL_MINS})`}
							description="Minutes between hunts"
							type="number"
							min={MIN_UPGRADE_INTERVAL_MINS}
							max={MAX_INTERVAL_MINS}
							value={formState.upgradeIntervalMins ?? 120}
							onChange={(value) =>
								setFormState((prev) => ({ ...prev, upgradeIntervalMins: value }))
							}
							suffix="minutes"
						/>
					</div>
					{(!guardedUpgrade || formState.upgradeSearchAll) && (
						<div className="pt-3 border-t border-border/20">
							<ToggleRow
								label="Include all monitored items"
								description={
									guardedUpgrade
										? "Turn this off and save to allow verified cutoff searches."
										: "Re-search all monitored items with files, including those above cutoff."
								}
								checked={formState.upgradeSearchAll ?? false}
								onChange={(checked) =>
									setFormState((prev) => ({ ...prev, upgradeSearchAll: checked }))
								}
							/>
						</div>
					)}
				</ConfigSection>

				{/* Season Pack Preference - Sonarr Only */}
				{config.service === "sonarr" && !useGuardedSonarrMissing && (
					<ToggleRow
						label="Prefer Season Packs"
						description="Always search for full seasons to catch season pack releases, even when only 1-2 episodes are missing"
						checked={formState.preferSeasonPacks ?? false}
						onChange={(checked) =>
							setFormState((prev) => ({ ...prev, preferSeasonPacks: checked }))
						}
					/>
				)}

				{/* Rate Limiting */}
				<div className="pt-4 border-t border-border/30">
					<div className="flex items-center gap-2 mb-4">
						<Gauge className="h-5 w-5" style={{ color: themeGradient.from }} />
						<h4 className="font-semibold">Rate Limiting</h4>
					</div>
					<div className="grid grid-cols-2 gap-4">
						<ConfigInput
							label="Hourly API Cap"
							description="Max API calls per hour"
							type="number"
							min={MIN_HOURLY_API_CAP}
							max={MAX_HOURLY_API_CAP}
							value={formState.hourlyApiCap ?? 100}
							onChange={(value) => setFormState((prev) => ({ ...prev, hourlyApiCap: value }))}
						/>
						<ConfigInput
							label="Queue Threshold"
							description="Pause when the active queue reaches this count. Set 0 to disable the count limit. ARR still checks queued and awaiting-import work."
							type="number"
							min={0}
							max={MAX_QUEUE_THRESHOLD}
							value={formState.queueThreshold ?? 25}
							onChange={(value) => setFormState((prev) => ({ ...prev, queueThreshold: value }))}
						/>
					</div>
				</div>

				{/* Search Cooldown */}
				<div className="pt-4 border-t border-border/30">
					<div className="flex items-center gap-2 mb-4">
						<RotateCcw className="h-5 w-5" style={{ color: themeGradient.from }} />
						<h4 className="font-semibold">Search Cooldown</h4>
					</div>
					<div className="grid grid-cols-2 gap-4">
						<ConfigInput
							label="Re-search After (days)"
							description="Items become eligible again after this many days (0 = never re-search)"
							type="number"
							min={0}
							max={MAX_RESEARCH_AFTER_DAYS}
							value={formState.researchAfterDays ?? DEFAULT_RESEARCH_AFTER_DAYS}
							onChange={(value) => setFormState((prev) => ({ ...prev, researchAfterDays: value }))}
						/>
					</div>
				</div>

				{/* Filters */}
				<HuntingFilters
					config={config}
					formState={formState}
					onChange={(updates) => setFormState((prev) => ({ ...prev, ...updates }))}
				/>

				{status && <HuntHolds status={status} />}
				{/* Actions */}
				<div className="flex justify-between items-center gap-2 pt-4 border-t border-border/30">
					<div className="flex gap-2 flex-wrap">
						{formState.huntMissingEnabled && (
							<Button
								variant="secondary"
								size="sm"
								onClick={() => void handleRunNow("missing")}
								disabled={
									isTriggering ||
									searchesPaused ||
									Boolean(status?.missingPauseReason || status?.nextMissingEligibleAt)
								}
								className="gap-2 border-border/50 bg-card/50"
							>
								{isTriggering ? (
									<RotateCcw className="h-4 w-4 animate-spin" />
								) : (
									<Zap className="h-4 w-4" />
								)}
								Run Missing Hunt
							</Button>
						)}
						{formState.huntUpgradesEnabled && (
							<Button
								variant="secondary"
								size="sm"
								onClick={() => void handleRunNow("upgrade")}
								disabled={
									isTriggering ||
									searchesPaused ||
									Boolean(status?.upgradePauseReason || status?.nextUpgradeEligibleAt)
								}
								className="gap-2 border-border/50 bg-card/50"
							>
								{isTriggering ? (
									<RotateCcw className="h-4 w-4 animate-spin" />
								) : (
									<Zap className="h-4 w-4" />
								)}
								Run Upgrade Hunt
							</Button>
						)}
						{(formState.huntMissingEnabled || formState.huntUpgradesEnabled) && (
							<div className="w-px self-stretch bg-border/50 mx-1" />
						)}
						<Button
							variant="ghost"
							size="sm"
							onClick={() => setShowResetConfirm(true)}
							disabled={isClearing}
							className="gap-2 text-muted-foreground hover:text-foreground"
							title="Clear this instance's search history"
						>
							{isClearing ? (
								<RotateCcw className="h-4 w-4 animate-spin" />
							) : (
								<Trash2 className="h-4 w-4" />
							)}
							Reset History
						</Button>
					</div>

					{/* Reset History Confirmation Dialog */}
					<Dialog open={showResetConfirm} onOpenChange={setShowResetConfirm}>
						<DialogContent className="max-w-md">
							<DialogHeader>
								<DialogTitle className="flex items-center gap-2">
									<Trash2 className="h-5 w-5 text-amber-500" />
									Reset Search History
								</DialogTitle>
								<DialogDescription>
									Are you sure you want to clear the search history for{" "}
									<span className="font-medium text-foreground">
										{incognitoMode
											? getLinuxInstanceName(config.instanceName)
											: config.instanceName}
									</span>
									?
								</DialogDescription>
							</DialogHeader>
							<div className="rounded-lg border border-border/50 bg-muted/30 p-3 text-sm text-muted-foreground">
								This clears the search history for this instance. Other search eligibility rules
								still apply.
								{searchesPaused && " Hunting searches will remain paused."}
							</div>
							<DialogFooter>
								<Button
									variant="secondary"
									onClick={() => setShowResetConfirm(false)}
									disabled={isClearing}
								>
									Cancel
								</Button>
								<Button
									variant="danger"
									onClick={() => void handleResetHistory()}
									disabled={isClearing}
									className="gap-2"
								>
									{isClearing ? (
										<>
											<RotateCcw className="h-4 w-4 animate-spin" />
											Clearing...
										</>
									) : (
										<>
											<Trash2 className="h-4 w-4" />
											Reset History
										</>
									)}
								</Button>
							</DialogFooter>
						</DialogContent>
					</Dialog>
					<GradientButton
						onClick={() => void handleSave()}
						disabled={isUpdating || !hasChanges}
						icon={isUpdating ? RotateCcw : Save}
					>
						{isUpdating ? "Saving..." : "Save Changes"}
					</GradientButton>
				</div>
			</div>
		</PremiumCard>
	);
};

/* =============================================================================
   UNCONFIGURED INSTANCE CARD
   Card for instances that haven't been configured yet
   ============================================================================= */

interface UnconfiguredInstanceCardProps {
	instanceId: string;
	instanceName: string;
	service: string;
	onConfigure: () => void;
	animationDelay?: number;
}

const UnconfiguredInstanceCard = ({
	instanceId,
	instanceName,
	service,
	onConfigure,
	animationDelay = 0,
}: UnconfiguredInstanceCardProps) => {
	const [incognitoMode] = useIncognitoMode();
	const { createConfig, isCreating } = useUpdateHuntConfig();
	const serviceGradient = getServiceGradient(service);

	const handleConfigure = async () => {
		try {
			await createConfig(instanceId);
			onConfigure();
		} catch (err) {
			const message = getErrorMessage(err, "An unexpected error occurred");
			toast.error("Failed to enable hunting", { description: message });
		}
	};

	return (
		<div
			className="group relative rounded-xl overflow-hidden transition-all duration-200 hover:-translate-y-[1px] hover:shadow-lg hover:shadow-black/10 animate-in fade-in slide-in-from-bottom-1 duration-300"
			style={{
				border: `1px solid ${serviceGradient.from}10`,
				animationDelay: `${animationDelay}ms`,
				animationFillMode: "backwards",
			}}
		>
			{/* Background gradient */}
			<div
				className="absolute inset-0 pointer-events-none"
				style={{
					background: `linear-gradient(135deg, ${serviceGradient.from}04, transparent 60%)`,
				}}
			/>

			{/* Hover glow */}
			<div
				className="absolute inset-0 pointer-events-none opacity-0 group-hover:opacity-100 transition-opacity duration-200"
				style={{
					background: `radial-gradient(ellipse at top left, ${serviceGradient.from}06, transparent 50%)`,
				}}
			/>

			{/* Service accent bar */}
			<div
				className="absolute left-0 top-0 bottom-0 w-[3px]"
				style={{
					background: `linear-gradient(180deg, ${serviceGradient.from}60, ${serviceGradient.to}30)`,
				}}
			/>

			<div className="relative flex items-center justify-between py-3.5 pl-5 pr-4">
				<div className="flex items-center gap-3">
					<span
						className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wider shrink-0"
						style={{
							backgroundColor: `${serviceGradient.from}12`,
							color: serviceGradient.from,
						}}
					>
						<Settings className="h-2.5 w-2.5" />
						New
					</span>
					<div>
						<div className="flex items-center gap-2">
							<span className="font-semibold text-[14px] text-foreground">
								{incognitoMode ? getLinuxInstanceName(instanceName) : instanceName}
							</span>
							<ServiceBadge service={service} />
						</div>
						<p className="text-[11px] text-muted-foreground/40 mt-0.5">
							Click to configure Hunting
						</p>
					</div>
				</div>
				<Button
					variant="secondary"
					size="sm"
					onClick={() => void handleConfigure()}
					disabled={isCreating}
					className="gap-1.5 border-border/50 bg-card/50 text-xs opacity-0 group-hover:opacity-100 transition-opacity duration-200"
				>
					{isCreating ? (
						<RotateCcw className="h-3 w-3 animate-spin" />
					) : (
						<Settings className="h-3 w-3" />
					)}
					Configure
				</Button>
			</div>
		</div>
	);
};
