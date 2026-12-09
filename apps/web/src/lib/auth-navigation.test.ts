import { afterEach, expect, it, vi } from "vitest";
import { hasUnconfirmedSignOut, navigateToSignedOutPage } from "./auth-navigation";

afterEach(() => vi.unstubAllGlobals());

it.each([
	["confirmed", "/login"],
	["revocation-unconfirmed", "/login?signOut=revocation-unconfirmed"],
] as const)("uses document navigation for a %s sign-out", (outcome, url) => {
	const replace = vi.fn();
	vi.stubGlobal("location", { replace });
	navigateToSignedOutPage(outcome);
	expect(replace).toHaveBeenCalledExactlyOnceWith(url);
});

it("only displays the exact unconfirmed sign-out notice flag", () => {
	expect(hasUnconfirmedSignOut(new URLSearchParams("signOut=revocation-unconfirmed"))).toBe(true);
	expect(hasUnconfirmedSignOut(new URLSearchParams("signOut=confirmed"))).toBe(false);
	expect(hasUnconfirmedSignOut(null)).toBe(false);
});
