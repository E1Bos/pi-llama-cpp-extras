/**
 * A session with no name is labelled in the picker by its first prompt
 * (`session.name ?? session.firstMessage` in Pi's session selector), which is
 * how "Chat" and "Debug this" end up as session titles. This module asks the
 * model that is already loaded for a short label and sets it once.
 *
 * The automatic gates, in the order `maybeTitle` applies them: we have not already
 * named this session or been beaten to it, nothing is in flight, the session has
 * not outgrown the server, the turn settled on its own, the launch budget is not
 * spent, the toggle is on, the host has a UI we can report through (TUI or an RPC
 * host such as pi web), the agent is idle, the session still has no name, the
 * current model belongs to one of the llama.cpp providers this package resolved,
 * and there is a captured request body to continue. The request itself is
 * assembled and sent in `title-request.ts`.
 *
 * Launch accounting: up to `TITLE_MAX_LAUNCHES` charged launches per session, each
 * of at most two requests, and at most `TITLE_MAX_STARTS` requests actually
 * started. A launch cancelled because the user started working hands its charge
 * back, which is what keeps a fast typist from spending the whole budget on
 * requests their next message threw away; the starts ceiling is what keeps that
 * refund from being a loop that never closes. The first request asks the
 * conversation's own way. If the answer is not a label, a second asks again in
 * wording that rules out the two answers a tool loop produces: a tool call, and a
 * sentence about the task. Only the appended turn differs, so the retry still
 * continues the conversation the server is holding and costs almost no prefill.
 * The request caps the thinking phase by token budget rather than by switching
 * thinking off, because every switch that reaches the chat template re-renders the
 * prompt and evicts the prefix this module exists to protect.
 *
 * Ownership rather than a flag: `ownedName` is the exact name we last wrote. It
 * makes the echo of our own write recognisable, which is the only thing that
 * distinguishes "the user renamed it" from "the rename is mine", and it is what a
 * later relabel starts from. A name we did not write means the session is the
 * user's from then on, until the name goes away and there is nothing left to
 * protect.
 *
 * `/auto-title now` runs the same request by hand with a different `Launch`, so
 * the two paths share one request body: it drops the toggle, the existing name,
 * our own previous title, and the launch budget, all of which exist to stop this
 * package pestering a user who just asked. What stays is `hasUI`, `isIdle`, one
 * request at a time, and a refusal where the automatic path would have returned
 * silently. See `titleNow`.
 *
 * Scripted runs (`pi --print`, `--mode json`) are left alone. They are usually
 * non-interactive, their sessions are often throwaway, and naming them spends
 * the same GPU time as titling something a person is looking at.
 *
 * Timing matters on a local server. pi-session-rename triggers on `input`,
 * before the turn runs, which is free on a hosted API but costs the user a
 * slower first answer here: the request slots of these servers serialise. So
 * this waits for `agent_settled`, and a new turn cancels whatever is in flight
 * rather than queuing behind the user. It also continues the conversation
 * instead of opening a new one, so neither it nor the user's next message has
 * to re-evaluate the session. Both of those are about not being a second
 * conversation on a server that holds one.
 *
 */
