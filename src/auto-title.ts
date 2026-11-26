/**
 * Automatic session titles (ticket 02).
 *
 * A session with no name is labelled in the picker by its first prompt
 * (`session.name ?? session.firstMessage` in Pi's session selector), which is
 * how "Chat" and "Debug this" end up as session titles. This module asks the
 * model that is already loaded for a short label and sets it once.
 *
 * Gates, in order: toggled on, a session with a UI we can report through (TUI
 * or an RPC host such as pi web), agent idle, the session has no name yet, we
 * have not already titled or been beaten to it, and the current model belongs
 * to one of the llama.cpp providers this package resolved. The request itself is
 * assembled and sent in `title-request.ts`.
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
 * Ownership rules, borrowed from the same reference: a name that exists when we
 * look is somebody else's, and any name we did not generate means the user took
 * over. The current name is re-read immediately before writing, so a rename
 * during the request still wins.
 */
import type { Api, Model } from "@earendil-works/pi-ai";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type {
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { readAutoTitle, settingsPath, writeAutoTitle } from "./title-settings";
import {
	buildFallbackBody,
	buildReplayBody,
	postChatCompletion,
	type ChatBody,
	type TitleEndpoint,
} from "./title-request";
import {
	cleanTitle,
	clipText,
	firstTurnTexts,
	type FirstTurnTexts,
	TITLE_MAX_LAUNCHES,
	TITLE_TIMEOUT_MS,
} from "./title";

/** Nothing to describe. The replay path needs no transcript, so it gets this. */
const NO_TURNS: FirstTurnTexts = { prompt: "", answer: "" };

export interface TitleRequest {
	model: Model<Api>;
	/** Provider endpoint and headers, resolved through Pi's registry. */
	endpoint: TitleEndpoint;
	/** The agent's last request body for this session, when we saw one. */
	conversation: ChatBody | undefined;
	/** First prompt and first answer, for the no-conversation fallback. */
	turns: FirstTurnTexts;
	signal: AbortSignal;
}

/**
 * Produce a cleaned title, or `""` when the attempt produced nothing usable.
 * Injectable so the state machine can be tested without a model.
 */
export type TitleGenerator = (request: TitleRequest) => Promise<string>;

/** Default generator: continue the session's own conversation with one turn. */
export const generateTitleWithModel: TitleGenerator = async ({
	model,
	endpoint,
	conversation,
	turns,
	signal,
}) => {
	const body = conversation
		? buildReplayBody(conversation)
		: buildFallbackBody(model.id, turns);
	const { text } = await postChatCompletion(endpoint, body, signal);
	return cleanTitle(text);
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
	/** Requests started for this session, capped by TITLE_MAX_LAUNCHES. */
	launches: number;
	/** Failure kinds already reported; a broken server should not warn per turn. */
	warnedAbout: Set<WarnKind>;
	/** We set a name for this session; never act again. */
	titled: boolean;
	/** The name is or became somebody else's. */
	manual: boolean;
	inflight: AbortController | undefined;
}

function freshState(): SessionState {
	return {
		launches: 0,
		warnedAbout: new Set<WarnKind>(),
		titled: false,
		manual: false,
		inflight: undefined,
	};
}

/**
 * The kinds of trouble worth telling a user about. One notification per kind
 * per session: a broken server must not warn every turn, but a first failure
 * must not spend the session's only slot and silence a different, actionable
 * one later.
 */
type WarnKind = "transcript" | "endpoint" | "empty-reply" | "request-failed";

/**
 * Turn the registry's auth answer into an endpoint. A `null` header means the
 * credential store wants that header gone, so it is dropped rather than sent.
 */
function endpointFor(base: string, auth: { apiKey?: string; headers?: Record<string, string | null> }): TitleEndpoint {
	const headers: Record<string, string> = {};
	for (const [name, value] of Object.entries(auth.headers ?? {})) if (value !== null) headers[name] = value;
	if (auth.apiKey && !headers.authorization) headers.authorization = `Bearer ${auth.apiKey}`;
	return { url: `${base.replace(/\/+$/, "")}/chat/completions`, headers };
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
		 * Abandon the request in flight. `giveLaunchBack` returns it to the
		 * budget, which is what a cancel caused by the user starting work
		 * deserves; a session switch or a manual rename is not a retry reason.
		 */
		const abortInflight = (giveLaunchBack: boolean): void => {
			epoch += 1;
			const inflight = state.inflight;
			if (!inflight) return;
			state.inflight = undefined;
			inflight.abort();
			if (giveLaunchBack && state.launches > 0) state.launches -= 1;
		};

		const warn = (ctx: ExtensionContext, kind: WarnKind, reason: string): void => {
			if (state.warnedAbout.has(kind)) return;
			state.warnedAbout.add(kind);
			ctx.ui?.notify(`auto-title: ${clipText(reason)}. Use /auto-title off to stop trying.`, "warning");
		};

		const llamaModel = (ctx: ExtensionContext): Model<Api> | undefined => {
			const model = ctx.model;
			if (!model) return undefined;
			return deps.providerIds().has(model.provider) ? model : undefined;
		};

		/** First prompt and first answer, read from the session rather than an
		event payload, so a resumed session gets the same treatment as a new one.
		Used only by the fallback path; the replay path describes the session by
		replaying what pi sent. */
		const readTurns = (ctx: ExtensionContext): FirstTurnTexts | undefined => {
			try {
				const branch = ctx.sessionManager.getBranch() as readonly unknown[];
				const messages = branch
					.map((entry) =>
						typeof entry === "object" && entry !== null && (entry as { type?: unknown }).type === "message"
							? (entry as { message?: unknown }).message
							: undefined,
					)
					.filter((message) => message !== undefined);
				return firstTurnTexts(messages);
			} catch {
				// A branch shape we do not understand. `undefined` means "could not look",
				// which is not the same answer as "looked, and there is nothing yet".
			}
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

		const runRequest = async (ctx: ExtensionContext, model: Model<Api>, turns: FirstTurnTexts) => {
			const controller = new AbortController();
			const epochAtLaunch = epoch;
			let timedOut = false;
			state.launches += 1;
			state.inflight = controller;
			const timer = setTimeout(() => {
				timedOut = true;
				controller.abort();
			}, TITLE_TIMEOUT_MS);

			try {
				const endpoint = await resolveEndpoint(ctx, model);
				if (!endpoint) {
					warn(ctx, "endpoint", `no endpoint or credential for provider "${model.provider}"`);
					return;
				}
				const title = await generate({
					model,
					endpoint,
					conversation: conversationOf(),
					turns,
					signal: controller.signal,
				});
				// Superseded by a cancel, which already returned the launch to the
				// budget, or by a session switch, which moved `epoch` without touching
				// the new `state`. Either way this reply belongs to another session.
				if (epochAtLaunch !== epoch) return;
				if (state.manual) return;
				if (!title) {
					warn(ctx, "empty-reply", "the model did not return a usable title");
					return;
				}
				// Re-read: the user may have named the session while we were asking.
				if (pi.getSessionName() !== undefined) {
					state.manual = true;
					return;
				}
				state.titled = true;
				pi.setSessionName(title);
			} catch (error) {
				if (epochAtLaunch !== epoch) return;
				// Our own deadline is not necessarily the binding one: the request goes
				// through Pi's global fetch and dispatcher, whose idle timeout can end it
				// first and arrive here as a transport error instead.
				const reason = timedOut
					? `the title request timed out after ${Math.round(TITLE_TIMEOUT_MS / 1000)}s (a shorter HTTP idle timeout in pi's settings ends it sooner)`
					: error instanceof Error
						? error.message
						: String(error);
				warn(ctx, "request-failed", reason);
			} finally {
				clearTimeout(timer);
				if (state.inflight === controller) state.inflight = undefined;
			}
		};

		const maybeTitle = (event: { aborted: boolean }, ctx: ExtensionContext): void => {
			if (state.titled || state.manual || state.inflight) return;
			if (event.aborted) return;
			if (state.launches >= TITLE_MAX_LAUNCHES) return;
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
			// The replay path describes the session by replaying the body pi already
			// sent, so it needs no transcript of its own; only the fallback reads one.
			if (conversationOf()) {
				void runRequest(ctx, model, NO_TURNS);
				return;
			}
			const turns = readTurns(ctx);
			if (!turns) {
				warn(ctx, "transcript", "could not read the session transcript");
				return;
			}
			if (!turns.prompt) return;
			void runRequest(ctx, model, turns);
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
		pi.on("turn_start", () => abortInflight(true));
		pi.on("session_tree", () => abortInflight(true));
		pi.on("session_shutdown", () => abortInflight(false));

		// Any name we did not generate means the user took the session over.
		pi.on("session_info_changed", (event) => {
			if (event.name === undefined) return;
			if (state.titled) return;
			state.manual = true;
			abortInflight(false);
		});

		pi.registerCommand("auto-title", {
			description: "Toggle automatic session titles (default on)",
			async handler(args: string, ctx: ExtensionCommandContext) {
				const arg = args.trim().toLowerCase();
				if (arg === "on" || arg === "off") {
					saveEnabled(arg === "on");
					if (arg === "off") abortInflight(true);
					ctx.ui.notify(`Auto-title is ${arg}.`, "info");
					// Turning it on mid-session: the command context carries the same
					// hasUI/isIdle/model surface the event gates read, so a session that
					// has already settled is titled now instead of on a next turn that
					// may never come.
					if (arg === "on") maybeTitle({ aborted: false }, ctx);
					return;
				}
				if (arg === "" || arg === "status") {
					const path = settingsPath(agentDir());
					ctx.ui.notify(
						`Auto-title is ${isEnabled() ? "on" : "off"} (${path}). Sessions you name yourself are never renamed.`,
						"info",
					);
					return;
				}
				ctx.ui.notify("Usage: /auto-title [on|off|status]", "warning");
			},
		});
	};
}
