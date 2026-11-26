import { describe, it, expect, vi } from "vitest";
import type { Model as PiModel, TranscriptContext } from "@earendil-works/pi-ai";
import { createProgressStreamSimple } from "../src/stream";
import { WorkingMessageDisplay } from "../src/progress";
import { BACKGROUND_REQUEST_KEY, markBackgroundRequest } from "../src/background-request";

function makeModel(): PiModel<"openai-completions"> {
	return {
		id: "test-model",
		name: "Test Model",
		api: "openai-completions",
		provider: "test",
		baseUrl: "http://localhost:8080/v1",
		reasoning: false,
		input: ["text"] as const,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 4096,
		maxTokens: 1024,
	} as unknown as PiModel<"openai-completions">;
}

function makeContext(): TranscriptContext {
	return {
		messages: [{ role: "user", content: "hi" }],
	} as unknown as TranscriptContext;
}

// Parsed provider chunks replayed to onProviderStreamEvent, set per test.
// The mock mirrors pi-ai: the callback fires once per chunk with (chunk,
// model) before the chunk is processed, then the stream resolves.
const mockStream = vi.hoisted(() => ({
	chunks: [] as Array<Record<string, unknown>>,
	calls: [] as Array<Record<string, unknown> | undefined>,
}));

vi.mock("@earendil-works/pi-ai/compat", () => ({
	streamSimple: vi.fn(
		(
			model: unknown,
			context: unknown,
			options: { onProviderStreamEvent?: (chunk: unknown, model: unknown) => void },
		) => {
			mockStream.calls.push(options);
			for (const chunk of mockStream.chunks) {
				options?.onProviderStreamEvent?.(chunk, model);
			}
			return {
				result: () =>
					Promise.resolve({
						content: [{ type: "text", text: "Hello world" }],
						stopReason: "stop",
					}),
			};
		},
	),
}));

/** Progress halfway, prefill complete, then the answer's first delta. */
const PREFILL_SEQUENCE: Array<Record<string, unknown>> = [
	{ prompt_progress: { total: 1000, processed: 500, time_ms: 500 } },
	{ prompt_progress: { total: 1000, processed: 1000, time_ms: 900 } },
	{ choices: [{ delta: { content: "Hello world" } }] },
];

function attachDisplay() {
	const display = new WorkingMessageDisplay();
	const workingMessages: Array<string | undefined> = [];
	display.attach({
		ui: { setWorkingMessage: (message) => workingMessages.push(message) },
		hasUI: true,
	});
	return { display, workingMessages };
}

