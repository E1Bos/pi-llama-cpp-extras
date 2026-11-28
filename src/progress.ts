/**
 * Progress tracking for the keyed progress display.
 *
 * Lifted from the pi-llama-cpp fork (commits 67f09e4 and cd6956e), mirroring
 * pi-llama-cpp-stats' progress messages: a prefill phase with a 20-character bar,
 * a space-padded percentage, and an ETA and tok/s from the request's running
 * average, then a thinking phase with an estimated token counter and elapsed
 * thinking time. The trackers are pure:
 * they receive parsed objects from pi-ai's `onProviderStreamEvent` callback
 * and report rendered messages through a callback, so they can be tested
 * without a UI. `null` means "restore the default message". The phases never
 * overlap (prefill, then thinking, then answer), so the trackers can share
 * one display without conflict.
 */

export interface PromptProgress {
	total?: number;
	processed?: number;
	time_ms?: number;
}

const BAR_WIDTH = 20;

function formatDuration(seconds: number): string {
	if (seconds < 60) return `${Math.round(seconds)}s`;
	const m = Math.floor(seconds / 60);
	const s = Math.round(seconds % 60);
	return `${m}m ${s}s`;
}

/** Human-readable token count: `850`, `1k`, `1.2k`. */
export function formatTokenCount(n: number): string {
	if (n < 1000) return String(n);
	const k = n / 1000;
	const s = k.toFixed(1);
	return s.endsWith(".0") ? `${Math.round(k)}k` : `${s}k`;
}

/**
 * Tracks `prompt_progress` objects and renders the progress message.
 * Receives parsed `PromptProgress` from `onProviderStreamEvent` instead of
 * raw SSE bytes — no buffering or line splitting needed.
 */
export class PrefillProgressTracker {
	private current: PromptProgress | null = null;
	private hasReceivedPrefill = false;
	private onUpdate: (message: string | null) => void;

	constructor(onUpdate: (message: string | null) => void) {
		this.onUpdate = onUpdate;
	}

	/** Reset state for a new request attempt (e.g. after a retry). */
	reset(): void {
		this.current = null;
		this.hasReceivedPrefill = false;
	}

	/** Feed a parsed `prompt_progress` object from the chunk event. */
	feed(progress: PromptProgress): void {
		this.observe(progress);
	}

	/** Whether any `prompt_progress` has been observed yet, i.e. whether this
	 * server reports a prefill phase at all. */
	hasReceivedProgress(): boolean {
		return this.hasReceivedPrefill;
	}

	/** Call when the stream settles (done or error) to restore the default message. */
	finish(): void {
		this.onUpdate(null);
	}

	private observe(progress: PromptProgress): void {
		this.hasReceivedPrefill = true;
		this.current = progress;
		this.onUpdate(this.render());
	}

	private render(): string | null {
		if (!this.hasReceivedPrefill) return null;
		const p = this.current;
		if (!p) return null;
		// Prefill complete: restore the default message.
		if (p.total && p.processed === p.total) return null;
		if (!p.total || p.processed === undefined) return "Prefilling...";

		const pct = (p.processed / p.total) * 100;
		const filled = Math.round((pct / 100) * BAR_WIDTH);
		const bar = `[${"█".repeat(filled)}${"░".repeat(BAR_WIDTH - filled)}]`;

		let suffix = "";
		const processed = p.processed;
		const total = p.total;
		const timeMs = p.time_ms;
		if (timeMs && processed > 0) {
			// Cumulative average only. Prefill on a local engine lasts seconds;
			// a fitted rate curve predicts a countdown of seconds that no one
			// can tell apart from this.
			const tps = (processed / timeMs) * 1000;
			const etaSec = (total - processed) / tps;
			suffix = `${formatDuration(etaSec)} · ${tps.toFixed(1)} tok/s`;
		}

		return `Prefilling... ${bar} ${pct.toFixed(0).padStart(3)}%${suffix ? ` · ${suffix}` : ""}`;
	}
}

/**
 * Tracks the thinking (reasoning) phase from parsed choice deltas and renders a
 * live counter in the progress display: estimated thinking tokens (from the
 * accumulated thinking-delta volume, ~4 chars per token) plus elapsed thinking
 * time (client-timed from the first reasoning delta). Emits `null` ("restore
 * the default message") when the answer starts (first non-empty `content` delta)
 * or when the stream settles. Pure: it receives parsed chunk deltas and reports
 * through a callback, so it can be tested without a UI. The clock is injected
 * for testability.
 */
