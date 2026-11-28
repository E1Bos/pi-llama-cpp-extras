/**
 * Toggle state for automatic session titles (ticket 02).
 *
 * Pi does not validate settings files, but `SettingsManager` exposes no setter
 * for a key Pi does not know, so this package keeps its own file at
 * `<agent-dir>/extensions/pi-llama-cpp-extras.json`. Reading it on every check
 * means an edit takes effect without `/reload`, which is how
 * pi-session-rename handles its config too.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** File name inside `<agent-dir>/extensions/`. */
export const SETTINGS_BASENAME = "pi-llama-cpp-extras.json";

/**
 * Off by default: a fresh install never spends GPU time on a title request
 * until the user opts in with `/auto-title` (which toggles) or
 * `/auto-title on`. Deleting the settings file restores this default.
 */
export const DEFAULT_AUTO_TITLE = false;

/** Where the settings file for this package lives. */
export function settingsPath(agentDir: string): string {
	return join(agentDir, "extensions", SETTINGS_BASENAME);
}

/**
 * Read the toggle. A missing, unreadable, or malformed file falls back to
 * `DEFAULT_AUTO_TITLE`, which is off, so a broken file leaves this package inert
 * rather than spending the user's GPU time on their silence. `/auto-title status`
 * prints the file path, which is how a silently broken file gets found.
 */
export function readAutoTitle(path: string, fallback: boolean = DEFAULT_AUTO_TITLE): boolean {
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(path, "utf8"));
	} catch {
		return fallback;
	}
	if (typeof parsed !== "object" || parsed === null) return fallback;
	const value = (parsed as Record<string, unknown>).autoTitle;
	return typeof value === "boolean" ? value : fallback;
}

/** Persist the toggle, creating `<agent-dir>/extensions/` when needed. */
export function writeAutoTitle(path: string, enabled: boolean): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, `${JSON.stringify({ autoTitle: enabled }, null, "\t")}\n`);
}
