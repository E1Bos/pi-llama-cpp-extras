# pi-llama-cpp-extras

Extras for the [pi-llama-cpp](https://github.com/gsanhueza/pi-llama-cpp) Pi extension.

Requires `pi-llama-cpp >= 0.17.0` to be installed (older versions work when a server URL is configured explicitly). This package installs alongside pi-llama-cpp and adds extras without forking it. The progress display needs no switch; automatic session titles are on after install and come off with `/auto-title off`.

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

`/auto-title status` shows the current state and the settings file. `/auto-title on` and `/auto-title off` switch it. On is the default, so installing this package does add a small request after your first turn; `off` means it never touches session titles on its own. `/auto-title now` asks for a fresh label for the session you are in and renames it, whether or not it already had one, and works with the toggle off.

- **It keeps your prompt cache.** The request continues the conversation the server is already holding, so it prefills a few dozen tokens and your next message keeps its cache. A title request written as its own small prompt looks harmless and is not: it wipes the prefix, and the next message re-evaluates the whole session. Measured on a local engine, the same follow-up message cost 1601 of 1601 tokens with a separate title prompt and 88 of 1130 with this one.
- **Once per session.** It waits for the turn to settle instead of firing when you submit, so it does not queue behind your own request for a server slot. `/auto-title now` is the exception, and it refuses while a turn is running for the same reason.
- **Bounded.** One request, 2048 output tokens so a thinking model has room to think, three launches at most per session, and one warning if it fails. `/auto-title now` is not bounded by the three, because a request you typed is not the loop the cap exists to stop.
- **Yours.** A session you named yourself, with `/name` or in the resume picker, is never renamed on its own. A rename that lands while the title is on its way still wins, even for `/auto-title now`.
- **Relabel on request.** A session can drift from the label it earned on its first turn, and a label you liked can be worth getting back. `/auto-title now` prints the old label and the new one, so the old one can be retyped from the notice, and `/name` is the undo.
- **Local only.** It runs when the session's model is on a llama.cpp server this package resolved. Sessions on other providers are left alone.

Whatever the model returns is cleaned before use: first line only, quotes and markdown stripped, at most 40 characters. The request inherits the session's thinking level. If it fails or comes back empty you get one warning, then it stops trying for that session.

## Installation

```bash
pi install npm:pi-llama-cpp-extras
```

It reads the same server configuration pi-llama-cpp uses (`llamaSettings.servers` or the legacy `llamaServerUrl`). With nothing configured it falls back to pi-llama-cpp's own default, `http://127.0.0.1:9931`.

`/auto-title` writes `<agent-dir>/extensions/pi-llama-cpp-extras.json`, which holds `{ "autoTitle": true | false }` and is read on every check, so editing it takes effect without a reload. Deleting the file restores the default (on).

## Requirements

- pi `>= 1.0.2`
- pi-llama-cpp `>= 0.17.0`, declared as an optional peer dependency. Without it this package loads
  and does nothing, because no model points at the providers it overlays.

## How it works

pi-llama-cpp registers one provider per llama.cpp server without a `streamSimple`. This package reconstructs the same server list from the same settings and registers a `streamSimple` overlay on the same provider IDs. Pi's provider merge composes the two, so requests stream through this package's wrapper, which reuses the built-in OpenAI-completions stream and observes each parsed chunk via pi-ai's `onProviderStreamEvent` callback, chaining to any handler pi passed along. A `before_provider_request` handler scopes `return_progress: true` onto llama.cpp requests, so the servers emit `prompt_progress`.

Auto-title listens for `agent_settled` and names the session from a reply by the model it already used. Pi hands extensions the exact request body an agent turn is about to send, so this package keeps a copy of the last one and replays it with a single extra turn asking for a title. Replaying rather than rebuilding is the point: every OpenAI-compatible local engine reuses KV by longest common prefix, and a title prompt written from scratch shares no prefix with the session, so it discards the cached conversation and the user's next message pays for it. Replaying the body plus one turn keeps both on the cached prefix. Credentials come from pi's model registry and the request goes straight to the provider's endpoint, which also keeps it off the progress line.

`/auto-title now` runs the same replay, and only the replay. A fresh excerpt body is the one request shape this module forbids, so a manual call in a session that has not sent a message since it was resumed refuses and asks for one message first, rather than evicting the session's cache to label it from its first turn. The captured body is dropped whenever the conversation it described stops being the live one: on a new or resumed session, a rewind through `/tree`, and a compaction.

## Development

```bash
npm test
npm run typecheck
```

Tested on pi `1.6.1` and pi-llama-cpp `0.21.0`.

## License

MIT
