# Context overflow guard, README, CHANGELOG, ADR

Status: ready
Blocked by: 04

## The guard

A replayed body plus the appended turn plus `max_tokens` can exceed the server's real `n_ctx`, and
llama.cpp answers HTTP 400 with a context-size message. Every other failure in the module warns once and
allows a later retry. This one cannot: on a long session it is permanent, so without special handling
the session spends a doomed request at every remaining step.

- match the context-size signature in the error body, in a small helper beside `postChatCompletion`
- warn once with a new `context-too-long` kind
- end the session's refresh eligibility for good
- keep it distinct from `request-failed`, which must stay retryable

The ticket 04 clamp on the output budget reduces how often this happens, and is not a substitute for it:
pi's `contextWindow` can disagree with the server's `n_ctx`.

## README

- the "Once per session" bullet becomes "Refreshed when you ask", with the default stated as off
- say what a refresh costs: one extra turn on the cached prefix, and about one output token when the
  model answers `UNCHANGED`
- say what it does not do: never refreshes without a captured request body, never renames a session you
  named yourself, never runs on a percentage it cannot measure
- show the `retitle` block and note that the percentage is of pi's context window, which pi-llama-cpp
  reads from the server, so a large advertised window wants a small number
- the `/auto-title` subcommands, including `refresh` and `now`

## CHANGELOG

Entry under the unreleased section of `CHANGELOG.md`. Match the existing entry's habit of stating the
measured cost, and state plainly that the default is off so nobody upgrades into new GPU use.

## ADR

`docs/adr/0001-refresh-is-context-driven-not-wall-clock.md`. The decision: refresh is decided at
`agent_settled` against a context ladder, and there is no timer. The reason a future maintainer will be
tempted to undo this: a timer looks simpler and needs no percentage. Record why it is not: an idle
session gets requests it cannot benefit from, the timer competes for a slot-count of 1 server, and the
harness has no timer to test it with. Record the compaction deferral too, since "just title on the event"
looks obviously right and breaks the prefix.
