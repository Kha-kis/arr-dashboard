"use client";

import {
	AlertTriangle,
	ArrowRight,
	Clock,
	FileWarning,
	FileText,
	Loader2,
	Pause,
	Plus,
	Power,
	RotateCcw,
	Save,
	Settings,
	ShieldAlert,
	ShieldCheck,
	Snail,
	Target,
	Timer,
	Trash2,
	TrendingUp,
	XCircle,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { PremiumEmptyState, PremiumSection, ServiceBadge } from "../../../components/layout";
import { Button, toast } from "../../../components/ui";
import { useThemeGradient } from "../../../hooks/useThemeGradient";
import { getErrorMessage } from "../../../lib/error-utils";
import { getLinuxInstanceName, useIncognitoMode } from "../../../lib/incognito";
import { getServiceGradient, SEMANTIC_COLORS } from "../../../lib/theme-gradients";
import {
	useQueueCleanerConfigs,
	useToggleCleanerScheduler,
	useUpdateQueueCleanerConfig,
} from "../hooks/useQueueCleanerConfig";
import {
	MAX_ESTIMATED_MULTIPLIER,
	MAX_IMPORT_PENDING_MINS,
	MAX_INTERVAL_MINS,
	MAX_MAX_REMOVALS,
	MAX_MAX_STRIKES,
	MAX_QUEUE_AGE_MINS,
	MAX_SEEDING_TIMEOUT_HOURS,
	MAX_SLOW_GRACE_PERIOD_MINS,
	MAX_SLOW_SPEED_THRESHOLD,
	MAX_STALLED_THRESHOLD_MINS,
	MAX_STRIKE_DECAY_HOURS,
	MIN_ESTIMATED_MULTIPLIER,
	MIN_IMPORT_PENDING_MINS,
	MIN_INTERVAL_MINS,
	MIN_MAX_REMOVALS,
	MIN_MAX_STRIKES,
	MIN_QUEUE_AGE_MINS,
	MIN_SEEDING_TIMEOUT_HOURS,
	MIN_SLOW_GRACE_PERIOD_MINS,
	MIN_SLOW_SPEED_THRESHOLD,
	MIN_STALLED_THRESHOLD_MINS,
	MIN_STRIKE_DECAY_HOURS,
} from "../lib/constants";
import type {
	InstanceSummary,
	QueueCleanerConfigUpdate,
	QueueCleanerConfigWithInstance,
} from "../lib/queue-cleaner-types";
import { AutoImportSection } from "./auto-import-section";
import {
	ConfigInput,
	RuleSection,
	ToggleRow,
	ToggleSwitch,
	Tooltip,
	WhitelistEditor,
} from "./queue-cleaner-config-ui";

export const QueueCleanerConfig = () => {
	const { gradient: themeGradient } = useThemeGradient();
	const { configs, instances } = useQueueCleanerConfigs();
	const { toggleScheduler, isToggling } = useToggleCleanerScheduler();
	const { createConfig, isCreating } = useUpdateQueueCleanerConfig();

	const handleToggleScheduler = async () => {
		try {
			const result = await toggleScheduler();
			toast.success(result.running ? "Scheduler started" : "Scheduler stopped");
		} catch {
			toast.error("Failed to toggle scheduler");
		}
	};

	const handleCreateConfig = async (instanceId: string) => {
		try {
			await createConfig(instanceId);
			toast.success("Queue cleaner config created");
		} catch (error) {
			toast.error(getErrorMessage(error, "Failed to create config"));
		}
	};

	// Instances without config
	const unconfiguredInstances = instances.filter(
		(inst) => !configs.some((c) => c?.instanceId === inst.id),
	);

	return (
		<div className="flex flex-col gap-6">
			{/* Scheduler toggle */}
			<div
				className="group relative rounded-xl overflow-hidden transition-all duration-200"
				style={{
					border: `1px solid ${themeGradient.from}10`,
				}}
			>
				<div
					className="absolute inset-0 pointer-events-none"
					style={{
						background: `linear-gradient(135deg, ${themeGradient.from}04, transparent 60%)`,
					}}
				/>
				<div
					className="absolute left-0 top-0 bottom-0 w-[3px]"
					style={{
						background: `linear-gradient(180deg, ${themeGradient.from}, ${themeGradient.to}70)`,
					}}
				/>
				<div className="relative p-5 flex items-center justify-between">
					<div className="flex items-center gap-3">
						<div
							className="flex h-9 w-9 items-center justify-center rounded-lg"
							style={{
								background: `linear-gradient(135deg, ${themeGradient.from}20, ${themeGradient.to}10)`,
								border: `1px solid ${themeGradient.from}30`,
							}}
						>
							<Power className="h-4 w-4" style={{ color: themeGradient.from }} />
						</div>
						<div>
							<h3 className="font-medium text-foreground">Queue Cleaner Scheduler</h3>
							<p className="text-xs text-muted-foreground">
								Automatically runs the queue cleaner at configured intervals
							</p>
						</div>
					</div>
					<Button
						variant="secondary"
						size="sm"
						className="gap-2"
						onClick={() => void handleToggleScheduler()}
						disabled={isToggling}
					>
						{isToggling ? (
							<Loader2 className="h-4 w-4 animate-spin" />
						) : (
							<Power className="h-4 w-4" />
						)}
						Toggle
					</Button>
				</div>
			</div>

			{/* Add config for unconfigured instances */}
			{unconfiguredInstances.length > 0 && (
				<PremiumSection
					title="Add Instances"
					description="Set up queue cleaning for these instances"
					icon={Plus}
					animationDelay={0}
				>
					<div className="grid gap-3 md:grid-cols-2">
						{unconfiguredInstances.map((inst) => (
							<UnconfiguredInstanceCard
								key={inst.id}
								instance={inst}
								onAdd={() => void handleCreateConfig(inst.id)}
								isCreating={isCreating}
							/>
						))}
					</div>
				</PremiumSection>
			)}

			{/* Configured instance cards */}
			<PremiumSection
				title="Instance Configurations"
				description="Manage queue cleaner rules for each instance"
				icon={Settings}
				animationDelay={100}
			>
				{configs.filter(Boolean).length === 0 && (
					<PremiumEmptyState
						icon={Settings}
						title="No instances configured"
						description="Add instances above to start configuring the queue cleaner."
					/>
				)}

				<div className="space-y-4">
					{configs
						.filter((c): c is QueueCleanerConfigWithInstance => c !== null)
						.map((config, index) => (
							<InstanceConfigCard
								// Include updatedAt in key to force remount when config changes
								// This ensures form state syncs with latest server data
								key={`${config.instanceId}-${config.updatedAt}`}
								config={config}
								animationDelay={150 + index * 50}
							/>
						))}
				</div>
			</PremiumSection>
		</div>
	);
};

// === Unconfigured Instance Card ===

const UnconfiguredInstanceCard = ({
	instance,
	onAdd,
	isCreating,
}: {
	instance: InstanceSummary;
	onAdd: () => void;
	isCreating: boolean;
}) => {
	const [incognitoMode] = useIncognitoMode();
	const serviceGradient = getServiceGradient(instance.service);

	return (
		<div
			className="group relative rounded-xl overflow-hidden transition-all duration-200 hover:-translate-y-[1px] hover:shadow-lg hover:shadow-black/10 animate-in fade-in slide-in-from-bottom-1 duration-300"
			style={{
				border: `1px solid ${serviceGradient.from}10`,
			}}
		>
			<div
				className="absolute inset-0 pointer-events-none"
				style={{
					background: `linear-gradient(135deg, ${serviceGradient.from}04, transparent 60%)`,
				}}
			/>
			<div
				className="absolute inset-0 pointer-events-none opacity-0 group-hover:opacity-100 transition-opacity duration-200"
				style={{
					background: `radial-gradient(ellipse at top left, ${serviceGradient.from}06, transparent 50%)`,
				}}
			/>
			<div
				className="absolute left-0 top-0 bottom-0 w-[3px]"
				style={{
					background: `linear-gradient(180deg, ${serviceGradient.from}60, ${serviceGradient.to}30)`,
				}}
			/>
			<div className="relative flex items-center justify-between py-3.5 pl-5 pr-4">
				<div className="flex items-center gap-2">
					<span
						className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wider shrink-0"
						style={{
							backgroundColor: `${serviceGradient.from}12`,
							color: serviceGradient.from,
						}}
					>
						<Plus className="h-2.5 w-2.5" />
						New
					</span>
					<div>
						<div className="flex items-center gap-2">
							<span className="text-[14px] font-semibold text-foreground">
								{incognitoMode ? getLinuxInstanceName(instance.label) : instance.label}
							</span>
							<ServiceBadge service={instance.service} />
						</div>
						<p className="text-[11px] text-muted-foreground/40 mt-0.5">
							Click to enable queue cleaning
						</p>
					</div>
				</div>
				<Button
					variant="secondary"
					size="sm"
					className="gap-1.5 border-border/50 bg-card/50 text-xs opacity-0 group-hover:opacity-100 transition-opacity duration-200"
					onClick={onAdd}
					disabled={isCreating}
				>
					{isCreating ? <Loader2 className="h-3 w-3 animate-spin" /> : <Plus className="h-3 w-3" />}
					Configure
				</Button>
			</div>
		</div>
	);
};

// === Helpers ===

function extensionsToText(value: string | null | undefined): string {
	if (!value) return "";
	try {
		const parsed: unknown = JSON.parse(value);
		return Array.isArray(parsed) && parsed.every((entry) => typeof entry === "string")
			? parsed.join("\n")
			: value;
	} catch {
		return value;
	}
}

const FileExtensionAllowlistEditor = ({
	configId,
	value,
	onChange,
}: {
	configId: string;
	value: string | null | undefined;
	onChange: (value: string | null) => void;
}) => {
	const [text, setText] = useState(() => extensionsToText(value));
	const lastEmittedValue = useRef<string | null | undefined>(value);

	useEffect(() => {
		if (value !== lastEmittedValue.current) {
			setText(extensionsToText(value));
			lastEmittedValue.current = value;
		}
	}, [value]);

	return (
		<div>
			<label
				htmlFor={`allowed-file-extensions-${configId}`}
				className="mb-1.5 block text-xs font-medium text-foreground"
			>
				Allowed final extensions (one per line)
			</label>
			<textarea
				id={`allowed-file-extensions-${configId}`}
				className="min-h-[96px] w-full resize-y rounded-lg border border-border/50 bg-card/50 px-3 py-2 font-mono text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-primary/30"
				placeholder={"mkv\nmp4\nsrt\nnfo"}
				value={text}
				onChange={(event) => {
					const nextText = event.target.value;
					setText(nextText);
					const extensions = nextText
						.split("\n")
						.map((extension) => extension.trim())
						.filter(Boolean);
					const serialized = extensions.length > 0 ? JSON.stringify(extensions) : null;
					lastEmittedValue.current = serialized;
					onChange(serialized);
				}}
			/>
			<p className="mt-1 text-[10px] text-muted-foreground">
				Exact and case-insensitive; a leading dot is optional. The final suffix wins, so
				“video.mkv.exe” is an EXE. Extensionless files and dotfiles are rejected.
			</p>
		</div>
	);
};

/** Derives form state from a server config object. Used for both initialization and reset. */
function configToFormData(config: QueueCleanerConfigWithInstance): QueueCleanerConfigUpdate {
	return {
		enabled: config.enabled,
		intervalMins: config.intervalMins,
		stalledEnabled: config.stalledEnabled,
		stalledThresholdMins: config.stalledThresholdMins,
		failedEnabled: config.failedEnabled,
		slowEnabled: config.slowEnabled,
		slowSpeedThreshold: config.slowSpeedThreshold,
		slowGracePeriodMins: config.slowGracePeriodMins,
		errorPatternsEnabled: config.errorPatternsEnabled,
		errorPatterns: config.errorPatterns,
		fileExtensionAllowlistEnabled: config.fileExtensionAllowlistEnabled,
		allowedFileExtensions: config.allowedFileExtensions,
		strikeSystemEnabled: config.strikeSystemEnabled,
		maxStrikes: config.maxStrikes,
		strikeDecayHours: config.strikeDecayHours,
		quiAwareMode: config.quiAwareMode,
		lastSeedProtection: config.lastSeedProtection,
		seedingTimeoutEnabled: config.seedingTimeoutEnabled,
		seedingTimeoutHours: config.seedingTimeoutHours,
		estimatedCompletionEnabled: config.estimatedCompletionEnabled,
		estimatedCompletionMultiplier: config.estimatedCompletionMultiplier,
		importPendingEnabled: config.importPendingEnabled,
		importPendingThresholdMins: config.importPendingThresholdMins,
		importBlockCleanupLevel: config.importBlockCleanupLevel ?? "safe",
		importBlockPatternMode: config.importBlockPatternMode ?? "defaults",
		importBlockPatterns: config.importBlockPatterns,
		autoImportEnabled: config.autoImportEnabled,
		autoImportMaxAttempts: config.autoImportMaxAttempts,
		autoImportCooldownMins: config.autoImportCooldownMins,
		autoImportSafeOnly: config.autoImportSafeOnly,
		autoImportCustomPatterns: config.autoImportCustomPatterns,
		autoImportNeverPatterns: config.autoImportNeverPatterns,
		skipFutureEpisodes: config.skipFutureEpisodes,
		whitelistEnabled: config.whitelistEnabled,
		whitelistPatterns: config.whitelistPatterns,
		removeFromClient: config.removeFromClient,
		addToBlocklist: config.addToBlocklist,
		searchAfterRemoval: config.searchAfterRemoval,
		changeCategoryEnabled: config.changeCategoryEnabled,
		dryRunMode: config.dryRunMode,
		maxRemovalsPerRun: config.maxRemovalsPerRun,
		minQueueAgeMins: config.minQueueAgeMins,
	};
}

// === Instance Config Card ===

const InstanceConfigCard = ({
	config,
	animationDelay,
}: {
	config: QueueCleanerConfigWithInstance;
	animationDelay: number;
}) => {
	const [incognitoMode] = useIncognitoMode();
	const { gradient: themeGradient } = useThemeGradient();
	const serviceGradient = getServiceGradient(config.service);
	const { updateConfig, deleteConfig, isUpdating, isDeleting } = useUpdateQueueCleanerConfig();

	const [formData, setFormData] = useState<QueueCleanerConfigUpdate>(() =>
		configToFormData(config),
	);
	const patternBaseline = useRef(config);
	const [isDirty, setIsDirty] = useState(false);
	const [confirmDelete, setConfirmDelete] = useState(false);

	const updateField = useCallback(
		<K extends keyof QueueCleanerConfigUpdate>(field: K, value: QueueCleanerConfigUpdate[K]) => {
			setFormData((prev) => ({ ...prev, [field]: value }));
			setIsDirty(true);
		},
		[],
	);

	const handleSave = async () => {
		try {
			// A refetch can change config while the form still holds its original values.
			const changes = { ...formData };
			if (changes.autoImportCustomPatterns === patternBaseline.current.autoImportCustomPatterns) {
				delete changes.autoImportCustomPatterns;
			}
			if (changes.autoImportNeverPatterns === patternBaseline.current.autoImportNeverPatterns) {
				delete changes.autoImportNeverPatterns;
			}
			const updatedConfig = await updateConfig(config.instanceId, changes);
			patternBaseline.current = updatedConfig;
			setFormData(configToFormData(updatedConfig));
			setIsDirty(false);
			toast.success(
				`Config updated for ${incognitoMode ? getLinuxInstanceName(config.instanceName) : config.instanceName}`,
			);
		} catch (error) {
			toast.error(getErrorMessage(error, "Failed to update config"));
		}
	};

	const handleReset = () => {
		patternBaseline.current = config;
		setFormData(configToFormData(config));
		setIsDirty(false);
	};

	const handleDelete = async () => {
		if (!confirmDelete) {
			setConfirmDelete(true);
			return;
		}
		try {
			await deleteConfig(config.instanceId);
			toast.success(
				`Config deleted for ${incognitoMode ? getLinuxInstanceName(config.instanceName) : config.instanceName}`,
			);
		} catch (error) {
			toast.error(getErrorMessage(error, "Failed to delete config"));
		} finally {
			setConfirmDelete(false);
		}
	};

	return (
		<div
			className="group/config relative rounded-xl overflow-hidden animate-in fade-in slide-in-from-bottom-2 duration-300"
			style={{
				animationDelay: `${animationDelay}ms`,
				animationFillMode: "backwards",
				border: `1px solid ${serviceGradient.from}10`,
			}}
		>
			{/* Background gradient */}
			<div
				className="absolute inset-0 pointer-events-none"
				style={{
					background: `linear-gradient(135deg, ${serviceGradient.from}03, transparent 60%)`,
				}}
			/>

			{/* Service accent bar */}
			<div
				className="absolute left-0 top-0 bottom-0 w-[3px]"
				style={{
					background: `linear-gradient(180deg, ${serviceGradient.from}, ${serviceGradient.to}70)`,
				}}
			/>

			<div className="relative p-5 space-y-6">
				{/* Header */}
				<div className="flex items-start justify-between">
					<div className="flex items-center gap-2">
						<span
							className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wider shrink-0"
							style={{
								backgroundColor: `${serviceGradient.from}12`,
								color: serviceGradient.from,
							}}
						>
							<Settings className="h-2.5 w-2.5" />
							Config
						</span>
						<div>
							<div className="flex items-center gap-2">
								<h4 className="font-semibold text-[14px] text-foreground leading-snug">
									{incognitoMode ? getLinuxInstanceName(config.instanceName) : config.instanceName}
								</h4>
								<ServiceBadge service={config.service} />
							</div>
						</div>
					</div>
					<ToggleSwitch
						checked={formData.enabled ?? false}
						onChange={(v) => updateField("enabled", v)}
						label="Enabled"
					/>
				</div>

				{/* Dry Run Mode — prominently displayed */}
				<div
					className="flex items-center justify-between rounded-xl p-3.5 transition-colors duration-200"
					style={{
						backgroundColor: formData.dryRunMode
							? SEMANTIC_COLORS.warning.bg
							: SEMANTIC_COLORS.error.bg,
						border: `1px solid ${formData.dryRunMode ? SEMANTIC_COLORS.warning.border : SEMANTIC_COLORS.error.border}`,
					}}
				>
					<div className="flex items-center gap-3">
						<div
							className="flex h-8 w-8 items-center justify-center rounded-lg shrink-0"
							style={{
								backgroundColor: formData.dryRunMode
									? "rgba(245, 158, 11, 0.15)"
									: "rgba(239, 68, 68, 0.15)",
								border: `1px solid ${formData.dryRunMode ? "rgba(245, 158, 11, 0.2)" : "rgba(239, 68, 68, 0.2)"}`,
							}}
						>
							<ShieldAlert
								className="h-4 w-4"
								style={{
									color: formData.dryRunMode
										? SEMANTIC_COLORS.warning.text
										: SEMANTIC_COLORS.error.text,
								}}
							/>
						</div>
						<div>
							<span className="text-sm font-medium text-foreground">
								{formData.dryRunMode ? "Dry Run Mode" : "Live Mode"}
							</span>
							<p className="text-[11px] text-muted-foreground/60">
								{formData.dryRunMode
									? "Preview what would be removed without actually removing"
									: "Items matching rules will be removed from the queue"}
							</p>
						</div>
					</div>
					<ToggleSwitch
						checked={formData.dryRunMode ?? true}
						onChange={(v) => updateField("dryRunMode", v)}
					/>
				</div>

				{/* Check frequency */}
				<ConfigInput
					label="Check Interval"
					description="How often to check the queue"
					value={formData.intervalMins ?? 30}
					onChange={(v) => updateField("intervalMins", v)}
					min={MIN_INTERVAL_MINS}
					max={MAX_INTERVAL_MINS}
					suffix="minutes"
				/>

				{/* Skip Future Episodes (Sonarr only) */}
				{config.service === "sonarr" && (
					<div className="space-y-1">
						<ToggleRow
							label="Skip future episodes"
							description="Exclude queue items for episodes that haven't aired yet from cleaner evaluation"
							checked={formData.skipFutureEpisodes ?? true}
							onChange={(v) => updateField("skipFutureEpisodes", v)}
						/>
						<p className="text-[10px] text-muted-foreground pl-8">
							Pre-grabbed episodes waiting for their air date won&apos;t be flagged as stalled or
							stuck
						</p>
					</div>
				)}

				{/* Rule: Whitelist */}
				<RuleSection
					icon={ShieldCheck}
					title="Whitelist / Ignore Patterns"
					description="Exclude items matching these patterns from removal"
					enabled={formData.whitelistEnabled ?? false}
					onToggle={(v) => updateField("whitelistEnabled", v)}
				>
					<WhitelistEditor
						patterns={formData.whitelistPatterns}
						onChange={(v) => updateField("whitelistPatterns", v)}
					/>
				</RuleSection>

				{/* Rule: Torrent payload file-extension allowlist */}
				<RuleSection
					icon={FileWarning}
					title="Torrent File Allowlist"
					description="Delete torrents containing any file type you did not allow"
					enabled={formData.fileExtensionAllowlistEnabled ?? false}
					onToggle={(v) => updateField("fileExtensionAllowlistEnabled", v)}
				>
					<div
						className="rounded-lg border p-3 text-xs"
						style={{
							backgroundColor: SEMANTIC_COLORS.error.bg,
							borderColor: SEMANTIC_COLORS.error.border,
						}}
					>
						<p className="font-medium" style={{ color: SEMANTIC_COLORS.error.text }}>
							Whole-torrent deletion
						</p>
						<p className="mt-1 text-muted-foreground">
							If even one file is outside this allowlist, Queue Cleaner removes the entire torrent
							and its payload data through *arr. This overrides “Remove from download client” and
							“Change category instead of delete” for that match. Dry-run, strikes, queue age,
							whitelists, filters, qui-aware mode, last-seed protection, and per-run limits still
							apply.
						</p>
					</div>
					<FileExtensionAllowlistEditor
						configId={config.id}
						value={formData.allowedFileExtensions}
						onChange={(value) => updateField("allowedFileExtensions", value)}
					/>
					<div className="rounded-lg border border-border/20 bg-card/20 p-2.5 text-[11px] text-muted-foreground">
						Requires an enabled qui instance. Every manifest entry is checked, including files set
						to “do not download.” If qui, the torrent hash, or file metadata is unavailable,
						deletion is deferred and retried later. This polling rule only covers torrents still
						visible in the *arr queue; it is not a malware scanner or pre-download block.
					</div>
				</RuleSection>

				{/* Rule: Stalled */}
				<RuleSection
					icon={Pause}
					title="Stalled Downloads"
					description="Remove downloads with no progress"
					enabled={formData.stalledEnabled ?? true}
					onToggle={(v) => updateField("stalledEnabled", v)}
				>
					<ConfigInput
						label="Stalled Threshold"
						description="Consider stalled after this many minutes"
						value={formData.stalledThresholdMins ?? 60}
						onChange={(v) => updateField("stalledThresholdMins", v)}
						min={MIN_STALLED_THRESHOLD_MINS}
						max={MAX_STALLED_THRESHOLD_MINS}
						suffix="minutes"
					/>
				</RuleSection>

				{/* Rule: Failed */}
				<RuleSection
					icon={XCircle}
					title="Failed Downloads"
					description="Remove downloads that have failed or errored"
					enabled={formData.failedEnabled ?? true}
					onToggle={(v) => updateField("failedEnabled", v)}
				/>

				{/* Rule: Strike System */}
				<RuleSection
					icon={Target}
					title="Strike System"
					description="Track warnings before removal (gradual approach)"
					enabled={formData.strikeSystemEnabled ?? false}
					onToggle={(v) => updateField("strikeSystemEnabled", v)}
				>
					<ConfigInput
						label="Max Strikes"
						description="Remove after this many consecutive strikes"
						value={formData.maxStrikes ?? 3}
						onChange={(v) => updateField("maxStrikes", v)}
						min={MIN_MAX_STRIKES}
						max={MAX_MAX_STRIKES}
						suffix="strikes"
					/>
					<ConfigInput
						label="Strike Decay"
						description="Strikes reset after this period of inactivity"
						value={formData.strikeDecayHours ?? 24}
						onChange={(v) => updateField("strikeDecayHours", v)}
						min={MIN_STRIKE_DECAY_HOURS}
						max={MAX_STRIKE_DECAY_HOURS}
						suffix="hours"
					/>
					<div className="text-[11px] text-muted-foreground/70 p-2.5 rounded-lg bg-card/20 border border-border/15">
						Items receive strikes instead of immediate removal. After reaching max strikes, they are
						removed. Strikes decay after the specified period of no new issues.
					</div>
				</RuleSection>

				{/* Rule: qui-aware mode (Phase 2.3) */}
				<RuleSection
					icon={ShieldCheck}
					title="qui-aware mode"
					description="Skip strikes when qui has paused or errored the torrent"
					enabled={formData.quiAwareMode ?? false}
					onToggle={(v) => updateField("quiAwareMode", v)}
				>
					<div className="text-[11px] text-muted-foreground/70 p-2.5 rounded-lg bg-card/20 border border-border/15">
						When a queue item’s torrent is in <span className="font-medium">paused</span> or{" "}
						<span className="font-medium">error</span> state in qui, this gate suppresses the strike
						and surfaces the item as skipped with a qui-aware reason. Useful when qui automations
						are already acting on the torrent (e.g., rule-based pause after seed goal). No-op if you
						haven’t added a qui instance.
					</div>
				</RuleSection>

				{/* Rule: Last-seed protection (Phase 2.4) */}
				<RuleSection
					icon={ShieldCheck}
					title="Last-seed protection"
					description="Skip strikes when *arr’s library still references the torrent (default on)"
					enabled={formData.lastSeedProtection ?? true}
					onToggle={(v) => updateField("lastSeedProtection", v)}
				>
					<div className="text-[11px] text-muted-foreground/70 p-2.5 rounded-lg bg-card/20 border border-border/15">
						Protects against accidentally striking a torrent that’s still backing an active *arr
						file. The gate matches a strike candidate’s info-hash against{" "}
						<span className="font-medium">LibraryCache</span> (movies/artists) and{" "}
						<span className="font-medium">EpisodeFileCache</span> (series) across all your *arr
						instances; if any row still references the hash, the strike is skipped with a last-seed
						reason. Strikes proceed normally once *arr has replaced or removed the file (e.g.
						quality upgrade). Fail-closed: if the lookup errors, candidates are protected rather
						than struck.
					</div>
				</RuleSection>

				{/* Rule: Slow */}
				<RuleSection
					icon={Snail}
					title="Slow Downloads"
					description="Remove downloads below a speed threshold"
					enabled={formData.slowEnabled ?? false}
					onToggle={(v) => updateField("slowEnabled", v)}
				>
					<ConfigInput
						label="Speed Threshold"
						description="Remove if average speed is below this"
						value={formData.slowSpeedThreshold ?? 100}
						onChange={(v) => updateField("slowSpeedThreshold", v)}
						min={MIN_SLOW_SPEED_THRESHOLD}
						max={MAX_SLOW_SPEED_THRESHOLD}
						suffix="KB/s"
					/>
					<ConfigInput
						label="Grace Period"
						description="Wait this long before checking speed"
						value={formData.slowGracePeriodMins ?? 30}
						onChange={(v) => updateField("slowGracePeriodMins", v)}
						min={MIN_SLOW_GRACE_PERIOD_MINS}
						max={MAX_SLOW_GRACE_PERIOD_MINS}
						suffix="minutes"
					/>
				</RuleSection>

				{/* Rule: Error Patterns */}
				<RuleSection
					icon={AlertTriangle}
					title="Download Errors"
					description="Remove downloads that FAILED during transfer"
					enabled={formData.errorPatternsEnabled ?? false}
					onToggle={(v) => updateField("errorPatternsEnabled", v)}
				>
					<div className="text-xs p-2.5 rounded-lg bg-red-500/10 border border-red-500/20 mb-3">
						<p className="text-muted-foreground">
							<span className="font-medium text-red-400">For broken downloads</span> — matches error
							messages like &quot;disk space&quot;, &quot;permission denied&quot;, &quot;connection
							failed&quot;.
							<span className="text-muted-foreground/70">
								{" "}
								(Different from Import Blocked which handles completed downloads that ARR won&apos;t
								import)
							</span>
						</p>
					</div>
					<div>
						<label
							htmlFor="error-patterns-textarea"
							className="text-xs font-medium text-foreground block mb-1.5"
						>
							Custom error patterns (one per line)
						</label>
						<textarea
							id="error-patterns-textarea"
							className="w-full rounded-lg border border-border/50 bg-card/50 px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-1 min-h-[80px] resize-y"
							style={{ focusRingColor: themeGradient.from } as React.CSSProperties}
							placeholder="disk space&#10;permission denied&#10;tracker error"
							value={(() => {
								try {
									return formData.errorPatterns
										? JSON.parse(formData.errorPatterns).join("\n")
										: "";
								} catch {
									return formData.errorPatterns ?? "";
								}
							})()}
							onChange={(e) => {
								const lines = e.target.value.split("\n").filter((l) => l.trim());
								updateField("errorPatterns", lines.length > 0 ? JSON.stringify(lines) : null);
							}}
						/>
						<p className="text-[10px] text-muted-foreground mt-1">
							Case-insensitive matching against download client error messages
						</p>
					</div>
				</RuleSection>

				{/* Rule: Seeding Timeout */}
				<RuleSection
					icon={Timer}
					title="Seeding Timeout"
					description="Remove completed downloads that have been seeding too long"
					enabled={formData.seedingTimeoutEnabled ?? false}
					onToggle={(v) => updateField("seedingTimeoutEnabled", v)}
				>
					<ConfigInput
						label="Timeout"
						description="Remove after seeding for this long"
						value={formData.seedingTimeoutHours ?? 72}
						onChange={(v) => updateField("seedingTimeoutHours", v)}
						min={MIN_SEEDING_TIMEOUT_HOURS}
						max={MAX_SEEDING_TIMEOUT_HOURS}
						suffix="hours"
					/>
					<div className="text-[11px] text-muted-foreground/70 p-2.5 rounded-lg bg-card/20 border border-border/15">
						Completed downloads that have been seeding longer than the timeout will be removed.
						Useful for cleaning up finished torrents.
					</div>
				</RuleSection>

				{/* Rule: Estimated Completion */}
				<RuleSection
					icon={TrendingUp}
					title="Estimated Completion Exceeded"
					description="Flag downloads that take much longer than originally estimated"
					enabled={formData.estimatedCompletionEnabled ?? false}
					onToggle={(v) => updateField("estimatedCompletionEnabled", v)}
				>
					<ConfigInput
						label="Multiplier"
						description="Flag when actual time exceeds estimated time by this factor"
						value={formData.estimatedCompletionMultiplier ?? 2.0}
						onChange={(v) => updateField("estimatedCompletionMultiplier", v)}
						min={MIN_ESTIMATED_MULTIPLIER}
						max={MAX_ESTIMATED_MULTIPLIER}
						suffix="x"
					/>
					<div className="text-[11px] text-muted-foreground/70 p-2.5 rounded-lg bg-card/20 border border-border/15">
						Uses the ETA from your download client. If a download was estimated to complete in 1
						hour but is still downloading after 2 hours (2x multiplier), it will be flagged as
						stalled.
					</div>
				</RuleSection>

				{/* Rule: Import Pending Timeout */}
				<RuleSection
					icon={Clock}
					title="Import Pending / Blocked"
					description="Handle completed downloads that ARR won't import"
					enabled={formData.importPendingEnabled ?? true}
					onToggle={(v) => updateField("importPendingEnabled", v)}
				>
					{/* Explanation */}
					<div className="text-xs p-3 rounded-lg bg-gradient-to-r from-blue-500/10 to-purple-500/10 border border-blue-500/20 space-y-2">
						<div className="flex items-center gap-2 text-foreground font-medium">
							<FileText className="h-3.5 w-3.5 text-blue-400" />
							What this handles:
						</div>
						<p className="text-muted-foreground">
							Downloads that{" "}
							<span className="text-emerald-400 font-medium">finished successfully</span> but are
							stuck because ARR won&apos;t import them — duplicates, wrong quality, sample files,
							etc.
							<span className="text-muted-foreground/70">
								{" "}
								(Different from Download Errors which handles broken/failed transfers)
							</span>
						</p>
						<div className="flex items-center gap-1.5 text-muted-foreground flex-wrap pt-1">
							<span className="px-2 py-0.5 rounded bg-emerald-500/20 border border-emerald-500/30 text-emerald-400">
								Download complete
							</span>
							<ArrowRight className="h-3 w-3 text-muted-foreground/50" />
							<span className="px-2 py-0.5 rounded bg-amber-500/20 border border-amber-500/30 text-amber-400">
								ARR blocks import
							</span>
							<ArrowRight className="h-3 w-3 text-muted-foreground/50" />
							<span className="px-2 py-0.5 rounded bg-card/50 border border-border/30">
								Wait timeout
							</span>
							<ArrowRight className="h-3 w-3 text-muted-foreground/50" />
							<span className="px-2 py-0.5 rounded bg-blue-500/20 border border-blue-500/30 text-blue-400">
								Try import?
							</span>
							<ArrowRight className="h-3 w-3 text-muted-foreground/50" />
							<span className="px-2 py-0.5 rounded bg-red-500/20 border border-red-500/30 text-red-400">
								Remove
							</span>
						</div>
					</div>

					{/* Step 1: Timeout */}
					<div className="space-y-2 pt-2">
						<div className="flex items-center gap-2">
							<span className="flex items-center justify-center h-5 w-5 rounded-full bg-blue-500/20 text-blue-400 text-[10px] font-bold">
								1
							</span>
							<span className="text-xs font-medium text-foreground">Wait Period</span>
							<Tooltip text="How long to wait before taking action. Gives time for temporary issues to resolve (e.g., files still being extracted)." />
						</div>
						<ConfigInput
							label=""
							description="Only act on items stuck for at least this long"
							value={formData.importPendingThresholdMins ?? 60}
							onChange={(v) => updateField("importPendingThresholdMins", v)}
							min={MIN_IMPORT_PENDING_MINS}
							max={MAX_IMPORT_PENDING_MINS}
							suffix="mins"
						/>
					</div>

					{/* Step 2: Pattern Matching */}
					<div className="space-y-3 pt-3 border-t border-border/30">
						<div className="flex items-center gap-2">
							<span className="flex items-center justify-center h-5 w-5 rounded-full bg-blue-500/20 text-blue-400 text-[10px] font-bold">
								2
							</span>
							<span className="text-xs font-medium text-foreground">Decide What to Clean</span>
							<Tooltip text="Controls which blocked items get removed. Items not matching the criteria are left alone." />
						</div>

						<div className="space-y-2">
							<label
								htmlFor="cleanup-aggressiveness-select"
								className="text-xs text-muted-foreground"
							>
								Cleanup Level
							</label>
							<select
								id="cleanup-aggressiveness-select"
								value={formData.importBlockCleanupLevel ?? "safe"}
								onChange={(e) =>
									updateField(
										"importBlockCleanupLevel",
										e.target.value as "safe" | "moderate" | "aggressive",
									)
								}
								className="w-full h-9 rounded-md border border-border/50 bg-card/50 px-3 text-sm text-foreground focus:border-primary/50 focus:outline-none focus:ring-1 focus:ring-primary/30"
							>
								<option value="safe">Safe - Only obvious failures</option>
								<option value="moderate">Moderate - Include items needing manual action</option>
								<option value="aggressive">Aggressive - Clean anything stuck</option>
							</select>
							<details className="text-xs text-muted-foreground group/details">
								<summary className="cursor-pointer hover:text-foreground transition-colors py-1.5 flex items-center gap-1.5">
									<Settings className="h-3 w-3" />
									What does each level clean?
								</summary>
								<div className="mt-2 p-3 rounded-lg bg-card/20 border border-border/20 space-y-2">
									<div className="flex items-start gap-2">
										<span className="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-medium bg-emerald-500/10 text-emerald-400 border border-emerald-500/15 shrink-0 mt-0.5">
											Safe
										</span>
										<span className="text-[11px]">
											Duplicates, already exists, quality rejected, sample files, no video files
										</span>
									</div>
									<div className="flex items-start gap-2">
										<span className="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-medium bg-amber-500/10 text-amber-400 border border-amber-500/15 shrink-0 mt-0.5">
											Moderate
										</span>
										<span className="text-[11px]">
											+ manual import required, missing expected files
										</span>
									</div>
									<div className="flex items-start gap-2">
										<span className="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-medium bg-red-500/10 text-red-400 border border-red-500/15 shrink-0 mt-0.5">
											Aggressive
										</span>
										<span className="text-[11px]">+ password protected, unpack/RAR issues</span>
									</div>
								</div>
							</details>
						</div>

						{/* Advanced: Pattern Mode */}
						<details className="text-xs">
							<summary className="cursor-pointer text-muted-foreground hover:text-foreground transition-colors py-1 flex items-center gap-1">
								<Settings className="h-3 w-3" />
								Advanced: Custom pattern rules
							</summary>
							<div className="mt-2 space-y-2 p-2.5 rounded-md bg-card/30 border border-border/30">
								<select
									id="pattern-matching-mode-select"
									value={formData.importBlockPatternMode ?? "defaults"}
									onChange={(e) =>
										updateField(
											"importBlockPatternMode",
											e.target.value as "defaults" | "include" | "exclude",
										)
									}
									className="w-full h-8 rounded-md border border-border/50 bg-card/50 px-2 text-xs text-foreground focus:border-primary/50 focus:outline-none focus:ring-1 focus:ring-primary/30"
								>
									<option value="defaults">Use cleanup level defaults</option>
									<option value="include">Custom: Only clean items matching my patterns</option>
									<option value="exclude">Custom: Protect items matching my patterns</option>
								</select>

								{(formData.importBlockPatternMode === "include" ||
									formData.importBlockPatternMode === "exclude") && (
									<div className="space-y-1.5 pt-2">
										<label
											htmlFor="import-block-patterns-textarea"
											className="text-muted-foreground"
										>
											{formData.importBlockPatternMode === "include"
												? "Only clean items with these status messages:"
												: "Never clean items with these status messages:"}
										</label>
										<textarea
											id="import-block-patterns-textarea"
											value={(() => {
												try {
													const patterns = formData.importBlockPatterns
														? JSON.parse(formData.importBlockPatterns)
														: [];
													return Array.isArray(patterns) ? patterns.join("\n") : "";
												} catch {
													return "";
												}
											})()}
											onChange={(e) => {
												const lines = e.target.value.split("\n").filter((l) => l.trim());
												updateField(
													"importBlockPatterns",
													lines.length > 0 ? JSON.stringify(lines) : null,
												);
											}}
											placeholder={
												formData.importBlockPatternMode === "include"
													? "quality not wanted\nalready exists\nduplicate"
													: "unpacking\nextracting"
											}
											rows={3}
											className="w-full rounded-md border border-border/50 bg-card/50 px-2 py-1.5 text-xs text-foreground placeholder:text-muted-foreground/50 focus:border-primary/50 focus:outline-none focus:ring-1 focus:ring-primary/30 resize-none font-mono"
										/>
										<p className="text-[10px] text-muted-foreground/70">
											One pattern per line, case-insensitive.
										</p>
									</div>
								)}
							</div>
						</details>
					</div>

					{/* Step 3: Auto-Import (Optional) */}
					<div className="space-y-2 pt-3 border-t border-border/30">
						<div className="flex items-center gap-2">
							<span className="flex items-center justify-center h-5 w-5 rounded-full bg-amber-500/20 text-amber-400 text-[10px] font-bold">
								3
							</span>
							<span className="text-xs font-medium text-foreground">
								Before Removing: Try Import?
							</span>
							<span className="text-[10px] px-1.5 py-0.5 rounded bg-amber-500/20 text-amber-400 border border-amber-500/30">
								Optional
							</span>
						</div>
						<p className="text-[11px] text-muted-foreground pl-7">
							When enabled, attempts to import stuck downloads via ARR&apos;s API before removing
							them. If import succeeds, the item is saved. If it fails, removal continues as normal.
						</p>
					</div>

					{/* Auto-Import Sub-Feature */}
					<AutoImportSection formData={formData} updateField={updateField} />
				</RuleSection>

				{/* Removal Options */}
				<div className="space-y-3 pt-4 border-t border-border/20">
					<div className="flex items-center gap-2">
						<div
							className="flex h-6 w-6 items-center justify-center rounded-md"
							style={{
								backgroundColor: `${serviceGradient.from}10`,
								border: `1px solid ${serviceGradient.from}15`,
							}}
						>
							<Trash2 className="h-3 w-3" style={{ color: serviceGradient.from }} />
						</div>
						<h5 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
							Removal Options
						</h5>
					</div>
					<ToggleRow
						label="Remove from download client"
						description="Also remove the download from qBittorrent/SABnzbd etc."
						checked={formData.removeFromClient ?? false}
						onChange={(v) => updateField("removeFromClient", v)}
					/>
					<ToggleRow
						label="Add to blocklist"
						description="Prevent re-downloading the same release"
						checked={formData.addToBlocklist ?? true}
						onChange={(v) => updateField("addToBlocklist", v)}
					/>
					<ToggleRow
						label="Search for replacement"
						description="Trigger a new search after removal"
						checked={formData.searchAfterRemoval ?? false}
						onChange={(v) => updateField("searchAfterRemoval", v)}
					/>

					{/* Change Category - Torrent only */}
					<div className="pt-2 border-t border-border/20">
						<ToggleRow
							label="Change category instead of delete"
							description="Move torrents to Post-Import Category (set in Sonarr/Radarr download client settings)"
							checked={formData.changeCategoryEnabled ?? false}
							onChange={(v) => updateField("changeCategoryEnabled", v)}
						/>
					</div>
				</div>

				{/* Safety Settings */}
				<div className="space-y-3 pt-4 border-t border-border/20">
					<div className="flex items-center gap-2">
						<div
							className="flex h-6 w-6 items-center justify-center rounded-md"
							style={{
								backgroundColor: `${serviceGradient.from}10`,
								border: `1px solid ${serviceGradient.from}15`,
							}}
						>
							<ShieldCheck className="h-3 w-3" style={{ color: serviceGradient.from }} />
						</div>
						<h5 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
							Safety Limits
						</h5>
					</div>
					<ConfigInput
						label="Max Removals Per Run"
						description="Cap the number of items removed in a single run"
						value={formData.maxRemovalsPerRun ?? 10}
						onChange={(v) => updateField("maxRemovalsPerRun", v)}
						min={MIN_MAX_REMOVALS}
						max={MAX_MAX_REMOVALS}
						suffix="items"
					/>
					<ConfigInput
						label="Min Queue Age"
						description="Only consider items older than this"
						value={formData.minQueueAgeMins ?? 5}
						onChange={(v) => updateField("minQueueAgeMins", v)}
						min={MIN_QUEUE_AGE_MINS}
						max={MAX_QUEUE_AGE_MINS}
						suffix="minutes"
					/>
				</div>

				{/* Save/Reset/Delete buttons */}
				<div className="flex justify-between gap-2 pt-4 border-t border-border/20">
					<Button
						variant="secondary"
						size="sm"
						className="gap-1.5"
						onClick={() => void handleDelete()}
						onBlur={() => setConfirmDelete(false)}
						disabled={isDeleting}
						style={{
							borderColor: confirmDelete ? `${SEMANTIC_COLORS.error.border}` : undefined,
							color: confirmDelete ? SEMANTIC_COLORS.error.text : undefined,
						}}
					>
						{isDeleting ? (
							<Loader2 className="h-3.5 w-3.5 animate-spin" />
						) : (
							<Trash2 className="h-3.5 w-3.5" />
						)}
						{confirmDelete ? "Confirm Delete?" : "Delete"}
					</Button>
					<div className="flex gap-2">
						<Button
							variant="secondary"
							size="sm"
							className="gap-1.5"
							onClick={handleReset}
							disabled={!isDirty}
						>
							<RotateCcw className="h-3.5 w-3.5" />
							Reset
						</Button>
						<Button
							variant="secondary"
							size="sm"
							className="gap-1.5"
							onClick={() => void handleSave()}
							disabled={!isDirty || isUpdating}
							style={{
								borderColor: isDirty ? `${themeGradient.from}40` : undefined,
								color: isDirty ? themeGradient.from : undefined,
							}}
						>
							{isUpdating ? (
								<Loader2 className="h-3.5 w-3.5 animate-spin" />
							) : (
								<Save className="h-3.5 w-3.5" />
							)}
							Save
						</Button>
					</div>
				</div>
			</div>
		</div>
	);
};
