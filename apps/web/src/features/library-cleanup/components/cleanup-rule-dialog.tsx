"use client";

import type {
	CleanupFieldOptionsResponse,
	CleanupRuleExpression,
	CleanupRuleResponse,
	CleanupRuleType,
	CreateCleanupRule,
} from "@arr/shared";
import { CLEANUP_RULE_EXPRESSION_MAX_DEPTH, CLEANUP_RULE_EXPRESSION_MAX_NODES } from "@arr/shared";
import type { LucideIcon } from "lucide-react";
import {
	BarChart3,
	Brain,
	ChevronDown,
	Film,
	HardDrive,
	Loader2,
	MessageSquare,
	RefreshCw,
	Save,
	ShieldOff,
	SlidersHorizontal,
	Sparkles,
	Target,
	Tv,
} from "lucide-react";
import { useEffect, useEffectEvent, useMemo, useState } from "react";
import { type Control, useForm } from "react-hook-form";
import { PlexQueryEvidenceNotice } from "@/components/presentational/plex-evidence-notice";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog";
import { Switch } from "@/components/ui/switch";
import { useCleanupFieldOptions } from "@/hooks/api/useLibraryCleanup";
import { useServicesQuery } from "@/hooks/api/useServicesQuery";
import { useThemeGradient } from "@/hooks/useThemeGradient";
import { getServiceGradient } from "@/lib/theme-gradients";
import { getInputStyles } from "@/lib/theme-input-styles";
import {
	ConditionParamsFields,
	getDefaultConditionParams,
} from "../../rule-criteria/components/condition-params-fields";
import { MultiSelectField } from "../../rule-criteria/components/multi-select-field";
import {
	getValidViewerNames,
	tautulliWatchedByHint,
	WatchedByUsersField,
} from "../../rule-criteria/components/watched-by-users-field";
import {
	type BuildParamsState,
	buildParams as buildParamsPure,
	splitCsv,
} from "../lib/rule-dialog-logic";
import {
	DEFAULT_SIZE_RULE_FIELDS,
	SizeRuleFields,
	type SizeRuleFormValues,
} from "./size-rule-fields";

// ============================================================================
// Constants
// ============================================================================

const RULE_TYPES: Array<{ value: CleanupRuleType; label: string; desc: string }> = [
	{ value: "age", label: "Age", desc: "Flag items by age (older/newer than N days)" },
	{ value: "size", label: "Size", desc: "Flag items based on disk size" },
	{
		value: "rating",
		label: "Rating",
		desc: "Flag items by the available Radarr or Sonarr rating",
	},
	{ value: "status", label: "Status", desc: "Flag items with specific statuses" },
	{ value: "monitored", label: "Monitored", desc: "Flag monitored items" },
	{ value: "unmonitored", label: "Unmonitored", desc: "Flag unmonitored items" },
	{ value: "genre", label: "Genre", desc: "Flag items by genre" },
	{ value: "year_range", label: "Year Range", desc: "Flag items by release year" },
	{ value: "no_file", label: "No File", desc: "Flag items without files on disk" },
	{ value: "quality_profile", label: "Quality Profile", desc: "Flag items by quality profile" },
	{ value: "language", label: "Language", desc: "Flag items by language" },
	// File metadata rules
	{
		value: "video_codec",
		label: "Video Codec",
		desc: "Flag items by video codec (x264, x265, AV1)",
	},
	{
		value: "audio_codec",
		label: "Audio Codec",
		desc: "Flag items by audio codec (AAC, DTS, TrueHD)",
	},
	{
		value: "resolution",
		label: "Resolution",
		desc: "Flag items by resolution (720p, 1080p, 2160p)",
	},
	{ value: "hdr_type", label: "HDR Type", desc: "Flag items by dynamic range (HDR, DV, none)" },
	{
		value: "custom_format_score",
		label: "CF Score",
		desc: "Flag items by custom format score",
	},
	{ value: "runtime", label: "Runtime", desc: "Flag items by runtime in minutes" },
	{ value: "release_group", label: "Release Group", desc: "Flag items by release group" },
	// Seerr rules
	{
		value: "seerr_requested_by",
		label: "Seerr: Requested By",
		desc: "Flag items requested by specific users",
	},
	{
		value: "seerr_request_age",
		label: "Seerr: Request Age",
		desc: "Flag items by Seerr request age",
	},
	{
		value: "seerr_request_status",
		label: "Seerr: Request Status",
		desc: "Flag items by Seerr request status",
	},
	{ value: "seerr_is_4k", label: "Seerr: Is 4K", desc: "Flag items by 4K request status" },
	{
		value: "seerr_request_modified_age",
		label: "Seerr: Modified Age",
		desc: "Flag items by Seerr request last-modified age",
	},
	{
		value: "seerr_modified_by",
		label: "Seerr: Modified By",
		desc: "Flag items by who last modified the request",
	},
	// New Phase C rules
	{
		value: "imdb_rating",
		label: "IMDb Rating",
		desc: "Flag items by IMDb rating score",
	},
	{
		value: "file_path",
		label: "File Path",
		desc: "Flag items by file path regex pattern",
	},
	{
		value: "seerr_is_requested",
		label: "Seerr: Is Requested",
		desc: "Flag items with or without Seerr requests",
	},
	{
		value: "seerr_request_count",
		label: "Seerr: Request Count",
		desc: "Flag items by number of Seerr requests",
	},
	{
		value: "audio_channels",
		label: "Audio Channels",
		desc: "Flag items by audio channel count (2, 6, 8)",
	},
	{
		value: "tag_match",
		label: "Tag Match",
		desc: "Flag items that have specific ARR tags",
	},
	// Tautulli rules
	{
		value: "tautulli_last_watched",
		label: "Tautulli: Last Watched",
		desc: "Flag items by when last watched",
	},
	{
		value: "tautulli_watch_count",
		label: "Tautulli: Watch Count",
		desc: "Flag items by total play count",
	},
	{
		value: "tautulli_watched_by",
		label: "Tautulli: Watched By",
		desc: "Flag items by which users watched",
	},
	// Plex integration rules
	{
		value: "plex_last_watched",
		label: "Plex: Last Watched",
		desc: "Flag items by when last watched in Plex",
	},
	{
		value: "plex_watch_count",
		label: "Plex: Watch Count",
		desc: "Flag items by Plex play count",
	},
	{
		value: "plex_on_deck",
		label: "Plex: On Deck",
		desc: "Flag items on Plex Continue Watching",
	},
	{
		value: "plex_user_rating",
		label: "Plex: User Rating",
		desc: "Flag items by user star rating in Plex",
	},
	{
		value: "plex_watched_by",
		label: "Plex: Watched By",
		desc: "Flag items by which Plex users watched",
	},
	{
		value: "plex_collection",
		label: "Plex: Collection",
		desc: "Flag items in specific Plex collections",
	},
	{
		value: "plex_label",
		label: "Plex: Label",
		desc: "Flag items with specific Plex labels",
	},
	{
		value: "plex_added_at",
		label: "Plex: Added At",
		desc: "Flag items by when added to Plex",
	},
	// Jellyfin integration rules
	{
		value: "jellyfin_last_watched",
		label: "Jellyfin Last Watched",
		desc: "Days since last watched on Jellyfin",
	},
	{
		value: "jellyfin_watch_count",
		label: "Jellyfin Watch Count",
		desc: "Number of times played on Jellyfin",
	},
	{
		value: "jellyfin_on_deck",
		label: "Jellyfin Continue Watching",
		desc: "Whether the item is on Jellyfin's Continue Watching",
	},
	{
		value: "jellyfin_user_rating",
		label: "Jellyfin User Rating",
		desc: "User rating on Jellyfin (favorites = 10)",
	},
	{
		value: "jellyfin_watched_by",
		label: "Jellyfin Watched By",
		desc: "Which Jellyfin users have watched an item",
	},
	{
		value: "jellyfin_added_at",
		label: "Jellyfin Added At",
		desc: "When the item was added to Jellyfin",
	},
	// Behavior-aware rules (Phase 2)
	{
		value: "plex_episode_completion",
		label: "Episode Completion",
		desc: "Flag series by % of episodes watched in Plex",
	},
	{
		value: "jellyfin_episode_completion",
		label: "Jellyfin Episode Completion",
		desc: "Watched percentage of episodes on Jellyfin",
	},
	{
		value: "user_retention",
		label: "User Retention",
		desc: "Flag items by which users have watched (none/all/count)",
	},
	{
		value: "staleness_score",
		label: "Staleness Score",
		desc: "Weighted score combining watch activity, ratings, and size",
	},
	// Phase 3
	{
		value: "recently_active",
		label: "Recently Active",
		desc: "Protect items with recent activity (best used as retention rule)",
	},
	// Phase 4: Requester-aware cross-service
	{
		value: "seerr_requester_watched",
		label: "Requester Watched",
		desc: "Matches when the Seerr requester has watched the item (Plex, Emby, or Jellyfin)",
	},
	{
		value: "seerr_requester_not_watched",
		label: "Requester Not Watched",
		desc: "Matches when the Seerr requester has not watched the item (Plex, Emby, or Jellyfin)",
	},
	{
		value: "tmdb_list_member",
		label: "TMDb List Membership",
		desc: "Match whether an item is present in a TMDb list",
	},
	{
		value: "trakt_list_member",
		label: "Trakt List Membership",
		desc: "Match whether an item is present in a Trakt list",
	},
];

const RULE_CATEGORIES: Array<{
	id: string;
	label: string;
	icon: LucideIcon;
	types: CleanupRuleType[];
	requires?: "plex" | "tautulli" | "plex+seerr" | "jellyfin" | "watch+seerr";
}> = [
	{
		id: "content",
		label: "Content Attributes",
		icon: Film,
		types: [
			"age",
			"rating",
			"imdb_rating",
			"status",
			"monitored",
			"unmonitored",
			"genre",
			"year_range",
			"language",
			"no_file",
			"tag_match",
		],
	},
	{
		id: "quality",
		label: "Quality & Format",
		icon: Sparkles,
		types: ["quality_profile", "custom_format_score"],
	},
	{
		id: "file",
		label: "File Properties",
		icon: HardDrive,
		types: [
			"size",
			"video_codec",
			"audio_codec",
			"audio_channels",
			"resolution",
			"hdr_type",
			"runtime",
			"release_group",
			"file_path",
		],
	},
	{
		id: "seerr",
		label: "Seerr Integration",
		icon: MessageSquare,
		types: [
			"seerr_requested_by",
			"seerr_request_age",
			"seerr_request_status",
			"seerr_is_4k",
			"seerr_request_modified_age",
			"seerr_modified_by",
			"seerr_is_requested",
			"seerr_request_count",
		],
	},
	{
		id: "tautulli",
		label: "Tautulli Integration",
		icon: BarChart3,
		types: ["tautulli_last_watched", "tautulli_watch_count", "tautulli_watched_by"],
		requires: "tautulli" as const,
	},
	{
		id: "plex",
		label: "Plex Integration",
		icon: Tv,
		types: [
			"plex_last_watched",
			"plex_watch_count",
			"plex_on_deck",
			"plex_user_rating",
			"plex_watched_by",
			"plex_collection",
			"plex_label",
			"plex_added_at",
		],
		requires: "plex" as const,
	},
	{
		id: "jellyfin",
		label: "Jellyfin Integration",
		icon: Tv,
		types: [
			"jellyfin_last_watched",
			"jellyfin_watch_count",
			"jellyfin_on_deck",
			"jellyfin_user_rating",
			"jellyfin_watched_by",
			"jellyfin_added_at",
			"jellyfin_episode_completion",
		],
		requires: "jellyfin" as const,
	},
	{
		id: "behavior",
		label: "Behavior Analysis",
		icon: Brain,
		types: ["plex_episode_completion", "user_retention", "staleness_score", "recently_active"],
		requires: "plex" as const,
	},
	{
		id: "cross-service",
		label: "Cross-Service",
		icon: Target,
		types: ["seerr_requester_watched", "seerr_requester_not_watched"],
		requires: "watch+seerr" as const,
	},
	{
		id: "lists",
		label: "Curated Lists",
		icon: Target,
		types: ["tmdb_list_member", "trakt_list_member"],
	},
];

const RULE_TYPE_MAP = new Map(RULE_TYPES.map((t) => [t.value, t]));

// ============================================================================
// Types
// ============================================================================

interface CleanupRuleDialogProps {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	/** When set, dialog is in edit mode pre-populated with this rule */
	editRule?: CleanupRuleResponse | null;
	/** When set, dialog is in create mode pre-populated from a template */
	templateData?: CreateCleanupRule | null;
	onSave: (data: CreateCleanupRule) => void;
	isSaving: boolean;
}

type EditableExpressionNode =
	| {
			id: string;
			type: "condition";
			ruleType: Exclude<CleanupRuleType, "composite">;
			params: Record<string, unknown>;
	  }
	| {
			id: string;
			type: "group";
			operator: "AND" | "OR";
			children: EditableExpressionNode[];
	  }
	| { id: string; type: "not"; child: EditableExpressionNode };

let expressionNodeSequence = 0;
function expressionNodeId() {
	expressionNodeSequence += 1;
	return `expression-${expressionNodeSequence}`;
}

function createConditionNode(
	ruleType: Exclude<CleanupRuleType, "composite"> = "age",
): EditableExpressionNode {
	return {
		id: expressionNodeId(),
		type: "condition",
		ruleType,
		params: getDefaultConditionParams(ruleType),
	};
}

function toEditableExpression(node: CleanupRuleExpression): EditableExpressionNode {
	if (node.type === "condition") {
		return {
			id: expressionNodeId(),
			type: "condition",
			ruleType: node.ruleType,
			params: node.parameters,
		};
	}
	if (node.type === "not") {
		return { id: expressionNodeId(), type: "not", child: toEditableExpression(node.child) };
	}
	return {
		id: expressionNodeId(),
		type: "group",
		operator: node.operator,
		children: node.children.map(toEditableExpression),
	};
}

function toCleanupExpression(node: EditableExpressionNode): CleanupRuleExpression {
	if (node.type === "condition") {
		return { type: "condition", ruleType: node.ruleType, parameters: node.params };
	}
	if (node.type === "not") return { type: "not", child: toCleanupExpression(node.child) };
	return {
		type: "group",
		operator: node.operator,
		children: node.children.map(toCleanupExpression),
	};
}

function expressionConditions(
	nodes: EditableExpressionNode[],
): Extract<EditableExpressionNode, { type: "condition" }>[] {
	const result: Extract<EditableExpressionNode, { type: "condition" }>[] = [];
	const stack = [...nodes];
	while (stack.length > 0) {
		const node = stack.pop()!;
		if (node.type === "condition") result.push(node);
		else if (node.type === "group") stack.push(...node.children);
		else stack.push(node.child);
	}
	return result;
}

function isTautulliRule(ruleType: CleanupRuleType): boolean {
	return ruleType.startsWith("tautulli_");
}

function getConditionParamsForAvailability(
	ruleType: Exclude<CleanupRuleType, "composite">,
	positiveTautulliOnly: boolean,
): Record<string, unknown> {
	const params = getDefaultConditionParams(ruleType);
	if (positiveTautulliOnly && ruleType === "tautulli_watch_count") {
		return { ...params, operator: "greater_than" };
	}
	return params;
}

function expressionHasLegacyTautulliPredicate(node: CleanupRuleExpression): boolean {
	if (node.type === "condition") {
		return node.ruleType === "tautulli_watch_count" && node.parameters.operator === "less_than";
	}
	if (node.type === "not") return expressionHasLegacyTautulliPredicate(node.child);
	return node.children.some(expressionHasLegacyTautulliPredicate);
}

function templateHasLegacyTautulliPredicate(
	templateData: CreateCleanupRule | null | undefined,
): boolean {
	if (!templateData) return false;
	if (
		templateData.ruleType === "tautulli_watch_count" &&
		templateData.parameters?.operator === "less_than"
	) {
		return true;
	}
	if (
		templateData.conditions?.some(
			(condition) =>
				condition.ruleType === "tautulli_watch_count" &&
				condition.parameters?.operator === "less_than",
		)
	) {
		return true;
	}
	return templateData.expression
		? expressionHasLegacyTautulliPredicate(templateData.expression.root)
		: false;
}

interface PositiveTautulliWatchCountFieldsProps {
	params: Record<string, unknown>;
	onParamsChange: (params: Record<string, unknown>) => void;
	allowLegacyOperator: boolean;
	inputClass: string;
	labelClass: string;
}

function PositiveTautulliWatchCountFields({
	params,
	onParamsChange,
	allowLegacyOperator,
	inputClass,
	labelClass,
}: PositiveTautulliWatchCountFieldsProps) {
	const operator = String(params.operator ?? "greater_than");
	const count = typeof params.count === "number" ? params.count : 1;
	const set = (key: string, value: unknown) => onParamsChange({ ...params, [key]: value });
	const isLegacyNegative = operator === "less_than";

	return (
		<div className="space-y-2">
			<div className="flex gap-2">
				<label className="block flex-1">
					<span className={labelClass}>Operator</span>
					<select
						value={operator}
						onChange={(event) => set("operator", event.target.value)}
						className={inputClass}
					>
						{allowLegacyOperator && <option value="less_than">Less than</option>}
						<option value="greater_than">Greater than</option>
					</select>
				</label>
				<label className="block w-24">
					<span className={labelClass}>Count</span>
					<input
						type="number"
						value={count}
						onChange={(event) => set("count", Number(event.target.value))}
						min={0}
						className={inputClass}
					/>
				</label>
			</div>
			<p className="text-xs text-muted-foreground">
				Matches only when verified positive plays exceed the count. Unknown history does not match.
			</p>
			{allowLegacyOperator && isLegacyNegative && (
				<p className="text-xs text-muted-foreground">
					The saved legacy predicate Less than is unsupported with current positive-only Tautulli
					evidence and is preserved until you change it.
				</p>
			)}
		</div>
	);
}

function getEditableExpressionError(
	nodes: EditableExpressionNode[],
	preserveSingleRoot: boolean,
): string | null {
	const hasImplicitRoot = !preserveSingleRoot || nodes.length !== 1;
	const stack = nodes.map((node) => ({ node, depth: hasImplicitRoot ? 2 : 1 }));
	let count = hasImplicitRoot ? 1 : 0;
	while (stack.length > 0) {
		const { node, depth } = stack.pop()!;
		count += 1;
		if (count > CLEANUP_RULE_EXPRESSION_MAX_NODES) {
			return `Rule expressions can contain at most ${CLEANUP_RULE_EXPRESSION_MAX_NODES} nodes.`;
		}
		if (depth > CLEANUP_RULE_EXPRESSION_MAX_DEPTH) {
			return `Rule expressions can be at most ${CLEANUP_RULE_EXPRESSION_MAX_DEPTH} levels deep.`;
		}
		if (node.type === "group") {
			if (node.children.length === 0) return "Every group must contain at least one condition.";
			stack.push(...node.children.map((child) => ({ node: child, depth: depth + 1 })));
		} else if (node.type === "not") {
			stack.push({ node: node.child, depth: depth + 1 });
		}
	}
	return null;
}

