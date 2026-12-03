import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { apiRequest } from "../../../lib/api-client/base";
import { queueCleanerKeys } from "../../../lib/query-keys";
import type {
	InstanceSummary,
	QueueCleanerConfigUpdate,
	QueueCleanerConfigWithInstance,
} from "../lib/queue-cleaner-types";

interface ConfigsResponse {
	configs: (QueueCleanerConfigWithInstance | null)[];
	instances: InstanceSummary[];
}

async function fetchConfigs(): Promise<ConfigsResponse> {
	return apiRequest<ConfigsResponse>("/api/queue-cleaner/configs");
}

async function updateConfig(
	instanceId: string,
	data: QueueCleanerConfigUpdate,
): Promise<QueueCleanerConfigWithInstance> {
	return apiRequest<QueueCleanerConfigWithInstance>(`/api/queue-cleaner/configs/${instanceId}`, {
		method: "PATCH",
		json: data,
	});
}

async function createConfig(instanceId: string): Promise<QueueCleanerConfigWithInstance> {
	return apiRequest<QueueCleanerConfigWithInstance>("/api/queue-cleaner/configs", {
		method: "POST",
		json: { instanceId },
	});
}

async function deleteConfig(instanceId: string): Promise<void> {
	return apiRequest<void>(`/api/queue-cleaner/configs/${instanceId}`, {
		method: "DELETE",
	});
}

export function useQueueCleanerConfigs() {
	const query = useQuery({
		queryKey: queueCleanerKeys.configs,
		queryFn: fetchConfigs,
	});

	return {
		configs: query.data?.configs ?? [],
		instances: query.data?.instances ?? [],
		isLoading: query.isLoading,
		error: query.error,
		refetch: query.refetch,
	};
}

export function useUpdateQueueCleanerConfig() {
	const queryClient = useQueryClient();

	const updateMutation = useMutation({
		mutationFn: ({ instanceId, data }: { instanceId: string; data: QueueCleanerConfigUpdate }) =>
			updateConfig(instanceId, data),
		onMutate: ({ instanceId }) =>
			queryClient
				.getQueryData<ConfigsResponse>(queueCleanerKeys.configs)
				?.configs.find((config) => config?.instanceId === instanceId),
		onSuccess: (saved, _variables, beforeSave) => {
			// Reset reads these lists from the configs query while its refresh is pending.
			queryClient.setQueryData<ConfigsResponse>(queueCleanerKeys.configs, (current) => {
				if (!current) return current;
				return {
					...current,
					configs: current.configs.map((config) => {
						if (config?.instanceId !== saved.instanceId) return config;
						const cachedTime = Date.parse(config.updatedAt);
						const savedTime = Date.parse(saved.updatedAt);
						if (cachedTime > savedTime) return config;

						const next = { ...config };
						for (const field of ["autoImportCustomPatterns", "autoImportNeverPatterns"] as const) {
							// At equal timestamps keep each list changed by an intervening read.
							if (cachedTime < savedTime || config[field] === beforeSave?.[field]) {
								next[field] = saved[field];
							}
						}
						return next;
					}),
				};
			});
			void queryClient.invalidateQueries({ queryKey: queueCleanerKeys.all });
		},
	});

	const createMutation = useMutation({
		mutationFn: (instanceId: string) => createConfig(instanceId),
		onSuccess: () => {
			void queryClient.invalidateQueries({ queryKey: queueCleanerKeys.all });
		},
	});

	const deleteMutation = useMutation({
		mutationFn: (instanceId: string) => deleteConfig(instanceId),
		onSuccess: () => {
			void queryClient.invalidateQueries({ queryKey: queueCleanerKeys.all });
		},
	});

	return {
		updateConfig: (instanceId: string, data: QueueCleanerConfigUpdate) =>
			updateMutation.mutateAsync({ instanceId, data }),
		createConfig: (instanceId: string) => createMutation.mutateAsync(instanceId),
		deleteConfig: (instanceId: string) => deleteMutation.mutateAsync(instanceId),
		isUpdating: updateMutation.isPending,
		isCreating: createMutation.isPending,
		isDeleting: deleteMutation.isPending,
		error: updateMutation.error ?? createMutation.error ?? deleteMutation.error,
	};
}

export function useToggleCleanerScheduler() {
	const queryClient = useQueryClient();

	const mutation = useMutation({
		mutationFn: () =>
			apiRequest<{ running: boolean }>("/api/queue-cleaner/scheduler/toggle", {
				method: "POST",
			}),
		onSuccess: () => {
			void queryClient.invalidateQueries({ queryKey: queueCleanerKeys.all });
		},
	});

	return {
		toggleScheduler: mutation.mutateAsync,
		isToggling: mutation.isPending,
		error: mutation.error,
	};
}
