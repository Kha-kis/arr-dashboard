"use client";

/**
 * PulseActionButton
 *
 * Thin button rendered inside a Pulse row when `item.action` is present.
 * A queue retry can remove a download. Masked names can collide, so require
 * a visible target for that action. Keep the mutation mounted while toggling
 * privacy to preserve the in-flight guard.
 *
 * The button shows a spinner while the mutation is in flight and is
 * disabled during that window so a double-click can't queue two requests
 * against the same signal.
 */

import type { PulseAction } from "@arr/shared";
import { Loader2 } from "lucide-react";
import { usePulseActionMutation } from "../../../hooks/api/usePulse";

export interface PulseActionButtonProps {
	signalId: string;
	action: PulseAction;
	incognito: boolean;
	/** Optional extra class for the caller to position the button in its row. */
	className?: string;
}

export function PulseActionButton({
	signalId,
	action,
	className,
	incognito,
}: PulseActionButtonProps) {
	const mutation = usePulseActionMutation();
	const { isPending, refreshRequested } = mutation;
	const hiddenTarget = incognito && action.kind === "queue.retry";

	return (
		<button
			type="button"
			onClick={() => mutation.mutate({ signalId, action })}
			disabled={isPending || refreshRequested || hiddenTarget}
			aria-busy={isPending}
			className={[
				"inline-flex shrink-0 items-center gap-1 rounded-md px-2.5 py-1.5 text-xs font-medium",
				"border border-border/50 bg-card/40 text-foreground",
				"transition-colors hover:bg-accent hover:text-foreground",
				"disabled:cursor-not-allowed disabled:opacity-60 disabled:hover:bg-card/40",
				className ?? "",
			].join(" ")}
		>
			{isPending ? <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" /> : null}
			{refreshRequested
				? "Refresh requested"
				: hiddenTarget
					? "Show real data to retry"
					: action.label}
		</button>
	);
}
