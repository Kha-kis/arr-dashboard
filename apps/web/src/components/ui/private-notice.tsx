"use client";

import { useIncognitoMode } from "../../contexts/IncognitoContext";

// An async notification can appear after its caller closed and stay visible
// across a privacy toggle. Read the preference inside the rendered notice.
function PrivateNotice({ message, fallback }: { message: string; fallback: string }) {
	const [incognito] = useIncognitoMode();
	return incognito ? fallback : message;
}

export function privateNotice(message: string, fallback = "Details hidden in incognito mode.") {
	return <PrivateNotice message={message} fallback={fallback} />;
}