import type { Api, Model } from "@earendil-works/pi-ai";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type {
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { readAutoTitle, settingsPath, writeAutoTitle } from "./title-settings.js";
import {
	buildReplayBody,
	isContextOverflowError,
	postChatCompletion,
	type ChatBody,
	type TitleEndpoint,
} from "./title-request.js";
import {
	classifyTitle,
	clipText,
	TITLE_MAX_LAUNCHES,
	TITLE_MAX_STARTS,
	TITLE_TIMEOUT_MS,
	type TitleProblem,
	type TitleReply,
} from "./title.js";

export interface TitleRequest {
	model: Model<Api>;
	/** Provider endpoint and headers, resolved through Pi's registry. */
	endpoint: TitleEndpoint;
	/**
	 * The agent's last request body for this session, read when the launch began
	 * rather than when the request is sent: a compaction while we are waiting
	 * clears the capture, and replaying the conversation the session actually had
	 * beats replaying nothing.
	 */
	conversation: ChatBody;
	signal: AbortSignal;
}

/**
 * Produce a usable title, or say which kind of answer got in the way of one.
 * Injectable so the state machine can be tested without a model.
 */
export type TitleGenerator = (request: TitleRequest) => Promise<TitleReply>;

/**
 * Default generator: continue the session's own conversation, ask once, and ask
 * again in the retry wording when the answer was not a label. A cancelled launch
 * does not get a second request.
 */
export const generateTitleWithModel: TitleGenerator = async ({ model, endpoint, conversation, signal }) => {
	const ask = async (attempt: 1 | 2): Promise<TitleReply> => {
		const reply = await postChatCompletion(
			endpoint,
			buildReplayBody(conversation, model.id, attempt),
			signal,
		);
		return classifyTitle(reply);
	};
	const first = await ask(1);
	if (!first.problem || signal.aborted) return first;
	return ask(2);
};

export interface AutoTitleDeps {
	/** Provider ids this package treats as llama.cpp servers. */
	providerIds: () => ReadonlySet<string>;
	/** The agent's most recent request body, captured from the provider hook. */
	conversation?: () => ChatBody | undefined;
	/** Toggle read, on every check, so editing the file needs no reload. */
	isEnabled?: () => boolean;
	/** Toggle write (default: this package's settings file). */
	saveEnabled?: (enabled: boolean) => void;
	/** Model call (default: one HTTP request to the provider's own endpoint). */
	generate?: TitleGenerator;
	/** Agent dir used to locate the settings file (default: Pi's). */
	agentDir?: () => string;
}

interface SessionState {
	/** Charged automatic launches, capped by TITLE_MAX_LAUNCHES. A user-caused cancel hands one back. */
	launches: number;
	/**
	 * Requests actually started, refunds included, capped by TITLE_MAX_STARTS.
	 * `launches` can go down; this cannot, which is what makes the ceiling real.
	 */
	starts: number;
	/** Failure kinds already reported; a broken server should not warn per turn. */
	warnedAbout: Set<WarnKind>;
	/** The exact name we last wrote, or `undefined` until we write one. */
	ownedName: string | undefined;
	/** The name is or became somebody else's. */
	manual: boolean;
	/**
	 * The session stopped fitting the server's context. Every later title request would
	 * fail the same way, so the session is done trying, `/auto-title now` included, until
	 * a compaction makes the conversation smaller again.
	 */
	overflowed: boolean;
	inflight: InFlight | undefined;
}

interface InFlight {
	controller: AbortController;
	/**
	 * The policy of whichever path started this request, so a cancel can refund it
	 * and report it without asking which path that was.
	 */
	launch: Launch;
}

/** What a launch ended up doing, which is all the notice about it needs to know. */
type LaunchOutcome = "written" | "unchanged";

/**
 * Everything `runRequest` decides about *why* it is running, chosen by the path
 * that started it and carried in one object, so the request body never branches on
 * the path. The automatic path is `agent_settled` doing its job and stays inside
 * every gate. The manual path is `/auto-title now`: the user asked, so the gates
 * that exist to stop this package pestering them step aside, and the silence the
 * automatic path is allowed to keep does not apply.
 */
interface Launch {
	/**
	 * The session's name when we set off. A different name when the reply lands
	 * means somebody renamed it while we were asking, and their name wins. For the
	 * automatic path this is always `undefined`, which makes that rule the same
	 * "an existing name beats ours" guarantee this module has always had.
	 */
	nameAtLaunch: string | undefined;
	/**
	 * Automatic launches pay the session's launch budget. A request the user typed
	 * neither spends nor is checked against it, because `TITLE_MAX_LAUNCHES` exists
	 * to stop a loop this package starts itself.
	 */
	chargesBudget: boolean;
	/**
	 * A session the user took over is off-limits to background work. Relabelling one is
	 * the whole point of `/auto-title now`.
	 */
	respectsTakeover: boolean;
	/**
	 * Deliver trouble. Background trouble warns once per kind with the stop-trying
	 * advice, so a dead server cannot warn every turn; a request someone typed
	 * reports every time, without advice about the thing they just asked for.
	 */
	report: (ctx: ExtensionContext, kind: WarnKind, reason: string) => void;
	/**
	 * Deliver the outcome of a write. Background work has nothing to say about
	 * itself; a relabel reads as a rename, with the old label first so one the user
	 * liked can be retyped from the notice.
	 */
	announce: (
		ctx: ExtensionContext,
		outcome: LaunchOutcome,
		previousName: string | undefined,
		title: string,
	) => void;
	/** A background cancel is nobody's business. A cancelled request the user asked for is theirs. */
	announceCancel: (ctx: ExtensionContext) => void;
}

/** Subcommands `/auto-title` takes, in the order both the usage notice and completion list them. */
const SUBCOMMANDS = ["on", "off", "status", "now"] as const;

function freshState(): SessionState {
	return {
		launches: 0,
		starts: 0,
		warnedAbout: new Set<WarnKind>(),
		ownedName: undefined,
		manual: false,
		overflowed: false,
		inflight: undefined,
	};
}

/** A title quoted the way a notice should show one, clipped so a long name cannot blow up a line. */
function quoted(text: string): string {
	return `"${clipText(text)}"`;
}

/** Are these the same label? Case and spacing are the model's to choose. */
function sameTitle(a: string, b: string | undefined): boolean {
	if (b === undefined) return false;
	return a.trim().toLowerCase() === b.trim().toLowerCase();
}

/**
 * The kinds of trouble worth telling a user about. Background trouble is reported
 * once per kind per session, so a broken server does not warn every turn, while a
 * first failure does not spend the session's only slot and silence a different,
 * actionable one later. The reply kinds keep the names `classifyTitle` gives them
 * rather than carrying a renamed copy of their own.
 */
type WarnKind = TitleProblem | "no-body" | "endpoint" | "request-failed" | "context-too-long";

/**
 * Why a rejected reply failed, in the words a person reads in the notice. Each
 * kind is a different server behaviour, so each gets its own sentence and its own
 * warning slot rather than one catch-all the user cannot act on: a model that
 * answers with tool calls needs something different from a model that answered
 * nothing. The transport kinds carry their own text at the call site, because only
 * they know the provider name or the server's own error.
 */
const PROBLEM_NOTICE: Record<TitleProblem, string> = {
	empty: "the model returned no text at all, after both wordings",
	"reasoning-only": "the model thought without ever writing a title; this model may need a larger thinking budget",
	"tool-call": "the model called a tool instead of naming the session",
	declined: "the model wrote about the task instead of a title",
	verbose: "the model wrote a sentence rather than a label",
	unparsed: "the server returned the model's thinking inside its reply, so there was no label to read",
};

/**
 * Kinds whose message has already ended the session's titling, or promised it will
 * happen later, so appending "use /auto-title off to stop trying" would contradict
 * the sentence above it.
 */
const NO_STOP_ADVICE: ReadonlySet<WarnKind> = new Set<WarnKind>(["no-body", "context-too-long"]);

/**
 * Turn the registry's auth answer into an endpoint. A `null` header means the
 * credential store wants that header gone, so it is dropped rather than sent.
 *
 * The base is the OpenAI-compatible root pi itself uses, which already ends at
 * `/v1` for a llama.cpp server. A hand-written model entry that names the server
 * root instead gets `/v1` added, rather than a `/chat/completions` path the
 * server has never served.
 */
function endpointFor(base: string, auth: { apiKey?: string; headers?: Record<string, string | null> }): TitleEndpoint {
	const headers: Record<string, string> = {};
	for (const [name, value] of Object.entries(auth.headers ?? {})) if (value !== null) headers[name] = value;
	if (auth.apiKey && !headers.authorization) headers.authorization = `Bearer ${auth.apiKey}`;
	const root = base.replace(/\/+$/, "");
	const url = root.endsWith("/v1") ? `${root}/chat/completions` : `${root}/v1/chat/completions`;
	return { url, headers };
}

/** Build the factory. `deps` are injectable for tests. */
export function createAutoTitleEntry(deps: AutoTitleDeps) {
	const agentDir = deps.agentDir ?? getAgentDir;
	const isEnabled = deps.isEnabled ?? (() => readAutoTitle(settingsPath(agentDir())));
	const saveEnabled =
		deps.saveEnabled ?? ((value: boolean) => writeAutoTitle(settingsPath(agentDir()), value));
	const generate = deps.generate ?? generateTitleWithModel;
	const conversationOf = deps.conversation ?? (() => undefined);

	return (pi: ExtensionAPI) => {
		let state = freshState();

		// Not per-session data. A reply to a session we have already left has to be
		// recognised as stale for as long as it lives, so this counter outlives every
		// `freshState()` swap. It used to live inside `state`, which restarted it at 0
		// and let a stale reply name, or warn inside, the session the user switched to.
		let epoch = 0;

		/**
		 * Abandon the request in flight. `giveLaunchBack` returns the launch to the
		 * budget, which is what a cancel caused by the user starting work deserves; a
		 * session switch or a manual rename is not a retry reason. `ctx` is passed only
		 * by the cancels the user caused, so the notice about a hand-requested title
		 * being dropped lands where they can see it and nowhere else.
		 */
		const abortInflight = (giveLaunchBack: boolean, ctx?: ExtensionContext): void => {
			epoch += 1;
			const inflight = state.inflight;
			if (!inflight) return;
			state.inflight = undefined;
			inflight.controller.abort();
			if (!giveLaunchBack) return;
			// Only a launch that was charged to the budget may hand one back. Refunding a
			// `/auto-title now` would quietly raise the automatic path's ceiling by one
			// per cancel. `state.starts` is what keeps this refund from becoming a loop.
			if (inflight.launch.chargesBudget && state.launches > 0) state.launches -= 1;
			if (ctx) inflight.launch.announceCancel(ctx);
		};

		/** One notice, with the shared prefix. */
		const notify = (
			ctx: { ui?: { notify(message: string, type?: string): void } },
			message: string,
			type: "info" | "warning" | "error",
		): void => ctx.ui?.notify(`auto-title: ${message}`, type);

		/** Say something once per kind per session, so a broken server cannot warn every turn. */
		const noticeOnce = (ctx: ExtensionContext, kind: WarnKind, message: string): void => {
			if (state.warnedAbout.has(kind)) return;
			state.warnedAbout.add(kind);
			notify(ctx, message, "warning");
		};

		const warn = (ctx: ExtensionContext, kind: WarnKind, reason: string): void => {
			const advice = NO_STOP_ADVICE.has(kind) ? "" : " Use /auto-title off to stop trying.";
			noticeOnce(ctx, kind, `${clipText(reason)}.${advice}`);
		};

		/** The background path: every gate closed, and nothing said unless something is wrong. */
		const autoLaunch = (): Launch => ({
			// `maybeTitle` refuses a session that already carries a name, so the automatic
			// path always starts from an unnamed one.
			nameAtLaunch: undefined,
			chargesBudget: true,
			respectsTakeover: true,
			report: warn,
			announce: () => {},
			announceCancel: () => {},
		});

		/** `/auto-title now`: the user asked, so the pestering guards step aside and the silence does not. */
		const manualLaunch = (nameAtLaunch: string | undefined): Launch => ({
			nameAtLaunch,
			chargesBudget: false,
			respectsTakeover: false,
			// A second `/auto-title now` has to report as loudly as the first, and the
			// stop-trying advice is advice about something the user just asked for.
			report: (ctx, _kind, reason) => notify(ctx, clipText(reason), "error"),
			// Read as a rename, not a status: the old label comes first, so one the user
			// liked can be retyped from the notice.
			announce: (ctx, outcome, previousName, title) => {
				if (outcome === "unchanged") {
					notify(ctx, `still ${quoted(title)}. Nothing written.`, "info");
					return;
				}
				if (previousName) {
					notify(ctx, `renamed ${quoted(previousName)} → ${quoted(title)}`, "info");
					return;
				}
				notify(ctx, `named the session ${quoted(title)}`, "info");
			},
			announceCancel: (ctx) =>
				notify(ctx, "your title request was cancelled by a new turn.", "info"),
		});

		const llamaModel = (ctx: ExtensionContext): Model<Api> | undefined => {
			const model = ctx.model;
			if (!model) return undefined;
			return deps.providerIds().has(model.provider) ? model : undefined;
		};

		const resolveEndpoint = async (
			ctx: ExtensionContext,
			model: Model<Api>,
		): Promise<TitleEndpoint | undefined> => {
			const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
			if (!auth.ok) return undefined;
			const base = auth.baseUrl ?? model.baseUrl;
			if (!base) return undefined;
			return endpointFor(base, auth);
		};

		const runRequest = async (
			ctx: ExtensionContext,
			model: Model<Api>,
			conversation: ChatBody,
			launch: Launch,
		) => {
			const controller = new AbortController();
			const epochAtLaunch = epoch;
			let timedOut = false;
			// A manual launch is neither checked against nor counted in either budget:
			// the ceilings exist to stop a loop this package starts itself.
			if (launch.chargesBudget) {
				state.launches += 1;
				state.starts += 1;
			}
			state.inflight = { controller, launch };
			const timer = setTimeout(() => {
				timedOut = true;
				controller.abort();
			}, TITLE_TIMEOUT_MS);

			try {
				const endpoint = await resolveEndpoint(ctx, model);
				if (!endpoint) {
					launch.report(ctx, "endpoint", `no endpoint or credential for provider "${model.provider}"`);
					return;
				}
				const reply = await generate({ model, endpoint, conversation, signal: controller.signal });
				// Superseded by a cancel, which already returned the launch to the
				// budget, or by a session switch, which moved `epoch` without touching
				// the new `state`. Either way this reply belongs to another session.
				if (epochAtLaunch !== epoch) return;
				// Re-read: the name we set out from is the only name we may replace. A
				// rename that landed while we were asking still wins, and for a manual
				// relabel that check ignores the name we are about to overwrite.
				if (pi.getSessionName() !== launch.nameAtLaunch) {
					state.manual = true;
					return;
				}
				if (launch.respectsTakeover && state.manual) return;
				if (reply.problem) {
					launch.report(ctx, reply.problem, PROBLEM_NOTICE[reply.problem]);
					return;
				}
				const title = reply.title;
				// Record the name before the write, so the `session_info_changed` echo of
				// our own rename is recognised as ours. Order matters most for a relabel:
				// the session already carries a name, so an echo that missed the guard
				// would read as a takeover and stop every later title.
				if (sameTitle(title, launch.nameAtLaunch)) {
					// The model looked at the session and agreed with the label. Say so
					// rather than appending a `session_info` entry that changes nothing and
					// waking every host that listens for one.
					launch.announce(ctx, "unchanged", launch.nameAtLaunch, title);
					return;
				}
				state.ownedName = title;
				pi.setSessionName(title);
				launch.announce(ctx, "written", launch.nameAtLaunch, title);
			} catch (error) {
				if (epochAtLaunch !== epoch) return;
				// Our own deadline is not necessarily the binding one: the request goes
				// through Pi's global fetch and dispatcher, whose idle timeout can end it
				// first and arrive here as a transport error instead.
				let reason: string;
				if (timedOut) {
					reason = `the title request timed out after ${Math.round(TITLE_TIMEOUT_MS / 1000)}s (a shorter HTTP idle timeout in pi's settings ends it sooner)`;
				} else if (error instanceof Error) {
					reason = error.message;
				} else {
					reason = String(error);
				}
				if (isContextOverflowError(reason)) {
					// The session, not the server, is the problem: the replay carries the
					// whole conversation plus a capped output budget, and pi's advertised
					// context window can be larger than the engine's own `n_ctx`. Retrying
					// spends a doomed request every time, so say it once and stop. The flag
					// is not permanent: a compaction shrinks the conversation, which is the
					// remedy this notice recommends, and clears it.
					state.overflowed = true;
					launch.report(
						ctx,
						"context-too-long",
						`the conversation no longer fits the server's context (${clipText(reason, 140)}), so auto-title stops trying for this session. Compacting it, or a larger context window, is the fix.`,
					);
					return;
				}
				launch.report(ctx, "request-failed", reason);
			} finally {
				clearTimeout(timer);
				if (state.inflight?.controller === controller) state.inflight = undefined;
			}
		};

		const maybeTitle = (event: { aborted: boolean }, ctx: ExtensionContext): void => {
			if (state.ownedName !== undefined || state.manual || state.inflight) return;
			if (state.overflowed) return;
			if (event.aborted) return;
			// Cancelled launches hand their charge back, so the charged ceiling alone
			// would not bound the number of requests; `starts` is the ceiling that does.
			if (state.launches >= TITLE_MAX_LAUNCHES || state.starts >= TITLE_MAX_STARTS) return;
			if (!isEnabled()) return;
			if (!ctx.hasUI) return;
			if (!ctx.isIdle()) return;
			// An existing name is a manual one: Pi has no default title to overwrite.
			if (pi.getSessionName() !== undefined) {
				state.manual = true;
				return;
			}
			const model = llamaModel(ctx);
			if (!model) return;
			// The conversation pi already sent is the only thing this module is willing
			// to describe. A prompt written from scratch is the unrelated request that
			// costs the user's next message a full re-prefill, and it would label the
			// session from its first turn instead of from where it now is.
			const conversation = conversationOf();
			if (!conversation) {
				warn(
					ctx,
					"no-body",
					"there is no request to replay for this session yet, so naming it would evict its cache. It will try again after the next turn",
				);
				return;
			}
			void runRequest(ctx, model, conversation, autoLaunch());
		};

		/**
		 * `/auto-title now`: ask for a fresh label for the session the user is in, right
		 * now, and rename it with the answer.
		 *
		 * Four gates from the automatic path are dropped, because every one of them
		 * exists to stop this package pestering someone who has just asked: the toggle,
		 * the existing name, our own previous title, and the launch budget. `isIdle` and
		 * `inflight` stay and matter most here: these servers serialise request slots, and
		 * Pi runs extension commands immediately even while a turn is streaming, so an
		 * unchecked `now` would queue in front of the user's own answer.
		 *
		 * Replay-only, which is the same rule the automatic path follows: without a
		 * captured request body the only question left is one written from scratch, and
		 * that is the unrelated request measured at a full re-prefill of the session
		 * (`title-request.ts`). It would also label a drifted session with the turn that
		 * drifted away from. Refusing and asking for one message first is the cheaper
		 * mistake.
		 */
		const titleNow = (ctx: ExtensionCommandContext): void => {
			if (state.inflight) {
				notify(ctx, "a title request is already running.", "info");
				return;
			}
			// Not a gate the user asked us to drop: the request cannot succeed at all, in
			// this session, at any length of conversation it now has.
			if (state.overflowed) {
				notify(
					ctx,
					"this conversation no longer fits the server's context, so a title request would fail the same way it did before. Compact the session, or widen the context window, and ask again.",
					"warning",
				);
				return;
			}
			if (!ctx.hasUI) {
				// A host with no UI cannot have received a typed command and has nowhere to
				// show the answer, so the only thing this can be is a scripted run, which
				// this package promises to leave alone. The notice is for the host that has a
				// notice surface but does not think of itself as a UI.
				notify(ctx, "this host has no UI to title through.", "warning");
				return;
			}
			if (!ctx.isIdle()) {
				notify(
					ctx,
					"the session is busy, and a title request would queue in front of your answer. Ask again when the turn ends.",
					"info",
				);
				return;
			}
			const model = llamaModel(ctx);
			if (!model) {
				notify(
					ctx,
					`this session's model is not on a llama.cpp server this package knows about (provider "${ctx.model?.provider ?? "none"}").`,
					"warning",
				);
				return;
			}
			const conversation = conversationOf();
			if (!conversation) {
				notify(
					ctx,
					"nothing to replay yet, so a title here would evict this session's cache and describe only its first turn. Send a message, then run /auto-title now again.",
					"warning",
				);
				return;
			}
			void runRequest(ctx, model, conversation, manualLaunch(pi.getSessionName()));
		};

		// A new or resumed session starts a fresh budget. Fork and reload included:
		// a fork inherits the parent's name, which the existing-name check then
		// leaves alone.
		pi.on("session_start", () => {
			// `abortInflight` moves `epoch` first, so a reply still owed by the session
			// we are leaving is stale against the fresh `state` that follows.
			abortInflight(false);
			state = freshState();
		});

		// The first settled turn is the trigger. Waiting for it keeps the title
		// request off the server slot the user's own request needs.
		pi.on("agent_settled", (event, ctx) => maybeTitle(event, ctx));

		// The user started working again: drop background work and keep the budget.
		pi.on("turn_start", (_event, ctx) => abortInflight(true, ctx));
		pi.on("session_tree", (_event, ctx) => abortInflight(true, ctx));
		pi.on("session_shutdown", () => abortInflight(false));

		// Compaction rewrites the branch shorter, which is exactly the remedy an overflow
		// notice recommends, so the session gets its titling back rather than sitting out
		// the rest of its life on the strength of one rejected request.
		pi.on("session_compact", () => {
			state.overflowed = false;
		});

		// Any name that is not the exact one we wrote means somebody else took the
		// session over: `/name`, the resume picker, the pi web sidebar, or another
		// extension. The echo of our own write is the one name that is not a takeover,
		// which is why `ownedName` holds the string rather than a flag saying we wrote
		// something: after a relabel there are two names that are not ours, and only
		// one of them is ours to ignore.
		pi.on("session_info_changed", (event) => {
			// A name that goes away is the session coming back unnamed, whether the user
			// cleared ours or pi web cleared a name of their own. There is then no user
			// name left to protect, so titling is re-armed on the next settled turn; a
			// session that already spent its launches still will not spend more.
			if (event.name === undefined) {
				// Both ownership flags go back to what a session that has never been named
				// has. Whether the name was ours or theirs, there is no user name left to
				// protect, so titling is re-armed on the next settled turn; a session that
				// already spent its launches still will not spend more.
				state.ownedName = undefined;
				state.manual = false;
				return;
			}
			if (event.name === state.ownedName) return;
			state.manual = true;
			abortInflight(false);
		});

		pi.registerCommand("auto-title", {
			description: `Automatic session titles (default off). Bare command toggles. Subcommands: ${SUBCOMMANDS.join(", ")}`,
			// Pi's TUI asks a registered command for argument completions, which is the
			// only place a subcommand becomes discoverable without reading the README. RPC
			// hosts list the name and description alone, so this is a TUI nicety.
			getArgumentCompletions: (prefix: string) => {
				const want = prefix.trim().toLowerCase();
				const items = SUBCOMMANDS.filter((name) => name.startsWith(want)).map((name) => ({
					value: name,
					label: name,
				}));
				return items.length > 0 ? items : null;
			},
			async handler(args: string, ctx: ExtensionCommandContext) {
				const arg = args.trim().toLowerCase();
				if (arg === "" || arg === "on" || arg === "off") {
					// A bare `/auto-title` flips the setting; `on` and `off` state it.
					const next = arg === "" ? !isEnabled() : arg === "on";
					saveEnabled(next);
					if (!next) abortInflight(true);
					ctx.ui.notify(`Auto-title is now ${next ? "on" : "off"}.`, "info");
					// Turning it on mid-session: the command context carries the same
					// hasUI/isIdle/model surface the event gates read, so a session that
					// has already settled is titled now instead of on a next turn that
					// may never come.
					if (next) maybeTitle({ aborted: false }, ctx);
					return;
				}
				if (arg === "now") {
					titleNow(ctx);
					return;
				}
				if (arg === "status") {
					const path = settingsPath(agentDir());
					ctx.ui.notify(
						`Auto-title is ${isEnabled() ? "on" : "off"} (${path}). Sessions you name yourself are never renamed.`,
						"info",
					);
					return;
				}
				ctx.ui.notify(`Usage: /auto-title [${SUBCOMMANDS.join("|")}]`, "warning");
			},
		});
	};
}