export class WorkingProgressTracker {
	private static readonly CHARS_PER_TOKEN = 4;
	private static readonly REASONING_FIELDS = ["reasoning_content", "reasoning", "reasoning_text"] as const;

	private thinkingChars = 0;
	private thinkingStartedAt: number | null = null;
	private answerStarted = false;
	private toolCallActive = false;
	private now: () => number;
	private onUpdate: (message: string | null) => void;

	constructor(onUpdate: (message: string | null) => void, now: () => number = Date.now) {
		this.onUpdate = onUpdate;
		this.now = now;
	}

	/** Reset state for a new request attempt (e.g. after a retry). */
	reset(): void {
		this.thinkingChars = 0;
		this.thinkingStartedAt = null;
		this.answerStarted = false;
		this.toolCallActive = false;
	}

	/** Feed a parsed `delta` object from the chunk event (choices[0].delta). */
	feed(delta: Record<string, unknown>): void {
		// Tool call: show generic working message without thinking stats.
		if ("tool_calls" in delta && delta.tool_calls != null) {
			this.toolCallActive = true;
			this.onUpdate("Working...");
			return;
		}

		// The answer has started: mark it, clear the counter if thinking was
		// active, and stop tracking. A content delta before any reasoning is a
		// no-op (nothing to clear).
		const content = delta.content;
		if (typeof content === "string" && content.length > 0) {
			if (!this.answerStarted) {
				this.answerStarted = true;
				if (this.thinkingStartedAt !== null) this.onUpdate(null);
			}
			return;
		}

		// Once the answer has started, reasoning deltas are ignored (the phases
		// never overlap; a late reasoning delta is not part of the thinking phase).
		if (this.answerStarted) return;

		if (this.toolCallActive) return;

		// Thinking delta: accumulate volume and render the counter. Use the first
		// non-empty reasoning field (same priority as pi-ai) to avoid double-
		// counting when a provider emits both `reasoning_content` and `reasoning`.
		let reasoning: string | null = null;
		for (const field of WorkingProgressTracker.REASONING_FIELDS) {
			const value = delta[field];
			if (typeof value === "string" && value.length > 0) {
				reasoning = value;
				break;
			}
		}
		if (reasoning === null) return;
		if (this.thinkingStartedAt === null) this.thinkingStartedAt = this.now();
		this.thinkingChars += reasoning.length;
		this.onUpdate(this.render());
	}

	/** Call when the stream settles (done or error) to restore the default message. */
	finish(): void {
		this.onUpdate(null);
	}

	private render(): string {
		if (this.toolCallActive) return "Working...";
		const est = Math.round(this.thinkingChars / WorkingProgressTracker.CHARS_PER_TOKEN);
		const elapsedSec = this.thinkingStartedAt !== null ? (this.now() - this.thinkingStartedAt) / 1000 : 0;
		return `Working... ~${formatTokenCount(est)} tok · ${formatDuration(elapsedSec)}`;
	}
}

export class WorkingMessageDisplay {
	/**
	 * Target: pi's working message line - the `\u243C Working...` spinner line
	 * (`ui.setWorkingMessage`), where pi's own default `Working...` text sits.
	 * Shared across the progress phases (ticket 03's thinking counter reuses
	 * it); the phases never overlap, so a single message is enough. Clearing
	 * it restores pi's default working message text.
	 */
	private ui: { setWorkingMessage(message?: string): void } | null = null;
	private active = false;
	private finished = false;
	private lastShown: string | null | undefined;

	attach(ctx: { ui: { setWorkingMessage(message?: string): void }; hasUI: boolean }): void {
		this.ui = ctx.ui;
		this.active = ctx.hasUI;
	}

	/** Begin a request: accept progress updates again. */
	start(): void {
		this.finished = false;
	}

	/** Settle the request: clear the working message and stop accepting updates. */
	finish(): void {
		this.set(null);
		this.finished = true;
	}

	/** Set the working message text; `null` clears it. No-op if unchanged or settled. */
	set(message: string | null): void {
		if (this.finished) return;
		if (message === this.lastShown) return;
		this.lastShown = message;
		if (!this.active || !this.ui) return;
		this.ui.setWorkingMessage(message ?? undefined);
	}
}
