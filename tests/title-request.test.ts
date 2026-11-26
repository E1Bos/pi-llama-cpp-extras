import { afterEach, describe, expect, it, vi } from "vitest";
import {
	buildFallbackBody,
	buildReplayBody,
	isChatBody,
	postChatCompletion,
	replyText,
	snapshotRequestBody,
} from "../src/title-request";
import { TITLE_INSTRUCTION, TITLE_MAX_TOKENS } from "../src/title";

const CONVERSATION = {
	model: "qwen3",
	messages: [
		{ role: "system", content: "You are pi." },
		{ role: "user", content: "code review this branch" },
		{ role: "assistant", content: [{ type: "text", text: "Looking at the diff." }] },
		{ role: "toolResult", content: [{ type: "text", text: "diff output" }] },
	],
	tools: [{ type: "function", function: { name: "bash" } }],
	stream: true,
	stream_options: { include_usage: true },
	max_completion_tokens: 512343,
	reasoning_effort: "medium",
	temperature: 1,
};

afterEach(() => {
	vi.restoreAllMocks();
});

describe("isChatBody", () => {
	it("accepts a body with message objects", () => {
		expect(isChatBody({ messages: [{ role: "user", content: "hi" }] })).toBe(true);
		expect(isChatBody(CONVERSATION)).toBe(true);
	});

	it("rejects anything without usable messages", () => {
		expect(isChatBody(undefined)).toBe(false);
		expect(isChatBody(null)).toBe(false);
		expect(isChatBody("body")).toBe(false);
		expect(isChatBody([])).toBe(false);
		expect(isChatBody({})).toBe(false);
		expect(isChatBody({ messages: [] })).toBe(false);
		expect(isChatBody({ messages: ["not a message"] })).toBe(false);
	});
});

describe("snapshotRequestBody", () => {
	it("copies the messages array so a growing transcript cannot reach the snapshot", () => {
		const payload = { ...CONVERSATION, messages: [...CONVERSATION.messages] };
		const snapshot = snapshotRequestBody(payload)!;

		(payload.messages as unknown[]).push({ role: "user", content: "a later turn" });

		expect(snapshot.messages).toHaveLength(CONVERSATION.messages.length);
		expect((snapshot.messages as unknown[])).not.toBe(payload.messages);
	});

	it("returns undefined for a payload that is not a chat body", () => {
		expect(snapshotRequestBody({ stream: true })).toBeUndefined();
	});
});

describe("buildReplayBody", () => {
	it("keeps the conversation byte-for-byte and appends only our own turn", () => {
		const body = buildReplayBody(CONVERSATION);
		const messages = body.messages as Array<{ role: string }>;

		// The whole point: every message the server already evaluated, in order,
		// untouched, so the shared prefix (and its KV cache) survives.
		expect(messages.slice(0, CONVERSATION.messages.length)).toEqual(CONVERSATION.messages);
		expect(messages.slice(CONVERSATION.messages.length)).toEqual([
			{ role: "user", content: TITLE_INSTRUCTION },
		]);
		// One turn only: a turn we re-serialise ourselves can diverge inside a
		// turn the server has already evaluated, and then nothing rewinds.
		expect(messages).toHaveLength(CONVERSATION.messages.length + 1);
	});

	it("carries the fields that change the rendered prompt through unchanged", () => {
		const body = buildReplayBody(CONVERSATION);
		expect(body.model).toBe("qwen3");
		expect(body.tools).toEqual(CONVERSATION.tools);
		expect(body.reasoning_effort).toBe("medium");
		expect(body.temperature).toBe(1);
	});

	it("replaces only generation controls", () => {
		const body = buildReplayBody(CONVERSATION);
		expect(body.stream).toBe(false);
		expect(body.max_completion_tokens).toBe(TITLE_MAX_TOKENS);
		expect(body.max_completion_tokens).not.toBe(CONVERSATION.max_completion_tokens);
		expect(body).not.toHaveProperty("stream_options");
		expect(body.stop).toEqual(["\n"]);
	});

	it("overrides whichever token budget field the captured body used", () => {
		const maxTokensBody = { ...CONVERSATION, max_completion_tokens: undefined, max_tokens: 9999 };
		delete maxTokensBody.max_completion_tokens;
		const body = buildReplayBody(maxTokensBody);
		expect(body.max_tokens).toBe(TITLE_MAX_TOKENS);
		expect(body).not.toHaveProperty("max_completion_tokens");
	});

	it("defaults the budget field when the captured body carried neither", () => {
		const noBudget = { ...CONVERSATION, max_completion_tokens: undefined };
		delete noBudget.max_completion_tokens;
		const body = buildReplayBody(noBudget);

		// Sending no budget at all would leave the title request on the engine's own
		// output limit, which is far too small for a thinking model to reach a label
		// through, and would disagree with the fallback path, which always budgets.
		expect(body.max_completion_tokens).toBe(TITLE_MAX_TOKENS);
		expect(body).not.toHaveProperty("max_tokens");
	});

	it("keeps a stop sequence the agent already set", () => {
		const body = buildReplayBody({ ...CONVERSATION, stop: ["</s>"] });
		expect(body.stop).toEqual(["</s>"]);
	});
});

