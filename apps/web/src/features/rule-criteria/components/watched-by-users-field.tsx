"use client";

import type { CleanupFieldOptionsResponse } from "@arr/shared";
import { getLinuxUsername, useIncognitoMode } from "@/lib/incognito";
import { isCurrentAuthoritativePlexEvidence } from "@/lib/plex-evidence";
import { MultiSelectField } from "./multi-select-field";

interface WatchedByUsersFieldProps {
	provider: "Plex" | "Tautulli" | "Jellyfin";
	fixedRuleType?: boolean;
	fieldOptions: CleanupFieldOptionsResponse | undefined;
	selected: string[];
	onChange: (values: string[]) => void;
	loading: boolean;
	inputClass: string;
	labelClass: string;
}

// A stored condition can have a malformed list even though new writes require nonempty names.
export function getValidViewerNames(value: unknown): string[] | undefined {
	return Array.isArray(value) && value.every((name) => typeof name === "string" && name.length > 0)
		? value
		: undefined;
}

export function tautulliWatchedByHint(fields?: CleanupFieldOptionsResponse) {
	return fields?.hasPlex &&
		isCurrentAuthoritativePlexEvidence(fields.plexEvidence) &&
		fields.plexUsers.length > 0
		? "Tautulli watch history by user is unavailable. For Plex history, choose Plex: Watched By and review all conditions before saving."
		: "Tautulli watch history by user is unavailable. A library sync won’t enable this condition.";
}

function getViewerOptions(
	provider: "Plex" | "Tautulli" | "Jellyfin",
	fields: CleanupFieldOptionsResponse | undefined,
	fixedRuleType: boolean,
) {
	if (!fields) {
		return {
			users: [],
			emptyMessage: `Couldn’t load ${provider} users. Reload the page to try again. Unsaved changes will be lost.`,
		};
	}
	if (provider === "Jellyfin") {
		return {
			users: fields.jellyfinUsers ?? [],
			emptyMessage: "No viewers in the current Jellyfin watch history.",
		};
	}
	if (provider === "Tautulli") {
		// A positive watch count cannot identify who watched an item.
		if (!fields.hasTautulli) {
			return {
				users: [],
				emptyMessage: fixedRuleType
					? "Tautulli watch history by user is unavailable. This saved rule can’t switch providers. Cancel to keep it unchanged."
					: tautulliWatchedByHint(fields),
			};
		}
		return {
			users: fields.tautulliUsers,
			emptyMessage: "No viewers in the current Tautulli watch history.",
		};
	}
	if (!fields.hasPlex) {
		return {
			users: [],
			emptyMessage: "Plex users are unavailable. Check your Plex connection in Settings.",
		};
	}
	if (!isCurrentAuthoritativePlexEvidence(fields.plexEvidence)) {
		return {
			users: [],
			emptyMessage: "Plex users are unavailable until a complete Plex refresh succeeds.",
		};
	}
	return {
		users: fields.plexUsers,
		emptyMessage:
			"No viewers in the current Plex watch history. Only users who have watched an item appear here.",
	};
}

export function WatchedByUsersField({
	provider,
	fieldOptions,
	fixedRuleType = false,
	selected: rawSelected,
	...props
}: WatchedByUsersFieldProps) {
	const [incognitoMode] = useIncognitoMode();
	const { users, emptyMessage } = getViewerOptions(provider, fieldOptions, fixedRuleType);
	const validSelection = getValidViewerNames(rawSelected);
	const selected = validSelection ?? [];
	const available = new Set(users);
	const unavailable = [...new Set(selected)].filter((user) => !available.has(user));
	// Keep raw values for selection. Use the position before filtering to distinguish aliases.
	const aliases = incognitoMode
		? new Map(
				[...users, ...unavailable].map((user, index) => [
					user,
					`${getLinuxUsername(user)} ${index + 1}`,
				]),
			)
		: undefined;
	const displayValue = (user: string) =>
		aliases ? (aliases.get(user) ?? getLinuxUsername(user)) : user;
	return (
		<>
			<MultiSelectField
				key={`${provider}-${incognitoMode}`}
				{...props}
				label={`${provider} Users`}
				options={users}
				selected={selected}
				displayValue={displayValue}
				emptyMessage={emptyMessage}
			/>
			{!validSelection && (
				<p role="alert" className="text-xs text-destructive">
					The saved viewer list is invalid. Select viewers again or cancel to leave the rule
					unchanged.
				</p>
			)}
			{!props.loading && unavailable.length > 0 && (
				<div className="space-y-1 text-xs">
					<p className="text-muted-foreground">Saved viewers outside the current list</p>
					<div className="flex flex-wrap gap-2">
						{unavailable.map((user) => (
							<button
								key={user}
								type="button"
								className="max-w-full rounded-md border px-2 py-1 [overflow-wrap:anywhere] hover:bg-muted"
								aria-label={`Remove ${displayValue(user)} from this condition`}
								onClick={() => props.onChange(selected.filter((name) => name !== user))}
							>
								{displayValue(user)} <span aria-hidden="true">×</span>
							</button>
						))}
					</div>
				</div>
			)}
			{!props.loading && users.length > 0 && (
				<p className="text-xs text-muted-foreground">
					Select at least one {provider} user to match against watch history.
				</p>
			)}
		</>
	);
}
