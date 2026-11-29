# Changelog

## [Unreleased]

### Fixed

- **Lost prompt cache on Gemma (and similar) servers with thinking models.** Pi replays every
  assistant turn's thinking, and Gemma-family chat templates render it only for the current turn.
  At each turn boundary — and at every auto-title replay, which appends a user turn — the shared
  prefix re-rendered without those thinking blocks, so the server dropped the cache and the whole
  session re-prefilled. Agent requests now send `chat_template_kwargs` with
  `preserve_reasoning`/`preserve_thinking` (basalt and llama.cpp name it differently; unknown keys
  are ignored), keeping earlier thinking rendered, and the title replay inherits the same kwargs
  from the captured body. Fixes the per-turn re-prefill and the auto-title re-prefill on
  basalt/Gemma 4; see `.scratch/auto-title-reprefill/diagnosis.md`.
- **Auto-title failing on llama.cpp with thinking models.** The title request sent `stop: ["\n"]`, and
  llama.cpp matches request stop strings against the raw generated stream, before it parses thinking out of
  it. With thinking on, the request ended at the first newline inside the thought block: `content` came back
  empty next to a full `reasoning_content` (`the model thought without ever writing a title`), or, on Gemma
  4, came back as unparsed `<|channel>thought`, which `cleanTitle` turned into the session name. The title
  request now sends no stop sequence of its own, and a stop the agent request itself carried is still
  inherited. `classifyTitle` rejects a reply that opens with a thinking marker as the new `unparsed` kind
  rather than naming the session from it; the `structured` kind is gone, since markup or JSON in a reply is
  whatever `cleanTitle` can read out of it, not a server failure. Verified against llama.cpp v1.0.0 and
  basalt; see `.scratch/parse-errors.md`.

## [1.2.0] - 2026-11-28

### Added

- **Automatic session titles**: The model running via `llama.cpp` names the session after the first turn.
  - Title requests preserve the server's conversation cache, and manually named sessions are protected from automatic renaming.
  - Use `/auto-title` to toggle (off by default), `/auto-title now` to manually trigger a rename, or `on`/`off`/`status` to manage settings.
- **Refactored progress and thinking counter**: The implementation now uses `onProviderStreamEvent` to ensure `pi` and other extensions receive every chunk.

### Changed

- Prefill line metrics (ETA and tok/s) are calculated as a running average of the current request.
- The prefill bar now defaults to the `pi-llama-cpp` port 9931 instead of 8080.

### Fixed

**Progress and Thinking Counter**
- Improvements to the thinking counter:
  - No longer swallowed when a request ends in a tool call.
  - Handles servers that do not emit `prompt_progress`.
  - Waits for prefill to finish.

### Dependencies

- Bumped the Pi requirement to `>=1.5.0`.
- Added `pi-llama-cpp >=0.23.2` as an optional peer dependency.
- Updated dev dependencies to `@earendil-works/pi-ai` / `@earendil-works/pi-coding-agent` `^1.7.0`.
- Updated Node.js engine requirement to `>=22.19.0`.

## [0.1.1] - 2026-08-30

### Fixed

- The demo GIF is part of the published tarball, so it renders on the pi.dev package page.

## [0.1.0] - 2026-08-30

### Added

- First release: live progress on Pi's working message line for llama.cpp requests handled by
  pi-llama-cpp. A prefill bar driven by `prompt_progress` (`Prefilling... ▓▓▓░░ 40% · 3.2s ·
  1012.7 tok/s`), then a thinking counter (`Working... ~1.2k tok · 8s`). No configuration.
- Works alongside pi-llama-cpp without modifying it: servers and provider IDs are reconstructed from
  the same settings, and a teed `streamSimple` is overlaid on the provider Pi registered.
- Reads the pi-llama-cpp 0.10.0 settings layout (`llamaSettings.servers[]`, custom `id` included)
  and the legacy top-level `llamaServerUrl`.
