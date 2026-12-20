import type { Model, TranscriptContext } from "@earendil-works/pi-ai";
import type { TitleReply } from "../src/title";

export function makeModel(): Model<"openai-completions"> {
	return {
		id: "test-model",
		name: "Test Model",
		api: "openai-completions",
		provider: "test",
		baseUrl: "http://localhost:8080/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 4096,
		maxTokens: 1024,
	} as unknown as Model<"openai-completions">;
}

export function makeContext(): TranscriptContext {
	return {
		messages: [{ role: "user", content: "hi" }],
	} as unknown as TranscriptContext;
}

/** A generator result that says the model answered with `title`. */
export const labelled = (title: string): TitleReply => ({ title, problem: undefined });

/** Append a handler to an event's handler list (fakes keep every registration). */
export function appendHandler<T>(handlers: Map<string, T[]>, event: string, handler: T): void {
	handlers.set(event, [...(handlers.get(event) ?? []), handler]);
}

/** Let queued microtasks and an entry's promise chain run to a settled state. */
export async function flush(): Promise<void> {
	for (let i = 0; i < 8; i++) await Promise.resolve();
}
