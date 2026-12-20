"use client";

import { SlidersHorizontal } from "lucide-react";
import { Button } from "../../../components/ui/button";
import {
	DropdownMenu,
	DropdownMenuCheckboxItem,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "../../../components/ui/dropdown-menu";
import { QUEUE_FIELDS, type QueueField } from "../lib/queue-field-preferences";

interface QueueFieldSelectorProps {
	visibleFields: readonly QueueField[];
	onToggle: (field: QueueField) => void;
	onReset: () => void;
}

export function QueueFieldSelector({ visibleFields, onToggle, onReset }: QueueFieldSelectorProps) {
	return (
		<DropdownMenu>
			<DropdownMenuTrigger asChild>
				<Button type="button" variant="outline" size="sm">
					<SlidersHorizontal className="size-4" aria-hidden="true" />
					Queue fields
				</Button>
			</DropdownMenuTrigger>
			<DropdownMenuContent align="end">
				{(Object.keys(QUEUE_FIELDS) as QueueField[]).map((field) => (
					<DropdownMenuCheckboxItem
						key={field}
						checked={visibleFields.includes(field)}
						onCheckedChange={() => onToggle(field)}
						onSelect={(event) => event.preventDefault()}
					>
						{QUEUE_FIELDS[field]}
					</DropdownMenuCheckboxItem>
				))}
				<DropdownMenuSeparator />
				<DropdownMenuItem onSelect={onReset}>Reset defaults</DropdownMenuItem>
			</DropdownMenuContent>
		</DropdownMenu>
	);
}
