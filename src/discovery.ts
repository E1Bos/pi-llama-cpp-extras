/**
 * Reconstructs the llama.cpp servers and their providerIds the same way
 * pi-llama-cpp's `SettingsService`/`ServerManager` do (verified against
 * `pi-llama-cpp@0.21.0`), so the providerIds this package overlays match the
 * ones pi-llama-cpp creates byte-for-byte.
 *
 * This is the one piece of logic this package deliberately duplicates from
 * pi-llama-cpp: querying Pi's model registry would only see the user's
 * *selection*, not the full provider registry, so reconstruction is the
 * deterministic discovery surface.
 *
 * pi-llama-cpp registers one provider per server under
 * `server.id` when configured (e.g. `"local"`) and `llama-server=<url>`
 * otherwise, resolving server URLs in this order (first non-empty wins,
 * sources are not merged). Every source is additionally filtered to
 * `http(s)://` values (upstream `ServerUrl.isValid`), which is why the
 * cascade can fall through a source that only holds malformed URLs:
 *
 * 1. `LLAMA_SERVER_URL` environment variable
 * 2. `llamaSettings.servers[].url`
 * 3. top-level `llamaServerUrl` (legacy)
 * 4. the default local server
 *
 * Settings are shallow-merged project-over-global (`{...global, ...project}`),
 * so a project `llamaSettings` key wholly replaces the global one.
 */

/** pi-llama-cpp's default server (its `LLAMA_SERVER_URL` constant).
 *
 * Mirrors upstream pi-llama-cpp 0.17.0+ (`src/constants.ts`, still 9931 in 0.21.0), which
 * adopted llama.cpp's own default move 8080 -> 9931 (llama.cpp v0.7.0, PR #30159). pi-llama-cpp
 * 0.10.0-0.16.0 defaulted to `http://127.0.0.1:8080`, so on those older versions this fallback
 * never matches and the URL must be configured explicitly. Re-check upstream before changing
 * this number, or the mirror stops matching. */
export const DEFAULT_LLAMA_SERVER_URL = "http://127.0.0.1:9931";

/** pi-llama-cpp's providerId prefix (its `PROVIDER_PREFIX` constant). */
export const PROVIDER_PREFIX = "llama-server";

/** A server this package will overlay, with the providerId pi-llama-cpp uses. */
export interface ResolvedLlamaServer {
	/** The processed server URL (no trailing slash). */
	url: string;
	/** The providerId pi-llama-cpp registers for this URL. */
	providerId: string;
}

/**
 * The settings sources, mirroring pi-llama-cpp's merged view of its
 * `SettingsManager` plus the environment.
 */
export interface DiscoverySources {
	/** Project settings (`.pi/settings.json`), or `null` if absent. */
	project?: Record<string, unknown> | null;
	/** Global settings, or `null` if absent. */
	global?: Record<string, unknown> | null;
	/** Environment source (default: `process.env` for `LLAMA_SERVER_URL`). */
	env?: Record<string, string | undefined>;
}

/** A `llamaSettings.servers[]` entry as it may appear in settings JSON. */
interface LlamaServerConfig {
	url?: unknown;
	id?: unknown;
}

/**
 * Splits a raw URL string into processed URLs, mirroring pi-llama-cpp's
 * `parseUrls()`: trims each entry, strips trailing slashes, then drops the
 * ones that are empty or carry no `http(s)` scheme (upstream rejects those
 * with a warning). The trailing-slash stripping is load-bearing: pi-llama-cpp
 * builds its providerIds (and its `id` lookups) from the processed URLs, so
 * this package must process identically for the providerIds to line up.
 */
function normalizeLlamaServerUrl(raw: string): string {
	return raw.trim().replace(/\/+$/, "");
}

export function splitLlamaServerUrls(raw: string): string[] {
	return raw
		.split(";")
		.map(normalizeLlamaServerUrl)
		.filter((url) => url.length > 0 && isServerUrl(url));
}

/** pi-llama-cpp's `ServerUrl.isValid`: llama-server endpoints are http(s) only. */
function isServerUrl(url: string): boolean {
	return /^https?:\/\//i.test(url);
}

/**
 * Resolves the llama.cpp servers and their providerIds from the sources,
 * mirroring pi-llama-cpp's `resolveUrls()`.
 */
export function resolveLlamaServers(sources: DiscoverySources = {}): ResolvedLlamaServer[] {
	const { project = null, global = null, env = {} } = sources;

	// Same shallow merge as pi-llama-cpp's `mergedSettings`.
	const merged: Record<string, unknown> = { ...global, ...project };
	const serverConfigs = extractServerConfigs(merged);

	const urls =
		resolveEnvUrls(env) ??
		resolveServerUrls(serverConfigs) ??
		resolveLegacyUrls(merged) ??
		[DEFAULT_LLAMA_SERVER_URL];

	return urls
		.map((url) => {
			// pi-llama-cpp applies `id` from the merged `llamaSettings.servers`
			// entry whose processed URL matches, whatever the URL's source.
			const config = serverConfigs.find(
				(s) => typeof s.url === "string" && normalizeLlamaServerUrl(s.url) === url,
			);
			return {
				url,
				providerId: typeof config?.id === "string" ? config.id : `${PROVIDER_PREFIX}=${url}`,
			};
		})
		.filter((s, i, all) => all.findIndex((o) => o.providerId === s.providerId) === i);
}

/** A source that produced no usable URL falls through to the next one. */
function nonEmpty(urls: string[]): string[] | null {
	return urls.length > 0 ? urls : null;
}

function resolveEnvUrls(env: Record<string, string | undefined>): string[] | null {
	const raw = env.LLAMA_SERVER_URL;
	if (!raw) return null;
	return nonEmpty(splitLlamaServerUrls(raw));
}

function resolveServerUrls(serverConfigs: LlamaServerConfig[]): string[] | null {
	if (serverConfigs.length === 0) return null;
	return nonEmpty(
		serverConfigs.flatMap((s) =>
			typeof s.url === "string" ? splitLlamaServerUrls(s.url) : [],
		),
	);
}

function resolveLegacyUrls(merged: Record<string, unknown>): string[] | null {
	const raw = merged.llamaServerUrl;
	if (typeof raw !== "string" || raw.length === 0) return null;
	return nonEmpty(splitLlamaServerUrls(raw));
}

function extractServerConfigs(merged: Record<string, unknown>): LlamaServerConfig[] {
	const llama = merged.llamaSettings;
	if (!llama || typeof llama !== "object") return [];
	const servers = (llama as Record<string, unknown>).servers;
	if (!Array.isArray(servers)) return [];
	return servers.filter(
		(s): s is LlamaServerConfig => s !== null && typeof s === "object" && typeof s.url === "string",
	);
}
