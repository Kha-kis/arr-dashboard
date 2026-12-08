"use client";

import type { CurrentUser } from "@arr/shared";
import {
	type QueryClient,
	type UseQueryResult,
	useIsMutating,
	useMutation,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import { useCallback, useEffect } from "react";
import {
	checkSetupRequired,
	fetchCurrentUser,
	getPasskeyCredentials,
	initiateOIDCLogin,
	login,
	logout,
	type LogoutOutcome,
	type PasskeyCredential,
	removePassword,
	type SetupRequiredResponse,
	updateAccount,
} from "../../lib/api-client/auth";
import { navigateToSignedOutPage } from "../../lib/auth-navigation";
import { authKeys } from "../../lib/query-keys";

// Login
interface LoginPayload {
	username: string;
	password: string;
	rememberMe?: boolean;
}

export const useLoginMutation = () => {
	const queryClient = useQueryClient();

	return useMutation<CurrentUser, unknown, LoginPayload>({
		mutationFn: login,
		onSuccess: (user) => {
			// Immediately set the user data in cache instead of invalidating
			// This prevents race conditions on redirect
			queryClient.setQueryData(authKeys.currentUser, user);
		},
	});
};

// A later response can confirm only that request, never the unsettled sign-out.
const clientsWithUnconfirmedSignOut = new WeakSet<QueryClient>();
const clientsSigningOut = new WeakSet<QueryClient>();
const signOutMutationKey = ["sign-out"] as const;

// Logout
export const useLogoutMutation = () => {
	const queryClient = useQueryClient();

	const { mutateAsync } = useMutation<LogoutOutcome, unknown, void>({
		mutationKey: signOutMutationKey,
		mutationFn: logout,
		retry: false,
		networkMode: "always",
		onError: () => {
			clientsWithUnconfirmedSignOut.add(queryClient);
		},
		onSuccess: async (outcome) => {
			if (outcome === "revocation-unconfirmed") {
				clientsWithUnconfirmedSignOut.add(queryClient);
			}
			// The old authenticated document may still have in-flight reads.
			await queryClient.cancelQueries();
			queryClient.setQueryData(authKeys.currentUser, null);
			const signedOutUser = queryClient.getQueryCache().find({
				queryKey: authKeys.currentUser,
				exact: true,
			});
			queryClient.removeQueries({ predicate: (query) => query !== signedOutUser });
			navigateToSignedOutPage(
				clientsWithUnconfirmedSignOut.has(queryClient) ? "revocation-unconfirmed" : "confirmed",
			);
		},
	});
	const isPending = useIsMutating({ mutationKey: signOutMutationKey, exact: true }) > 0;

	const signOut = useCallback(async () => {
		// Both controls can fire before either has rendered the pending state.
		if (clientsSigningOut.has(queryClient)) return;
		clientsSigningOut.add(queryClient);
		try {
			await mutateAsync();
		} finally {
			clientsSigningOut.delete(queryClient);
		}
	}, [mutateAsync, queryClient]);

	return { mutateAsync: signOut, isPending };
};

// Current User
export const useCurrentUser = (
	enabled: boolean = true,
): UseQueryResult<CurrentUser | null, Error> => {
	const queryClient = useQueryClient();

	const query = useQuery<CurrentUser | null>({
		queryKey: authKeys.currentUser,
		queryFn: fetchCurrentUser,
		staleTime: 5 * 60 * 1000,
		retry: false,
		enabled,
		refetchOnMount: false,
		refetchOnWindowFocus: false,
	});

	// Handle 401 errors to clear stale cache
	// Run as a controlled side effect after render
	useEffect(() => {
		if (
			query.error &&
			typeof query.error === "object" &&
			"status" in query.error &&
			query.error.status === 401
		) {
			queryClient.setQueryData(authKeys.currentUser, null);
		}
	}, [query.error, queryClient]);

	return query;
};

// Update Account
interface UpdateAccountPayload {
	username?: string;
	currentPassword?: string;
	newPassword?: string;
}

interface UpdateAccountResponse {
	user: CurrentUser;
}

export const useUpdateAccountMutation = () => {
	const queryClient = useQueryClient();

	return useMutation<UpdateAccountResponse, unknown, UpdateAccountPayload>({
		mutationFn: updateAccount,
		onSuccess: () => {
			// Invalidate to refetch with updated hasPassword and hasTmdbApiKey fields
			queryClient.invalidateQueries({ queryKey: authKeys.currentUser });
		},
	});
};

// Remove Password
interface RemovePasswordPayload {
	currentPassword: string;
}

interface RemovePasswordResponse {
	success: boolean;
	message: string;
}

export const useRemovePasswordMutation = () => {
	const queryClient = useQueryClient();

	return useMutation<RemovePasswordResponse, unknown, RemovePasswordPayload>({
		mutationFn: removePassword,
		onSuccess: () => {
			// Invalidate current user to refetch and show updated state
			queryClient.invalidateQueries({ queryKey: authKeys.currentUser });
		},
	});
};

// Setup Required (also returns password policy for frontend validation)
export const useSetupRequired = () =>
	useQuery<SetupRequiredResponse>({
		queryKey: authKeys.setupRequired,
		queryFn: checkSetupRequired,
		staleTime: 5 * 60 * 1000,
		retry: 1,
		refetchOnMount: "always", // Always check API health when login page loads
		refetchOnWindowFocus: false,
		refetchOnReconnect: false,
	});

// Passkey Credentials
export const usePasskeyCredentials = () =>
	useQuery<PasskeyCredential[]>({
		queryKey: authKeys.passkeyCredentials,
		queryFn: getPasskeyCredentials,
		staleTime: 5 * 60 * 1000, // 5 minutes
	});

// OIDC Login (simplified - provider is configured via admin API)
export const useOIDCLogin = () => {
	return useMutation<{ authorizationUrl: string }, Error, void>({
		mutationFn: async () => {
			const authorizationUrl = await initiateOIDCLogin();
			return { authorizationUrl };
		},
	});
};
