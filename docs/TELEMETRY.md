# Telemetry

Telemetry is what a session spent: model calls, tokens, cost, and tool calls.
The loop journals each model call's usage on a `model.call.completed` event.
`telemetryProjection` adds those events up into one `TelemetrySummary`. The
summary is a [derived view](CONCEPTS.md#glossary) (a projection, in the
code): it is computed from the journal and can be deleted and rebuilt at any
time.

This document also covers two loop options that record why a session's
requests changed: the config-change marker and the context fingerprint.

## Compute the summary

```ts
import {
  foldProjection,
  telemetryProjection,
  type JournalStore,
  type TelemetrySummary,
} from "@sagapranav/harness-kernel";

export async function sessionTelemetry(
  journal: JournalStore,
  sessionId: string,
): Promise<TelemetrySummary> {
  const events = await journal.read(sessionId);
  return foldProjection(sessionId, events, telemetryProjection).state;
}
```

`foldProjection()` returns a snapshot: the `state` plus the `name`, `version`,
`sessionId`, and the last event it covers (`throughSequence`,
`throughEventId`). To add only new events, pass the previous snapshot as the
fourth argument. `storage.projections` saves and loads snapshots.

The projection's name is `telemetry` and its version is 4. A saved snapshot
is keyed by version: one saved by another version is not loaded and cannot be
extended, so rebuild it from the journal.

