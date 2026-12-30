"use client";

import type {
	CleanupAuditEventResponse,
	CleanupAuditTimelineResponse,
	CleanupExplainResponse,
	CleanupPreviewItem,
	CleanupPreviewResponse,
	CleanupRuleResponse,
	CreateCleanupRule,
} from "@arr/shared";
import {
	AlertTriangle,
	BarChart3,
	Check,
	CheckCircle2,
	ChevronDown,
	ChevronLeft,
	ChevronRight,
	ChevronUp,
	Eraser,
	Eye,
	Film,
	HelpCircle,
	ListChecks,
	Loader2,
	Pencil,
	Play,
	Plus,
	RefreshCw,
	ScrollText,
	Settings2,
	Shield,
	Tv,
	X,
} from "lucide-react";
import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
	GradientButton,
	PremiumPageHeader,
	PremiumPageLoading,
	PremiumProgress,
	PremiumSection,
	type PremiumTab,
	PremiumTabs,
	StatusBadge,
} from "@/components/layout";
import { ToggleRow } from "@/components/layout/config-primitives";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { useThemeGradient } from "@/hooks/useThemeGradient";
import { getErrorMessage } from "@/lib/error-utils";
import {
	anonymizeCleanupError,
	getIncognitoCleanupReason,
	getIncognitoCleanupRuleName,
	getLinuxInstanceName,
	getLinuxIsoName,
	useIncognitoMode,
} from "@/lib/incognito";
import { INPUT_BASE_CLASSES } from "@/lib/theme-input-styles";
import {
	useApproveCleanupItem,
	useBulkCleanupAction,
	useCleanupActivity,
	useCleanupActivityEvents,
	useCleanupApprovalQueue,
	useCleanupConfig,
	useCleanupExecute,
	useCleanupExplain,
	useCleanupFieldOptions,
	useCleanupLogs,
	useCleanupPreview,
	useCleanupStatistics,
	useCreateCleanupRule,
	useDeleteCleanupRule,
	useRejectCleanupItem,
	useReorderCleanupRules,
	useRetryCleanupItem,
	useUpdateCleanupConfig,
	useUpdateCleanupRule,
} from "../../../hooks/api/useLibraryCleanup";
import { useServicesQuery } from "../../../hooks/api/useServicesQuery";
import { CleanupRuleDialog } from "./cleanup-rule-dialog";
import { CleanupRuleTemplates } from "./cleanup-rule-templates";
import { QuiStatusBadge } from "./qui-status-badge";

type Tab = "config" | "approvals" | "logs" | "statistics";

const tabConfig: PremiumTab[] = [
	{ id: "config", label: "Rules & Config", icon: Settings2 },
	{ id: "approvals", label: "Approval Queue", icon: ListChecks },
	{ id: "logs", label: "Activity Log", icon: ScrollText },
	{ id: "statistics", label: "Statistics", icon: BarChart3 },
];

interface ExplainTarget {
	instanceId: string;
	arrItemId: number;
	arrEpisodeId?: number;
	title: string;
}

interface EpisodeDisplayFields {
	targetScope?: "series" | "episode";
	arrEpisodeId?: number;
	seasonNumber?: number | null;
	episodeNumber?: number | null;
	episodeTitle?: string | null;
}

function formatEpisodeIdentifier(item: EpisodeDisplayFields): string | null {
	if (
		item.targetScope !== "episode" ||
		item.seasonNumber === null ||
		item.seasonNumber === undefined ||
		item.episodeNumber === null ||
		item.episodeNumber === undefined
	) {
		return null;
	}
	return `S${String(item.seasonNumber).padStart(2, "0")}E${String(item.episodeNumber).padStart(2, "0")}`;
}

function EpisodeIdentity({
	item,
	incognitoMode,
}: {
	item: EpisodeDisplayFields;
	incognitoMode: boolean;
}) {
	const identifier = formatEpisodeIdentifier(item);
	if (!identifier) return null;

	return (
		<p className="mt-1 flex items-center gap-1.5 text-xs text-muted-foreground">
			<span className="rounded border border-border/50 bg-muted/40 px-1.5 py-0.5 font-mono font-medium text-foreground">
				{identifier}
			</span>
			{item.episodeTitle && (
				<span className="truncate">
					{incognitoMode ? getLinuxIsoName(item.episodeTitle) : item.episodeTitle}
				</span>
			)}
		</p>
	);
}

export function LibraryCleanupClient() {
	const { gradient } = useThemeGradient();
	const [activeTab, setActiveTab] = useState<Tab>("config");
	const {
		data: config,
		isLoading,
		isError: isConfigError,
		isFetching: isConfigFetching,
		errorUpdatedAt: configErrorUpdatedAt,
		refetch: refetchConfig,
	} = useCleanupConfig();
	const updateConfig = useUpdateCleanupConfig();
	const preview = useCleanupPreview();
	const execute = useCleanupExecute();

	// Explain state — shared across tabs (preview + approvals)
	const [explainTarget, setExplainTarget] = useState<ExplainTarget | null>(null);
	const explain = useCleanupExplain();

	// Keep the unavailable state and disabled Retry visible during a cold retry.
	const isConfigUnavailable = isConfigError || (!config && configErrorUpdatedAt > 0);
	if (isLoading && !isConfigUnavailable) return <PremiumPageLoading showHeader cardCount={3} />;

	return (
		<>
			<PremiumPageHeader
				label="Library Management"
				labelIcon={Eraser}
				title="Library Cleanup"
				gradientTitle
				description="Automatically clean up your library based on configurable rules"
			/>

			<PremiumTabs
				tabs={tabConfig}
				activeTab={activeTab}
				onTabChange={(id) => setActiveTab(id as Tab)}
			/>

			<div className="mt-6 space-y-6">
				{activeTab === "config" && isConfigUnavailable && (
					<div
						role="alert"
						className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-4 text-sm"
					>
						<p>
							{config
								? "Failed to refresh configuration. Showing last-known settings; they may be stale."
								: "Configuration is unavailable. Please try again."}
						</p>
						<button
							type="button"
							onClick={() => void refetchConfig()}
							disabled={isConfigFetching}
							className="mt-2 inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium bg-primary/20 text-primary hover:bg-primary/30 disabled:opacity-50"
						>
							<RefreshCw className="h-3 w-3" />
							Retry
						</button>
					</div>
				)}
				{activeTab === "config" && config && (
					<ConfigTab
						config={config}
						gradient={gradient}
						onUpdateConfig={(data) => updateConfig.mutate(data)}
						onPreview={() => preview.mutate(undefined)}
						onExecute={() => execute.mutate(undefined, { onSettled: () => preview.reset() })}
						previewData={preview.data}
						isPreviewLoading={preview.isPending}
						isExecuting={execute.isPending}
						executeResult={execute.data}
						previewError={preview.error}
						executeError={execute.error}
						onExplain={(target) => {
							setExplainTarget(target);
							explain.mutate({
								instanceId: target.instanceId,
								arrItemId: target.arrItemId,
								arrEpisodeId: target.arrEpisodeId,
							});
						}}
					/>
				)}

				{activeTab === "approvals" && (
					<ApprovalsTab
						onExplain={(target) => {
							setExplainTarget(target);
							explain.mutate({
								instanceId: target.instanceId,
								arrItemId: target.arrItemId,
								arrEpisodeId: target.arrEpisodeId,
							});
						}}
					/>
				)}
				{activeTab === "logs" && <LogsTab />}
				{activeTab === "statistics" && <StatisticsTab />}
			</div>

			{/* Explain Dialog — shared across tabs */}
			<ExplainDialog
				target={explainTarget}
				data={explain.data ?? null}
				isPending={explain.isPending}
				onClose={() => setExplainTarget(null)}
			/>
		</>
	);
}

// ============================================================================
// Staleness Score Helpers
// ============================================================================

function extractStalenessScore(reason: string): number | null {
	const match = reason.match(/^Staleness score ([\d.]+)\s*>/);
	return match ? Number(match[1]) : null;
}

function stalenessVariant(score: number): "success" | "warning" | "danger" {
	if (score < 30) return "success";
	if (score <= 70) return "warning";
	return "danger";
}

function isPreviewRetryAttempt(item: CleanupPreviewItem): boolean {
	return (
		item.isRetryAttempt === true ||
		(item.selectionStatus === "selected" &&
			item.action === "skipped" &&
			Boolean(item.plannedAction))
	);
}

function previewItemBadgeLabel(item: CleanupPreviewItem): string {
	if (item.selectionStatus === "blocked") return "Safety-blocked";
	if (item.selectionStatus === "deferred") return "Deferred";
	if (item.selectionStatus === "in_flight") return "In flight";
	if (isPreviewRetryAttempt(item)) return "Retry attempt";
	if (item.action === "unmonitor") return "Unmonitor";
	if (item.action === "skipped") return "Deferred";
	return "Delete Files";
}

function previewItemBadgeStatus(item: CleanupPreviewItem): "warning" | "info" {
	if (
		item.selectionStatus === "blocked" ||
		item.selectionStatus === "deferred" ||
		item.action === "unmonitor"
	) {
		return "warning";
	}
	return "info";
}

// ============================================================================
// Config Tab
// ============================================================================

