import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	createAutoTitleEntry,
	generateTitleWithModel,
	type TitleGenerator,
	type TitleRequest,
} from "../src/auto-title";
import type { ChatBody, TitleEndpoint } from "../src/title-request";
import type { TitleProblem, TitleReply } from "../src/title";
import { TITLE_MAX_LAUNCHES, TITLE_MAX_STARTS, TITLE_TIMEOUT_MS } from "../src/title";

// --- harness -----------------------------------------------------------------

type AnyHandler = (event: any, ctx: any) => unknown;

interface HarnessOptions {
	/** Start the session with a name, as if the user or a fork brought one. */
	name?: string;
	/** Model provider the session is on. */
	provider?: string;
	/** Toggle state as read from settings. */
	enabled?: boolean;
	/** The captured agent request body the title request should continue. */
	conversation?: ChatBody | undefined;
	/**
	 * Force "no captured body" without saying so, because `undefined` is what the
	 * option already means when omitted and a test would otherwise pass by accident.
	 */
	noConversation?: boolean;
	/** Whether the registry can produce an endpoint for the model. */
	endpoint?: boolean;
	/**
	 * Credentials as the registry returns them. Omitting `baseUrl` makes
	 * `resolveEndpoint` fall back to the model's own, and a `null` header value is
	 * the credential store asking for that header to be dropped.
	 */
	auth?: { baseUrl?: string; apiKey?: string; headers?: Record<string, string | null> };
	/** Model call (default: resolves a usable `"Qwen3 setup"` reply). */
	generate?: TitleGenerator;
}

/**
 * The body pi would have sent: what the title request continues. Every test gets
 * one unless it asks for `noConversation`, because a replay is the only shape this
 * package will send, and a harness without a capture would exercise the refusal
 * while appearing to test the request.
 */
const DEFAULT_CONVERSATION: ChatBody = {
	model: "qwen3",
	messages: [{ role: "user", content: "rename sessions" }],
	max_completion_tokens: 8192,
	reasoning_effort: "medium",
	stream: true,
};

/** A reply that says the model answered with `title`. */
const labelled = (title: string): TitleReply => ({ title, problem: undefined });