A summary covers one journal. A child session has its own journal, so the
host adds a parent's summary to its children's. For one model call, read its
`model.call.completed` event directly
([EVENTS.md](EVENTS.md#modelcallcompleted)).

## Summary fields

`TelemetrySummary`:

| Field                 | Type                     | Meaning                                                                   |
| --------------------- | ------------------------ | ------------------------------------------------------------------------- |
| `modelCalls`          | `number`                 | `model.call.completed` events: every attempt, thrown or rejected included |
| `actionCalls`         | `number`                 | `action.started` events: each action once, however many receipts it has   |
| `actionFailures`      | `number`                 | `action.completed` events whose receipt has status `failed`               |
| `inputTokens`         | `number`                 | Sum of `usage.inputTokens` as each provider reported it                   |
| `outputTokens`        | `number`                 | Sum of `usage.outputTokens`                                               |
| `cacheReadTokens`     | `number`                 | Sum of `usage.cacheReadTokens` as reported                                |
| `cacheWriteTokens`    | `number`                 | Sum of `usage.cacheWriteTokens` as reported                               |
| `reasoningTokens`     | `number`                 | Sum of `usage.reasoningTokens`                                            |
| `costUsd`             | `number`                 | Sum of the cost figures in the journal; see [Cost](#cost)                 |
| `unpricedModelCalls`  | `number`                 | Model calls that may have been billed and have no cost figure             |
| `thrownModelCalls`    | `number`                 | Model calls that threw; no response arrived, so there is nothing to price |
| `lastModelCallThrown` | `boolean`                | Bookkeeping for the fold, not a metric                                    |
| `latencyMs`           | `number`                 | Sum of `telemetry.latencyMs`                                              |
| `stopReasons`         | `Record<string, number>` | Count per `telemetry.stopReason`, for example `{ tool_use: 4, end: 1 }`   |
| `cache`               | `CacheHealthSummary`     | Prompt-cache figures that mean the same for every provider                |

Providers disagree on whether `inputTokens` includes cached tokens, so across
providers the top-level `inputTokens` is not a prompt size. Use
`cache.totalInputTokens` for that ([CACHING.md](CACHING.md)). A call that
threw or was rejected is journaled with zero usage and `stopReason: "error"`,
so it adds to `modelCalls` and `stopReasons.error` and adds no tokens. The
exception is a call that threw a `ModelCallError`: the tokens and the
latency in its `failure` are added to the sums.

`actionCalls` equals `measureBudgetUsage(events).actions` for a whole
journal. Denied, held and malformed calls never start and are not counted.
An executor that threw is a `failed` receipt and counts in `actionFailures`;
a `pending` or `unknown` receipt does not, and an action reconciled to
`failed` counts once.

`CacheHealthSummary`, under `cache`:

| Field                   | Type                     | Meaning                                                               |
| ----------------------- | ------------------------ | --------------------------------------------------------------------- |
| `attributedCalls`       | `number`                 | Model calls included in the figures below                             |
| `unattributedCalls`     | `number`                 | Calls left out: they report cache tokens under an unknown accounting  |
| `uncachedInputTokens`   | `number`                 | Input tokens neither read from nor written to the cache               |
| `cacheReadTokens`       | `number`                 | Tokens served from the cache                                          |
| `cacheWriteTokens`      | `number`                 | Tokens written to the cache                                           |
| `totalInputTokens`      | `number`                 | The whole prompts the model processed, across attributed calls        |
| `hitRatio`              | `number \| null`         | `cacheReadTokens / totalInputTokens`; `null` when there was no input  |
| `callsWithCacheRead`    | `number`                 | Attributed calls that read at least one token from the cache          |
| `callsWithCacheWrite`   | `number`                 | Attributed calls that wrote at least one token                        |
| `cacheWriteTokensByTtl` | `Record<string, number>` | Writes by lifetime, such as `{ "5m": 80, "1h": 900 }`, where reported |

How to read these figures is in [CACHING.md](CACHING.md#cache-health).

## Cost

`costUsd` is the sum of the cost figures in the journal. A figure gets there
one way: the host's `ModelInvoker` returns `telemetry.costUsd`. Of the
built-in normalizers only `fromOpenAIChatCompletion()` sets it, from the
`usage.cost` an OpenRouter response reports. The kernel has no price table.

Each model call falls into one of three groups:

- **Priced.** Its cost is in `costUsd`.
- **Unpriced.** The call may have been billed and the journal has no figure
  for it: a completed call with no `telemetry.costUsd`, a rejected response
  with no usable cost, or a call lost to a crash. `unpricedModelCalls` counts
  these.
- **Thrown.** The `ModelInvoker` threw, so no response arrived.
  `thrownModelCalls` counts every one of these. A thrown call is free unless
  the invoker threw a `ModelCallError` that said what the call used
  ([MODEL-AND-TOOLS.md](MODEL-AND-TOOLS.md#saying-what-failed-with-modelcallerror)).
  A `costUsd` it reported is added to `costUsd`. A thrown call that reported
  tokens and no cost, or a cost that cannot be read, is unpriced as well as
  thrown: it adds 1 to both counts. If your provider bills for requests that
  fail in transit and you record no cost for them, `thrownModelCalls` is the
  number of calls to account for yourself.

When `unpricedModelCalls` is 0, `costUsd` is every cost the journal can know.
When it is above 0, `costUsd` is a lower bound, and a `costUsd` of 0 means the
cost is unknown, not that the session was free.

Each event moves the three figures like this. A cost counts only when it is a
non-negative finite number.

| Journal event                                                                          | `costUsd` | `unpricedModelCalls` | `thrownModelCalls` |
| -------------------------------------------------------------------------------------- | --------- | -------------------- | ------------------ |
| `model.call.completed`, no `error`, with `telemetry.costUsd`                           | adds it   |                      |                    |
| `model.call.completed`, no `error`, no `telemetry.costUsd`                             |           | +1                   |                    |
| `model.call.completed` with `error`, no `responseTelemetry`: it threw                  |           |                      | +1                 |
| The same, with `failure.telemetry.costUsd`: it threw and reported a cost               | adds it   |                      | +1                 |
| The same, with tokens above 0 in `failure.telemetry.usage` and no `costUsd`            |           | +1                   | +1                 |
| The same, with `failure.unpriced`: the cost it reported cannot be read                 |           | +1                   | +1                 |
| `model.protocol.error` after that event: a response came and was rejected              |           | +1                   | -1                 |
| `model.call.completed` with `error`, `responseTelemetry` has a `costUsd`               | adds it   |                      |                    |
| `model.call.completed` with `error`, `responseTelemetry` is `null` or has no `costUsd` |           | +1                   |                    |
| `model.call.interrupted`, `phase: "invoke"`: the call was lost to a crash              |           | +1                   |                    |
| `model.call.interrupted`, `phase: "record"`: only the message was lost                 |           |                      |                    |

`lastModelCallThrown` is how the fold applies the `model.protocol.error`
row: it is true while the latest `model.call.completed` is counted as
thrown.

### The budget measures the same way

The loop's [budget](GUARDS.md) measures cost with `measureBudgetUsage()`,
which reads the same events by the same rules. For a whole journal and no
pricing hook:

- `costUsd` equals `measureBudgetUsage(events).costUsd`;
- `unpricedModelCalls` equals `measureBudgetUsage(events).unpriced.length`.
  That list gives each unpriced call's event ID and the reason.

A test checks both equalities at every prefix of a journal, so they hold in
the middle of a crash too. The two differ in three cases, by design:

- **Pricing hooks.** With `priceModelCall` or `priceInterruptedCall`,
  `measureBudgetUsage()` prices calls this summary counts as unpriced, so
  its `costUsd` can be higher.
- **Scope.** The summary covers the whole journal. A budget with
  `scope: "run"` counts only the current run.
- **Tokens of a rejected response.** The budget counts the tokens in
  `responseTelemetry`. The summary's token sums read the zero placeholder in
  `telemetry`.

What the budget does when a call is unpriced is in [GUARDS.md](GUARDS.md).

## Config-change marker

A session's config can change between loop calls: the host passes a config
with a new ID or version to `runAgentLoop()`. With `markConfigChanges: true`,
the first `model.call.started` event made under a config that differs from
the journal's most recent model call carries a `configChange` field. It names
the previous config and the event it was compared with
([fields](EVENTS.md#modelcallstarted)); the event's own `configId` and
`configVersion` are the new config. To list the switches in a session, filter
its `model.call.started` events for `data.configChange`.

Nothing is recorded when nothing changed, when the session has no earlier
model call, or when the loop call ends without calling the model. A retry of
the same turn does not repeat the field. The marker and the model call are
one event, so the journal cannot say a config changed without also
containing the call that used it.

## Context fingerprint

A provider's prompt cache is keyed on a prefix: the tool definitions, then
the system prompt, then the messages. A fingerprint is a small hash of each
of those three parts, so two requests can be compared without storing
either. With `fingerprintContext: true`, every `model.call.started` event
carries the `fingerprint` of its request and, from the session's second
fingerprinted call on, a `fingerprintChange` that compares it with the
previous model call ([fields](EVENTS.md#modelcallstarted)).

`fingerprintChange` has two readings. `layer` is the first part, in cache
order, that differs: `tools`, `system`, `history`, or `none` for an identical
request (a retry). `history` says what happened to the earlier messages,
whatever `layer` says: `unchanged`, `extended` (every earlier message is
still there, in place, with new ones after it), or `rewritten` (an earlier
message changed, moved, or is gone).

### Find why a prompt cache stopped hitting

A healthy growing conversation reads `layer: "history"`,
`history: "extended"` on every turn. Three readings mean the cached prefix
was lost:

- `layer: "tools"` or `layer: "system"`: the tool definitions or the system
  prompt changed, which invalidates the whole cache.
- `history: "rewritten"` with `expectedRebuild`: a compaction replaced
  earlier messages. That rewrite is planned and happens once.
- `history: "rewritten"` without `expectedRebuild`: something reordered or
  edited earlier context, usually a custom `project` function.

```ts
import {
  EVENT_TYPES,
  eventData,
  type JournalEvent,
} from "@sagapranav/harness-kernel";

/** Model calls whose cacheable prefix changed with no compaction to explain it. */
export function unexpectedCacheBreaks(events: JournalEvent[]): JournalEvent[] {
  return events.filter((event) => {
    const change = eventData(
      event,
      EVENT_TYPES.modelCallStarted,
    )?.fingerprintChange;
    if (change === undefined || change.expectedRebuild !== undefined)
      return false;
    return (
      change.layer === "tools" ||
      change.layer === "system" ||
      change.history === "rewritten"
    );
  });
}
```

Four facts about what the fingerprint covers:

- The previous call is read from the journal, so the comparison continues
  across loop calls and crashes. If the most recent `model.call.started` has
  no fingerprint, the next one carries no `fingerprintChange`.
- The option never fails a loop call. If the context cannot be
  fingerprinted, the model call proceeds and its event carries
  `fingerprintError` and no `fingerprint`. If only the comparison fails, the
  event keeps its `fingerprint` and carries `fingerprintError` in place of
  `fingerprintChange`.
- A message is hashed as its `role` and `content` only. Its `id`,
  `createdAt`, `provider`, and `metadata` are never sent to a provider, so a
  `project` function that mints them again does not read as a rewrite.
  Block-level `providerMetadata` is part of `content` and is hashed.
- The fingerprint describes the request as the kernel hands it to the
  `ModelInvoker`, not the bytes the provider receives. An invoker that
  reorders tools or injects text while encoding can break a cache that the
  fingerprint calls stable.

### The fingerprint module

The functions are exported from the package root and from the `/fingerprint`
subpath. Each takes an optional `RuntimeServices` for hashing.

| Function                                            | Returns                                                                |
| --------------------------------------------------- | ---------------------------------------------------------------------- |
| `fingerprintContext(config, messages)`              | A `ContextFingerprint`: `{ tools, system, messages: { count, hash } }` |
| `compareFingerprints(previous, next, nextMessages)` | `{ layer, history }`                                                   |
| `messageChainHash(messages, runtime?, count?)`      | The rolling hash of the first `count` messages (default: all)          |
| `isContextFingerprint(value)`                       | Whether a stored value is a well-formed fingerprint                    |

`tools` is the SHA-256 of the tool list in its configured order, and
`system` of the system prompt (`null` when there is none), both as JSON with
object keys sorted. `messages.hash` is a chain: `h_0 = sha256(seed)` and
`h_i = sha256(h_{i-1} + canonical(message_i))`. Each link commits to
everything before it, so a stored `{ count, hash }` can be checked against a
longer list by hashing that list's first `count` messages.

`compareFingerprints()` hashes the whole of `nextMessages`, which must be the
list `next` was computed from; otherwise it throws a `TypeError`.
`fingerprintContext()` throws on a value that cannot round-trip through JSON
(an explicit `undefined` property, a `Date`). Journaled messages are always
clean; a custom `project` function or a config built in memory might not be.

## What stays with the host

- **Prices.** To put a figure on calls whose telemetry has no `costUsd`,
  return one from your `ModelInvoker`, or give the budget a `priceModelCall`
  hook ([GUARDS.md](GUARDS.md)).
- **Totals across sessions.** Add the summaries of a parent and its child
  sessions, or of every session of a user.
- **Storing and comparing configs.** The marker records that the ID or
  version changed, not what changed, and not whether the change is allowed.
- **Acting on a fingerprint.** Alerting on a lost cache prefix and placing
  cache breakpoints ([CACHING.md](CACHING.md)) are the host's decisions.
