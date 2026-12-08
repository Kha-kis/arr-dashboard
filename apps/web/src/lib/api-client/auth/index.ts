import type { CurrentUser, CurrentUserResponse } from "@arr/shared";
import { ApiError, apiRequest, NetworkError, UnauthorizedError } from "../base";

/**
 * WebAuthn types for passkey operations.
 *
 * We use the types from @simplewebauthn/browser's internal types module.
 * The server returns JSON-serialized WebAuthn options that the browser
 * passes directly to startRegistration/startAuthentication.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- WebAuthn JSON options are opaque pass-through between server and @simplewebauthn/browser
type WebAuthnOptions = any;
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- WebAuthn credential JSON is opaque pass-through from @simplewebauthn/browser to server
type WebAuthnCredentialJSON = any;
import type {
	OIDCLoginResponse,
	OIDCProviderResponse,
	PasskeyCredential,
	PasskeyCredentialsResponse,
	RemovePasswordPayload,
	RemovePasswordResponse,
	RevokeSessionResponse,
	SessionsResponse,
	SetupRequiredResponse,
	UpdateAccountPayload,
	UpdateAccountResponse,
} from "./types";

export type {
	CurrentUser,
	DeviceType,
	OIDCLoginResponse,
	OIDCProviderResponse,
	PasskeyCredential,
	PasskeyCredentialsResponse,
	PasswordPolicy,
	RemovePasswordPayload,
	RemovePasswordResponse,
	RevokeSessionResponse,
	SessionInfo,
	SessionsResponse,
	SetupRequiredResponse,
	UpdateAccountPayload,
	UpdateAccountResponse,
} from "./types";

export async function fetchCurrentUser(): Promise<CurrentUser | null> {
	try {
		const data = await apiRequest<CurrentUserResponse>("/auth/me");
		return data.user;
	} catch (error) {
		if (error instanceof UnauthorizedError) {
			return null;
		}
		throw error;
	}
}

export async function login(payload: {
	username: string;
	password: string;
	rememberMe?: boolean;
}): Promise<CurrentUser> {
	const data = await apiRequest<CurrentUserResponse>("/auth/login", {
		method: "POST",
		json: payload,
	});
	return data.user;
}

export type LogoutOutcome = "confirmed" | "revocation-unconfirmed";

export async function logout(): Promise<LogoutOutcome> {
	try {
		await apiRequest<void>("/auth/logout", {
			method: "POST",
			expectedSuccessStatus: 204,
		});
		return "confirmed";
	} catch (error) {
		if (
			error instanceof ApiError &&
			error.status === 503 &&
			error.payload !== null &&
			typeof error.payload === "object" &&
			"code" in error.payload &&
			error.payload.code === "SESSION_REVOCATION_UNCONFIRMED"
		) {
			return "revocation-unconfirmed";
		}
		throw error;
	}
}

export async function updateAccount(payload: UpdateAccountPayload): Promise<UpdateAccountResponse> {
	return await apiRequest<UpdateAccountResponse>("/auth/account", {
		method: "PATCH",
		json: payload,
	});
}

export async function removePassword(
	payload: RemovePasswordPayload,
): Promise<RemovePasswordResponse> {
	return await apiRequest<RemovePasswordResponse>("/auth/password", {
		method: "DELETE",
		json: payload,
	});
}

export async function checkSetupRequired(): Promise<SetupRequiredResponse> {
	try {
		const data = await apiRequest<SetupRequiredResponse>("/auth/setup-required");
		return data;
	} catch (error) {
		// Propagate network errors so the UI can show a helpful message
		if (error instanceof NetworkError) {
			throw error;
		}
		// Propagate server errors (500+) - these indicate real problems
		if (error instanceof ApiError && error.status >= 500) {
			throw new NetworkError(`API server error: ${error.message}`);
		}
		// For client errors (4xx), surface the error to the UI
		throw error;
	}
}

// ==================== OIDC Authentication ====================

/**
 * Get the configured OIDC provider (if any)
 * @returns Provider info with displayName and enabled status, or null if not configured
 */
export async function getOIDCProvider(): Promise<{ displayName: string; enabled: boolean } | null> {
	const data = await apiRequest<OIDCProviderResponse>("/auth/oidc/providers");
	return data.provider;
}

/**
 * Initiate an OIDC login, account-link, or linked-account test flow
 * @returns Authorization URL to redirect user to
 */
export async function initiateOIDCLogin(
	intent: "login" | "link" | "test" = "login",
): Promise<string> {
	const data = await apiRequest<OIDCLoginResponse>("/auth/oidc/login", {
		method: "POST",
		json: { intent },
	});
	return data.authorizationUrl;
}

// ==================== Passkey Authentication ====================

export async function getPasskeyCredentials(): Promise<PasskeyCredential[]> {
	const data = await apiRequest<PasskeyCredentialsResponse>("/auth/passkey/credentials");
	return data.credentials;
}

export async function getPasskeyRegistrationOptions(
	friendlyName?: string,
): Promise<WebAuthnOptions> {
	return apiRequest("/auth/passkey/register/options", {
		method: "POST",
		json: { friendlyName },
	});
}

export async function verifyPasskeyRegistration(
	response: WebAuthnCredentialJSON,
	friendlyName?: string,
): Promise<void> {
	await apiRequest("/auth/passkey/register/verify", {
		method: "POST",
		json: { response, friendlyName },
	});
}

export async function getPasskeyLoginOptions(): Promise<{
	options: WebAuthnOptions;
	sessionId: string;
}> {
	return apiRequest("/auth/passkey/login/options", {
		method: "POST",
	});
}

export async function verifyPasskeyLogin(
	response: WebAuthnCredentialJSON,
	sessionId: string,
): Promise<CurrentUser> {
	const data = await apiRequest<CurrentUserResponse>("/auth/passkey/login/verify", {
		method: "POST",
		json: { response, sessionId },
	});
	return data.user;
}

export async function deletePasskeyCredential(credentialId: string): Promise<void> {
	await apiRequest("/auth/passkey/credentials", {
		method: "DELETE",
		json: { credentialId },
	});
}

export async function renamePasskeyCredential(
	credentialId: string,
	friendlyName: string,
): Promise<void> {
	await apiRequest("/auth/passkey/credentials", {
		method: "PATCH",
		json: { credentialId, friendlyName },
	});
}

// ==================== Session Management ====================

/**
 * Get all active sessions for the current user
 * Includes device/browser info for each session
 */
export async function getSessions(): Promise<SessionsResponse> {
	return apiRequest<SessionsResponse>("/auth/sessions");
}

/**
 * Revoke a specific session (sign out that device)
 * Cannot revoke the current session - use logout() for that
 */
export async function revokeSession(sessionId: string): Promise<RevokeSessionResponse> {
	return apiRequest<RevokeSessionResponse>(`/auth/sessions/${sessionId}`, {
		method: "DELETE",
	});
}
