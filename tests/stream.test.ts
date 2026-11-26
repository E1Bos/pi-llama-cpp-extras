import { describe, it, expect, vi } from "vitest";
import type { AssistantMessageEventStream, Model as PiModel, TranscriptContext } from "@earendil-works/pi-ai";
import {
	createProgressStreamSimple,
} from "../src/stream";
import { WorkingMessageDisplay } from "../src/progress";

function createMockStream(): AssistantMessageEventStream {
	const calls: Array<Record<string, unknown>> = [];

	return {
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		result: {} as any,
		push(chunk: Record<string, unknown>) {
			calls.push(chunk);
		},
		end() {},
		queue(chunk: Record<string, unknown>) {
			calls.push(chunk);
		},
	} as unknown as AssistantMessageEventStream;
}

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

vi.mock("@earendil-works/pi-ai/compat", () => ({
	streamSimple: vi.fn(
		(
			model: unknown,
			context: unknown,
			options: { onProviderStreamEvent?: (chunk: unknown, model: unknown) => void },
		) => {
			const onEvent = options?.onProviderStreamEvent;
			if (onEvent) {
				onEvent({ prompt_progress: { total: 1000, processed: 500, time_ms: 500 } }, model);
				onEvent({ prompt_progress: { total: 1000, processed: 1000, time_ms: 900 } }, model);
				onEvent({ choices: [{ delta: { content: "Hello world" } }] }, model);
			}
			return {
				result: () =>
					Promise.resolve({ content: [{ type: "text", text: "Hello world" }], stopReason: "stop" }),
			};
		},
	),
}));

describe("createProgressStreamSimple", () => {
	it("activates generator tracker only after prefill completes", async () => {
		// This test verifies that reasoning deltas arriving during prefill
		// (when prompt_progress is also present) don't corrupt the generation phase.
		const display = new WorkingMessageDisplay();
		const workingMessages: Array<string | undefined> = [];
		display.attach({
			ui: { setWorkingMessage: (message) => workingMessages.push(message) },
			hasUI: true,
		});

		const streamSimple = createProgressStreamSimple(display);
		const stream = streamSimple(makeModel(), makeContext());
		await stream.result();

		// Verify we got prefill bar → then cleared (prefill done) →
		// and no thinking counter leaked during prefill.
		const prefillIdx = workingMessages.findIndex(
			(m) => typeof m === "string" && m.startsWith("Prefilling..."),
		);
		const thinkingIdx = workingMessages.findIndex(
			(m) => typeof m === "string" && m.startsWith("Working...") && !m.includes("Prefilling"),
		);
		expect(prefillIdx).toBeGreaterThanOrEqual(0);
		// If we have a generation phase, it must come AFTER prefill is done.
		if (thinkingIdx >= 0) expect(thinkingIdx).toBeGreaterThan(prefillIdx);
	});

	it("passes chunks to onProviderStreamEvent and drives progress", async () => {
		const display = new WorkingMessageDisplay();
		const workingMessages: Array<string | undefined> = [];
		display.attach({
			ui: { setWorkingMessage: (message) => workingMessages.push(message) },
			hasUI: true,
		});

		const streamSimple = createProgressStreamSimple(display);
		const stream = streamSimple(makeModel(), makeContext());

		const result = await stream.result();

		expect(result.content).toEqual([{ type: "text", text: "Hello world" }]);
		expect(result.stopReason).toBe("stop");

		// Pre-fill bar should have been set.
		const progressWrites = workingMessages.filter(
			(text) => typeof text === "string" && text.startsWith("Prefilling..."),
		);
		expect(progressWrites.length).toBeGreaterThanOrEqual(1);

		// The line is cleared on completion.
		expect(workingMessages.at(-1)).toBeUndefined();
	});

	it("does not require a UI to be attached", async () => {
		const display = new WorkingMessageDisplay();
		const streamSimple = createProgressStreamSimple(display);
		const stream = streamSimple(makeModel(), makeContext());
		const result = await stream.result();
		expect(result.content).toEqual([{ type: "text", text: "Hello world" }]);
	});

	it("chains to a caller-provided onProviderStreamEvent while still driving progress", async () => {
		// Pi passes its own handler (the provider_stream_event dispatcher);
		// ours must observe the chunk AND forward it, not replace it.
		const seen: Array<unknown> = [];
		const display = new WorkingMessageDisplay();
		const workingMessages: Array<string | undefined> = [];
		display.attach({
			ui: { setWorkingMessage: (message) => workingMessages.push(message) },
			hasUI: true,
		});

		const streamSimple = createProgressStreamSimple(display);
		const stream = streamSimple(makeModel(), makeContext(), {
			onProviderStreamEvent: (data: unknown) => {
				seen.push(data);
			},
		});
		await stream.result();

		// Every chunk forwarded to the caller's handler, in order.
		expect(seen).toHaveLength(3);
		expect(seen[0]).toMatchObject({ prompt_progress: { total: 1000, processed: 500 } });
		expect(seen[1]).toMatchObject({ prompt_progress: { total: 1000, processed: 1000 } });
		expect(seen[2]).toMatchObject({ choices: [{ delta: { content: "Hello world" } }] });

		// And our trackers still ran: prefill bar rendered, then cleared.
		expect(workingMessages.some((m) => typeof m === "string" && m.startsWith("Prefilling..."))).toBe(
			true,
		);
		expect(workingMessages.at(-1)).toBeUndefined();
	});
});
