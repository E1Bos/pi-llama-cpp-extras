/**
 * Extension entry: the two extras in this package, wired onto one set of
 * resolved llama.cpp servers.
 *
 * **Progress display.** Registers a `streamSimple` on the providers that
 * pi-llama-cpp creates and attaches the shared progress display to pi's working
 * message line, the `⼼ Working...` spinner line, so the progress extra works
 * alongside pi-llama-cpp without modifying it.
 *
 * pi-llama-cpp registers one provider per server, under `server.id` when
 * configured (e.g. `"local"`) and `llama-server=<baseUrl>` otherwise, with
 * `{name, baseUrl, api, apiKey, models}` and no `streamSimple`. Pi merges
 * provider registrations by key: registering the same providerId overlays the
 * defined keys on the previous registration (in either order, whichever
 * extension registers first), so this package declares only the overlay keys
 * and the composed provider keeps pi-llama-cpp's base config while routing
 * through this package's `streamSimple` (the provider's `api` is
 * `openai-completions`).
 *
 * Registering on a providerId pi-llama-cpp did not create (an unreachable
 * server) is a harmless no-op: no model references it, so the composed
 * provider is never used.
 *
 * The servers and providerIds are reconstructed (not queried) the same way
 * pi-llama-cpp's settings reader does: `LLAMA_SERVER_URL` env →
 * `llamaSettings.servers[].url` → legacy top-level `llamaServerUrl` →
 * `http://127.0.0.1:9931`, split on `;`, filtered to `http(s)://` entries,
 * with `id` from a matching `llamaSettings.servers` entry overriding the
 * `llama-server=<url>` id. `ctx.getScopedModels()` is the user's *selection*,
 * not the full registry, so it is not a reliable discovery surface.
 *
 * Multi-server: one shared display; each provider's `streamSimple` observes
 * chunks via `onProviderStreamEvent`, so the working message reflects whichever
 * request is active.
 *
 * The `before_provider_request` handler scopes `return_progress: true` onto
 * requests whose model's provider is one of the resolved providerIds (a custom
 * id like `local`, or the `llama-server=<url>` form). Without the flag,
 * llama.cpp never emits `prompt_progress`. We no longer tee raw SSE, progress
 * comes from pi-ai's `onProviderStreamEvent` callback instead. Pi only wires
 * that handler into the agent loop, so this package's own background requests
 * (the title request) never carry the flag either.
 *
 * **Auto-title.** `createAutoTitleEntry` names a session from its first turn
 * using the model that is already loaded, gated on the same providerIds, with a
 * `/auto-title` toggle. It is on by default; see `auto-title.ts` and
 * `title-settings.ts`.
 */
import { getAgentDir, SettingsManager } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createAutoTitleEntry, type TitleGenerator } from "./auto-title";
import { snapshotRequestBody, type ChatBody } from "./title-request";
import { resolveLlamaServers } from "./discovery";
import { WorkingMessageDisplay } from "./progress";
import { createProgressStreamSimple } from "./stream";

export interface EntryDeps {
	/** Reads the project settings (default: pi's project settings). */
	projectSettings?: () => Record<string, unknown> | null;
	/** Reads the global settings (default: pi's global settings). */
	globalSettings?: () => Record<string, unknown> | null;
	/** Environment source (default: `process.env` for `LLAMA_SERVER_URL`). */
	env?: Record<string, string | undefined>;
	/** Auto-title toggle read (default: this package's settings file). */
	isAutoTitleEnabled?: () => boolean;
	/** Auto-title toggle write (default: this package's settings file). */
	saveAutoTitleEnabled?: (enabled: boolean) => void;
	/** Title model call (default: one request to the provider's own endpoint). */
	generateTitle?: TitleGenerator;
	/** Agent dir for the settings file (default: pi's agent dir). */
	agentDir?: () => string;
}

/**
 * Build the extension factory. `deps` are injectable for tests; the defaults
 * read pi's real project/global settings and `process.env`.
 */
