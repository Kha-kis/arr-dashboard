import type { PulseAction, PulseResponse } from "@arr/shared";
import { apiRequest, InvalidSuccessResponseError } from "./base";

export interface FetchPulseParams {
	attentionOnly?: boolean;
}

export async function fetchPulse(params: FetchPulseParams = {}): Promise<PulseResponse> {
	const path = params.attentionOnly ? "/api/pulse?attentionOnly=true" : "/api/pulse";
	return apiRequest<PulseResponse>(path);
}

export interface PulseActionResponse {
	status: "ok";
	detail?: string;
}

export function isJellyfinCacheRefresh(action: PulseAction) {
	return (
		action.kind === "cache.refresh" &&
		(action.target.cacheType === "jellyfin" || action.target.cacheType === "jellyfin_episode")
	);
}

/**
 * Dispatch an operator action for a Pulse signal.
 *
 * The signal id lives in the URL (for audit/logging context); the action
 * envelope is the body. The backend validates both and returns the
 * dispatcher result on 200, or a 4xx with an error message the caller
 * should toast.
 */
export async function dispatchPulseAction(
	signalId: string,
	action: PulseAction,
): Promise<PulseActionResponse> {
	const verifyRefresh = isJellyfinCacheRefresh(action);
	const result = await apiRequest<PulseActionResponse>(
		`/api/pulse/${encodeURIComponent(signalId)}/action`,
		{
			json: action,
			...(verifyRefresh && { expectedSuccessStatus: 200, requireJsonSuccess: true }),
		},
	);
	if (verifyRefresh && result?.status !== "ok") throw new InvalidSuccessResponseError();
	return result;
}
