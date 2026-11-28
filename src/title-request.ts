/**
 * Building and sending the title request without disturbing the server's
 * prompt cache (ticket 02).
 *
 * The insight is not about any one server. llama.cpp, llama.cpp forks, vLLM,
 * SGLang and the rest of the OpenAI-compatible local engines all reuse KV from
 * a previous request by longest common prefix, and all of them drop that reuse
 * the moment a request arrives whose prompt does not continue the conversation
 * they are holding. Measured against a local engine, one prompt and one follow
 * up:
 *
 *   conversation, then next turn, nothing between      prefill 17 tokens
 *   conversation, an unrelated 64 token request, next  prefill 1601 tokens
 *
 * So a title request written as a fresh small prompt is exactly the "unrelated
 * request" in that table, and it costs the user a full re-prefill of the
 * session on the next message. The fix that works on every one of those engines
 * is to make the title request *continue* the conversation instead of starting a
 * new one: send the same messages the agent just sent, add one turn asking for a
 * title, and the shared prefix survives for both the title and the user's next
 * message (same measurement, 1542 of 1574 tokens cached for the title, 1542 of
 * 1561 for the next turn).
 *
 * "The same messages" is why this needs no server-specific configuration. Pi
 * hands us the exact request body it is about to send in
 * `before_provider_request`; we replay that body verbatim, tools and system
 * prompt included, and only append. Anything that changes the rendered prefix
 * would defeat the whole point, so the body is copied rather than rebuilt.
 *
 * The request goes straight to the provider's own endpoint rather than through
 * pi's model registry, for three reasons: pi's registry would rebuild the body
 * from session state instead of replaying ours, a background request has no
 * business driving the progress display, and a plain HTTP call is the same for
 * every OpenAI-compatible server. Credentials come from pi's registry, so a
 * server that needs an API key still gets one.
 */
import {
	clipText,
	TITLE_INSTRUCTION,
	TITLE_INSTRUCTION_RETRY,
	TITLE_MAX_TOKENS,
	TITLE_THINKING_BUDGET_TOKENS,
	type ModelReplyShape,
} from "./title";

/**
 * A provider request body, as pi passes it to `before_provider_request`. The
 * fields are open because every adapter carries its own, but `messages` is
 * pinned by `isChatBody`, so replaying never re-checks the shape with a cast.
 */
export interface ChatBody extends Record<string, unknown> {
	messages: unknown[];
}

/** Where to send the title request, and with which headers. */
export interface TitleEndpoint {
	url: string;
	headers: Record<string, string>;
}

/** Is `value` shaped like a chat request body we can safely replay? */
export function isChatBody(value: unknown): value is ChatBody {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const messages = (value as { messages?: unknown }).messages;
	if (!Array.isArray(messages) || messages.length === 0) return false;
	return messages.every((message) => typeof message === "object" && message !== null);
}

/**
 * Snapshot an agent request body for later replay. Only the `messages` array is
 * copied: a transcript that grows afterwards cannot push an entry into the
 * snapshot taken at turn end. The message objects stay shared, which is safe
 * here because `before_provider_request` fires once Pi has finished building them,
 * and nothing in the replay path mutates a message.
 */
export function snapshotRequestBody(payload: unknown): ChatBody | undefined {
	if (!isChatBody(payload)) return undefined;
	return { ...payload, messages: [...payload.messages] };
}

/**
 * The replay body: the agent's own body plus one turn asking for a title.
 * `stream` and the generation budget are the only fields of theirs we replace,
 * and neither affects the rendered prompt, so the prefix the server has already
 * evaluated still matches.
 *
 * Only our own turn is appended. Appending the assistant's reply too, so the
 * model could see the answer, was tried and is wrong: these engines rewind to
 * turn boundaries they produced themselves, and a reply we re-serialise by hand
 * is not guaranteed to render as the server saw it, which puts the divergence
 * inside a turn instead of between two. Measured on a local engine, conversation
 * then title then next message:
 *
 *   append the answer as well    next message reuses 0 tokens
 *   append only our own turn     next message reuses 1556 of 1609 tokens
 *
 * The captured body always ends at a boundary pi produced, so appending a single
 * turn of ours is what lets the next message rewind to it.
 *
 * `modelId` replaces the captured body's model. The capture is a snapshot of what
 * pi last sent, and a session can change model without changing the conversation:
 * replaying an old model id would ask the server to answer as a model the user is
 * no longer using, which on a one-model router means loading that model and
 * evicting the one the session needs.
 *
 * `attempt` picks the instruction turn. Only the appended turn changes between
 * attempts, so a retry still continues the conversation and costs almost no
 * prefill.
 *
 * Nothing that shapes the rendered prompt may be added here, only sampling and
 * budget fields. Measured on a local engine: appending our turn keeps 380 of 413
 * tokens cached, while adding `reasoning_effort` renders the same conversation
 * tens of tokens shorter and costs both this request and the user's next one.
 */
