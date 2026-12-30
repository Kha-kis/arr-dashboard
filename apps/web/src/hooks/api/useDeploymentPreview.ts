import { useMutation, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { privateNotice } from "../../components/ui/private-notice";
import {
	type BulkUpdateSyncStrategyPayload,
	type BulkUpdateSyncStrategyResponse,
	bulkUpdateSyncStrategy,
	type DeploymentPreviewResponse,
	type ExecuteBulkDeploymentPayload,
	type ExecuteBulkDeploymentResponse,
	type ExecuteDeploymentPayload,
	type ExecuteDeploymentResponse,
	executeBulkDeployment,
	executeDeployment,
	getDeploymentPreview,
	type UnlinkTemplatePayload,
	type UnlinkTemplateResponse,
	type UpdateSyncStrategyPayload,
	type UpdateSyncStrategyResponse,
	unlinkTemplateFromInstance,
	updateSyncStrategy,
} from "../../lib/api-client/trash-guides";
import { deploymentHistoryKeys, TEMPLATES_QUERY_KEY, trashGuidesKeys } from "../../lib/query-keys";

export type InstancePreviewResult = {
	instanceId: string;
	isLoading: boolean;
	isError: boolean;
	error: Error | null;
	data: DeploymentPreviewResponse | undefined;
};

/**
 * Hook to fetch deployment preview for template → instance
 */
export function useDeploymentPreview(templateId: string | null, instanceId: string | null) {
	return useQuery<DeploymentPreviewResponse>({
		queryKey: trashGuidesKeys.deployment.preview(templateId!, instanceId!),
		queryFn: () => getDeploymentPreview(templateId!, instanceId!),
		enabled: !!templateId && !!instanceId,
		staleTime: 2 * 60 * 1000, // 2 minutes
		retry: false, // Don't retry on failure (likely instance unreachable)
	});
}

/**
 * Hook to execute deployment to instance
 */
export function useExecuteDeployment() {
	const queryClient = useQueryClient();

	return useMutation<ExecuteDeploymentResponse, Error, ExecuteDeploymentPayload>({
		mutationFn: (payload) => executeDeployment(payload),
		onError: (_error, payload) => {
			queryClient.invalidateQueries({
				queryKey: trashGuidesKeys.deployment.preview(payload.templateId, payload.instanceId),
			});
		},
		onSuccess: () => {
			// Invalidate relevant queries
			queryClient.invalidateQueries({
				queryKey: trashGuidesKeys.deployment.all,
			});
			queryClient.invalidateQueries({
				queryKey: deploymentHistoryKeys.all,
			});
			queryClient.invalidateQueries({
				queryKey: TEMPLATES_QUERY_KEY,
			});
			queryClient.invalidateQueries({
				queryKey: ["template-stats"] as const,
			});
		},
	});
}

/**
 * Hook to execute bulk deployment to multiple instances
 */
export function useExecuteBulkDeployment() {
	const queryClient = useQueryClient();

	return useMutation<ExecuteBulkDeploymentResponse, Error, ExecuteBulkDeploymentPayload>({
		mutationFn: (payload) => executeBulkDeployment(payload),
		onError: () => {
			queryClient.invalidateQueries({
				queryKey: trashGuidesKeys.deployment.all,
			});
		},
		onSuccess: () => {
			// Invalidate relevant queries
			queryClient.invalidateQueries({
				queryKey: trashGuidesKeys.deployment.all,
			});
			queryClient.invalidateQueries({
				queryKey: deploymentHistoryKeys.all,
			});
			queryClient.invalidateQueries({
				queryKey: TEMPLATES_QUERY_KEY,
			});
			queryClient.invalidateQueries({
				queryKey: ["template-stats"] as const,
			});
		},
	});
}

/**
 * Hook to fetch deployment previews for multiple instances in parallel.
 * Uses React Query's useQueries for efficient parallel fetching with
 * automatic caching, deduplication, and error handling.
 */
export function useBulkDeploymentPreviews(
	templateId: string | null,
	instanceIds: string[],
): {
	results: InstancePreviewResult[];
	isLoading: boolean;
	hasErrors: boolean;
} {
	const queries = useQueries({
		queries: instanceIds.map((instanceId) => ({
			queryKey: trashGuidesKeys.deployment.preview(templateId!, instanceId!),
			queryFn: () => getDeploymentPreview(templateId!, instanceId),
			enabled: !!templateId && instanceIds.length > 0,
			staleTime: 2 * 60 * 1000, // 2 minutes
			retry: false, // Don't retry on failure (likely instance unreachable)
		})),
	});

	const results: InstancePreviewResult[] = queries.map((query, index) => ({
		instanceId: instanceIds[index]!,
		isLoading: query.isLoading,
		isError: query.isError,
		error: query.error,
		data: query.data,
	}));

	return {
		results,
		isLoading: queries.some((q) => q.isLoading),
		hasErrors: queries.some((q) => q.isError),
	};
}

/**
 * Hook to update sync strategy for a single instance deployment
 */
export function useUpdateSyncStrategy() {
	const queryClient = useQueryClient();

	return useMutation<UpdateSyncStrategyResponse, Error, UpdateSyncStrategyPayload>({
		mutationFn: (payload) => updateSyncStrategy(payload),
		onSuccess: (_data, variables) => {
			// Invalidate template stats for the specific template
			queryClient.invalidateQueries({
				queryKey: trashGuidesKeys.templates.stats(variables.templateId),
			});
			// Also invalidate deployment queries
			queryClient.invalidateQueries({
				queryKey: trashGuidesKeys.deployment.all,
			});
		},
		onError: (error) => {
			toast.error("Failed to update sync strategy", {
				description: privateNotice(error.message),
			});
		},
	});
}

/**
 * Hook to bulk update sync strategy for all instances of a template
 */
export function useBulkUpdateSyncStrategy() {
	const queryClient = useQueryClient();

	return useMutation<BulkUpdateSyncStrategyResponse, Error, BulkUpdateSyncStrategyPayload>({
		mutationFn: (payload) => bulkUpdateSyncStrategy(payload),
		onSuccess: (_data, variables) => {
			// Invalidate template stats for the specific template
			queryClient.invalidateQueries({
				queryKey: trashGuidesKeys.templates.stats(variables.templateId),
			});
			// Also invalidate deployment queries
			queryClient.invalidateQueries({
				queryKey: trashGuidesKeys.deployment.all,
			});
		},
		onError: (error) => {
			toast.error("Failed to update sync strategy", {
				description: privateNotice(error.message),
			});
		},
	});
}

/**
 * Hook to unlink a template from an instance
 */
export function useUnlinkTemplateFromInstance() {
	const queryClient = useQueryClient();

	return useMutation<UnlinkTemplateResponse, Error, UnlinkTemplatePayload>({
		mutationFn: (payload) => unlinkTemplateFromInstance(payload),
		onSuccess: (data) => {
			// Show success toast
			toast.success("Template unlinked", {
				description: privateNotice(data.message),
			});

			// Invalidate templates list
			queryClient.invalidateQueries({
				queryKey: TEMPLATES_QUERY_KEY,
			});
			// Invalidate template stats for the specific template
			queryClient.invalidateQueries({
				queryKey: trashGuidesKeys.templates.stats(data.data.templateId),
			});
			// Invalidate deployment queries
			queryClient.invalidateQueries({
				queryKey: trashGuidesKeys.deployment.all,
			});
		},
		onError: (error) => {
			toast.error("Failed to unlink template from instance", {
				description: privateNotice(error.message),
			});
		},
	});
}
