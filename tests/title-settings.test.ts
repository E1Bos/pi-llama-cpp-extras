import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	DEFAULT_AUTO_TITLE,
	readAutoTitle,
	settingsPath,
	writeAutoTitle,
	SETTINGS_BASENAME,
} from "../src/title-settings";

const dirs: string[] = [];

function tempFile(name = "settings.json"): string {
	const dir = mkdtempSync(join(tmpdir(), "pilce-settings-"));
	dirs.push(dir);
	return join(dir, name);
}

afterEach(() => {
	while (dirs.length) {
		const dir = dirs.pop();
		if (dir !== undefined) {
			rmSync(dir, { recursive: true, force: true });
		}
	}
});

describe("settingsPath", () => {
	it("puts the file under the agent dir's extensions folder", () => {
		expect(settingsPath("/agent")).toBe(join("/agent", "extensions", SETTINGS_BASENAME));
	});
});

describe("readAutoTitle", () => {
	it("is off by default when there is no file", () => {
		expect(readAutoTitle(tempFile())).toBe(DEFAULT_AUTO_TITLE);
		expect(DEFAULT_AUTO_TITLE).toBe(false);
	});

	it("reads an explicit value", () => {
		const path = tempFile();
		writeFileSync(path, JSON.stringify({ autoTitle: false }));
		expect(readAutoTitle(path)).toBe(false);
		writeFileSync(path, JSON.stringify({ autoTitle: true }));
		expect(readAutoTitle(path)).toBe(true);
	});

	it("falls back to the default when the file is unreadable or malformed", () => {
		const path = tempFile();
		writeFileSync(path, "not json");
		expect(readAutoTitle(path)).toBe(DEFAULT_AUTO_TITLE);
		writeFileSync(path, JSON.stringify([]));
		expect(readAutoTitle(path)).toBe(DEFAULT_AUTO_TITLE);
		writeFileSync(path, JSON.stringify({ autoTitle: "yes" }));
		expect(readAutoTitle(path)).toBe(DEFAULT_AUTO_TITLE);
		// A file with other keys, or none, is still a missing toggle.
		writeFileSync(path, JSON.stringify({ other: 1 }));
		expect(readAutoTitle(path)).toBe(DEFAULT_AUTO_TITLE);
	});

	it("honours an explicit fallback argument", () => {
		expect(readAutoTitle(tempFile(), false)).toBe(false);
	});
});

describe("writeAutoTitle", () => {
	it("creates the extensions directory and round-trips the value", () => {
		const dir = mkdtempSync(join(tmpdir(), "pilce-agent-"));
		dirs.push(dir);
		const path = settingsPath(dir);

		writeAutoTitle(path, false);
		expect(readFileSync(path, "utf8")).toContain('"autoTitle": false');
		expect(readAutoTitle(path)).toBe(false);

		writeAutoTitle(path, true);
		expect(readAutoTitle(path)).toBe(true);
	});
});
