import { streamSimple as openaiCompletionsStreamSimple } from "@earendil-works/pi-ai/compat";
import type {
	Api,
	Model,
	SimpleStreamOptions,
	TranscriptContext,
	AssistantMessageEventStream,
} from "@earendil-works/pi-ai";
import {
	PrefillProgressTracker,
	WorkingProgressTracker,
	WorkingMessageDisplay,
} from "./progress";
import { isBackgroundRequest, withoutBackgroundRequest } from "./background-request";

/**
 * Build a `streamSimple` handler that drives pi's working message line
 * through the generation phases (prefill bar → throughput counter → default)
 * using pi-ai's `onProviderStreamEvent` callback instead of byte-level SSE
 * tee-ing. The built-in openai-completions stream is reused; we only add
 * a chunk-level observer via `options.onProviderStreamEvent`, chained to
 * any handler the caller passed so `provider_stream_event` extension
 * events keep flowing to other listeners.
 *
 * Each call creates fresh trackers (state is per-request, so concurrent
 * requests don't interfere) and wires them to the shared display. The
 * built-in OpenAI-completions streamSimple still assembles the response
 * from the same chunks, so model output is unaffected.
 *
 * Requests this package started itself (the title request, marked in
 * `background-request.ts`) take a shortcut past the trackers. This overlay is
 * keyed by provider and `api`, not by caller, so without the marker a title
 * request would drive the working message line and clear whatever a real turn
 * had drawn there.
 *
 * `stream.result()` resolves on the stream's terminal event (done, error,
 * or abort), so both trackers are finished and the working message is
 * cleared on completion, error, and abort alike.
 */
export function createProgressStreamSimple(
	display: WorkingMessageDisplay,
): (
	model: Model<Api>,
	context: TranscriptContext,
	options?: SimpleStreamOptions,
) => AssistantMessageEventStream {
	return (model: Model<Api>, context: TranscriptContext, options?: SimpleStreamOptions) => {
		// Background work: forward to the built-in stream untouched, minus our
		// marker, and never touch the display.
		if (isBackgroundRequest(options)) {
			return openaiCompletionsStreamSimple(
				model as Model<"openai-completions">,
				context,
				withoutBackgroundRequest(options as SimpleStreamOptions),
			);
		}

		const working = new WorkingProgressTracker((message) => display.set(message));
		display.start();

		let prefillDone = false;
		let gateActive = false; // gate: start feeding generator tracker only after prefill finishes

		// Flip the thinking gate when prefill completes (null signal).
		const onPrefillUpdate = (message: string | null) => {
			if (!prefillDone && message === null) {
				prefillDone = true;
				gateActive = true;
			}
			display.set(message);
		};

		const prefill = new PrefillProgressTracker(onPrefillUpdate);

		// Observe one parsed chunk: prefill progress at the chunk root,
		// then (once prefill is done) the choice delta.
		const observeChunk = (chunk: unknown): void => {
			if (!chunk || typeof chunk !== "object") return;
			const c = chunk as Record<string, unknown>;

			// prompt_progress comes from llama.cpp's SSE; it survives
			// into the parsed chunk because the OpenAI SDK yields raw
			// JSON objects — no field-stripping.
			if (c.prompt_progress) {
				prefill.feed(c.prompt_progress as NonNullable<typeof c.prompt_progress>);
			}

			// Prefill chunks also carry an empty choices array, so we
			// can't distinguish them from real content/thinking chunks
			// by the delta alone. Only start feeding the thinking
			// tracker once prefill has finished. A server that never
			// reports prompt_progress has no observable prefill phase,
			// and the completion signal the gate waits for would never
			// arrive: open the gate on its first chunk instead.
			if (!gateActive && !prefill.hasReceivedProgress()) {
				gateActive = true;
			}
			if (!gateActive) return;

			// choices[0].delta carries reasoning deltas for thinking-phase
			// tracking and content deltas that signal the answer phase.
			const choices = c.choices as Array<{ delta?: Record<string, unknown> }> | undefined;
			const delta = choices?.[0]?.delta;
			if (delta) {
				working.feed(delta);
			}
		};

		// Pi hands provider streams its own `onProviderStreamEvent` (the
		// dispatcher for `provider_stream_event` extension events). The
		// custom-provider contract requires honoring every options field we
		// don't own, so chain to the caller's handler after observing —
		// other extensions keep seeing every chunk.
		const forwardTo = options?.onProviderStreamEvent;

		const stream = openaiCompletionsStreamSimple(
			model as Model<"openai-completions">,
			context,
			{
				...options,
				onProviderStreamEvent(chunk: unknown, chunkModel: Model<Api>) {
					observeChunk(chunk);
					return forwardTo?.(chunk, chunkModel);
				},
			},
		);

		void stream.result().then(() => {
			prefill.finish();
			working.finish();
			display.finish();
		});

		return stream;
	};
}
