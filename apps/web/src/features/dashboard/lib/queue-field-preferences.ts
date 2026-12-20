"use client";

import { useEffect, useState } from "react";

const STORAGE_KEY = "arr-activity-queue-fields";

export const QUEUE_FIELDS = {
	size: "Size",
	client: "Download client",
	indexer: "Indexer",
	score: "Custom Format Score",
	protocol: "Protocol",
	remainingSize: "Remaining size",
} as const;

export type QueueField = keyof typeof QUEUE_FIELDS;

const DEFAULT_FIELDS: readonly QueueField[] = ["size", "client", "indexer", "score"];

function isQueueField(value: unknown): value is QueueField {
	return typeof value === "string" && Object.hasOwn(QUEUE_FIELDS, value);
}

function readQueueFields(): readonly QueueField[] {
	try {
		const value: unknown = JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? "null");
		if (Array.isArray(value) && value.every(isQueueField)) {
			return [...new Set(value)];
		}
	} catch {
		// An unavailable or invalid preference leaves the default display usable.
	}
	return DEFAULT_FIELDS;
}

export function useQueueFieldPreferences() {
	const [visibleFields, setVisibleFields] = useState(DEFAULT_FIELDS);

	useEffect(() => {
		setVisibleFields(readQueueFields());
	}, []);

	function updateFields(next: readonly QueueField[]) {
		setVisibleFields(next);
		try {
			window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
		} catch {
			// Keep the choice for this mount when browser storage is unavailable.
		}
	}

	return {
		visibleFields,
		toggleField(field: QueueField) {
			updateFields(
				visibleFields.includes(field)
					? visibleFields.filter((value) => value !== field)
					: [...visibleFields, field],
			);
		},
		resetFields() {
			updateFields(DEFAULT_FIELDS);
		},
	};
}
