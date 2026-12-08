"use client";

import * as DialogPrimitive from "@radix-ui/react-dialog";
import { useQueryClient } from "@tanstack/react-query";
import { Command } from "cmdk";
import {
	BarChart3,
	Calendar,
	Compass,
	FileText,
	Globe,
	History,
	LayoutDashboard,
	Library,
	LogOut,
	Monitor,
	Moon,
	Palette,
	RefreshCw,
	Search,
	Settings,
	Smartphone,
	Sparkles,
	Sun,
	Target,
	User,
	Zap,
} from "lucide-react";
import { useRouter } from "next/navigation";
import { useTheme } from "next-themes";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useCurrentUser, useLogoutMutation } from "../../hooks/api/useAuth";
import { useOLEDMode } from "../../hooks/useOLEDMode";
import { useThemeGradient } from "../../hooks/useThemeGradient";
import { cn } from "../../lib/utils";
import { type ColorTheme, useColorTheme } from "../../providers/color-theme-provider";
import { toast } from "../ui/toast";

/**
 * Navigation items matching sidebar
 */
const NAV_ITEMS = [
	{
		href: "/dashboard",
		label: "Dashboard",
		icon: LayoutDashboard,
		keywords: ["home", "overview", "queue"],
	},
	{
		href: "/discover",
		label: "Discover",
		icon: Compass,
		keywords: ["tmdb", "trending", "popular", "movies", "shows"],
	},
	{
		href: "/library",
		label: "Library",
		icon: Library,
		keywords: ["movies", "series", "collection"],
	},
	{ href: "/search", label: "Search", icon: Search, keywords: ["find", "prowlarr", "indexers"] },
	{
		href: "/indexers",
		label: "Indexers",
		icon: Globe,
		keywords: ["prowlarr", "torrent", "usenet"],
	},
	{
		href: "/calendar",
		label: "Calendar",
		icon: Calendar,
		keywords: ["upcoming", "releases", "schedule"],
	},
	{
		href: "/statistics",
		label: "Statistics",
		icon: BarChart3,
		keywords: ["stats", "analytics", "graphs"],
	},
	{ href: "/hunting", label: "Hunting", icon: Target, keywords: ["missing", "upgrade", "auto"] },
	{ href: "/history", label: "History", icon: History, keywords: ["downloads", "log", "activity"] },
	{
		href: "/trash-guides",
		label: "TRaSH Guides",
		icon: Sparkles,
		keywords: ["quality", "profiles", "custom formats"],
	},
	{
		href: "/settings",
		label: "Settings",
		icon: Settings,
		keywords: ["config", "preferences", "account"],
	},
];

/**
 * Theme color options with actual hex values for previews
 * (CSS variables can't be used for gradient preview swatches)
 */
const THEME_COLOR_OPTIONS: Array<{ name: ColorTheme; label: string; from: string; to: string }> = [
	{ name: "blue", label: "Blue Ocean", from: "#3b82f6", to: "#8b5cf6" },
	{ name: "purple", label: "Purple Haze", from: "#8b5cf6", to: "#ec4899" },
	{ name: "green", label: "Emerald", from: "#22c55e", to: "#14b8a6" },
	{ name: "orange", label: "Sunset", from: "#f97316", to: "#eab308" },
	{ name: "rose", label: "Rose", from: "#f43f5e", to: "#ec4899" },
	{ name: "slate", label: "Slate", from: "#64748b", to: "#475569" },
	{ name: "winamp", label: "Winamp", from: "#00ff00", to: "#39ff14" },
	{ name: "terminal", label: "Terminal", from: "#20c20e", to: "#00ff41" },
	{ name: "vaporwave", label: "Vaporwave", from: "#ff6ec7", to: "#00ffff" },
	{ name: "cyber", label: "Cyberpunk", from: "#00d4ff", to: "#ff00ff" },
];

