# Event contracts

Every event uses the same envelope:

```ts
interface JournalEvent<TData> {
  id: string;
  sessionId: string;
  sequence: number;
  parentId: string | null;
  timestamp: string;
  category: "context" | "trace" | "control";
  type: string;
  version: number;
  turnId: string | null;
  affectsContext: boolean;
  data: TData;
}
```

`sequence` is local to one session. `parentId` is the previous event in that
same session. Cross-session relationships live in event data.

## Core event types

| Event                      | Category | Context | Purpose                                                               |
| -------------------------- | -------- | ------: | --------------------------------------------------------------------- |
| `session.started`          | control  |      no | Records the session descriptor (its config is referenced by ID)       |
| `message.appended`         | context  |     yes | Adds a canonical observation                                          |
| `context.compacted`        | context  |     yes | Replaces covered messages in the working view                         |
| `model.call.started`       | trace    |      no | Records config reference, provider, and context boundary              |
| `model.call.completed`     | trace    |      no | Records usage, termination, latency and errors                        |
| `model.call.interrupted`   | trace    |      no | Marks a crash window in which the model response was lost             |
| `model.protocol.error`     | trace    |      no | Records a normalized response that violated the protocol              |
| `action.started`           | trace    |      no | Records invocation, authority and idempotency                         |
| `action.completed`         | trace    |      no | Records the side-effect receipt                                       |
| `authorization.decided`    | trace    |      no | Records one decision of the host's authorization gate for a tool call |
| `authorization.requested`  | control  |      no | Marks a tool call held until an out-of-band answer arrives            |
| `budget.exceeded`          | control  |      no | Records the bound and the measurement that stopped a run              |
| `child.started`            | trace    |      no | Relates parent, child and immutable fork event                        |
| `child.completed`          | context  |     yes | Returns conclusion and evidence to the parent                         |
| `mailbox.message.received` | context  |     yes | Attributed inter-session observation and immutable delivery envelope  |
| `run.completed`            | control  |      no | Records the loop outcome                                              |
| `environment.recorded`     | trace    |      no | Records the conditions a run started from                             |
| `workspace.changed`        | trace    |      no | Records one file change and the action that made it                   |
| `feedback.recorded`        | trace    |      no | Records a rating, label, comment, or correction                       |
| `evaluation.recorded`      | trace    |      no | Records one verdict from a check or judge, or that it reached none    |

The canonical names are exported as `EVENT_TYPES`. Applications may append
namespaced types. Unknown types must survive storage round trips and be
ignored by projections that do not understand them.

