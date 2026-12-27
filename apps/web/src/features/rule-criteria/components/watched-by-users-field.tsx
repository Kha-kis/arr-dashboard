"use client";

import type { CleanupFieldOptionsResponse } from "@arr/shared";
import { getLinuxUsername, useIncognitoMode } from "@/lib/incognito";
import { isCurrentAuthoritativePlexEvidence } from "@/lib/plex-evidence";
import { MultiSelectField } from "./multi-select-field";

interface WatchedByUsersFieldProps {
	provider: "Plex" | "Tautulli";
	fieldOptions: CleanupFieldOptionsResponse | undefined;
	selected: string[];
	onChange: (values: string[]) => void;
	loading: boolean;
	inputClass: string;
	labelClass: string;
}

export function tautulliWatchedByHint(fields?: CleanupFieldOptionsResponse) {
	return fields?.hasPlex &&
		isCurrentAuthoritativePlexEvidence(fields.plexEvidence) &&
		fields.plexUsers.length > 0
		? "Tautulli watch history by user is unavailable. For Plex history, choose Plex: Watched By and review all conditions before saving."
		: "Tautulli watch history by user is unavailable. A library sync won’t enable this condition.";
}

function getViewerOptions(provider: "Plex" | "Tautulli", fields?: CleanupFieldOptionsResponse) {
	if (!fields) {
		return {
			users: [],
			emptyMessage: `Couldn’t load ${provider} users. Reopen the editor to try again.`,
		};
	}
	if (provider === "Tautulli") {
		// A positive watch count cannot identify who watched an item.
		if (!fields.hasTautulli) {
			return { users: [], emptyMessage: tautulliWatchedByHint(fields) };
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
	...props
}: WatchedByUsersFieldProps) {
	const [incognitoMode] = useIncognitoMode();
	const { users, emptyMessage } = getViewerOptions(provider, fieldOptions);
	// Keep raw values for selection. Use the position before filtering to distinguish aliases.
	const aliases = incognitoMode
		? new Map(users.map((user, index) => [user, `${getLinuxUsername(user)} ${index + 1}`]))
		: undefined;
	return (
		<>
			<MultiSelectField
				key={`${provider}-${incognitoMode}`}
				{...props}
				label={`${provider} Users`}
				options={users}
				displayValue={aliases ? (user) => aliases.get(user) ?? getLinuxUsername(user) : undefined}
				emptyMessage={emptyMessage}
			/>
			{!props.loading && users.length > 0 && (
				<p className="text-xs text-muted-foreground">
					Select at least one {provider} user to match against watch history.
				</p>
			)}
		</>
	);
}
