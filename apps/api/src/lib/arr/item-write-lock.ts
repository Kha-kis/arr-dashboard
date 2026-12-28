import type { ServiceInstance } from "../prisma.js";

export function arrEndpoint(url: string) {
	return new URL(url).toString().replace(/\/+$/, "");
}

const tails = new Map<string, Promise<void>>();

/** Serialize the live read/merge/PUT across participating app-owned writers in this app process.
 * Use the endpoint so two configured instances of the same ARR also share a lock. */
export async function acquireArrItemWriteLock(
	instance: Pick<ServiceInstance, "service" | "baseUrl">,
	arrItemId: number | string,
): Promise<() => void> {
	const endpoint = arrEndpoint(instance.baseUrl);
	const key = JSON.stringify([instance.service, endpoint, arrItemId]);
	const previous = tails.get(key) ?? Promise.resolve();
	let unlock!: () => void;
	const next = new Promise<void>((resolve) => {
		unlock = resolve;
	});
	const tail = previous.then(() => next);
	tails.set(key, tail);
	await previous;
	let released = false;
	return () => {
		if (released) return;
		released = true;
		unlock();
		if (tails.get(key) === tail) tails.delete(key);
	};
}
