# Changelog

Notable changes are recorded here. Headings use Pi's changelog format (`## [version]`), so Pi
shows the new entries under **Extension Updates** the first time a user launches it after
updating this package. The heading version must match `version` in `package.json`.

## [1.3.0] - Unreleased

### Added

- Automatic session titles. A session with no name is listed by its first prompt, so after the first
  turn settles this package asks the model the session already uses for a short label and names the
  session with it. `/auto-title on|off|status` switches it and prints the settings file, which lives
  at `<agent-dir>/extensions/pi-llama-cpp-extras.json`. On by default, so installing this package
  adds one request per new session, and only for sessions on a llama.cpp server this package
  resolved. It covers the TUI and RPC hosts such as pi web, and leaves scripted `--print` and
  `--mode json` runs alone. Sessions you named yourself are never renamed, and a rename that lands
  mid-request still wins.

  The title request replays the request body Pi just sent and appends one turn asking for a title,
  instead of opening a new conversation. Local engines reuse KV by longest common prefix, so a
  separate title prompt would evict the session and make the user's next message re-prefill it in
  full; replaying keeps both on the cached prefix. Measured on a local engine: 61 tokens prefilled
  for the title and 88 of 1130 for the next message, against a full re-prefill with the separate
  prompt.

- `/auto-title now` asks for a fresh label for the session you are in and renames it with the answer,
  whether or not it already had one, including a name you typed yourself. It exists for a session that
  drifted from the label it earned on its first turn, and for one whose first turn was a throwaway test.
  The notice shows the old label and the new one, so a label you liked can be retyped from it. It works
  with the toggle off (`off` now means "never touches titles on its own"), spends none of the
  three-launch budget, and refuses while a turn is running, because these servers serialise request
  slots and pi runs extension commands immediately even mid-turn. Like the automatic path it replays the
  session's own request body, and refuses rather than falling back to a fresh excerpt when it has not
  seen one: that shape prefills a new conversation, which costs the next message a full re-prefill, and
  it describes only the first turn.

### Changed

- Renamed the exported entry factory `createProgressEntry` to `createEntry` (its deps type is
  `EntryDeps`), since one factory now wires both extras onto one provider set. Only affects code
  that imported the factory by name; `pi install` is unchanged.
- Replaced byte-level SSE tee with `onProviderStreamEvent` chunk observer. The progress display
  now reads parsed chunks directly from pi-ai's event callback — the custom fetch wrapper, the
  ReadableStream tee, and the raw SSE line-buffering are gone; underlying code is ~200 lines
  simpler.
- Entries without an `http(s)://` scheme are dropped from every settings source, matching
  pi-llama-cpp's URL validation, so a malformed value falls through to the next source instead of
  producing a provider ID nothing uses.

### Fixed

- The prefill progress bar now appears on a fresh install with no server configured. pi-llama-cpp
  moved its default server from `http://127.0.0.1:8080` to `http://127.0.0.1:9931` in its 0.17.0
  release; this package mirrors that default, so the progress overlay now lands on the provider
  pi-llama-cpp actually registers.

- The thinking counter activates after prefill completes instead of being corrupted by reasoning
  deltas emitted during prefill, and it is no longer swallowed when a request ends in a tool call.

- The progress overlay no longer replaces the caller's `onProviderStreamEvent`; pi's
  `provider_stream_event` dispatch, and other extensions listening on it, keep receiving every
  chunk for llama.cpp models.

- A title is no longer built from a request body captured before a compaction. The captured body was
  dropped on a new or resumed session and on a rewind through `/tree`, but not on compaction, which also
  rewrites the branch. A title fired after one replayed a transcript the session no longer has, and
  evicted the post-compaction prefix it now depends on. Compaction clears the capture too.

- Cancelling a title request stopped handing back a launch it never spent. A request cancelled because
  the user started a new turn returns its attempt to the three-per-session budget, but a manual
  `/auto-title now` was never charged to that budget, so cancelling one used to raise the automatic
  path's ceiling by one.

- The thinking counter works with servers that never emit `prompt_progress`; it no longer waits
  for a prefill completion signal that would never arrive.

- Verified against Pi 1.6.1 and pi-llama-cpp 0.21.0. The `return_progress` request flag and Pi's
  provider-registration merge all behave as before, so no other behaviour changed.

### Dependencies

- Pi `>=1.0.2` is now required (was `>=0.84.0`), matching what pi-llama-cpp itself requires;
  development dependencies pinned to 1.6.1.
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
