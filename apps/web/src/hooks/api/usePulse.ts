import type { PulseAction, PulseCacheType, PulseResponse } from "@arr/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { toast } from "sonner";
import { privateNotice } from "../../components/ui/private-notice";
import {
	dispatchPulseAction,
	fetchPulse,
	isJellyfinCacheRefresh,
	type PulseActionResponse,
} from "../../lib/api-client/pulse";
import { getErrorMessage } from "../../lib/error-utils";
import { anonymizeHealthMessage, useIncognitoMode } from "../../lib/incognito";
import { POLLING_FAST, POLLING_REALTIME, POLLING_STATS } from "../../lib/polling-intervals";
import {
	dashboardKeys,
	huntingKeys,
	jellyfinKeys,
	plexKeys,
	pulseKeys,
	queueCleanerKeys,
	tautulliKeys,
} from "../../lib/query-keys";

export interface UsePulseQueryOptions {
	attentionOnly?: boolean;
}

export const usePulseQuery = (options: UsePulseQueryOptions = {}) => {
	const attentionOnly = options.attentionOnly ?? false;
	return useQuery<PulseResponse>({
		queryKey: attentionOnly ? pulseKeys.attention() : pulseKeys.all,
		queryFn: () => fetchPulse({ attentionOnly }),
		staleTime: 60_000,
		refetchInterval: POLLING_STATS,
	});
};

/**
 * Dispatch a Pulse action for a specific signal. Single source of truth
 * for Pulse action side effects: invalidate the Pulse feeds and any
 * domain-specific keys the action touches, and surface success/error
 * toasts with stable copy.
 */
export interface PulseActionVariables {
	signalId: string;
	action: PulseAction;
}

export const usePulseActionMutation = () => {
	const queryClient = useQueryClient();
	const [incognito] = useIncognitoMode();
	const initialRead = useRef<Promise<void> | null>(null);

	const mutation = useMutation<PulseActionResponse, Error, PulseActionVariables>({
		mutationFn: ({ signalId, action }) => dispatchPulseAction(signalId, action),
		onSuccess: (_result, { action }) => {
			// The Pulse prefix already covers the dashboard attention query.
			const pulseRead = queryClient.invalidateQueries({ queryKey: pulseKeys.all });

			// Domain-specific invalidation so status widgets update in-place.
			switch (action.kind) {
				case "scheduler.enable":
					if (action.target.jobId === "hunting") {
						queryClient.invalidateQueries({ queryKey: huntingKeys.status });
					} else {
						queryClient.invalidateQueries({ queryKey: queueCleanerKeys.status });
					}
					toast.success(successCopyForAction(action));
					break;
				case "cache.refresh":
					toast.success(successCopyForAction(action));
					// Jellyfin has its own cache-health endpoint and query
					// namespace. Plex and Tautulli share the Plex cache-health
					// endpoint, while their downstream widgets use separate
					// domain roots.
					if (isJellyfinCacheRefresh(action)) {
						queryClient.invalidateQueries({ queryKey: jellyfinKeys.all });
						// Acknowledge the POST immediately, even if the GET stalls.
						initialRead.current = pulseRead;
					} else if (
						action.target.cacheType === "plex" ||
						action.target.cacheType === "plex_episode"
					) {
						queryClient.invalidateQueries({ queryKey: plexKeys.cacheHealth() });
						queryClient.invalidateQueries({ queryKey: plexKeys.all });
					} else {
						queryClient.invalidateQueries({ queryKey: plexKeys.cacheHealth() });
						queryClient.invalidateQueries({ queryKey: tautulliKeys.all });
					}
					break;
				case "queue.retry":
					// Drop the whole dashboard queue key — the retried item's
					// state changed on the ARR side, so the next poll from
					// GET /dashboard/queue will reflect the new queue
					// contents (most likely: the item is gone from the list
					// entirely, which is the success signal we want).
					queryClient.invalidateQueries({ queryKey: dashboardKeys.queue });
					toast.success(successCopyForAction(action));
					break;
			}
		},
		onError: (error, { action }) => {
			if (action.kind === "queue.retry") {
				toast.error(
					privateNotice(
						getErrorMessage(error, "Check the queue before retrying."),
						"Retry outcome unconfirmed. Check the queue before retrying.",
					),
				);
				return;
			}
			// In incognito mode, run the toast text through the same sanitizer
			// that Pulse rows use (anonymizeHealthMessage strips URLs + IPs;
			// see lib/incognito.ts). Backend error messages routinely embed
			// hostnames ("ECONNREFUSED 192.168.1.50:32400", "fetch failed:
			// http://sonarr.local/api/v3/...") which would otherwise leak
			// through verbatim. Generic messages ("Action failed", "Bad
			// Request", "Internal Server Error") have no URLs/IPs to strip
			// and pass through unchanged.
			const raw = getErrorMessage(error, "Action failed");
			toast.error(incognito ? anonymizeHealthMessage(raw) : raw);
		},
	});

	const { reset } = mutation;
	const refreshRequested = mutation.isSuccess && isJellyfinCacheRefresh(mutation.variables.action);

	// An accepted background refresh can outlive the immediate GET. Check once
	// more if this row is still mounted. Never replay the action.
	useEffect(() => {
		if (!refreshRequested) return;
		let expired = false;
		const release = () => {
			expired = true;
			reset();
		};
		let timer = window.setTimeout(release, POLLING_REALTIME);
		void initialRead.current?.then(() => {
			if (expired) return;
			window.clearTimeout(timer);
			// A refetch while the first GET is pending would reuse that request.
			timer = window.setTimeout(() => {
				release();
				void queryClient.refetchQueries(
					{ queryKey: pulseKeys.all, type: "active" },
					{ cancelRefetch: false },
				);
			}, POLLING_FAST);
		});
		return () => {
			expired = true;
			window.clearTimeout(timer);
		};
	}, [queryClient, refreshRequested, reset]);

	return { ...mutation, refreshRequested };
};

function successCopyForAction(action: PulseAction): string {
	switch (action.kind) {
		case "scheduler.enable":
			return action.target.jobId === "hunting"
				? "Hunt scheduler enabled"
				: "Queue cleaner scheduler enabled";
		case "cache.refresh": {
			const copy: Record<PulseCacheType, string> = {
				plex: "Plex cache refresh triggered",
				plex_episode: "Plex episode cache refresh triggered",
				tautulli: "Tautulli cache refresh triggered",
				jellyfin: "Media cache refresh requested. The warning may remain while it runs.",
				jellyfin_episode:
					"Media episode cache refresh requested. The warning may remain while it runs.",
			};
			return copy[action.target.cacheType];
		}
		case "queue.retry":
			return "Retry queued";
	}
}
