"use client";

import type { Control } from "react-hook-form";
import { FormField } from "@/components/ui/form";

export const DEFAULT_SIZE_RULE_FIELDS = {
	sizeOp: "greater_than",
	sizeGb: 50,
};

export type SizeRuleFormValues = typeof DEFAULT_SIZE_RULE_FIELDS;

interface SizeRuleFieldsProps {
	control: Control<SizeRuleFormValues>;
	inputClass: string;
	labelClass: string;
}

export function SizeRuleFields({ control, inputClass, labelClass }: SizeRuleFieldsProps) {
	return (
		<div className="flex gap-2">
			<FormField
				control={control}
				name="sizeOp"
				render={({ field }) => (
					<label className="block flex-1">
						<span className={labelClass}>Operator</span>
						<select {...field} className={inputClass}>
							<option value="greater_than">Greater than</option>
							<option value="less_than">Less than</option>
						</select>
					</label>
				)}
			/>
			<FormField
				control={control}
				name="sizeGb"
				render={({ field }) => (
					<label className="block w-24">
						<span className={labelClass}>Size (GB)</span>
						<input
							{...field}
							type="number"
							onChange={(event) => field.onChange(Number(event.target.value))}
							min={0}
							className={inputClass}
						/>
					</label>
				)}
			/>
		</div>
	);
}