interface ExpressionNodeEditorProps {
	node: EditableExpressionNode;
	depth: number;
	onChange: (node: EditableExpressionNode) => void;
	onRemove: () => void;
	fieldOptions: CleanupFieldOptionsResponse | undefined;
	fieldOptionsLoading: boolean;
	positiveTautulliOnly: boolean;
	preserveLegacyTautulliOperator: boolean;
	inputClass: string;
	labelClass: string;
	displayLabel?: string;
}

function ExpressionNodeEditor({
	node,
	depth,
	onChange,
	onRemove,
	fieldOptions,
	fieldOptionsLoading,
	positiveTautulliOnly,
	preserveLegacyTautulliOperator,
	inputClass,
	labelClass,
	displayLabel,
}: ExpressionNodeEditorProps) {
	if (node.type === "condition") {
		const availableRuleTypes = RULE_TYPES.filter(
			(ruleType) => ruleType.value !== "composite",
		).filter((ruleType) => {
			if (!isTautulliRule(ruleType.value)) return true;
			if (fieldOptions?.hasTautulli) return true;
			if (positiveTautulliOnly && ruleType.value === "tautulli_watch_count") return true;
			return preserveLegacyTautulliOperator && ruleType.value === node.ruleType;
		});
		const showPositiveTautulliFields =
			positiveTautulliOnly && node.ruleType === "tautulli_watch_count";
		const allowLegacyTautulliOperator =
			showPositiveTautulliFields && node.params.operator === "less_than";
		return (
			<div className="rounded-lg border border-border/50 bg-card/20 p-3 space-y-2">
				<div className="flex items-center justify-between">
					<span className="text-xs font-medium text-muted-foreground">
						{displayLabel ?? "Condition"}
					</span>
					<button
						type="button"
						onClick={onRemove}
						className="text-xs text-muted-foreground hover:text-destructive transition-colors"
					>
						Remove
					</button>
				</div>
				<select
					aria-label="Condition type"
					value={node.ruleType}
					onChange={(event) => {
						const ruleType = event.target.value as Exclude<CleanupRuleType, "composite">;
						onChange({
							...node,
							ruleType,
							params: getConditionParamsForAvailability(ruleType, positiveTautulliOnly),
						});
					}}
					className={inputClass}
				>
					{availableRuleTypes.map((ruleType) => (
						<option key={ruleType.value} value={ruleType.value}>
							{ruleType.label}
						</option>
					))}
				</select>
				<p className="text-xs text-muted-foreground">
					{RULE_TYPE_MAP.get(node.ruleType)?.desc ?? ""}
				</p>
				{showPositiveTautulliFields ? (
					<PositiveTautulliWatchCountFields
						params={node.params}
						onParamsChange={(params) => onChange({ ...node, params })}
						allowLegacyOperator={allowLegacyTautulliOperator}
						inputClass={inputClass}
						labelClass={labelClass}
					/>
				) : (
					<ConditionParamsFields
						ruleType={node.ruleType}
						params={node.params}
						onParamsChange={(params) => onChange({ ...node, params })}
						fieldOptions={fieldOptions}
						fieldOptionsLoading={fieldOptionsLoading}
						inputClass={inputClass}
						labelClass={labelClass}
					/>
				)}
			</div>
		);
	}

	if (node.type === "not") {
		return (
			<div className="rounded-lg border border-amber-500/30 bg-amber-500/5 p-3 space-y-2">
				<div className="flex flex-wrap items-center justify-between gap-2">
					<span className="text-xs font-semibold text-amber-500">NOT</span>
					<div className="flex items-center gap-2">
						{node.child.type === "group" ? (
							<button
								type="button"
								onClick={() => onChange({ ...node, child: createConditionNode() })}
								className="text-xs text-muted-foreground hover:text-foreground transition-colors"
							>
								Use condition
							</button>
						) : (
							depth < CLEANUP_RULE_EXPRESSION_MAX_DEPTH - 1 && (
								<button
									type="button"
									onClick={() =>
										onChange({
											...node,
											child: {
												id: expressionNodeId(),
												type: "group",
												operator: "AND",
												children: [createConditionNode()],
											},
										})
									}
									className="text-xs text-muted-foreground hover:text-foreground transition-colors"
								>
									Use group
								</button>
							)
						)}
						<button
							type="button"
							onClick={onRemove}
							className="text-xs text-muted-foreground hover:text-destructive transition-colors"
						>
							Remove
						</button>
					</div>
				</div>
				<ExpressionNodeEditor
					node={node.child}
					depth={depth + 1}
					onChange={(child) => onChange({ ...node, child })}
					onRemove={() => onChange({ ...node, child: createConditionNode() })}
					fieldOptions={fieldOptions}
					fieldOptionsLoading={fieldOptionsLoading}
					positiveTautulliOnly={positiveTautulliOnly}
					preserveLegacyTautulliOperator={preserveLegacyTautulliOperator}
					inputClass={inputClass}
					labelClass={labelClass}
				/>
			</div>
		);
	}

	return (
		<div className="rounded-lg border border-blue-500/30 bg-blue-500/5 p-3 space-y-3">
			<div className="flex flex-wrap items-center justify-between gap-2">
				<div className="flex items-center gap-2">
					<span className="text-xs font-semibold">Group</span>
					{(["AND", "OR"] as const).map((operator) => (
						<button
							key={operator}
							type="button"
							aria-pressed={node.operator === operator}
							onClick={() => onChange({ ...node, operator })}
							className={`rounded border px-2 py-1 text-xs ${
								node.operator === operator
									? "border-blue-500 bg-blue-500/15 text-blue-400"
									: "border-border text-muted-foreground"
							}`}
						>
							{operator}
						</button>
					))}
				</div>
				<button
					type="button"
					onClick={onRemove}
					className="text-xs text-muted-foreground hover:text-destructive transition-colors"
				>
					Remove group
				</button>
			</div>
			<div className="space-y-2 border-l border-blue-500/30 pl-3">
				{node.children.map((child) => (
					<ExpressionNodeEditor
						key={child.id}
						node={child}
						depth={depth + 1}
						onChange={(nextChild) =>
							onChange({
								...node,
								children: node.children.map((current) =>
									current.id === child.id ? nextChild : current,
								),
							})
						}
						onRemove={() =>
							onChange({
								...node,
								children: node.children.filter((current) => current.id !== child.id),
							})
						}
						fieldOptions={fieldOptions}
						fieldOptionsLoading={fieldOptionsLoading}
						positiveTautulliOnly={positiveTautulliOnly}
						preserveLegacyTautulliOperator={preserveLegacyTautulliOperator}
						inputClass={inputClass}
						labelClass={labelClass}
					/>
				))}
			</div>
			<div className="flex flex-wrap gap-2">
				<button
					type="button"
					onClick={() => onChange({ ...node, children: [...node.children, createConditionNode()] })}
					className="rounded border border-dashed border-border px-2 py-1 text-xs text-muted-foreground"
				>
					+ Condition
				</button>
				{depth < CLEANUP_RULE_EXPRESSION_MAX_DEPTH - 1 && (
					<>
						<button
							type="button"
							onClick={() =>
								onChange({
									...node,
									children: [
										...node.children,
										{
											id: expressionNodeId(),
											type: "group",
											operator: "AND",
											children: [createConditionNode()],
										},
									],
								})
							}
							className="rounded border border-dashed border-border px-2 py-1 text-xs text-muted-foreground"
						>
							+ Group
						</button>
						<button
							type="button"
							onClick={() =>
								onChange({
									...node,
									children: [
										...node.children,
										{ id: expressionNodeId(), type: "not", child: createConditionNode() },
									],
								})
							}
							className="rounded border border-dashed border-border px-2 py-1 text-xs text-muted-foreground"
						>
							+ NOT
						</button>
					</>
				)}
			</div>
		</div>
	);
}

// ============================================================================
// Component
// ============================================================================

