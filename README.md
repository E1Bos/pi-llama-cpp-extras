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

`/auto-title status` shows the current state and the settings file. `/auto-title on` and `/auto-title off` switch it. On is the default, so installing this package does add a small request after your first turn; `off` means it never touches session titles and never asks.

- **Once per session.** It waits for the turn to settle instead of firing when you submit, so it does not queue behind your own request for a llama.cpp server slot.
- **Cheap.** No thinking, 24 output tokens, and a newline stop, so the reply is a label rather than a paragraph.
- **Yours.** A session you named yourself, with `/name` or in the resume picker, is never renamed. A rename that lands while the title is on its way still wins.
- **Local only.** It runs when the session's model is on a llama.cpp server this package resolved. Sessions on other providers are left alone.

Whatever the model returns is cleaned before use: first line only, quotes and markdown stripped, at most 40 characters. If a request fails or comes back empty you get one warning, then it stops trying for that session.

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

Auto-title listens for `agent_settled`, reads the first prompt and first answer out of the session file, calls the loaded model through pi's model registry, and names the session. Its own request carries a private option as a marker; the same overlay reads it, skips the progress trackers for that request, and strips the marker before handing options to pi-ai. Without that handshake a title request would draw on the working message line and clear whatever the real turn had put there.

## Development

```bash
npm test
npm run typecheck
```

Tested on pi `1.6.1` and pi-llama-cpp `0.21.0`.

## License

MIT
