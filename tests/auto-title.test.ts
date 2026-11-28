import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	createAutoTitleEntry,
	generateTitleWithModel,
	type TitleGenerator,
	type TitleRequest,
} from "../src/auto-title";
import type { ChatBody } from "../src/title-request";
import { TITLE_MAX_LAUNCHES, TITLE_TIMEOUT_MS } from "../src/title";

// --- harness -----------------------------------------------------------------

type AnyHandler = (event: any, ctx: any) => unknown;

interface HarnessOptions {
	/** Start the session with a name, as if the user or a fork brought one. */
	name?: string;
	/** Model provider the session is on. */
	provider?: string;
	/** Toggle state as read from settings. */
	enabled?: boolean;
	/** `sessionManager.getBranch()` entries. */
	entries?: unknown[];
	/** The captured agent request body the title request should continue. */
	conversation?: ChatBody;
	/** Whether the registry can produce an endpoint for the model. */
	endpoint?: boolean;
	/** Fail this many `sessionManager.getBranch()` calls, as an unreadable transcript would. */
	branchErrorReads?: number;
	/**
	 * Credentials as the registry returns them. Omitting `baseUrl` makes
	 * `resolveEndpoint` fall back to the model's own, and a `null` header value is
	 * the credential store asking for that header to be dropped.
	 */
	auth?: { baseUrl?: string; apiKey?: string; headers?: Record<string, string | null> };
	/** Model call (default: resolves `"Qwen3 setup"`). */
	generate?: TitleGenerator;
}

const DEFAULT_ENTRIES = [
	{ type: "message", message: { role: "user", content: "rename sessions", timestamp: 0 } },
	{ type: "message", message: { role: "assistant", content: [{ type: "text", text: "Sure." }] } },
	{ type: "custom", customType: "other", data: {} },
];

function makeHarness(options: HarnessOptions = {}) {
	const calls: TitleRequest[] = [];
	let generator: TitleGenerator = options.generate ?? (async () => "Qwen3 setup");
	const recordingGenerator: TitleGenerator = async (request) => {
		calls.push(request);
		return generator(request);
	};

	let sessionName = options.name;
	let branchReads = 0;
	const written: string[] = [];
	const notices: Array<{ message: string; type?: string }> = [];
	const handlers = new Map<string, AnyHandler[]>();
	const commands = new Map<
		string,
		{
			description?: string;
			getArgumentCompletions?: (prefix: string) => Array<{ value: string; label: string }> | null;
			handler: (args: string, ctx: any) => Promise<void>;
		}
	>();

	// `hasUI` is the flag auto-title reads. Pi's mode string is deliberately absent:
	// nothing consults it any more, and a fake that carried one would let a test
	// appear to cover a host while asserting nothing.
	const ctx = {
		hasUI: true,
		isIdle: () => true,
		model: { id: "qwen3", provider: options.provider ?? "local", baseUrl: "http://127.0.0.1:9931/v1" },
		modelRegistry: {
			getApiKeyAndHeaders: async () =>
				options.endpoint === false
					? { ok: false as const, error: "Provider is not configured" }
					: {
							ok: true as const,
							...(options.auth ?? { apiKey: "sk-test", baseUrl: "http://127.0.0.1:9931/v1" }),
						},
		},
		sessionManager: {
			getBranch: () => {
				branchReads += 1;
				if (branchReads <= (options.branchErrorReads ?? 0)) throw new Error("unknown entry shape");
				return options.entries ?? DEFAULT_ENTRIES;
			},
		},
		ui: {
			notify: (message: string, type?: string) => {
				notices.push({ message, type });
			},
		},
	};

	const pi = {
		on(event: string, handler: AnyHandler) {
			handlers.set(event, [...(handlers.get(event) ?? []), handler]);
		},
		registerCommand(
			name: string,
			options: {
				description?: string;
				getArgumentCompletions?: (prefix: string) => Array<{ value: string; label: string }> | null;
				handler: (args: string, ctx: any) => Promise<void>;
			},
		) {
			commands.set(name, options);
		},
		getSessionName: () => sessionName,
		setSessionName(name: string) {
			written.push(name);
			sessionName = name;
		},
	};

	// A settings file the test can see through: reads come from `enabled`,
	// writes are recorded and applied, so `/auto-title` needs no real file.
	let enabled = options.enabled ?? true;
	const saved: boolean[] = [];
	createAutoTitleEntry({
		providerIds: () => new Set(["local", "llama-server=http://127.0.0.1:9931"]),
		conversation: () => options.conversation,
		isEnabled: () => enabled,
		saveEnabled: (value) => {
			saved.push(value);
			enabled = value;
		},
		generate: recordingGenerator,
	})(pi as unknown as ExtensionAPI);

	/** Let queued microtasks and the entry's promise chain run. */
	const flush = async () => {
		for (let i = 0; i < 8; i++) await Promise.resolve();
	};

	return {
		ctx,
		calls,
		written,
		notices,
		saved,
		get sessionName() {
			return sessionName;
		},
		/** Rename behind the extension's back, the way `/name` would. */
		setName(name: string | undefined) {
			sessionName = name;
		},
		/** Swap the model call partway through a test, for a launch that starts later. */
		setGenerate(next: TitleGenerator) {
			generator = next;
		},
		async dispatch(event: string, payload: unknown = {}) {
			for (const handler of handlers.get(event) ?? []) await handler(payload, ctx);
		},
		async command(args: string) {
			await commands.get("auto-title")!.handler(args, ctx);
		},
		/** Subcommand completions the TUI would show for the argument typed so far. */
		completions(argsPrefix: string) {
			return commands.get("auto-title")?.getArgumentCompletions?.(argsPrefix);
		},
		commandCount: () => commands.size,
		hasCommand: (name: string) => commands.has(name),
		flush,
	};
}