function makeHarness(options: HarnessOptions = {}) {
	const calls: TitleRequest[] = [];
	let generator: TitleGenerator = options.generate ?? (async () => labelled("Qwen3 setup"));
	const recordingGenerator: TitleGenerator = async (request) => {
		calls.push(request);
		return generator(request);
	};

	let sessionName = options.name;
	/** Reads the harness never needs, but pi's context always offers. */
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
				return [];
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
		conversation: () => (options.noConversation ? undefined : (options.conversation ?? DEFAULT_CONVERSATION)),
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
		/** How many times the entry looked at the session transcript. */
		branchReads: () => branchReads,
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
	let resolve!: (reply: TitleReply) => void;
	let reject!: (error: Error) => void;
	const promise = new Promise<TitleReply>((res, rej) => {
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

	it("hands the generator the captured body and the current model", async () => {
		const h = makeHarness();
		await h.dispatch("agent_settled", {});
		await h.flush();

		expect(h.calls[0].conversation).toMatchObject({ model: "qwen3" });
		expect(h.calls[0].model).toMatchObject({ provider: "local" });
		expect(h.calls[0].signal).toBeInstanceOf(AbortSignal);
	});

	it("never reads the session transcript", async () => {
		// The conversation pi already sent is the only thing described, so there is no
		// transcript to read. A harness that allowed one would hide a reintroduced
		// fallback path.
		const h = makeHarness();
		await h.dispatch("agent_settled", {});
		await h.flush();

		expect(h.calls).toHaveLength(1);
		expect(h.branchReads()).toBe(0);
	});

	it("refuses a session with nothing to replay, and says so once", async () => {
		const h = makeHarness({ noConversation: true });
		for (let i = 0; i < 3; i++) {
			await h.dispatch("agent_settled", {});
			await h.flush();
		}

		expect(h.calls).toEqual([]);
		expect(h.written).toEqual([]);
		const warnings = h.notices.filter((n) => n.type === "warning");
		expect(warnings).toHaveLength(1);
		expect(warnings[0].message).toContain("no request to replay");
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



	it("keeps a name the user chose while the request was in flight", async () => {
		const pending = deferred();
		const h = makeHarness({
			generate: () => pending.promise,
		});

		await h.dispatch("agent_settled", {});
		expect(h.calls).toHaveLength(1);

		// The user names the session, then our reply arrives too late.
		h.setName("What I called it");
		pending.resolve(labelled("Qwen3 setup"));
		await h.flush();

		expect(h.written).toEqual([]);
		expect(h.sessionName).toBe("What I called it");
	});

	it("gives up for good when the user renames the session mid-request", async () => {
		const pending = deferred();
		const h = makeHarness({ generate: () => pending.promise });

		await h.dispatch("agent_settled", {});
		await h.dispatch("session_info_changed", { name: "What I called it" });
		pending.resolve(labelled("Qwen3 setup"));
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
		first.resolve(labelled("Stale title"));
		await h.flush();
		expect(h.written).toEqual([]);

		await h.dispatch("agent_settled", {});
		expect(h.calls).toHaveLength(2);
	});

	it("refunds cancelled launches, but only up to a ceiling on requests started", async () => {
		// A user typing faster than the title request answers cancels every launch, and
		// each cancel hands its charge back. With only the refundable ceiling, that
		// session then spends a doomed title request on every remaining turn, which is
		// the exact loop the launch budget exists to stop.
		const pending = Array.from({ length: TITLE_MAX_STARTS + 2 }, () => deferred());
		let started = 0;
		const h = makeHarness({ generate: () => pending[started++].promise });

		for (let i = 0; i < TITLE_MAX_STARTS + 2; i++) {
			await h.dispatch("agent_settled", {});
			await h.dispatch("turn_start", {});
			await h.flush();
			// The reply arrives after the cancel, so it names nothing.
			pending[i].resolve(labelled("Stale title"));
			await h.flush();
		}

		expect(h.calls).toHaveLength(TITLE_MAX_STARTS);
		expect(h.written).toEqual([]);
	});

	it("caps launches after a reply that is unusable and warns once", async () => {
		const h = makeHarness({ generate: async () => ({ title: "", problem: "empty" as TitleProblem }) });
		for (let i = 0; i < TITLE_MAX_LAUNCHES + 2; i++) {
			await h.dispatch("agent_settled", {});
			await h.flush();
		}

		expect(h.calls).toHaveLength(TITLE_MAX_LAUNCHES);
		expect(h.written).toEqual([]);
		const warnings = h.notices.filter((n) => n.type === "warning");
		expect(warnings).toHaveLength(1);
		expect(warnings[0].message).toContain("no text at all");
		expect(warnings[0].message).toContain("/auto-title off");
	});

	/**
	 * Each way a model can fail to name a session gets its own notice, so a model
	 * that keeps calling tools does not read as a server that answers nothing.
	 */
	const REPLY_FAILURES: Array<[TitleProblem, string]> = [
		["empty", "no text at all"],
		["reasoning-only", "thought without ever writing a title"],
		["tool-call", "called a tool instead"],
		["declined", "wrote about the task"],
		["verbose", "wrote a sentence"],
		["unparsed", "thinking inside its reply"],
	];
	for (const [problem, wording] of REPLY_FAILURES) {
		it(`says which kind of reply failed, when it is ${problem}`, async () => {
			const h = makeHarness({ generate: async () => ({ title: "", problem }) });
			await h.dispatch("agent_settled", {});
			await h.flush();

			const warnings = h.notices.filter((n) => n.type === "warning");
			expect(warnings).toHaveLength(1);
			expect(warnings[0].message).toContain(wording);
		});
	}

	it("counts two different reply failures as two notices", async () => {
		const kinds: TitleProblem[] = ["tool-call", "empty"];
		let launch = 0;
		const h = makeHarness({
			generate: async () => ({ title: "", problem: kinds[Math.min(launch++, kinds.length - 1)] }),
		});
		for (let i = 0; i < 2; i++) {
			await h.dispatch("agent_settled", {});
			await h.flush();
		}

		const warnings = h.notices.filter((n) => n.type === "warning");
		expect(warnings).toHaveLength(2);
		expect(warnings[0].message).toContain("called a tool");
		expect(warnings[1].message).toContain("no text at all");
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
				new Promise<TitleReply>((_resolve, reject) => {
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
		pending.resolve(labelled("Title From The Previous Session"));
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

	it("still reports a different failure after one kind has warned", async () => {
		// The first launch cannot reach the server; the second gets a reply, and that
		// reply is a tool call. The first warning must not spend the session's only
		// slot, because the second is the one that describes the actual problem.
		const kinds: Array<TitleProblem> = ["tool-call"];
		let launch = 0;
		const h = makeHarness({
			generate: async () => {
				launch += 1;
				if (launch === 1) throw new Error("connect ECONNREFUSED 127.0.0.1:9931");
				return { title: "", problem: kinds[0] };
			},
		});

		for (let i = 0; i < 2; i++) {
			await h.dispatch("agent_settled", {});
			await h.flush();
		}

		const warnings = h.notices.filter((n) => n.type === "warning").map((n) => n.message);
		expect(warnings).toHaveLength(2);
		expect(warnings[0]).toContain("ECONNREFUSED");
		expect(warnings[1]).toContain("called a tool");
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
				{ role: "assistant", content: [{ type: "text", text: "Final answer here." }] },
			],
			tools: [],
		};
		const h = makeHarness({ conversation });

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

	it("adds /v1 when the base names the server root instead of the API root", async () => {
		// pi hands us the OpenAI-compatible root, which for a llama.cpp server ends at
		// `/v1`. A hand-written model entry that names the server root instead would
		// otherwise get a path no server serves, and a failure notice that names none
		// of it.
		const h = makeHarness({ auth: { apiKey: "sk-test", baseUrl: "http://127.0.0.1:9931" } });
		await h.dispatch("agent_settled", {});
		await h.flush();

		expect(h.calls[0].endpoint.url).toBe("http://127.0.0.1:9931/v1/chat/completions");
	});

	it("re-arms when the session name is cleared", async () => {
		const h = makeHarness();
		await h.dispatch("agent_settled", {});
		await h.flush();
		expect(h.written).toEqual(["Qwen3 setup"]);

		// The user clears the name. There is no name of theirs left to protect, so the
		// session is titlable again on the next settled turn.
		h.setName(undefined);
		await h.dispatch("session_info_changed", { name: undefined });
		await h.dispatch("agent_settled", {});
		await h.flush();

		expect(h.calls).toHaveLength(2);
		expect(h.written).toEqual(["Qwen3 setup", "Qwen3 setup"]);
	});

	it("re-arms a session whose hand-typed name was cleared", async () => {
		const h = makeHarness({ name: "What I called it" });
		await h.dispatch("agent_settled", {});
		await h.flush();
		expect(h.calls).toEqual([]);

		// A name we never wrote is the user's, and clearing it does not make the session
		// theirs any longer: there is no name left to protect, from us or from them.
		h.setName(undefined);
		await h.dispatch("session_info_changed", { name: undefined });
		await h.dispatch("agent_settled", {});
		await h.flush();

		expect(h.calls).toHaveLength(1);
		expect(h.written).toEqual(["Qwen3 setup"]);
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

	it("toggles the setting when /auto-title is run bare", async () => {
		const h = makeHarness();
		expect(h.hasCommand("auto-title")).toBe(true);

		// Harness default is on, so the first bare run flips it off and its
		// notice names the new state.
		await h.command("");
		expect(h.notices.at(-1)?.message).toContain("Auto-title is now off");
		await h.command("status");
		expect(h.notices.at(-1)?.message).toContain("Auto-title is off");

		// And back on: a session that has already settled is titled at once,
		// rather than on a next turn that may never come.
		await h.command("");
		expect(h.notices.at(-1)?.message).toContain("Auto-title is now on");
		await h.flush();
		expect(h.calls).toHaveLength(1);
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
		let launches = 0;
		const h = manualHarness({
			generate: async () => {
				launches += 1;
				return labelled(launches === 1 ? "Old label" : "Qwen3 setup");
			},
		});
		await h.dispatch("agent_settled", {});
		await h.flush();
		expect(h.written).toEqual(["Old label"]);

		await h.command("now");
		await h.flush();

		expect(h.calls).toHaveLength(2);
		expect(h.written).toEqual(["Old label", "Qwen3 setup"]);
	});

	it("writes nothing when the model agrees with the label it was given", async () => {
		// Pi appends a `session_info` entry per write and pi web repaints the row for
		// each one, so a rename to the same string is a side effect for no change.
		const h = manualHarness({ name: "Qwen3 setup" });

		await h.command("now");
		await h.flush();

		expect(h.calls).toHaveLength(1);
		expect(h.written).toEqual([]);
		expect(h.sessionName).toBe("Qwen3 setup");
		expect(h.notices.at(-1)?.message).toContain("still");
		expect(h.notices.at(-1)?.type).toBe("info");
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
		const h = manualHarness({ generate: async () => ({ title: "", problem: "empty" as TitleProblem }) });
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

	it("leaves a host that reports no UI alone", async () => {
		const h = manualHarness();
		h.ctx.hasUI = false;

		await h.command("now");
		await h.flush();

		// Scripted runs are promised to this package untouched, and a command reaching a
		// session with no UI is the only way one could get here.
		expect(h.calls).toEqual([]);
	});

	it("refuses without a captured body, and spends no budget doing it", async () => {
		// A resumed session has no capture yet. A prompt written from scratch would
		// evict the session's cache and describe only its first turn, so the honest
		// answer is a refusal, and it must not eat one of the automatic path's attempts.
		const h = makeHarness({ noConversation: true });

		await h.command("now");
		await h.flush();

		expect(h.calls).toEqual([]);
		expect(h.written).toEqual([]);
		expect(h.notices).toHaveLength(1);
		expect(h.notices[0].type).toBe("warning");
		// A refusal that does not say what to do about it is a dead end.
		expect(h.notices[0].message).toContain("/auto-title now");

		// The automatic path is held by the same rule, and the refusal it makes is
		// the once-per-session kind, not a notice every settled turn.
		for (let i = 0; i < 2; i++) {
			await h.dispatch("agent_settled", {});
			await h.flush();
		}
		expect(h.calls).toEqual([]);
		expect(h.notices).toHaveLength(2);
		expect(h.notices[1].message).toContain("no request to replay");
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

	it("reports a manual request that outlives its own deadline", async () => {
		// The automatic path has a deadline test; the manual one needs its own,
		// because a request the user is waiting on must not sit there silently. A
		// measured `now` against the local server has taken over two minutes, so the
		// deadline is not theoretical.
		vi.useFakeTimers();
		const h = manualHarness({
			generate: ({ signal }) =>
				new Promise<TitleReply>((_resolve, reject) => {
					signal.addEventListener("abort", () => reject(new Error("aborted")));
				}),
		});

		await h.command("now");
		await vi.advanceTimersByTimeAsync(TITLE_TIMEOUT_MS);
		await h.flush();

		expect(h.written).toEqual([]);
		const failures = h.notices.filter((n) => n.type === "error");
		expect(failures).toHaveLength(1);
		expect(failures[0].message).toContain("timed out");
		expect(h.notices.every((n) => !n.message.includes("/auto-title off"))).toBe(true);
	});

	it("names nothing when the reply arrives after the session switched", async () => {
		const pending = deferred();
		const h = manualHarness({ generate: () => pending.promise });

		await h.command("now");
		await h.dispatch("session_start", { reason: "resume" });
		h.setName(undefined);
		pending.resolve(labelled("Title From The Previous Session"));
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
		pending.resolve(labelled("Qwen3 setup"));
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
		pending.resolve(labelled("Qwen3 setup"));
		await h.flush();

		expect(h.written).toEqual(["Qwen3 setup"]);
		expect(h.sessionName).toBe("Qwen3 setup");
	});

	it("says so when a new turn cancels the request the user asked for", async () => {
		const pending = deferred();
		const h = manualHarness({ generate: () => pending.promise });

		await h.command("now");
		await h.dispatch("turn_start", {});
		pending.resolve(labelled("Stale title"));
		await h.flush();

		expect(h.written).toEqual([]);
		expect(h.notices.at(-1)?.message).toContain("cancelled");
	});

	it("does not hand the automatic path a launch it never spent", async () => {
		// Three automatic attempts are spent. A manual request was never charged, so
		// cancelling it must not hand back a fourth attempt.
		const h = manualHarness({ generate: async () => ({ title: "", problem: "empty" as TitleProblem }) });
		for (let i = 0; i < TITLE_MAX_LAUNCHES; i++) {
			await h.dispatch("agent_settled", {});
			await h.flush();
		}
		expect(h.calls).toHaveLength(TITLE_MAX_LAUNCHES);

		const pending = deferred();
		h.setGenerate(() => pending.promise);
		await h.command("now");
		await h.dispatch("turn_start", {});
		pending.resolve(labelled("Stale title"));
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
		// be finished for the automatic path: `ownedName` is what the echo guard in
		// `session_info_changed` uses.
		await h.dispatch("session_info_changed", { name: "Qwen3 setup" });
		await h.dispatch("agent_settled", {});
		await h.flush();

		expect(h.calls).toHaveLength(1);
		expect(h.written).toEqual(["Qwen3 setup"]);
	});
});

// --- ownership and context overflow ---------------------------------------

describe("auto-title ownership", () => {
	const CONVERSATION: ChatBody = {
		model: "qwen3",
		messages: [
			{ role: "system", content: "pi" },
			{ role: "user", content: "rename sessions" },
		],
	};

	const titled = () => {
		const h = makeHarness({ conversation: CONVERSATION });
		return h;
	};

	it("treats the string we wrote as our own echo, even on a later request", async () => {
		const h = titled();
		await h.command("now");
		await h.flush();
		expect(h.written).toEqual(["Qwen3 setup"]);

		// A flag that only says "we wrote something" cannot express this: after a
		// relabel there are two names in play, and the one we wrote is still ours.
		const pending = deferred();
		h.setGenerate(() => pending.promise);
		await h.command("now");
		await h.dispatch("session_info_changed", { name: "Qwen3 setup" });
		pending.resolve(labelled("Fresh label"));
		await h.flush();

		expect(h.written).toEqual(["Qwen3 setup", "Fresh label"]);
	});

	it("treats any other name as a takeover that shuts the automatic path", async () => {
		const h = titled();
		await h.command("now");
		await h.flush();

		await h.dispatch("session_info_changed", { name: "Something someone else typed" });
		await h.dispatch("agent_settled", {});
		await h.flush();
		expect(h.calls).toHaveLength(1);

		// Taking over shuts the path this package starts by itself, not the one the
		// user starts: `/auto-title now` still goes through.
		await h.command("now");
		await h.flush();
		expect(h.calls).toHaveLength(2);
	});

	it("forgets what it owned when the session changes", async () => {
		const h = titled();
		await h.command("now");
		await h.flush();
		expect(h.written).toEqual(["Qwen3 setup"]);

		// A resumed session is a new one as far as ownership goes: nothing carried
		// over from the previous process is ours.
		await h.dispatch("session_start", { reason: "resume" });
		h.setName(undefined);
		await h.dispatch("agent_settled", {});
		await h.flush();
		expect(h.calls).toHaveLength(2);
		expect(h.written).toEqual(["Qwen3 setup", "Qwen3 setup"]);

		// A fork inherits its parent's name, and that name is not ours, so it stays
		// alone from here.
		await h.dispatch("session_start", { reason: "fork" });
		h.setName("Qwen3 setup");
		await h.dispatch("agent_settled", {});
		await h.flush();
		expect(h.calls).toHaveLength(2);
		expect(h.written).toEqual(["Qwen3 setup", "Qwen3 setup"]);
	});
});

describe("auto-title context overflow", () => {
	const OVERFLOW = new Error(
		'HTTP 400: {"error":{"message":"The request exceeds the available context size. Try increasing the context size or adding a slot with more memory","type":"fail_stream","code":400}}',
	);
	const overflowing = () => {
		const h = makeHarness({
			conversation: {
				model: "qwen3",
				messages: [{ role: "user", content: "a very long session" }],
			},
			generate: async () => {
				throw OVERFLOW;
			},
		});
		return h;
	};

	it("reports it once and stops asking, rather than burning every later launch", async () => {
		const h = overflowing();
		for (let i = 0; i < TITLE_MAX_LAUNCHES; i++) {
			await h.dispatch("agent_settled", {});
			await h.flush();
		}

		// The session is the problem, so three doomed requests is three wasted server
		// slots for a label that will never arrive.
		expect(h.calls).toHaveLength(1);
		const warnings = h.notices.filter((n) => n.type === "warning");
		expect(warnings).toHaveLength(1);
		expect(warnings[0].message).toContain("no longer fits the server's context");
	});

	it("reports the failure to the user who asked, and refuses after it", async () => {
		const h = overflowing();

		await h.command("now");
		await h.flush();
		await h.command("now");
		await h.flush();

		expect(h.calls).toHaveLength(1);
		expect(h.notices[0].type).toBe("error");
		expect(h.notices[0].message).toContain("exceeds the available context size");
		expect(h.notices[1].type).toBe("warning");
		expect(h.notices[1].message).toContain("no longer fits the server's context");
	});

	it("blocks the manual path too when the automatic one found it", async () => {
		const h = overflowing();

		await h.dispatch("agent_settled", {});
		await h.flush();
		expect(h.calls).toHaveLength(1);

		await h.command("now");
		await h.flush();
		expect(h.calls).toHaveLength(1);
		expect(h.notices.at(-1)?.type).toBe("warning");
	});

	it("keeps trying after a failure that is not an overflow", async () => {
		const h = makeHarness({
			conversation: { model: "qwen3", messages: [{ role: "user", content: "hello" }] },
			generate: async () => {
				throw new Error("HTTP 503: the server is busy");
			},
		});

		for (let i = 0; i < TITLE_MAX_LAUNCHES; i++) {
			await h.dispatch("agent_settled", {});
			await h.flush();
		}

		expect(h.calls).toHaveLength(TITLE_MAX_LAUNCHES);
		expect(h.notices.filter((n) => n.type === "warning")).toHaveLength(1);
	});

	it("keeps the whole launch budget after a rate limit that only sounds like an overflow", async () => {
		const h = makeHarness({
			conversation: { model: "qwen3", messages: [{ role: "user", content: "hello" }] },
			generate: async () => {
				throw new Error("HTTP 429: Too many tokens per minute, please wait before trying again.");
			},
		});

		for (let i = 0; i < TITLE_MAX_LAUNCHES; i++) {
			await h.dispatch("agent_settled", {});
			await h.flush();
		}

		// "Too many tokens" is a rate limiter's sentence as often as a context engine's,
		// and reading it as one ends titling for the session and tells the user their
		// conversation is too big, which is a confident and wrong thing to say.
		expect(h.calls).toHaveLength(TITLE_MAX_LAUNCHES);
		expect(h.notices.some((n) => n.message.includes("Too many tokens per minute"))).toBe(true);
		expect(h.notices.some((n) => n.message.includes("no longer fits"))).toBe(false);
	});

	it("asks again after a compaction, which is the fix the notice recommends", async () => {
		const h = overflowing();

		await h.dispatch("agent_settled", {});
		await h.flush();
		expect(h.calls).toHaveLength(1);

		// Compaction makes the conversation smaller, which is exactly what the overflow
		// notice tells the user to do. A session that cannot notice that would sit out
		// the rest of its life on the strength of one rejected request.
		await h.dispatch("session_compact", { reason: "threshold", willRetry: false });
		await h.dispatch("agent_settled", {});
		await h.flush();

		expect(h.calls).toHaveLength(2);
	});
});

// --- the request ladder -----------------------------------------------------

describe("generateTitleWithModel", () => {
	const MODEL = { id: "qwen3-current", provider: "local" } as unknown as TitleRequest["model"];
	const ENDPOINT: TitleEndpoint = { url: "http://127.0.0.1:9931/v1/chat/completions", headers: {} };
	// The captured body names an older model on purpose: the request must go out
	// under the model the session is on now.
	const CONVERSATION: ChatBody = {
		model: "qwen3-old",
		messages: [{ role: "user", content: "rename sessions" }],
		max_completion_tokens: 8192,
		reasoning_effort: "medium",
	};

	const answered = (message: Record<string, unknown>, finishReason = "stop") =>
		JSON.stringify({ choices: [{ message, finish_reason: finishReason }] });

	/** Answers `replies` in order, and records every body that was sent. */
	function stubServer(replies: string[], onFirstRequest?: () => void) {
		const bodies: string[] = [];
		vi.stubGlobal("fetch", async (_url: unknown, init: RequestInit) => {
			bodies.push(String(init.body));
			if (bodies.length === 1) onFirstRequest?.();
			return new Response(replies.shift() ?? "{}");
		});
		return bodies;
	}

	const request = (signal: AbortSignal): TitleRequest => ({
		model: MODEL,
		endpoint: ENDPOINT,
		conversation: CONVERSATION,
		signal,
	});

	it("asks once when the first answer is a title", async () => {
		const bodies = stubServer([answered({ content: "Rename sessions" })]);

		const reply = await generateTitleWithModel(request(new AbortController().signal));

		expect(reply).toEqual({ title: "Rename sessions", problem: undefined });
		expect(bodies).toHaveLength(1);
	});

	it("asks a second time, in the retry wording, when the first answer was a tool call", async () => {
		const bodies = stubServer([
			answered({ content: null, tool_calls: [{ id: "1" }] }, "tool_calls"),
			answered({ content: "Rename sessions" }),
		]);

		const reply = await generateTitleWithModel(request(new AbortController().signal));

		expect(reply).toEqual({ title: "Rename sessions", problem: undefined });
		expect(bodies).toHaveLength(2);
		expect(bodies[0]).toContain("generate a title");
		expect(bodies[1]).toContain("Do not call any tool");
		// Both attempts continue the same conversation, which is what keeps the
		// second one on the server's cached prefix.
		expect(bodies[1]).toContain("rename sessions");
		expect(bodies[1]).toContain('"reasoning_effort":"medium"');
	});

	it("reports the second failure when both attempts fail", async () => {
		const bodies = stubServer([
			answered({ content: "" }),
			answered({ content: null, tool_calls: [{ id: "1" }] }, "tool_calls"),
		]);

		const reply = await generateTitleWithModel(request(new AbortController().signal));

		// The last attempt is the one whose shape the notice describes.
		expect(reply.problem).toBe("tool-call");
		expect(bodies).toHaveLength(2);
	});

	it("does not start a second request once the launch has been cancelled", async () => {
		const controller = new AbortController();
		const bodies = stubServer([answered({ content: "" })], () => controller.abort());

		const reply = await generateTitleWithModel(request(controller.signal));

		expect(reply.problem).toBe("empty");
		expect(bodies).toHaveLength(1);
	});

	it("sends the model the session is on, not the one the capture came from", async () => {
		const bodies = stubServer([answered({ content: "Rename sessions" })]);

		await generateTitleWithModel(request(new AbortController().signal));

		expect(bodies[0]).toContain('"model":"qwen3-current"');
		expect(bodies[0]).not.toContain("qwen3-old");
	});
});
