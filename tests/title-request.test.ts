import { afterEach, describe, expect, it, vi } from "vitest";
import {
	buildReplayBody,
	isChatBody,
	isContextOverflowError,
	postChatCompletion,
	replyShape,
	snapshotRequestBody,
} from "../src/title-request";
import {
	TITLE_INSTRUCTION,
	TITLE_INSTRUCTION_RETRY,
	TITLE_MAX_TOKENS,
	TITLE_THINKING_BUDGET_TOKENS,
} from "../src/title";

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

/** The body a title request becomes: the capture, plus one turn of ours. */
const replay = (attempt: 1 | 2 = 1) => buildReplayBody(CONVERSATION, "qwen3-current", attempt);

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
		const snapshot = snapshotRequestBody(payload);
		if (!snapshot) throw new Error("Expected a request snapshot");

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
		const body = replay();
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

	it("names the model the session is on, not the one the capture was taken from", () => {
		// A session can change model without changing the conversation. Sending the
		// captured id would ask the server to answer as a model the user left, which
		// on a one-model router means loading that model and evicting this one.
		expect(replay().model).toBe("qwen3-current");
		expect(CONVERSATION.model).toBe("qwen3");
	});

	it("leaves every field that shapes the rendered prompt alone", () => {
		const body = replay();
		expect(body.tools).toEqual(CONVERSATION.tools);
		expect(body.reasoning_effort).toBe("medium");
	});

	it("carries the captured chat_template_kwargs through untouched", () => {
		// Whatever template kwargs the agent request sent (including this
		// package's preserve-reasoning edit) belong to the prompt the server
		// evaluated. Dropping them re-renders the conversation and evicts the
		// prefix; the replay inherits them from the capture, never invents them.
		const kwargs = { enable_thinking: true, preserve_reasoning: true, preserve_thinking: true };
		const body = buildReplayBody({ ...CONVERSATION, chat_template_kwargs: kwargs }, "qwen3-current");
		expect(body.chat_template_kwargs).toEqual(kwargs);
	});

	it("sets the sampling and budget fields that do not reach the template", () => {
		const body = replay();
		expect(body.stream).toBe(false);
		expect(body.temperature).toBe(0);
		expect(body.max_completion_tokens).toBe(TITLE_MAX_TOKENS);
		expect(body.max_completion_tokens).not.toBe(CONVERSATION.max_completion_tokens);
		expect(body.reasoning_budget_tokens).toBe(TITLE_THINKING_BUDGET_TOKENS);
		expect(body.thinking_budget_tokens).toBe(TITLE_THINKING_BUDGET_TOKENS);
		expect(body).not.toHaveProperty("stream_options");
	});

	it("sends no stop sequence of its own", () => {
		// llama.cpp matches request stop strings against the raw generated stream, ahead of
		// its thinking parser, so the old `stop: ["\n"]` ended the title request at the
		// first newline inside the thought block: 4 completion tokens, empty `content`, and
		// a `reasoning_content` of "Thinking Process:". basalt applies stop strings to
		// answer text only and was unaffected. cleanTitle keeps the first line regardless,
		// so the stop bought nothing but the failure.
		expect(replay()).not.toHaveProperty("stop");
	});

	it("caps thinking by token budget rather than by switching thinking off", () => {
		// `reasoning_effort` and `chat_template_kwargs.enable_thinking` re-render the
		// prompt shorter, which costs this request and the user's next message their
		// cache. A numeric budget is sampling-side and keeps the prefix.
		const body = replay();
		expect(body.reasoning_effort).toBe(CONVERSATION.reasoning_effort);
		expect(body).not.toHaveProperty("chat_template_kwargs");
		expect(body).not.toHaveProperty("tool_choice");
	});

	it("differs between attempts only in the appended turn", () => {
		const first = replay(1);
		const second = replay(2);
		const messages = (body: ReturnType<typeof replay>) => body.messages as Array<{ content: string }>;

		expect(messages(second).slice(0, -1)).toEqual(messages(first).slice(0, -1));
		expect(messages(second).at(-1)?.content).toBe(TITLE_INSTRUCTION_RETRY);
		expect(messages(second).at(-1)?.content).not.toBe(TITLE_INSTRUCTION);
		expect({ ...second, messages: undefined }).toEqual({ ...first, messages: undefined });
	});

	it("overrides whichever token budget field the captured body used", () => {
		const maxTokensBody = { ...CONVERSATION, max_completion_tokens: undefined, max_tokens: 9999 };
		delete maxTokensBody.max_completion_tokens;
		const body = buildReplayBody(maxTokensBody, "qwen3-current");
		expect(body.max_tokens).toBe(TITLE_MAX_TOKENS);
		expect(body).not.toHaveProperty("max_completion_tokens");
	});

	it("defaults the budget field when the captured body carried neither", () => {
		const noBudget = { ...CONVERSATION, max_completion_tokens: undefined };
		delete noBudget.max_completion_tokens;
		const body = buildReplayBody(noBudget, "qwen3-current");

		// Sending no budget at all would leave the title request on the engine's own
		// output limit, which is far too small for a thinking model to reach a label
		// through.
		expect(body.max_completion_tokens).toBe(TITLE_MAX_TOKENS);
		expect(body).not.toHaveProperty("max_tokens");
	});

	it("inherits a stop sequence the agent request already carried", () => {
		// Inherited, never added: the agent's own request had to live with that stop, so a
		// replay that dropped it would not be answering as the session was answered. A body
		// without one gets none (see "sends no stop sequence of its own").
		const body = buildReplayBody({ ...CONVERSATION, stop: ["</s>"] }, "qwen3-current");
		expect(body.stop).toEqual(["</s>"]);
	});
});