/** A generator whose result the test releases by hand. */
function deferred() {
	let resolve!: (title: string) => void;
	let reject!: (error: Error) => void;
	const promise = new Promise<string>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

// --- tests -------------------------------------------------------------------

describe("auto-title", () => {
	it("titles a session once, after the first settled turn", async () => {
		const h = makeHarness();

		await h.dispatch("agent_settled", { aborted: false });
		await h.flush();

		expect(h.calls).toHaveLength(1);
		expect(h.written).toEqual(["Qwen3 setup"]);
		expect(h.sessionName).toBe("Qwen3 setup");

		// A second settled turn must not ask again.
		await h.dispatch("agent_settled", { aborted: false });
		await h.flush();
		expect(h.calls).toHaveLength(1);
		expect(h.written).toHaveLength(1);
	});

	it("hands the generator the first prompt and the first answer", async () => {
		const h = makeHarness();
		await h.dispatch("agent_settled", {});
		await h.flush();

		expect(h.calls[0].turns).toEqual({ prompt: "rename sessions", answer: "Sure." });
		expect(h.calls[0].model).toMatchObject({ provider: "local" });
		expect(h.calls[0].signal).toBeInstanceOf(AbortSignal);
	});

	it("reads a fresh session's transcript from the session manager, not an event", async () => {
		const h = makeHarness({
			entries: [
				{ type: "message", message: { role: "user", content: "why is prefill slow", timestamp: 0 } },
			],
		});
		await h.dispatch("agent_settled", {});
		await h.flush();
		expect(h.calls[0].turns.prompt).toBe("why is prefill slow");
		expect(h.calls[0].turns.answer).toBe("");
	});

	it("stays silent when the toggle is off", async () => {
		const h = makeHarness({ enabled: false });
		await h.dispatch("agent_settled", {});
		await h.flush();
		expect(h.calls).toEqual([]);
		expect(h.written).toEqual([]);
	});

	it("ignores a session on a provider this package does not own", async () => {
		const h = makeHarness({ provider: "anthropic" });
		await h.dispatch("agent_settled", {});
		await h.flush();
		expect(h.calls).toEqual([]);
	});

	it("never renames a session that already has a name", async () => {
		const h = makeHarness({ name: "My hand-written name" });
		await h.dispatch("agent_settled", {});
		await h.flush();
		expect(h.calls).toEqual([]);
		expect(h.written).toEqual([]);

		// And it does not keep checking either: the name marks the session taken.
		await h.dispatch("agent_settled", {});
		await h.flush();
		expect(h.calls).toEqual([]);
	});

	it("leaves a host without a UI alone, and skips a busy agent", async () => {
		// `hasUI` is the whole gate. Pi sets it for the TUI and for RPC hosts such as
		// pi web, which the old `ctx.mode === "tui"` check left untitled, and not for
		// `pi --print` or `--mode json`.
		const scripted = makeHarness();
		scripted.ctx.hasUI = false;
		await scripted.dispatch("agent_settled", {});
		await scripted.flush();
		expect(scripted.calls).toEqual([]);

		const busy = makeHarness();
		busy.ctx.isIdle = () => false;
		await busy.dispatch("agent_settled", {});
		await busy.flush();
		expect(busy.calls).toEqual([]);
	});

	it("skips a turn that ended because the user aborted it", async () => {
		const h = makeHarness();
		await h.dispatch("agent_settled", { aborted: true });
		await h.flush();
		expect(h.calls).toEqual([]);
	});

	it("does not ask when the transcript has no prompt yet", async () => {
		const h = makeHarness({ entries: [] });
		await h.dispatch("agent_settled", {});
		await h.flush();
		expect(h.calls).toEqual([]);
	});

	it("keeps a name the user chose while the request was in flight", async () => {
		const pending = deferred();
		const h = makeHarness({
			generate: () => pending.promise,
		});

		await h.dispatch("agent_settled", {});
		expect(h.calls).toHaveLength(1);

		// The user names the session, then our reply arrives too late.
		h.setName("What I called it");
		pending.resolve("Qwen3 setup");
		await h.flush();

		expect(h.written).toEqual([]);
		expect(h.sessionName).toBe("What I called it");
	});

	it("gives up for good when the user renames the session mid-request", async () => {
		const pending = deferred();
		const h = makeHarness({ generate: () => pending.promise });

		await h.dispatch("agent_settled", {});
		await h.dispatch("session_info_changed", { name: "What I called it" });
		pending.resolve("Qwen3 setup");
		await h.flush();

		expect(h.written).toEqual([]);

		await h.dispatch("agent_settled", {});
		await h.flush();
		expect(h.calls).toHaveLength(1);
	});

	it("lets a new turn cancel the request and keeps the retry budget", async () => {
		const first = deferred();
		const h = makeHarness({ generate: () => first.promise });

		await h.dispatch("agent_settled", {});
		expect(h.calls).toHaveLength(1);

		// The user starts working again: background work is abandoned, and the
		// abandoned launch is returned to the budget.
		await h.dispatch("turn_start", {});
		first.resolve("Stale title");
		await h.flush();
		expect(h.written).toEqual([]);

		await h.dispatch("agent_settled", {});
		expect(h.calls).toHaveLength(2);
	});

	it("caps launches after a reply that is unusable and warns once", async () => {
		const h = makeHarness({ generate: async () => "" });
		for (let i = 0; i < TITLE_MAX_LAUNCHES + 2; i++) {
			await h.dispatch("agent_settled", {});
			await h.flush();
		}

		expect(h.calls).toHaveLength(TITLE_MAX_LAUNCHES);
		expect(h.written).toEqual([]);
		const warnings = h.notices.filter((n) => n.type === "warning");
		expect(warnings).toHaveLength(1);
		expect(warnings[0].message).toContain("did not return a usable title");
		expect(warnings[0].message).toContain("/auto-title off");
	});

	it("caps launches after errors and reports the failure once", async () => {
		const h = makeHarness({
			generate: async () => {
				throw new Error("connect ECONNREFUSED 127.0.0.1:9931");
			},
		});
		for (let i = 0; i < TITLE_MAX_LAUNCHES + 2; i++) {
			await h.dispatch("agent_settled", {});
			await h.flush();
		}

		expect(h.calls).toHaveLength(TITLE_MAX_LAUNCHES);
		const warnings = h.notices.filter((n) => n.type === "warning");
		expect(warnings).toHaveLength(1);
		expect(warnings[0].message).toContain("ECONNREFUSED");
	});

	it("warns when the request outlives its deadline", async () => {
		vi.useFakeTimers();
		const h = makeHarness({
			generate: ({ signal }) =>
				new Promise<string>((_resolve, reject) => {
					signal.addEventListener("abort", () => reject(new Error("aborted")));
				}),
		});

		await h.dispatch("agent_settled", {});
		await vi.advanceTimersByTimeAsync(TITLE_TIMEOUT_MS);
		await h.flush();

		const warnings = h.notices.filter((n) => n.type === "warning");
		expect(warnings).toHaveLength(1);
		expect(warnings[0].message).toContain("timed out");
	});

	it("starts over for a new session", async () => {
		const h = makeHarness();
		await h.dispatch("agent_settled", {});
		await h.flush();
		expect(h.written).toEqual(["Qwen3 setup"]);

		// `/new`: fresh session, fresh budget, no name yet.
		await h.dispatch("session_start", { reason: "new" });
		h.setName(undefined);
		await h.dispatch("agent_settled", {});
		await h.flush();

		expect(h.calls).toHaveLength(2);
		expect(h.written).toEqual(["Qwen3 setup", "Qwen3 setup"]);
	});

	it("does not carry the previous session's reply into a new session", async () => {
		const pending = deferred();
		const h = makeHarness({ generate: () => pending.promise });

		await h.dispatch("agent_settled", {});
		expect(h.calls).toHaveLength(1);

		// The user switches sessions while the title is on its way. A reply that had
		// already come back belongs to the session being left, not the one landed in.
		await h.dispatch("session_start", { reason: "resume" });
		h.setName(undefined);
		pending.resolve("Title From The Previous Session");
		await h.flush();

		expect(h.written).toEqual([]);
		expect(h.sessionName).toBeUndefined();
	});

	it("does not warn in a new session about the previous session's failure", async () => {
		const pending = deferred();
		const h = makeHarness({ generate: () => pending.promise });

		await h.dispatch("agent_settled", {});
		await h.dispatch("session_start", { reason: "resume" });

		pending.reject(new Error("socket hang up"));
		await h.flush();

		expect(h.notices.filter((n) => n.type === "warning")).toEqual([]);
	});

	it("sends the title request straight to the provider endpoint", async () => {
		const requested: string[] = [];
		vi.stubGlobal("fetch", async (url: string | URL) => {
			requested.push(String(url));
			return new Response(JSON.stringify({ choices: [{ message: { content: "Rename sessions" } }] }));
		});

		const h = makeHarness({ generate: generateTitleWithModel });
		await h.dispatch("agent_settled", {});
		await h.flush();

		// One request, to the provider's own chat endpoint. It must not go back
		// through this package's provider overlay, which is what would put a title
		// request on the working message line a real turn owns.
		expect(requested).toEqual(["http://127.0.0.1:9931/v1/chat/completions"]);
		expect(h.written).toEqual(["Rename sessions"]);
	});

	it("titles from the captured body even when the transcript reads empty", async () => {
		const h = makeHarness({
			conversation: { model: "qwen3", messages: [{ role: "user", content: "rename sessions" }] },
			entries: [],
		});

		await h.dispatch("agent_settled", {});
		await h.flush();

		// The replay path describes the session by itself, so an unreadable or empty
		// branch must not hold it back.
		expect(h.calls).toHaveLength(1);
		expect(h.written).toEqual(["Qwen3 setup"]);
	});

	it("warns once when the transcript cannot be read at all", async () => {
		const h = makeHarness({ branchErrorReads: 4 });
		for (let i = 0; i < 4; i++) {
			await h.dispatch("agent_settled", {});
			await h.flush();
		}

		expect(h.calls).toEqual([]);
		const warnings = h.notices.filter((n) => n.type === "warning");
		expect(warnings).toHaveLength(1);
		expect(warnings[0].message).toContain("could not read the session transcript");
	});

	it("still reports a different failure after one kind has warned", async () => {
		// The first settle cannot read the transcript; the second can, and the server
		// is unreachable. The first warning must not spend the session's only slot,
		// because the second one is the message a user can act on.
		const h = makeHarness({
			branchErrorReads: 1,
			generate: async () => {
				throw new Error("connect ECONNREFUSED 127.0.0.1:9931");
			},
		});

		await h.dispatch("agent_settled", {});
		await h.flush();
		expect(h.calls).toEqual([]);

		await h.dispatch("agent_settled", {});
		await h.flush();

		const warnings = h.notices.filter((n) => n.type === "warning").map((n) => n.message);
		expect(warnings).toHaveLength(2);
		expect(warnings[0]).toContain("could not read the session transcript");
		expect(warnings[1]).toContain("ECONNREFUSED");
	});

	it("titles a session that already settled when the toggle comes back on", async () => {
		const h = makeHarness({ enabled: false });

		await h.dispatch("agent_settled", {});
		await h.flush();
		expect(h.calls).toEqual([]);

		// The user turns it on and expects a name now, not on some next turn.
		await h.command("on");
		await h.flush();

		expect(h.calls).toHaveLength(1);
		expect(h.written).toEqual(["Qwen3 setup"]);
	});

	it("stops titling when the toggle flips off, and resumes when it flips back on", async () => {
		const h = makeHarness();

		await h.command("off");
		expect(h.saved).toEqual([false]);

		await h.dispatch("agent_settled", {});
		await h.flush();
		expect(h.calls).toEqual([]);
		expect(h.written).toEqual([]);

		await h.command("on");
		expect(h.saved).toEqual([false, true]);

		await h.dispatch("agent_settled", {});
		await h.flush();
		expect(h.calls).toHaveLength(1);
		expect(h.written).toEqual(["Qwen3 setup"]);
	});

	it("continues the captured conversation, on the provider's own endpoint", async () => {
		const conversation = {
			model: "qwen3",
			messages: [
				{ role: "system", content: "pi" },
				{ role: "user", content: "rename sessions" },
			],
			tools: [],
		};
		const h = makeHarness({
			conversation,
			entries: [
				...DEFAULT_ENTRIES,
				{ type: "message", message: { role: "assistant", content: [{ type: "text", text: "Final answer here." }] } },
			],
		});

		await h.dispatch("agent_settled", {});
		await h.flush();

		expect(h.calls[0].conversation).toEqual(conversation);
		expect(h.calls[0].endpoint.url).toBe("http://127.0.0.1:9931/v1/chat/completions");
		expect(h.calls[0].endpoint.headers.authorization).toBe("Bearer sk-test");
	});

	it("drops a header the credential store asks to remove", async () => {
		const h = makeHarness({
			auth: {
				baseUrl: "http://127.0.0.1:9931/v1",
				headers: { "x-api-key": null, authorization: "Bearer from-store" },
			},
		});

		await h.dispatch("agent_settled", {});
		await h.flush();

		// A `null` header means the store wants it gone, not sent with no value.
		expect(h.calls[0].endpoint.headers).toEqual({ authorization: "Bearer from-store" });
	});

	it("falls back to the model's own base url when the registry gives none", async () => {
		const h = makeHarness({ auth: { apiKey: "sk-test" } });

		await h.dispatch("agent_settled", {});
		await h.flush();

		expect(h.calls[0].endpoint.url).toBe("http://127.0.0.1:9931/v1/chat/completions");
	});

	it("warns when the provider has no endpoint or credential", async () => {
		const h = makeHarness({ endpoint: false });
		await h.dispatch("agent_settled", {});
		await h.flush();

		expect(h.calls).toEqual([]);
		expect(h.written).toEqual([]);
		const warnings = h.notices.filter((n) => n.type === "warning");
		expect(warnings).toHaveLength(1);
		expect(warnings[0].message).toContain("no endpoint or credential");
	});

	it("answers /auto-title status and rejects an unknown argument", async () => {
		const h = makeHarness();
		expect(h.hasCommand("auto-title")).toBe(true);

		await h.command("status");
		expect(h.notices.at(-1)?.message).toContain("Auto-title is on");

		await h.command("nonsense");
		expect(h.notices.at(-1)?.message).toContain("Usage: /auto-title");
		expect(h.notices.at(-1)?.message).toContain("now");
	});

	it("offers the subcommands as argument completions", () => {
		const h = makeHarness();
		expect(h.completions("")?.map((i) => i.value)).toEqual(["on", "off", "status", "now"]);
		expect(h.completions("no")?.map((i) => i.value)).toEqual(["now"]);
		expect(h.completions("nope")).toBeNull();
	});
});

// --- /auto-title now -------------------------------------------------------

describe("auto-title now", () => {
	/** A captured body, because the manual path is replay-only and refuses without one. */
	const CONVERSATION: ChatBody = {
		model: "qwen3",
		messages: [
			{ role: "system", content: "pi" },
			{ role: "user", content: "rename sessions" },
		],
	};

	/** Harness defaults for a session a manual request can actually relabel. */
	function manualHarness(options: HarnessOptions = {}) {
		return makeHarness({ conversation: CONVERSATION, ...options });
	}

	it("names a session that has no name", async () => {
		const h = manualHarness();

		await h.command("now");
		await h.flush();

		expect(h.calls).toHaveLength(1);
		expect(h.written).toEqual(["Qwen3 setup"]);
		expect(h.notices.at(-1)?.message).toContain("Qwen3 setup");
	});

	it("relabels a session that already has a name, and shows the old one", async () => {
		const h = manualHarness({ name: "Paris Capital" });

		await h.command("now");
		await h.flush();

		expect(h.calls).toHaveLength(1);
		expect(h.written).toEqual(["Qwen3 setup"]);
		// The old label is printed so a user who liked it can type it straight back.
		const notice = h.notices.at(-1)!.message;
		expect(notice).toContain("Paris Capital");
		expect(notice).toContain("Qwen3 setup");
	});

	it("asks again after an automatic title already landed", async () => {
		const h = manualHarness();
		await h.dispatch("agent_settled", {});
		await h.flush();
		expect(h.written).toEqual(["Qwen3 setup"]);

		await h.command("now");
		await h.flush();

		expect(h.calls).toHaveLength(2);
		expect(h.written).toEqual(["Qwen3 setup", "Qwen3 setup"]);
	});

	it("asks anyway when the session is marked manual", async () => {
		// A resumed session is marked manual before anything runs, because Pi records
		// names with no author. Relabelling those sessions is the point of the command.
		const h = manualHarness({ name: "Old hand-written name" });
		await h.dispatch("session_info_changed", { name: "Old hand-written name" });

		await h.command("now");
		await h.flush();

		expect(h.calls).toHaveLength(1);
		expect(h.written).toEqual(["Qwen3 setup"]);
	});

	it("works with the toggle off", async () => {
		const h = manualHarness({ enabled: false });

		await h.command("now");
		await h.flush();

		expect(h.calls).toHaveLength(1);
		expect(h.written).toEqual(["Qwen3 setup"]);
	});

	it("refuses while the agent is busy, and asks for nothing", async () => {
		const h = manualHarness();
		h.ctx.isIdle = () => false;

		await h.command("now");
		await h.flush();

		expect(h.calls).toEqual([]);
		expect(h.written).toEqual([]);
		const refusal = h.notices;
		expect(refusal).toHaveLength(1);
		expect(refusal[0].message).toContain("busy");
		expect(refusal[0].type).toBe("info");
	});

	it("asks after the automatic path spent its whole launch budget", async () => {
		// TITLE_MAX_LAUNCHES stops a loop this package starts itself. A request the
		// user typed is not that loop.
		const h = manualHarness({ generate: async () => "" });
		for (let i = 0; i < TITLE_MAX_LAUNCHES; i++) {
			await h.dispatch("agent_settled", {});
			await h.flush();
		}
		expect(h.calls).toHaveLength(TITLE_MAX_LAUNCHES);

		await h.command("now");
		await h.flush();

		expect(h.calls).toHaveLength(TITLE_MAX_LAUNCHES + 1);
	});

	it("never runs two title requests at once", async () => {
		const pending = deferred();
		const h = manualHarness({ generate: () => pending.promise });

		await h.command("now");
		await h.command("now");
		await h.flush();

		expect(h.calls).toHaveLength(1);
		expect(h.notices.at(-1)?.message).toContain("already running");
	});

	it("says so when the session is not on a llama.cpp server", async () => {
		const h = manualHarness({ provider: "anthropic" });

		await h.command("now");
		await h.flush();

		expect(h.calls).toEqual([]);
		// Not silence, which is the correct answer for the automatic path and a bad one
		// for a command: the user typed something and should hear back.
		expect(h.notices).toHaveLength(1);
		expect(h.notices[0].message).toContain("anthropic");
		expect(h.notices[0].type).toBe("warning");
	});

	it("refuses without a captured body, and spends no budget doing it", async () => {
		// A resumed session has no capture yet. The fallback body would evict the
		// session's cache and describe only its first turn, so the honest answer is a
		// refusal, and it must not eat one of the automatic path's attempts.
		const h = makeHarness();

		await h.command("now");
		await h.flush();

		expect(h.calls).toEqual([]);
		expect(h.written).toEqual([]);
		expect(h.notices).toHaveLength(1);
		expect(h.notices[0].type).toBe("warning");
		// A refusal that does not say what to do about it is a dead end.
		expect(h.notices[0].message).toContain("/auto-title now");

		await h.dispatch("agent_settled", {});
		await h.flush();
		expect(h.calls).toHaveLength(1);
	});

	it("reports a manual failure every time, without the stop-trying tail", async () => {
		const h = manualHarness({
			generate: async () => {
				throw new Error("connect ECONNREFUSED 127.0.0.1:9931");
			},
		});

		await h.command("now");
		await h.flush();
		await h.command("now");
		await h.flush();

		const failures = h.notices.filter((n) => n.type === "error");
		expect(failures).toHaveLength(2);
		expect(failures[0].message).toContain("ECONNREFUSED");
		expect(failures[1].message).toContain("ECONNREFUSED");
		// A request the user asked for is not something to "stop trying" about, and
		// `warn`'s once-per-kind budget must not swallow the second report.
		expect(h.notices.every((n) => !n.message.includes("/auto-title off"))).toBe(true);
	});

	it("names nothing when the reply arrives after the session switched", async () => {
		const pending = deferred();
		const h = manualHarness({ generate: () => pending.promise });

		await h.command("now");
		await h.dispatch("session_start", { reason: "resume" });
		h.setName(undefined);
		pending.resolve("Title From The Previous Session");
		await h.flush();

		expect(h.written).toEqual([]);
		expect(h.sessionName).toBeUndefined();
	});

	it("keeps a rename that lands during a manual request", async () => {
		const pending = deferred();
		const h = manualHarness({ name: "Old label", generate: () => pending.promise });

		await h.command("now");
		expect(h.calls).toHaveLength(1);

		// A different name means the user took the session over, even for a request
		// that exists to replace their name: the one they typed while we were asking is
		// newer than the one we are about to write.
		h.setName("What I called it while you were asking");
		pending.resolve("Qwen3 setup");
		await h.flush();

		expect(h.written).toEqual([]);
		expect(h.sessionName).toBe("What I called it while you were asking");
	});

	it("overwrites the name it set out from, which is the whole point", async () => {
		const pending = deferred();
		const h = manualHarness({ name: "Old label", generate: () => pending.promise });

		await h.command("now");
		// The session still carries the label we started with, so nothing has taken
		// over and the reply may land. Only a *different* name counts as a takeover.
		pending.resolve("Qwen3 setup");
		await h.flush();

		expect(h.written).toEqual(["Qwen3 setup"]);
		expect(h.sessionName).toBe("Qwen3 setup");
	});

	it("says so when a new turn cancels the request the user asked for", async () => {
		const pending = deferred();
		const h = manualHarness({ generate: () => pending.promise });

		await h.command("now");
		await h.dispatch("turn_start", {});
		pending.resolve("Stale title");
		await h.flush();

		expect(h.written).toEqual([]);
		expect(h.notices.at(-1)?.message).toContain("cancelled");
	});

	it("does not hand the automatic path a launch it never spent", async () => {
		// Three automatic attempts are spent. A manual request was never charged, so
		// cancelling it must not hand back a fourth attempt.
		const h = manualHarness({ generate: async () => "" });
		for (let i = 0; i < TITLE_MAX_LAUNCHES; i++) {
			await h.dispatch("agent_settled", {});
			await h.flush();
		}
		expect(h.calls).toHaveLength(TITLE_MAX_LAUNCHES);

		const pending = deferred();
		h.setGenerate(() => pending.promise);
		await h.command("now");
		await h.dispatch("turn_start", {});
		pending.resolve("Stale title");
		await h.flush();

		await h.dispatch("agent_settled", {});
		await h.flush();
		expect(h.calls).toHaveLength(TITLE_MAX_LAUNCHES + 1);
	});

	it("leaves a renamed session alone afterwards", async () => {
		const h = manualHarness();

		await h.command("now");
		await h.flush();
		expect(h.written).toEqual(["Qwen3 setup"]);

		// The echo of our own write must not read as a takeover, and the session must
		// be finished: `titled` is what the echo guard in `session_info_changed` uses.
		await h.dispatch("session_info_changed", { name: "Qwen3 setup" });
		await h.dispatch("agent_settled", {});
		await h.flush();

		expect(h.calls).toHaveLength(1);
		expect(h.written).toEqual(["Qwen3 setup"]);
	});
});