describe("createProgressStreamSimple", () => {
	it("does not feed the working tracker while prefill is still running", async () => {
		mockStream.chunks = [
			{ prompt_progress: { total: 1000, processed: 500, time_ms: 500 } },
			{ prompt_progress: { total: 1000, processed: 700, time_ms: 600 }, choices: [] },
			// A reasoning delta during prefill must not start the counter.
			{ choices: [{ delta: { reasoning_content: "premature reasoning" } }] },
			{ prompt_progress: { total: 1000, processed: 1000, time_ms: 900 } },
			{ choices: [{ delta: { content: "Hello world" } }] },
		];
		const { display, workingMessages } = attachDisplay();

		const stream = createProgressStreamSimple(display)(makeModel(), makeContext());
		await stream.result();

		expect(workingMessages.some((m) => typeof m === "string" && m.startsWith("Prefilling..."))).toBe(
			true,
		);
		expect(
			workingMessages.some((m) => typeof m === "string" && m.startsWith("Working... ~")),
		).toBe(false);
		expect(workingMessages.at(-1)).toBeUndefined();
	});

	it("drives the prefill bar, passes the result through, and clears at the end", async () => {
		mockStream.chunks = PREFILL_SEQUENCE;
		const { display, workingMessages } = attachDisplay();

		const stream = createProgressStreamSimple(display)(makeModel(), makeContext());
		const result = await stream.result();

		expect(result.content).toEqual([{ type: "text", text: "Hello world" }]);
		expect(result.stopReason).toBe("stop");

		// Pre-fill bar should have been set.
		expect(workingMessages.some((m) => typeof m === "string" && m.startsWith("Prefilling..."))).toBe(
			true,
		);
		// The line is cleared on completion.
		expect(workingMessages.at(-1)).toBeUndefined();
	});

	it("drives the working counter when the server never emits prompt_progress", async () => {
		// Without a prefill phase there is no completion signal to gate on,
		// so reasoning deltas must reach the working counter directly.
		mockStream.chunks = [
			{ choices: [{ delta: { reasoning_content: "let me think about this" } }] },
			{ choices: [{ delta: { reasoning_content: " more reasoning here" } }] },
			{ choices: [{ delta: { content: "the answer" } }] },
		];
		const { display, workingMessages } = attachDisplay();

		const stream = createProgressStreamSimple(display)(makeModel(), makeContext());
		await stream.result();

		expect(workingMessages.some((m) => typeof m === "string" && m.startsWith("Working... ~"))).toBe(
			true,
		);
		expect(workingMessages.at(-1)).toBeUndefined();
	});

	it("does not require a UI to be attached", async () => {
		mockStream.chunks = PREFILL_SEQUENCE;
		const display = new WorkingMessageDisplay();
		const stream = createProgressStreamSimple(display)(makeModel(), makeContext());
		const result = await stream.result();
		expect(result.content).toEqual([{ type: "text", text: "Hello world" }]);
	});

	it("leaves the working message alone for a marked background request", async () => {
		// Ticket 02: this package's own title request reaches the same overlay.
		// It must not draw on the user's working message line, and our marker
		// must not leak into the request pi-ai builds.
		mockStream.chunks = PREFILL_SEQUENCE;
		mockStream.calls = [];
		const { display, workingMessages } = attachDisplay();

		const stream = createProgressStreamSimple(display)(
			makeModel(),
			makeContext(),
			markBackgroundRequest({ apiKey: "sk-test" }),
		);
		const result = await stream.result();

		// The reply still comes back; only the display was skipped.
		expect(result.stopReason).toBe("stop");
		expect(workingMessages).toEqual([]);

		const forwarded = mockStream.calls.at(-1)!;
		expect(forwarded).not.toHaveProperty(BACKGROUND_REQUEST_KEY);
		expect(forwarded).toMatchObject({ apiKey: "sk-test" });
	});

	it("still tracks progress for an unmarked request that follows a background one", async () => {
		mockStream.chunks = PREFILL_SEQUENCE;
		const { display, workingMessages } = attachDisplay();
		const overlay = createProgressStreamSimple(display);

		await overlay(makeModel(), makeContext(), markBackgroundRequest({ apiKey: "sk-test" })).result();
		await overlay(makeModel(), makeContext(), { apiKey: "sk-test" }).result();

		expect(
			workingMessages.some((m) => typeof m === "string" && m.startsWith("Prefilling...")),
		).toBe(true);
		expect(workingMessages.at(-1)).toBeUndefined();
	});

	it("chains to a caller-provided onProviderStreamEvent while still driving progress", async () => {
		// Pi passes its own handler (the provider_stream_event dispatcher);
		// ours must observe the chunk AND forward it, not replace it.
		mockStream.chunks = PREFILL_SEQUENCE;
		const seen: Array<unknown> = [];
		const { display, workingMessages } = attachDisplay();

		const stream = createProgressStreamSimple(display)(makeModel(), makeContext(), {
			onProviderStreamEvent: (data: unknown) => {
				seen.push(data);
			},
		});
		await stream.result();

		// Every chunk forwarded to the caller's handler, in order.
		expect(seen).toHaveLength(PREFILL_SEQUENCE.length);
		expect(seen[0]).toMatchObject({ prompt_progress: { total: 1000, processed: 500 } });
		expect(seen[2]).toMatchObject({ choices: [{ delta: { content: "Hello world" } }] });

		// And our trackers still ran: prefill bar rendered, then cleared.
		expect(workingMessages.some((m) => typeof m === "string" && m.startsWith("Prefilling..."))).toBe(
			true,
		);
		expect(workingMessages.at(-1)).toBeUndefined();
	});
});