describe("replyShape", () => {
	it("reads a plain string reply", () => {
		expect(
			replyShape({ choices: [{ message: { content: "Session titles" }, finish_reason: "stop" }] }),
		).toEqual({ text: "Session titles", reasoningChars: 0, toolCalls: 0 });
	});

	it("joins content parts and ignores non-text parts", () => {
		expect(
			replyShape({
				choices: [
					{ message: { content: [{ type: "text", text: "A" }, { type: "other" }, { type: "text", text: "B" }] } },
				],
			}).text,
		).toBe("A B");
	});

	it("counts reasoning under either name the servers use", () => {
		expect(replyShape({ choices: [{ message: { reasoning_content: "a long chain of thought" } }] }).reasoningChars).toBe(
			"a long chain of thought".length,
		);
		expect(
			replyShape({
				choices: [{ message: { reasoning: [{ type: "reasoning", reasoning: "thought" }, { text: "more" }] } }],
			}).reasoningChars,
		).toBe("thought more".length);
	});

	it("counts the tool calls a model made instead of answering", () => {
		const shape = replyShape({
			choices: [
				{
					finish_reason: "tool_calls",
					message: { content: null, tool_calls: [{ id: "1" }, { id: "2" }] },
				},
			],
		});
		expect(shape).toEqual({ text: "", reasoningChars: 0, toolCalls: 2 });
	});

	it("returns an empty shape for replies that carry nothing", () => {
		const EMPTY = { text: "", reasoningChars: 0, toolCalls: 0 };
		expect(replyShape({})).toEqual(EMPTY);
		expect(replyShape({ choices: [] })).toEqual(EMPTY);
		expect(replyShape(null)).toEqual(EMPTY);
	});
});

describe("postChatCompletion", () => {
	const endpoint = { url: "http://127.0.0.1:9931/v1/chat/completions", headers: { authorization: "Bearer x" } };

	it("posts the body with the endpoint headers and returns the reply shape", async () => {
		const fetchMock = vi.fn(async (_url: unknown, _init: RequestInit) => {
			return new Response(
				JSON.stringify({
					choices: [{ message: { content: "Code review branch" }, finish_reason: "stop" }],
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			);
		});
		vi.stubGlobal("fetch", fetchMock);

		const reply = await postChatCompletion(endpoint, { model: "qwen3" }, new AbortController().signal);

		expect(reply).toEqual({
			text: "Code review branch",
			reasoningChars: 0,
			toolCalls: 0,
		});
		const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
		expect(init.method).toBe("POST");
		expect((init.headers as Record<string, string>).authorization).toBe("Bearer x");
		expect((init.headers as Record<string, string>)["content-type"]).toBe("application/json");
		expect(init.body).toContain("qwen3");
	});

	it("throws with the status and a clipped server message", async () => {
		vi.stubGlobal("fetch", async () => new Response("context length exceeded", { status: 400 }));

		await expect(
			postChatCompletion(endpoint, { model: "qwen3" }, new AbortController().signal),
		).rejects.toThrow("HTTP 400: context length exceeded");
	});

	it("rejects non-HTTP endpoint protocols before fetching", async () => {
		const fetchMock = vi.fn();
		vi.stubGlobal("fetch", fetchMock);

		await expect(
			postChatCompletion({ ...endpoint, url: "file:///tmp/title" }, {}, new AbortController().signal),
		).rejects.toThrow("Unsupported title endpoint protocol");
		expect(fetchMock).not.toHaveBeenCalled();
	});
});

describe("isContextOverflowError", () => {
	/** Shapes reported by real servers, wrapped the way `postChatCompletion` wraps them. */
	const OVERFLOWS = [
		'HTTP 400: {"error":{"message":"The request exceeds the available context size. Try increasing the context size or adding a slot with more memory","type":"fail_stream","code":400}}',
		'HTTP 400: {"error":{"message":"The requested capacity exceeds context size: 4096 tokens requested, 2048 available","type":"invalid_request_error","code":400}}',
		"HTTP 400: context length exceeded",
		'HTTP 400: {"error":{"message":"maximum context length is 4096 tokens, however you requested 8192 tokens","type":"InvalidRequestError"}}',
		"HTTP 400: The input is too long. Please shorten it and try again.",
		"HTTP 400: too many tokens in the prompt",
	];

	for (const message of OVERFLOWS) {
		it(`recognises ${message.slice(0, 60)}\u2026`, () => {
			expect(isContextOverflowError(message)).toBe(true);
		});
	}

	/**
	 * Failures the session should try again after. A wrong guess here stops a
	 * titlable session or keeps a doomed one asking, so both directions are pinned.
	 */
	const RETRYABLE = [
		"connect ECONNREFUSED 127.0.0.1:9931",
		"socket hang up",
		"the title request timed out after 30s",
		"HTTP 500: Internal Server Error",
		'HTTP 400: {"error":{"message":"model not found: qwen3","type":"invalid_request_error"}}',
		'HTTP 503: {"error":{"message":"The requested capacity and the available capacity are busy: please shorten your prompt if the issue persists","code":503}}',
		// A rate limiter's sentence, which has to stay retryable: reading it as a
		// context overflow would end titling for the session and blame the session.
		'HTTP 429: {"error":{"message":"Too many tokens per minute, please wait before trying again","type":"rate_limit_error","code":429}}',
		"HTTP 429: too many tokens",
		"no context available in any slot",
		"HTTP 401: unauthorized",
	];

	for (const message of RETRYABLE) {
		it(`leaves ${message.slice(0, 60)}\u2026 retryable`, () => {
			expect(isContextOverflowError(message)).toBe(false);
		});
	}
});
