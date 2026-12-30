"use client";

import { AlertCircle, RotateCcw, Save, Settings, Trash2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { PremiumSkeleton } from "../../../components/layout/premium-components";
import {
	Button,
	LegacyDialog,
	LegacyDialogContent,
	LegacyDialogDescription,
	LegacyDialogFooter,
	LegacyDialogHeader,
	LegacyDialogTitle,
} from "../../../components/ui";
import {
	useDeleteInstanceOverrides,
	useInstanceOverrides,
	useUpdateInstanceOverrides,
} from "../../../hooks/api/useInstanceOverrides";
import { getErrorMessage } from "../../../lib/error-utils";
import { cn } from "../../../lib/utils";
import { useDeploymentLabels } from "../hooks/use-deployment-labels";

interface CustomFormatOverrideRow {
	trashId: string;
	name: string;
	defaultScore: number; // Score from the template (TRaSH Guides default)
	overrideScore?: number; // Custom score for this instance (optional)
	enabled: boolean;
}

interface InstanceOverrideEditorProps {
	open: boolean;
	onClose: () => void;
	templateId: string | null;
	templateName?: string;
	instanceId: string | null;
	instanceLabel?: string;
	instanceIndex?: number;
	customFormats: Array<{
		trashId: string;
		name: string;
		defaultScore: number; // Original score from TRaSH Guides template
		instanceOverrideScore?: number; // Current instance-specific override (if any)
	}>;
}

export const InstanceOverrideEditor = ({
	open,
	onClose,
	templateId,
	templateName,
	instanceId,
	instanceLabel,
	instanceIndex,
	customFormats,
}: InstanceOverrideEditorProps) => {
	const { incognito, displayInstance, displayTemplate } = useDeploymentLabels();
	const { data, isLoading, error, refetch } = useInstanceOverrides(templateId, instanceId);
	const updateMutation = useUpdateInstanceOverrides();
	const deleteMutation = useDeleteInstanceOverrides();

	// Combined mutation state to prevent concurrent requests
	const isMutating = updateMutation.isPending || deleteMutation.isPending;

	const [editedOverrides, setEditedOverrides] = useState<CustomFormatOverrideRow[]>([]);
	const [hasChanges, setHasChanges] = useState(false);
	// Track pending edits via ref to prevent useEffect from resetting mid-edit
	// (customFormats is a new array reference on every parent render)
	const pendingEditsRef = useRef(false);

	// Reset pending edits guard when dialog opens/closes
	useEffect(() => {
		if (!open) {
			pendingEditsRef.current = false;
		}
	}, [open]);

	// Initialize edited overrides when data loads
	// Merge customFormats (default scores) with saved overrides from API
	useEffect(() => {
		if (pendingEditsRef.current) return;
		if (customFormats.length > 0) {
			const overrides = data?.overrides;
			const scoreOverrides = overrides?.cfScoreOverrides || {};
			const cfOverrides = overrides?.cfSelectionOverrides || {};

			const rows: CustomFormatOverrideRow[] = customFormats.map((cf) => ({
				trashId: cf.trashId,
				name: cf.name,
				defaultScore: cf.defaultScore, // TRaSH Guides template default
				overrideScore: scoreOverrides[cf.trashId], // Saved instance override (if any)
				enabled: cfOverrides[cf.trashId]?.enabled ?? true,
			}));

			setEditedOverrides(rows);
			setHasChanges(false);
		}
	}, [data, customFormats]);

	const handleScoreChange = (trashId: string, value: string) => {
		// Parse the value with strict integer validation
		// Empty string means undefined (clear the override)
		// Only accept strings that match integer-only pattern
		let numValue: number | undefined;

		if (value === "") {
			numValue = undefined;
		} else if (/^-?\d+$/.test(value)) {
			// Valid integer pattern - convert and verify
			const parsed = Number(value);
			if (Number.isFinite(parsed) && Number.isInteger(parsed)) {
				numValue = parsed;
			} else {
				numValue = undefined;
			}
		} else {
			// Invalid input (contains decimals, letters, etc.)
			numValue = undefined;
		}

		setEditedOverrides((prev) =>
			prev.map((row) => (row.trashId === trashId ? { ...row, overrideScore: numValue } : row)),
		);
		pendingEditsRef.current = true;
		setHasChanges(true);
	};

	const handleEnabledChange = (trashId: string, enabled: boolean) => {
		setEditedOverrides((prev) =>
			prev.map((row) => (row.trashId === trashId ? { ...row, enabled } : row)),
		);
		pendingEditsRef.current = true;
		setHasChanges(true);
	};

	const handleResetToBase = (trashId: string) => {
		setEditedOverrides((prev) =>
			prev.map((row) =>
				row.trashId === trashId ? { ...row, overrideScore: undefined, enabled: true } : row,
			),
		);
		pendingEditsRef.current = true;
		setHasChanges(true);
	};

	const handleResetAll = () => {
		setEditedOverrides((prev) =>
			prev.map((row) => ({
				...row,
				overrideScore: undefined,
				enabled: true,
			})),
		);
		pendingEditsRef.current = true;
		setHasChanges(true);
	};

	const handleSave = async () => {
		if (!templateId || !instanceId) return;

		const scoreOverrides: Record<string, number> = {};
		const cfOverrides: Record<string, { enabled: boolean }> = {};

		for (const row of editedOverrides) {
			// Only include score overrides that differ from default
			if (row.overrideScore !== undefined && row.overrideScore !== row.defaultScore) {
				scoreOverrides[row.trashId] = row.overrideScore;
			}

			// Only include CF overrides if disabled
			if (!row.enabled) {
				cfOverrides[row.trashId] = { enabled: false };
			}
		}

		try {
			await updateMutation.mutateAsync({
				templateId,
				instanceId,
				payload: {
					scoreOverrides,
					cfOverrides,
				},
			});
			// Clear pending edits guard before refetch so useEffect can rebuild from fresh data
			pendingEditsRef.current = false;
			// Refetch to ensure we have the latest data from the server
			await refetch();
			setHasChanges(false);
			toast.success("Instance overrides saved successfully");
		} catch (_err) {
			toast.error("Failed to save instance overrides");
		}
	};

	const handleDeleteAll = async () => {
		if (!templateId || !instanceId) return;

		try {
			await deleteMutation.mutateAsync({ templateId, instanceId });
			// Clear pending edits guard before refetch
			pendingEditsRef.current = false;
			// Refetch to ensure we have the latest data from the server
			await refetch();
			setEditedOverrides((prev) =>
				prev.map((row) => ({
					...row,
					overrideScore: undefined,
					enabled: true,
				})),
			);
			setHasChanges(false);
			toast.success("All instance overrides deleted");
		} catch (_err) {
			toast.error("Failed to delete instance overrides");
		}
	};

	const totalOverrides = editedOverrides.filter(
		(row) => row.overrideScore !== undefined || !row.enabled,
	).length;

	return (
		<LegacyDialog open={open} onOpenChange={onClose} size="xl">
			<LegacyDialogHeader>
				<LegacyDialogTitle>
					<div className="flex items-center gap-2">
						<Settings className="h-5 w-5" />
						Instance Overrides
					</div>
				</LegacyDialogTitle>
				<LegacyDialogDescription>
					Customize Custom Format scores and enable/disable CFs for this instance
					{templateName && ` - Template: "${displayTemplate(templateName)}"`}
					{instanceLabel && ` → Instance: "${displayInstance(instanceLabel, instanceIndex)}"`}
				</LegacyDialogDescription>
			</LegacyDialogHeader>

			<LegacyDialogContent className="space-y-4">
				{isLoading && (
					<div className="space-y-4">
						<PremiumSkeleton variant="card" className="h-12 w-full" />
						<PremiumSkeleton
							variant="card"
							className="h-64 w-full"
							style={{ animationDelay: "50ms" }}
						/>
					</div>
				)}

				{error && (
					<div className="rounded-lg border border-red-500/30 bg-red-500/10 p-4">
						<div className="flex items-start gap-3">
							<AlertCircle className="h-5 w-5 text-red-600 dark:text-red-400 mt-0.5 shrink-0" />
							<div>
								<p className="text-sm font-medium text-foreground">
									Failed to load instance overrides
								</p>
								<p className="text-sm text-muted-foreground mt-1">
									{incognito
										? "Details hidden in incognito mode."
										: getErrorMessage(error, "Please try again")}
								</p>
							</div>
						</div>
					</div>
				)}

				{data && editedOverrides.length > 0 && (
					<>
						{/* Summary Stats */}
						<div className="rounded-lg border border-border bg-card p-4">
							<div className="flex items-center justify-between">
								<div>
									<p className="text-sm font-medium text-foreground">
										Active Overrides: {totalOverrides} / {editedOverrides.length}
									</p>
									<p className="text-xs text-muted-foreground mt-1">
										Customize scores and enable/disable Custom Formats for this instance only
									</p>
								</div>
								<Button
									variant="secondary"
									size="sm"
									onClick={handleResetAll}
									disabled={isMutating || totalOverrides === 0}
									title="Reset all to template defaults"
									className="gap-2"
								>
									<RotateCcw className="h-3 w-3" />
									Reset All
								</Button>
							</div>
						</div>

						{/* Custom Format Override Table */}
						<div className="space-y-2">
							<h3 className="text-sm font-medium text-foreground">Custom Format Overrides</h3>
							<div className="max-h-96 overflow-y-auto border border-border rounded-lg">
								<table className="w-full text-sm">
									<thead className="bg-card sticky top-0">
										<tr>
											<th className="text-left p-3 font-medium text-foreground">Enabled</th>
											<th className="text-left p-3 font-medium text-foreground">Custom Format</th>
											<th className="text-center p-3 font-medium text-foreground">Default Score</th>
											<th className="text-center p-3 font-medium text-foreground">
												Override Score
											</th>
											<th className="text-center p-3 font-medium text-foreground">Actions</th>
										</tr>
									</thead>
									<tbody className="divide-y divide-border">
										{editedOverrides.map((row) => {
											const hasOverride = row.overrideScore !== undefined || !row.enabled;
											return (
												<tr
													key={row.trashId}
													className={cn("transition", hasOverride && "bg-primary/5")}
												>
													<td className="p-3">
														<input
															type="checkbox"
															checked={row.enabled}
															onChange={(e) => handleEnabledChange(row.trashId, e.target.checked)}
															aria-label={`Enable ${row.name || row.trashId}`}
															className="w-4 h-4 rounded border-border"
														/>
													</td>
													<td className="p-3">
														<span
															className={cn(
																"text-sm",
																!row.enabled && "text-muted-foreground line-through",
															)}
														>
															{row.name}
														</span>
													</td>
													<td className="p-3 text-center">
														<span className="text-sm text-muted-foreground">
															{row.defaultScore}
														</span>
													</td>
													<td className="p-3">
														<input
															type="number"
															value={row.overrideScore ?? ""}
															onChange={(e) => handleScoreChange(row.trashId, e.target.value)}
															placeholder={row.defaultScore.toString()}
															disabled={!row.enabled}
															className="w-20 px-2 py-1 text-center rounded border border-border bg-background text-sm disabled:opacity-50 disabled:cursor-not-allowed"
														/>
													</td>
													<td className="p-3 text-center">
														<Button
															variant="ghost"
															size="sm"
															onClick={() => handleResetToBase(row.trashId)}
															disabled={!hasOverride}
															title="Reset to template default"
														>
															<RotateCcw className="h-3 w-3" />
														</Button>
													</td>
												</tr>
											);
										})}
									</tbody>
								</table>
							</div>
						</div>

						{/* Changes Indicator */}
						{hasChanges && (
							<div className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-3">
								<p className="text-sm text-amber-700 dark:text-amber-300">
									You have unsaved changes. Click &quot;Save Overrides&quot; to apply them.
								</p>
							</div>
						)}
					</>
				)}
			</LegacyDialogContent>

			<LegacyDialogFooter>
				<Button
					variant="danger"
					onClick={handleDeleteAll}
					disabled={isMutating || totalOverrides === 0}
					className="mr-auto gap-1"
					title="Delete all instance overrides"
				>
					<Trash2 className="h-4 w-4" />
					Delete All
				</Button>

				<Button variant="ghost" onClick={onClose}>
					{hasChanges ? "Cancel" : "Close"}
				</Button>

				<Button
					variant="primary"
					onClick={handleSave}
					disabled={!hasChanges || isMutating}
					className="gap-2"
				>
					{updateMutation.isPending ? (
						<>
							<div className="h-4 w-4 animate-spin rounded-full border-2 border-white border-t-transparent" />
							Saving...
						</>
					) : (
						<>
							<Save className="h-4 w-4" />
							Save Overrides
						</>
					)}
				</Button>
			</LegacyDialogFooter>
		</LegacyDialog>
	);
};