export function CleanupRuleDialog({
	open,
	onOpenChange,
	editRule,
	templateData,
	onSave,
	isSaving,
}: CleanupRuleDialogProps) {
	const { gradient } = useThemeGradient();
	const isEdit = !!editRule;
	const options = useCleanupFieldOptions(open);
	const fieldOptionsLoading = options.isLoading || options.isFetching;
	const fieldOptions = fieldOptionsLoading || options.isError ? undefined : options.data;
	const {
		data: allServices,
		isLoading: servicesLoading,
		isFetching: servicesFetching,
		isError: servicesError,
	} = useServicesQuery();
	const servicesAuthoritative =
		allServices !== undefined && !servicesLoading && !servicesFetching && !servicesError;
	const arrInstances = useMemo(
		() =>
			(allServices ?? []).filter(
				(s) => s.enabled && (s.service === "sonarr" || s.service === "radarr"),
			),
		[allServices],
	);
	const hasSeerr = useMemo(
		() => (allServices ?? []).some((s) => s.service === "seerr"),
		[allServices],
	);
	const positiveTautulliOnly =
		!fieldOptions?.hasTautulli && fieldOptions?.hasTautulliPositiveWatchCount === true;
	// Defaults belong to the dialog opening or a changed rule/template.
	// A background query may revoke options without resetting unsaved edits.
	const initialTautulliOperator = useEffectEvent(() =>
		positiveTautulliOnly ? "greater_than" : "less_than",
	);
	const preserveLegacyTautulliOperator = isEdit || templateHasLegacyTautulliPredicate(templateData);

	// ── Basic fields ────────────────────────────────────────────────
	const [name, setName] = useState("");
	const [ruleType, setRuleType] = useState<CleanupRuleType>("age");
	const [targetScope, setTargetScope] = useState<"series" | "episode">("series");
	const [enabled, setEnabled] = useState(true);
	const [expandedCategories, setExpandedCategories] = useState<Set<string>>(new Set(["content"]));

	// ── Params (varies by ruleType) ─────────────────────────────────
	const [days, setDays] = useState(180);
	const [ageOp, setAgeOp] = useState("older_than");
	const {
		control: sizeControl,
		getValues: getSizeValues,
		reset: resetSize,
	} = useForm<SizeRuleFormValues>({
		defaultValues: DEFAULT_SIZE_RULE_FIELDS,
		// Switching rule types within the create dialog keeps the Size draft.
		shouldUnregister: false,
	});
	const [score, setScore] = useState(5);
	const [scoreOp, setScoreOp] = useState("less_than");
	const [statuses, setStatuses] = useState("ended,deleted");
	const [genreOp, setGenreOp] = useState("includes_any");
	const [genres, setGenres] = useState("");
	const [yearOp, setYearOp] = useState("before");
	const [year, setYear] = useState(2000);
	const [yearFrom, setYearFrom] = useState(1990);
	const [yearTo, setYearTo] = useState(2010);
	const [profileNames, setProfileNames] = useState("");
	const [langOp, setLangOp] = useState("includes_any");
	const [languages, setLanguages] = useState("");
	const [seerrUserNames, setSeerrUserNames] = useState("");
	const [seerrReqAgeOp, setSeerrReqAgeOp] = useState("older_than");
	const [seerrReqAgeDays, setSeerrReqAgeDays] = useState(90);
	const [seerrReqStatuses, setSeerrReqStatuses] = useState("pending,declined");

	// ── File metadata params (multi-select arrays) ──────────────────
	const [videoCodecOp, setVideoCodecOp] = useState("is");
	const [audioCodecOp, setAudioCodecOp] = useState("is");
	const [selectedVideoCodecs, setSelectedVideoCodecs] = useState<string[]>([]);
	const [selectedAudioCodecs, setSelectedAudioCodecs] = useState<string[]>([]);
	const [resolutionOp, setResolutionOp] = useState("is");
	const [selectedResolutions, setSelectedResolutions] = useState<string[]>([]);
	const [hdrOp, setHdrOp] = useState("is");
	const [selectedHdrTypes, setSelectedHdrTypes] = useState<string[]>([]);
	const [cfScoreOp, setCfScoreOp] = useState("less_than");
	const [cfScore, setCfScore] = useState(0);
	const [runtimeOp, setRuntimeOp] = useState("greater_than");
	const [runtimeMinutes, setRuntimeMinutes] = useState(180);
	const [releaseGroupOp, setReleaseGroupOp] = useState("is");
	const [selectedReleaseGroups, setSelectedReleaseGroups] = useState<string[]>([]);

	// ── Enhanced Seerr params ────────────────────────────────────────
	const [seerrIs4k, setSeerrIs4k] = useState(true);
	const [seerrModifiedAgeOp, setSeerrModifiedAgeOp] = useState("older_than");
	const [seerrModifiedAgeDays, setSeerrModifiedAgeDays] = useState(90);
	const [seerrModifiedByUsers, setSeerrModifiedByUsers] = useState("");

	// ── Tautulli params ──────────────────────────────────────────────
	const [tautulliLastWatchedOp, setTautulliLastWatchedOp] = useState("older_than");
	const [tautulliLastWatchedDays, setTautulliLastWatchedDays] = useState(90);
	const [tautulliWatchCountOp, setTautulliWatchCountOp] = useState("less_than");
	const [tautulliWatchCount, setTautulliWatchCount] = useState(1);
	const [tautulliWatchedByOp, setTautulliWatchedByOp] = useState("includes_any");
	const [selectedTautulliUsers, setSelectedTautulliUsers] = useState<string[]>([]);

	// ── Plex params ─────────────────────────────────────────────────
	const [plexLastWatchedOp, setPlexLastWatchedOp] = useState("older_than");
	const [plexLastWatchedDays, setPlexLastWatchedDays] = useState(90);
	const [plexWatchCountOp, setPlexWatchCountOp] = useState("less_than");
	const [plexWatchCountVal, setPlexWatchCountVal] = useState(1);
	const [plexOnDeckVal, setPlexOnDeckVal] = useState(false);
	const [plexUserRatingOp, setPlexUserRatingOp] = useState("less_than");
	const [plexUserRatingVal, setPlexUserRatingVal] = useState(5);
	const [plexWatchedByOp, setPlexWatchedByOp] = useState("includes_any");
	const [selectedPlexUsers, setSelectedPlexUsers] = useState<string[]>([]);

	// ── Jellyfin params ─────────────────────────────────────────────
	const [jellyfinLastWatchedOp, setJellyfinLastWatchedOp] = useState("older_than");
	const [jellyfinLastWatchedDays, setJellyfinLastWatchedDays] = useState(90);
	const [jellyfinWatchCountOp, setJellyfinWatchCountOp] = useState("less_than");
	const [jellyfinWatchCountVal, setJellyfinWatchCountVal] = useState(1);
	const [jellyfinOnDeckVal, setJellyfinOnDeckVal] = useState(false);
	const [jellyfinUserRatingOp, setJellyfinUserRatingOp] = useState("less_than");
	const [jellyfinUserRatingVal, setJellyfinUserRatingVal] = useState(5);
	const [jellyfinWatchedByOp, setJellyfinWatchedByOp] = useState("includes_any");
	const [selectedJellyfinUsers, setSelectedJellyfinUsers] = useState<string[]>([]);
	const [jellyfinAddedAtOp, setJellyfinAddedAtOp] = useState("older_than");
	const [jellyfinAddedAtDays, setJellyfinAddedAtDays] = useState(90);

	// ── Action (Phase A) ────────────────────────────────────────────
	const [action, setAction] = useState<"delete" | "unmonitor" | "delete_files">("delete");
	const [scanMediaServerAfterDelete, setScanMediaServerAfterDelete] = useState(false);

	// ── Composite mode (Phase B) ────────────────────────────────────
	const [isComposite, setIsComposite] = useState(false);
	const [compositeOperator, setCompositeOperator] = useState<"AND" | "OR">("AND");
	const [conditions, setConditions] = useState<EditableExpressionNode[]>([]);
	const [preserveExpressionRoot, setPreserveExpressionRoot] = useState(false);

	// ── New rule params (Phase C) ───────────────────────────────────
	const [imdbRatingOp, setImdbRatingOp] = useState("less_than");
	const [imdbRatingScore, setImdbRatingScore] = useState(5);
	const [filePathOp, setFilePathOp] = useState("matches");
	const [filePathPattern, setFilePathPattern] = useState("");
	const [filePathField, setFilePathField] = useState("path");
	const [seerrIsRequested, setSeerrIsRequested] = useState(true);
	const [seerrRequestCountOp, setSeerrRequestCountOp] = useState("less_than");
	const [seerrRequestCountVal, setSeerrRequestCountVal] = useState(1);
	const [audioChannelsOp, setAudioChannelsOp] = useState("less_than");
	const [audioChannelsVal, setAudioChannelsVal] = useState(6);
	const [tagMatchOp, setTagMatchOp] = useState("includes_any");
	const [selectedTagIds, setSelectedTagIds] = useState<number[]>([]);

	// ── Plex collections & labels (Phase D) ─────────────────────────
	const [plexCollectionOp, setPlexCollectionOp] = useState("in");
	const [selectedPlexCollections, setSelectedPlexCollections] = useState<string[]>([]);
	const [plexLabelOp, setPlexLabelOp] = useState("has_any");
	const [selectedPlexLabels, setSelectedPlexLabels] = useState<string[]>([]);
	const [plexAddedAtOp, setPlexAddedAtOp] = useState("older_than");
	const [plexAddedAtDays, setPlexAddedAtDays] = useState(90);

	// ── Phase 2/3 behavior params (shared object pattern) ─────────
	const [behaviorParams, setBehaviorParams] = useState<Record<string, unknown>>({});

	// ── Retention mode ─────────────────────────────────────────────
	const [retentionMode, setRetentionMode] = useState(false);

	// ── Rejection-memory override (issue #474) ────────────────────
	// When `useGlobalRejectionMemory` is true the rule inherits the config
	// default; when false, this rule's own value applies. Encoding mirrors
	// the config: 0 = off, N>0 = days, null = forever.
	const [useGlobalRejectionMemory, setUseGlobalRejectionMemory] = useState(true);
	const [rejectionMode, setRejectionMode] = useState<"off" | "days" | "forever">("off");
	const [rejectionDays, setRejectionDays] = useState("30");

	// ── Composite validation ────────────────────────────────────────
	const [compositeError, setCompositeError] = useState<string | null>(null);

	// ── Scope / Exclusions ──────────────────────────────────────────
	const [serviceFilter, setServiceFilter] = useState<string[]>([]);
	const [instanceFilter, setInstanceFilter] = useState<string[]>([]);
	const [imdbScopeEmptiedByPruning, setImdbScopeEmptiedByPruning] = useState(false);
	const [selectedPlexLibraries, setSelectedPlexLibraries] = useState<string[]>([]);
	const [excludeTags, setExcludeTags] = useState<number[]>([]);
	const [excludeTitles, setExcludeTitles] = useState("");
	const compositeConditions = isComposite ? expressionConditions(conditions) : [];
	const requiresRadarrRatings =
		targetScope === "series" &&
		(isComposite
			? compositeConditions.some((condition) => condition.ruleType === "imdb_rating")
			: ruleType === "imdb_rating");
	const imdbInstanceScopeError = !requiresRadarrRatings
		? null
		: imdbScopeEmptiedByPruning && instanceFilter.length === 0
			? "The saved IMDb instance scope contained only Sonarr instances. Select an enabled Radarr instance before saving."
			: instanceFilter.length > 0 && !servicesAuthoritative
				? "Service instances must finish loading successfully before this IMDb scope can be saved."
				: instanceFilter.length > 0
					? (() => {
							const invalidIds = instanceFilter.filter((id) => {
								const instance = allServices?.find((candidate) => candidate.id === id);
								return instance?.service !== "radarr" || !instance.enabled;
							});
							return invalidIds.length > 0
								? "Every selected IMDb instance must be an enabled Radarr instance. Unknown and disabled selections are preserved until they can be corrected."
								: null;
						})()
					: null;

	useEffect(() => {
		if (!open || !requiresRadarrRatings) return;
		setServiceFilter((current) =>
			current.length === 1 && current[0] === "radarr" ? current : ["radarr"],
		);
		if (!servicesAuthoritative || !allServices) return;
		setInstanceFilter((current) => {
			const next = current.filter((id) => {
				const instance = allServices.find((candidate) => candidate.id === id);
				return instance?.service !== "sonarr";
			});
			if (current.length > 0 && next.length === 0 && next.length !== current.length) {
				setImdbScopeEmptiedByPruning(true);
			}
			return next.length === current.length && next.every((id, index) => id === current[index])
				? current
				: next;
		});
	}, [allServices, open, requiresRadarrRatings, servicesAuthoritative]);

	// ── Pre-populate on edit ────────────────────────────────────────
	useEffect(() => {
		if (!open) return;
		setImdbScopeEmptiedByPruning(false);
		if (editRule) {
			setName(editRule.name);
			setRuleType(editRule.ruleType);
			setTargetScope(editRule.targetScope ?? "series");
			setEnabled(editRule.enabled);
			setAction((editRule.action as "delete" | "unmonitor" | "delete_files") ?? "delete");
			setScanMediaServerAfterDelete(editRule.scanMediaServerAfterDelete ?? false);
			setRetentionMode(editRule.retentionMode ?? false);
			setUseGlobalRejectionMemory(editRule.useGlobalRejectionMemory ?? true);
			setRejectionMode(
				editRule.rejectionMemoryDays === null
					? "forever"
					: editRule.rejectionMemoryDays === 0 || editRule.rejectionMemoryDays === undefined
						? "off"
						: "days",
			);
			if (editRule.rejectionMemoryDays && editRule.rejectionMemoryDays > 0) {
				setRejectionDays(String(editRule.rejectionMemoryDays));
			}
			// Composite mode
			if (editRule.expression) {
				setIsComposite(true);
				if (editRule.expression.root.type === "group") {
					setPreserveExpressionRoot(false);
					setCompositeOperator(editRule.expression.root.operator);
					setConditions(editRule.expression.root.children.map(toEditableExpression));
				} else {
					setPreserveExpressionRoot(true);
					setCompositeOperator("AND");
					setConditions([toEditableExpression(editRule.expression.root)]);
				}
			} else if (editRule.operator && editRule.conditions) {
				setIsComposite(true);
				setPreserveExpressionRoot(false);
				setCompositeOperator(editRule.operator as "AND" | "OR");
				setConditions(
					(
						editRule.conditions as Array<{
							ruleType: CleanupRuleType;
							parameters: Record<string, unknown>;
						}>
					).map((c) => ({
						id: expressionNodeId(),
						type: "condition" as const,
						ruleType: c.ruleType as Exclude<CleanupRuleType, "composite">,
						params: c.parameters ?? {},
					})),
				);
			} else {
				setIsComposite(false);
				setPreserveExpressionRoot(false);
				setCompositeOperator("AND");
				setConditions([]);
			}
			const activeCat = RULE_CATEGORIES.find((c) => c.types.includes(editRule.ruleType));
			setExpandedCategories(new Set([activeCat?.id ?? "content"]));

			const p = editRule.parameters as Record<string, unknown>;
			switch (editRule.ruleType) {
				case "age":
					setAgeOp((p.operator as string) ?? "older_than");
					setDays((p.days as number) ?? 180);
					break;
				case "size":
					resetSize({
						sizeOp: (p.operator as string) ?? DEFAULT_SIZE_RULE_FIELDS.sizeOp,
						sizeGb: (p.sizeGb as number) ?? DEFAULT_SIZE_RULE_FIELDS.sizeGb,
					});
					break;
				case "rating":
					setScoreOp((p.operator as string) ?? "less_than");
					setScore((p.score as number) ?? 5);
					break;
				case "status":
					setStatuses(
						Array.isArray(p.statuses) ? (p.statuses as string[]).join(", ") : "ended,deleted",
					);
					break;
				case "genre":
					setGenreOp((p.operator as string) ?? "includes_any");
					setGenres(Array.isArray(p.genres) ? (p.genres as string[]).join(", ") : "");
					break;
				case "year_range":
					setYearOp((p.operator as string) ?? "before");
					setYear((p.year as number) ?? 2000);
					setYearFrom((p.yearFrom as number) ?? 1990);
					setYearTo((p.yearTo as number) ?? 2010);
					break;
				case "quality_profile":
					setProfileNames(
						Array.isArray(p.profileNames) ? (p.profileNames as string[]).join(", ") : "",
					);
					break;
				case "language":
					setLangOp((p.operator as string) ?? "includes_any");
					setLanguages(Array.isArray(p.languages) ? (p.languages as string[]).join(", ") : "");
					break;
				case "seerr_requested_by":
					setSeerrUserNames(Array.isArray(p.userNames) ? (p.userNames as string[]).join(", ") : "");
					break;
				case "seerr_request_age":
					setSeerrReqAgeOp((p.operator as string) ?? "older_than");
					setSeerrReqAgeDays((p.days as number) ?? 90);
					break;
				case "seerr_request_status":
					setSeerrReqStatuses(
						Array.isArray(p.statuses) ? (p.statuses as string[]).join(", ") : "pending,declined",
					);
					break;
				// File metadata rules — arrays directly
				case "video_codec":
					setVideoCodecOp((p.operator as string) ?? "is");
					setSelectedVideoCodecs(Array.isArray(p.codecs) ? (p.codecs as string[]) : []);
					break;
				case "audio_codec":
					setAudioCodecOp((p.operator as string) ?? "is");
					setSelectedAudioCodecs(Array.isArray(p.codecs) ? (p.codecs as string[]) : []);
					break;
				case "resolution":
					setResolutionOp((p.operator as string) ?? "is");
					setSelectedResolutions(Array.isArray(p.resolutions) ? (p.resolutions as string[]) : []);
					break;
				case "hdr_type":
					setHdrOp((p.operator as string) ?? "is");
					setSelectedHdrTypes(Array.isArray(p.types) ? (p.types as string[]) : []);
					break;
				case "custom_format_score":
					setCfScoreOp((p.operator as string) ?? "less_than");
					setCfScore((p.score as number) ?? 0);
					break;
				case "runtime":
					setRuntimeOp((p.operator as string) ?? "greater_than");
					setRuntimeMinutes((p.minutes as number) ?? 180);
					break;
				case "release_group":
					setReleaseGroupOp((p.operator as string) ?? "is");
					setSelectedReleaseGroups(Array.isArray(p.groups) ? (p.groups as string[]) : []);
					break;
				// Enhanced Seerr rules
				case "seerr_is_4k":
					setSeerrIs4k((p.is4k as boolean) ?? true);
					break;
				case "seerr_request_modified_age":
					setSeerrModifiedAgeOp((p.operator as string) ?? "older_than");
					setSeerrModifiedAgeDays((p.days as number) ?? 90);
					break;
				case "seerr_modified_by":
					setSeerrModifiedByUsers(
						Array.isArray(p.userNames) ? (p.userNames as string[]).join(", ") : "",
					);
					break;
				// Tautulli rules
				case "tautulli_last_watched":
					setTautulliLastWatchedOp((p.operator as string) ?? "older_than");
					setTautulliLastWatchedDays((p.days as number) ?? 90);
					break;
				case "tautulli_watch_count":
					setTautulliWatchCountOp((p.operator as string) ?? "less_than");
					setTautulliWatchCount((p.count as number) ?? 1);
					break;
				case "tautulli_watched_by":
					setTautulliWatchedByOp((p.operator as string) ?? "includes_any");
					setSelectedTautulliUsers(Array.isArray(p.userNames) ? (p.userNames as string[]) : []);
					break;
				// Plex rules
				case "plex_last_watched":
					setPlexLastWatchedOp((p.operator as string) ?? "older_than");
					setPlexLastWatchedDays((p.days as number) ?? 90);
					break;
				case "plex_watch_count":
					setPlexWatchCountOp((p.operator as string) ?? "less_than");
					setPlexWatchCountVal((p.count as number) ?? 1);
					break;
				case "plex_on_deck":
					setPlexOnDeckVal((p.isDeck as boolean) ?? false);
					break;
				case "plex_user_rating":
					setPlexUserRatingOp((p.operator as string) ?? "less_than");
					setPlexUserRatingVal((p.rating as number) ?? 5);
					break;
				case "plex_watched_by":
					setPlexWatchedByOp((p.operator as string) ?? "includes_any");
					setSelectedPlexUsers(Array.isArray(p.userNames) ? (p.userNames as string[]) : []);
					break;
				// Phase C: new rule types
				case "imdb_rating":
					setImdbRatingOp((p.operator as string) ?? "less_than");
					setImdbRatingScore((p.score as number) ?? 5);
					break;
				case "file_path":
					setFilePathOp((p.operator as string) ?? "matches");
					setFilePathPattern((p.pattern as string) ?? "");
					setFilePathField((p.field as string) ?? "path");
					break;
				case "seerr_is_requested":
					setSeerrIsRequested((p.isRequested as boolean) ?? true);
					break;
				case "seerr_request_count":
					setSeerrRequestCountOp((p.operator as string) ?? "less_than");
					setSeerrRequestCountVal((p.count as number) ?? 1);
					break;
				case "audio_channels":
					setAudioChannelsOp((p.operator as string) ?? "less_than");
					setAudioChannelsVal((p.channels as number) ?? 6);
					break;
				case "tag_match":
					setTagMatchOp((p.operator as string) ?? "includes_any");
					setSelectedTagIds(Array.isArray(p.tagIds) ? (p.tagIds as number[]) : []);
					break;
				// Phase D: Plex collections & labels
				case "plex_collection":
					setPlexCollectionOp((p.operator as string) ?? "in");
					setSelectedPlexCollections(
						Array.isArray(p.collections) ? (p.collections as string[]) : [],
					);
					break;
				case "plex_label":
					setPlexLabelOp((p.operator as string) ?? "has_any");
					setSelectedPlexLabels(Array.isArray(p.labels) ? (p.labels as string[]) : []);
					break;
				case "plex_added_at":
					setPlexAddedAtOp((p.operator as string) ?? "older_than");
					setPlexAddedAtDays((p.days as number) ?? 90);
					break;
				// Jellyfin rules
				case "jellyfin_last_watched":
					setJellyfinLastWatchedOp((p.operator as string) ?? "older_than");
					setJellyfinLastWatchedDays((p.days as number) ?? 90);
					break;
				case "jellyfin_watch_count":
					setJellyfinWatchCountOp((p.operator as string) ?? "less_than");
					setJellyfinWatchCountVal((p.count as number) ?? 1);
					break;
				case "jellyfin_on_deck":
					setJellyfinOnDeckVal((p.isDeck as boolean) ?? false);
					break;
				case "jellyfin_user_rating":
					setJellyfinUserRatingOp((p.operator as string) ?? "less_than");
					setJellyfinUserRatingVal((p.rating as number) ?? 5);
					break;
				case "jellyfin_watched_by":
					setJellyfinWatchedByOp((p.operator as string) ?? "includes_any");
					setSelectedJellyfinUsers(Array.isArray(p.userNames) ? (p.userNames as string[]) : []);
					break;
				case "jellyfin_added_at":
					setJellyfinAddedAtOp((p.operator as string) ?? "older_than");
					setJellyfinAddedAtDays((p.days as number) ?? 90);
					break;
				// Phase 2/3: Behavior analysis (delegate to behaviorParams)
				case "plex_episode_completion":
				case "jellyfin_episode_completion":
				case "user_retention":
				case "staleness_score":
				case "recently_active":
				case "tmdb_list_member":
				case "trakt_list_member":
					setBehaviorParams(p);
					break;
			}

			setServiceFilter(editRule.serviceFilter ?? []);
			setInstanceFilter(editRule.instanceFilter ?? []);
			setSelectedPlexLibraries(editRule.plexLibraryFilter ?? []);
			setExcludeTags(editRule.excludeTags ?? []);
			setExcludeTitles(editRule.excludeTitles ? editRule.excludeTitles.join(", ") : "");
			if (editRule.targetScope === "episode") {
				setRuleType("plex_watch_count");
				setPlexWatchCountOp("greater_than");
				setServiceFilter(["sonarr"]);
				setInstanceFilter(editRule.instanceFilter ?? []);
				setSelectedPlexLibraries([]);
				setIsComposite(false);
				setPreserveExpressionRoot(false);
				setConditions([]);
				setRetentionMode(false);
			}
		} else {
			// Reset to defaults for create mode
			setName("");
			setRuleType("age");
			setTargetScope("series");
			setEnabled(true);
			setExpandedCategories(new Set(["content"]));
			setDays(180);
			setAgeOp("older_than");
			resetSize(DEFAULT_SIZE_RULE_FIELDS);
			setScore(5);
			setScoreOp("less_than");
			setStatuses("ended,deleted");
			setGenreOp("includes_any");
			setGenres("");
			setYearOp("before");
			setYear(2000);
			setYearFrom(1990);
			setYearTo(2010);
			setProfileNames("");
			setLangOp("includes_any");
			setLanguages("");
			setSeerrUserNames("");
			setSeerrReqAgeOp("older_than");
			setSeerrReqAgeDays(90);
			setSeerrReqStatuses("pending,declined");
			// File metadata defaults
			setVideoCodecOp("is");
			setAudioCodecOp("is");
			setSelectedVideoCodecs([]);
			setSelectedAudioCodecs([]);
			setResolutionOp("is");
			setSelectedResolutions([]);
			setHdrOp("is");
			setSelectedHdrTypes([]);
			setCfScoreOp("less_than");
			setCfScore(0);
			setRuntimeOp("greater_than");
			setRuntimeMinutes(180);
			setReleaseGroupOp("is");
			setSelectedReleaseGroups([]);
			// Enhanced Seerr defaults
			setSeerrIs4k(true);
			setSeerrModifiedAgeOp("older_than");
			setSeerrModifiedAgeDays(90);
			setSeerrModifiedByUsers("");
			// Tautulli defaults
			setTautulliLastWatchedOp("older_than");
			setTautulliLastWatchedDays(90);
			setTautulliWatchCountOp(initialTautulliOperator());
			setTautulliWatchCount(1);
			setTautulliWatchedByOp("includes_any");
			setSelectedTautulliUsers([]);
			// Plex defaults
			setPlexLastWatchedOp("older_than");
			setPlexLastWatchedDays(90);
			setPlexWatchCountOp("less_than");
			setPlexWatchCountVal(1);
			setPlexOnDeckVal(false);
			setPlexUserRatingOp("less_than");
			setPlexUserRatingVal(5);
			setPlexWatchedByOp("includes_any");
			setSelectedPlexUsers([]);
			// Jellyfin defaults
			setJellyfinLastWatchedOp("older_than");
			setJellyfinLastWatchedDays(90);
			setJellyfinWatchCountOp("less_than");
			setJellyfinWatchCountVal(1);
			setJellyfinOnDeckVal(false);
			setJellyfinUserRatingOp("less_than");
			setJellyfinUserRatingVal(5);
			setJellyfinWatchedByOp("includes_any");
			setSelectedJellyfinUsers([]);
			setJellyfinAddedAtOp("older_than");
			setJellyfinAddedAtDays(90);
			// Phase A/B
			setAction("delete");
			setScanMediaServerAfterDelete(false);
			setRetentionMode(false);
			setIsComposite(false);
			setPreserveExpressionRoot(false);
			setCompositeOperator("AND");
			setConditions([]);
			// Phase C
			setImdbRatingOp("less_than");
			setImdbRatingScore(5);
			setFilePathOp("matches");
			setFilePathPattern("");
			setFilePathField("path");
			setSeerrIsRequested(true);
			setSeerrRequestCountOp("less_than");
			setSeerrRequestCountVal(1);
			setAudioChannelsOp("less_than");
			setAudioChannelsVal(6);
			setTagMatchOp("includes_any");
			setSelectedTagIds([]);
			setCompositeError(null);
			// Phase D
			setPlexCollectionOp("in");
			setSelectedPlexCollections([]);
			setPlexLabelOp("has_any");
			setSelectedPlexLabels([]);
			setPlexAddedAtOp("older_than");
			setPlexAddedAtDays(90);
			setBehaviorParams({});
			setServiceFilter([]);
			setInstanceFilter([]);
			setSelectedPlexLibraries([]);
			setExcludeTags([]);
			setExcludeTitles("");

			// Overlay template data on top of defaults (create mode only)
			if (templateData) {
				setName(templateData.name);
				setTargetScope(templateData.targetScope ?? "series");
				setAction((templateData.action as "delete" | "unmonitor" | "delete_files") ?? "delete");
				setScanMediaServerAfterDelete(templateData.scanMediaServerAfterDelete ?? false);
				setRetentionMode(templateData.retentionMode ?? false);
				if (templateData.serviceFilter) {
					setServiceFilter(templateData.serviceFilter);
				}
				if (templateData.expression) {
					setIsComposite(true);
					setRuleType("composite");
					if (templateData.expression.root.type === "group") {
						setPreserveExpressionRoot(false);
						setCompositeOperator(templateData.expression.root.operator);
						setConditions(templateData.expression.root.children.map(toEditableExpression));
					} else {
						setPreserveExpressionRoot(true);
						setCompositeOperator("AND");
						setConditions([toEditableExpression(templateData.expression.root)]);
					}
				} else if (templateData.operator && templateData.conditions) {
					// Composite template
					setIsComposite(true);
					setPreserveExpressionRoot(false);
					setCompositeOperator(templateData.operator as "AND" | "OR");
					setRuleType("composite");
					setConditions(
						templateData.conditions.map((c) => ({
							id: expressionNodeId(),
							type: "condition" as const,
							ruleType: c.ruleType as Exclude<CleanupRuleType, "composite">,
							params: c.parameters ?? {},
						})),
					);
				} else if (templateData.ruleType && templateData.ruleType !== "composite") {
					// Single-rule template
					setRuleType(templateData.ruleType);
					const activeCat = RULE_CATEGORIES.find((c) => c.types.includes(templateData.ruleType));
					if (activeCat) {
						setExpandedCategories(new Set([activeCat.id]));
					}
					const p = templateData.parameters ?? {};
					switch (templateData.ruleType) {
						case "tautulli_watch_count":
							setTautulliWatchCountOp((p.operator as string) ?? initialTautulliOperator());
							setTautulliWatchCount((p.count as number) ?? 1);
							break;
						case "staleness_score":
						case "plex_episode_completion":
						case "jellyfin_episode_completion":
						case "user_retention":
						case "recently_active":
						case "tmdb_list_member":
						case "trakt_list_member":
							setBehaviorParams(p);
							break;
					}
				}
				if (templateData.targetScope === "episode") {
					setRuleType("plex_watch_count");
					setPlexWatchCountOp("greater_than");
					setServiceFilter(["sonarr"]);
					setInstanceFilter([]);
					setSelectedPlexLibraries([]);
					setIsComposite(false);
					setPreserveExpressionRoot(false);
					setConditions([]);
					setRetentionMode(false);
				}
			}
		}
	}, [open, editRule, templateData, resetSize]);

	// ── Build parameters (delegates to extracted pure function) ─────
	const buildParamsState: Omit<BuildParamsState, "sizeOp" | "sizeGb"> = {
		ruleType,
		ageOp,
		days,
		scoreOp,
		score,
		statuses,
		genreOp,
		genres,
		yearOp,
		year,
		yearFrom,
		yearTo,
		profileNames,
		langOp,
		languages,
		seerrUserNames,
		seerrReqAgeOp,
		seerrReqAgeDays,
		seerrReqStatuses,
		videoCodecOp,
		selectedVideoCodecs,
		audioCodecOp,
		selectedAudioCodecs,
		resolutionOp,
		selectedResolutions,
		hdrOp,
		selectedHdrTypes,
		cfScoreOp,
		cfScore,
		runtimeOp,
		runtimeMinutes,
		releaseGroupOp,
		selectedReleaseGroups,
		seerrIs4k,
		seerrModifiedAgeOp,
		seerrModifiedAgeDays,
		seerrModifiedByUsers,
		tautulliLastWatchedOp,
		tautulliLastWatchedDays,
		tautulliWatchCountOp,
		tautulliWatchCount,
		tautulliWatchedByOp,
		selectedTautulliUsers,
		plexLastWatchedOp,
		plexLastWatchedDays,
		plexWatchCountOp,
		plexWatchCountVal,
		plexOnDeckVal,
		plexUserRatingOp,
		plexUserRatingVal,
		plexWatchedByOp,
		selectedPlexUsers,
		imdbRatingOp,
		imdbRatingScore,
		filePathOp,
		filePathPattern,
		filePathField,
		seerrIsRequested,
		seerrRequestCountOp,
		seerrRequestCountVal,
		audioChannelsOp,
		audioChannelsVal,
		tagMatchOp,
		selectedTagIds,
		plexCollectionOp,
		selectedPlexCollections,
		plexLabelOp,
		selectedPlexLabels,
		plexAddedAtOp,
		plexAddedAtDays,
		jellyfinLastWatchedOp,
		jellyfinLastWatchedDays,
		jellyfinWatchCountOp,
		jellyfinWatchCountVal,
		jellyfinOnDeckVal,
		jellyfinUserRatingOp,
		jellyfinUserRatingVal,
		jellyfinWatchedByOp,
		selectedJellyfinUsers,
		jellyfinAddedAtOp,
		jellyfinAddedAtDays,
		behaviorParams,
	};
	const buildParams = () => buildParamsPure({ ...buildParamsState, ...getSizeValues() });

	const selectTargetScope = (scope: "series" | "episode") => {
		// Scope determines the rule's supported type, filters, and action
		// semantics. Treat it as immutable during edit just like ruleType;
		// changing scope belongs in a new rule rather than silently replacing
		// the existing rule's configuration.
		if (isEdit) return;
		setTargetScope(scope);
		if (scope === "episode") {
			setRuleType("plex_watch_count");
			setPlexWatchCountOp("greater_than");
			setServiceFilter(["sonarr"]);
			setInstanceFilter((current) =>
				current.filter((id) =>
					arrInstances.some((instance) => instance.id === id && instance.service === "sonarr"),
				),
			);
			setSelectedPlexLibraries([]);
			setIsComposite(false);
			setPreserveExpressionRoot(false);
			setConditions([]);
			setCompositeError(null);
			setRetentionMode(false);
			setExpandedCategories(new Set(["plex"]));
		}
	};

	const missingWatchedByUsers =
		targetScope === "series" &&
		(isComposite
			? compositeConditions.some(
					(condition) =>
						(condition.ruleType === "plex_watched_by" ||
							condition.ruleType === "tautulli_watched_by") &&
						!getValidViewerNames(condition.params.userNames)?.length,
				)
			: (ruleType === "plex_watched_by" && !getValidViewerNames(selectedPlexUsers)?.length) ||
				(ruleType === "tautulli_watched_by" &&
					!getValidViewerNames(selectedTautulliUsers)?.length));

	const handleSubmit = (e: React.FormEvent) => {
		e.preventDefault();
		if (imdbInstanceScopeError || missingWatchedByUsers) return;
		const isEpisodeScope = targetScope === "episode";
		if (!isEpisodeScope && isComposite && conditions.length === 0) {
			setCompositeError("Composite rules must have at least one condition");
			return;
		}
		if (!isEpisodeScope && isComposite) {
			const expressionError = getEditableExpressionError(conditions, preserveExpressionRoot);
			if (expressionError) {
				setCompositeError(expressionError);
				return;
			}
		}
		// Validate composite conditions have required fields filled in
		if (!isEpisodeScope && isComposite) {
			for (const cond of compositeConditions) {
				const p = cond.params;
				if (
					(cond.ruleType === "seerr_requested_by" ||
						cond.ruleType === "jellyfin_watched_by" ||
						cond.ruleType === "seerr_modified_by") &&
					Array.isArray(p.userNames) &&
					p.userNames.length === 0
				) {
					setCompositeError(
						"Each condition that targets users must have at least one username selected.",
					);
					return;
				}
			}
		}
		setCompositeError(null);
		// Issue #474: encode the per-rule rejection-memory choice. Same scheme
		// as the config: 0 = off, N>0 = days, null = forever. Only sent when
		// the override toggle is on; otherwise the rule inherits the config.
		const ruleRejectionDays =
			rejectionMode === "forever"
				? null
				: rejectionMode === "days"
					? Math.max(1, Math.min(36500, Number(rejectionDays) || 30))
					: 0;
		const isLegacyFlatComposite =
			!isEpisodeScope &&
			isComposite &&
			!preserveExpressionRoot &&
			conditions.every(
				(node): node is Extract<EditableExpressionNode, { type: "condition" }> =>
					node.type === "condition",
			);
		const base = {
			name,
			targetScope,
			ruleType: isEpisodeScope
				? ("plex_watch_count" as const)
				: isComposite
					? ("composite" as const)
					: ruleType,
			enabled,
			priority: editRule?.priority ?? 0,
			parameters: isEpisodeScope
				? { operator: "greater_than", count: plexWatchCountVal }
				: isComposite
					? {}
					: buildParams(),
			action,
			scanMediaServerAfterDelete:
				!retentionMode && (action === "delete" || action === "delete_files")
					? scanMediaServerAfterDelete
					: false,
			retentionMode: isEpisodeScope ? false : retentionMode,
			useGlobalRejectionMemory,
			// When override is off, omit `rejectionMemoryDays` from the payload
			// entirely. The PATCH route's `!== undefined` discipline preserves
			// the stored value, so toggling override off→on later won't have
			// silently zeroed the user's prior days/forever choice. On create
			// the route defaults `undefined` to `0`, which is the right
			// pre-#474 behavior when override is off.
			...(useGlobalRejectionMemory ? {} : { rejectionMemoryDays: ruleRejectionDays }),
			serviceFilter: isEpisodeScope
				? ["sonarr"]
				: requiresRadarrRatings
					? ["radarr"]
					: serviceFilter.length > 0
						? serviceFilter
						: null,
			instanceFilter: instanceFilter.length > 0 ? instanceFilter : null,
			excludeTags: excludeTags.length > 0 ? excludeTags : null,
			excludeTitles: excludeTitles.trim() ? splitCsv(excludeTitles) : null,
			plexLibraryFilter:
				!isEpisodeScope && selectedPlexLibraries.length > 0 ? selectedPlexLibraries : null,
			operator: isLegacyFlatComposite ? compositeOperator : null,
			conditions: isLegacyFlatComposite
				? conditions.map((condition) => ({
						ruleType: condition.ruleType,
						parameters: condition.params,
					}))
				: null,
			expression:
				!isEpisodeScope && isComposite && !isLegacyFlatComposite
					? {
							version: 1 as const,
							root:
								preserveExpressionRoot && conditions.length === 1
									? toCleanupExpression(conditions[0]!)
									: {
											type: "group" as const,
											operator: compositeOperator,
											children: conditions.map(toCleanupExpression),
										},
						}
					: null,
		};
		onSave(base as CreateCleanupRule);
	};

	const toggleService = (service: string) => {
		setServiceFilter((prev) =>
			prev.includes(service) ? prev.filter((s) => s !== service) : [...prev, service],
		);
	};

	const toggleCategory = (id: string) => {
		setExpandedCategories((prev) => {
			const next = new Set(prev);
			if (next.has(id)) next.delete(id);
			else next.add(id);
			return next;
		});
	};

	const inputStyles = getInputStyles(gradient);

	const inputClass = `${inputStyles.base} focus:outline-hidden`;
	const labelClass = "text-xs text-muted-foreground block mb-1";

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent className="max-w-2xl max-h-[85vh] overflow-y-auto">
				<DialogHeader>
					<DialogTitle>{isEdit ? "Edit Rule" : "New Cleanup Rule"}</DialogTitle>
					<DialogDescription>
						{isEdit
							? "Modify the rule settings and click Save."
							: "Configure when items should be flagged for cleanup."}
					</DialogDescription>
				</DialogHeader>

				<PlexQueryEvidenceNotice
					evidence={fieldOptions?.plexEvidence}
					label="Cleanup Plex selectors"
				/>

				{!isEdit && templateData && (
					<div className="rounded-lg border border-blue-500/20 bg-blue-500/10 px-3 py-2 text-xs text-blue-400">
						{templateData.conditions?.some((c) => "userNames" in (c.parameters ?? {}))
							? "Template applied. Fill in the usernames in each condition below, then save."
							: "Template applied. Review the settings below and save when ready."}
					</div>
				)}

				<form
					onSubmit={handleSubmit}
					className="space-y-5 mt-2"
					onFocus={(e) => {
						const t = e.target;
						if (
							(t instanceof HTMLInputElement && t.type !== "checkbox") ||
							t instanceof HTMLSelectElement
						) {
							inputStyles.applyFocus(t);
						}
					}}
					onBlur={(e) => {
						const t = e.target;
						if (
							(t instanceof HTMLInputElement && t.type !== "checkbox") ||
							t instanceof HTMLSelectElement
						) {
							inputStyles.removeFocus(t);
						}
					}}
				>
					{/* ── Basic Section ─────────────────────────────── */}
					<div className="space-y-4">
						<label className="block">
							<span className={labelClass}>Rule Name</span>
							<input
								type="text"
								value={name}
								onChange={(e) => setName(e.target.value)}
								placeholder="e.g., Old low-rated movies"
								required
								className={inputClass}
							/>
						</label>

						<div className="flex items-center justify-between">
							<span className="text-sm font-medium">Enabled</span>
							<Switch
								checked={enabled}
								onCheckedChange={setEnabled}
								style={enabled ? { backgroundColor: gradient.from } : undefined}
							/>
						</div>

						<div>
							<span className={labelClass}>Target</span>
							<div className="grid grid-cols-2 gap-2 mt-1.5">
								{(["series", "episode"] as const).map((scope) => (
									<button
										key={scope}
										type="button"
										onClick={() => selectTargetScope(scope)}
										disabled={isEdit}
										aria-pressed={targetScope === scope}
										title={
											isEdit ? "Target scope cannot be changed while editing a rule" : undefined
										}
										className="rounded-lg border px-3 py-2 text-left transition-all duration-200 disabled:cursor-not-allowed disabled:opacity-60"
										style={
											targetScope === scope
												? {
														borderColor: gradient.from,
														backgroundColor: gradient.fromLight,
														color: gradient.from,
													}
												: { borderColor: "var(--color-border)" }
										}
									>
										<span className="block text-sm font-medium">
											{scope === "series" ? "Series" : "Episodes"}
										</span>
										<span className="block text-xs opacity-80">
											{scope === "series"
												? "Evaluate and act on the whole series"
												: "Evaluate and act on individual Sonarr episodes"}
										</span>
									</button>
								))}
							</div>
							{isEdit && (
								<p className="mt-2 text-xs text-muted-foreground">
									Target scope cannot be changed while editing. Create a new rule to use a different
									scope.
								</p>
							)}
							{targetScope === "series" ? (
								<p className="mt-2 rounded-md border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-400">
									Plex conditions use show-level totals. Delete and Delete Files affect the entire
									series and all of its episode files.
								</p>
							) : (
								<p className="mt-2 rounded-md border border-blue-500/30 bg-blue-500/10 px-3 py-2 text-xs text-blue-400">
									Episode cleanup is Sonarr-only and matches individual episodes whose Plex watch
									count is greater than the configured value.
								</p>
							)}
						</div>

						{/* ── Retention Mode toggle ────────────────── */}
						{targetScope === "series" && (
							<div className="flex items-center justify-between">
								<div className="flex items-center gap-2">
									<ShieldOff className="h-4 w-4 text-emerald-400" />
									<div>
										<span className="text-sm font-medium">Retention Rule</span>
										<p className="text-xs text-muted-foreground">
											Protects matching items from other rules
										</p>
									</div>
								</div>
								<Switch
									checked={retentionMode}
									onCheckedChange={setRetentionMode}
									style={retentionMode ? { backgroundColor: "rgb(16 185 129)" } : undefined}
								/>
							</div>
						)}

						{/* ── Rejection-memory override (issue #474) ───── */}
						<div className="space-y-2">
							<div className="flex items-center justify-between">
								<div>
									<span className="text-sm font-medium">Override rejection memory</span>
									<p className="text-xs text-muted-foreground">
										Uses the cleanup-config default unless overridden here (#474).
									</p>
								</div>
								<Switch
									checked={!useGlobalRejectionMemory}
									onCheckedChange={(v) => setUseGlobalRejectionMemory(!v)}
								/>
							</div>
							{!useGlobalRejectionMemory && (
								<div className="grid gap-2 sm:grid-cols-2 pl-1">
									<label className="block">
										<span className="text-xs text-muted-foreground block mb-1">
											Memory mode (this rule)
										</span>
										<select
											value={rejectionMode}
											onChange={(e) =>
												setRejectionMode(e.target.value as "off" | "days" | "forever")
											}
											className="w-full rounded-md border border-border bg-background px-2 py-1.5 text-sm"
										>
											<option value="off">Off — re-propose rejected items</option>
											<option value="days">Remember for N days</option>
											<option value="forever">Remember forever</option>
										</select>
									</label>
									{rejectionMode === "days" && (
										<label className="block">
											<span className="text-xs text-muted-foreground block mb-1">Days</span>
											<input
												type="number"
												value={rejectionDays}
												onChange={(e) => setRejectionDays(e.target.value)}
												min={1}
												max={36500}
												className="w-full rounded-md border border-border bg-background px-2 py-1.5 text-sm"
											/>
										</label>
									)}
								</div>
							)}
						</div>

						{/* ── Action when matched ───────────────────── */}
						<div>
							<span className={labelClass}>Action when matched</span>
							<div className="flex gap-2 mt-1.5">
								{(["delete", "unmonitor", "delete_files"] as const).map((a) => (
									<button
										key={a}
										type="button"
										onClick={() => setAction(a)}
										className="rounded-lg border px-3 py-1.5 text-sm font-medium transition-all duration-200"
										style={
											action === a
												? {
														borderColor: gradient.from,
														backgroundColor: gradient.fromLight,
														color: gradient.from,
													}
												: { borderColor: "var(--color-border)" }
										}
									>
										{a === "delete" ? "Delete" : a === "unmonitor" ? "Unmonitor" : "Delete Files"}
									</button>
								))}
							</div>
							<p className="text-xs text-muted-foreground mt-1">
								{targetScope === "episode"
									? action === "delete"
										? "Unmonitor the exact Sonarr episode, then delete its verified episode file. The series and other episodes remain."
										: action === "unmonitor"
											? "Unmonitor only the exact Sonarr episode and keep its file."
											: "Delete only the exact verified episode file. The episode remains monitored, so Sonarr may download it again."
									: action === "delete"
										? "Remove the item and its verified media files from the ARR instance. For Plex library updates, arr-dashboard applies the ARR connection's path mapping and matches exact live paths and sizes. Unverifiable media-server updates are blocked."
										: action === "unmonitor"
											? "Set the item as unmonitored (keeps files and data)."
											: "Delete verified media files but keep the item in the ARR library. Exact live Plex matching blocks merged or unverifiable items, and other unverified media-server updates are blocked."}
							</p>
						</div>

						{!retentionMode && (action === "delete" || action === "delete_files") && (
							<div className="flex items-center justify-between gap-4 rounded-md border border-border p-3">
								<div className="flex items-start gap-2">
									<RefreshCw className="mt-0.5 h-4 w-4 text-muted-foreground" />
									<div>
										<span className="text-sm font-medium">Scan media servers after deletion</span>
										<p className="text-xs text-muted-foreground">
											After verified files are deleted, ask enabled Plex, Jellyfin, and Emby
											libraries to refresh. Duplicate scans in the same cleanup run are combined.
										</p>
									</div>
								</div>
								<Switch
									aria-label="Scan media servers after deletion"
									checked={scanMediaServerAfterDelete}
									onCheckedChange={setScanMediaServerAfterDelete}
								/>
							</div>
						)}

						{/* ── Rule Mode toggle ──────────────────────── */}
						{targetScope === "series" && isEdit ? (
							<p className="text-xs text-muted-foreground">
								Rule mode and type cannot be changed while editing. Create a new rule to use a
								different mode or condition type.
							</p>
						) : targetScope === "series" ? (
							<div>
								<span className={labelClass}>Rule Mode</span>
								<div className="flex gap-2 mt-1.5">
									<button
										type="button"
										onClick={() => {
											setIsComposite(false);
											setPreserveExpressionRoot(false);
											setConditions([]);
											setCompositeError(null);
										}}
										className="rounded-lg border px-3 py-1.5 text-sm font-medium transition-all duration-200"
										style={
											!isComposite
												? {
														borderColor: gradient.from,
														backgroundColor: gradient.fromLight,
														color: gradient.from,
													}
												: { borderColor: "var(--color-border)" }
										}
									>
										Single Condition
									</button>
									<button
										type="button"
										onClick={() => setIsComposite(true)}
										className="rounded-lg border px-3 py-1.5 text-sm font-medium transition-all duration-200"
										style={
											isComposite
												? {
														borderColor: gradient.from,
														backgroundColor: gradient.fromLight,
														color: gradient.from,
													}
												: { borderColor: "var(--color-border)" }
										}
									>
										Composite Rule
									</button>
								</div>
							</div>
						) : null}

						{/* ── Rule Type Picker / Composite Builder ─── */}
						{targetScope === "series" && isComposite ? (
							<div className="space-y-4">
								<div>
									<span className={labelClass}>Operator</span>
									<div className="flex gap-2 mt-1.5">
										{(["AND", "OR"] as const).map((op) => (
											<button
												key={op}
												type="button"
												onClick={() => setCompositeOperator(op)}
												className="rounded-lg border px-3 py-1.5 text-sm font-medium transition-all duration-200"
												style={
													compositeOperator === op
														? {
																borderColor: gradient.from,
																backgroundColor: gradient.fromLight,
																color: gradient.from,
															}
														: { borderColor: "var(--color-border)" }
												}
											>
												{op}
											</button>
										))}
									</div>
									<p className="text-xs text-muted-foreground mt-1">
										{compositeOperator === "AND"
											? "All conditions must match for the rule to trigger."
											: "Any condition matching will trigger the rule."}
									</p>
								</div>
								{conditions.map((node, index) => (
									<ExpressionNodeEditor
										key={node.id}
										node={node}
										depth={preserveExpressionRoot && conditions.length === 1 ? 1 : 2}
										onChange={(nextNode) =>
											setConditions((current) =>
												current.map((candidate) =>
													candidate.id === node.id ? nextNode : candidate,
												),
											)
										}
										onRemove={() =>
											setConditions((current) =>
												current.filter((candidate) => candidate.id !== node.id),
											)
										}
										fieldOptions={fieldOptions}
										fieldOptionsLoading={fieldOptionsLoading}
										positiveTautulliOnly={positiveTautulliOnly}
										preserveLegacyTautulliOperator={preserveLegacyTautulliOperator}
										inputClass={inputClass}
										labelClass={labelClass}
										displayLabel={node.type === "condition" ? `Condition ${index + 1}` : undefined}
									/>
								))}
								{compositeError && (
									<div className="rounded-md bg-red-500/10 border border-red-500/20 px-3 py-2 text-xs text-red-400">
										{compositeError}
									</div>
								)}
								<div className="grid grid-cols-3 gap-2">
									<button
										type="button"
										onClick={() => {
											setConditions((current) => [...current, createConditionNode()]);
											setCompositeError(null);
										}}
										className="rounded-lg border border-dashed border-border/50 px-3 py-2 text-sm text-muted-foreground hover:text-foreground"
									>
										+ Add Condition
									</button>
									<button
										type="button"
										onClick={() =>
											setConditions((current) => [
												...current,
												{
													id: expressionNodeId(),
													type: "group",
													operator: "AND",
													children: [createConditionNode()],
												},
											])
										}
										className="rounded-lg border border-dashed border-border/50 px-3 py-2 text-sm text-muted-foreground hover:text-foreground"
									>
										+ Group
									</button>
									<button
										type="button"
										onClick={() =>
											setConditions((current) => [
												...current,
												{ id: expressionNodeId(), type: "not", child: createConditionNode() },
											])
										}
										className="rounded-lg border border-dashed border-border/50 px-3 py-2 text-sm text-muted-foreground hover:text-foreground"
									>
										+ NOT
									</button>
								</div>
							</div>
						) : isEdit || targetScope === "episode" ? (
							<div className="flex items-center gap-2">
								<span className="text-xs text-muted-foreground">Rule Type:</span>
								<span
									className="rounded-full border px-3 py-1 text-sm font-medium"
									style={{
										borderColor: gradient.fromMuted,
										backgroundColor: gradient.fromLight,
										color: gradient.from,
									}}
								>
									{RULE_TYPE_MAP.get(ruleType)?.label ?? ruleType}
								</span>
								{targetScope === "episode" && (
									<span className="text-xs text-muted-foreground">
										Only Plex Watch Count is supported for episode targets.
									</span>
								)}
							</div>
						) : (
							<div className="space-y-1.5">
								<span className={labelClass}>Rule Type</span>
								<div className="space-y-1.5">
									{RULE_CATEGORIES.filter((cat) => {
										if (cat.requires === "plex" && !fieldOptions?.hasPlex) return false;
										if (
											cat.requires === "tautulli" &&
											!fieldOptions?.hasTautulli &&
											!positiveTautulliOnly
										)
											return false;
										if (cat.requires === "jellyfin" && !fieldOptions?.hasJellyfin) return false;
										if (cat.requires === "plex+seerr" && (!fieldOptions?.hasPlex || !hasSeerr))
											return false;
										if (
											cat.requires === "watch+seerr" &&
											(!hasSeerr || (!fieldOptions?.hasPlex && !fieldOptions?.hasJellyfin))
										)
											return false;
										return true;
									}).map((cat) => {
										const CatIcon = cat.icon;
										const isExpanded = expandedCategories.has(cat.id);
										const hasSelected = cat.types.includes(ruleType);
										const visibleTypes =
											cat.id === "tautulli" && positiveTautulliOnly
												? (cat.types.filter(
														(type) => type === "tautulli_watch_count",
													) as CleanupRuleType[])
												: cat.types;
										return (
											<div
												key={cat.id}
												className="rounded-lg border border-border/30 overflow-hidden"
											>
												<button
													type="button"
													onClick={() => toggleCategory(cat.id)}
													className="flex items-center gap-2 w-full px-3 py-2 text-sm font-medium text-left hover:bg-card/50 transition-colors"
												>
													<CatIcon className="h-4 w-4 shrink-0" style={{ color: gradient.from }} />
													<span className="flex-1">{cat.label}</span>
													{hasSelected && (
														<span
															className="h-1.5 w-1.5 rounded-full"
															style={{ backgroundColor: gradient.from }}
														/>
													)}
													<ChevronDown
														className={`h-3.5 w-3.5 text-muted-foreground transition-transform duration-200 ${
															isExpanded ? "" : "-rotate-90"
														}`}
													/>
												</button>
												{isExpanded && (
													<div className="grid grid-cols-2 gap-1.5 px-2 pb-2">
														{visibleTypes.map((typeValue) => {
															const ruleInfo = RULE_TYPE_MAP.get(typeValue);
															if (!ruleInfo) return null;
															const isSelected = ruleType === typeValue;
															return (
																<button
																	key={typeValue}
																	type="button"
																	onClick={() => {
																		const nextType = typeValue as CleanupRuleType;
																		setRuleType(nextType);
																		if (
																			positiveTautulliOnly &&
																			nextType === "tautulli_watch_count"
																		) {
																			setTautulliWatchCountOp("greater_than");
																		}
																		setBehaviorParams(
																			getDefaultConditionParams(
																				nextType as Exclude<CleanupRuleType, "composite">,
																			),
																		);
																	}}
																	className={`text-left rounded-lg border px-2.5 py-2 transition-all duration-200 ${
																		isSelected ? "" : "border-border/30 hover:border-border/60"
																	}`}
																	style={
																		isSelected
																			? {
																					borderColor: gradient.from,
																					backgroundColor: gradient.fromLight,
																					color: gradient.from,
																				}
																			: undefined
																	}
																>
																	<div className="text-sm font-medium leading-tight">
																		{ruleInfo.label}
																	</div>
																	<div
																		className={`text-xs mt-0.5 leading-tight ${
																			isSelected ? "opacity-80" : "text-muted-foreground"
																		}`}
																	>
																		{ruleInfo.desc}
																	</div>
																</button>
															);
														})}
														{cat.id === "tautulli" && positiveTautulliOnly && (
															<p className="col-span-2 text-xs text-muted-foreground">
																{tautulliWatchedByHint(fieldOptions)}
															</p>
														)}
													</div>
												)}
											</div>
										);
									})}
								</div>
							</div>
						)}
					</div>

					{/* ── Parameters Section ───────────────────────── */}
					{(targetScope === "episode" || !isComposite) && (
						<div className="rounded-xl border border-border/50 bg-card/30 backdrop-blur-sm p-4 space-y-3">
							<div className="flex items-center gap-2 mb-2">
								<SlidersHorizontal className="h-4 w-4" style={{ color: gradient.from }} />
								<span className="text-sm font-medium">Parameters</span>
							</div>
							<ParamsFields
								ruleType={ruleType}
								fixedRuleType={isEdit}
								targetScope={targetScope}
								days={days}
								setDays={setDays}
								ageOp={ageOp}
								setAgeOp={setAgeOp}
								sizeControl={sizeControl}
								score={score}
								setScore={setScore}
								scoreOp={scoreOp}
								setScoreOp={setScoreOp}
								statuses={statuses}
								setStatuses={setStatuses}
								genreOp={genreOp}
								setGenreOp={setGenreOp}
								genres={genres}
								setGenres={setGenres}
								yearOp={yearOp}
								setYearOp={setYearOp}
								year={year}
								setYear={setYear}
								yearFrom={yearFrom}
								setYearFrom={setYearFrom}
								yearTo={yearTo}
								setYearTo={setYearTo}
								profileNames={profileNames}
								setProfileNames={setProfileNames}
								langOp={langOp}
								setLangOp={setLangOp}
								languages={languages}
								setLanguages={setLanguages}
								seerrUserNames={seerrUserNames}
								setSeerrUserNames={setSeerrUserNames}
								seerrReqAgeOp={seerrReqAgeOp}
								setSeerrReqAgeOp={setSeerrReqAgeOp}
								seerrReqAgeDays={seerrReqAgeDays}
								setSeerrReqAgeDays={setSeerrReqAgeDays}
								seerrReqStatuses={seerrReqStatuses}
								setSeerrReqStatuses={setSeerrReqStatuses}
								videoCodecOp={videoCodecOp}
								setVideoCodecOp={setVideoCodecOp}
								audioCodecOp={audioCodecOp}
								setAudioCodecOp={setAudioCodecOp}
								selectedVideoCodecs={selectedVideoCodecs}
								setSelectedVideoCodecs={setSelectedVideoCodecs}
								selectedAudioCodecs={selectedAudioCodecs}
								setSelectedAudioCodecs={setSelectedAudioCodecs}
								resolutionOp={resolutionOp}
								setResolutionOp={setResolutionOp}
								selectedResolutions={selectedResolutions}
								setSelectedResolutions={setSelectedResolutions}
								hdrOp={hdrOp}
								setHdrOp={setHdrOp}
								selectedHdrTypes={selectedHdrTypes}
								setSelectedHdrTypes={setSelectedHdrTypes}
								cfScoreOp={cfScoreOp}
								setCfScoreOp={setCfScoreOp}
								cfScore={cfScore}
								setCfScore={setCfScore}
								runtimeOp={runtimeOp}
								setRuntimeOp={setRuntimeOp}
								runtimeMinutes={runtimeMinutes}
								setRuntimeMinutes={setRuntimeMinutes}
								releaseGroupOp={releaseGroupOp}
								setReleaseGroupOp={setReleaseGroupOp}
								selectedReleaseGroups={selectedReleaseGroups}
								setSelectedReleaseGroups={setSelectedReleaseGroups}
								seerrIs4k={seerrIs4k}
								setSeerrIs4k={setSeerrIs4k}
								seerrModifiedAgeOp={seerrModifiedAgeOp}
								setSeerrModifiedAgeOp={setSeerrModifiedAgeOp}
								seerrModifiedAgeDays={seerrModifiedAgeDays}
								setSeerrModifiedAgeDays={setSeerrModifiedAgeDays}
								seerrModifiedByUsers={seerrModifiedByUsers}
								setSeerrModifiedByUsers={setSeerrModifiedByUsers}
								tautulliLastWatchedOp={tautulliLastWatchedOp}
								setTautulliLastWatchedOp={setTautulliLastWatchedOp}
								tautulliLastWatchedDays={tautulliLastWatchedDays}
								setTautulliLastWatchedDays={setTautulliLastWatchedDays}
								tautulliWatchCountOp={tautulliWatchCountOp}
								setTautulliWatchCountOp={setTautulliWatchCountOp}
								tautulliWatchCount={tautulliWatchCount}
								setTautulliWatchCount={setTautulliWatchCount}
								tautulliWatchedByOp={tautulliWatchedByOp}
								setTautulliWatchedByOp={setTautulliWatchedByOp}
								selectedTautulliUsers={selectedTautulliUsers}
								setSelectedTautulliUsers={setSelectedTautulliUsers}
								plexLastWatchedOp={plexLastWatchedOp}
								setPlexLastWatchedOp={setPlexLastWatchedOp}
								plexLastWatchedDays={plexLastWatchedDays}
								setPlexLastWatchedDays={setPlexLastWatchedDays}
								plexWatchCountOp={plexWatchCountOp}
								setPlexWatchCountOp={setPlexWatchCountOp}
								plexWatchCountVal={plexWatchCountVal}
								setPlexWatchCountVal={setPlexWatchCountVal}
								plexOnDeckVal={plexOnDeckVal}
								setPlexOnDeckVal={setPlexOnDeckVal}
								plexUserRatingOp={plexUserRatingOp}
								setPlexUserRatingOp={setPlexUserRatingOp}
								plexUserRatingVal={plexUserRatingVal}
								setPlexUserRatingVal={setPlexUserRatingVal}
								plexWatchedByOp={plexWatchedByOp}
								setPlexWatchedByOp={setPlexWatchedByOp}
								selectedPlexUsers={selectedPlexUsers}
								setSelectedPlexUsers={setSelectedPlexUsers}
								imdbRatingOp={imdbRatingOp}
								setImdbRatingOp={setImdbRatingOp}
								imdbRatingScore={imdbRatingScore}
								setImdbRatingScore={setImdbRatingScore}
								filePathOp={filePathOp}
								setFilePathOp={setFilePathOp}
								filePathPattern={filePathPattern}
								setFilePathPattern={setFilePathPattern}
								filePathField={filePathField}
								setFilePathField={setFilePathField}
								seerrIsRequested={seerrIsRequested}
								setSeerrIsRequested={setSeerrIsRequested}
								seerrRequestCountOp={seerrRequestCountOp}
								setSeerrRequestCountOp={setSeerrRequestCountOp}
								seerrRequestCountVal={seerrRequestCountVal}
								setSeerrRequestCountVal={setSeerrRequestCountVal}
								audioChannelsOp={audioChannelsOp}
								setAudioChannelsOp={setAudioChannelsOp}
								audioChannelsVal={audioChannelsVal}
								setAudioChannelsVal={setAudioChannelsVal}
								tagMatchOp={tagMatchOp}
								setTagMatchOp={setTagMatchOp}
								selectedTagIds={selectedTagIds}
								setSelectedTagIds={setSelectedTagIds}
								plexCollectionOp={plexCollectionOp}
								setPlexCollectionOp={setPlexCollectionOp}
								selectedPlexCollections={selectedPlexCollections}
								setSelectedPlexCollections={setSelectedPlexCollections}
								plexLabelOp={plexLabelOp}
								setPlexLabelOp={setPlexLabelOp}
								selectedPlexLabels={selectedPlexLabels}
								setSelectedPlexLabels={setSelectedPlexLabels}
								plexAddedAtOp={plexAddedAtOp}
								setPlexAddedAtOp={setPlexAddedAtOp}
								plexAddedAtDays={plexAddedAtDays}
								setPlexAddedAtDays={setPlexAddedAtDays}
								jellyfinLastWatchedOp={jellyfinLastWatchedOp}
								setJellyfinLastWatchedOp={setJellyfinLastWatchedOp}
								jellyfinLastWatchedDays={jellyfinLastWatchedDays}
								setJellyfinLastWatchedDays={setJellyfinLastWatchedDays}
								jellyfinWatchCountOp={jellyfinWatchCountOp}
								setJellyfinWatchCountOp={setJellyfinWatchCountOp}
								jellyfinWatchCountVal={jellyfinWatchCountVal}
								setJellyfinWatchCountVal={setJellyfinWatchCountVal}
								jellyfinOnDeckVal={jellyfinOnDeckVal}
								setJellyfinOnDeckVal={setJellyfinOnDeckVal}
								jellyfinUserRatingOp={jellyfinUserRatingOp}
								setJellyfinUserRatingOp={setJellyfinUserRatingOp}
								jellyfinUserRatingVal={jellyfinUserRatingVal}
								setJellyfinUserRatingVal={setJellyfinUserRatingVal}
								jellyfinWatchedByOp={jellyfinWatchedByOp}
								setJellyfinWatchedByOp={setJellyfinWatchedByOp}
								selectedJellyfinUsers={selectedJellyfinUsers}
								setSelectedJellyfinUsers={setSelectedJellyfinUsers}
								jellyfinAddedAtOp={jellyfinAddedAtOp}
								setJellyfinAddedAtOp={setJellyfinAddedAtOp}
								jellyfinAddedAtDays={jellyfinAddedAtDays}
								setJellyfinAddedAtDays={setJellyfinAddedAtDays}
								behaviorParams={behaviorParams}
								setBehaviorParams={setBehaviorParams}
								fieldOptions={fieldOptions}
								fieldOptionsLoading={fieldOptionsLoading}
								positiveTautulliOnly={positiveTautulliOnly}
								inputClass={inputClass}
								labelClass={labelClass}
							/>
						</div>
					)}

					{/* ── Scope Section ─────────────────────────────── */}
					<div className="rounded-xl border border-border/50 bg-card/30 backdrop-blur-sm p-4 space-y-3">
						<div className="flex items-center gap-2 mb-2">
							<Target className="h-4 w-4" style={{ color: gradient.from }} />
							<span className="text-sm font-medium">Scope</span>
							<span className="text-xs text-muted-foreground">(optional)</span>
						</div>
						<div>
							<span className={labelClass}>Service Filter</span>
							<div className="flex gap-2 mt-1.5">
								{(targetScope === "episode"
									? (["sonarr"] as const)
									: requiresRadarrRatings
										? (["radarr"] as const)
										: (["sonarr", "radarr"] as const)
								).map((svc) => {
									const svcGradient = getServiceGradient(svc);
									const isActive = serviceFilter.includes(svc);
									return (
										<button
											key={svc}
											type="button"
											onClick={() => {
												if (targetScope === "series") toggleService(svc);
											}}
											aria-pressed={isActive}
											aria-label={`Filter by ${svc}`}
											className="rounded-lg border px-3 py-1.5 text-sm font-medium capitalize transition-all duration-200"
											style={
												isActive
													? {
															borderColor: svcGradient.from,
															backgroundColor: svcGradient.from,
															color: "#ffffff",
														}
													: {
															borderColor: `${svcGradient.from}40`,
															color: svcGradient.from,
														}
											}
										>
											{svc}
										</button>
									);
								})}
							</div>
							<p className="text-xs text-muted-foreground mt-1.5">
								{targetScope === "episode"
									? "Episode targets always apply to Sonarr."
									: requiresRadarrRatings
										? "IMDb ratings are provided by Radarr, so this rule always targets Radarr only."
										: "Leave unselected to apply to all services."}
							</p>
							{imdbInstanceScopeError && (
								<p role="alert" className="text-xs text-destructive mt-1.5">
									{imdbInstanceScopeError}
								</p>
							)}
						</div>

						<div>
							<span className={labelClass}>Instance Filter</span>
							{arrInstances.length === 0 ? (
								<p className="text-xs text-muted-foreground mt-1">
									No Sonarr/Radarr instances configured.
								</p>
							) : (
								<div className="mt-1.5 space-y-1.5">
									{(targetScope === "episode"
										? ["sonarr"]
										: requiresRadarrRatings
											? ["radarr"]
											: ["sonarr", "radarr"]
									).map((svc) => {
										const instances = arrInstances.filter((i) => i.service === svc);
										if (instances.length === 0) return null;
										return (
											<div key={svc}>
												<span className="text-[10px] uppercase tracking-wider text-muted-foreground/70 font-medium">
													{svc}
												</span>
												<div className="flex flex-wrap gap-2 mt-1">
													{instances.map((inst) => {
														const selected = instanceFilter.includes(inst.id);
														return (
															<button
																key={inst.id}
																type="button"
																onClick={() => {
																	setInstanceFilter((prev) =>
																		selected
																			? prev.filter((id) => id !== inst.id)
																			: [...prev, inst.id],
																	);
																	setImdbScopeEmptiedByPruning(false);
																}}
																className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors border ${
																	selected
																		? "bg-primary/20 text-primary border-primary/30"
																		: "bg-card/30 text-muted-foreground hover:bg-card/50 border-border/30"
																}`}
															>
																{inst.label}
															</button>
														);
													})}
												</div>
											</div>
										);
									})}
									<p className="text-xs text-muted-foreground mt-1">
										Leave unselected for all instances.
									</p>
								</div>
							)}
						</div>

						{targetScope === "series" &&
							fieldOptions?.plexLibraries &&
							fieldOptions.plexLibraries.length > 0 && (
								<div>
									<MultiSelectField
										label="Plex Library Filter"
										options={fieldOptions.plexLibraries}
										selected={selectedPlexLibraries}
										onChange={setSelectedPlexLibraries}
										loading={fieldOptionsLoading}
										inputClass={inputClass}
										labelClass={labelClass}
									/>
									<p className="text-xs text-muted-foreground mt-1.5">
										Limit Plex rules to specific libraries. Leave empty for all.
									</p>
								</div>
							)}
					</div>

					{/* ── Exclusions Section ────────────────────────── */}
					<div className="rounded-xl border border-border/50 bg-card/30 backdrop-blur-sm p-4 space-y-3">
						<div className="flex items-center gap-2 mb-2">
							<ShieldOff className="h-4 w-4" style={{ color: gradient.from }} />
							<span className="text-sm font-medium">Exclusions</span>
							<span className="text-xs text-muted-foreground">(optional)</span>
						</div>
						<ExcludeTagsPicker
							excludeTags={excludeTags}
							setExcludeTags={setExcludeTags}
							fieldOptions={fieldOptions}
							inputClass={inputClass}
							labelClass={labelClass}
						/>
						<label className="block">
							<span className={labelClass}>Exclude Titles (regex patterns, comma-separated)</span>
							<input
								type="text"
								value={excludeTitles}
								onChange={(e) => setExcludeTitles(e.target.value)}
								placeholder="e.g., ^The Office, Game of Thrones"
								className={inputClass}
							/>
						</label>
					</div>

					{/* ── Actions ───────────────────────────────────── */}
					<div className="flex justify-end gap-2 pt-2">
						<button
							type="button"
							onClick={() => onOpenChange(false)}
							className="rounded-lg px-4 py-2 text-sm text-muted-foreground hover:text-foreground transition-colors"
						>
							Cancel
						</button>
						<button
							type="submit"
							disabled={!name.trim() || isSaving || missingWatchedByUsers}
							className="inline-flex items-center rounded-lg px-4 py-2 text-sm font-medium text-white transition-all duration-200 disabled:opacity-50"
							style={{
								background: `linear-gradient(135deg, ${gradient.from}, ${gradient.to})`,
							}}
							onMouseEnter={(e) => {
								e.currentTarget.style.boxShadow = `0 4px 15px -3px ${gradient.glow}`;
							}}
							onMouseLeave={(e) => {
								e.currentTarget.style.boxShadow = "";
							}}
						>
							{isSaving ? (
								<Loader2 className="mr-2 h-4 w-4 animate-spin" />
							) : (
								<Save className="mr-2 h-4 w-4" />
							)}
							{isEdit ? "Save Changes" : "Add Rule"}
						</button>
					</div>
				</form>
			</DialogContent>
		</Dialog>
	);
}

// ============================================================================
// Parameters Fields (per rule type)
// ============================================================================

interface ParamsFieldsProps {
	ruleType: CleanupRuleType;
	fixedRuleType: boolean;
	targetScope: "series" | "episode";
	days: number;
	setDays: (v: number) => void;
	ageOp: string;
	setAgeOp: (v: string) => void;
	sizeControl: Control<SizeRuleFormValues>;
	score: number;
	setScore: (v: number) => void;
	scoreOp: string;
	setScoreOp: (v: string) => void;
	statuses: string;
	setStatuses: (v: string) => void;
	genreOp: string;
	setGenreOp: (v: string) => void;
	genres: string;
	setGenres: (v: string) => void;
	yearOp: string;
	setYearOp: (v: string) => void;
	year: number;
	setYear: (v: number) => void;
	yearFrom: number;
	setYearFrom: (v: number) => void;
	yearTo: number;
	setYearTo: (v: number) => void;
	profileNames: string;
	setProfileNames: (v: string) => void;
	langOp: string;
	setLangOp: (v: string) => void;
	languages: string;
	setLanguages: (v: string) => void;
	seerrUserNames: string;
	setSeerrUserNames: (v: string) => void;
	seerrReqAgeOp: string;
	setSeerrReqAgeOp: (v: string) => void;
	seerrReqAgeDays: number;
	setSeerrReqAgeDays: (v: number) => void;
	seerrReqStatuses: string;
	setSeerrReqStatuses: (v: string) => void;
	// File metadata (multi-select arrays)
	videoCodecOp: string;
	setVideoCodecOp: (v: string) => void;
	audioCodecOp: string;
	setAudioCodecOp: (v: string) => void;
	selectedVideoCodecs: string[];
	setSelectedVideoCodecs: (v: string[]) => void;
	selectedAudioCodecs: string[];
	setSelectedAudioCodecs: (v: string[]) => void;
	resolutionOp: string;
	setResolutionOp: (v: string) => void;
	selectedResolutions: string[];
	setSelectedResolutions: (v: string[]) => void;
	hdrOp: string;
	setHdrOp: (v: string) => void;
	selectedHdrTypes: string[];
	setSelectedHdrTypes: (v: string[]) => void;
	cfScoreOp: string;
	setCfScoreOp: (v: string) => void;
	cfScore: number;
	setCfScore: (v: number) => void;
	runtimeOp: string;
	setRuntimeOp: (v: string) => void;
	runtimeMinutes: number;
	setRuntimeMinutes: (v: number) => void;
	releaseGroupOp: string;
	setReleaseGroupOp: (v: string) => void;
	selectedReleaseGroups: string[];
	setSelectedReleaseGroups: (v: string[]) => void;
	// Enhanced Seerr
	seerrIs4k: boolean;
	setSeerrIs4k: (v: boolean) => void;
	seerrModifiedAgeOp: string;
	setSeerrModifiedAgeOp: (v: string) => void;
	seerrModifiedAgeDays: number;
	setSeerrModifiedAgeDays: (v: number) => void;
	seerrModifiedByUsers: string;
	setSeerrModifiedByUsers: (v: string) => void;
	// Tautulli
	positiveTautulliOnly: boolean;
	tautulliLastWatchedOp: string;
	setTautulliLastWatchedOp: (v: string) => void;
	tautulliLastWatchedDays: number;
	setTautulliLastWatchedDays: (v: number) => void;
	tautulliWatchCountOp: string;
	setTautulliWatchCountOp: (v: string) => void;
	tautulliWatchCount: number;
	setTautulliWatchCount: (v: number) => void;
	tautulliWatchedByOp: string;
	setTautulliWatchedByOp: (v: string) => void;
	selectedTautulliUsers: string[];
	setSelectedTautulliUsers: (v: string[]) => void;
	// Plex
	plexLastWatchedOp: string;
	setPlexLastWatchedOp: (v: string) => void;
	plexLastWatchedDays: number;
	setPlexLastWatchedDays: (v: number) => void;
	plexWatchCountOp: string;
	setPlexWatchCountOp: (v: string) => void;
	plexWatchCountVal: number;
	setPlexWatchCountVal: (v: number) => void;
	plexOnDeckVal: boolean;
	setPlexOnDeckVal: (v: boolean) => void;
	plexUserRatingOp: string;
	setPlexUserRatingOp: (v: string) => void;
	plexUserRatingVal: number;
	setPlexUserRatingVal: (v: number) => void;
	plexWatchedByOp: string;
	setPlexWatchedByOp: (v: string) => void;
	selectedPlexUsers: string[];
	setSelectedPlexUsers: (v: string[]) => void;
	// Phase C
	imdbRatingOp: string;
	setImdbRatingOp: (v: string) => void;
	imdbRatingScore: number;
	setImdbRatingScore: (v: number) => void;
	filePathOp: string;
	setFilePathOp: (v: string) => void;
	filePathPattern: string;
	setFilePathPattern: (v: string) => void;
	filePathField: string;
	setFilePathField: (v: string) => void;
	seerrIsRequested: boolean;
	setSeerrIsRequested: (v: boolean) => void;
	seerrRequestCountOp: string;
	setSeerrRequestCountOp: (v: string) => void;
	seerrRequestCountVal: number;
	setSeerrRequestCountVal: (v: number) => void;
	audioChannelsOp: string;
	setAudioChannelsOp: (v: string) => void;
	audioChannelsVal: number;
	setAudioChannelsVal: (v: number) => void;
	tagMatchOp: string;
	setTagMatchOp: (v: string) => void;
	selectedTagIds: number[];
	setSelectedTagIds: (v: number[]) => void;
	// Phase D
	plexCollectionOp: string;
	setPlexCollectionOp: (v: string) => void;
	selectedPlexCollections: string[];
	setSelectedPlexCollections: (v: string[]) => void;
	plexLabelOp: string;
	setPlexLabelOp: (v: string) => void;
	selectedPlexLabels: string[];
	setSelectedPlexLabels: (v: string[]) => void;
	// Phase E: Plex added_at
	plexAddedAtOp: string;
	setPlexAddedAtOp: (v: string) => void;
	plexAddedAtDays: number;
	setPlexAddedAtDays: (v: number) => void;
	// Jellyfin
	jellyfinLastWatchedOp: string;
	setJellyfinLastWatchedOp: (v: string) => void;
	jellyfinLastWatchedDays: number;
	setJellyfinLastWatchedDays: (v: number) => void;
	jellyfinWatchCountOp: string;
	setJellyfinWatchCountOp: (v: string) => void;
	jellyfinWatchCountVal: number;
	setJellyfinWatchCountVal: (v: number) => void;
	jellyfinOnDeckVal: boolean;
	setJellyfinOnDeckVal: (v: boolean) => void;
	jellyfinUserRatingOp: string;
	setJellyfinUserRatingOp: (v: string) => void;
	jellyfinUserRatingVal: number;
	setJellyfinUserRatingVal: (v: number) => void;
	jellyfinWatchedByOp: string;
	setJellyfinWatchedByOp: (v: string) => void;
	selectedJellyfinUsers: string[];
	setSelectedJellyfinUsers: (v: string[]) => void;
	jellyfinAddedAtOp: string;
	setJellyfinAddedAtOp: (v: string) => void;
	jellyfinAddedAtDays: number;
	setJellyfinAddedAtDays: (v: number) => void;
	// Phase 2/3: Behavior analysis (delegate to ConditionParamsFields)
	behaviorParams: Record<string, unknown>;
	setBehaviorParams: (v: Record<string, unknown>) => void;
	// Field options from library cache
	fieldOptions: CleanupFieldOptionsResponse | undefined;
	fieldOptionsLoading: boolean;
	inputClass: string;
	labelClass: string;
}

function ParamsFields(props: ParamsFieldsProps) {
	const {
		ruleType,
		targetScope,
		days,
		setDays,
		ageOp,
		setAgeOp,
		sizeControl,
		score,
		setScore,
		scoreOp,
		setScoreOp,
		statuses,
		setStatuses,
		genreOp,
		setGenreOp,
		genres,
		setGenres,
		yearOp,
		setYearOp,
		year,
		setYear,
		yearFrom,
		setYearFrom,
		yearTo,
		setYearTo,
		profileNames,
		setProfileNames,
		langOp,
		setLangOp,
		languages,
		setLanguages,
		seerrUserNames,
		setSeerrUserNames,
		seerrReqAgeOp,
		setSeerrReqAgeOp,
		seerrReqAgeDays,
		setSeerrReqAgeDays,
		seerrReqStatuses,
		setSeerrReqStatuses,
		videoCodecOp,
		setVideoCodecOp,
		audioCodecOp,
		setAudioCodecOp,
		selectedVideoCodecs,
		setSelectedVideoCodecs,
		selectedAudioCodecs,
		setSelectedAudioCodecs,
		resolutionOp,
		setResolutionOp,
		selectedResolutions,
		setSelectedResolutions,
		hdrOp,
		setHdrOp,
		selectedHdrTypes,
		setSelectedHdrTypes,
		cfScoreOp,
		setCfScoreOp,
		cfScore,
		setCfScore,
		runtimeOp,
		setRuntimeOp,
		runtimeMinutes,
		setRuntimeMinutes,
		releaseGroupOp,
		setReleaseGroupOp,
		selectedReleaseGroups,
		setSelectedReleaseGroups,
		seerrIs4k,
		setSeerrIs4k,
		seerrModifiedAgeOp,
		setSeerrModifiedAgeOp,
		seerrModifiedAgeDays,
		setSeerrModifiedAgeDays,
		seerrModifiedByUsers,
		setSeerrModifiedByUsers,
		tautulliLastWatchedOp,
		setTautulliLastWatchedOp,
		tautulliLastWatchedDays,
		setTautulliLastWatchedDays,
		tautulliWatchCountOp,
		setTautulliWatchCountOp,
		tautulliWatchCount,
		setTautulliWatchCount,
		tautulliWatchedByOp,
		setTautulliWatchedByOp,
		selectedTautulliUsers,
		setSelectedTautulliUsers,
		plexLastWatchedOp,
		setPlexLastWatchedOp,
		plexLastWatchedDays,
		setPlexLastWatchedDays,
		plexWatchCountOp,
		setPlexWatchCountOp,
		plexWatchCountVal,
		setPlexWatchCountVal,
		plexOnDeckVal,
		setPlexOnDeckVal,
		plexUserRatingOp,
		setPlexUserRatingOp,
		plexUserRatingVal,
		setPlexUserRatingVal,
		plexWatchedByOp,
		setPlexWatchedByOp,
		selectedPlexUsers,
		setSelectedPlexUsers,
		imdbRatingOp,
		setImdbRatingOp,
		imdbRatingScore,
		setImdbRatingScore,
		filePathOp,
		setFilePathOp,
		filePathPattern,
		setFilePathPattern,
		filePathField,
		setFilePathField,
		seerrIsRequested,
		setSeerrIsRequested,
		seerrRequestCountOp,
		setSeerrRequestCountOp,
		seerrRequestCountVal,
		setSeerrRequestCountVal,
		audioChannelsOp,
		setAudioChannelsOp,
		audioChannelsVal,
		setAudioChannelsVal,
		tagMatchOp,
		setTagMatchOp,
		selectedTagIds,
		setSelectedTagIds,
		plexCollectionOp,
		setPlexCollectionOp,
		selectedPlexCollections,
		setSelectedPlexCollections,
		plexLabelOp,
		setPlexLabelOp,
		selectedPlexLabels,
		setSelectedPlexLabels,
		plexAddedAtOp,
		setPlexAddedAtOp,
		plexAddedAtDays,
		setPlexAddedAtDays,
		jellyfinLastWatchedOp,
		setJellyfinLastWatchedOp,
		jellyfinLastWatchedDays,
		setJellyfinLastWatchedDays,
		jellyfinWatchCountOp,
		setJellyfinWatchCountOp,
		jellyfinWatchCountVal,
		setJellyfinWatchCountVal,
		jellyfinOnDeckVal,
		setJellyfinOnDeckVal,
		jellyfinUserRatingOp,
		setJellyfinUserRatingOp,
		jellyfinUserRatingVal,
		setJellyfinUserRatingVal,
		jellyfinWatchedByOp,
		setJellyfinWatchedByOp,
		selectedJellyfinUsers,
		setSelectedJellyfinUsers,
		jellyfinAddedAtOp,
		setJellyfinAddedAtOp,
		jellyfinAddedAtDays,
		setJellyfinAddedAtDays,
		behaviorParams,
		setBehaviorParams,
		fieldOptions,
		fieldOptionsLoading,
		positiveTautulliOnly,
		inputClass,
		labelClass,
	} = props;
	switch (ruleType) {
		case "age":
			return (
				<div className="flex gap-2">
					<label className="block flex-1">
						<span className={labelClass}>Operator</span>
						<select value={ageOp} onChange={(e) => setAgeOp(e.target.value)} className={inputClass}>
							<option value="older_than">Older than</option>
							<option value="newer_than">Newer than</option>
						</select>
					</label>
					<label className="block w-24">
						<span className={labelClass}>Days</span>
						<input
							type="number"
							value={days}
							onChange={(e) => setDays(Number(e.target.value))}
							min={1}
							className={inputClass}
						/>
					</label>
				</div>
			);
		case "size":
			return (
				<SizeRuleFields control={sizeControl} inputClass={inputClass} labelClass={labelClass} />
			);
		case "rating":
			return (
				<div className="flex gap-2">
					<label className="block flex-1">
						<span className={labelClass}>Operator</span>
						<select
							value={scoreOp}
							onChange={(e) => setScoreOp(e.target.value)}
							className={inputClass}
						>
							<option value="less_than">Less than</option>
							<option value="greater_than">Greater than</option>
							<option value="unrated">Unrated</option>
						</select>
					</label>
					{scoreOp !== "unrated" && (
						<label className="block w-24">
							<span className={labelClass}>TMDB Score</span>
							<input
								type="number"
								value={score}
								onChange={(e) => setScore(Number(e.target.value))}
								min={0}
								max={10}
								step={0.5}
								className={inputClass}
							/>
						</label>
					)}
				</div>
			);
		case "status":
			return (
				<label className="block">
					<span className={labelClass}>Statuses (comma-separated)</span>
					<input
						type="text"
						value={statuses}
						onChange={(e) => setStatuses(e.target.value)}
						placeholder="ended, deleted, upcoming"
						className={inputClass}
					/>
				</label>
			);
		case "monitored":
			return (
				<p className="text-xs text-muted-foreground">
					Matches all monitored items. No additional parameters.
				</p>
			);
		case "unmonitored":
			return (
				<p className="text-xs text-muted-foreground">
					Matches all unmonitored items. No additional parameters.
				</p>
			);
		case "no_file":
			return (
				<p className="text-xs text-muted-foreground">
					Matches items with no file on disk. No additional parameters.
				</p>
			);
		case "genre":
			return (
				<div className="space-y-2">
					<label className="block">
						<span className={labelClass}>Operator</span>
						<select
							value={genreOp}
							onChange={(e) => setGenreOp(e.target.value)}
							className={inputClass}
						>
							<option value="includes_any">Includes any of</option>
							<option value="excludes_all">Excludes all of</option>
						</select>
					</label>
					<label className="block">
						<span className={labelClass}>Genres (comma-separated)</span>
						<input
							type="text"
							value={genres}
							onChange={(e) => setGenres(e.target.value)}
							placeholder="Horror, Reality, Talk Show"
							className={inputClass}
						/>
					</label>
				</div>
			);
		case "year_range":
			return (
				<div className="space-y-2">
					<label className="block">
						<span className={labelClass}>Operator</span>
						<select
							value={yearOp}
							onChange={(e) => setYearOp(e.target.value)}
							className={inputClass}
						>
							<option value="before">Before year</option>
							<option value="after">After year</option>
							<option value="between">Between years</option>
						</select>
					</label>
					{yearOp === "between" ? (
						<div className="flex gap-2">
							<label className="block flex-1">
								<span className={labelClass}>From</span>
								<input
									type="number"
									value={yearFrom}
									onChange={(e) => setYearFrom(Number(e.target.value))}
									className={inputClass}
								/>
							</label>
							<label className="block flex-1">
								<span className={labelClass}>To</span>
								<input
									type="number"
									value={yearTo}
									onChange={(e) => setYearTo(Number(e.target.value))}
									className={inputClass}
								/>
							</label>
						</div>
					) : (
						<label className="block">
							<span className={labelClass}>Year</span>
							<input
								type="number"
								value={year}
								onChange={(e) => setYear(Number(e.target.value))}
								className={inputClass}
							/>
						</label>
					)}
				</div>
			);
		case "quality_profile":
			return (
				<label className="block">
					<span className={labelClass}>Profile names (comma-separated)</span>
					<input
						type="text"
						value={profileNames}
						onChange={(e) => setProfileNames(e.target.value)}
						placeholder="Any, Remux-2160p, HD-1080p"
						className={inputClass}
					/>
				</label>
			);
		case "language":
			return (
				<div className="space-y-2">
					<label className="block">
						<span className={labelClass}>Operator</span>
						<select
							value={langOp}
							onChange={(e) => setLangOp(e.target.value)}
							className={inputClass}
						>
							<option value="includes_any">Includes any of</option>
							<option value="excludes_all">Excludes all of</option>
						</select>
					</label>
					<label className="block">
						<span className={labelClass}>Languages (comma-separated)</span>
						<input
							type="text"
							value={languages}
							onChange={(e) => setLanguages(e.target.value)}
							placeholder="English, Japanese, French"
							className={inputClass}
						/>
					</label>
				</div>
			);
		case "seerr_requested_by":
			return (
				<div className="space-y-2">
					<label className="block">
						<span className={labelClass}>Seerr usernames (comma-separated)</span>
						<input
							type="text"
							value={seerrUserNames}
							onChange={(e) => setSeerrUserNames(e.target.value)}
							placeholder="john, jane_doe"
							className={inputClass}
						/>
					</label>
					<p className="text-xs text-muted-foreground">
						Flag items requested by these Seerr users. Requires a Seerr instance.
					</p>
				</div>
			);
		case "seerr_request_age":
			return (
				<div className="space-y-2">
					<div className="flex gap-2">
						<label className="block flex-1">
							<span className={labelClass}>Operator</span>
							<select
								value={seerrReqAgeOp}
								onChange={(e) => setSeerrReqAgeOp(e.target.value)}
								className={inputClass}
							>
								<option value="older_than">Older than</option>
								<option value="newer_than">Newer than</option>
							</select>
						</label>
						<label className="block w-24">
							<span className={labelClass}>Days</span>
							<input
								type="number"
								value={seerrReqAgeDays}
								onChange={(e) => setSeerrReqAgeDays(Number(e.target.value))}
								min={1}
								className={inputClass}
							/>
						</label>
					</div>
					<p className="text-xs text-muted-foreground">
						Flag items whose Seerr request is older/newer than N days.
					</p>
				</div>
			);
		case "seerr_request_status":
			return (
				<div className="space-y-2">
					<label className="block">
						<span className={labelClass}>Request statuses (comma-separated)</span>
						<input
							type="text"
							value={seerrReqStatuses}
							onChange={(e) => setSeerrReqStatuses(e.target.value)}
							placeholder="pending, approved, declined, failed, completed"
							className={inputClass}
						/>
					</label>
					<p className="text-xs text-muted-foreground">
						Flag items whose Seerr request has one of these statuses.
					</p>
				</div>
			);

		// ── File Metadata Rules (multi-select dropdowns) ────────────
		case "video_codec":
			return (
				<div className="space-y-2">
					<label className="block">
						<span className={labelClass}>Operator</span>
						<select
							value={videoCodecOp}
							onChange={(e) => setVideoCodecOp(e.target.value)}
							className={inputClass}
						>
							<option value="is">Is</option>
							<option value="is_not">Is not</option>
						</select>
					</label>
					<MultiSelectField
						label="Video Codecs"
						options={fieldOptions?.videoCodecs ?? []}
						selected={selectedVideoCodecs}
						onChange={setSelectedVideoCodecs}
						loading={fieldOptionsLoading}
						inputClass={inputClass}
						labelClass={labelClass}
					/>
				</div>
			);
		case "audio_codec":
			return (
				<div className="space-y-2">
					<label className="block">
						<span className={labelClass}>Operator</span>
						<select
							value={audioCodecOp}
							onChange={(e) => setAudioCodecOp(e.target.value)}
							className={inputClass}
						>
							<option value="is">Is</option>
							<option value="is_not">Is not</option>
						</select>
					</label>
					<MultiSelectField
						label="Audio Codecs"
						options={fieldOptions?.audioCodecs ?? []}
						selected={selectedAudioCodecs}
						onChange={setSelectedAudioCodecs}
						loading={fieldOptionsLoading}
						inputClass={inputClass}
						labelClass={labelClass}
					/>
				</div>
			);
		case "resolution":
			return (
				<div className="space-y-2">
					<label className="block">
						<span className={labelClass}>Operator</span>
						<select
							value={resolutionOp}
							onChange={(e) => setResolutionOp(e.target.value)}
							className={inputClass}
						>
							<option value="is">Is</option>
							<option value="is_not">Is not</option>
						</select>
					</label>
					<MultiSelectField
						label="Resolutions"
						options={fieldOptions?.resolutions ?? []}
						selected={selectedResolutions}
						onChange={setSelectedResolutions}
						loading={fieldOptionsLoading}
						inputClass={inputClass}
						labelClass={labelClass}
					/>
				</div>
			);
		case "hdr_type":
			return (
				<div className="space-y-2">
					<label className="block">
						<span className={labelClass}>Operator</span>
						<select value={hdrOp} onChange={(e) => setHdrOp(e.target.value)} className={inputClass}>
							<option value="is">Is</option>
							<option value="is_not">Is not</option>
							<option value="none">No HDR (SDR only)</option>
						</select>
					</label>
					{hdrOp !== "none" && (
						<MultiSelectField
							label="HDR Types"
							options={fieldOptions?.hdrTypes ?? []}
							selected={selectedHdrTypes}
							onChange={setSelectedHdrTypes}
							loading={fieldOptionsLoading}
							inputClass={inputClass}
							labelClass={labelClass}
						/>
					)}
				</div>
			);
		case "custom_format_score":
			return (
				<div className="flex gap-2">
					<label className="block flex-1">
						<span className={labelClass}>Operator</span>
						<select
							value={cfScoreOp}
							onChange={(e) => setCfScoreOp(e.target.value)}
							className={inputClass}
						>
							<option value="less_than">Less than</option>
							<option value="greater_than">Greater than</option>
						</select>
					</label>
					<label className="block w-24">
						<span className={labelClass}>Score</span>
						<input
							type="number"
							value={cfScore}
							onChange={(e) => setCfScore(Number(e.target.value))}
							className={inputClass}
						/>
					</label>
				</div>
			);
		case "runtime":
			return (
				<div className="flex gap-2">
					<label className="block flex-1">
						<span className={labelClass}>Operator</span>
						<select
							value={runtimeOp}
							onChange={(e) => setRuntimeOp(e.target.value)}
							className={inputClass}
						>
							<option value="greater_than">Greater than</option>
							<option value="less_than">Less than</option>
						</select>
					</label>
					<label className="block w-32">
						<span className={labelClass}>Minutes</span>
						<input
							type="number"
							value={runtimeMinutes}
							onChange={(e) => setRuntimeMinutes(Number(e.target.value))}
							min={0}
							className={inputClass}
						/>
					</label>
				</div>
			);
		case "release_group":
			return (
				<div className="space-y-2">
					<label className="block">
						<span className={labelClass}>Operator</span>
						<select
							value={releaseGroupOp}
							onChange={(e) => setReleaseGroupOp(e.target.value)}
							className={inputClass}
						>
							<option value="is">Is</option>
							<option value="is_not">Is not</option>
						</select>
					</label>
					<MultiSelectField
						label="Release Groups"
						options={fieldOptions?.releaseGroups ?? []}
						selected={selectedReleaseGroups}
						onChange={setSelectedReleaseGroups}
						loading={fieldOptionsLoading}
						inputClass={inputClass}
						labelClass={labelClass}
					/>
				</div>
			);

		// ── Enhanced Seerr Rules ─────────────────────────────────────
		case "seerr_is_4k":
			return (
				<div className="space-y-2">
					<label className="flex items-center gap-2 text-sm">
						<input
							type="checkbox"
							checked={seerrIs4k}
							onChange={(e) => setSeerrIs4k(e.target.checked)}
						/>
						Flag 4K requests
					</label>
					<p className="text-xs text-muted-foreground">
						{seerrIs4k
							? "Matches items with 4K Seerr requests."
							: "Matches items with non-4K Seerr requests."}
					</p>
				</div>
			);
		case "seerr_request_modified_age":
			return (
				<div className="space-y-2">
					<div className="flex gap-2">
						<label className="block flex-1">
							<span className={labelClass}>Operator</span>
							<select
								value={seerrModifiedAgeOp}
								onChange={(e) => setSeerrModifiedAgeOp(e.target.value)}
								className={inputClass}
							>
								<option value="older_than">Older than</option>
								<option value="newer_than">Newer than</option>
							</select>
						</label>
						<label className="block w-24">
							<span className={labelClass}>Days</span>
							<input
								type="number"
								value={seerrModifiedAgeDays}
								onChange={(e) => setSeerrModifiedAgeDays(Number(e.target.value))}
								min={1}
								className={inputClass}
							/>
						</label>
					</div>
					<p className="text-xs text-muted-foreground">
						Flag items by when their Seerr request was last modified.
					</p>
				</div>
			);
		case "seerr_modified_by":
			return (
				<div className="space-y-2">
					<label className="block">
						<span className={labelClass}>Seerr usernames (comma-separated)</span>
						<input
							type="text"
							value={seerrModifiedByUsers}
							onChange={(e) => setSeerrModifiedByUsers(e.target.value)}
							placeholder="admin, john_doe"
							className={inputClass}
						/>
					</label>
					<p className="text-xs text-muted-foreground">
						Flag items whose Seerr request was last modified by these users.
					</p>
				</div>
			);

		// ── Tautulli Rules ───────────────────────────────────────────
		case "tautulli_last_watched":
			return (
				<div className="space-y-2">
					<div className="flex gap-2">
						<label className="block flex-1">
							<span className={labelClass}>Operator</span>
							<select
								value={tautulliLastWatchedOp}
								onChange={(e) => setTautulliLastWatchedOp(e.target.value)}
								className={inputClass}
							>
								<option value="older_than">Last watched older than</option>
								<option value="never">Never watched</option>
							</select>
						</label>
						{tautulliLastWatchedOp !== "never" && (
							<label className="block w-24">
								<span className={labelClass}>Days</span>
								<input
									type="number"
									value={tautulliLastWatchedDays}
									onChange={(e) => setTautulliLastWatchedDays(Number(e.target.value))}
									min={1}
									className={inputClass}
								/>
							</label>
						)}
					</div>
					<p className="text-xs text-muted-foreground">
						Requires a Tautulli instance to be configured.
					</p>
				</div>
			);
		case "tautulli_watch_count": {
			const allowLegacyOperator = positiveTautulliOnly && tautulliWatchCountOp === "less_than";
			const positiveOnly = positiveTautulliOnly && !allowLegacyOperator;
			const legacyNegative = allowLegacyOperator;
			return (
				<div className="space-y-2">
					<div className="flex gap-2">
						<label className="block flex-1">
							<span className={labelClass}>Operator</span>
							<select
								value={tautulliWatchCountOp}
								onChange={(e) => setTautulliWatchCountOp(e.target.value)}
								className={inputClass}
							>
								{!positiveOnly && <option value="less_than">Less than</option>}
								<option value="greater_than">Greater than</option>
							</select>
						</label>
						<label className="block w-24">
							<span className={labelClass}>Count</span>
							<input
								type="number"
								value={tautulliWatchCount}
								onChange={(e) => setTautulliWatchCount(Number(e.target.value))}
								min={0}
								className={inputClass}
							/>
						</label>
					</div>
					<p className="text-xs text-muted-foreground">
						{positiveTautulliOnly
							? "Matches only when verified positive plays exceed the count. Unknown history does not match."
							: "Flag items by total play count from Tautulli."}
					</p>
					{positiveTautulliOnly && legacyNegative && (
						<p className="text-xs text-muted-foreground">
							The saved legacy predicate Less than is unsupported with current positive-only
							Tautulli evidence and is preserved until you change it.
						</p>
					)}
				</div>
			);
		}
		case "tautulli_watched_by":
			return (
				<div className="space-y-2">
					<label className="block">
						<span className={labelClass}>Operator</span>
						<select
							value={tautulliWatchedByOp}
							onChange={(e) => setTautulliWatchedByOp(e.target.value)}
							className={inputClass}
						>
							<option value="includes_any">Watched by any of</option>
							<option value="excludes_all">Not watched by any of</option>
						</select>
					</label>
					<WatchedByUsersField
						provider="Tautulli"
						fixedRuleType={props.fixedRuleType}
						fieldOptions={fieldOptions}
						selected={selectedTautulliUsers}
						onChange={setSelectedTautulliUsers}
						loading={fieldOptionsLoading}
						inputClass={inputClass}
						labelClass={labelClass}
					/>
				</div>
			);

		// ── Plex Rules ──────────────────────────────────────────────
		case "plex_last_watched":
			return (
				<div className="space-y-2">
					<div className="flex gap-2">
						<label className="block flex-1">
							<span className={labelClass}>Operator</span>
							<select
								value={plexLastWatchedOp}
								onChange={(e) => setPlexLastWatchedOp(e.target.value)}
								className={inputClass}
							>
								<option value="older_than">Last watched older than</option>
								<option value="never">Never watched</option>
							</select>
						</label>
						{plexLastWatchedOp !== "never" && (
							<label className="block w-24">
								<span className={labelClass}>Days</span>
								<input
									type="number"
									value={plexLastWatchedDays}
									onChange={(e) => setPlexLastWatchedDays(Number(e.target.value))}
									min={1}
									className={inputClass}
								/>
							</label>
						)}
					</div>
					<p className="text-xs text-muted-foreground">
						Requires a Plex instance to be configured.
					</p>
				</div>
			);
		case "plex_watch_count":
			return (
				<div className="space-y-2">
					<div className="flex gap-2">
						<label className="block flex-1">
							<span className={labelClass}>Operator</span>
							<select
								value={plexWatchCountOp}
								onChange={(e) => setPlexWatchCountOp(e.target.value)}
								disabled={targetScope === "episode"}
								className={inputClass}
							>
								{targetScope === "series" && <option value="less_than">Less than</option>}
								<option value="greater_than">Greater than</option>
							</select>
						</label>
						<label className="block w-24">
							<span className={labelClass}>Count</span>
							<input
								type="number"
								value={plexWatchCountVal}
								onChange={(e) => setPlexWatchCountVal(Number(e.target.value))}
								min={0}
								className={inputClass}
							/>
						</label>
					</div>
					<p className="text-xs text-muted-foreground">
						{targetScope === "episode"
							? "Flag individual Sonarr episodes whose Plex play count is greater than this value."
							: "Flag items by total play count from Plex."}
					</p>
				</div>
			);
		case "plex_on_deck":
			return (
				<div className="space-y-2">
					<label className="flex items-center gap-2 text-sm">
						<input
							type="checkbox"
							checked={plexOnDeckVal}
							onChange={(e) => setPlexOnDeckVal(e.target.checked)}
						/>
						Item is on Continue Watching
					</label>
					<p className="text-xs text-muted-foreground">
						{plexOnDeckVal
							? "Matches items currently on Plex's Continue Watching / On Deck."
							: "Matches items NOT on Plex's Continue Watching / On Deck."}
					</p>
				</div>
			);
		case "plex_user_rating":
			return (
				<div className="space-y-2">
					<div className="flex gap-2">
						<label className="block flex-1">
							<span className={labelClass}>Operator</span>
							<select
								value={plexUserRatingOp}
								onChange={(e) => setPlexUserRatingOp(e.target.value)}
								className={inputClass}
							>
								<option value="less_than">Less than</option>
								<option value="greater_than">Greater than</option>
								<option value="unrated">Unrated</option>
							</select>
						</label>
						{plexUserRatingOp !== "unrated" && (
							<label className="block w-24">
								<span className={labelClass}>Rating</span>
								<input
									type="number"
									value={plexUserRatingVal}
									onChange={(e) => setPlexUserRatingVal(Number(e.target.value))}
									min={0}
									max={10}
									step={0.5}
									className={inputClass}
								/>
							</label>
						)}
					</div>
					<p className="text-xs text-muted-foreground">
						Flag items by user star rating in Plex (0-10 scale).
					</p>
				</div>
			);
		case "plex_watched_by":
			return (
				<div className="space-y-2">
					<label className="block">
						<span className={labelClass}>Operator</span>
						<select
							value={plexWatchedByOp}
							onChange={(e) => setPlexWatchedByOp(e.target.value)}
							className={inputClass}
						>
							<option value="includes_any">Watched by any of</option>
							<option value="excludes_all">Not watched by any of</option>
						</select>
					</label>
					<WatchedByUsersField
						provider="Plex"
						fieldOptions={fieldOptions}
						selected={selectedPlexUsers}
						onChange={setSelectedPlexUsers}
						loading={fieldOptionsLoading}
						inputClass={inputClass}
						labelClass={labelClass}
					/>
				</div>
			);

		// ── Phase C: New Rule Types ──────────────────────────────────
		case "imdb_rating":
			return (
				<div className="flex gap-2">
					<label className="block flex-1">
						<span className={labelClass}>Operator</span>
						<select
							value={imdbRatingOp}
							onChange={(e) => setImdbRatingOp(e.target.value)}
							className={inputClass}
						>
							<option value="less_than">Less than</option>
							<option value="greater_than">Greater than</option>
							<option value="unrated">Unrated</option>
						</select>
					</label>
					{imdbRatingOp !== "unrated" && (
						<label className="block w-24">
							<span className={labelClass}>IMDb Score</span>
							<input
								type="number"
								value={imdbRatingScore}
								onChange={(e) => setImdbRatingScore(Number(e.target.value))}
								min={0}
								max={10}
								step={0.1}
								className={inputClass}
							/>
						</label>
					)}
				</div>
			);
		case "file_path":
			return (
				<div className="space-y-2">
					<label className="block">
						<span className={labelClass}>Operator</span>
						<select
							value={filePathOp}
							onChange={(e) => setFilePathOp(e.target.value)}
							className={inputClass}
						>
							<option value="matches">Matches</option>
							<option value="not_matches">Does not match</option>
						</select>
					</label>
					<label className="block">
						<span className={labelClass}>Field</span>
						<select
							value={filePathField}
							onChange={(e) => setFilePathField(e.target.value)}
							className={inputClass}
						>
							<option value="path">File Path</option>
							<option value="rootFolderPath">Root Folder Path</option>
						</select>
					</label>
					<label className="block">
						<span className={labelClass}>Regex Pattern</span>
						<input
							type="text"
							value={filePathPattern}
							onChange={(e) => setFilePathPattern(e.target.value)}
							placeholder="/mnt/data/movies"
							className={inputClass}
						/>
					</label>
				</div>
			);
		case "seerr_is_requested":
			return (
				<div className="space-y-2">
					<label className="flex items-center gap-2 text-sm">
						<input
							type="checkbox"
							checked={seerrIsRequested}
							onChange={(e) => setSeerrIsRequested(e.target.checked)}
						/>
						Has a Seerr request
					</label>
					<p className="text-xs text-muted-foreground">
						{seerrIsRequested
							? "Matches items that have at least one Seerr request."
							: "Matches items that have no Seerr request."}
					</p>
				</div>
			);
		case "seerr_request_count":
			return (
				<div className="flex gap-2">
					<label className="block flex-1">
						<span className={labelClass}>Operator</span>
						<select
							value={seerrRequestCountOp}
							onChange={(e) => setSeerrRequestCountOp(e.target.value)}
							className={inputClass}
						>
							<option value="less_than">Less than</option>
							<option value="greater_than">Greater than</option>
							<option value="equals">Equals</option>
						</select>
					</label>
					<label className="block w-24">
						<span className={labelClass}>Count</span>
						<input
							type="number"
							value={seerrRequestCountVal}
							onChange={(e) => setSeerrRequestCountVal(Number(e.target.value))}
							min={0}
							className={inputClass}
						/>
					</label>
				</div>
			);
		case "audio_channels":
			return (
				<div className="flex gap-2">
					<label className="block flex-1">
						<span className={labelClass}>Operator</span>
						<select
							value={audioChannelsOp}
							onChange={(e) => setAudioChannelsOp(e.target.value)}
							className={inputClass}
						>
							<option value="is">Is</option>
							<option value="is_not">Is not</option>
							<option value="greater_than">Greater than</option>
							<option value="less_than">Less than</option>
						</select>
					</label>
					<label className="block w-24">
						<span className={labelClass}>Channels</span>
						<input
							type="number"
							value={audioChannelsVal}
							onChange={(e) => setAudioChannelsVal(Number(e.target.value))}
							min={1}
							className={inputClass}
						/>
					</label>
				</div>
			);
		case "tag_match":
			return (
				<TagMatchFields
					tagMatchOp={tagMatchOp}
					setTagMatchOp={setTagMatchOp}
					selectedTagIds={selectedTagIds}
					setSelectedTagIds={setSelectedTagIds}
					fieldOptions={fieldOptions}
					inputClass={inputClass}
					labelClass={labelClass}
				/>
			);

		// ── Phase D: Plex Collections & Labels ───────────────────────
		case "plex_collection":
			return (
				<div className="space-y-2">
					<label className="block">
						<span className={labelClass}>Operator</span>
						<select
							value={plexCollectionOp}
							onChange={(e) => setPlexCollectionOp(e.target.value)}
							className={inputClass}
						>
							<option value="in">In collection</option>
							<option value="not_in">Not in collection</option>
						</select>
					</label>
					<MultiSelectField
						label="Plex Collections"
						options={fieldOptions?.plexCollections ?? []}
						selected={selectedPlexCollections}
						onChange={setSelectedPlexCollections}
						loading={fieldOptionsLoading}
						inputClass={inputClass}
						labelClass={labelClass}
					/>
				</div>
			);
		case "plex_label":
			return (
				<div className="space-y-2">
					<label className="block">
						<span className={labelClass}>Operator</span>
						<select
							value={plexLabelOp}
							onChange={(e) => setPlexLabelOp(e.target.value)}
							className={inputClass}
						>
							<option value="has_any">Has any of</option>
							<option value="has_none">Has none of</option>
						</select>
					</label>
					<MultiSelectField
						label="Plex Labels"
						options={fieldOptions?.plexLabels ?? []}
						selected={selectedPlexLabels}
						onChange={setSelectedPlexLabels}
						loading={fieldOptionsLoading}
						inputClass={inputClass}
						labelClass={labelClass}
					/>
				</div>
			);

		// Phase E: Plex added_at
		case "plex_added_at":
			return (
				<div className="flex gap-2">
					<label className="block flex-1">
						<span className={labelClass}>Operator</span>
						<select
							value={plexAddedAtOp}
							onChange={(e) => setPlexAddedAtOp(e.target.value)}
							className={inputClass}
						>
							<option value="older_than">Added more than</option>
							<option value="newer_than">Added within last</option>
						</select>
					</label>
					<label className="block w-24">
						<span className={labelClass}>Days</span>
						<input
							type="number"
							value={plexAddedAtDays}
							onChange={(e) => setPlexAddedAtDays(Number(e.target.value))}
							min={1}
							className={inputClass}
						/>
					</label>
				</div>
			);

		// ── Jellyfin Rules ──────────────────────────────────────────────
		case "jellyfin_last_watched":
			return (
				<div className="space-y-2">
					<div className="flex gap-2">
						<label className="block flex-1">
							<span className={labelClass}>Operator</span>
							<select
								value={jellyfinLastWatchedOp}
								onChange={(e) => setJellyfinLastWatchedOp(e.target.value)}
								className={inputClass}
							>
								<option value="older_than">Last watched older than</option>
								<option value="never">Never watched</option>
							</select>
						</label>
						{jellyfinLastWatchedOp !== "never" && (
							<label className="block w-24">
								<span className={labelClass}>Days</span>
								<input
									type="number"
									value={jellyfinLastWatchedDays}
									onChange={(e) => setJellyfinLastWatchedDays(Number(e.target.value))}
									min={1}
									className={inputClass}
								/>
							</label>
						)}
					</div>
					<p className="text-xs text-muted-foreground">
						Requires a Jellyfin instance to be configured.
					</p>
				</div>
			);
		case "jellyfin_watch_count":
			return (
				<div className="space-y-2">
					<div className="flex gap-2">
						<label className="block flex-1">
							<span className={labelClass}>Operator</span>
							<select
								value={jellyfinWatchCountOp}
								onChange={(e) => setJellyfinWatchCountOp(e.target.value)}
								className={inputClass}
							>
								<option value="less_than">Less than</option>
								<option value="greater_than">Greater than</option>
							</select>
						</label>
						<label className="block w-24">
							<span className={labelClass}>Count</span>
							<input
								type="number"
								value={jellyfinWatchCountVal}
								onChange={(e) => setJellyfinWatchCountVal(Number(e.target.value))}
								min={0}
								className={inputClass}
							/>
						</label>
					</div>
					<p className="text-xs text-muted-foreground">
						Flag items by total play count from Jellyfin.
					</p>
				</div>
			);
		case "jellyfin_on_deck":
			return (
				<div className="space-y-2">
					<label className="flex items-center gap-2 text-sm">
						<input
							type="checkbox"
							checked={jellyfinOnDeckVal}
							onChange={(e) => setJellyfinOnDeckVal(e.target.checked)}
						/>
						Item is on Continue Watching
					</label>
					<p className="text-xs text-muted-foreground">
						{jellyfinOnDeckVal
							? "Matches items currently on Jellyfin's Continue Watching."
							: "Matches items NOT on Jellyfin's Continue Watching."}
					</p>
				</div>
			);
		case "jellyfin_user_rating":
			return (
				<div className="space-y-2">
					<div className="flex gap-2">
						<label className="block flex-1">
							<span className={labelClass}>Operator</span>
							<select
								value={jellyfinUserRatingOp}
								onChange={(e) => setJellyfinUserRatingOp(e.target.value)}
								className={inputClass}
							>
								<option value="less_than">Less than</option>
								<option value="greater_than">Greater than</option>
								<option value="unrated">Unrated</option>
							</select>
						</label>
						{jellyfinUserRatingOp !== "unrated" && (
							<label className="block w-24">
								<span className={labelClass}>Rating</span>
								<input
									type="number"
									value={jellyfinUserRatingVal}
									onChange={(e) => setJellyfinUserRatingVal(Number(e.target.value))}
									min={0}
									max={10}
									step={0.5}
									className={inputClass}
								/>
							</label>
						)}
					</div>
					<p className="text-xs text-muted-foreground">
						Flag items by user rating in Jellyfin (0-10; favorites = 10).
					</p>
				</div>
			);
		case "jellyfin_watched_by":
			return (
				<div className="space-y-2">
					<label className="block">
						<span className={labelClass}>Operator</span>
						<select
							value={jellyfinWatchedByOp}
							onChange={(e) => setJellyfinWatchedByOp(e.target.value)}
							className={inputClass}
						>
							<option value="includes_any">Watched by any of</option>
							<option value="excludes_all">Not watched by any of</option>
						</select>
					</label>
					<MultiSelectField
						label="Jellyfin Users"
						options={fieldOptions?.jellyfinUsers ?? []}
						selected={selectedJellyfinUsers}
						onChange={setSelectedJellyfinUsers}
						loading={fieldOptionsLoading}
						inputClass={inputClass}
						labelClass={labelClass}
					/>
					<p className="text-xs text-muted-foreground">
						Flag items based on which Jellyfin users have watched them.
					</p>
				</div>
			);
		case "jellyfin_added_at":
			return (
				<div className="flex gap-2">
					<label className="block flex-1">
						<span className={labelClass}>Operator</span>
						<select
							value={jellyfinAddedAtOp}
							onChange={(e) => setJellyfinAddedAtOp(e.target.value)}
							className={inputClass}
						>
							<option value="older_than">Added more than</option>
							<option value="newer_than">Added within last</option>
						</select>
					</label>
					<label className="block w-24">
						<span className={labelClass}>Days</span>
						<input
							type="number"
							value={jellyfinAddedAtDays}
							onChange={(e) => setJellyfinAddedAtDays(Number(e.target.value))}
							min={1}
							className={inputClass}
						/>
					</label>
				</div>
			);

		// Phase 2/3: Behavior analysis — delegate to ConditionParamsFields
		case "plex_episode_completion":
		case "jellyfin_episode_completion":
		case "user_retention":
		case "staleness_score":
		case "recently_active":
		case "tmdb_list_member":
		case "trakt_list_member":
			return (
				<ConditionParamsFields
					ruleType={ruleType}
					params={behaviorParams}
					onParamsChange={setBehaviorParams}
					fieldOptions={fieldOptions}
					fieldOptionsLoading={fieldOptionsLoading}
					inputClass={inputClass}
					labelClass={labelClass}
				/>
			);

		default:
			return null;
	}
}

// ============================================================================
// Tag Match Fields (shared by ParamsFields)
// ============================================================================

function TagMatchFields({
	tagMatchOp,
	setTagMatchOp,
	selectedTagIds,
	setSelectedTagIds,
	fieldOptions,
	inputClass,
	labelClass,
}: {
	tagMatchOp: string;
	setTagMatchOp: (v: string) => void;
	selectedTagIds: number[];
	setSelectedTagIds: (v: number[]) => void;
	fieldOptions: CleanupFieldOptionsResponse | undefined;
	inputClass: string;
	labelClass: string;
}) {
	const { gradient } = useThemeGradient();
	const tags = fieldOptions?.arrTags ?? [];

	const toggleTag = (id: number) => {
		setSelectedTagIds(
			selectedTagIds.includes(id)
				? selectedTagIds.filter((t) => t !== id)
				: [...selectedTagIds, id],
		);
	};

	return (
		<div className="space-y-2">
			<label className="block">
				<span className={labelClass}>Operator</span>
				<select
					value={tagMatchOp}
					onChange={(e) => setTagMatchOp(e.target.value)}
					className={inputClass}
				>
					<option value="includes_any">Includes any of</option>
					<option value="excludes_all">Excludes all of</option>
				</select>
			</label>
			{tags.length > 0 ? (
				<div>
					<span className={labelClass}>Tags</span>
					<div className="flex flex-wrap gap-1.5 mt-1.5">
						{tags.map((tag) => {
							const isSelected = selectedTagIds.includes(tag.id);
							return (
								<button
									key={tag.id}
									type="button"
									onClick={() => toggleTag(tag.id)}
									className="rounded-lg border px-2.5 py-1 text-xs font-medium transition-all duration-200"
									style={
										isSelected
											? {
													borderColor: gradient.from,
													backgroundColor: gradient.fromLight,
													color: gradient.from,
												}
											: { borderColor: "var(--color-border)" }
									}
								>
									{tag.label}
								</button>
							);
						})}
					</div>
				</div>
			) : (
				<label className="block">
					<span className={labelClass}>Tag IDs (comma-separated)</span>
					<input
						type="text"
						value={selectedTagIds.join(", ")}
						onChange={(e) =>
							setSelectedTagIds(
								e.target.value
									.split(",")
									.map((s) => Number(s.trim()))
									.filter((n) => !Number.isNaN(n) && n > 0),
							)
						}
						placeholder="1, 5, 12"
						className={inputClass}
					/>
				</label>
			)}
		</div>
	);
}

// ============================================================================
// Exclude Tags Picker
// ============================================================================

function ExcludeTagsPicker({
	excludeTags,
	setExcludeTags,
	fieldOptions,
	inputClass,
	labelClass,
}: {
	excludeTags: number[];
	setExcludeTags: (v: number[]) => void;
	fieldOptions: CleanupFieldOptionsResponse | undefined;
	inputClass: string;
	labelClass: string;
}) {
	const { gradient } = useThemeGradient();
	const tags = fieldOptions?.arrTags ?? [];

	const toggleTag = (id: number) => {
		setExcludeTags(
			excludeTags.includes(id) ? excludeTags.filter((t) => t !== id) : [...excludeTags, id],
		);
	};

	if (tags.length === 0) {
		return (
			<label className="block">
				<span className={labelClass}>Exclude Tag IDs (comma-separated)</span>
				<input
					type="text"
					value={excludeTags.join(", ")}
					onChange={(e) =>
						setExcludeTags(
							e.target.value
								.split(",")
								.map((s) => Number(s.trim()))
								.filter((n) => !Number.isNaN(n) && n > 0),
						)
					}
					placeholder="e.g., 1, 5, 12"
					className={inputClass}
				/>
			</label>
		);
	}

	return (
		<div>
			<span className={labelClass}>Exclude Tags</span>
			<div className="flex flex-wrap gap-1.5 mt-1.5">
				{tags.map((tag) => {
					const isSelected = excludeTags.includes(tag.id);
					return (
						<button
							key={tag.id}
							type="button"
							onClick={() => toggleTag(tag.id)}
							aria-pressed={isSelected}
							className="rounded-lg border px-2.5 py-1 text-xs font-medium transition-all duration-200"
							style={
								isSelected
									? {
											borderColor: gradient.from,
											backgroundColor: gradient.fromLight,
											color: gradient.from,
										}
									: { borderColor: "var(--color-border)" }
							}
						>
							{tag.label}
						</button>
					);
				})}
			</div>
		</div>
	);
}