export function createEntry(deps: EntryDeps = {}) {
	const env = deps.env ?? process.env;
	let settingsManager: SettingsManager | undefined;
	const manager = () =>
		(settingsManager ??= SettingsManager.create(process.cwd(), getAgentDir()));

	const projectSettings =
		deps.projectSettings ?? (() => manager().getProjectSettings() as Record<string, unknown> | null);
	const globalSettings =
		deps.globalSettings ?? (() => manager().getGlobalSettings() as Record<string, unknown> | null);

	return (pi: ExtensionAPI) => {
		const servers = resolveLlamaServers({
			project: projectSettings(),
			global: globalSettings(),
			env,
		});
		const providerIds = new Set(servers.map((s) => s.providerId));

		// One shared display for all providers (multi-server: the working
		// message reflects whichever request is active).
		const display = new WorkingMessageDisplay();

		// Overlay the teed streamSimple on pi-llama-cpp's base provider config,
		// one provider per configured server, under the same providerId
		// pi-llama-cpp uses (`id` override or `llama-server=<url>`).
		for (const { providerId } of servers) {
			pi.registerProvider(providerId, {
				api: "openai-completions",
				streamSimple: createProgressStreamSimple(display),
			});
		}

		// The title request continues the session's own conversation, so it needs
		// the body the agent actually sent. Pi hands that body to extensions here.
		// Only bodies for our own providers are kept, so no other provider's
		// transcript sits in memory, and the snapshot is cleared when the session
		// changes: replaying a previous session's conversation into a new one
		// would both leak and mis-title.
		let conversation: ChatBody | undefined;

		// llama.cpp only emits `prompt_progress` when the request asks for
		// it, so scope `return_progress: true` to the resolved providerIds.
		// Other providers' payloads pass through unchanged. Pi chains the
		// handlers: each one receives the previous handler's returned
		// payload, so this edit composes with pi-llama-cpp's own
		// thinking-budget edits (verified against pi 1.5.0).
		//
		// A later extension's edit lands after ours, so the snapshot can be the
		// pre-edit body. That is fine for a replay: the edits extensions make here
		// are sampling budgets, and the cached prefix depends on the messages and
		// tools, which are what we copy.
		pi.on("before_provider_request", (event, ctx) => {
			// `ctx.model` is the model the request is about to use; for
			// llama.cpp models its provider is one of the resolved ids.
			const provider = ctx.model?.provider;
			if (provider && providerIds.has(provider)) {
				const snapshot = snapshotRequestBody(event.payload);
				if (snapshot) conversation = snapshot;
				return { ...(event.payload as Record<string, unknown>), return_progress: true };
			}
			return event.payload;
		});

		// A new session must not replay the previous one's transcript, a rewind or an
		// edit must not replay a branch the user just left, a compaction must not
		// replay the body from before it, and a model switch must not replay a body
		// whose `model` field names the model the user just left: all four would title
		// from a conversation the user no longer has, and each also evicts the prefix
		// the live state depends on. The model case is the worst of them, because the
		// captured id is sent to the server, which on a one-model router answers by
		// loading that model and evicting the one the session is using. The next
		// `before_provider_request` refills the capture with the body pi is really
		// sending, so clearing costs one capture and cannot starve a title.
		//
		// Compaction is the case that costs the most, because it is the one that happens
		// inside a long session: the captured body is the pre-compaction transcript, and
		// replaying it evicts exactly the post-compaction prefix the session now runs on.
		pi.on("session_start", () => {
			conversation = undefined;
		});
		pi.on("session_tree", () => {
			conversation = undefined;
		});
		pi.on("session_compact", () => {
			conversation = undefined;
		});
		pi.on("model_select", () => {
			conversation = undefined;
		});

		// Attach on events that carry the UI context, so the working message
		// line is live for the whole turn.
		pi.on("before_agent_start", (_event, ctx) => display.attach(ctx));
		pi.on("turn_start", (_event, ctx) => display.attach(ctx));

		// Auto-title shares the resolved providerIds, so a session on a foreign
		// provider is never touched. Reading and writing the toggle is its own
		// module's job; this only passes the seams a test injects, and `agentDir`
		// is the one that decides where the settings file lands.
		createAutoTitleEntry({
			providerIds: () => providerIds,
			conversation: () => conversation,
			agentDir: deps.agentDir,
			isEnabled: deps.isAutoTitleEnabled,
			saveEnabled: deps.saveAutoTitleEnabled,
			generate: deps.generateTitle,
		})(pi);
	};
}

export default (pi: ExtensionAPI) => {
	createEntry()(pi);
};
