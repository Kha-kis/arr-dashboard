import type { LogoutOutcome } from "./api-client/auth";

const UNCONFIRMED_SIGN_OUT = "revocation-unconfirmed";

/** Leave the authenticated document after either response that clears its session cookie. */
export function navigateToSignedOutPage(outcome: LogoutOutcome): void {
	window.location.replace(
		outcome === UNCONFIRMED_SIGN_OUT ? `/login?signOut=${UNCONFIRMED_SIGN_OUT}` : "/login",
	);
}

export function hasUnconfirmedSignOut(params: Pick<URLSearchParams, "get"> | null): boolean {
	return params?.get("signOut") === UNCONFIRMED_SIGN_OUT;
}