describe("buildFallbackBody", () => {
	it("describes the excerpt and asks for the title", () => {
		const body = buildFallbackBody("qwen3", { prompt: "why is prefill slow", answer: "cache eviction" });
		const messages = body.messages as Array<{ role: string; content: string }>;
		expect(body.model).toBe("qwen3");
		expect(messages[0].role).toBe("system");
		expect(messages[0].content).toContain("excerpt below");
		expect(messages[1].content).toContain("User message:\nwhy is prefill slow");
		expect(messages[1].content).toContain("Assistant reply:\ncache eviction");
		expect(messages[1].content).toContain(TITLE_INSTRUCTION);
		expect(body.stream).toBe(false);
	});

	it("omits the reply section when there is no answer", () => {
		const messages = buildFallbackBody("qwen3", { prompt: "why", answer: "" }).messages as Array<{
			content: string;
		}>;
		expect(messages[1].content).not.toContain("Assistant reply:");
	});
});

describe("replyText", () => {
	it("reads a plain string reply", () => {
		expect(replyText({ choices: [{ message: { content: "Session titles" } }] })).toBe("Session titles");
	});

	it("joins content parts and ignores non-text parts", () => {
		expect(
			replyText({ choices: [{ message: { content: [{ type: "text", text: "A" }, { type: "other" }, { type: "text", text: "B" }] } }] }),
		).toBe("A B");
	});

	it("returns empty for shapes that carry no text", () => {
		expect(replyText({})).toBe("");
		expect(replyText({ choices: [] })).toBe("");
		expect(replyText(null)).toBe("");
	});
});

describe("postChatCompletion", () => {
	const endpoint = { url: "http://127.0.0.1:9931/v1/chat/completions", headers: { authorization: "Bearer x" } };

	it("posts the body with the endpoint headers and returns text plus usage", async () => {
		const fetchMock = vi.fn(async (_url: unknown, init: RequestInit) => {
			return new Response(
				JSON.stringify({
					choices: [{ message: { content: "Code review branch" } }],
					usage: { prompt_tokens: 1574, prompt_tokens_details: { cached_tokens: 1542 } },
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			);
		});
		vi.stubGlobal("fetch", fetchMock);

		const result = await postChatCompletion(endpoint, { model: "qwen3" }, new AbortController().signal);

		expect(result.text).toBe("Code review branch");
		expect((result.usage as { prompt_tokens_details: { cached_tokens: number } }).prompt_tokens_details.cached_tokens).toBe(1542);
		const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
		expect(init.method).toBe("POST");
		expect((init.headers as Record<string, string>).authorization).toBe("Bearer x");
		expect((init.headers as Record<string, string>)["content-type"]).toBe("application/json");
		expect(init.body).toContain("qwen3");
	});

	it("throws with the status and a clipped server message", async () => {
		vi.stubGlobal(
			"fetch",
			async () => new Response("context length exceeded", { status: 400 }),
		);

		await expect(
			postChatCompletion(endpoint, { model: "qwen3" }, new AbortController().signal),
		).rejects.toThrow("HTTP 400: context length exceeded");
	});
});
