# Replace the terminal titled flag with ownership

Status: ready
Blocked by: none

## Why

`state.titled = true` in `auto-title.ts` is terminal. It is exactly what a refresh has to undo, so this
refactor lands before any refresh logic and is behavior-preserving on its own.

## Change

Replace `titled: boolean` with `ownedName: string | undefined`, the exact name we last wrote.

- `session_info_changed` where `event.name === ownedName` is our own echo. `setSessionName()` emits the
  event synchronously (pi `1.6.1`, `agent-session.js:3351`), so this case is reached on every write and
  must not be mistaken for a takeover.
- Any other name means the user took the session over: `/name`, the resume picker, the pi web sidebar,
  or another extension. Set `manual = true` and abort. That stays permanent.
- Immediately before writing, require `pi.getSessionName() === ownedName`. On the first title
  `ownedName` is `undefined`, so this reduces to today's `!== undefined` check and keeps the existing
  guarantee that a rename landing mid-request still wins.

Keep the `epoch` counter and the `abortInflight` rules untouched. They are what stops a reply from an
abandoned session naming the session the user switched to, and refresh needs that intact.

## Tests

The existing takeover tests should pass with little more than a rename. Add:

- our own write does not set `manual`
- a rename arriving during a later request to the string we ourselves wrote is our echo, not a takeover
- a rename to any other string during a later request does mean takeover and stops everything
- `ownedName` resets on `session_start`, including for `resume` and `fork`

## Note

Do not add refresh behaviour here. If this ticket cannot be merged as a no-op refactor, the boundary is
in the wrong place.
