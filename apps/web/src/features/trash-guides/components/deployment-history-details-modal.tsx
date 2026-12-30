"use client";

import { format } from "date-fns";
import { AlertCircle, CheckCircle2, History, XCircle } from "lucide-react";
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
import { useDeploymentHistoryDetail } from "../../../hooks/api/useDeploymentHistory";
import { useThemeGradient } from "../../../hooks/useThemeGradient";
import { SEMANTIC_COLORS } from "../../../lib/theme-gradients";
import { useDeploymentLabels } from "../hooks/use-deployment-labels";

interface DeploymentHistoryDetailsModalProps {
	historyId: string;
	deploymentNumber?: number;
	onClose: () => void;
	onUndeploy?: (historyId: string) => void;
}

type AppliedConfig = {
	name: string;
	action: string;
};

type AppliedConfigGroupKey = "custom_format" | "quality_profile" | "naming" | "other";

const APPLIED_CONFIG_GROUPS: Array<{ key: AppliedConfigGroupKey; label: string }> = [
	{ key: "custom_format", label: "Applied Custom Formats" },
	{ key: "quality_profile", label: "Applied Quality Profiles" },
	{ key: "naming", label: "Applied Naming Configurations" },
	{ key: "other", label: "Applied Configurations" },
];

function getAppliedConfigGroup(config: AppliedConfig): AppliedConfigGroupKey {
	const type = Reflect.get(config, "type");
	if (type === undefined || type === "custom_format") return "custom_format";
	if (type === "quality_profile" || type === "naming") return type;
	return "other";
}