The loop writes the three guard events (`authorization.decided`,
`authorization.requested`, `budget.exceeded`) only when the matching
`runAgentLoop()` option is set; see [Loop guards](#loop-guards). Two more
guards add fields to `model.call.started` instead of events, and
`completeOnReceipt` adds a field to the `run.completed` outcome.
`recoverMalformedToolCalls` and `continueAfterOutputLimit` add no event type
either: they append ordinary `message.appended` events and end a run with a
`limited` outcome ([Cut-off output](#cut-off-output)). The loop
never writes the four run-record events; a host appends them with the
builders in [Run record](#run-record). None of the seven is context-visible,
so `projectContext()` and readers that predate them are unaffected.

## Mailbox delivery

`mailbox.message.received` contains `data.mailboxMessage` (the immutable envelope)
and `data.message` (the canonical user observation). The recipient loop appends
it between turns and only then acknowledges the mailbox. Its message ID remains
in raw history so retries cannot duplicate context after a lost acknowledgement
or compaction. Delivery does not prove model consumption.

A `child_result` envelope instead appends `child.completed` with the same mailbox
envelope plus the existing `result` and `message` fields. Identical already-recorded
child conclusions are reused; conflicting final results fail. See [MAILBOX.md](MAILBOX.md).

## Compaction

A valid `context.compacted` event points to an earlier event in the same
journal. Its summary replaces context-visible messages through that boundary.
Later messages remain verbatim.

The boundary must not separate a tool call from its recorded result; the
projected transcript would carry unpaired blocks that provider APIs reject.
Check candidate boundaries with `compactionBoundaryError()` before appending.
`projectContext()` ignores compactions with unsafe boundaries the same way it
ignores malformed ones.

For a root session use `scope: "local"`. A child may use
`scope: "including_inherited"` when the summary was generated from the complete
inherited-plus-local working context.

Evidence references travel with the summary. A load-bearing claim without its
receipt should be treated as unverified after compaction.

## Actions

An action has two records:

- `ActionInvocation`: intent, correlation, authority, idempotency, expected
  postcondition.
- `ActionReceipt`: observed status, output, external operation identifier,
  postcondition and evidence.

`unknown` is intentionally distinct from `failed`. It normally triggers a
reconciliation step rather than a blind retry.

A tool call id identifies a call only within the assistant message that
issued it. Some providers reuse ids from turn to turn (`call_0` every
turn), so the kernel never treats an id as unique across a journal:

- A fact journaled by call id (a tool result, an authorization decision or
  request) belongs to the latest issuance of that id before it. A fact that
  names an `invocationId` belongs to the call that invocation ran.
- `inspectActionState()` and crash recovery therefore see the second
  `call_0` as a call that has not started, whatever happened to the first.
- `projectContext()` keeps the latest tool result per issuance, so a later
  turn's result does not replace an earlier turn's.
- `ActionInvocation.idempotencyKey` is `<sessionId>:<callId>` for the first
  issuance of an id in a session and `<sessionId>:<callId>#<n>` for the
  n-th, so an executor that deduplicates on it does not answer the second
  call with the first call's result. `invocationId` is always unique.

A reader that joins results to calls by id alone must apply the same rule.
For a session whose ids are unique, which is every session where the
provider issues fresh ids, nothing above changes any event or outcome.

At loop startup, the kernel inspects raw events before calling the model
(`inspectActionState()`) and repairs each crash boundary:

- A terminal receipt missing its model-visible tool-result message is
  repaired from the receipt.
- A started action without a terminal receipt is passed to the host's
  `reconcileAction` hook, which checks the external postcondition and returns
  a terminal receipt; without a hook (or when the postcondition is still
  unknown) the run checkpoints. `appendActionReconciliation()` records the
  same repair outside the loop.
- A tool call journaled before its `action.started` event never began its
  side effect, so the loop executes it and continues.
- A `model.call.started` with no completion, or a completion whose assistant
  message was never journaled, is marked with `model.call.interrupted` and the
  turn is re-invoked — the response was lost before it became durable.
- A finished no-tool-call turn whose `run.completed` append was lost is
  replayed from the recorded stop reason without re-invoking the model.
- With `completeOnReceipt`, a tool turn that settled with a receipt marked
  `completesRun`, and whose `run.completed` append was lost, is completed
  from the journaled receipts without re-invoking the model
  ([GUARDS.md](GUARDS.md#crash-cases-for-run-completion)).
- With `recoverMalformedToolCalls`, a journaled tool call whose arguments
  did not parse is never executed: it is given its error result, and a turn
  that reached the option's bound is closed from the journal without
  re-invoking the model
  ([GUARDS.md](GUARDS.md#crash-cases-for-a-cut-off-tool-call)).
- With `continueAfterOutputLimit`, a context that still ends with an answer
  cut off at the output limit gets its continuation message before the next
  model call, or the `limited` outcome if the bound was reached
  ([GUARDS.md](GUARDS.md#crash-cases-for-a-continued-answer)).

When a reconciled receipt supersedes an earlier `pending` result, the raw
journal keeps both receipts, but `projectContext()` keeps only the latest
tool result per call so the model never sees contradictory duplicates.

## Children

The parent records lifecycle events but never embeds the child transcript.
`ChildResult` supports:

- a concise conclusion;
- `noneFound`;
- confidence;
- evidence references;
- artifact references;
- explicit completed, failed or cancelled status.

The child’s raw journal remains available for audit.

## Loop guards

Each guard is an opt-in `runAgentLoop()` option. [GUARDS.md](GUARDS.md) has
the full contract and the crash cases; this section lists the data.

### `authorization.decided`

One per consultation of the `authorizeAction` hook. It carries the tool
call's `turnId`. Nothing is written for a hook that throws or returns an
invalid decision; that run ends `failed` instead.

| Field          | Type                         | Meaning                                                                      |
| -------------- | ---------------------------- | ---------------------------------------------------------------------------- |
| `callId`       | `string`                     | The tool call's ID                                                           |
| `toolName`     | `string`                     | The tool call's name                                                         |
| `invocationId` | `string`                     | The invocation shown to the hook; reused by `action.started` only on allow   |
| `decision`     | `"allow" \| "deny" \| "ask"` | What the hook returned                                                       |
| `reason`       | `string`, optional           | As returned; always present for `deny`                                       |
| `grant`        | `string`, optional           | `allow` only; also copied to `invocation.authorityGrant` in `action.started` |
| `request`      | `object`, optional           | `ask` only; the host-defined approval payload                                |

### `authorization.requested`

Written once per hold. A repeated `ask` adds another
`authorization.decided` but no second request. The call is held from its
`ask` decision, not from this event: the two are separate appends, and if a
crash falls between them the next run writes the request from the journaled
decision. The hold ends when a later `authorization.decided` for the same
`callId` says `allow` or `deny`.

| Field             | Type               | Meaning                                      |
| ----------------- | ------------------ | -------------------------------------------- |
| `callId`          | `string`           | The held tool call's ID                      |
| `toolName`        | `string`           | The held tool call's name                    |
| `decisionEventId` | `string`           | The `authorization.decided` event that asked |
| `reason`          | `string`, optional | As returned by the hook                      |
| `request`         | `object`, optional | As returned by the hook                      |

The gate also appends two kinds of tool-result message. They are ordinary
`message.appended` events, `isError: true`, told apart by
`data.message.metadata`:

| `metadata.status`        | Also carries                  | Meaning                                                  |
| ------------------------ | ----------------------------- | -------------------------------------------------------- |
| `denied`                 | `authorizationEventId`        | The model-visible denial; the call never runs            |
| `awaiting_authorization` | `authorizationRequestEventId` | Placeholder for a held call; replaced by the real result |

The placeholder keeps the transcript paired while the run is checkpointed.
It is not the call's result: `inspectActionState()` does not count it, and a
compaction boundary may not pass it. When the answer is appended, the raw
journal keeps both messages in append order, and `projectContext()` shows
the answer where the placeholder stood, so a message that arrived during the
hold does not separate the result from its call.

### `budget.exceeded`

Written immediately before the `run.completed` event of a run the `budget`
option stopped. The outcome is `{ status: "limited", turns, limit, kind }`.
A crash between the two events makes the next invocation write a second
`budget.exceeded` before the outcome, so treat the event as "a stop was
decided here", not as a counter.

| Field      | Type                                               | Meaning                                                            |
| ---------- | -------------------------------------------------- | ------------------------------------------------------------------ |
| `kind`     | `"cost" \| "tokens" \| "actions" \| "model_calls"` | The bound that was reached                                         |
| `limit`    | `number`                                           | The configured bound                                               |
| `measured` | `number`                                           | The measured value for that bound; the stop is `measured >= limit` |
| `scope`    | `"session" \| "run"`                               | What was counted                                                   |
| `usage`    | `object`                                           | `{ costUsd, tokens, actions, modelCalls }` at the time of the stop |

From 0.3.2, when the budget sets `maxModelCalls`, `usage` also carries
`modelCallsStarted`: the number of `model.call.started` events in scope,
which is what that bound measures. `usage.modelCalls` remains the number of
`model.call.completed` events, so the two differ by the calls a crash took
before they completed. A budget without `maxModelCalls` writes the four
fields above and no other
([GUARDS.md](GUARDS.md#maxturns-and-maxmodelcalls)).

`usage.tokens` is the sum of `usage.inputTokens + usage.outputTokens` as each
provider reported them. Whether that includes cached tokens depends on the
provider; see [GUARDS.md](GUARDS.md#tokens-and-prompt-caching).

### Fields added to existing events

The remaining guard facts are optional fields on events that already
existed. Each is absent unless its option is set, so the events are unchanged
for a session that does not use the guard.

`model.call.started`, with `markConfigChanges`: the first call of an
invocation whose config `id` or `version` differs from the journal's most
recent model call gains `configChange`. The event's own `configId` and
`configVersion` are the new config. There is no separate `config.changed`
event: the marker and the call are one append, so neither can exist without
the other.

| `configChange` field       | Type     | Meaning                                          |
| -------------------------- | -------- | ------------------------------------------------ |
| `previousConfigId`         | `string` | Config ID of the most recent earlier model call  |
| `previousConfigVersion`    | `number` | Its version                                      |
| `previousModelCallEventId` | `string` | The `model.call.started` event that was compared |

`model.call.started`, with `fingerprintContext`:

| Field                      | Type             | Meaning                                                                                         |
| -------------------------- | ---------------- | ----------------------------------------------------------------------------------------------- |
| `fingerprint`              | `object`         | `{ tools, system, messages: { count, hash } }` for this request                                 |
| `contextCompactionEventId` | `string \| null` | The compaction the projected context relied on                                                  |
| `fingerprintChange`        | `object`         | `{ layer, history, previousEventId, expectedRebuild? }`; absent on the first fingerprinted call |
| `fingerprintError`         | `string`         | Why the fingerprint or the comparison could not be computed; the model call still proceeds      |

`model.call.completed`, with a `budget` configured: the completion of a
response the loop rejected as a protocol error gains `responseTelemetry`,
the response's real telemetry when that part is sound and `null` when it is
not. `telemetry` keeps the zero placeholder older readers expect.

`model.call.completed`, from 0.3.1: `telemetry` may carry
`upstreamProvider`, the upstream an aggregator says served the call, and
`telemetry.providerMetadata.costDetails`, OpenRouter's cost breakdown. Both
are optional and are written by `fromOpenAIChatCompletion()` only when the
response reports them ([PROVIDERS.md](PROVIDERS.md#normalization)). The loop
does not inspect either: telemetry from another adapter that carries some
other value under `upstreamProvider` is journaled as it is, so a reader
treats anything but a string as "not reported".

`model.call.completed`, with `recoverMalformedToolCalls`: a response that
carries a tool call whose arguments did not parse is journaled as an
ordinary completion, with the response's telemetry and no `error`, instead
of as a rejected response followed by `model.protocol.error`.

`action.completed`, from 0.3.1: `receipt` may carry `completesRun: true`, an
executor's statement that this result ends the run. It is journaled with the
receipt whatever the loop's options are, and acted on only under
`completeOnReceipt` ([GUARDS.md](GUARDS.md#5-run-completion-by-a-tool)).

`run.completed`:

- A `completed` outcome gains `completedByCallIds` (the tool call IDs whose
  receipts were marked `completesRun`, in source order) when a tool result
  ended the run under `completeOnReceipt`. A `completed` outcome without it
  was ended by a model turn with no tool calls.
- A `checkpointed` outcome gains `awaiting: "authorization"` and
  `heldCallIds` (the held tool call IDs) when the gate is holding calls.
- A `limited` outcome gains `kind` (`"cost"`, `"tokens"`, `"actions"`,
  `"model_calls"`, or `"turns"`) when a `budget` is configured. A `limited`
  outcome with no `kind` is a turn limit.
- A `limited` outcome with `kind: "malformed_tool_calls"` or
  `kind: "output_limit"` was ended by the `maxConsecutive` bound of
  `recoverMalformedToolCalls` or `continueAfterOutputLimit`; `limit` is that
  bound. No other event records the stop.

### Cut-off output

`recoverMalformedToolCalls` and `continueAfterOutputLimit` add no event
type. What they journal is in `message.appended`, told apart by
`data.message`:

| Message                                           | `metadata.status`           | Also carries               | Written when                                                              |
| ------------------------------------------------- | --------------------------- | -------------------------- | ------------------------------------------------------------------------- |
| `assistant`, a `tool_call` with `inputParseError` | none                        | none                       | The response is accepted under `recoverMalformedToolCalls`, as it arrived |
| `tool`, one `tool_result` with `isError: true`    | `malformed_call`            | `parseError`, `stopReason` | Once for each such call; the call has no `action.started`                 |
| `user`, one text block                            | `output_limit_continuation` | `continuesMessageId`       | After an answer cut off at the output limit, under the second option      |

`stopReason` is the `telemetry.stopReason` of the response that issued the
call and is omitted when the journal does not record one. An assistant
message with a malformed tool call exists in a journal only if the option
was set when it was written, or a host appended it. All three messages are
context-visible. [GUARDS.md](GUARDS.md#6-cut-off-tool-calls) has the rules
and the crash cases.

## Run record

Four events a host appends to say what a run started from, what it changed,
and what was thought of it. Build them with `environmentEvent()`,
`workspaceChangeEvent()`, `feedbackEvent()`, and `evaluationEvent()`, which
validate the record and throw a `TypeError` naming the bad field.
[RECORD.md](RECORD.md) has every rule; this section lists the data.

Each record sits under its own data key, so its evidence references never
reach the context projection. Append between runs, not while
`runAgentLoop()` is running the session.

### `environment.recorded`

`data.environment`. Every field is optional; an omitted field means "not
captured", never a default.

| Field               | Type                                                                 | Meaning                                   |
| ------------------- | -------------------------------------------------------------------- | ----------------------------------------- |
| `imageDigest`       | `string`                                                             | Container or VM image digest              |
| `repository`        | `{ commit: string; url?: string; ref?: string }`                     | The checked-out commit                    |
| `uncommittedDiff`   | `ArtifactRef`                                                        | Uncommitted changes on top of that commit |
| `workspaceSnapshot` | `ArtifactRef`                                                        | An archive of the starting workspace      |
| `resourceLimits`    | `Record<string, number>`                                             | Named non-negative limits                 |
| `networkPolicy`     | `{ mode: "none" \| "allowlist" \| "open"; allowedHosts?: string[] }` | What the run could reach                  |
| `harness`           | `{ name: string; version: string }`                                  | The agent system that ran the session     |
| `metadata`          | `object`                                                             | Anything else, as plain JSON              |

### `workspace.changed`

`data.change`. One event per file.

| Field          | Type                       | Meaning                                                    |
| -------------- | -------------------------- | ---------------------------------------------------------- |
| `path`         | `string`, required         | The file                                                   |
| `invocationId` | `string`, required         | The `ActionInvocation.invocationId` that made the change   |
| `beforeSha256` | `string \| null`, optional | Content digest before; `null` means the file did not exist |
| `afterSha256`  | `string \| null`, optional | Content digest after; `null` means the file was deleted    |
| `diff`         | `ArtifactRef`, optional    | The change itself                                          |
| `metadata`     | `object`, optional         | Anything else, as plain JSON                               |

An omitted digest means it was not captured, which is different from `null`.

### `feedback.recorded`

`data.feedback`.

| Field             | Type                                                       | Meaning                                              |
| ----------------- | ---------------------------------------------------------- | ---------------------------------------------------- |
| `target`          | `{ sessionId: string; eventId?: string; turnId?: string }` | What the feedback is about                           |
| `author`          | `{ kind: "human" \| "model" \| "code"; id?: string }`      | Who gave it                                          |
| `kind`            | `"rating" \| "label" \| "comment" \| "correction"`         | What sort of feedback                                |
| `value`           | `number \| string \| boolean \| null`                      | Always present; `null` states that there is no value |
| `comment`         | `string`, optional                                         | Free text; required for `comment`                    |
| `correctedOutput` | `ContentBlock[]`, optional                                 | What the output should have been                     |
| `correctedAction` | `{ name: string; input: unknown }`, optional               | What the tool call should have been                  |
| `metadata`        | `object`, optional                                         | Anything else, as plain JSON                         |

### `evaluation.recorded`

`data.evaluation`.

| Field          | Type                                                                       | Meaning                                                  |
| -------------- | -------------------------------------------------------------------------- | -------------------------------------------------------- |
| `evaluator`    | `{ kind: "code" \| "model" \| "human"; id; version; model?; promptHash? }` | Who or what judged                                       |
| `target`       | `{ sessionId: string; eventId?: string; turnId?: string }`                 | What was judged                                          |
| `outcome`      | `"evaluated" \| "not_evaluated"`                                           | Whether a verdict was reached                            |
| `scores`       | `Record<string, number \| boolean \| string \| null>`                      | Named scores; `{}` for none; `null` for one not computed |
| `passed`       | `boolean`, optional                                                        | The pass/fail verdict; never present on `not_evaluated`  |
| `explanation`  | `string`, optional                                                         | The reasoning; required for `not_evaluated`              |
| `evidenceRefs` | `ArtifactRef[]`                                                            | Checkable evidence; an explicit `[]` when there is none  |
| `metadata`     | `object`, optional                                                         | Anything else, as plain JSON                             |

`not_evaluated` is not a failing score. `evaluationProjection` folds these
events and `feedback.recorded` into counts, the latest verdict per evaluator,
and an overall `passed` that stays `null` until some evaluator reaches a
pass/fail verdict.
