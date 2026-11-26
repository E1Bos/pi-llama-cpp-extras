# pi-llama-cpp-extras

Extras for the [pi-llama-cpp](https://github.com/gsanhueza/pi-llama-cpp) Pi extension.

Requires `pi-llama-cpp >= 0.17.0` to be installed (older versions work when a server URL is configured explicitly). This package installs alongside pi-llama-cpp and adds opt-in extras without forking it.

## Demo

![Live progress display](docs/media/progress-demo.gif)

## Live progress display

Shows live progress on pi's working message line (`⏼ Working…`) while a llama.cpp request is running.

- **Prefill.** Progress bar driven by llama.cpp's `prompt_progress` SSE field:
  `Prefilling… ▓▓▓░░░ 40% · 3.2s · 1012.7 tok/s`
- **Thinking.** Token counter while the model reasons:
  `Working… ~1.2k tok · 8s`

No configuration needed. The display appears automatically on any request sent to a llama.cpp server managed by pi-llama-cpp and clears itself when the request finishes. With multiple servers configured, the line reflects whichever request is active.

## Installation

```bash
pi install npm:pi-llama-cpp-extras
```

No settings of its own. It reads the same server configuration pi-llama-cpp uses (`llamaSettings.servers` or the legacy `llamaServerUrl`). With nothing configured it falls back to pi-llama-cpp's own default, `http://127.0.0.1:9931`.

## Requirements

- pi `>= 1.0.2`
- pi-llama-cpp `>= 0.17.0`, declared as an optional peer dependency. Without it this package loads
  and does nothing, because no model points at the providers it overlays.

## How it works

pi-llama-cpp registers one provider per llama.cpp server without a `streamSimple`. This package reconstructs the same server list from the same settings and registers a `streamSimple` overlay on the same provider IDs. Pi's provider merge composes the two, so requests stream through this package's wrapper, which reuses the built-in OpenAI-completions stream and observes each parsed chunk via pi-ai's `onProviderStreamEvent` callback, chaining to any handler pi passed along. A `before_provider_request` handler scopes `return_progress: true` onto llama.cpp requests, so the servers emit `prompt_progress`.

## Development

```bash
npm test
npm run typecheck
```

Tested on pi `1.6.1` and pi-llama-cpp `0.21.0`.

## License

MIT