export function DeploymentHistoryDetailsModal({
	historyId,
	deploymentNumber,
	onClose,
	onUndeploy,
}: DeploymentHistoryDetailsModalProps) {
	const { incognito, displayInstance, displayTemplate } = useDeploymentLabels();
	const { gradient: themeGradient } = useThemeGradient();
	const { data, isLoading, error } = useDeploymentHistoryDetail(historyId);
	const appliedConfigGroups = APPLIED_CONFIG_GROUPS.map((group) => ({
		...group,
		configs: (data?.data.appliedConfigs ?? []).filter(
			(config) => getAppliedConfigGroup(config) === group.key,
		),
	}));

	return (
		<LegacyDialog open={true} onOpenChange={onClose} size="lg">
			<LegacyDialogHeader
				icon={<History className="h-6 w-6" style={{ color: themeGradient.from }} />}
			>
				<div>
					<LegacyDialogTitle>Deployment Details</LegacyDialogTitle>
					<LegacyDialogDescription>
						{incognito && deploymentNumber !== undefined
							? `Deployment ${deploymentNumber}`
							: "View details of this deployment"}
					</LegacyDialogDescription>
				</div>
			</LegacyDialogHeader>

			<LegacyDialogContent className="space-y-6">
				{isLoading && (
					<div className="space-y-4">
						<PremiumSkeleton variant="card" className="h-24 w-full" />
						<PremiumSkeleton
							variant="card"
							className="h-32 w-full"
							style={{ animationDelay: "50ms" }}
						/>
						<PremiumSkeleton
							variant="card"
							className="h-48 w-full"
							style={{ animationDelay: "100ms" }}
						/>
					</div>
				)}

				{error && (
					<div
						className="rounded-xl p-4"
						style={{
							backgroundColor: SEMANTIC_COLORS.error.bg,
							border: `1px solid ${SEMANTIC_COLORS.error.border}`,
						}}
					>
						<div className="flex items-start gap-3">
							<AlertCircle
								className="h-5 w-5 mt-0.5 shrink-0"
								style={{ color: SEMANTIC_COLORS.error.from }}
							/>
							<div>
								<p className="text-sm font-medium text-foreground">
									Failed to load deployment details
								</p>
								<p className="text-sm text-muted-foreground mt-1">
									{incognito ? "Details hidden in incognito mode." : error.message}
								</p>
							</div>
						</div>
					</div>
				)}

				{data?.data && (
					<>
						{/* Overview Section */}
						<div className="rounded-xl border border-border/50 bg-card/30 backdrop-blur-xs p-4">
							<h3 className="text-sm font-medium text-foreground mb-3">Overview</h3>
							<div className="grid grid-cols-2 gap-4">
								<InfoField
									label="Deployed At"
									value={format(new Date(data.data.deployedAt), "MMM d, yyyy 'at' h:mm a")}
								/>
								<InfoField
									label="Duration"
									value={data.data.duration ? `${data.data.duration} seconds` : "N/A"}
								/>
								<InfoField label="Status" value={data.data.status} />
								<InfoField
									label="Deployed By"
									value={incognito ? "Operator" : data.data.deployedBy}
								/>
								{data.data.rolledBack && (
									<InfoField
										label="Rolled Back"
										value={
											data.data.rolledBackAt
												? format(new Date(data.data.rolledBackAt), "MMM d, yyyy 'at' h:mm a")
												: "Yes"
										}
									/>
								)}
							</div>
						</div>

						{/* Instance & Template Section */}
						<div className="rounded-xl border border-border/50 bg-card/30 backdrop-blur-xs p-4">
							<h3 className="text-sm font-medium text-foreground mb-3">Instance & Template</h3>
							<div className="grid grid-cols-2 gap-4">
								{data.data.instance && (
									<>
										<InfoField label="Instance" value={displayInstance(data.data.instance.label)} />
										<InfoField label="Instance Service" value={data.data.instance.service} />
									</>
								)}
								{data.data.template && (
									<>
										<InfoField label="Template" value={displayTemplate(data.data.template.name)} />
										<InfoField label="Template Type" value={data.data.template.serviceType} />
										{!incognito && data.data.template.description && (
											<div className="col-span-2">
												<InfoField label="Description" value={data.data.template.description} />
											</div>
										)}
									</>
								)}
							</div>
						</div>

						{/* Results Section */}
						<div className="rounded-xl border border-border/50 bg-card/30 backdrop-blur-xs p-4">
							<h3 className="text-sm font-medium text-foreground mb-3">Results</h3>
							<div className="grid grid-cols-3 gap-4">
								<div className="space-y-1">
									<p className="text-xs" style={{ color: SEMANTIC_COLORS.success.text }}>
										Applied
									</p>
									<p
										className="text-2xl font-semibold"
										style={{ color: SEMANTIC_COLORS.success.from }}
									>
										{data.data.appliedCFs}
									</p>
								</div>
								<div className="space-y-1">
									<p className="text-xs" style={{ color: SEMANTIC_COLORS.error.text }}>
										Failed
									</p>
									<p
										className="text-2xl font-semibold"
										style={{ color: SEMANTIC_COLORS.error.from }}
									>
										{data.data.failedCFs}
									</p>
								</div>
								<div className="space-y-1">
									<p className="text-xs" style={{ color: themeGradient.from }}>
										Total
									</p>
									<p className="text-2xl font-semibold" style={{ color: themeGradient.from }}>
										{data.data.totalCFs}
									</p>
								</div>
							</div>
						</div>

						{/* Applied Configs Sections */}
						{appliedConfigGroups.map(
							(group) =>
								group.configs.length > 0 && (
									<AppliedConfigSection
										key={group.key}
										label={group.label}
										configs={group.configs}
										incognito={incognito}
									/>
								),
						)}

						{/* Failed Configs Section */}
						{data.data.failedConfigs && data.data.failedConfigs.length > 0 && (
							<div className="space-y-3">
								<h3 className="text-sm font-medium" style={{ color: SEMANTIC_COLORS.error.text }}>
									Failed Custom Formats ({data.data.failedConfigs.length})
								</h3>
								<div
									className="rounded-xl divide-y max-h-48 overflow-y-auto"
									style={{
										backgroundColor: SEMANTIC_COLORS.error.bg,
										border: `1px solid ${SEMANTIC_COLORS.error.border}`,
									}}
								>
									{data.data.failedConfigs.map((config, index) => (
										<div
											key={`${config.name}-${config.error ?? "unknown"}`}
											className="px-3 py-2 text-sm"
											style={{
												borderColor: SEMANTIC_COLORS.error.border,
											}}
										>
											<div className="flex items-center gap-2">
												<XCircle
													className="h-3.5 w-3.5 shrink-0"
													style={{ color: SEMANTIC_COLORS.error.from }}
												/>
												<span className="font-medium" style={{ color: SEMANTIC_COLORS.error.text }}>
													{incognito ? `Configuration ${index + 1}` : config.name}
												</span>
											</div>
											{config.error && (
												<div
													className="text-xs mt-1 ml-5.5"
													style={{ color: SEMANTIC_COLORS.error.from }}
												>
													{incognito ? "Details hidden in incognito mode." : config.error}
												</div>
											)}
										</div>
									))}
								</div>
							</div>
						)}

						{/* Errors Section */}
						{data.data.errors && (
							<div
								className="rounded-xl p-4"
								style={{
									backgroundColor: SEMANTIC_COLORS.error.bg,
									border: `1px solid ${SEMANTIC_COLORS.error.border}`,
								}}
							>
								<div className="flex items-start gap-3">
									<AlertCircle
										className="h-5 w-5 mt-0.5 shrink-0"
										style={{ color: SEMANTIC_COLORS.error.from }}
									/>
									<div>
										<p className="text-sm font-medium text-foreground">Errors</p>
										<pre
											className="text-xs whitespace-pre-wrap font-mono mt-2"
											style={{ color: SEMANTIC_COLORS.error.from }}
										>
											{incognito ? "Details hidden in incognito mode." : data.data.errors}
										</pre>
									</div>
								</div>
							</div>
						)}

						{/* Warnings Section */}
						{data.data.warnings && (
							<div
								className="rounded-xl p-4"
								style={{
									backgroundColor: SEMANTIC_COLORS.warning.bg,
									border: `1px solid ${SEMANTIC_COLORS.warning.border}`,
								}}
							>
								<div className="flex items-start gap-3">
									<AlertCircle
										className="h-5 w-5 mt-0.5 shrink-0"
										style={{ color: SEMANTIC_COLORS.warning.from }}
									/>
									<div>
										<p className="text-sm font-medium text-foreground">Warnings</p>
										<pre
											className="text-xs whitespace-pre-wrap font-mono mt-2"
											style={{ color: SEMANTIC_COLORS.warning.from }}
										>
											{incognito ? "Details hidden in incognito mode." : data.data.warnings}
										</pre>
									</div>
								</div>
							</div>
						)}

						{/* Backup Info Section */}
						{data.data.backup && (
							<div className="rounded-xl border border-border/50 bg-card/30 backdrop-blur-xs p-4">
								<h3 className="text-sm font-medium text-foreground mb-3">Backup</h3>
								<InfoField
									label="Backup Created"
									value={format(new Date(data.data.backup.createdAt), "MMM d, yyyy 'at' h:mm a")}
								/>
								<p className="text-xs text-muted-foreground mt-2">
									A backup was created before this deployment.
								</p>
							</div>
						)}
					</>
				)}
			</LegacyDialogContent>

			<LegacyDialogFooter>
				<Button variant="ghost" onClick={onClose} className="rounded-xl">
					Close
				</Button>
				{data?.data && !data.data.rolledBack && onUndeploy && (
					<Button
						className="gap-2 rounded-xl font-medium"
						style={{
							backgroundColor: SEMANTIC_COLORS.error.from,
							color: "white",
						}}
						onClick={() => onUndeploy(historyId)}
						title="Remove Custom Formats deployed by this template (shared CFs will be kept)"
					>
						Undeploy
					</Button>
				)}
			</LegacyDialogFooter>
		</LegacyDialog>
	);
}

