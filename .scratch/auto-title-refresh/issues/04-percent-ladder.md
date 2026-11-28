# The context ladder

Status: ready
Blocked by: 01, 03

## What lands

The clock. On `agent_settled`, decide whether a refresh is due, using the config from ticket 01 and the
request from ticket 03.

## The ladder

Per session:

```
lastTitlePercent   percent at the moment the current name was written
stepPercent        starts at everyPercent, multiplied by growth after every check
```

Due when `percent` is known and at least `lastTitlePercent` plus the current step expressed as a
percentage of the context window.

**Clamp the step in tokens.** A percentage alone is meaningless across window sizes, and this ticket is
the one that makes the unit honest. pi-llama-cpp reads `contextWindow` from the server's `/props` or
`/v1/models` (`src/servers/legacyServer.ts:54`, `FALLBACK_CTX = 128000`), and the server here advertises
`n_ctx: 524288`. Twenty percent of that is 105k tokens, so an unclamped ladder never fires.

```
stepTokens = clamp(stepPercent / 100 * contextWindow, REFRESH_MIN_STEP_TOKENS, REFRESH_MAX_STEP_TOKENS)
REFRESH_MIN_STEP_TOKENS = 2000
REFRESH_MAX_STEP_TOKENS = 32000
```

Widen the step after every check, `UNCHANGED` included, bounded by `growth`. That is the documented cost
of a cheap nothing-changed path: drift at 45% with the next check at 60% waits until 60%.

Keep the decision a pure function in `title.ts` so the ladder is arithmetic under test rather than event
timing under test.

## Cases that must not misfire

- `getContextUsage()` is `undefined`, or `contextWindow <= 0`: warn once with a new `no-context-window`
  kind. A configured percentage that can never be measured deserves one message rather than silence. Do
  not check again.
- `percent` is `null`, which pi reports after compaction until a reply carries usage
  (`agent-session.js:3620-3639`): skip this settle, spend no budget, check again on the next settle.
- `percent` fell below `lastTitlePercent` (rewind, `/tree`, compaction): re-baseline to `percent` plus
  the current step rather than leaving an unreachable threshold.
- `maxRefreshes` reached: stop. It guards against a misreported estimate and is not the main ceiling.
  The ladder running out below 100% is the ceiling.
- the master toggle is read on every settle and outranks everything, as it is today.

## Compaction

`session_compact` sets `dueAfterNextSettle`, resets `stepPercent` to `everyPercent`, and clears
`lastTitlePercent`. Fire on the next `agent_settled`, not on the event: the captured body is stale until
then, and percent is `null` until then. This is the best refresh available, because after compaction the
model's own context is pi's summary of the session.

## Tests

- default config never refreshes
- a refresh fires at the due step and not before
- the geometric ladder widens after `UNCHANGED` as well as after a write
- the clamp, at an 8k window and at a 512k window
- `tokens: null` skips without spending budget, then fires once usage is known
- no `contextWindow` warns once and stops
- percent dropping below the baseline re-baselines
- `onCompact` fires exactly one refresh per compaction, and only after the next settle
- a new `session_start` resets the ladder
