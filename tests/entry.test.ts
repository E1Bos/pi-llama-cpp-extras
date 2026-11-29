import { describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readAutoTitle, settingsPath } from "../src/title-settings";
import type { TitleReply } from "../src/title";
import type {
	AssistantMessageEventStream,
	TranscriptContext,
	Model,
	SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import type {
	BeforeProviderRequestEvent,
	ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import entry, { createEntry } from "../src/index";

// --- fakes -----------------------------------------------------------------

type FakeCtx = {
	ui?: { setWorkingMessage?: (message?: string) => void; notify?: (message: string, type?: string) => void };
	hasUI?: boolean;
	isIdle?: () => boolean;
	model?: { provider: string } | undefined;
	modelRegistry?: { getApiKeyAndHeaders: (model: unknown) => Promise<unknown> };
};
type EventHandler = (event: unknown, ctx: FakeCtx) => unknown;

/**
 * The real Pi keeps every handler registered for an event, and this package now
 * registers two of its own for `turn_start`, so the fake stores a list.
 */
function makeFakePi() {
	const registrations: Array<{ id: string; config: Record<string, unknown> }> = [];
	const handlers = new Map<string, EventHandler[]>();
	const commands = new Map<string, { description?: string; handler: (args: string, ctx: unknown) => Promise<void> }>();
	let sessionName: string | undefined;
	const set: string[] = [];
	const pi = {
		registerProvider: (id: string, config: Record<string, unknown>) => {
			registrations.push({ id, config });
		},
		on: (event: string, handler: EventHandler) => {
			handlers.set(event, [...(handlers.get(event) ?? []), handler]);
		},
		registerCommand: (name: string, options: { description?: string; handler: (args: string, ctx: unknown) => Promise<void> }) => {
			commands.set(name, options);
		},
		getSessionName: () => sessionName,
		setSessionName: (name: string) => {
			set.push(name);
			sessionName = name;
		},
	};
	const emit = async (event: string, payload: unknown, ctx: FakeCtx) => {
		let last: unknown;
		for (const handler of handlers.get(event) ?? []) last = await handler(payload, ctx);
		return last;
	};
	return {
		pi: pi as unknown as ExtensionAPI,
		registrations,
		handlers,
		commands,
		emit,
		session: {
			get name() {
				return sessionName;
			},
			/** Rename behind the extension, the way `/name` would. */
			setName(name: string | undefined) {
				sessionName = name;
			},
			set,
		},
	};
}

/** A generator result that says the model answered with `title`. */
const titled = (title: string): TitleReply => ({ title, problem: undefined });

/** A captured agent request body, the shape `before_provider_request` carries. */
function capturedBody(content: string) {
	return {
		model: "qwen",
		messages: [
			{ role: "system", content: "pi" },
			{ role: "user", content },
		],
		stream: true,
	};
}

function makeSseResponse(sseText: string): Response {
	const encoder = new TextEncoder();
	const body = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(encoder.encode(sseText));
			controller.close();
		},
	});
	return new Response(body, {
		status: 200,
		headers: { "content-type": "text/event-stream" },
	});
}

/**
 * Build an SSE chunk. `prompt_progress` is a top-level field (llama.cpp emits
 * it at the chunk root, not inside `choices`), matching pi-llama-cpp-stats.
 */
function chunk(
	delta: Record<string, unknown>,
	promptProgress?: Record<string, unknown>,
	finishReason: string | null = null,
): string {
	const body: Record<string, unknown> = {
		id: "c1",
		object: "chat.completion.chunk",
		created: 1,
		model: "test-model",
		choices: [{ index: 0, delta, finish_reason: finishReason }],
	};
	if (promptProgress) body.prompt_progress = promptProgress;
	return `data: ${JSON.stringify(body)}\n\n`;
}