export function buildReplayBody(
	conversation: ChatBody,
	modelId: string,
	attempt: 1 | 2 = 1,
): ChatBody {
	// A new array; the message objects it shares are never mutated.
	const body: ChatBody = {
		...conversation,
		model: modelId,
		messages: [
			...conversation.messages,
			{ role: "user", content: attempt === 1 ? TITLE_INSTRUCTION : TITLE_INSTRUCTION_RETRY },
		],
		stream: false,
		// Greedy, so the same session gets the same label when a user relabels it.
		temperature: 0,
	};
	// Which budget field an adapter takes depends on the server, so follow the
	// captured body's choice and default to the chat name when it carried neither.
	// Omitting the field entirely would run the title request on the engine's own
	// output limit, which on several OpenAI-compatible servers is a few dozen
	// tokens: a thinking model spends those on reasoning and answers `null`.
	if ("max_tokens" in conversation) body.max_tokens = TITLE_MAX_TOKENS;
	else body.max_completion_tokens = TITLE_MAX_TOKENS;
	// Cap the reasoning phase. Both names, because llama.cpp reads
	// `reasoning_budget_tokens` with `thinking_budget_tokens` as its alias and
	// basalt prefers the alias; unknown fields are ignored by these servers.
	// Without a cap the title inherits the session's thinking level, and a title
	// measured 272 to 398 completion tokens against 5 to 8 with the cap on.
	body.reasoning_budget_tokens = TITLE_THINKING_BUDGET_TOKENS;
	body.thinking_budget_tokens = TITLE_THINKING_BUDGET_TOKENS;
	if (!("stop" in conversation)) body.stop = ["\n"];
	// Streaming-only field, meaningless once the reply is awaited in one piece.
	delete body.stream_options;
	return body;
}

/**
 * Phrases that mean "this conversation is longer than the engine's context".
 *
 * The title request replays the agent's whole body, appends a turn, and asks for
 * up to `TITLE_MAX_TOKENS` of output, while pi's advertised `contextWindow` can
 * disagree with the engine's own `n_ctx`. Unlike every other failure here this one
 * does not heal by trying again later: the session is the problem, so every later
 * request from it fails the same way and the session has to stop trying.
 *
 * Matched loosely on purpose. These are llama.cpp and the servers that imitate it,
 * and a false positive costs one skipped rename while a false negative costs one
 * more doomed request per attempt.
 */
const CONTEXT_OVERFLOW = [
	/exceeds[^.\n]{0,60}context/i,
	/context[^.\n]{0,20}(exceeded|limit)/i,
	/maximum context length/i,
	/too many tokens/i,
	/\b(prompt|input) is too long/i,
	/reduce (your|the) prompt/i,
];

/** Is `reason` the shape of a rejected-too-long request? `reason` is the thrown message. */
export function isContextOverflowError(reason: string): boolean {
	return CONTEXT_OVERFLOW.some((pattern) => pattern.test(reason));
}

/** Text of an OpenAI-style chat completion reply, whatever the model produced. */
function replyText(message: { content?: unknown; reasoning_content?: unknown; reasoning?: unknown }): string {
	const content = message.content;
	if (typeof content === "string") return content;
	if (Array.isArray(content)) {
		return content
			.map((part) => {
				if (typeof part !== "object" || part === null) return "";
				const { type, text } = part as { type?: unknown; text?: unknown };
				return type === "text" && typeof text === "string" ? text : "";
			})
			.filter(Boolean)
			.join(" ");
	}
	return "";
}

/** Reasoning text, under whichever name the server carried it. */
function reasoningText(message: { reasoning_content?: unknown; reasoning?: unknown }): string {
	const value = message.reasoning_content ?? message.reasoning;
	if (typeof value === "string") return value;
	if (Array.isArray(value)) {
		return value
			.map((part) => {
				if (typeof part !== "object" || part === null) return "";
				const { text, reasoning } = part as { text?: unknown; reasoning?: unknown };
				if (typeof reasoning === "string") return reasoning;
				return typeof text === "string" ? text : "";
			})
			.filter(Boolean)
			.join(" ");
	}
	return "";
}

/**
 * What a chat completion came back as: its text, its reasoning, its tool calls
 * and its finish reason. The four are read together because the interesting
 * failures are combinations of them: no text with reasoning means a model that
 * thought itself out of its budget, and no text with a tool call means a model
 * that kept playing the conversation instead of naming it.
 */
export function replyShape(payload: unknown): ModelReplyShape {
	if (typeof payload !== "object" || payload === null) {
		return { text: "", reasoningChars: 0, toolCalls: 0, finishReason: undefined };
	}
	const choices = (payload as { choices?: unknown }).choices;
	if (!Array.isArray(choices)) return { text: "", reasoningChars: 0, toolCalls: 0, finishReason: undefined };
	const choice = choices[0] as
		| { message?: Record<string, unknown>; finish_reason?: unknown }
		| undefined;
	const message = (choice?.message ?? {}) as {
		content?: unknown;
		reasoning_content?: unknown;
		reasoning?: unknown;
		tool_calls?: unknown;
	};
	return {
		text: replyText(message),
		reasoningChars: reasoningText(message).length,
		toolCalls: Array.isArray(message.tool_calls) ? message.tool_calls.length : 0,
		finishReason: typeof choice?.finish_reason === "string" ? choice.finish_reason : undefined,
	};
}

/**
 * POST a chat body and return the reply text. `usage.prompt_tokens_details`
 * and engine timings are returned too, because cached-token counts are the
 * only way to tell whether the replay kept its prefix.
 */
export async function postChatCompletion(
	endpoint: TitleEndpoint,
	// Sending is agnostic about the body's contents; `buildReplayBody` is the
	// function that needs a captured conversation to continue.
	body: Record<string, unknown>,
	signal: AbortSignal,
): Promise<{ reply: ModelReplyShape; usage?: unknown }> {
	const response = await fetch(endpoint.url, {
		method: "POST",
		signal,
		headers: { "content-type": "application/json", ...endpoint.headers },
		body: JSON.stringify(body),
	});
	if (!response.ok) {
		const detail = clipText((await response.text().catch(() => "")).trim(), 200);
		throw new Error(`HTTP ${response.status}${detail ? `: ${detail}` : ""}`);
	}
	const payload = (await response.json()) as { usage?: unknown };
	return { reply: replyShape(payload), usage: payload.usage };
}