function InfoField({ label, value }: { label: string; value: string }) {
	return (
		<div>
			<div className="text-xs text-muted-foreground mb-1">{label}</div>
			<div className="text-sm font-medium text-foreground">{value}</div>
		</div>
	);
}

function AppliedConfigSection({
	label,
	configs,
	incognito,
}: {
	label: string;
	configs: AppliedConfig[];
	incognito: boolean;
}) {
	return (
		<div className="space-y-3">
			<h3 className="text-sm font-medium text-foreground">
				{label} ({configs.length})
			</h3>
			<div
				className="rounded-xl divide-y max-h-48 overflow-y-auto"
				style={{
					backgroundColor: SEMANTIC_COLORS.success.bg,
					border: `1px solid ${SEMANTIC_COLORS.success.border}`,
				}}
			>
				{configs.map((config, index) => (
					<div
						key={`${config.name}-${config.action}`}
						className="px-3 py-2 text-sm flex items-center justify-between"
						style={{
							borderColor: SEMANTIC_COLORS.success.border,
						}}
					>
						<div className="flex items-center gap-2">
							<CheckCircle2
								className="h-3.5 w-3.5"
								style={{ color: SEMANTIC_COLORS.success.from }}
							/>
							<span className="text-foreground">
								{incognito ? `Configuration ${index + 1}` : config.name}
							</span>
						</div>
						<span
							className="px-2 py-0.5 rounded-full text-xs font-medium capitalize"
							style={{
								backgroundColor: `${SEMANTIC_COLORS.success.from}15`,
								color: SEMANTIC_COLORS.success.text,
							}}
						>
							{config.action}
						</span>
					</div>
				))}
			</div>
		</div>
	);
}
