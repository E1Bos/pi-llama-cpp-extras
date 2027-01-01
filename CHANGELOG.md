# Changelog

## [1.2.1] - 2027-01-01

### Fixed

- Normalized configured server URLs before matching custom provider IDs, including trailing slashes and surrounding whitespace.
- Applied lint fixes and cleaned up stale source documentation.

### Changed

- Removed duplicated progress and request-handling code and dead code.
- Updated Pi development dependencies to 1.11.0, TypeScript to 7.1.2, Vitest to 5.1.2, and @types/node to 26.6.12.

### Tests

- Added regression coverage for normalized server URLs and working progress tracking.

## [1.2.0] - 2026-11-28

### Added

- Automatic session titles: The model running via `llama.cpp` names the session after the first turn.
  - Title requests preserve the server's conversation cache, and manually named sessions are protected from automatic renaming.
  - Use `/auto-title` to toggle (off by default), `/auto-title now` to manually trigger a rename, or `on`/`off`/`status` to manage settings.
- Refactored progress and thinking counter: The implementation now uses `onProviderStreamEvent` to ensure `pi` and other extensions receive every chunk.

### Fixed

- Progress and Thinking Counter
  - Improvements to the thinking counter:
    - No longer swallowed when a request ends in a tool call.
    - Handles servers that do not emit `prompt_progress`.
    - Waits for prefill to finish.

### Changed

- Prefill line metrics (ETA and tok/s) are calculated as a running average of the current request.
- The prefill bar now defaults to the `pi-llama-cpp` port 9931 instead of 8080.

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
