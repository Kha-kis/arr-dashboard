"use client";

/**
 * Component for displaying queue item metadata with service-specific styling
 */

import type { QueueItem } from "@arr/shared";
import { BookOpen, Database, ExternalLink, Film, Globe, HardDrive, Music, Tv } from "lucide-react";
import { formatBytes } from "../../../lib/format-utils";
import {
	getLinuxDownloadClient,
	getLinuxIndexer,
	getLinuxInstanceName,
	useIncognitoMode,
} from "../../../lib/incognito";
import { cn } from "../../../lib/utils";
import type { QueueField } from "../lib/queue-field-preferences";
import { formatSizeGB } from "../lib/queue-utils";

interface QueueItemMetadataProps {
	visibleFields: readonly QueueField[];
	item: QueueItem;
	instanceUrl?: string;
	showGroupCount?: boolean;
	groupCount?: number;
}

/**
 * Service-specific colors for visual distinction
 */
const SERVICE_COLORS = {
	sonarr: {
		bg: "bg-cyan-500/10",
		border: "border-cyan-500/30",
		text: "text-cyan-400",
		icon: Tv,
	},
	radarr: {
		bg: "bg-orange-500/10",
		border: "border-orange-500/30",
		text: "text-orange-400",
		icon: Film,
	},
	lidarr: {
		bg: "bg-green-500/10",
		border: "border-green-500/30",
		text: "text-green-400",
		icon: Music,
	},
	readarr: {
		bg: "bg-violet-500/10",
		border: "border-violet-500/30",
		text: "text-violet-400",
		icon: BookOpen,
	},
} as const;

/**
 * Premium metadata display with service-specific styling and icons
 */
export const QueueItemMetadata = ({
	item,
	instanceUrl,
	showGroupCount,
	groupCount,
	visibleFields,
}: QueueItemMetadataProps) => {
	const [incognitoMode] = useIncognitoMode();
	const sizeText = visibleFields.includes("size") ? formatSizeGB(item.size) : null;
	const remainingSize = formatBytes(item.sizeleft);
	const displayName = incognitoMode
		? getLinuxInstanceName(item.instanceName ?? "")
		: item.instanceName;

	const serviceStyle = SERVICE_COLORS[item.service as keyof typeof SERVICE_COLORS];
	const ServiceIcon = serviceStyle?.icon ?? Tv;

	return (
		<div className="mt-2 flex flex-wrap items-center gap-2 text-xs">
			{/* Service badge */}
			<span
				className={cn(
					"inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 font-medium border capitalize transition-all duration-300",
					serviceStyle?.bg ?? "bg-muted/20",
					serviceStyle?.border ?? "border-border/50",
					serviceStyle?.text ?? "text-muted-foreground",
				)}
			>
				<ServiceIcon className="h-3 w-3" />
				{item.service}
			</span>

			{/* Instance name with external link */}
			{item.instanceName &&
				(instanceUrl ? (
					<a
						href={`${instanceUrl}/activity/queue`}
						target="_blank"
						rel="noopener noreferrer"
						className={cn(
							"group inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 font-medium transition-all duration-300",
							"bg-muted/20 border border-border/30 text-muted-foreground",
							"hover:bg-primary/10 hover:border-primary/30 hover:text-primary",
						)}
						title={`Open ${item.instanceName} queue`}
					>
						<Database className="h-3 w-3" />
						{displayName}
						<ExternalLink className="h-3 w-3 opacity-0 -ml-1 group-hover:opacity-100 group-hover:ml-0 transition-all duration-200" />
					</a>
				) : (
					<span className="inline-flex items-center gap-1.5 rounded-full bg-muted/20 border border-border/30 px-2 py-0.5 text-muted-foreground">
						<Database className="h-3 w-3" />
						{displayName}
					</span>
				))}

			{/* Download client */}
			{visibleFields.includes("client") && item.downloadClient && (
				<span className="inline-flex items-center gap-1.5 text-muted-foreground">
					<HardDrive className="h-3 w-3" />
					{incognitoMode ? getLinuxDownloadClient(item.downloadClient) : item.downloadClient}
				</span>
			)}

			{/* Indexer */}
			{visibleFields.includes("indexer") && item.indexer && (
				<span className="inline-flex items-center gap-1.5 text-muted-foreground">
					<Globe className="h-3 w-3" />
					{incognitoMode ? getLinuxIndexer(item.indexer) : item.indexer}
				</span>
			)}

			{visibleFields.includes("score") && item.customFormatScore != null && (
				<span className="inline-flex items-center rounded-full border border-border/30 bg-muted/20 px-2 py-0.5 font-medium text-muted-foreground">
					Provider-reported Custom Format Score: {item.customFormatScore}
				</span>
			)}

			{/* Size */}
			{sizeText && <span className="text-muted-foreground font-mono">{sizeText}</span>}

			{visibleFields.includes("protocol") && item.protocol && (
				<span className="text-muted-foreground">Protocol: {item.protocol}</span>
			)}
			{visibleFields.includes("remainingSize") && remainingSize !== "-" && (
				<span className="text-muted-foreground">Remaining: {remainingSize}</span>
			)}

			{/* Group count */}
			{showGroupCount && groupCount && (
				<span className="inline-flex items-center gap-1 rounded-full bg-primary/10 border border-primary/20 px-2 py-0.5 text-primary font-medium">
					{groupCount} items
				</span>
			)}
		</div>
	);
};