function makeModel(): Model<"openai-completions"> {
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

function makeContext(): TranscriptContext {
	return {
		messages: [{ role: "user", content: "hi" }],
	} as unknown as TranscriptContext;
}

/**
 * A context the auto-title entry accepts: a host that reports a UI (Pi does that
 * for the TUI and for RPC hosts such as pi web), an idle agent, and a model on a
 * provider this package resolved. No transcript is offered, because nothing in
 * this package reads one: the title comes from the captured request body.
 */
function autoTitleCtx(provider: string): FakeCtx {
	return {
		hasUI: true,
		isIdle: () => true,
		model: { provider },
		modelRegistry: {
			getApiKeyAndHeaders: async () => ({ ok: true, baseUrl: "http://127.0.0.1:9931/v1", apiKey: "sk-test" }),
		},
		ui: { notify: () => {} },
	};
}

/** Let the entry's promise chain run to a settled state. */
async function flush(): Promise<void> {
	for (let i = 0; i < 8; i++) await Promise.resolve();
}

// --- tests -------------------------------------------------------------------

describe("extension entry", () => {
	it("default-exports a factory function", () => {
		expect(typeof entry).toBe("function");
	});

	it("registers a streamSimple overlay on each resolved providerId (0.10.0 layout)", () => {
		const { pi, registrations } = makeFakePi();
		createEntry({
			projectSettings: () => null,
			globalSettings: () => ({
				llamaSettings: {
					servers: [
						{ url: "http://127.0.0.1:8080", id: "local", name: "Local Server" },
						{ url: "http://10.0.0.5:8080", name: "Remote Server" },
					],
				},
			}),
			env: {},
		})(pi);

		// Custom id where configured, prefixed id otherwise.
		expect(registrations.map((r) => r.id)).toEqual([
			"local",
			"llama-server=http://10.0.0.5:8080",
		]);
		for (const r of registrations) {
			// Only the overlay keys: the merge keeps pi-llama-cpp's base config.
			expect(Object.keys(r.config).sort()).toEqual(["api", "streamSimple"]);
			expect(r.config.api).toBe("openai-completions");
			expect(typeof r.config.streamSimple).toBe("function");
		}
	});

	it("keeps the prefixed providerId for legacy llamaServerUrl configs", () => {
		const { pi, registrations } = makeFakePi();
		createEntry({
			projectSettings: () => null,
			globalSettings: () => ({
				llamaServerUrl: "http://global:8080; http://global:8081",
			}),
			env: {},
		})(pi);

		expect(registrations.map((r) => r.id)).toEqual([
			"llama-server=http://global:8080",
			"llama-server=http://global:8081",
		]);
	});

	it("attaches the display on before_agent_start and turn_start so the working message is live for the turn", async () => {
		const sse =
			chunk({}, { total: 100, processed: 0, time_ms: 0 }) +
			chunk({ content: "hi" }) +
			chunk({}, undefined, "stop") +
			"data: [DONE]\n\n";
		// The entry's streamSimple observes chunks through pi-ai's built-in
		// stream, which fetches from `globalThis.fetch`; stub it before the
		// entry runs so the parsed chunks drive the display end to end.
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => makeSseResponse(sse));

		const { pi, registrations, emit } = makeFakePi();
		createEntry({
			projectSettings: () => null,
			globalSettings: () => null,
			env: {},
		})(pi);

		const workingMessages: Array<string | undefined> = [];
		const ctx: FakeCtx = {
			ui: { setWorkingMessage: (message) => workingMessages.push(message) },
			hasUI: true,
		};

		// Both events attach the display (acceptance 4).
		await emit("before_agent_start", {}, ctx);
		await emit("turn_start", {}, ctx);

		// A request on the default-server provider drives progress into the
		// attached working message line.
		const streamSimple = registrations[0].config
			.streamSimple as (
			model: Model<"openai-completions">,
			context: TranscriptContext,
			options?: SimpleStreamOptions,
		) => AssistantMessageEventStream;
		const stream = streamSimple(makeModel(), makeContext(), { apiKey: "sk-test" });
		const result = await stream.result();
		expect(result.stopReason).toBe("stop");
		fetchSpy.mockRestore();

		expect(
			workingMessages.some((m) => typeof m === "string" && m.startsWith("Prefilling...")),
		).toBe(true);
		// The working message is cleared once the stream settles, restoring
		// pi's default text.
		expect(workingMessages.at(-1)).toBeUndefined();
	});

	it("scopes the agent-request edits onto resolved provider ids and passes others through", () => {
		const { pi, handlers } = makeFakePi();
		createEntry({
			projectSettings: () => null,
			globalSettings: () => ({
				llamaSettings: {
					servers: [
						{ url: "http://127.0.0.1:8080", id: "local" },
						{ url: "http://10.0.0.5:8080" },
					],
				},
			}),
			env: {},
		})(pi);

		const handler = handlers.get("before_provider_request")?.[0];
		expect(handler).toBeDefined();

		// A custom-id provider gets the edits on a new payload object. The
		// preserve kwargs keep earlier turns' thinking rendered so the shared
		// prefix survives across turn boundaries (see index.ts);
		// the alias covers both spelling families, unknown keys are ignored.
		const preserve = { preserve_reasoning: true, preserve_thinking: true };
		const customEvent: BeforeProviderRequestEvent = {
			type: "before_provider_request",
			payload: { messages: [] },
		};
		const result = handler!(customEvent, { model: { provider: "local" } });
		expect(result).toEqual({ messages: [], return_progress: true, chat_template_kwargs: preserve });
		// The original payload is not mutated.
		expect(customEvent.payload).toEqual({ messages: [] });

		// A prefixed provider of the same configured server gets it too.
		const prefixedEvent: BeforeProviderRequestEvent = {
			type: "before_provider_request",
			payload: { messages: [] },
		};
		expect(
			handler!(prefixedEvent, { model: { provider: "llama-server=http://10.0.0.5:8080" } }),
		).toEqual({ messages: [], return_progress: true, chat_template_kwargs: preserve });

		// A `chat_template_kwargs` another extension set (pi-llama-cpp turns
		// thinking off this way) is merged into, not replaced.
		const offEvent: BeforeProviderRequestEvent = {
			type: "before_provider_request",
			payload: { messages: [], chat_template_kwargs: { enable_thinking: false } },
		};
		expect(handler!(offEvent, { model: { provider: "local" } })).toEqual({
			messages: [],
			return_progress: true,
			chat_template_kwargs: { enable_thinking: false, ...preserve },
		});

		// Non-llama requests pass through unchanged (identity), including
		// ids that merely contain "llama-server=" or resemble a resolved id.
		const foreignEvent: BeforeProviderRequestEvent = {
			type: "before_provider_request",
			payload: { messages: [] },
		};
		expect(handler!(foreignEvent, { model: { provider: "anthropic" } })).toBe(
			foreignEvent.payload,
		);
		expect(
			handler!(foreignEvent, { model: { provider: "x-llama-server=http://10.0.0.5:8080" } }),
		).toBe(foreignEvent.payload);
		expect(handler!(foreignEvent, { model: { provider: "remotex" } })).toBe(
			foreignEvent.payload,
		);

		// A missing model passes through unchanged.
		expect(handler!(foreignEvent, { model: undefined })).toBe(foreignEvent.payload);
	});

	it("auto-titles a llama.cpp session through the composed entry", async () => {
		const requested: Array<{ provider: string; conversation: unknown }> = [];
		const { pi, emit, session } = makeFakePi();
		createEntry({
			projectSettings: () => null,
			globalSettings: () => ({ llamaSettings: { servers: [{ url: "http://127.0.0.1:9931", id: "local" }] } }),
			env: {},
			isEnabled: () => true,
			generate: async (request) => {
				requested.push({
					provider: request.model.provider,
					conversation: request.conversation.chat_template_kwargs,
				});
				return titled("Rename sessions");
			},
		})(pi);

		// A turn has to have run for there to be a conversation to describe.
		await emit(
			"before_provider_request",
			{ type: "before_provider_request", payload: capturedBody("rename sessions") },
			{ model: { provider: "local" } },
		);
		await emit("agent_settled", { aborted: false }, autoTitleCtx("local"));
		await flush();

		expect(requested.map((r) => r.provider)).toEqual(["local"]);
		// The replay carries the template kwargs the agent request sent, so it
		// renders exactly as the server evaluated the conversation.
		expect(requested[0].conversation).toEqual({ preserve_reasoning: true, preserve_thinking: true });
		expect(session.set).toEqual(["Rename sessions"]);
	});

	it("will not name a session that has no captured request", async () => {
		const requested: string[] = [];
		const notices: Array<{ message: string }> = [];
		const { pi, emit, session } = makeFakePi();
		createEntry({
			projectSettings: () => null,
			globalSettings: () => ({ llamaSettings: { servers: [{ url: "http://127.0.0.1:9931", id: "local" }] } }),
			env: {},
			isEnabled: () => true,
			generate: async (request) => {
				requested.push(request.model.provider);
				return titled("Should not happen");
			},
		})(pi);

		// A resumed session, settled, with nothing replayed yet. Writing a prompt from
		// scratch would evict the session's cache, so this must be a refusal.
		const ctx = {
			...autoTitleCtx("local"),
			ui: { notify: (message: string) => notices.push({ message }) },
		};
		await emit("agent_settled", { aborted: false }, ctx);
		await flush();

		expect(requested).toEqual([]);
		expect(session.set).toEqual([]);
		expect(notices[0]?.message).toContain("no request to replay");
	});

	it("does not auto-title a session on a provider outside the resolved set", async () => {
		const requested: string[] = [];
		const { pi, emit, session } = makeFakePi();
		createEntry({
			projectSettings: () => null,
			globalSettings: () => ({ llamaSettings: { servers: [{ url: "http://127.0.0.1:9931", id: "local" }] } }),
			env: {},
			isEnabled: () => true,
			generate: async (request) => {
				requested.push(request.model.provider);
				return titled("Should not happen");
			},
		})(pi);

		await emit("agent_settled", { aborted: false }, autoTitleCtx("anthropic"));
		await flush();

		expect(requested).toEqual([]);
		expect(session.set).toEqual([]);
	});

	it("registers /auto-title and makes the toggle stop the requests", async () => {
		const requested: string[] = [];
		const notices: Array<{ message: string; type?: string }> = [];
		let enabled = true;
		const saved: boolean[] = [];
		const { pi, emit, commands, session } = makeFakePi();
		createEntry({
			projectSettings: () => null,
			globalSettings: () => ({ llamaSettings: { servers: [{ url: "http://127.0.0.1:9931", id: "local" }] } }),
			env: {},
			isEnabled: () => enabled,
			saveEnabled: (value) => {
				saved.push(value);
				enabled = value;
			},
			generate: async (request) => {
				requested.push(request.model.provider);
				return titled("Rename sessions");
			},
		})(pi);

		expect(commands.has("auto-title")).toBe(true);

		await commands.get("auto-title")!.handler("off", {
			ui: { notify: (message: string, type?: string) => notices.push({ message, type }) },
		});
		expect(saved).toEqual([false]);

		await emit("agent_settled", { aborted: false }, autoTitleCtx("local"));
		await flush();
		expect(requested).toEqual([]);

		await emit("agent_settled", { aborted: false }, autoTitleCtx("local"));
		await flush();
		expect(session.set).toEqual([]);
	});

	it("replays the agent's own request body, and drops it when the session changes", async () => {
		const seen: Array<Record<string, unknown> | undefined> = [];
		const { pi, emit, session } = makeFakePi();
		createEntry({
			projectSettings: () => null,
			globalSettings: () => ({ llamaSettings: { servers: [{ url: "http://127.0.0.1:9931", id: "local" }] } }),
			env: {},
			isEnabled: () => true,
			generate: async (request) => {
				seen.push(request.conversation);
				return titled("Rename sessions");
			},
		})(pi);

		const captured = await emit(
			"before_provider_request",
			{ type: "before_provider_request", payload: capturedBody("rename sessions") },
			{ model: { provider: "local" } },
		);
		// The same handler still scopes `return_progress`.
		expect(captured).toMatchObject({ return_progress: true });

		await emit("agent_settled", { aborted: false }, autoTitleCtx("local"));
		await flush();
		expect(seen[0]).toMatchObject({ model: "qwen" });
		expect((seen[0] as { messages: unknown[] }).messages).toHaveLength(2);
		expect(session.set).toEqual(["Rename sessions"]);

		// `/new`: fresh session, and nothing left to replay. Titling from a body that
		// belonged to the previous session would describe a conversation the user no
		// longer has, so the entry asks for nothing.
		await emit("session_start", { reason: "new" }, autoTitleCtx("local"));
		session.setName(undefined);
		await emit("agent_settled", { aborted: false }, autoTitleCtx("local"));
		await flush();
		expect(seen).toHaveLength(1);
		expect(session.set).toEqual(["Rename sessions"]);
	});

	/**
	 * Each of these replaces the conversation, so the body captured before it describes
	 * a session the user no longer has, and replaying it evicts the prefix the session
	 * now runs on. `/new` is covered above, next to the `return_progress` scoping.
	 */
	const STALE_AFTER: Array<{
		label: string;
		event: string;
		payload: Record<string, unknown>;
		why: string;
	}> = [
		{
			label: "rewinds the session tree",
			event: "session_tree",
			payload: {},
			why: "a rewind leaves the branch the body belonged to, and replaying it evicts the prefix the branch the user moved to depends on",
		},
		{
			label: "changes model",
			event: "model_select",
			payload: { model: { id: "other", provider: "local" }, previousModel: undefined, source: "set" },
			why: "`/model` changes the model without changing the conversation, and the captured body still names the model the user left. That id goes to the server: on a one-model router the answer is loading the model the session no longer uses and evicting the one it does",
		},
		{
			label: "compacts",
			event: "session_compact",
			payload: { compactionEntry: {}, fromExtension: false, reason: "threshold", willRetry: false },
			why: "compaction rewrites the branch, and the body from before it evicts exactly the post-compaction prefix the session now runs on",
		},
	];

	for (const { label, event, payload } of STALE_AFTER) {
		it(`drops the captured body when the session ${label}`, async () => {
			const seen: Array<Record<string, unknown> | undefined> = [];
			const { pi, emit, session } = makeFakePi();
			createEntry({
				projectSettings: () => null,
				globalSettings: () => ({ llamaSettings: { servers: [{ url: "http://127.0.0.1:9931", id: "local" }] } }),
				env: {},
				isEnabled: () => true,
				generate: async (request) => {
					seen.push(request.conversation);
					return titled("Rename sessions");
				},
			})(pi);

			await emit(
				"before_provider_request",
				{ type: "before_provider_request", payload: capturedBody("a turn worth titling from") },
				{ model: { provider: "local" } },
			);
			await emit("agent_settled", { aborted: false }, autoTitleCtx("local"));
			await flush();
			expect(seen).toHaveLength(1);

			// Every case above says why this body is stale. The next settled turn has to
			// ask for nothing, rather than title from a conversation the user no longer has.
			await emit(event, { type: event, ...payload }, autoTitleCtx("local"));
			await emit("agent_settled", { aborted: false }, autoTitleCtx("local"));
			await flush();

			expect(seen).toHaveLength(1);
			expect(session.set).toEqual(["Rename sessions"]);
		});
	}

	it("persists the toggle to the settings file when no storage is injected", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pilce-entry-"));
		try {
			const { pi, commands } = makeFakePi();
			const notify = vi.fn();
			createEntry({
				projectSettings: () => null,
				globalSettings: () => null,
				env: {},
				agentDir: () => dir,
			})(pi);

			await commands.get("auto-title")!.handler("off", { ui: { notify } });
			expect(readAutoTitle(settingsPath(dir))).toBe(false);

			await commands.get("auto-title")!.handler("on", { ui: { notify } });
			expect(readAutoTitle(settingsPath(dir))).toBe(true);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("runs the default entry against a capturing pi without throwing", () => {
		const { pi, registrations, handlers, commands } = makeFakePi();
		entry(pi);
		// Whatever the machine's settings are, the cascade resolves to at
		// least the default server.
		expect(registrations.length).toBeGreaterThanOrEqual(1);
		expect(handlers.has("before_agent_start")).toBe(true);
		expect(handlers.has("turn_start")).toBe(true);
		expect(handlers.has("agent_settled")).toBe(true);
		expect(commands.has("auto-title")).toBe(true);
	});
});
