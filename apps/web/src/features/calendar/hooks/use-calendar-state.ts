import { useCallback, useEffect, useMemo, useState } from "react";
import { createMonthDate, formatDateOnly, getViewerCalendarDate } from "../lib/calendar-formatters";

export type ServiceFilterValue = "all" | "sonarr" | "radarr" | "lidarr" | "readarr";
export const CALENDAR_RELEASE_TYPES = ["cinema", "digital", "physical"] as const;
export type CalendarReleaseType = (typeof CALENDAR_RELEASE_TYPES)[number];

export interface CalendarFilters {
	serviceFilter: ServiceFilterValue;
	instanceFilter: string;
	searchTerm: string;
	includeUnmonitored: boolean;
	releaseTypes: CalendarReleaseType[];
}

export interface CalendarState {
	// Date state
	currentMonth: Date;
	selectedDate: Date | null;
	monthStart: Date;
	monthEnd: Date;
	calendarStart: Date;
	calendarEnd: Date;
	daysInView: Date[];

	// Filter state
	filters: CalendarFilters;

	// Actions
	setSelectedDate: (date: Date | null) => void;
	handlePreviousMonth: () => void;
	handleNextMonth: () => void;
	handleGoToday: () => void;
	setServiceFilter: (filter: ServiceFilterValue) => void;
	setInstanceFilter: (filter: string) => void;
	setSearchTerm: (term: string) => void;
	setIncludeUnmonitored: (include: boolean) => void;
	toggleReleaseType: (releaseType: CalendarReleaseType) => void;
	resetFilters: () => void;
}

export const useCalendarState = (weekStart: 0 | 1 = 0): CalendarState => {
	const [currentMonth, setCurrentMonth] = useState(() => {
		const now = getViewerCalendarDate(new Date());
		return createMonthDate(now.getUTCFullYear(), now.getUTCMonth());
	});

	const [selectedDate, setSelectedDate] = useState<Date | null>(null);
	const [serviceFilter, setServiceFilter] = useState<ServiceFilterValue>("all");
	const [instanceFilter, setInstanceFilter] = useState<string>("all");
	const [searchTerm, setSearchTerm] = useState("");
	const [includeUnmonitored, setIncludeUnmonitored] = useState(false);
	const [releaseTypes, setReleaseTypes] = useState<CalendarReleaseType[]>([
		...CALENDAR_RELEASE_TYPES,
	]);

	const { monthStart, monthEnd, calendarStart, calendarEnd } = useMemo(() => {
		const start = createMonthDate(currentMonth.getUTCFullYear(), currentMonth.getUTCMonth());
		const end = new Date(start);
		end.setUTCMonth(end.getUTCMonth() + 1);
		end.setUTCDate(0);

		const calendarStartDate = new Date(start);
		const dayOfWeek = calendarStartDate.getUTCDay();
		const offset = (dayOfWeek - weekStart + 7) % 7;
		calendarStartDate.setUTCDate(calendarStartDate.getUTCDate() - offset);

		// Always show 6 rows (42 days) so the grid height stays constant
		const calendarEndDate = new Date(calendarStartDate);
		calendarEndDate.setUTCDate(calendarEndDate.getUTCDate() + 41);

		return {
			monthStart: start,
			monthEnd: end,
			calendarStart: calendarStartDate,
			calendarEnd: calendarEndDate,
		};
	}, [currentMonth, weekStart]);

	const daysInView = useMemo(() => {
		const days: Date[] = [];
		const cursor = new Date(calendarStart);
		while (cursor.getTime() <= calendarEnd.getTime()) {
			days.push(new Date(cursor));
			cursor.setUTCDate(cursor.getUTCDate() + 1);
		}
		return days;
	}, [calendarStart, calendarEnd]);

	// Auto-select today or first day when days change
	useEffect(() => {
		if (!selectedDate) {
			const todayKey = formatDateOnly(getViewerCalendarDate(new Date()));
			for (const day of daysInView) {
				if (formatDateOnly(day) === todayKey) {
					setSelectedDate(day);
					return;
				}
			}
			setSelectedDate(daysInView[0] ?? null);
		}
	}, [daysInView, selectedDate]);

	const handlePreviousMonth = useCallback(() => {
		const prev = new Date(monthStart);
		prev.setUTCMonth(prev.getUTCMonth() - 1);
		setCurrentMonth(prev);
		setSelectedDate(null);
	}, [monthStart]);

	const handleNextMonth = useCallback(() => {
		const next = new Date(monthStart);
		next.setUTCMonth(next.getUTCMonth() + 1);
		setCurrentMonth(next);
		setSelectedDate(null);
	}, [monthStart]);

	const handleGoToday = useCallback(() => {
		const today = getViewerCalendarDate(new Date());
		const month = createMonthDate(today.getUTCFullYear(), today.getUTCMonth());
		setCurrentMonth(month);
		setSelectedDate(null);
	}, []);

	const resetFilters = useCallback(() => {
		setSearchTerm("");
		setServiceFilter("all");
		setInstanceFilter("all");
		setIncludeUnmonitored(false);
		setReleaseTypes([...CALENDAR_RELEASE_TYPES]);
	}, []);

	const toggleReleaseType = useCallback((releaseType: CalendarReleaseType) => {
		setReleaseTypes((current) =>
			current.includes(releaseType)
				? current.filter((value) => value !== releaseType)
				: [...current, releaseType],
		);
	}, []);

	return {
		currentMonth,
		selectedDate,
		monthStart,
		monthEnd,
		calendarStart,
		calendarEnd,
		daysInView,
		filters: {
			serviceFilter,
			instanceFilter,
			searchTerm,
			includeUnmonitored,
			releaseTypes,
		},
		setSelectedDate,
		handlePreviousMonth,
		handleNextMonth,
		handleGoToday,
		setServiceFilter,
		setInstanceFilter,
		setSearchTerm,
		setIncludeUnmonitored,
		toggleReleaseType,
		resetFilters,
	};
};
