# Events

A [journal](CONCEPTS.md#glossary) is the append-only list of events for one
session. This document is the reference for what a journal contains: the
envelope every event shares, the twenty event types the kernel defines, and
the data each one carries. Every event field table lives here, and the other
guides link to it. To print a journal, see [INSPECTING.md](INSPECTING.md).

## The envelope

You append an event by giving its category, type, and data. The store fills
in the rest:

```ts
import { MemoryJournalStore } from "@sagapranav/harness-kernel";

const journal = new MemoryJournalStore();
const event = await journal.append("session-1", {
  category: "trace",
  type: "myapp.review.note",
  data: { text: "Flagged for a second look." },
});
console.log(event.sequence, event.parentId, event.version); // 1 null 1
```

Every event is a `JournalEvent`:

| Field            | Type                                | Meaning                                                                   |
| ---------------- | ----------------------------------- | ------------------------------------------------------------------------- |
| `id`             | `string`                            | Unique ID of this event                                                   |
| `sessionId`      | `string`                            | The session whose journal holds the event                                 |
| `sequence`       | `number`                            | Position in that journal: 1 for the first event, then 2, 3, with no gaps  |
| `parentId`       | `string \| null`                    | `id` of the event before it in the same journal; `null` on the first      |
| `timestamp`      | `string`                            | When the store wrote it, as an ISO 8601 time                              |
| `category`       | `"context" \| "trace" \| "control"` | What kind of fact it is (below)                                           |
| `type`           | `string`                            | The event type, for example `message.appended`                            |
| `version`        | `number`                            | Version of this type's data. Default 1; every kernel event is version 1   |
| `turnId`         | `string \| null`                    | The turn the event belongs to; `null` when it belongs to none             |
| `affectsContext` | `boolean`                           | Whether the event can add a message to the model's context. Default false |
| `data`           | `object`                            | The fields of this event type, as plain JSON                              |

`JournalEvent` is generic over `data` and defaults to
`Record<string, unknown>`. To read the data of a kernel event with its type,
use `eventData()`.

### Reading event data

`eventData(event, type)` returns the event's data typed for that event type,
or `null` when the event is of another type or its data does not have that
type's shape:

```ts
import {
  EVENT_TYPES,
  eventData,
  type JournalEvent,
} from "@sagapranav/harness-kernel";

/** The approval key of every tool call the gate has asked about. */
export function requestedApprovalKeys(events: JournalEvent[]): string[] {
  const keys: string[] = [];
  for (const event of events) {
    const data = eventData(event, EVENT_TYPES.authorizationRequested);
    if (data?.idempotencyKey !== undefined) keys.push(data.idempotencyKey);
  }
  return keys;
}
```

It returns the event's own data object, not a copy. The check guards
against a mistyped read; it is not a substitute for the `assert...`
functions. What it checks:

- Every field the type names, required or optional, is of the right kind,
  down to the nested records the kernel writes (a message, an invocation
  and its call, a receipt, an outcome, telemetry, a `failure` record, a
  session descriptor) and the members of lists.
- An outcome's `turns` is a non-negative safe integer, and the figures of
  `budget.exceeded` are not negative.
- The receipt of an `action.completed` names the event's invocation.

What it does not check:

- The blocks inside a message's or a receipt's `content`, and the fields of
  an artifact reference.
- `metadata`, `providerMetadata`, `request` and `failure.detail`, beyond
  being an object where one is required.
- Whether a string is non-empty, a timestamp parses, or any other number is
  in range.
- Stop reasons and limit kinds, beyond being strings: a value a later
  version adds still reads.
- Fields the type does not name. They are ignored, so an event from a newer
  writer still reads.

- **It never throws.** An event of another type, a host event that reuses a
  kernel type name with other data, a damaged event, and an event whose
  properties throw when read all give `null`.
- **A `switch` does not narrow.** `JournalEvent` is open on `type` and
  `data`, so `case EVENT_TYPES.runCompleted:` leaves `event.data` untyped.
  Call `eventData(event, <that type>)` inside the case, or use it in place
  of the switch. It takes one call per type.

Each event's data type is exported under the event's name:
`RunCompletedData` for `run.completed`, `ModelCallStartedData` for
`model.call.started`, and so on; `KernelEventDataMap` maps every type string
to its data type ([API.md](API.md#events)). `eventData()` is exported from
the root and from the `/events` subpath.

### How events chain

A journal is one chain. `sequence` counts from 1 and `parentId` names the
previous event, so the order is never ambiguous. The newest event is the
head: `journal.head(sessionId)` returns it. An append may pass
`expectedHeadId`, and the store then rejects it with `JournalConflictError`
unless that event is still the head. The loop appends this way every time.
`validateChain(sessionId, events)` checks a list of events for gaps, a broken
`parentId`, a duplicate `id`, or an event from another session.

An event belongs to exactly one journal. A link between two sessions, such as
a parent and its child, is stored in event data (`childSessionId`,
`forkEventId`), not in the chain.

### Category and what the model sees

`category` sorts events for a reader:

- `context`: the event changes what the model is sent.
- `trace`: a record of something that happened (a model call, an action, a
  decision, a record a host appended).
- `control`: the session started, or the loop stopped or is waiting.

The kernel's own readers never branch on `category`. What decides whether the
model sees an event is this rule: `affectsContext` is `true` and `data.message`
is a message. `projectContext()` collects those messages in journal order to
build the [context](CONCEPTS.md#glossary). `context.compacted` is the one
event read by its type: its summary replaces the messages it covers.

### Event types you define

`type` is an open string. A host may append its own types; give them a
namespace (`myapp.review.note`) so they cannot collide with a kernel type. A
store must return an event it does not understand exactly as it was written,
and a reader that does not know a type skips it. An older version of the
kernel can therefore read a journal written by a newer one without losing
anything. A host event follows the visibility rule above: set
`affectsContext: true` and put a message at `data.message` to show it to the
model.

## Event types

The names are exported as `EVENT_TYPES`. A key is the event's name in camel
case, with each dot or underscore dropped and the next letter capitalized:
`EVENT_TYPES.runCompleted` is `"run.completed"`, and
`EVENT_TYPES.modelCallStarted` is `"model.call.started"`.

| Event                      | Written by                                     | Category | Model sees it | Meaning                                                      |
| -------------------------- | ---------------------------------------------- | -------- | ------------- | ------------------------------------------------------------ |
| `session.started`          | Session manager                                | control  | no            | First event of a journal: the session's descriptor           |
| `message.appended`         | Loop; host with `messageEvent()`               | context  | yes           | One message added to the conversation                        |
| `context.compacted`        | Host with `compactionEvent()`                  | context  | yes           | A summary that replaces earlier messages in the context      |
| `model.call.started`       | Loop                                           | trace    | no            | A model call is about to be made                             |
| `model.call.completed`     | Loop                                           | trace    | no            | The model call returned, threw, or was rejected              |
| `model.call.interrupted`   | Loop                                           | trace    | no            | A crash lost the response of a model call                    |
| `model.protocol.error`     | Loop                                           | trace    | no            | A model response broke the protocol and was rejected         |
| `action.started`           | Loop                                           | trace    | no            | A tool call is about to execute                              |
| `action.completed`         | Loop; host with `appendActionReconciliation()` | trace    | no            | The receipt of an executed tool call                         |
| `authorization.decided`    | Loop                                           | trace    | no            | One decision of the authorization gate for one tool call     |
| `authorization.requested`  | Loop                                           | control  | no            | A tool call is held until the host has an answer             |
| `budget.exceeded`          | Loop                                           | control  | no            | The budget bound that stopped a loop call, and its measure   |
| `child.started`            | Session manager                                | trace    | no            | A child session was forked from this session                 |
| `child.completed`          | Session manager; mailbox delivery              | context  | yes           | A child session's result, returned to its parent             |
| `mailbox.message.received` | Mailbox delivery                               | context  | yes           | A message from another session, delivered to this one        |
| `run.completed`            | Loop                                           | control  | no            | The outcome of one loop call, whatever that outcome was      |
| `environment.recorded`     | Host with `environmentEvent()`                 | trace    | no            | The conditions a run started from                            |
| `workspace.changed`        | Host with `workspaceChangeEvent()`             | trace    | no            | One file change and the action that made it                  |
| `feedback.recorded`        | Host with `feedbackEvent()`                    | trace    | no            | A rating, label, comment, or correction                      |
| `evaluation.recorded`      | Host with `evaluationEvent()`                  | trace    | no            | One verdict from a check or a judge, or that it reached none |

The loop writes the two authorization events and `budget.exceeded` only when
the matching [guard](GUARDS.md) is set. "Mailbox delivery" is
`receiveMailbox()`, which the loop calls between turns when it has a
`mailbox` ([MAILBOX.md](MAILBOX.md)). The four record events are explained in
[RECORD.md](RECORD.md).

In the tables below, a field is required unless its type is marked optional.

## Session and messages

### `session.started`

Always the first event of a journal (`sequence` 1). `SessionManager.create()`
and `SessionManager.fork()` write it.

| Field     | Type                | Meaning                    |
| --------- | ------------------- | -------------------------- |
| `session` | `SessionDescriptor` | The session, as cataloged. |

`SessionDescriptor`:

| Field             | Type               | Meaning                                                             |
| ----------------- | ------------------ | ------------------------------------------------------------------- |
| `id`              | `string`           | The session ID                                                      |
| `configId`        | `string`           | ID of the config the session was created with; read it from catalog |
| `createdAt`       | `string`           | ISO 8601 time                                                       |
| `parentSessionId` | `string`, optional | Set on a child session, together with `forkEventId`                 |
| `forkEventId`     | `string`, optional | The parent event the child was forked at                            |
| `purpose`         | `string`, optional | Free text given at creation                                         |
| `metadata`        | `object`, optional | Host data given at creation                                         |

The config itself is not in the journal. `SessionCatalog.getConfig(configId)`
returns it.

### `message.appended`

| Field     | Type               | Meaning     |
| --------- | ------------------ | ----------- |
| `message` | `CanonicalMessage` | The message |

`CanonicalMessage`:

| Field       | Type                                          | Meaning                                                   |
| ----------- | --------------------------------------------- | --------------------------------------------------------- |
| `id`        | `string`                                      | Message ID                                                |
| `role`      | `"system" \| "user" \| "assistant" \| "tool"` | Who the message is from                                   |
| `content`   | `ContentBlock[]`                              | Blocks of type `text`, `image`, `file`, `tool_call`, ...  |
| `createdAt` | `string`                                      | ISO 8601 time                                             |
| `provider`  | `string`, optional                            | The provider adapter that produced an assistant message   |
| `metadata`  | `object`, optional                            | Bookkeeping that is never sent to a provider (next table) |

The block types are `text`, `image`, `file`, `tool_call`, `tool_result`,
`reasoning`, and `provider`; [PROVIDERS.md](PROVIDERS.md) describes each. Two
of them tie a journal together:

| Block         | Fields                                                           |
| ------------- | ---------------------------------------------------------------- |
| `tool_call`   | `id`, `name`, `input`, and `inputParseError` (optional `string`) |
| `tool_result` | `toolCallId`, `name` (optional), `isError`, `content`            |

The OpenAI normalizers set `inputParseError` when the model's arguments were
not valid JSON; `input` then holds `{ raw }` with the text as it arrived.

The loop appends three kinds of message, each with the `turnId` of its turn:
the assistant message exactly as the host's `ModelInvoker` returned it, one
`tool` message per tool call (each holding one `tool_result`, in the order
[LOOP.md](LOOP.md#what-a-loop-call-does) gives), and the continue message. The system prompt is
part of the config and is not journaled as a message.

A host appends messages with one of two builders, both exported from the
package root:

| Builder                          | Builds the append input for                                             |
| -------------------------------- | ----------------------------------------------------------------------- |
| `userMessage(text, options?)`    | A user message of one text block, with a null turn ID                   |
| `messageEvent(message, turnId?)` | Any `CanonicalMessage`: another role, several blocks, images, a turn ID |

`userMessage()` takes `{ runtime?, metadata? }`. The message ID and
`createdAt` come from `runtime` (default `defaultRuntime`), so pass the
runtime the journal and the loop were given. `metadata` becomes the
message's `metadata`. It throws `TypeError` for a `text` that is not a
string or is empty, for a second argument that is not an options object (a
runtime passed bare and an array are refused), for an option key it does
not have, for a `runtime` without `createId` and `nowIso` functions, and
for a `metadata` that is not an object.

#### Message metadata the loop writes

`data.message.metadata.status` tells the loop's own messages apart:

| `metadata.status`                              | Message        | Also in `metadata`             | Meaning                                                          |
| ---------------------------------------------- | -------------- | ------------------------------ | ---------------------------------------------------------------- |
| `succeeded`, `failed`, `pending`, or `unknown` | `tool` result  | `invocationId`, `evidenceRefs` | The result of an executed action; the status is the receipt's    |
| `denied`                                       | `tool` result  | `authorizationEventId`         | The gate denied the call; it did not run                         |
| `awaiting_authorization`                       | `tool` result  | `authorizationRequestEventId`  | Placeholder for a held call; the real result replaces it later   |
| `malformed_call`                               | `tool` result  | `parseError`, `stopReason`     | The call's arguments did not parse; it did not run               |
| `output_limit_continuation`                    | `user` message | `continuesMessageId`           | The continue message after an answer cut off at the output limit |

Every `tool` result in the table except `succeeded` has `isError: true`.
`stopReason` is omitted when the journal does not record one. The last two
rows are written only under the loop options `recoverMalformedToolCalls` and
`continueAfterOutputLimit` ([CUTOFF.md](CUTOFF.md)); `denied` and
`awaiting_authorization` only under the gate ([GUARDS.md](GUARDS.md)).

The strings are exported, so a reader need not spell them:

| Constant                           | Value                       |
| ---------------------------------- | --------------------------- |
| `DENIED_STATUS`                    | `denied`                    |
| `AWAITING_AUTHORIZATION_STATUS`    | `awaiting_authorization`    |
| `MALFORMED_CALL_STATUS`            | `malformed_call`            |
| `OUTPUT_LIMIT_CONTINUATION_STATUS` | `output_limit_continuation` |

`LoopMessageStatus` is the type of every value in the table: the four
receipt statuses and these four.

A placeholder is not the call's result. When the answer arrives, the journal
keeps both messages and `projectContext()` shows the answer in the
placeholder's position.

### `context.compacted`

The host writes the summary and appends it with `compactionEvent()`; the
kernel records it and uses it when computing context
([CONCEPTS.md](CONCEPTS.md)). The fields sit directly in `data`:

| Field                      | Type                               | Meaning                                                                 |
| -------------------------- | ---------------------------------- | ----------------------------------------------------------------------- |
| `summarizesThroughEventId` | `string`                           | The last event the summary covers; an earlier event of the same journal |
| `summary`                  | `CanonicalMessage`                 | The message shown in place of the covered messages                      |
| `evidenceRefs`             | `ArtifactRef[]`                    | Artifacts that back the summary; `[]` for none                          |
| `scope`                    | `"local" \| "including_inherited"` | Whether the summary also replaces messages inherited from a parent      |
| `projectorVersion`         | `number`                           | Version of the host logic that wrote the summary; 1 or higher           |
| `model`                    | `ProviderRef`, optional            | The model that wrote the summary                                        |

`projectContext()` uses the most recent valid compaction: its summary
replaces every context-visible message through the boundary event, and later
messages stay as they are. A compaction is ignored, not an error, when its
data is malformed, its boundary is not an earlier event of the journal, or
its boundary would separate a tool call from its result (providers reject a
transcript with an unpaired call). Check a boundary before appending with
`compactionBoundaryError(sessionId, events, eventId)`, which returns `null`
when it is safe. A call that is still held by the gate has only a
placeholder result, so a boundary may not pass it.

Use `scope: "local"` in a root session. A child session may use
`"including_inherited"` when the summary was written from its whole context,
inherited messages included. `evidenceRefs` travel with the summary into the
context's `evidenceRefs`; treat a claim in a summary that has no evidence
reference as unverified.

## Model calls

### `model.call.started`

Written before every attempt, so a call the host's retry hook repeats has one
`model.call.started` and one `model.call.completed` per attempt.

| Field                      | Type                       | Meaning                                                                   |
| -------------------------- | -------------------------- | ------------------------------------------------------------------------- |
| `configId`                 | `string`                   | ID of the config passed to this loop call                                 |
| `configVersion`            | `number`                   | Its version                                                               |
| `provider`                 | `ProviderRef`              | `{ provider, model, endpoint? }` from that config                         |
| `contextThroughEventId`    | `string \| null`           | Head of the journal when the context for this call was computed           |
| `configChange`             | `object`, optional         | With `markConfigChanges`: the config differs from the previous call       |
| `fingerprint`              | `object`, optional         | With `fingerprintContext`: `{ tools, system, messages: { count, hash } }` |
| `contextCompactionEventId` | `string \| null`, optional | With `fingerprintContext`: the compaction the context relied on           |
| `fingerprintChange`        | `object`, optional         | With `fingerprintContext`: how this request differs from the previous one |
| `fingerprintError`         | `string`, optional         | With `fingerprintContext`: why a fingerprint or comparison is missing     |

`contextThroughEventId` is the `rawThroughEventId` of the context the loop
sent, so with a custom `project` option it is whatever that function
returned.

`configChange`, present on the first model call made under a different config
ID or version:

| Field                      | Type     | Meaning                                          |
| -------------------------- | -------- | ------------------------------------------------ |
| `previousConfigId`         | `string` | Config ID of the most recent earlier model call  |
| `previousConfigVersion`    | `number` | Its version                                      |
| `previousModelCallEventId` | `string` | The `model.call.started` event that was compared |

`fingerprintChange`, absent on the first fingerprinted call of a session:

| Field             | Type                                         | Meaning                                                         |
| ----------------- | -------------------------------------------- | --------------------------------------------------------------- |
| `layer`           | `"none" \| "tools" \| "system" \| "history"` | The first part of the request, in cache order, that differs     |
| `history`         | `"unchanged" \| "extended" \| "rewritten"`   | What happened to the earlier messages                           |
| `previousEventId` | `string`                                     | The `model.call.started` event compared against                 |
| `expectedRebuild` | `object`, optional                           | `{ cause: "compaction", compactionEventId }`: a planned rewrite |

[TELEMETRY.md](TELEMETRY.md) explains how to read both.

### `model.call.completed`

| Field               | Type                               | Meaning                                                                |
| ------------------- | ---------------------------------- | ---------------------------------------------------------------------- |
| `telemetry`         | `ModelTelemetry`                   | Usage and timing of the call; a zero placeholder when `error` is set   |
| `error`             | `string`, optional                 | Set when the call threw or its response was rejected                   |
| `providerSnapshot`  | `object`, optional                 | `{ provider, raw?, rawArtifact? }`: the provider's exact response      |
| `responseTelemetry` | `ModelTelemetry \| null`, optional | With a `budget`, on a rejected response: its real telemetry, or `null` |
| `failure`           | `ModelCallFailure`, optional       | On a call that threw a `ModelCallError`: what the error carried        |

The event has three forms:

| Form              | `error` | `telemetry`             | Followed by                                  |
| ----------------- | ------- | ----------------------- | -------------------------------------------- |
| Accepted response | absent  | As the invoker returned | The assistant `message.appended`             |
| Call that threw   | set     | Zero placeholder        | A retry, or `run.completed` with `failed`    |
| Rejected response | set     | Zero placeholder        | `model.protocol.error`, then `run.completed` |

`failure` is present only on the second form, and only when the invoker
threw a `ModelCallError`
([MODEL-AND-TOOLS.md](MODEL-AND-TOOLS.md#saying-what-failed-with-modelcallerror)):

| `failure` field | Type                     | Meaning                                                              |
| --------------- | ------------------------ | -------------------------------------------------------------------- |
| `detail`        | any JSON, optional       | What the host recorded about the failure                             |
| `latencyMs`     | `number`, optional       | How long the call ran before it failed                               |
| `telemetry`     | partial `ModelTelemetry` | What the provider reported before the failure; any subset, optional  |
| `invalid`       | `string[]`, optional     | One sentence per field the error carried that could not be journaled |
| `unpriced`      | `string`, optional       | Why the cost the error reported cannot be read; the call is unpriced |

An error that carried nothing journals `failure: {}`. A property of `detail`
whose value is `undefined` is journaled as absent. A cost in
`failure.telemetry.costUsd` and tokens in `failure.telemetry.usage` are
counted by the budget and by the telemetry summary
([TELEMETRY.md](TELEMETRY.md#cost)).

The zero placeholder is the config's provider and model, `latencyMs: 0`,
`usage: { inputTokens: 0, outputTokens: 0 }`, and `stopReason: "error"`. A
rejected response is told from a call that threw by `responseTelemetry` or by
the `model.protocol.error` event after it. `responseTelemetry` is `null` when
the response's telemetry was unusable too. Under `recoverMalformedToolCalls`
a response whose tool call has unparsed arguments is an accepted response.

`ModelTelemetry`:

| Field              | Type               | Meaning                                                                               |
| ------------------ | ------------------ | ------------------------------------------------------------------------------------- |
| `provider`         | `string`           | The adapter that normalized the response (`openai`, `anthropic`, ...)                 |
| `model`            | `string`           | The model that was requested                                                          |
| `latencyMs`        | `number`           | How long the call took, as the invoker measured it                                    |
| `usage`            | `TokenUsage`       | Token counts; see [CACHING.md](CACHING.md#usage-fields)                               |
| `stopReason`       | `ModelStopReason`  | `end`, `tool_use`, `length`, `content_filter`, `pause`, `error`, `aborted`, `unknown` |
| `requestId`        | `string`, optional | The provider's ID for the request                                                     |
| `retries`          | `number`, optional | Retries the invoker made inside one call; the kernel never sets or sums it            |
| `costUsd`          | `number`, optional | The provider's own cost figure; absent means not reported                             |
| `servedModel`      | `string`, optional | The model the provider says answered                                                  |
| `upstreamProvider` | `string`, optional | The upstream an aggregator says served the call                                       |
| `providerMetadata` | `object`, optional | Anything else the adapter kept, such as `costDetails`                                 |

`fromOpenAIChatCompletion()` is the only built-in normalizer that sets
`costUsd`, `upstreamProvider`, and `providerMetadata.costDetails`, and only
when the response reports them ([PROVIDERS.md](PROVIDERS.md)). The loop
journals telemetry as given, so read `upstreamProvider` as "not reported"
unless it is a string.

### `model.call.interrupted`

Written by crash recovery at the start of a loop call. The model is then
called again.

| Field                | Type                   | Meaning                                                                        |
| -------------------- | ---------------------- | ------------------------------------------------------------------------------ |
| `phase`              | `"invoke" \| "record"` | What was lost (below)                                                          |
| `interruptedEventId` | `string`               | The `model.call.started` (`invoke`) or `model.call.completed` (`record`) event |
| `reason`             | `string`               | The same fact in words                                                         |

`invoke` means a call started and no completion was journaled: the provider
may have answered and billed, and the response is gone. `record` means the
completion was journaled and the assistant message was not: the call is
counted, and only the message was lost.

### `model.protocol.error`

Written straight after the `model.call.completed` of a rejected response. The
loop call ends `failed` and the assistant message is not journaled.

| Field   | Type     | Meaning                                                      |
| ------- | -------- | ------------------------------------------------------------ |
| `error` | `string` | What was wrong, for example `duplicate tool call id: call_1` |

## Actions

An action is the kernel's record of executing one tool call. It has two
parts: the `ActionInvocation` the loop built, and the `ActionReceipt` the
host's `ActionExecutor` returned.

### `action.started`

Written before the executor is called.

| Field        | Type               | Meaning                      |
| ------------ | ------------------ | ---------------------------- |
| `invocation` | `ActionInvocation` | What is about to be executed |

`ActionInvocation`:

| Field                   | Type               | Meaning                                                                      |
| ----------------------- | ------------------ | ---------------------------------------------------------------------------- |
| `invocationId`          | `string`           | Unique ID of this execution; receipts and results refer to it                |
| `sessionId`             | `string`           | The session                                                                  |
| `turnId`                | `string`           | The turn whose model call issued the tool call                               |
| `call`                  | `ToolCallBlock`    | The tool call: `id`, `name`, `input`                                         |
| `idempotencyKey`        | `string`           | Stable key for this tool call; see [Tool call identity](#tool-call-identity) |
| `authorityGrant`        | `string`, optional | The `grant` the gate returned with `allow`                                   |
| `expectedPostcondition` | `string`, optional | Never set by the loop                                                        |

`idempotencyKey` is optional in the type, and the loop always sets it.

### `action.completed`

Written when the executor returns, when crash recovery reconciles an action
through the `reconcileAction` option, or when a host calls
`appendActionReconciliation()`. One action can therefore have more than one
`action.completed`: a `pending` receipt and, later, the terminal one.

| Field        | Type               | Meaning                                 |
| ------------ | ------------------ | --------------------------------------- |
| `invocation` | `ActionInvocation` | The same invocation as `action.started` |
| `receipt`    | `ActionReceipt`    | What the executor reported              |

`ActionReceipt`:

| Field                   | Type                      | Meaning                                                                  |
| ----------------------- | ------------------------- | ------------------------------------------------------------------------ |
| `invocationId`          | `string`                  | Must equal the invocation's                                              |
| `status`                | `ActionStatus`            | `succeeded`, `failed`, `pending`, or `unknown` (below)                   |
| `content`               | `ContentBlock[]`          | The tool output the model is shown                                       |
| `externalOperationId`   | `string`, optional        | The executor's ID for the operation in the system it called              |
| `observedPostcondition` | `string`, optional        | The executor's note on the state it observed afterward                   |
| `evidenceRefs`          | `ArtifactRef[]`, optional | Artifacts that back the result; copied to the tool message metadata      |
| `completesRun`          | `boolean`, optional       | This result ends the run; acted on only under `completeOnReceipt`        |
| `metadata`              | `object`, optional        | Host data. The loop sets `{ thrown: true }` on a receipt it wrote itself |

The kernel stores `externalOperationId` and `observedPostcondition` and never
reads them. They are for the host's own reconciliation.

| `status`    | Meaning                                              | What the loop does                                        |
| ----------- | ---------------------------------------------------- | --------------------------------------------------------- |
| `succeeded` | The action ran and worked                            | Appends the result and continues                          |
| `failed`    | The action ran and failed                            | Appends an error result and continues                     |
| `pending`   | The effect was started and has not finished          | Appends a provisional result, then returns `checkpointed` |
| `unknown`   | The executor cannot tell whether the effect happened | The same as `pending`                                     |

The provisional result is the receipt's `content` in a `tool_result` block
marked `isError: true`, in a message whose `metadata.status` is `pending` or
`unknown`. The result written at reconciliation takes its place in the
context.

`unknown` is distinct from `failed` on purpose: after a timeout the effect may
have happened, so the host checks before anything is retried. `succeeded` and
`failed` are terminal. When the executor throws, or returns a receipt that
fails validation, the loop writes a `failed` receipt itself with the error
text as content and `metadata: { thrown: true }`. What a host does with
`pending` and `unknown` is in
[MODEL-AND-TOOLS.md](MODEL-AND-TOOLS.md#receipt-statuses).

### Tool call identity

A tool call ID identifies a call only within the assistant message that
issued it. Providers may reuse IDs from turn to turn (`call_0` on every
turn), so the kernel never treats a call ID as unique across a journal.
Readers follow the same three rules:

- A `tool_call` block always starts a new call. Nothing journaled for its
  ID before it applies to it.
- A fact recorded by call ID (a `tool_result`, an `authorization.decided`, an
  `authorization.requested`) belongs to the most recent issuance of that ID
  before it in the journal. One that names an ID before any call of that
  journal carried it belongs to no call of that journal: a child's own
  answer to a call it inherited is such a fact.
- A fact that names an `invocationId` belongs to the call that action
  executed. `invocationId` is always unique.

`idempotencyKey` is `<sessionId>:<callId>` for the first issuance of a call ID
in a session and `<sessionId>:<callId>#<n>` for the n-th (n is 2 or more). An
executor that deduplicates on it never answers a later call with an earlier
call's result. `inspectActionState()`, crash recovery, and `projectContext()`
apply these rules: the context keeps the latest result per issuance, so one
turn's result never replaces another turn's.

#### Pairing calls with their facts

`projectToolCalls(events)` applies the two rules for a reader. It returns one
`ToolCallFacts` for each tool call the journal's assistant messages issued,
in the order the calls were issued (by `messageSequence`, then by block
position), with everything the journal records about that call:

<!-- fields: ToolCallFacts -->

| Field                               | Meaning                                                                |
| ----------------------------------- | ---------------------------------------------------------------------- |
| `callId`, `messageEventId`          | Together they identify the call; the pair is unique in a journal       |
| `messageSequence`                   | The journal sequence number of the `messageEventId` event              |
| `messageId`, `turnId`               | The assistant message that issued it, and its turn                     |
| `ordinal`                           | 1 for the first use of this call ID in the journal, 2 for the second   |
| `call`, `malformed`                 | The `tool_call` block, and whether it has `inputParseError`            |
| `stopReason`                        | Stop reason of the reply that issued it, or `null`                     |
| `idempotencyKey`                    | The key the gate and the executor see for this call                    |
| `decisions`, `requests`             | Its `authorization.decided` and `authorization.requested` events       |
| `openRequestEventId`                | The request it is waiting on, or `null`                                |
| `openRequestSequence`               | That event's sequence number, or `null`                                |
| `invocations`                       | One entry per invocation ID; zero or one in a journal the loop wrote   |
| `started`, `completions`, `receipt` | Its `action.started`, every `action.completed`, and the latest receipt |
| `denied`                            | Whether the gate denied it; a denial is final                          |
| `results`, `result`                 | Every tool result, and the latest one that is not a placeholder        |
| `status`                            | One word for where the call stands (next table)                        |

| `status`                 | The call                                                                               |
| ------------------------ | -------------------------------------------------------------------------------------- |
| `unstarted`              | Was issued and nothing else is recorded; the next loop call runs or answers it         |
| `awaiting_authorization` | Is held: the gate's latest answer is `ask`, or a request is open. It has not run       |
| `denied`                 | Was denied by the gate. `result` is `null` only if a crash came before the denial text |
| `malformed`              | Had unparsable arguments and got the `malformed_call` result. It never ran             |
| `started`                | Has `action.started` and no receipt. The effect may have happened: reconcile it        |
| `succeeded`, `failed`    | Has a final receipt with that status                                                   |
| `pending`, `unknown`     | Has a receipt with that status and waits for reconciliation                            |
| `answered`               | Has a tool result and no action or denial: written by the host or an importer          |

The lists and `started` hold the types below. Each entry is read from one
journal event, which `eventId` names and `sequence` places in the journal.

`ToolCallDecision`, an entry of `decisions`:

<!-- fields: ToolCallDecision -->

| Field                            | Type                         | Meaning                                                   |
| -------------------------------- | ---------------------------- | --------------------------------------------------------- |
| `eventId`, `sequence`            | `string`, `number`           | The `authorization.decided` event                         |
| `decision`                       | `"allow" \| "deny" \| "ask"` | What the gate answered                                    |
| `reason`, `grant`, `request`     | optional                     | As in [`authorization.decided`](#authorizationdecided)    |
| `invocationId`, `idempotencyKey` | `string`, optional           | As in the event; absent when the event does not hold them |

`ToolCallAuthorizationRequest`, an entry of `requests`:

<!-- fields: ToolCallAuthorizationRequest -->

| Field                 | Type               | Meaning                                                              |
| --------------------- | ------------------ | -------------------------------------------------------------------- |
| `eventId`, `sequence` | `string`, `number` | The `authorization.requested` event                                  |
| `decisionEventId`     | `string`, optional | The `authorization.decided` event the request follows                |
| `decisionSequence`    | `number`, optional | That event's sequence number, when the journal given holds the event |
| `reason`, `request`   | optional           | As in [`authorization.requested`](#authorizationrequested)           |

`ToolCallStart` (`started`) and `ToolCallCompletion` (an entry of
`completions`):

<!-- fields: ToolCallStart -->
<!-- fields: ToolCallCompletion -->

| Field                 | Type               | Meaning                                                 |
| --------------------- | ------------------ | ------------------------------------------------------- |
| `eventId`, `sequence` | `string`, `number` | The `action.started` or `action.completed` event        |
| `invocation`          | `ActionInvocation` | On `ToolCallStart`: the invocation the event recorded   |
| `receipt`             | `ActionReceipt`    | On `ToolCallCompletion`: the receipt the event recorded |

`ToolCallInvocation`, an entry of `invocations`:

<!-- fields: ToolCallInvocation -->

| Field          | Type                            | Meaning                                                               |
| -------------- | ------------------------------- | --------------------------------------------------------------------- |
| `invocationId` | `string`                        | The ID its `action.started`, `action.completed` and receipt share     |
| `started`      | `ToolCallStart \| null`         | Its `action.started`; `null` when the journal has only the completion |
| `completions`  | `ToolCallCompletion[]`          | Every `action.completed` journaled for it, oldest first               |
| `receipt`      | `ActionReceipt \| null`         | The latest receipt that names its ID, or `null`                       |
| `status`       | `"started"` or a receipt status | `started` with no receipt, otherwise the receipt's status             |

`ToolCallResult`, an entry of `results` and the type of `result`:

<!-- fields: ToolCallResult -->

| Field                 | Type               | Meaning                                                                       |
| --------------------- | ------------------ | ----------------------------------------------------------------------------- |
| `eventId`, `sequence` | `string`, `number` | The `message.appended` event of the tool message                              |
| `messageId`           | `string`           | The tool message's ID                                                         |
| `block`               | `ToolResultBlock`  | The `tool_result` block: `toolCallId`, `content`, `isError`                   |
| `status`              | `string \| null`   | The message's `metadata.status` when it is a string                           |
| `invocationId`        | `string \| null`   | The message's `metadata.invocationId` when it is a string                     |
| `placeholder`         | `boolean`          | `true` for the awaiting-authorization placeholder, which is not a real result |

What a tool returned is in `result.block.content`.

**Every event ID has its sequence number beside it**, so facts can be put
in journal order without reading the events again. An `eventId` has a
`sequence` in the same object (each entry of `decisions`, `requests`,
`completions` and `results`, and `started`), and a `<name>EventId` has a
`<name>Sequence`. The inner lists are in journal order, oldest first. The
entries themselves are in issuance order, which is not the order the tools
finished in. To list calls in the order their receipts were journaled:

```ts
import {
  projectToolCalls,
  type JournalEvent,
} from "@sagapranav/harness-kernel";

/** The journal's tool calls, in the order their latest receipts were journaled. */
export function byReceiptOrder(events: JournalEvent[]) {
  const settled = (sequence: number | undefined) => sequence ?? Infinity;
  return projectToolCalls(events).sort(
    (a, b) =>
      settled(a.completions.at(-1)?.sequence) -
      settled(b.completions.at(-1)?.sequence),
  );
}
```

A malformed call that has no result yet is `unstarted` with `malformed:
true`. An executor that threw shows as `failed`. The function is pure and
the loop does not call it. Pass it a whole journal, not a slice: the n-th
use of a call ID is counted from the start. The objects it returns are the
events' own, not copies, and an action whose call ID no message issued has
no entry.

## Authorization and budget

[GUARDS.md](GUARDS.md) explains the authorization gate and the budget. Their
events:

### `authorization.decided`

One per call of the `authorizeAction` hook, with the tool call's `turnId`.
Nothing is written for a hook that throws or returns an invalid decision;
that loop call ends `failed`.

| Field            | Type                         | Meaning                                                                    |
| ---------------- | ---------------------------- | -------------------------------------------------------------------------- |
| `callId`         | `string`                     | The tool call's ID                                                         |
| `toolName`       | `string`                     | The tool call's name                                                       |
| `invocationId`   | `string`                     | The invocation shown to the hook; `action.started` reuses it only on allow |
| `idempotencyKey` | `string`, optional           | The key to file an approval under; absent in journals written before 0.3.2 |
| `decision`       | `"allow" \| "deny" \| "ask"` | What the hook returned                                                     |
| `reason`         | `string`, optional           | As returned; always present for `deny`                                     |
| `grant`          | `string`, optional           | `allow` only; copied to `invocation.authorityGrant`                        |
| `request`        | `object`, optional           | `ask` only; the host's approval payload                                    |

### `authorization.requested`

Written once per held call, straight after the `ask` decision. A repeated
`ask` adds another `authorization.decided` and no second request. The hold
ends when a later `authorization.decided` for the same call says `allow` or
`deny`.

| Field             | Type               | Meaning                                                                     |
| ----------------- | ------------------ | --------------------------------------------------------------------------- |
| `callId`          | `string`           | The held tool call's ID                                                     |
| `toolName`        | `string`           | The held tool call's name                                                   |
| `idempotencyKey`  | `string`, optional | The key to file the approval under; absent in journals written before 0.3.2 |
| `decisionEventId` | `string`           | The `authorization.decided` event that asked                                |
| `reason`          | `string`, optional | As returned by the hook                                                     |
| `request`         | `object`, optional | As returned by the hook                                                     |

### `budget.exceeded`

Written immediately before the `run.completed` of a loop call the `budget`
option stopped. If a crash falls between the two, the next loop call writes a
second `budget.exceeded`, so read the event as "a stop was decided here" and
do not count occurrences.

| Field      | Type                                               | Meaning                                                     |
| ---------- | -------------------------------------------------- | ----------------------------------------------------------- |
| `kind`     | `"cost" \| "tokens" \| "actions" \| "model_calls"` | The bound that was reached                                  |
| `limit`    | `number`                                           | The configured bound                                        |
| `measured` | `number`                                           | The measured value; the loop stops when `measured >= limit` |
| `scope`    | `"session" \| "run"`                               | What was counted                                            |
| `usage`    | `object`                                           | Usage at the time of the stop (next table)                  |

| `usage` field       | Type               | Meaning                                                            |
| ------------------- | ------------------ | ------------------------------------------------------------------ |
| `costUsd`           | `number`           | Cost in scope                                                      |
| `tokens`            | `number`           | Sum of `inputTokens + outputTokens` as each provider reported them |
| `actions`           | `number`           | `action.started` events in scope                                   |
| `modelCalls`        | `number`           | `model.call.completed` events in scope                             |
| `modelCallsStarted` | `number`, optional | `model.call.started` events in scope; only with `maxModelCalls`    |

Whether `tokens` includes cached tokens depends on the provider; see
[CACHING.md](CACHING.md#what-inputtokens-means-per-provider).

## Child sessions and mailbox

### `child.started`

Written to the parent's journal by `SessionManager.fork()`, unless the fork
passed `linkInParent: false`.

| Field            | Type               | Meaning                                  |
| ---------------- | ------------------ | ---------------------------------------- |
| `childSessionId` | `string`           | The child session                        |
| `forkEventId`    | `string`           | The parent event the child was forked at |
| `configId`       | `string`           | The child's config                       |
| `purpose`        | `string`, optional | The child's `purpose`                    |

### `child.completed`

Written to the parent's journal. The parent records that the child finished
and what it concluded; the child's messages stay in the child's own journal.

| Field            | Type                       | Meaning                                                           |
| ---------------- | -------------------------- | ----------------------------------------------------------------- |
| `result`         | `ChildResult`              | The child's result                                                |
| `message`        | `CanonicalMessage`         | A `user` message with the conclusion; this is what the model sees |
| `mailboxMessage` | `MailboxMessage`, optional | The envelope, when the result arrived through a mailbox           |

`ChildResult`:

| Field            | Type                                     | Meaning                                                    |
| ---------------- | ---------------------------------------- | ---------------------------------------------------------- |
| `childSessionId` | `string`                                 | The child session                                          |
| `status`         | `"completed" \| "failed" \| "cancelled"` | How the child ended                                        |
| `conclusion`     | `string`, optional                       | A short answer for the parent                              |
| `noneFound`      | `boolean`, optional                      | The child looked and found nothing; a result, not an error |
| `confidence`     | `number`, optional                       | Between 0 and 1                                            |
| `evidenceRefs`   | `ArtifactRef[]`                          | Artifacts that back the conclusion; `[]` for none          |
| `artifactRefs`   | `ArtifactRef[]`                          | Artifacts the child produced; `[]` for none                |
| `metadata`       | `object`, optional                       | Host data                                                  |

`message.metadata` repeats `childSessionId`, `status`, `noneFound`,
`evidenceRefs`, `artifactRefs`, and `confidence` when given. A second
`child.completed` for the same child is not written: an identical result is
accepted as already recorded, and a different one throws.

### `mailbox.message.received`

Written to the recipient's journal by `receiveMailbox()`, before the mailbox
is acknowledged. `turnId` is `null`.

| Field            | Type               | Meaning                                                        |
| ---------------- | ------------------ | -------------------------------------------------------------- |
| `mailboxMessage` | `MailboxMessage`   | The envelope exactly as sent                                   |
| `message`        | `CanonicalMessage` | A `user` message with the content; this is what the model sees |

`message.id` is `mail:<mailbox message ID>`, and its metadata carries
`mailboxMessageId` and `senderSessionId`. The envelope stays in the journal,
so a delivery retried after a lost acknowledgement is recognized and not
appended twice. A `child_result` envelope is journaled as `child.completed`
instead. [MAILBOX.md](MAILBOX.md) has the envelope's fields and the delivery
guarantees.

## Loop outcome

### `run.completed`

The loop writes `run.completed` as the last event of every loop call that
returns, whatever the outcome. The name does not mean a run finished: a loop
call that checkpointed, failed, or hit a limit writes it too. Check
`data.outcome.status`. A loop call that throws (an invalid option, a
`JournalConflictError`) writes none.

| Field     | Type          | Meaning                                            |
| --------- | ------------- | -------------------------------------------------- |
| `outcome` | `LoopOutcome` | Exactly what `runAgentLoop()` returned to its host |

`LoopOutcome`:

| Field                | Type              | Present on                                    | Meaning                                                          |
| -------------------- | ----------------- | --------------------------------------------- | ---------------------------------------------------------------- |
| `status`             | `string`          | Always                                        | `completed`, `checkpointed`, `failed`, `cancelled`, or `limited` |
| `turns`              | `number`          | Always                                        | Turns this loop call took; 0 when it ended in crash recovery     |
| `completedByCallIds` | `string[]`        | `completed`, when a tool result ended the run | IDs of the tool calls whose receipts had `completesRun`          |
| `reason`             | `string`          | `checkpointed`                                | Why the loop stopped, in words                                   |
| `awaiting`           | `"authorization"` | `checkpointed`, when the gate holds calls     | What the session is waiting for                                  |
| `heldCallIds`        | `string[]`        | With `awaiting`                               | The held tool call IDs                                           |
| `heldCalls`          | `HeldCall[]`      | With `awaiting`                               | The same calls, in the same order, each with its approval key    |
| `error`              | `string`          | `failed`                                      | What went wrong                                                  |
| `limit`              | `number`          | `limited`                                     | The bound that was reached                                       |
| `kind`               | `LoopLimitKind`   | `limited`, see below                          | Which bound                                                      |

A `HeldCall` is `{ callId, idempotencyKey, requestEventId }`: the tool call's
ID, the key to file its approval under ([GUARDS.md](GUARDS.md)), and its
`authorization.requested` event. An outcome journaled before version 0.3.2
has `heldCallIds` only.

`kind` is `cost`, `tokens`, `actions`, or `model_calls` for a budget bound
(a `budget.exceeded` event precedes the outcome), `malformed_tool_calls` or
`output_limit` for the `maxConsecutive` bound of a cut-off option, and
`turns` for `maxTurns` when a `budget` is configured. A `limited` outcome
with no `kind` is a turn limit. A `completed` outcome without
`completedByCallIds` ended with a model turn that issued no tool call.

```ts
import {
  EVENT_TYPES,
  eventData,
  type JournalEvent,
  type LoopOutcome,
} from "@sagapranav/harness-kernel";

/** The outcome of the most recent loop call, or null if none has returned. */
export function lastOutcome(events: JournalEvent[]): LoopOutcome | null {
  const last = events
    .filter((event) => event.type === EVENT_TYPES.runCompleted)
    .at(-1);
  if (last === undefined) return null;
  return eventData(last, EVENT_TYPES.runCompleted)?.outcome ?? null;
}
```

What each outcome means and what the host does next is in
[LOOP.md](LOOP.md). What the loop repairs when it starts after a crash is in
[LOOP.md](LOOP.md#resuming).

## Record events

A host appends these four with the builders in [RECORD.md](RECORD.md), which
has the rules for each. Each record sits under its own data key.

`RecordTarget`, used by feedback and evaluations:

| Field       | Type               | Meaning                             |
| ----------- | ------------------ | ----------------------------------- |
| `sessionId` | `string`           | The session the record is about     |
| `eventId`   | `string`, optional | One event in that session's journal |
| `turnId`    | `string`, optional | One turn in that session            |

### `environment.recorded`

`data.environment`, an `EnvironmentRecord`. Every field is optional; an
omitted field means "not captured".

| Field               | Type                                             | Meaning                                   |
| ------------------- | ------------------------------------------------ | ----------------------------------------- |
| `imageDigest`       | `string`                                         | Container or VM image digest              |
| `repository`        | `{ commit: string; url?: string; ref?: string }` | The checked-out commit                    |
| `uncommittedDiff`   | `ArtifactRef`                                    | Uncommitted changes on top of that commit |
| `workspaceSnapshot` | `ArtifactRef`                                    | An archive of the starting workspace      |
| `resourceLimits`    | `Record<string, number>`                         | Named limits, each a non-negative number  |
| `networkPolicy`     | `{ mode; allowedHosts? }`                        | What the run could reach                  |
| `harness`           | `{ name: string; version: string }`              | The host program that ran the session     |
| `metadata`          | `object`                                         | Anything else                             |

`resourceLimits` has the conventional keys `cpuCores`, `memoryBytes`,
`diskBytes`, and `wallClockMs`, and accepts any other name.
`networkPolicy.mode` is `"none"`, `"allowlist"`, or `"open"`;
`allowedHosts` is a `string[]` and is required for `allowlist`.

### `workspace.changed`

`data.change`, a `WorkspaceChange`. One event per file.

| Field          | Type                       | Meaning                                               |
| -------------- | -------------------------- | ----------------------------------------------------- |
| `path`         | `string`                   | The file, in the host's own path convention           |
| `invocationId` | `string`                   | The `invocationId` of the action that made the change |
| `beforeSha256` | `string \| null`, optional | SHA-256 before; `null` means the file did not exist   |
| `afterSha256`  | `string \| null`, optional | SHA-256 after; `null` means the file was deleted      |
| `diff`         | `ArtifactRef`, optional    | The change itself                                     |
| `metadata`     | `object`, optional         | Anything else                                         |

An omitted digest means it was not captured, which is different from `null`.

### `feedback.recorded`

`data.feedback`, a `FeedbackRecord`.

| Field             | Type                                                  | Meaning                                              |
| ----------------- | ----------------------------------------------------- | ---------------------------------------------------- |
| `target`          | `RecordTarget`                                        | What the feedback is about                           |
| `author`          | `{ kind: "human" \| "model" \| "code"; id?: string }` | Who gave it                                          |
| `kind`            | `"rating" \| "label" \| "comment" \| "correction"`    | What sort of feedback                                |
| `value`           | `number \| string \| boolean \| null`                 | Always present; `null` states that there is no value |
| `comment`         | `string`, optional                                    | Free text; required for `comment`                    |
| `correctedOutput` | `ContentBlock[]`, optional                            | What the output should have been                     |
| `correctedAction` | `{ name: string; input: unknown }`, optional          | What the tool call should have been                  |
| `metadata`        | `object`, optional                                    | Anything else                                        |

### `evaluation.recorded`

`data.evaluation`, an `EvaluationRecord`.

| Field          | Type                                                  | Meaning                                                    |
| -------------- | ----------------------------------------------------- | ---------------------------------------------------------- |
| `evaluator`    | `EvaluatorRef`                                        | Who or what judged (next table)                            |
| `target`       | `RecordTarget`                                        | What was judged                                            |
| `outcome`      | `"evaluated" \| "not_evaluated"`                      | Whether a verdict was reached                              |
| `scores`       | `Record<string, number \| boolean \| string \| null>` | Named scores; `{}` for none; `null` for one not computed   |
| `passed`       | `boolean`, optional                                   | The pass or fail verdict; never present on `not_evaluated` |
| `explanation`  | `string`, optional                                    | The reasoning; required for `not_evaluated`                |
| `evidenceRefs` | `ArtifactRef[]`                                       | Evidence that can be checked; an explicit `[]` for none    |
| `metadata`     | `object`, optional                                    | Anything else                                              |

`EvaluatorRef`:

| Field        | Type                           | Meaning                                              |
| ------------ | ------------------------------ | ---------------------------------------------------- |
| `kind`       | `"code" \| "model" \| "human"` | The sort of evaluator                                |
| `id`         | `string`                       | Stable identity; `evaluationProjection` keys on it   |
| `version`    | `string`                       | Version of the check, rubric, or guideline           |
| `model`      | `ProviderRef`, optional        | The judging model                                    |
| `promptHash` | `string`, optional             | Digest of the judge prompt that produced the verdict |
