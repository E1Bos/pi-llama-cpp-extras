/**
 * Building and sending the title request without disturbing the server's prompt cache.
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
} from "./title.js";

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
	// Streaming-only field, meaningless once the reply is awaited in one piece.
	const { stream_options: _streamOptions, ...conversationWithoutStreamOptions } = conversation;

	// A new array; the message objects it shares are never mutated.
	const body: ChatBody = {
		...conversationWithoutStreamOptions,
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
	// No stop sequence of our own, ever. It reads as a cheap way to end the label at its
	// first line, and `cleanTitle` already keeps only that line, but llama.cpp matches
	// request stop strings against the raw generated stream, before it parses thinking
	// out of it. With thinking on, the first newline the model writes is inside its
	// thought block, so the completion ends there and the label never arrives: measured
	// 4 completion tokens, empty `content`, and `reasoning_content` holding "Thinking
	// Process:". basalt is the safer of the two (it stops answer text only) and still
	// needs nothing from us here. A stop the agent request itself carried stays in the
	// replay through the spread above, because that request already had to live with it.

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
 * A false positive here is not one skipped rename: it ends titling for the whole
 * session (`state.overflowed`) and the notice tells the user their conversation is
 * too big for the server, which is a confident and wrong thing to say about a
 * rate-limited proxy. So every pattern has to name a length or a context, not
 * merely complain. A false negative only costs one more doomed request, and the
 * launch ceiling bounds even that.
 */
const CONTEXT_OVERFLOW = [
	/exceeds[^.\n]{0,60}context/i,
	/context[^.\n]{0,20}(exceeded|limit)/i,
	/maximum context length/i,
	/\b(prompt|input) (is|are) too long/i,
	/reduce (your|the) prompt/i,
	// "too many tokens in the prompt", not "too many tokens per minute".
	/too many tokens[^.\n]{0,40}\b(prompt|context)\b/i,
];

/** Is `reason` the shape of a rejected-too-long request? `reason` is the thrown message. */
export function isContextOverflowError(reason: string): boolean {
	return CONTEXT_OVERFLOW.some((pattern) => pattern.test(reason));
}

/**
 * String-or-parts text from a completion field: a plain string passes through,
 * an array of parts keeps only what `pick` returns for each object part.
 */
function partsText(value: unknown, pick: (part: Record<string, unknown>) => string): string {
	if (typeof value === "string") return value;
	if (!Array.isArray(value)) return "";
	return value
		.map((part) => (typeof part === "object" && part !== null ? pick(part as Record<string, unknown>) : ""))
		.filter(Boolean)
		.join(" ");
}

/** Text of an OpenAI-style chat completion reply, whatever the model produced. */
function replyText(message: { content?: unknown }): string {
	return partsText(message.content, (part) =>
		part.type === "text" && typeof part.text === "string" ? part.text : "",
	);
}

/** Reasoning text, under whichever name the server carried it. */
function reasoningText(message: { reasoning_content?: unknown; reasoning?: unknown }): string {
	return partsText(message.reasoning_content ?? message.reasoning, (part) => {
		if (typeof part.reasoning === "string") {
			return part.reasoning;
		}
		if (typeof part.text === "string") {
			return part.text;
		}
		return "";
	});
}

/**
 * What a chat completion came back as: its text, its reasoning and its tool
 * calls. The three are read together because the interesting
 * failures are combinations of them: no text with reasoning means a model that
 * thought itself out of its budget, and no text with a tool call means a model
 * that kept playing the conversation instead of naming it.
 */
export function replyShape(payload: unknown): ModelReplyShape {
	if (typeof payload !== "object" || payload === null) {
		return { text: "", reasoningChars: 0, toolCalls: 0 };
	}
	const choices = (payload as { choices?: unknown }).choices;
	if (!Array.isArray(choices)) return { text: "", reasoningChars: 0, toolCalls: 0 };
	const choice = choices[0] as { message?: Record<string, unknown> } | undefined;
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
	};
}

/**
 * POST a chat body and return what the completion came back as.
 */
export async function postChatCompletion(
	endpoint: TitleEndpoint,
	// Sending is agnostic about the body's contents; `buildReplayBody` is the
	// function that needs a captured conversation to continue.
	body: Record<string, unknown>,
	signal: AbortSignal,
): Promise<ModelReplyShape> {
	let url: URL;
	try {
		url = new URL(endpoint.url);
	} catch {
		throw new Error("Invalid title endpoint URL");
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") {
		throw new Error(`Unsupported title endpoint protocol: ${url.protocol}`);
	}
	const response = await fetch(url, {
		method: "POST",
		signal,
		headers: { "content-type": "application/json", ...endpoint.headers },
		body: JSON.stringify(body),
	});
	if (!response.ok) {
		const detail = clipText((await response.text().catch(() => "")).trim());
		throw new Error(`HTTP ${response.status}${detail ? `: ${detail}` : ""}`);
	}
	const payload = await response.json();
	return replyShape(payload);
}
