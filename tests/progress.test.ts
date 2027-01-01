import { describe, expect, it, vi } from "vitest";
import { PrefillProgressTracker, WorkingProgressTracker } from "../src/progress";

const FILL = "█";
const EMPTY = "░";

/** Build a parsed `prompt_progress` object (what the tracker now receives). */
function progress(total: number, processed: number, time_ms: number) {
	return { total, processed, time_ms };
}

function feed(tracker: PrefillProgressTracker, p: ReturnType<typeof progress>) {
	tracker.feed(p);
}

/** Build the exact pi-llama-cpp-stats message: bar + space-padded pct + optional suffix. */
function expected(pct: number, filled: number, suffix?: string): string {
	const bar = `[${FILL.repeat(filled)}${EMPTY.repeat(20 - filled)}]`;
	const base = `Prefilling... ${bar} ${pct.toFixed(0).padStart(3)}%`;
	return suffix ? `${base} · ${suffix}` : base;
}

describe("PrefillProgressTracker", () => {
	it("emits nothing until a prompt_progress event arrives", () => {
		const onUpdate = vi.fn();
		const tracker = new PrefillProgressTracker(onUpdate);
		// No feed calls — no prompt_progress to observe.
		expect(tracker.hasReceivedProgress()).toBe(false);
		expect(onUpdate).not.toHaveBeenCalled();
	});

	it("renders the initial 0% event with an empty bar and no suffix", () => {
		const messages: (string | null)[] = [];
		const tracker = new PrefillProgressTracker((m) => messages.push(m));
		feed(tracker, progress(1000, 0, 0));
		expect(messages).toEqual([expected(0, 0)]);
	});

	it("renders a partial bar with percentage and rate suffix", () => {
		const messages: (string | null)[] = [];
		const tracker = new PrefillProgressTracker((m) => messages.push(m));
		feed(tracker, progress(1000, 500, 1000));
		expect(messages.at(-1)).toMatch(/Prefilling\.\.\..*50%.*tok\/s/);
	});

	it("computes the ETA and tok/s from the request's running average", () => {
		const messages: (string | null)[] = [];
		const tracker = new PrefillProgressTracker((m) => messages.push(m));
		// 400 of 1000 tokens in 2s: 200 tok/s, and 600 left at that rate is 3s.
		feed(tracker, progress(1000, 400, 2000));
		expect(messages.at(-1)).toBe(expected(40, 8, "3s · 200.0 tok/s"));

		// The rate is the cumulative average, so one fast interval cannot swing the
		// countdown: 600 in 2s is still 300 tok/s, and 400 left is still ~1s.
		feed(tracker, progress(1000, 600, 2000));
		expect(messages.at(-1)).toBe(expected(60, 12, "1s · 300.0 tok/s"));
	});

	it("renders prefill-complete as null", () => {
		const messages: (string | null)[] = [];
		const tracker = new PrefillProgressTracker((m) => messages.push(m));
		feed(tracker, progress(1000, 500, 1000));
		feed(tracker, progress(1000, 1000, 2000));
		expect(messages.at(-1)).toBeNull();
	});

	it("renders nothing when total is absent", () => {
		const messages: (string | null)[] = [];
		const tracker = new PrefillProgressTracker((m) => messages.push(m));
		tracker.feed({ processed: 100, time_ms: 500 });
		expect(messages).toEqual(["Prefilling..."]);
	});

	it("restores the default message (null) on finish", () => {
		const messages: (string | null)[] = [];
		const tracker = new PrefillProgressTracker((m) => messages.push(m));
		feed(tracker, progress(1000, 500, 1000));
		tracker.finish();
		expect(messages.at(-1)).toBeNull();
	});
});

describe("WorkingProgressTracker", () => {
	it("accumulates reasoning and clears the counter when the answer starts", () => {
		const messages: (string | null)[] = [];
		let now = 1_000;
		const tracker = new WorkingProgressTracker((m) => messages.push(m), () => now);

		tracker.feed({ reasoning_content: "abcd", reasoning: "ignored" });
		now = 3_000;
		tracker.feed({ reasoning: "efgh" });
		tracker.feed({ content: "answer" });
		now = 5_000;
		tracker.feed({ reasoning_content: "ignored" });

		expect(messages).toEqual([
			"Working... ~1 tok · 0s",
			"Working... ~2 tok · 2s",
			null,
		]);
	});

	it("keeps tool calls in the generic working state", () => {
		const messages: (string | null)[] = [];
		const tracker = new WorkingProgressTracker((m) => messages.push(m), () => 0);

		tracker.feed({ reasoning_content: "thinking" });
		tracker.feed({ tool_calls: [{ id: "call-1" }] });
		tracker.feed({ reasoning_content: "ignored" });
		tracker.finish();

		expect(messages).toEqual([
			"Working... ~2 tok · 0s",
			"Working...",
			null,
		]);
	});
});
