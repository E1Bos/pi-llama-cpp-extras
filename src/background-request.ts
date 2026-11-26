/**
 * Marker for requests this package started on its own, as opposed to requests
 * Pi's agent loop started for the user (ticket 02's title request).
 *
 * The problem it solves: the progress display is one shared slot, and our
 * `streamSimple` overlay is keyed by provider and `api`, not by caller, so any
 * request to a llama.cpp provider runs through it. Without a marker, a
 * background request would drive the working message line and clear whatever a
 * real turn had drawn there.
 *
 * Pi hands the options object through to the `streamSimple` we register:
 * `ModelRuntime.prepareRequest` only strips `transformHeaders` and keeps
 * everything else (`@earendil-works/pi-coding-agent/dist/core/model-runtime.js:474`),
 * and the composed provider passes it verbatim (`provider-composer.js:378`).
 * So a per-request marker tells the overlay which stream is background work,
 * with no global time window that could swallow a real turn's progress.
 *
 * Pi-ai's `SimpleStreamOptions` does not model the key, which is why marking
 * returns an intersection type and the overlay strips the key again before
 * handing options to pi-ai, so it never reaches a request body.
 */

/** Option key carried by background requests started by this package. */
export const BACKGROUND_REQUEST_KEY = "piLlamaCppExtrasBackground" as const;

/** Shape added to request options by {@link markBackgroundRequest}. */
export type BackgroundRequestMarker = { [BACKGROUND_REQUEST_KEY]?: true };

/** Copy `options` with the background marker attached. */
export function markBackgroundRequest<T extends object>(options: T): T & BackgroundRequestMarker {
	return { ...options, [BACKGROUND_REQUEST_KEY]: true };
}

/** Whether `options` (of any shape, from any caller) carries the marker. */
export function isBackgroundRequest(options: unknown): boolean {
	if (typeof options !== "object" || options === null) return false;
	return (options as BackgroundRequestMarker)[BACKGROUND_REQUEST_KEY] === true;
}

/** Drop the marker before handing options to pi-ai or another owner's code. */
export function withoutBackgroundRequest<T extends object>(options: T): T {
	const { [BACKGROUND_REQUEST_KEY]: _marker, ...rest } = options as T & BackgroundRequestMarker;
	return rest as T;
}