function ConfigTab({
	config,
	gradient,
	onUpdateConfig,
	onPreview,
	onExecute,
	previewData,
	isPreviewLoading,
	isExecuting,
	executeResult,
	previewError,
	executeError,
	onExplain,
}: {
	config: NonNullable<ReturnType<typeof useCleanupConfig>["data"]>;
	gradient: { from: string; fromLight: string };
	onUpdateConfig: (data: Record<string, unknown>) => void;
	onPreview: () => void;
	onExecute: () => void;
	previewData?: CleanupPreviewResponse;
	isPreviewLoading: boolean;
	isExecuting: boolean;
	executeResult?: {
		itemsRemoved: number;
		itemsFlagged: number;
		itemsUnmonitored?: number;
		itemsFilesDeleted?: number;
		itemsSkipped?: number;
		status: string;
		warnings?: string[];
	};
	previewError?: Error | null;
	executeError?: Error | null;
	onExplain: (target: ExplainTarget) => void;
}) {
	const [incognitoMode] = useIncognitoMode();
	const createRule = useCreateCleanupRule();
	const updateRule = useUpdateCleanupRule();
	const deleteRule = useDeleteCleanupRule();
	const reorderRules = useReorderCleanupRules();
	const { data: fieldOptions } = useCleanupFieldOptions();
	const { data: allServices } = useServicesQuery();
	const hasSeerr = useMemo(
		() => (allServices ?? []).some((s) => s.service === "seerr"),
		[allServices],
	);

	const [dialogOpen, setDialogOpen] = useState(false);
	const [editingRule, setEditingRule] = useState<CleanupRuleResponse | null>(null);
	const [templateData, setTemplateData] = useState<CreateCleanupRule | null>(null);
	const [confirmRunOpen, setConfirmRunOpen] = useState(false);
	const [deleteTarget, setDeleteTarget] = useState<string | null>(null);

	// Local state for numeric inputs (onBlur commit pattern — F7)
	const [localInterval, setLocalInterval] = useState(String(config.intervalHours));
	const [localMaxRemovals, setLocalMaxRemovals] = useState(String(config.maxRemovalsPerRun ?? 50));
	// Issue #474: rejection-memory mode + days. Encoding lives in
	// `config.rejectionMemoryDays`: 0=off, N>0=days, null=forever. UI splits
	// into a mode selector + a conditional days input.
	const initialRejectionMode: "off" | "days" | "forever" =
		config.rejectionMemoryDays === null
			? "forever"
			: config.rejectionMemoryDays === 0
				? "off"
				: "days";
	const [localRejectionMode, setLocalRejectionMode] = useState<"off" | "days" | "forever">(
		initialRejectionMode,
	);
	const [localRejectionDays, setLocalRejectionDays] = useState(
		String(
			config.rejectionMemoryDays && config.rejectionMemoryDays > 0
				? config.rejectionMemoryDays
				: 30,
		),
	);
	useEffect(() => {
		setLocalInterval(String(config.intervalHours));
	}, [config.intervalHours]);
	useEffect(() => {
		setLocalMaxRemovals(String(config.maxRemovalsPerRun ?? 50));
	}, [config.maxRemovalsPerRun]);
	useEffect(() => {
		setLocalRejectionMode(
			config.rejectionMemoryDays === null
				? "forever"
				: config.rejectionMemoryDays === 0
					? "off"
					: "days",
		);
		if (config.rejectionMemoryDays && config.rejectionMemoryDays > 0) {
			setLocalRejectionDays(String(config.rejectionMemoryDays));
		}
	}, [config.rejectionMemoryDays]);

	const actionCounts = useMemo(() => {
		if (!previewData?.items) return null;
		const counts = {
			delete: 0,
			unmonitor: 0,
			delete_files: 0,
			blocked: 0,
			deferred: 0,
			inFlight: 0,
			retryAttempts: 0,
		};
		for (const item of previewData.items) {
			if (item.selectionStatus === "blocked") {
				counts.blocked++;
				continue;
			}
			if (item.selectionStatus === "deferred") {
				counts.deferred++;
				continue;
			}
			if (item.selectionStatus === "in_flight") {
				counts.inFlight++;
				continue;
			}
			if (item.selectionStatus === "selected" && isPreviewRetryAttempt(item)) {
				counts.retryAttempts++;
				continue;
			}
			const action = item.action ?? "delete";
			if (action === "unmonitor") counts.unmonitor++;
			else if (action === "delete_files") counts.delete_files++;
			else if (action === "skipped") counts.deferred++;
			else counts.delete++;
		}
		return counts;
	}, [previewData]);
	const actionBadgeQualifier = previewData?.display?.hidden ? " (shown items)" : "";

	const handleCreate = () => {
		setEditingRule(null);
		setTemplateData(null);
		setDialogOpen(true);
	};

	const handleSelectTemplate = (rule: CreateCleanupRule) => {
		setEditingRule(null);
		setTemplateData(rule);
		setDialogOpen(true);
	};

	const handleEdit = (rule: CleanupRuleResponse) => {
		setEditingRule(rule);
		setTemplateData(null);
		setDialogOpen(true);
	};

	const handleMoveRule = (index: number, direction: "up" | "down") => {
		if (!config) return;
		const ids = config.rules.map((r) => r.id);
		const target = direction === "up" ? index - 1 : index + 1;
		if (target < 0 || target >= ids.length) return;
		[ids[index], ids[target]] = [ids[target]!, ids[index]!];
		reorderRules.mutate(ids);
	};

	const handleSave = (data: CreateCleanupRule) => {
		if (editingRule) {
			updateRule.mutate({ id: editingRule.id, data }, { onSuccess: () => setDialogOpen(false) });
		} else {
			createRule.mutate(data, {
				onSuccess: () => setDialogOpen(false),
			});
		}
	};

	return (
		<div className="space-y-6">
			{/* Global settings */}
			<div
				className="relative rounded-xl overflow-hidden"
				style={{ border: `1px solid ${gradient.from}10` }}
			>
				<div
					className="absolute inset-0 pointer-events-none"
					style={{ background: `linear-gradient(135deg, ${gradient.from}04, transparent 60%)` }}
				/>
				<div
					className="absolute left-0 top-0 bottom-0 w-[3px]"
					style={{ background: `linear-gradient(180deg, ${gradient.from}, ${gradient.fromLight})` }}
				/>
				<div className="relative p-5">
					<div className="flex items-center gap-2 mb-4">
						<span
							className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wider"
							style={{ backgroundColor: `${gradient.from}12`, color: gradient.from }}
						>
							<Settings2 className="h-2.5 w-2.5" />
							Settings
						</span>
					</div>
					<div className="space-y-3">
						<ToggleRow
							label="Enabled"
							description="Enable automated library cleanup"
							checked={config.enabled}
							onChange={(v) => onUpdateConfig({ enabled: v })}
						/>
						<ToggleRow
							label="Dry Run Mode"
							description="Preview changes without removing anything"
							checked={config.dryRunMode}
							onChange={(v) => onUpdateConfig({ dryRunMode: v })}
						/>
						<ToggleRow
							label="Require Approval"
							description="Items must be approved before removal"
							checked={config.requireApproval}
							onChange={(v) => onUpdateConfig({ requireApproval: v })}
						/>
						<ToggleRow
							label="Respect qui Seeding"
							description="Skip items currently seeding via qui (honors private-tracker ratio obligations). No-op without a qui instance configured."
							checked={config.respectQuiSeeding ?? false}
							onChange={(v) => onUpdateConfig({ respectQuiSeeding: v })}
						/>
					</div>
					<div className="grid gap-4 sm:grid-cols-2 mt-4">
						<label className="block">
							<span className="text-xs text-muted-foreground block mb-1">Interval (hours)</span>
							<input
								type="number"
								value={localInterval}
								onChange={(e) => setLocalInterval(e.target.value)}
								onBlur={() => {
									const v = Number(localInterval);
									if (!Number.isNaN(v) && v >= 1 && v <= 168 && v !== config.intervalHours) {
										onUpdateConfig({ intervalHours: v });
									} else {
										setLocalInterval(String(config.intervalHours));
									}
								}}
								min={1}
								max={168}
								className={`${INPUT_BASE_CLASSES.input} py-1.5`}
							/>
						</label>
						<label className="block">
							<span className="text-xs text-muted-foreground block mb-1">Max Removals / Run</span>
							<input
								type="number"
								value={localMaxRemovals}
								onChange={(e) => setLocalMaxRemovals(e.target.value)}
								onBlur={() => {
									const v = Number(localMaxRemovals);
									if (
										!Number.isNaN(v) &&
										v >= 1 &&
										v <= 100 &&
										v !== (config.maxRemovalsPerRun ?? 50)
									) {
										onUpdateConfig({ maxRemovalsPerRun: v });
									} else {
										setLocalMaxRemovals(String(config.maxRemovalsPerRun ?? 50));
									}
								}}
								min={1}
								max={100}
								className={`${INPUT_BASE_CLASSES.input} py-1.5`}
							/>
						</label>
					</div>

					{/* Issue #474: Rejection memory — control how long rejected proposals are suppressed */}
					<div className="grid gap-4 sm:grid-cols-2 mt-4">
						<label className="block">
							<span className="text-xs text-muted-foreground block mb-1">Rejection memory</span>
							<select
								value={localRejectionMode}
								onChange={(e) => {
									const mode = e.target.value as "off" | "days" | "forever";
									setLocalRejectionMode(mode);
									if (mode === "off") {
										onUpdateConfig({ rejectionMemoryDays: 0 });
									} else if (mode === "forever") {
										onUpdateConfig({ rejectionMemoryDays: null });
									} else {
										const v = Number(localRejectionDays);
										onUpdateConfig({
											rejectionMemoryDays: Number.isFinite(v) && v > 0 ? v : 30,
										});
									}
								}}
								className={`${INPUT_BASE_CLASSES.input} py-1.5`}
							>
								<option value="off">Off — re-propose rejected items</option>
								<option value="days">Remember for N days</option>
								<option value="forever">Remember forever</option>
							</select>
							<span className="text-[11px] text-muted-foreground block mt-1">
								Once you reject a cleanup proposal, suppress it from re-proposal here (issue #474).
							</span>
						</label>
						{localRejectionMode === "days" && (
							<label className="block">
								<span className="text-xs text-muted-foreground block mb-1">Days to remember</span>
								<input
									type="number"
									value={localRejectionDays}
									onChange={(e) => setLocalRejectionDays(e.target.value)}
									onBlur={() => {
										const v = Number(localRejectionDays);
										if (Number.isFinite(v) && v >= 1 && v <= 36500) {
											onUpdateConfig({ rejectionMemoryDays: v });
										} else {
											const fallback =
												config.rejectionMemoryDays && config.rejectionMemoryDays > 0
													? config.rejectionMemoryDays
													: 30;
											setLocalRejectionDays(String(fallback));
										}
									}}
									min={1}
									max={36500}
									className={`${INPUT_BASE_CLASSES.input} py-1.5`}
								/>
							</label>
						)}
					</div>

					{config.dryRunMode && (
						<div className="mt-3 rounded-lg bg-amber-500/10 border border-amber-500/20 px-3 py-2 text-xs text-amber-400">
							Dry run mode is active. No items will be removed.
						</div>
					)}
				</div>
			</div>

			{/* Actions */}
			<div className="flex items-center gap-3">
				<GradientButton onClick={onPreview} disabled={isPreviewLoading}>
					{isPreviewLoading ? (
						<Loader2 className="mr-2 h-4 w-4 animate-spin" />
					) : (
						<Eye className="mr-2 h-4 w-4" />
					)}
					Preview
				</GradientButton>
				<GradientButton
					variant="secondary"
					onClick={() => setConfirmRunOpen(true)}
					disabled={isExecuting || !config.enabled}
				>
					{isExecuting ? (
						<Loader2 className="mr-2 h-4 w-4 animate-spin" />
					) : (
						<Play className="mr-2 h-4 w-4" />
					)}
					Run Now
				</GradientButton>

				{/* Confirmation dialog for destructive cleanup execution */}
				<Dialog open={confirmRunOpen} onOpenChange={setConfirmRunOpen}>
					<DialogContent className="max-w-md">
						<DialogHeader>
							<DialogTitle>Run Library Cleanup?</DialogTitle>
							<DialogDescription>
								This will evaluate your library against all enabled rules and{" "}
								{config.dryRunMode
									? "flag matching items (dry run mode — nothing will be removed)."
									: config.requireApproval
										? "queue matching items for approval."
										: "remove or unmonitor matching items. This action cannot be undone."}
							</DialogDescription>
						</DialogHeader>
						<DialogFooter>
							<GradientButton variant="secondary" onClick={() => setConfirmRunOpen(false)}>
								Cancel
							</GradientButton>
							<GradientButton
								onClick={() => {
									setConfirmRunOpen(false);
									onExecute();
								}}
							>
								{config.dryRunMode
									? "Run Preview"
									: config.requireApproval
										? "Run & Queue"
										: "Run & Execute"}
							</GradientButton>
						</DialogFooter>
					</DialogContent>
				</Dialog>

				{executeResult && (
					<span className="text-sm text-muted-foreground">
						{`Status: ${executeResult.status}. ${executeResult.itemsFlagged} flagged, ${executeResult.itemsRemoved} removed${executeResult.itemsUnmonitored ? `, ${executeResult.itemsUnmonitored} unmonitored` : ""}${executeResult.itemsFilesDeleted ? `, ${executeResult.itemsFilesDeleted} files deleted` : ""}${executeResult.itemsSkipped ? `, ${executeResult.itemsSkipped} skipped` : ""}`}
					</span>
				)}
			</div>

			{/* Mutation errors */}
			{previewError && (
				<div className="rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-sm text-red-400">
					Preview failed: {previewError.message}
				</div>
			)}
			{executeError && (
				<div className="rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-sm text-red-400">
					Execution failed: {executeError.message}
				</div>
			)}
			{executeResult?.warnings?.map((warning) => (
				<div
					key={warning}
					className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-sm text-amber-400"
				>
					{warning}
				</div>
			))}

			{/* Preview results */}
			{previewData && (
				<div
					className="relative rounded-xl overflow-hidden"
					style={{ border: `1px solid ${gradient.from}10` }}
				>
					<div
						className="absolute inset-0 pointer-events-none"
						style={{ background: `linear-gradient(135deg, ${gradient.from}04, transparent 60%)` }}
					/>
					<div
						className="absolute left-0 top-0 bottom-0 w-[3px]"
						style={{
							background: `linear-gradient(180deg, ${gradient.from}, ${gradient.fromLight})`,
						}}
					/>
					<div className="relative p-5">
						<h4 className="text-h4 mb-3">
							Preview Results ({previewData.totalFlagged} of {previewData.totalEvaluated} rule
							matches
							{previewData.pendingRetryCount === null
								? " · retry count unavailable"
								: previewData.pendingRetryCount
									? ` · ${previewData.pendingRetryCount} ${
											previewData.pendingRetryCount === 1 ? "retry" : "retries"
										} pending`
									: ""}
							)
						</h4>
						<p className="mb-3 text-sm text-muted-foreground">Based on current rules and state.</p>
						{previewData.selectionCountsComplete === false ||
						previewData.selection?.retryState === "unavailable" ? (
							<p className="mb-3 text-sm text-muted-foreground">
								Next run cannot be determined: durable retry state is unavailable.{" "}
								<span className="font-medium text-foreground">
									{previewData.selection?.retryStateUnavailable ?? previewData.totalFlagged} fresh{" "}
									{(previewData.selection?.retryStateUnavailable ?? previewData.totalFlagged) === 1
										? "match is"
										: "matches are"}{" "}
									deferred for safety.
								</span>
							</p>
						) : previewData.selection ? (
							<p className="mb-3 text-sm text-muted-foreground">
								Next run reserves{" "}
								<span className="font-medium text-foreground">
									{previewData.selection.selectedFresh} fresh{" "}
									{previewData.selection.selectedFresh === 1 ? "slot" : "slots"}
								</span>
								{previewData.selection.selectedRetries > 0
									? ` + ${previewData.selection.selectedRetries} retry ${
											previewData.selection.selectedRetries === 1 ? "attempt" : "attempts"
										}`
									: ""}
								.{" "}
								{previewData.selection.deferredBudget +
									previewData.selection.deferredApproval +
									previewData.selection.deferredRetryFairness +
									(previewData.selection.deferredInFlightTarget ?? 0) +
									(previewData.selection.deferredDuplicateTarget ?? 0) +
									previewData.selection.inFlight +
									previewData.selection.retryStateUnavailable}{" "}
								deferred.
								{previewData.selection.blocked > 0
									? ` Selected fresh slots include ${previewData.selection.blocked} currently safety-blocked ${
											previewData.selection.blocked === 1 ? "item" : "items"
										}.`
									: ""}
							</p>
						) : null}
						{previewData.prefetchHealth &&
							Object.entries(previewData.prefetchHealth).some(([, s]) => s === "failed") && (
								<div className="mb-3 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-400">
									<span className="font-medium">Cleanup evidence unavailable</span> for{" "}
									{Object.entries(previewData.prefetchHealth)
										.filter(([, s]) => s === "failed")
										.map(([k]) => k)
										.join(", ")}
									. Some rules may have been skipped.
								</div>
							)}
						{previewData.warnings && previewData.warnings.length > 0 && (
							<div className="mb-3 space-y-1">
								{previewData.warnings.map((w, i) => (
									<div
										key={i}
										className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-400"
									>
										{w}
									</div>
								))}
							</div>
						)}
						{actionCounts && previewData.items.length > 0 && (
							<div className="flex flex-wrap gap-2 mb-3">
								{actionCounts.delete > 0 && (
									<StatusBadge status="error">
										{actionCounts.delete} Delete{actionBadgeQualifier}
									</StatusBadge>
								)}
								{actionCounts.unmonitor > 0 && (
									<StatusBadge status="warning">
										{actionCounts.unmonitor} Unmonitor{actionBadgeQualifier}
									</StatusBadge>
								)}
								{actionCounts.delete_files > 0 && (
									<StatusBadge status="info">
										{actionCounts.delete_files} Delete Files{actionBadgeQualifier}
									</StatusBadge>
								)}
								{actionCounts.blocked > 0 && (
									<StatusBadge status="warning">
										{actionCounts.blocked} Safety-blocked{actionBadgeQualifier}
									</StatusBadge>
								)}
								{actionCounts.deferred > 0 && (
									<StatusBadge status="default">
										{actionCounts.deferred} Deferred{actionBadgeQualifier}
									</StatusBadge>
								)}
								{actionCounts.inFlight > 0 && (
									<StatusBadge status="info">
										{actionCounts.inFlight} In flight{actionBadgeQualifier}
									</StatusBadge>
								)}
								{actionCounts.retryAttempts > 0 && (
									<StatusBadge status="info">
										{actionCounts.retryAttempts} Retry{" "}
										{actionCounts.retryAttempts === 1 ? "attempt" : "attempts"}
										{actionBadgeQualifier}
									</StatusBadge>
								)}
							</div>
						)}
						{previewData.items.length === 0 ? (
							<p className="text-sm text-muted-foreground">
								No items would be flagged with current rules.
							</p>
						) : (
							<div className="max-h-80 overflow-y-auto space-y-2">
								{previewData.items.map((item, i) => {
									const score = extractStalenessScore(item.reason);
									const retryAttempt = isPreviewRetryAttempt(item);
									const episodeItem = item as typeof item & EpisodeDisplayFields;
									const ruleSummary = incognitoMode
										? `${getIncognitoCleanupRuleName()}: ${getIncognitoCleanupReason()}`
										: `${item.matchedRuleName}: ${item.reason}`;
									return (
										<div
											key={`${item.title}-${i}`}
											className="flex items-start justify-between gap-3 rounded-md bg-card/20 px-3 py-2 text-sm"
										>
											<div className="min-w-0 flex-1">
												<div className="flex items-center gap-2">
													<span className="truncate">
														{incognitoMode ? getLinuxIsoName(item.title) : item.title}
													</span>
													<QuiStatusBadge
														status={item.quiStatus}
														observedAt={item.quiStatusObservedAt}
													/>
												</div>
												<EpisodeIdentity item={episodeItem} incognitoMode={incognitoMode} />
												{(item.action === "skipped" ||
													retryAttempt ||
													item.selectionStatus === "deferred" ||
													item.selectionStatus === "in_flight" ||
													item.selectionStatus === "blocked") && (
													<p className="mt-1 text-xs text-muted-foreground">{ruleSummary}</p>
												)}
											</div>
											<div className="flex shrink-0 items-center gap-2">
												<button
													type="button"
													onClick={() =>
														onExplain({
															instanceId: item.instanceId,
															arrItemId: item.arrItemId,
															arrEpisodeId:
																episodeItem.targetScope === "episode" &&
																typeof episodeItem.arrEpisodeId === "number"
																	? episodeItem.arrEpisodeId
																	: undefined,
															title: item.title,
														})
													}
													className="rounded-md p-1 text-muted-foreground hover:text-foreground transition-colors"
													title="Explain why this item was flagged"
												>
													<HelpCircle className="h-3.5 w-3.5" />
												</button>
												{(item.action !== "delete" ||
													retryAttempt ||
													(item.selectionStatus !== undefined &&
														item.selectionStatus !== "selected")) && (
													<StatusBadge status={previewItemBadgeStatus(item)}>
														{previewItemBadgeLabel(item)}
													</StatusBadge>
												)}
												{score != null ? (
													<div className="flex items-center gap-2 min-w-[160px]">
														<PremiumProgress
															value={score}
															max={100}
															variant={stalenessVariant(score)}
															size="sm"
															className="w-20"
														/>
														<span className="text-xs text-muted-foreground whitespace-nowrap">
															{score.toFixed(0)}%
														</span>
													</div>
												) : item.action !== "skipped" ? (
													<span className="text-xs text-muted-foreground">{ruleSummary}</span>
												) : null}
											</div>
										</div>
									);
								})}
							</div>
						)}
					</div>
				</div>
			)}

			{/* Rule Templates */}
			<CleanupRuleTemplates
				hasPlex={fieldOptions?.hasPlex ?? false}
				hasJellyfin={fieldOptions?.hasJellyfin ?? false}
				hasSeerr={hasSeerr}
				hasTautulli={fieldOptions?.hasTautulli ?? false}
				onSelectTemplate={handleSelectTemplate}
			/>

			{/* Rules */}
			<div
				className="relative rounded-xl overflow-hidden"
				style={{ border: `1px solid ${gradient.from}10` }}
			>
				<div
					className="absolute inset-0 pointer-events-none"
					style={{ background: `linear-gradient(135deg, ${gradient.from}04, transparent 60%)` }}
				/>
				<div
					className="absolute left-0 top-0 bottom-0 w-[3px]"
					style={{ background: `linear-gradient(180deg, ${gradient.from}, ${gradient.fromLight})` }}
				/>
				<div className="relative p-5">
					<div className="flex items-center justify-between mb-4">
						<h3 className="text-h4">Cleanup Rules</h3>
						<GradientButton onClick={handleCreate}>
							<Plus className="mr-2 h-4 w-4" />
							Add Rule
						</GradientButton>
					</div>

					{config.rules.length === 0 ? (
						<p className="text-sm text-muted-foreground py-4 text-center">
							No rules configured. Add a rule to start cleaning up your library.
						</p>
					) : (
						<div className="space-y-2">
							{config.rules.map((rule, index) => (
								<div
									key={rule.id}
									className="flex items-center gap-3 rounded-lg border border-border/30 bg-card/20 px-4 py-3 animate-in fade-in slide-in-from-bottom-2 duration-300"
									style={{
										animationDelay: `${index * 30}ms`,
										animationFillMode: "backwards",
									}}
								>
									<div className="flex flex-col -my-1">
										<button
											type="button"
											disabled={index === 0 || reorderRules.isPending}
											onClick={() => handleMoveRule(index, "up")}
											className="p-0.5 text-muted-foreground hover:text-foreground disabled:opacity-30 disabled:cursor-default transition-colors"
											aria-label="Move rule up"
										>
											<ChevronUp className="h-3.5 w-3.5" />
										</button>
										<button
											type="button"
											disabled={index === config.rules.length - 1 || reorderRules.isPending}
											onClick={() => handleMoveRule(index, "down")}
											className="p-0.5 text-muted-foreground hover:text-foreground disabled:opacity-30 disabled:cursor-default transition-colors"
											aria-label="Move rule down"
										>
											<ChevronDown className="h-3.5 w-3.5" />
										</button>
									</div>
									<div
										className="h-2 w-2 rounded-full shrink-0"
										style={{
											backgroundColor: rule.enabled
												? gradient.from
												: "var(--color-muted-foreground)",
										}}
									/>
									<div className="flex-1 min-w-0">
										<span className="font-medium text-sm">{rule.name}</span>
										<span className="text-xs text-muted-foreground ml-2">
											{rule.expression
												? "Nested expression"
												: rule.operator
													? `${rule.operator} (${(rule.conditions as unknown[])?.length ?? 0} conditions)`
													: rule.ruleType}
										</span>
										{rule.serviceFilter && rule.serviceFilter.length > 0 && (
											<span className="text-xs text-muted-foreground ml-2">
												({rule.serviceFilter.join(", ")})
											</span>
										)}
									</div>
									{rule.retentionMode && (
										<span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2 py-0.5 text-xs font-medium text-emerald-400 border border-emerald-500/20">
											<Shield className="h-3 w-3" />
											Protection
										</span>
									)}
									<StatusBadge status={rule.targetScope === "episode" ? "info" : "default"}>
										{rule.targetScope === "episode" ? "Episode target" : "Series target"}
									</StatusBadge>
									{rule.action && rule.action !== "delete" && !rule.retentionMode && (
										<StatusBadge status={rule.action === "unmonitor" ? "warning" : "info"}>
											{rule.action === "unmonitor" ? "Unmonitor" : "Delete Files"}
										</StatusBadge>
									)}
									{rule.scanMediaServerAfterDelete &&
										!rule.retentionMode &&
										(rule.action === "delete" || rule.action === "delete_files") && (
											<StatusBadge status="info">Media scan</StatusBadge>
										)}
									<StatusBadge status={rule.enabled ? "success" : "default"}>
										{rule.enabled ? "Active" : "Off"}
									</StatusBadge>
									<button
										type="button"
										onClick={() => handleEdit(rule)}
										className="rounded-md p-1.5 text-muted-foreground hover:text-foreground transition-colors"
										aria-label={`Edit rule: ${rule.name}`}
									>
										<Pencil className="h-3.5 w-3.5" />
									</button>
									{deleteTarget === rule.id ? (
										<div className="flex items-center gap-1.5">
											<span className="text-xs text-muted-foreground">Confirm?</span>
											<button
												type="button"
												onClick={() => {
													deleteRule.mutate(rule.id);
													setDeleteTarget(null);
												}}
												className="text-xs font-medium text-red-400 hover:text-red-300 transition-colors"
											>
												Yes
											</button>
											<button
												type="button"
												onClick={() => setDeleteTarget(null)}
												className="text-xs text-muted-foreground hover:text-foreground transition-colors"
											>
												No
											</button>
										</div>
									) : (
										<button
											type="button"
											onClick={() => setDeleteTarget(rule.id)}
											className="text-xs text-muted-foreground hover:text-red-400 transition-colors"
											aria-label={`Delete rule: ${rule.name}`}
										>
											Delete
										</button>
									)}
								</div>
							))}
						</div>
					)}
				</div>
			</div>

			{/* Rule Dialog */}
			<CleanupRuleDialog
				open={dialogOpen}
				onOpenChange={setDialogOpen}
				editRule={editingRule}
				templateData={templateData}
				onSave={handleSave}
				isSaving={createRule.isPending || updateRule.isPending}
			/>
		</div>
	);
}

// ============================================================================
// Approvals Tab
// ============================================================================

function ApprovalsTab({ onExplain }: { onExplain: (target: ExplainTarget) => void }) {
	const [incognitoMode] = useIncognitoMode();
	const { gradient } = useThemeGradient();
	const [page, setPage] = useState(1);
	const [statusFilter, setStatusFilter] = useState("pending");
	const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
	const { data, isLoading, isError, refetch } = useCleanupApprovalQueue(page, 20, statusFilter);
	const approve = useApproveCleanupItem();
	const retry = useRetryCleanupItem();
	const reject = useRejectCleanupItem();
	const bulkAction = useBulkCleanupAction();
	const isActionPending =
		approve.isPending || retry.isPending || reject.isPending || bulkAction.isPending;
	const actionError = approve.error ?? retry.error ?? reject.error ?? bulkAction.error;
	const currentSelectedIds = useMemo(
		() =>
			statusFilter === "pending"
				? (data?.items.filter((item) => selectedIds.has(item.id)).map((item) => item.id) ?? [])
				: [],
		[data, selectedIds, statusFilter],
	);
	const actionWarnings = [
		...(approve.data?.warnings ?? []),
		...(retry.data?.warnings ?? []),
		...(bulkAction.data && "warnings" in bulkAction.data ? (bulkAction.data.warnings ?? []) : []),
	].filter((warning, index, warnings) => warnings.indexOf(warning) === index);

	const totalPages = data ? Math.ceil(data.total / data.pageSize) : 0;

	// Clear selection on page/filter change
	useEffect(() => {
		setSelectedIds(new Set());
	}, [page, statusFilter]);

	const toggleItem = useCallback(
		(id: string) => {
			if (isActionPending) return;
			setSelectedIds((prev) => {
				const next = new Set(prev);
				if (next.has(id)) next.delete(id);
				else next.add(id);
				return next;
			});
		},
		[isActionPending],
	);

	const toggleAll = useCallback(() => {
		if (!data || isActionPending) return;
		setSelectedIds((prev) => {
			if (data.items.every((item) => prev.has(item.id))) return new Set();
			return new Set(data.items.map((i) => i.id));
		});
	}, [data, isActionPending]);

	const handleBulkAction = useCallback(
		(action: "approved" | "rejected") => {
			if (isActionPending || currentSelectedIds.length === 0) return;
			const ids = currentSelectedIds;
			approve.reset();
			retry.reset();
			reject.reset();
			bulkAction.mutate(
				{ ids, action },
				{
					onSettled: () => setSelectedIds(new Set()),
				},
			);
		},
		[currentSelectedIds, isActionPending, approve, retry, reject, bulkAction],
	);

	const showCheckboxes = statusFilter === "pending" && data && data.items.length > 0;
	const allSelected =
		showCheckboxes && data
			? currentSelectedIds.length === data.items.length && data.items.length > 0
			: false;

	return (
		<div className="space-y-4">
			{/* Status filter + select-all */}
			<div className="flex items-center gap-3">
				<div className="flex flex-wrap items-center gap-2">
					{[
						{ value: "pending", label: "Pending" },
						{ value: "retry_pending", label: "Retry pending" },
						{ value: "retry_executing", label: "Retry running" },
						{ value: "approved", label: "Approved" },
						{ value: "rejected", label: "Rejected" },
						{ value: "expired", label: "Expired" },
					].map(({ value, label }) => (
						<button
							key={value}
							type="button"
							onClick={() => {
								setStatusFilter(value);
								setPage(1);
							}}
							aria-pressed={statusFilter === value}
							disabled={isActionPending}
							className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
								statusFilter === value
									? "bg-primary/20 text-primary border border-primary/30"
									: "bg-card/30 text-muted-foreground hover:bg-card/50 border border-border/30"
							}`}
						>
							{label}
						</button>
					))}
				</div>
				{showCheckboxes && (
					<button
						type="button"
						role="checkbox"
						aria-checked={allSelected}
						aria-label="Select all items"
						onClick={toggleAll}
						disabled={isActionPending}
						className="flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground transition-colors ml-auto"
					>
						<div
							className={`h-4 w-4 rounded border flex items-center justify-center transition-colors ${
								allSelected ? "border-primary bg-primary/20" : "border-border/50 bg-card/30"
							}`}
						>
							{allSelected && <Check className="h-3 w-3 text-primary" />}
						</div>
						Select all
					</button>
				)}
			</div>

			{/* Bulk action bar */}
			{currentSelectedIds.length > 0 && (
				<BulkActionBar
					count={currentSelectedIds.length}
					gradient={gradient}
					isPending={isActionPending}
					onApprove={() => handleBulkAction("approved")}
					onReject={() => handleBulkAction("rejected")}
				/>
			)}

			{actionError && (
				<div
					role="alert"
					className="rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-400 whitespace-pre-line"
				>
					{incognitoMode
						? anonymizeCleanupError(getErrorMessage(actionError))
						: getErrorMessage(actionError)}
				</div>
			)}
			{actionWarnings.length > 0 && (
				<div
					role="status"
					className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-400 space-y-1"
				>
					{actionWarnings.map((warning) => (
						<p key={warning}>{incognitoMode ? anonymizeCleanupError(warning) : warning}</p>
					))}
				</div>
			)}

			{isLoading ? (
				<div className="flex items-center justify-center py-12">
					<Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
				</div>
			) : isError ? (
				<div className="rounded-xl border border-border/30 bg-muted/10 p-6">
					<div className="text-center py-8">
						<AlertTriangle className="mx-auto mb-3 h-10 w-10 text-amber-400/50" />
						<p className="text-muted-foreground mb-3">
							Failed to load approval queue. Please try again.
						</p>
						<button
							type="button"
							onClick={() => refetch()}
							className="inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium bg-primary/20 text-primary hover:bg-primary/30 transition-colors"
						>
							<RefreshCw className="h-3 w-3" />
							Retry
						</button>
					</div>
				</div>
			) : !data || data.items.length === 0 ? (
				<div className="rounded-xl border border-border/30 bg-muted/10 p-6">
					<div className="text-center py-8">
						<ListChecks className="mx-auto mb-3 h-10 w-10 text-muted-foreground/50" />
						<p className="text-muted-foreground">No {statusFilter} approvals.</p>
					</div>
				</div>
			) : (
				<>
					<div className="space-y-3">
						{data.items.map((item, index) => (
							<div
								key={item.id}
								className="group relative rounded-xl overflow-hidden transition-all duration-200 hover:-translate-y-[1px] hover:shadow-lg hover:shadow-black/10 animate-in fade-in slide-in-from-bottom-1 duration-300"
								style={{
									border: `1px solid ${gradient.from}10`,
									animationDelay: `${index * 30}ms`,
									animationFillMode: "backwards",
								}}
							>
								<div
									className="absolute inset-0 pointer-events-none"
									style={{
										background: `linear-gradient(135deg, ${gradient.from}04, transparent 60%)`,
									}}
								/>
								<div
									className="absolute inset-0 pointer-events-none opacity-0 group-hover:opacity-100 transition-opacity duration-200"
									style={{
										background: `radial-gradient(ellipse at top left, ${gradient.from}06, transparent 50%)`,
									}}
								/>
								<div
									className="absolute left-0 top-0 bottom-0 w-[3px]"
									style={{
										background: `linear-gradient(180deg, ${gradient.from}, ${gradient.fromLight})`,
									}}
								/>
								<div className="relative flex items-center gap-4 py-3 pl-5 pr-4">
									{/* Checkbox (pending only) */}
									{showCheckboxes && (
										<button
											type="button"
											role="checkbox"
											aria-checked={selectedIds.has(item.id)}
											aria-label={`Select ${
												incognitoMode ? getLinuxIsoName(item.title) : item.title
											}`}
											onClick={() => toggleItem(item.id)}
											disabled={isActionPending}
											className="shrink-0"
										>
											<div
												className={`h-4 w-4 rounded border flex items-center justify-center transition-colors ${
													selectedIds.has(item.id)
														? "border-primary bg-primary/20"
														: "border-border/50 bg-card/30 hover:border-border"
												}`}
											>
												{selectedIds.has(item.id) && <Check className="h-3 w-3 text-primary" />}
											</div>
										</button>
									)}
									<div className="flex-1 min-w-0">
										<div className="flex items-center gap-2">
											{item.itemType === "series" ? (
												<Tv className="h-3.5 w-3.5 text-cyan-400 shrink-0" aria-label="Series" />
											) : (
												<Film className="h-3.5 w-3.5 text-orange-400 shrink-0" aria-label="Movie" />
											)}
											<span className="font-medium truncate">
												{incognitoMode ? getLinuxIsoName(item.title) : item.title}
											</span>
											{item.year && (
												<span className="text-xs text-muted-foreground">({item.year})</span>
											)}
											{item.instanceLabel && (
												<span className="inline-flex rounded-full bg-muted/60 px-2 py-0.5 text-[10px] font-medium text-muted-foreground border border-border/30">
													{incognitoMode
														? getLinuxInstanceName(item.instanceLabel)
														: item.instanceLabel}
												</span>
											)}
											{item.action && item.action !== "delete" && (
												<StatusBadge status={item.action === "unmonitor" ? "warning" : "info"}>
													{item.action === "unmonitor" ? "Unmonitor" : "Delete Files"}
												</StatusBadge>
											)}
										</div>
										<EpisodeIdentity
											item={item as typeof item & EpisodeDisplayFields}
											incognitoMode={incognitoMode}
										/>
										<p className="text-xs text-muted-foreground mt-0.5">
											{incognitoMode
												? `${getIncognitoCleanupRuleName()}: ${getIncognitoCleanupReason()}`
												: `${item.matchedRuleName}: ${item.reason}`}
										</p>
										{item.lastExecutionError && (
											<p className="mt-1 text-xs text-red-400">
												Last execution attempt:{" "}
												{incognitoMode
													? anonymizeCleanupError(item.lastExecutionError)
													: item.lastExecutionError}
											</p>
										)}
									</div>
									<span className="text-xs text-muted-foreground shrink-0">
										{(Number(item.sizeOnDisk) / 1073741824).toFixed(1)} GB
									</span>
									{/* Why? button */}
									<button
										type="button"
										onClick={() =>
											onExplain({
												instanceId: item.instanceId,
												arrItemId: item.arrItemId,
												arrEpisodeId:
													item.targetScope === "episode"
														? (item.arrEpisodeId ?? undefined)
														: undefined,
												title: item.title,
											})
										}
										className="rounded-md p-1 text-muted-foreground hover:text-foreground transition-colors shrink-0"
										title="Explain why this item was flagged"
									>
										<HelpCircle className="h-3.5 w-3.5" />
									</button>
									{statusFilter === "pending" && (
										<div className="flex gap-2">
											<button
												type="button"
												onClick={() => {
													if (isActionPending) return;
													retry.reset();
													reject.reset();
													bulkAction.reset();
													approve.mutate(item.id);
												}}
												disabled={isActionPending}
												className="rounded-md px-3 py-1 text-xs font-medium bg-emerald-500/20 text-emerald-400 hover:bg-emerald-500/30 transition-colors"
											>
												Approve
											</button>
											<button
												type="button"
												onClick={() => {
													if (isActionPending) return;
													approve.reset();
													retry.reset();
													bulkAction.reset();
													reject.mutate(item.id);
												}}
												disabled={isActionPending}
												className="rounded-md px-3 py-1 text-xs font-medium bg-red-500/20 text-red-400 hover:bg-red-500/30 transition-colors"
											>
												Reject
											</button>
										</div>
									)}
									{statusFilter === "retry_pending" && (
										<button
											type="button"
											onClick={() => {
												if (isActionPending) return;
												approve.reset();
												reject.reset();
												bulkAction.reset();
												retry.mutate(item.id);
											}}
											disabled={isActionPending}
											className="rounded-md px-3 py-1 text-xs font-medium bg-amber-500/20 text-amber-400 hover:bg-amber-500/30 transition-colors disabled:opacity-50"
										>
											Resume retry
										</button>
									)}
								</div>
							</div>
						))}
					</div>

					{/* Pagination */}
					{totalPages > 1 && (
						<div className="flex items-center justify-center gap-2 pt-2">
							<button
								type="button"
								disabled={page <= 1 || isActionPending}
								onClick={() => setPage(page - 1)}
								className="rounded-md p-1.5 text-muted-foreground hover:text-foreground disabled:opacity-30 transition-colors"
							>
								<ChevronLeft className="h-4 w-4" />
							</button>
							<span className="text-xs text-muted-foreground">
								Page {page} of {totalPages}
							</span>
							<button
								type="button"
								disabled={page >= totalPages || isActionPending}
								onClick={() => setPage(page + 1)}
								className="rounded-md p-1.5 text-muted-foreground hover:text-foreground disabled:opacity-30 transition-colors"
							>
								<ChevronRight className="h-4 w-4" />
							</button>
						</div>
					)}
				</>
			)}
		</div>
	);
}

// ============================================================================
// Logs Tab
// ============================================================================

interface LogDetail {
	title: string;
	rule: string;
	reason: string;
	action?: string;
	status?: string;
}

function mergeCleanupAuditEvents(
	timelineEvents: CleanupAuditEventResponse[],
	olderPages: CleanupAuditEventResponse[][],
): CleanupAuditEventResponse[] {
	const byId = new Map<string, CleanupAuditEventResponse>();
	for (const event of [...olderPages].reverse().flat().concat(timelineEvents)) {
		byId.set(event.id, event);
	}
	return [...byId.values()].sort((left, right) => {
		const leftId = BigInt(left.id);
		const rightId = BigInt(right.id);
		return leftId < rightId ? -1 : leftId > rightId ? 1 : 0;
	});
}

function CleanupActionTimeline({
	timeline,
	expanded,
	incognitoMode,
	onToggle,
}: {
	timeline: CleanupAuditTimelineResponse;
	expanded: boolean;
	incognitoMode: boolean;
	onToggle: () => void;
}) {
	const olderEvents = useCleanupActivityEvents(timeline.actionId, timeline.olderEventsCursor);
	const displayedEvents = useMemo(
		() =>
			mergeCleanupAuditEvents(
				timeline.events,
				olderEvents.data?.pages.map((page) => page.items) ?? [],
			),
		[timeline.events, olderEvents.data?.pages],
	);
	const canLoadEarlier =
		timeline.eventsTruncated &&
		timeline.olderEventsCursor !== null &&
		(olderEvents.data == null || olderEvents.hasNextPage === true);
	const earlierLoadFailed = olderEvents.isError || olderEvents.isFetchNextPageError;
	const loadingEarlier = olderEvents.isFetching || olderEvents.isFetchingNextPage;
	const outcomeStatus =
		timeline.latestOutcome === "success"
			? "success"
			: timeline.latestOutcome === "failed"
				? "error"
				: timeline.latestOutcome === "blocked"
					? "warning"
					: "info";

	return (
		<div className="overflow-hidden rounded-xl border border-border/20 bg-card/5">
			<button
				type="button"
				aria-expanded={expanded}
				onClick={onToggle}
				className="flex w-full items-start gap-3 p-3 text-left hover:bg-card/20"
			>
				{expanded ? (
					<ChevronUp className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
				) : (
					<ChevronDown className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
				)}
				<div className="min-w-0 flex-1">
					<div className="flex flex-wrap items-center gap-2">
						<span className="truncate text-sm font-medium">
							{incognitoMode ? getLinuxIsoName(timeline.title) : timeline.title}
						</span>
						<StatusBadge status={outcomeStatus}>{timeline.latestOutcome}</StatusBadge>
						<StatusBadge status="info">{timeline.action}</StatusBadge>
					</div>
					<div className="mt-1 flex flex-wrap gap-x-3 text-[11px] text-muted-foreground">
						<span>
							{timeline.targetScope} · {timeline.itemType}
						</span>
						<span>
							{incognitoMode
								? getIncognitoCleanupRuleName()
								: (timeline.ruleName ?? "Unknown rule")}
						</span>
						<span>{timeline.trigger}</span>
						<span>{new Date(timeline.updatedAt).toLocaleString()}</span>
					</div>
					<p className="mt-1 text-xs text-muted-foreground">
						{incognitoMode ? getIncognitoCleanupReason() : timeline.actionableReason}
					</p>
				</div>
			</button>
			{expanded && (
				<ol className="border-t border-border/20 px-4 py-3">
					{timeline.eventsTruncated && (
						<li className="pb-3 text-xs text-muted-foreground">
							Showing {displayedEvents.length.toLocaleString()} of{" "}
							{timeline.eventCount.toLocaleString()} audit events.
						</li>
					)}
					{displayedEvents.map((event) => (
						<li key={event.id} className="relative border-l border-border/40 pb-3 pl-4 last:pb-0">
							<span className="absolute -left-1 top-1 h-2 w-2 rounded-full bg-primary" />
							<div className="flex flex-wrap items-center gap-2 text-xs">
								<span className="font-medium">{event.eventType.replace(/_/g, " ")}</span>
								<span className="text-[10px] uppercase text-muted-foreground">
									{event.actorType} · {event.trigger}
								</span>
								<span className="text-[10px] text-muted-foreground">
									{new Date(event.createdAt).toLocaleString()}
								</span>
							</div>
							<p className="mt-0.5 text-xs text-muted-foreground">
								{incognitoMode ? getIncognitoCleanupReason() : event.reason}
							</p>
						</li>
					))}
					{earlierLoadFailed && (
						<li role="alert" className="pb-2 text-xs text-destructive">
							Earlier audit events could not be loaded. The events shown above are still valid.
						</li>
					)}
					{canLoadEarlier && (
						<li className="pt-1">
							<button
								type="button"
								onClick={() =>
									void (olderEvents.data == null
										? olderEvents.refetch()
										: olderEvents.fetchNextPage())
								}
								disabled={loadingEarlier}
								className="inline-flex items-center gap-1 rounded-md border border-border/30 px-2.5 py-1.5 text-xs text-primary disabled:opacity-50"
							>
								{loadingEarlier ? (
									<Loader2 className="h-3 w-3 animate-spin" />
								) : (
									<ChevronDown className="h-3 w-3" />
								)}
								{earlierLoadFailed ? "Retry earlier events" : "Load earlier events"}
							</button>
						</li>
					)}
				</ol>
			)}
		</div>
	);
}

function LogsTab() {
	const [incognitoMode] = useIncognitoMode();
	const [page, setPage] = useState(1);
	const [activityPage, setActivityPage] = useState(1);
	const [logStatusFilter, setLogStatusFilter] = useState<string | undefined>(undefined);
	const [sinceFilter, setSinceFilter] = useState("");
	const [untilFilter, setUntilFilter] = useState("");
	const [expandedLogId, setExpandedLogId] = useState<string | null>(null);
	const [expandedActionId, setExpandedActionId] = useState<string | null>(null);

	const logFilters = useMemo(() => {
		const f: { status?: string; since?: string; until?: string } = {};
		if (logStatusFilter) f.status = logStatusFilter;
		if (sinceFilter) f.since = sinceFilter;
		if (untilFilter) f.until = untilFilter;
		return Object.keys(f).length > 0 ? f : undefined;
	}, [logStatusFilter, sinceFilter, untilFilter]);

	const { data, isLoading, isError, refetch } = useCleanupLogs(page, 20, logFilters);
	const {
		data: activity,
		isLoading: activityLoading,
		isError: activityError,
		refetch: refetchActivity,
	} = useCleanupActivity(activityPage, 20);
	const totalPages = data ? Math.ceil(data.total / data.pageSize) : 0;
	const activityPages = activity ? Math.ceil(activity.total / activity.pageSize) : 0;

	return (
		<div className="space-y-4">
			<div className="space-y-3">
				<div>
					<h3 className="text-sm font-semibold">Action history</h3>
					<p className="text-xs text-muted-foreground">
						Retained cleanup evidence from selection through completion. History is capped at 10,000
						events, so the oldest timelines may be truncated or absent; approval and retry state
						remain authoritative.
					</p>
				</div>
				{activityLoading ? (
					<div className="flex items-center justify-center rounded-xl border border-border/20 py-8">
						<Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
					</div>
				) : activityError ? (
					<div className="rounded-xl border border-amber-500/20 bg-amber-500/5 p-4 text-sm">
						<p className="text-muted-foreground">Action history could not be loaded.</p>
						<button
							type="button"
							onClick={() => refetchActivity()}
							className="mt-2 inline-flex items-center gap-1 text-xs text-primary"
						>
							<RefreshCw className="h-3 w-3" />
							Retry
						</button>
					</div>
				) : !activity || activity.items.length === 0 ? (
					<div className="rounded-xl border border-border/20 bg-card/5 p-5 text-center text-sm text-muted-foreground">
						No per-action history yet. Interactive previews are intentionally not recorded.
					</div>
				) : (
					<>
						<div className="space-y-2">
							{activity.items.map((timeline) => (
								<CleanupActionTimeline
									key={timeline.actionId}
									timeline={timeline}
									expanded={expandedActionId === timeline.actionId}
									incognitoMode={incognitoMode}
									onToggle={() =>
										setExpandedActionId((current) =>
											current === timeline.actionId ? null : timeline.actionId,
										)
									}
								/>
							))}
						</div>
						{activityPages > 1 && (
							<div className="flex items-center justify-between">
								<span className="text-xs text-muted-foreground">
									Action page {activityPage} of {activityPages}
								</span>
								<div className="flex gap-2">
									<button
										type="button"
										aria-label="Previous action page"
										onClick={() => setActivityPage((value) => Math.max(1, value - 1))}
										disabled={activityPage <= 1}
										className="rounded-md border border-border/30 p-1.5 disabled:opacity-40"
									>
										<ChevronLeft className="h-4 w-4" />
									</button>
									<button
										type="button"
										aria-label="Next action page"
										onClick={() => setActivityPage((value) => Math.min(activityPages, value + 1))}
										disabled={activityPage >= activityPages}
										className="rounded-md border border-border/30 p-1.5 disabled:opacity-40"
									>
										<ChevronRight className="h-4 w-4" />
									</button>
								</div>
							</div>
						)}
					</>
				)}
			</div>

			<div className="border-t border-border/20 pt-4">
				<h3 className="text-sm font-semibold">Run summaries</h3>
				<p className="text-xs text-muted-foreground">
					Aggregate configured-run totals retained for operational reporting.
				</p>
			</div>
			{/* Log status filter + date range — always visible */}
			<div className="flex flex-wrap items-end gap-3">
				<div className="flex items-center gap-2">
					{[undefined, "completed", "partial", "error"].map((s) => (
						<button
							key={s ?? "all"}
							type="button"
							onClick={() => {
								setLogStatusFilter(s);
								setPage(1);
							}}
							aria-pressed={logStatusFilter === s}
							className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
								logStatusFilter === s
									? "bg-primary/20 text-primary border border-primary/30"
									: "bg-card/30 text-muted-foreground hover:bg-card/50 border border-border/30"
							}`}
						>
							{s ? s.charAt(0).toUpperCase() + s.slice(1) : "All"}
						</button>
					))}
				</div>
				<div className="flex items-center gap-2">
					<div className="flex flex-col gap-1">
						<label htmlFor="log-since" className="text-[10px] text-muted-foreground">
							From
						</label>
						<Input
							id="log-since"
							type="date"
							value={sinceFilter}
							onChange={(e) => {
								setSinceFilter(e.target.value);
								setPage(1);
							}}
							className="h-8 w-[140px] bg-background/50 border-border/50 text-xs"
						/>
					</div>
					<div className="flex flex-col gap-1">
						<label htmlFor="log-until" className="text-[10px] text-muted-foreground">
							To
						</label>
						<Input
							id="log-until"
							type="date"
							value={untilFilter}
							onChange={(e) => {
								setUntilFilter(e.target.value);
								setPage(1);
							}}
							className="h-8 w-[140px] bg-background/50 border-border/50 text-xs"
						/>
					</div>
				</div>
			</div>

			{isLoading ? (
				<div className="flex items-center justify-center py-12">
					<Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
				</div>
			) : isError ? (
				<div className="rounded-xl border border-border/30 bg-muted/10 p-6">
					<div className="text-center py-8">
						<AlertTriangle className="mx-auto mb-3 h-10 w-10 text-amber-400/50" />
						<p className="text-muted-foreground mb-3">
							Failed to load activity logs. Please try again.
						</p>
						<button
							type="button"
							onClick={() => refetch()}
							className="inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium bg-primary/20 text-primary hover:bg-primary/30 transition-colors"
						>
							<RefreshCw className="h-3 w-3" />
							Retry
						</button>
					</div>
				</div>
			) : !data || data.items.length === 0 ? (
				<div className="rounded-xl border border-border/30 bg-muted/10 p-6">
					<div className="text-center py-8">
						<ScrollText className="mx-auto mb-3 h-10 w-10 text-muted-foreground/50" />
						<p className="text-muted-foreground">No cleanup runs yet.</p>
					</div>
				</div>
			) : (
				<>
					<div className="rounded-xl border border-border/20 bg-card/5 overflow-hidden">
						<div className="overflow-x-auto">
							<table className="w-full text-sm">
								<thead>
									<tr className="border-b border-border/30">
										<th className="px-4 py-3 text-left text-muted-foreground font-medium">Date</th>
										<th className="px-4 py-3 text-left text-muted-foreground font-medium">
											Status
										</th>
										<th className="px-4 py-3 text-right text-muted-foreground font-medium">
											Evaluated
										</th>
										<th className="px-4 py-3 text-right text-muted-foreground font-medium">
											Flagged
										</th>
										<th className="px-4 py-3 text-right text-muted-foreground font-medium">
											Removed
										</th>
										<th className="px-4 py-3 text-right text-muted-foreground font-medium">
											Unmonitored
										</th>
										<th className="px-4 py-3 text-right text-muted-foreground font-medium">
											Files Del.
										</th>
										<th className="px-4 py-3 text-right text-muted-foreground font-medium">
											Duration
										</th>
									</tr>
								</thead>
								<tbody>
									{data.items.map((log) => {
										const details = (Array.isArray(log.details)
											? log.details
											: []) as unknown as LogDetail[];
										const isExpanded = expandedLogId === log.id;
										return (
											<React.Fragment key={log.id}>
												<tr
													role="button"
													tabIndex={0}
													aria-expanded={isExpanded}
													className="border-b border-border/10 hover:bg-card/20 cursor-pointer"
													onClick={() => setExpandedLogId(isExpanded ? null : log.id)}
													onKeyDown={(e) => {
														if (e.key === "Enter" || e.key === " ") {
															e.preventDefault();
															setExpandedLogId(isExpanded ? null : log.id);
														}
													}}
												>
													<td className="px-4 py-2.5 text-xs whitespace-nowrap">
														{new Date(log.startedAt).toLocaleString()}
													</td>
													<td className="px-4 py-2.5">
														<StatusBadge
															status={
																log.status === "completed"
																	? "success"
																	: log.status === "error"
																		? "error"
																		: "warning"
															}
														>
															{log.isDryRun ? "dry run" : log.status}
														</StatusBadge>
													</td>
													<td className="px-4 py-2.5 text-right">{log.itemsEvaluated}</td>
													<td className="px-4 py-2.5 text-right">{log.itemsFlagged}</td>
													<td className="px-4 py-2.5 text-right">{log.itemsRemoved}</td>
													<td className="px-4 py-2.5 text-right">{log.itemsUnmonitored}</td>
													<td className="px-4 py-2.5 text-right">{log.itemsFilesDeleted}</td>
													<td className="px-4 py-2.5 text-right text-xs text-muted-foreground">
														{log.durationMs ? `${(log.durationMs / 1000).toFixed(1)}s` : "-"}
													</td>
												</tr>
												{isExpanded && details.length > 0 && (
													<tr key={`${log.id}-details`}>
														<td colSpan={8} className="px-4 py-3 bg-card/10">
															<div className="space-y-1.5 max-h-64 overflow-y-auto">
																{details.map((d, i) => (
																	<div key={i} className="flex items-center gap-2 text-xs">
																		<span className="text-foreground font-medium truncate max-w-[200px]">
																			{incognitoMode ? getLinuxIsoName(d.title) : d.title}
																		</span>
																		<span className="text-muted-foreground">—</span>
																		<span className="text-muted-foreground">
																			{incognitoMode ? getIncognitoCleanupRuleName() : d.rule}
																		</span>
																		<span className="text-muted-foreground/70 truncate">
																			{incognitoMode ? "Details hidden in Incognito" : d.reason}
																		</span>
																		{d.action && d.action !== "delete" && (
																			<StatusBadge
																				status={d.action === "unmonitor" ? "warning" : "info"}
																			>
																				{d.action}
																			</StatusBadge>
																		)}
																		{d.status && d.status !== "pending" && (
																			<StatusBadge
																				status={
																					d.status === "executed" || d.status === "removed"
																						? "success"
																						: d.status === "error"
																							? "error"
																							: "info"
																				}
																			>
																				{d.status}
																			</StatusBadge>
																		)}
																	</div>
																))}
															</div>
														</td>
													</tr>
												)}
											</React.Fragment>
										);
									})}
								</tbody>
							</table>
						</div>
					</div>

					{totalPages > 1 && (
						<div className="flex items-center justify-between pt-2">
							<span className="text-xs text-muted-foreground">
								Page {page} of {totalPages}
							</span>
							<div className="flex items-center gap-2">
								<button
									type="button"
									onClick={() => setPage((p) => Math.max(1, p - 1))}
									disabled={page <= 1}
									className="rounded-md p-1.5 border border-border/30 bg-card/30 text-muted-foreground hover:bg-card/50 disabled:opacity-40"
								>
									<ChevronLeft className="h-4 w-4" />
								</button>
								<button
									type="button"
									onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
									disabled={page >= totalPages}
									className="rounded-md p-1.5 border border-border/30 bg-card/30 text-muted-foreground hover:bg-card/50 disabled:opacity-40"
								>
									<ChevronRight className="h-4 w-4" />
								</button>
							</div>
						</div>
					)}
				</>
			)}
		</div>
	);
}

