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
	ThinkingProgressTracker,
	WorkingMessageDisplay,
} from "./progress";

/**
 * Build a `streamSimple` handler that drives pi's working message line
 * through the generation phases (prefill bar → thinking counter → default)
 * using pi-ai's `onProviderStreamEvent` callback instead of byte-level SSE
 * tee-ing. The built-in openai-completions stream is reused; we only add
 * a chunk-level observer via `options.onProviderStreamEvent`.
 *
 * Each call creates fresh trackers (state is per-request, so concurrent
 * requests don't interfere) and wires them to the shared display. The
 * built-in OpenAI-completions streamSimple still assembles the response
 * from the same chunks, so model output is unaffected.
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
		const thinking = new ThinkingProgressTracker((message) => display.set(message));
		display.start();

		let prefillDone = false;
		let thinkingActive = false; // gate: start feeding thinking tracker only after prefill finishes

		// Flip the thinking gate when prefill completes (null signal).
		const onPrefillUpdate = (message: string | null) => {
			if (!prefillDone && message === null) {
				prefillDone = true;
				thinkingActive = true;
			}
			display.set(message);
		};

		const prefill = new PrefillProgressTracker(onPrefillUpdate);
		const stream = openaiCompletionsStreamSimple(
			model as Model<"openai-completions">,
			context,
			{
				...options,
				onProviderStreamEvent(chunk: unknown) {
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
					// tracker once prefill has finished.
					if (!thinkingActive) return;

					// choices[0].delta carries reasoning deltas for thinking-phase
					// tracking and content deltas that signal the answer phase.
					const choices = c.choices as Array<{ delta?: Record<string, unknown> }> | undefined;
					const delta = choices?.[0]?.delta;
					if (delta) {
						thinking.feed(delta);
					}
				},
			},
		);

		void stream.result().then(() => {
			prefill.finish();
			thinking.finish();
			display.finish();
		});

		return stream;
	};
}