interface CommandPaletteProps {
	open: boolean;
	onOpenChange: (open: boolean) => void;
}

/**
 * Premium Command Palette
 *
 * A keyboard-first command palette for power users featuring:
 * - Navigation to all pages
 * - Theme switching (light/dark + color themes)
 * - Quick actions (refresh, logout)
 * - Glassmorphic design matching app aesthetic
 *
 * Trigger: Cmd+K (Mac) / Ctrl+K (Windows/Linux)
 */
export function CommandPalette({ open, onOpenChange }: CommandPaletteProps) {
	const router = useRouter();
	const queryClient = useQueryClient();
	const { data: user } = useCurrentUser();
	const { mutateAsync: signOut, isPending: isSigningOut } = useLogoutMutation();
	const { theme, setTheme, resolvedTheme } = useTheme();
	const { gradient: themeGradient } = useThemeGradient();
	const isDarkMode = resolvedTheme === "dark";
	const { colorTheme, setColorTheme } = useColorTheme();
	const { isOLED, toggleOLED } = useOLEDMode();
	const [search, setSearch] = useState("");
	const openerRef = useRef<HTMLElement | null>(null);
	const inputRef = useRef<HTMLInputElement>(null);

	useLayoutEffect(() => {
		if (!open) return;
		const handleEscape = (event: KeyboardEvent) => {
			if (event.key !== "Escape" || event.defaultPrevented) return;
			// The palette is above the drawer; claim Escape before document modal handlers.
			event.preventDefault();
			event.stopPropagation();
			onOpenChange(false);
		};
		window.addEventListener("keydown", handleEscape, true);
		return () => window.removeEventListener("keydown", handleEscape, true);
	}, [open, onOpenChange]);

	// Reset search when closing
	useEffect(() => {
		if (!open) {
			setSearch("");
		}
	}, [open]);

	const runCommand = useCallback(
		(command: () => void) => {
			onOpenChange(false);
			command();
		},
		[onOpenChange],
	);

	const handleLogout = useCallback(async () => {
		try {
			await signOut();
		} catch {
			toast.error("Sign out could not be confirmed. Please try again.", {
				position: "bottom-right",
			});
		}
	}, [signOut]);

	const handleRefreshData = useCallback(() => {
		queryClient.invalidateQueries();
	}, [queryClient]);

	return (
		<DialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
			<DialogPrimitive.Portal>
				<DialogPrimitive.Overlay className="fixed inset-0 z-command-palette bg-black/60 backdrop-blur-xs" />
				<DialogPrimitive.Content
					aria-describedby={undefined}
					className="fixed left-1/2 top-[20vh] z-command-palette w-[calc(100%-2rem)] max-w-2xl -translate-x-1/2 outline-hidden"
					onOpenAutoFocus={(event) => {
						event.preventDefault();
						openerRef.current =
							document.activeElement instanceof HTMLElement ? document.activeElement : null;
						inputRef.current?.focus();
					}}
					onCloseAutoFocus={(event) => {
						event.preventDefault();
						if (openerRef.current?.isConnected) openerRef.current.focus();
					}}
				>
					<DialogPrimitive.Title className="sr-only">Command palette</DialogPrimitive.Title>

					{/* Command Dialog */}
					<Command
						className={cn(
							"relative w-full max-w-2xl overflow-hidden rounded-2xl border border-border/50",
							"bg-card/95 backdrop-blur-xl shadow-2xl",
							"animate-in zoom-in-95 slide-in-from-top-4 duration-200",
						)}
						style={{
							boxShadow: `0 25px 50px -12px rgba(0, 0, 0, 0.5), 0 0 0 1px ${themeGradient.from}15`,
						}}
						loop
					>
						{/* Search Input */}
						<div
							className="flex items-center gap-3 border-b border-border/50 px-4"
							style={{
								background: `linear-gradient(135deg, ${themeGradient.from}05, transparent)`,
							}}
						>
							<Search className="h-5 w-5 text-muted-foreground" />
							<Command.Input
								ref={inputRef}
								value={search}
								onValueChange={setSearch}
								placeholder="Type a command or search..."
								className={cn(
									"flex h-14 w-full bg-transparent py-4 text-base outline-hidden",
									"placeholder:text-muted-foreground",
								)}
							/>
							<kbd className="hidden sm:inline-flex items-center gap-1 rounded-md border border-border/50 bg-muted/30 px-2 py-1 text-xs text-muted-foreground">
								ESC
							</kbd>
						</div>

						{/* Command List */}
						<Command.List className="max-h-[60vh] overflow-y-auto p-2">
							<Command.Empty className="py-8 text-center text-sm text-muted-foreground">
								No results found.
							</Command.Empty>

							{/* Navigation */}
							<Command.Group
								heading={
									<span className="px-2 text-xs font-medium uppercase tracking-wider text-muted-foreground">
										Navigation
									</span>
								}
								className="mb-2"
							>
								{NAV_ITEMS.map((item) => {
									const Icon = item.icon;
									return (
										<Command.Item
											key={item.href}
											value={`${item.label} ${item.keywords.join(" ")}`}
											onSelect={() => runCommand(() => router.push(item.href))}
											className={cn(
												"group relative flex cursor-pointer items-center gap-3 rounded-xl px-3 py-2.5 text-sm outline-hidden transition-colors",
												"aria-selected:bg-muted/50",
											)}
										>
											<div
												className="flex h-8 w-8 items-center justify-center rounded-lg transition-colors"
												style={{
													background: `${themeGradient.from}15`,
												}}
											>
												<Icon className="h-4 w-4" style={{ color: themeGradient.from }} />
											</div>
											<span className="flex-1 text-foreground">{item.label}</span>
											<span className="text-xs text-muted-foreground opacity-0 transition-opacity group-aria-selected:opacity-100">
												Go to {item.label.toLowerCase()}
											</span>
										</Command.Item>
									);
								})}
							</Command.Group>

							{/* Theme Mode */}
							<Command.Group
								heading={
									<span className="px-2 text-xs font-medium uppercase tracking-wider text-muted-foreground">
										Appearance
									</span>
								}
								className="mb-2"
							>
								<Command.Item
									value="light mode theme"
									onSelect={() => runCommand(() => setTheme("light"))}
									className={cn(
										"group relative flex cursor-pointer items-center gap-3 rounded-xl px-3 py-2.5 text-sm outline-hidden transition-colors",
										"aria-selected:bg-muted/50",
									)}
								>
									<div
										className="flex h-8 w-8 items-center justify-center rounded-lg"
										style={{ background: `${themeGradient.from}15` }}
									>
										<Sun className="h-4 w-4" style={{ color: themeGradient.from }} />
									</div>
									<span className="flex-1 text-foreground">Light Mode</span>
									{theme === "light" && (
										<span className="text-xs" style={{ color: themeGradient.from }}>
											Active
										</span>
									)}
								</Command.Item>

								<Command.Item
									value="dark mode theme"
									onSelect={() => runCommand(() => setTheme("dark"))}
									className={cn(
										"group relative flex cursor-pointer items-center gap-3 rounded-xl px-3 py-2.5 text-sm outline-hidden transition-colors",
										"aria-selected:bg-muted/50",
									)}
								>
									<div
										className="flex h-8 w-8 items-center justify-center rounded-lg"
										style={{ background: `${themeGradient.from}15` }}
									>
										<Moon className="h-4 w-4" style={{ color: themeGradient.from }} />
									</div>
									<span className="flex-1 text-foreground">Dark Mode</span>
									{theme === "dark" && (
										<span className="text-xs" style={{ color: themeGradient.from }}>
											Active
										</span>
									)}
								</Command.Item>

								<Command.Item
									value="system mode theme auto"
									onSelect={() => runCommand(() => setTheme("system"))}
									className={cn(
										"group relative flex cursor-pointer items-center gap-3 rounded-xl px-3 py-2.5 text-sm outline-hidden transition-colors",
										"aria-selected:bg-muted/50",
									)}
								>
									<div
										className="flex h-8 w-8 items-center justify-center rounded-lg"
										style={{ background: `${themeGradient.from}15` }}
									>
										<Monitor className="h-4 w-4" style={{ color: themeGradient.from }} />
									</div>
									<span className="flex-1 text-foreground">System Theme</span>
									{theme === "system" && (
										<span className="text-xs" style={{ color: themeGradient.from }}>
											Active
										</span>
									)}
								</Command.Item>

								<Command.Item
									value="oled dark black amoled pure"
									onSelect={() => isDarkMode && runCommand(toggleOLED)}
									className={cn(
										"group relative flex cursor-pointer items-center gap-3 rounded-xl px-3 py-2.5 text-sm outline-hidden transition-colors",
										"aria-selected:bg-muted/50",
										!isDarkMode && "opacity-50",
									)}
								>
									<div
										className="flex h-8 w-8 items-center justify-center rounded-lg"
										style={{
											background:
												isOLED && isDarkMode ? themeGradient.from : `${themeGradient.from}15`,
										}}
									>
										<Smartphone
											className="h-4 w-4"
											style={{ color: isOLED && isDarkMode ? "#fff" : themeGradient.from }}
										/>
									</div>
									<span className="flex-1 text-foreground">OLED Mode (Pure Black)</span>
									<span className="text-xs text-muted-foreground">
										{!isDarkMode ? "Requires dark mode" : isOLED ? "On" : "Off"}
									</span>
								</Command.Item>
							</Command.Group>

							{/* Color Themes */}
							<Command.Group
								heading={
									<span className="px-2 text-xs font-medium uppercase tracking-wider text-muted-foreground">
										Color Theme
									</span>
								}
								className="mb-2"
							>
								{THEME_COLOR_OPTIONS.map((option) => (
									<Command.Item
										key={option.name}
										value={`theme color ${option.label} ${option.name}`}
										onSelect={() => runCommand(() => setColorTheme(option.name))}
										className={cn(
											"group relative flex cursor-pointer items-center gap-3 rounded-xl px-3 py-2.5 text-sm outline-hidden transition-colors",
											"aria-selected:bg-muted/50",
										)}
									>
										<div
											className="flex h-8 w-8 items-center justify-center rounded-lg"
											style={{
												background: `linear-gradient(135deg, ${option.from}, ${option.to})`,
											}}
										>
											<Palette className="h-4 w-4 text-white" />
										</div>
										<span className="flex-1 text-foreground">{option.label}</span>
										{colorTheme === option.name && (
											<span className="text-xs" style={{ color: themeGradient.from }}>
												Active
											</span>
										)}
									</Command.Item>
								))}
							</Command.Group>

							{/* Actions */}
							<Command.Group
								heading={
									<span className="px-2 text-xs font-medium uppercase tracking-wider text-muted-foreground">
										Actions
									</span>
								}
							>
								<Command.Item
									value="refresh data reload"
									onSelect={() => runCommand(handleRefreshData)}
									className={cn(
										"group relative flex cursor-pointer items-center gap-3 rounded-xl px-3 py-2.5 text-sm outline-hidden transition-colors",
										"aria-selected:bg-muted/50",
									)}
								>
									<div
										className="flex h-8 w-8 items-center justify-center rounded-lg"
										style={{ background: `${themeGradient.from}15` }}
									>
										<RefreshCw className="h-4 w-4" style={{ color: themeGradient.from }} />
									</div>
									<span className="flex-1 text-foreground">Refresh All Data</span>
								</Command.Item>

								<Command.Item
									value="account profile user"
									onSelect={() => runCommand(() => router.push("/settings"))}
									className={cn(
										"group relative flex cursor-pointer items-center gap-3 rounded-xl px-3 py-2.5 text-sm outline-hidden transition-colors",
										"aria-selected:bg-muted/50",
									)}
								>
									<div
										className="flex h-8 w-8 items-center justify-center rounded-lg"
										style={{ background: `${themeGradient.from}15` }}
									>
										<User className="h-4 w-4" style={{ color: themeGradient.from }} />
									</div>
									<span className="flex-1 text-foreground">Account Settings</span>
								</Command.Item>

								<Command.Item
									value="documentation help docs"
									onSelect={() =>
										runCommand(() =>
											window.open("https://github.com/Kha-kis/arr-dashboard", "_blank"),
										)
									}
									className={cn(
										"group relative flex cursor-pointer items-center gap-3 rounded-xl px-3 py-2.5 text-sm outline-hidden transition-colors",
										"aria-selected:bg-muted/50",
									)}
								>
									<div
										className="flex h-8 w-8 items-center justify-center rounded-lg"
										style={{ background: `${themeGradient.from}15` }}
									>
										<FileText className="h-4 w-4" style={{ color: themeGradient.from }} />
									</div>
									<span className="flex-1 text-foreground">Documentation</span>
								</Command.Item>

								{user && (
									<Command.Item
										value="logout sign out"
										disabled={isSigningOut}
										onSelect={() => runCommand(handleLogout)}
										className={cn(
											"group relative flex cursor-pointer items-center gap-3 rounded-xl px-3 py-2.5 text-sm outline-hidden transition-colors",
											"aria-selected:bg-muted/50",
										)}
									>
										<div className="flex h-8 w-8 items-center justify-center rounded-lg bg-red-500/15">
											<LogOut className="h-4 w-4 text-red-500" />
										</div>
										<span className="flex-1 text-foreground">Log Out</span>
									</Command.Item>
								)}
							</Command.Group>
						</Command.List>

						{/* Footer */}
						<div
							className="flex items-center justify-between border-t border-border/50 px-4 py-2"
							style={{
								background: `linear-gradient(135deg, ${themeGradient.from}03, transparent)`,
							}}
						>
							<div className="flex items-center gap-4 text-xs text-muted-foreground">
								<span className="flex items-center gap-1">
									<kbd className="rounded border border-border/50 bg-muted/30 px-1.5 py-0.5">
										↑↓
									</kbd>
									Navigate
								</span>
								<span className="flex items-center gap-1">
									<kbd className="rounded border border-border/50 bg-muted/30 px-1.5 py-0.5">↵</kbd>
									Select
								</span>
								<span className="flex items-center gap-1">
									<kbd className="rounded border border-border/50 bg-muted/30 px-1.5 py-0.5">
										ESC
									</kbd>
									Close
								</span>
							</div>
							<div className="flex items-center gap-1 text-xs text-muted-foreground">
								<Zap className="h-3 w-3" style={{ color: themeGradient.from }} />
								<span>Command Palette</span>
							</div>
						</div>
					</Command>
				</DialogPrimitive.Content>
			</DialogPrimitive.Portal>
		</DialogPrimitive.Root>
	);
}

/**
 * Global keyboard shortcut handler for Command Palette
 * Use this hook in the layout to listen for Cmd+K / Ctrl+K
 */
export function useCommandPalette() {
	const [open, setOpen] = useState(false);

	useEffect(() => {
		const handleKeyDown = (e: KeyboardEvent) => {
			// Cmd+K (Mac) or Ctrl+K (Windows/Linux)
			if ((e.metaKey || e.ctrlKey) && e.key === "k") {
				e.preventDefault();
				setOpen((prev) => !prev);
			}
		};

		document.addEventListener("keydown", handleKeyDown);
		return () => document.removeEventListener("keydown", handleKeyDown);
	}, []);

	return { open, setOpen };
}