// ============================================================================
// Statistics Tab
// ============================================================================

const PERIOD_OPTIONS = [
	{ label: "30d", days: 30 },
	{ label: "90d", days: 90 },
	{ label: "180d", days: 180 },
	{ label: "365d", days: 365 },
] as const;

function StatisticsTab() {
	const [incognitoMode] = useIncognitoMode();
	const { gradient } = useThemeGradient();
	const [days, setDays] = useState(30);
	const { data: stats, isLoading, isError, refetch } = useCleanupStatistics(days);

	if (isLoading) {
		return (
			<div className="flex items-center justify-center py-12">
				<Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
			</div>
		);
	}

	if (isError) {
		return (
			<div className="rounded-xl border border-border/30 bg-muted/10 p-6">
				<div className="text-center py-8">
					<AlertTriangle className="mx-auto mb-3 h-10 w-10 text-amber-400/50" />
					<p className="text-muted-foreground mb-3">Failed to load statistics. Please try again.</p>
					<button
						type="button"
						onClick={() => refetch()}
						className="inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium bg-primary/20 text-primary hover:bg-primary/30 transition-colors"
					>
						<RefreshCw className="h-3 w-3" />
						Retry
					</button>
				</div>
			</div>
		);
	}

	if (!stats) {
		return (
			<div className="rounded-xl border border-border/30 bg-muted/10 p-6">
				<div className="text-center py-8">
					<BarChart3 className="mx-auto mb-3 h-10 w-10 text-muted-foreground/50" />
					<p className="text-muted-foreground">No statistics available yet.</p>
				</div>
			</div>
		);
	}

	const maxRuleCount = Math.max(...stats.ruleEffectiveness.map((r) => r.matchCount), 1);

	return (
		<div className="space-y-6">
			{/* Period selector */}
			<div className="flex items-center gap-2">
				{PERIOD_OPTIONS.map((opt) => (
					<button
						key={opt.days}
						type="button"
						onClick={() => setDays(opt.days)}
						aria-pressed={days === opt.days}
						className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
							days === opt.days
								? "bg-primary/20 text-primary border border-primary/30"
								: "bg-card/30 text-muted-foreground hover:bg-card/50 border border-border/30"
						}`}
					>
						{opt.label}
					</button>
				))}
			</div>

			{/* Stat cards grid */}
			<div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
				<StatCard
					label="Total Runs"
					value={stats.totalRuns}
					gradient={gradient}
					sub={`${stats.successfulRuns} success / ${stats.partialRuns} partial / ${stats.failedRuns} failed`}
				/>
				<StatCard label="Items Evaluated" value={stats.totalItemsEvaluated} gradient={gradient} />
				<StatCard label="Items Flagged" value={stats.totalItemsFlagged} gradient={gradient} />
				<StatCard
					label="Items Actioned"
					value={stats.totalItemsRemoved + stats.totalItemsUnmonitored}
					gradient={gradient}
					sub={`${stats.totalItemsRemoved} removed, ${stats.totalItemsUnmonitored} unmonitored${stats.totalFilesDeleted ? `, ${stats.totalFilesDeleted} files` : ""}`}
				/>
			</div>

			{/* Rule Effectiveness */}
			<PremiumSection title="Rule Effectiveness">
				{stats.ruleEffectiveness.length === 0 ? (
					<p className="text-sm text-muted-foreground py-4 text-center">
						No rule match data in this period.
					</p>
				) : (
					<div className="space-y-3">
						{stats.ruleEffectiveness.map((rule, index) => {
							const barWidth = (rule.matchCount / maxRuleCount) * 100;
							return (
								<div
									key={rule.ruleId}
									className="animate-in fade-in slide-in-from-left-2 duration-300"
									style={{ animationDelay: `${index * 50}ms`, animationFillMode: "backwards" }}
								>
									<div className="flex items-center justify-between mb-1">
										<span className="text-sm font-medium text-foreground">
											{incognitoMode
												? `${getIncognitoCleanupRuleName()} ${index + 1}`
												: rule.ruleName}
										</span>
										<span className="text-xs text-muted-foreground">{rule.matchCount} matches</span>
									</div>
									<div className="h-2 rounded-full bg-card/50 overflow-hidden">
										<div
											className="h-full rounded-full transition-all duration-500"
											style={{
												width: `${barWidth}%`,
												background: `linear-gradient(90deg, ${gradient.from}, ${gradient.fromLight})`,
											}}
										/>
									</div>
								</div>
							);
						})}
					</div>
				)}
			</PremiumSection>

			{/* Approval Funnel */}
			<PremiumSection title="Approval Funnel">
				<div className="flex flex-wrap gap-3">
					<FunnelChip label="Pending" count={stats.approvalFunnel.pending} color="amber" />
					<FunnelChip label="Approved" count={stats.approvalFunnel.approved} color="emerald" />
					<FunnelChip label="Rejected" count={stats.approvalFunnel.rejected} color="red" />
					<FunnelChip label="Expired" count={stats.approvalFunnel.expired} color="muted" />
				</div>
			</PremiumSection>
		</div>
	);
}

function StatCard({
	label,
	value,
	gradient,
	sub,
}: {
	label: string;
	value: number;
	gradient: { from: string; fromLight: string };
	sub?: string;
}) {
	return (
		<div
			className="relative rounded-xl overflow-hidden p-4"
			style={{ border: `1px solid ${gradient.from}10` }}
		>
			<div
				className="absolute inset-0 pointer-events-none"
				style={{ background: `linear-gradient(135deg, ${gradient.from}05, transparent 60%)` }}
			/>
			<div className="relative">
				<p className="text-xs text-muted-foreground mb-1">{label}</p>
				<p className="text-2xl font-bold" style={{ color: gradient.from }}>
					{value.toLocaleString()}
				</p>
				{sub && <p className="text-[10px] text-muted-foreground/60 mt-1">{sub}</p>}
			</div>
		</div>
	);
}

function FunnelChip({
	label,
	count,
	color,
}: {
	label: string;
	count: number;
	color: "amber" | "emerald" | "red" | "muted";
}) {
	const styles: Record<string, string> = {
		amber: "bg-amber-500/15 text-amber-400 border-amber-500/20",
		emerald: "bg-emerald-500/15 text-emerald-400 border-emerald-500/20",
		red: "bg-red-500/15 text-red-400 border-red-500/20",
		muted: "bg-muted/30 text-muted-foreground border-border/30",
	};

	return (
		<span
			className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-medium border ${styles[color]}`}
		>
			{label}
			<span className="font-bold">{count}</span>
		</span>
	);
}

// ============================================================================
// Bulk Action Bar
// ============================================================================

function BulkActionBar({
	count,
	gradient,
	isPending,
	onApprove,
	onReject,
}: {
	count: number;
	gradient: { from: string; to: string; glow: string };
	isPending: boolean;
	onApprove: () => void;
	onReject: () => void;
}) {
	return (
		<div
			className="animate-in slide-in-from-top-2 fade-in duration-300 relative overflow-hidden rounded-xl border border-border/50 bg-card/80 backdrop-blur-xl"
			style={{ boxShadow: `0 4px 20px -4px ${gradient.glow}` }}
		>
			{/* Gradient accent bar */}
			<div
				className="absolute inset-x-0 top-0 h-0.5"
				style={{ background: `linear-gradient(90deg, ${gradient.from}, ${gradient.to})` }}
			/>

			<div className="flex items-center justify-between px-4 py-3">
				<div className="flex items-center gap-2">
					<div
						className="flex h-6 w-6 items-center justify-center rounded-full"
						style={{ background: `linear-gradient(135deg, ${gradient.from}20, ${gradient.to}20)` }}
					>
						<CheckCircle2 className="h-3.5 w-3.5" style={{ color: gradient.from }} />
					</div>
					<span className="text-sm font-medium text-foreground">
						{count} item{count === 1 ? "" : "s"} selected
					</span>
				</div>

				<div className="flex gap-2">
					<button
						type="button"
						onClick={onApprove}
						disabled={isPending}
						className="rounded-md px-3 py-1.5 text-xs font-medium bg-emerald-500/20 text-emerald-400 hover:bg-emerald-500/30 transition-colors disabled:opacity-50"
					>
						{isPending ? <Loader2 className="h-3 w-3 animate-spin" /> : "Approve Selected"}
					</button>
					<button
						type="button"
						onClick={onReject}
						disabled={isPending}
						className="rounded-md px-3 py-1.5 text-xs font-medium bg-red-500/20 text-red-400 hover:bg-red-500/30 transition-colors disabled:opacity-50"
					>
						{isPending ? <Loader2 className="h-3 w-3 animate-spin" /> : "Reject Selected"}
					</button>
				</div>
			</div>
		</div>
	);
}

// ============================================================================
// Explain Dialog
// ============================================================================

function ExplainDialog({
	target,
	data,
	isPending,
	onClose,
}: {
	target: ExplainTarget | null;
	data: CleanupExplainResponse | null;
	isPending: boolean;
	onClose: () => void;
}) {
	const [incognitoMode] = useIncognitoMode();
	const retentionEvidenceUnavailable =
		data?.results.some(
			(result) => result.retentionMode && result.filteredBy === "evidence_unavailable",
		) ?? false;
	return (
		<Dialog
			open={target !== null}
			onOpenChange={(open) => {
				if (!open) onClose();
			}}
		>
			<DialogContent className="max-w-lg">
				<DialogHeader>
					<DialogTitle>
						Rule Evaluation —{" "}
						{target?.title ? (incognitoMode ? getLinuxIsoName(target.title) : target.title) : ""}
					</DialogTitle>
					<DialogDescription>How each cleanup rule evaluated this item.</DialogDescription>
					{data?.item.targetScope === "episode" && (
						<EpisodeIdentity item={data.item} incognitoMode={incognitoMode} />
					)}
				</DialogHeader>

				{isPending ? (
					<div className="flex items-center justify-center py-8">
						<Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
					</div>
				) : data ? (
					<div className="space-y-2 max-h-80 overflow-y-auto">
						{data.results.map((r, index) => (
							<div
								key={r.ruleId}
								className="flex items-center gap-2 rounded-md bg-card/20 px-3 py-2 text-sm"
							>
								{r.filteredBy ? (
									<>
										<span className="text-muted-foreground/50 font-medium truncate">
											{incognitoMode ? `${getIncognitoCleanupRuleName()} ${index + 1}` : r.ruleName}
										</span>
										<span className="ml-auto shrink-0 inline-flex items-center rounded-full bg-muted/30 px-2 py-0.5 text-[10px] text-muted-foreground border border-border/30">
											{r.retentionMode && r.filteredBy === "evidence_unavailable"
												? "Protected: evidence unavailable"
												: `Skipped: ${r.filteredBy.replace(/_/g, " ")}`}
										</span>
									</>
								) : (
									<>
										<span className="font-medium truncate">
											{incognitoMode ? `${getIncognitoCleanupRuleName()} ${index + 1}` : r.ruleName}
										</span>
										{r.retentionMode && (
											<Shield className="h-3.5 w-3.5 text-emerald-400 shrink-0" />
										)}
										<span className="ml-auto shrink-0">
											{r.matched ? (
												<span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2 py-0.5 text-[10px] font-medium text-emerald-400 border border-emerald-500/20">
													<Check className="h-2.5 w-2.5" /> Matched
												</span>
											) : (
												<span className="inline-flex items-center gap-1 rounded-full bg-red-500/10 px-2 py-0.5 text-[10px] font-medium text-red-400/70 border border-red-500/15">
													<X className="h-2.5 w-2.5" /> No match
												</span>
											)}
										</span>
									</>
								)}
							</div>
						))}
						{!incognitoMode && data.results.some((r) => r.matched && r.reason) && (
							<div className="mt-2 space-y-1">
								{data.results
									.filter((r) => r.matched && r.reason)
									.map((r) => (
										<p key={r.ruleId} className="text-xs text-muted-foreground">
											<span className="font-medium">{r.ruleName}:</span> {r.reason}
										</p>
									))}
							</div>
						)}
						{data.retentionProtected && (
							<div className="mt-3 rounded-md bg-emerald-500/10 border border-emerald-500/20 px-3 py-2 text-xs text-emerald-400 flex items-center gap-2">
								<Shield className="h-4 w-4 shrink-0" />
								{retentionEvidenceUnavailable
									? "This item is protected because required retention evidence is unavailable."
									: "This item is protected by a matching retention rule."}
							</div>
						)}
					</div>
				) : null}

				<DialogFooter>
					<GradientButton variant="secondary" onClick={onClose}>
						Close
					</GradientButton>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
