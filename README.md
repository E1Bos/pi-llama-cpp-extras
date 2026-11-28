# pi-llama-cpp-extras

Extras for the [pi-llama-cpp](https://github.com/gsanhueza/pi-llama-cpp) Pi extension.

Requires `pi-llama-cpp >= 0.17.0` to be installed (older versions work when a server URL is configured explicitly). This package installs alongside pi-llama-cpp and adds extras without forking it. The progress display needs no switch; automatic session titles are off after install and come on with `/auto-title`.

## Demo

![Live progress display](docs/media/progress-demo.gif)

## Live progress display

Shows live progress on pi's working message line (`⏼ Working…`) while a llama.cpp request is running.

- **Prefill.** Progress bar driven by llama.cpp's `prompt_progress` SSE field:
  `Prefilling… ▓▓▓░░░ 40% · 3.2s · 1012.7 tok/s`
- **Thinking.** Token counter while the model reasons:
  `Working… ~1.2k tok · 8s`

No configuration needed. The display appears automatically on any request sent to a llama.cpp server managed by pi-llama-cpp and clears itself when the request finishes. With multiple servers configured, the line reflects whichever request is active.

## Automatic session titles

A session with no name is listed by its first prompt, which is how "Chat" and "Debug this" end up as session names. After the first turn settles, this package asks the model the session already uses for a short label and names the session with it.

It runs in the TUI and in RPC hosts such as pi web. Scripted runs (`pi --print`, `--mode json`) are left alone: their sessions are usually throwaway, and naming them spends the same GPU time as naming something you are looking at.

`/auto-title` with no argument toggles it on and off; `/auto-title on` and `/auto-title off` set it explicitly, and `/auto-title status` shows the current state and the settings file. Off is the default, so installing this package does nothing until you opt in. `/auto-title now` asks for a fresh label for the session you are in and renames it, whether or not it already had one, and works with the toggle off.

- **It keeps your prompt cache.** The request continues the conversation the server is already holding, so it prefills a few dozen tokens and your next message keeps its cache. A title request written as its own small prompt looks harmless and is not: it wipes the prefix, and the next message re-evaluates the whole session. Measured on a local engine, the same follow-up message cost 1601 of 1601 tokens with a separate title prompt and 88 of 1130 with this one.
- **Once per session.** It waits for the turn to settle instead of firing when you submit, so it does not queue behind your own request for a server slot. `/auto-title now` is the exception, and it refuses while a turn is running for the same reason.
- **Bounded.** At most two requests per launch, a 512-token thinking budget inside a 768-token output ceiling, three launches at most per session, six requests at most started for one session (a launch cancelled by your next message hands its attempt back, and without the hard ceiling that refund would never run out), and one warning per kind of failure. `/auto-title now` is bounded by none of them, because a request you typed is not the loop the caps exist to stop.
- **Stops when the session outgrows the server.** The title request replays the whole conversation, so a long session can be rejected for not fitting the context, and that does not heal by trying again. You get one notice saying so, and titling for that session stops, `/auto-title now` included. Compacting the session starts it again, because that is the fix the notice recommends.
- **Yours.** A session you named yourself, with `/name` or in the resume picker, is never renamed on its own. A rename that lands while the title is on its way still wins, even for `/auto-title now`. Clearing a name puts the session back in the pool, whoever put it there.
- **Relabel on request.** A session can drift from the label it earned on its first turn, and a label you liked can be worth getting back. `/auto-title now` prints the old label and the new one, so the old one can be retyped from the notice, and `/name` is the undo. In a session this package has not seen a request for yet, usually one you resumed, it asks for one message first: see below.
- **Local only.** It runs when the session's model is on a llama.cpp server this package resolved. Sessions on other providers are left alone.

Whatever the model returns is cleaned before use: first line only, quotes and markdown stripped, at most 40 characters. A replay would otherwise inherit whatever thinking level the session was running at, so the request budgets its own reasoning. If it fails or comes back with something that is not a label, you get one warning naming which kind of failure it was, then it stops trying for that session.

## Installation

```bash
pi install npm:pi-llama-cpp-extras
```

It reads the same server configuration pi-llama-cpp uses (`llamaSettings.servers` or the legacy `llamaServerUrl`). With nothing configured it falls back to pi-llama-cpp's own default, `http://127.0.0.1:9931`.

`/auto-title` writes `<agent-dir>/extensions/pi-llama-cpp-extras.json`, which holds `{ "autoTitle": true | false }` and is read on every check, so editing it takes effect without a reload. Deleting the file restores the default (off).

## Requirements

- pi `>= 1.0.2`
- pi-llama-cpp `>= 0.17.0`, declared as an optional peer dependency. Without it this package loads
  and does nothing, because no model points at the providers it overlays.

## How it works

pi-llama-cpp registers one provider per llama.cpp server without a `streamSimple`. This package reconstructs the same server list from the same settings and registers a `streamSimple` overlay on the same provider IDs. Pi's provider merge composes the two, so requests stream through this package's wrapper, which reuses the built-in OpenAI-completions stream and observes each parsed chunk via pi-ai's `onProviderStreamEvent` callback, chaining to any handler pi passed along. A `before_provider_request` handler scopes `return_progress: true` onto llama.cpp requests, so the servers emit `prompt_progress`.

Auto-title listens for `agent_settled` and names the session from a reply by the model it already used. Pi hands extensions the exact request body an agent turn is about to send, so this package keeps a copy of the last one and replays it with a single extra turn asking for a title. Replaying rather than rebuilding is the point: every OpenAI-compatible local engine reuses KV by longest common prefix, and a title prompt written from scratch shares no prefix with the session, so it discards the cached conversation and the user's next message pays for it. Replaying the body plus one turn keeps both on the cached prefix (measured on a local engine: the title request reuses 424 of its 485 prompt tokens). Credentials come from pi's model registry and the request goes straight to the provider's endpoint, which also keeps it off the progress line.

The request caps its own thinking, because a replay inherits whatever thinking level the session was running at and a title is a handful of tokens after a long chain of thought. The cap is a token budget (`reasoning_budget_tokens`, llama.cpp's own field) rather than a thinking switch: switches that reach the chat template re-render the prompt and throw away the cache the replay exists to protect, which is measured rather than assumed. The reply is judged before it becomes your session's name: refusals, preambles, JSON, markdown fences and clipped prose are rejected, and a fenced answer is unwrapped to the label inside it. A rejected answer gets one retry in wording that rules out the two answers a tool loop produces, and only the appended turn differs between attempts, so the retry stays on the cached prefix. If it still fails, the notice says which of those failures it was.

`/auto-title now` runs the same replay, and only the replay. With no captured body to continue this module declines, on both paths, rather than writing a prompt from scratch: that shape prefills a new conversation, which costs your next message a full re-prefill, and it describes only the session's first turn. The captured body is dropped whenever the conversation it described stops being the live one: on a new or resumed session, a rewind through `/tree`, a compaction, and any model change, since the body still names the model you left and a router would load it in answer.

## Development

```bash
npm test
npm run typecheck
```

Tested on pi `1.6.1` and pi-llama-cpp `0.21.0`.

## License

MIT
