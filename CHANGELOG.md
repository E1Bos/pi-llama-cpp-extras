# Changelog

Notable changes are recorded here. Headings use Pi's changelog format (`## [version]`), so Pi
shows the new entries under **Extension Updates** the first time a user launches it after
updating this package. The heading version must match `version` in `package.json`.

## [0.1.2] - 2026-11-08

### Fixed

- The prefill progress bar now appears on a fresh install with no server configured. pi-llama-cpp
  moved its default server from `http://127.0.0.1:8080` to `http://127.0.0.1:9931` in its 0.17.0
  release; this package mirrors that default, so the progress overlay now lands on the provider
  pi-llama-cpp actually registers.

### Changed

- Entries without an `http(s)://` scheme are dropped from every settings source, matching
  pi-llama-cpp's URL validation, so a malformed value falls through to the next source instead of
  producing a provider ID nothing uses.
- Verified against Pi 1.5.0 and pi-llama-cpp 0.21.0. The SSE tee, the `return_progress` request
  flag, and Pi's provider-registration merge all behave as before, so no other behaviour changed.

### Dependencies

- Pi `>=1.0.2` is now required (was `>=0.84.0`), matching what pi-llama-cpp itself requires;
  development dependencies pinned to 1.5.0.
- `engines.node >=22.19.0`, Pi's own floor.
- The README now asks for pi-llama-cpp `>=0.17.0`: older versions still default to port 8080, so
  there the server URL has to be configured explicitly.
- pi-llama-cpp `>=0.17.0` is declared as an optional peer dependency, so npm users get told about
  the requirement. Pi installs packages with `--legacy-peer-deps`, so it is never pulled in
  automatically.

## [0.1.1] - 2026-08-30

### Fixed

- The demo GIF is now part of the published tarball, so it renders on the pi.dev package gallery
  page.

## [0.1.0] - 2026-08-30

### Added

- First release. Live progress on Pi's working message line for llama.cpp requests handled by
  pi-llama-cpp: a prefill bar driven by llama.cpp's `prompt_progress` (`Prefilling... ▓▓▓░░ 40% ·
  3.2s · 1012.7 tok/s`), then a thinking counter (`Working... ~1.2k tok · 8s`). No configuration,
  opt-in by install.
- Works alongside pi-llama-cpp without modifying it: the servers and provider IDs are
  reconstructed from the same settings, and a teed `streamSimple` is overlaid on the provider Pi
  already registered.
- Supports the pi-llama-cpp 0.10.0 settings layout (`llamaSettings.servers[]`, including a custom
  server `id`) as well as the legacy top-level `llamaServerUrl`.
