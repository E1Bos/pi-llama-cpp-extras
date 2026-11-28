# Stale body after compaction, plus the refresh settings surface

Status: ready
Blocked by: none

## Part 1, a bug in the shipped feature (independent of refresh)

`index.ts` clears the captured request body on `session_start` and `session_tree` only. After
`session_compact` the branch is rewritten, so the captured body is pre-compaction and replaying it for
a title evicts the prefix the live session now depends on. Add a `session_compact` handler that clears
`conversation`, and a test that a title fired after compaction does not replay the pre-compaction body.

## Part 2, the config surface

Add to `title-settings.ts`, keeping `readAutoTitle` and `writeAutoTitle` working as wrappers so
existing tests and the `autoTitle` key are untouched:

```ts
interface AutoTitleConfig {
  enabled: boolean;
  retitle: RetitleConfig | undefined;   // undefined means never refresh
}
interface RetitleConfig {
  everyPercent: number;      // default 10, clamped [1, 90]
  growth: number;            // default 1.5, clamped [1, 2]; 1 means fixed steps
  onCompact: boolean;        // default true
  maxRefreshes: number;      // default 8, safety cap only
}
```

Parsing rules, matching the existing "a broken file never silently turns the feature off" rule:

- `retitle` absent, `null`, or `false` means no refresh. No refresh key is a real answer, not a default
- `"retitle": 10` is shorthand for `{ everyPercent: 10 }`
- a value that is present but unusable (string, negative, object with junk keys) falls back to the
  defaults **and is reported**, so `/auto-title status` can name the field it did not understand
- unknown keys are ignored, not fatal

`writeAutoTitleConfig(path, patch)` merges a patch into the existing file without dropping keys another
feature added.

## Command surface

Extend the existing `/auto-title` handler:

- `/auto-title refresh <percent>` writes `everyPercent`, `0` and `off` both turn refresh off
- `/auto-title status` prints the resolved config with the step in tokens, the refreshes used, the
  current context percent, and when the next refresh is due. Print `unknown` where pi reports
  `tokens: null`.

## Tests

- every parse branch above, including the reported-but-defaulted case
- `autoTitle: false` with a `retitle` block present stays off: refresh never outranks the master toggle
- shorthand parse
- the status line for a config whose model reports no context window
- a written file round-trips through `readAutoTitleConfig`

## Notes

The clamp constants that turn a percentage into a usable token step live in `title.ts` and land in
ticket 04, not here. This ticket only parses and stores what the user wrote.
