"use client";

import { getLinuxInstanceName, useIncognitoMode } from "../../../lib/incognito";

// Keep provider IDs and labels intact in mutations. A list ordinal distinguishes
// targets with the same alias, including in the confirmation for a selected row.
export function useDeploymentLabels() {
	const [incognito] = useIncognitoMode();
	function displayInstance(label: string, index?: number) {
		if (!incognito) return label;
		const alias = getLinuxInstanceName(label);
		return index !== undefined && index >= 0 ? `${alias} ${index + 1}` : alias;
	}
	function displayTemplate(name: string) {
		return incognito ? "TRaSH template" : name;
	}
	return { incognito, displayInstance, displayTemplate };
}
