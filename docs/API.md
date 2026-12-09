# API index

Every export of `@sagapranav/harness-kernel`, one line each, with the guide
that explains it. This page is an index: it says what each name is and where
to read about it. The linked guide has the fields of each type a host builds
or reads: `ModelRequest`, `ContextProjection`, `ModelStreamEvent`,
`ToolCallFacts` and the types inside it, and what `inspectActionState()`
returns. The `.d.ts` files, which ship in the package, have every signature.

## Subpaths

Import from the package root, or from a subpath to say which module you
depend on. The root re-exports every subpath except `/node` and `/testing`.

```ts
import { runAgentLoop, type LoopOutcome } from "@sagapranav/harness-kernel";
import { runAgentLoop as sameFunction } from "@sagapranav/harness-kernel/loop";
import { createFileStorage } from "@sagapranav/harness-kernel/node";
```

| Subpath                            | What it holds                                                                        |
| ---------------------------------- | ------------------------------------------------------------------------------------ |
| `.`                                | Everything below except `/node` and `/testing`, in one import                        |
| [`/protocol`](#protocol)           | Every shared type: messages, events, configs, receipts, outcomes                     |
| [`/events`](#events)               | The data type of each kernel event, and a checked reader                             |
| [`/journal`](#journal)             | The journal interface and the memory journal                                         |
| [`/projection`](#projection)       | Event type names, message builders, the context, compaction, derived views           |
| [`/loop`](#loop)                   | `runAgentLoop()`, its options, the invoker and executor interfaces                   |
| [`/sessions`](#sessions)           | Creating, forking and completing sessions; the session catalog                       |
| [`/providers`](#providers)         | Normalizers and encoders for OpenAI and Anthropic formats                            |
| [`/telemetry`](#telemetry)         | Token, cost and cache totals computed from a journal                                 |
| [`/fingerprint`](#fingerprint)     | The context fingerprint, for finding why a prompt cache missed                       |
| [`/artifacts`](#artifacts)         | Content-addressed storage for bytes kept outside the journal                         |
| [`/storage`](#storage)             | The bundle of storage interfaces and its memory implementation                       |
| [`/runtime`](#runtime)             | IDs, the clock and SHA-256, replaceable for tests                                    |
| [`/json`](#json)                   | JSON validation, copying and comparison                                              |
| [`/execution`](#execution)         | The journal lease that fences out a stale writer                                     |
| [`/work`](#work)                   | The queue interface, the memory queue, the worker host                               |
| [`/orchestration`](#orchestration) | Dispatching a session to a queue as a work item                                      |
| [`/mailbox`](#mailbox)             | Messages between sessions                                                            |
| [`/record`](#record)               | Environment, file-change, feedback and evaluation events                             |
| [`/atif`](#atif)                   | Export of a session to the ATIF trajectory format                                    |
| [`/conformance`](#conformance)     | Checks that an adapter keeps the contract of its interface                           |
| [`/testing`](#testing)             | A scripted model and a fixed runtime, for tests and examples. Not in the root import |
| [`/version`](#version)             | The package version as a constant                                                    |
| [`/node`](#node)                   | Filesystem adapters and the HTML viewer. Node.js only; not in the root import        |

The kind column says how a name is used: a `function` is called, a `class`
is constructed or extended, a `constant` is read, and a `type` exists only
at compile time and is imported with `import type`.

## `/protocol`

Types only; this module has no code.

| Name                      | Kind | What it is                                                                             | Guide                                                               |
| ------------------------- | ---- | -------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| `ActionAuthorization`     | type | What `authorizeAction` returns for one tool call: `allow`, `deny` or `ask`             | [GUARDS.md](GUARDS.md#authorization-gate)                           |
| `ActionInvocation`        | type | One tool call about to run: its IDs, the call, and its idempotency key                 | [MODEL-AND-TOOLS.md](MODEL-AND-TOOLS.md#writing-an-action-executor) |
| `ActionReceipt`           | type | What a tool call returned: a status, content, and optional evidence                    | [MODEL-AND-TOOLS.md](MODEL-AND-TOOLS.md#writing-an-action-executor) |
| `ActionStatus`            | type | A receipt's status: `succeeded`, `failed`, `pending` or `unknown`                      | [MODEL-AND-TOOLS.md](MODEL-AND-TOOLS.md#receipt-statuses)           |
| `AppendEventInput`        | type | An event as passed to `journal.append()`, before the journal assigns its envelope      | [EVENTS.md](EVENTS.md#the-envelope)                                 |
| `ArtifactRef`             | type | A reference to stored bytes by SHA-256 digest, with size and media type                | [STORAGE.md](STORAGE.md#artifacts)                                  |
| `CacheWriteDetail`        | type | One prompt-cache write of a model call: its lifetime and token count                   | [CACHING.md](CACHING.md#usage-fields)                               |
| `CanonicalMessage`        | type | A message in the provider-neutral form the journal stores                              | [EVENTS.md](EVENTS.md#messageappended)                              |
| `ChildResult`             | type | The conclusion a child session returns to its parent                                   | [LOOP.md](LOOP.md#running-a-child-session)                          |
| `ContentBlock`            | type | One block of a message: text, image, file, tool call, tool result, reasoning, provider | [EVENTS.md](EVENTS.md#messageappended)                              |
| `ContextCompaction`       | type | The data of a compaction: the summary and the last event it covers                     | [CONCEPTS.md](CONCEPTS.md#compaction)                               |
| `ContextProjection`       | type | The context: the messages a model call is shown, computed from the journal             | [MODEL-AND-TOOLS.md](MODEL-AND-TOOLS.md#writing-a-model-invoker)    |
| `EnvironmentRecord`       | type | The starting conditions of a run, as `environment.recorded` stores them                | [RECORD.md](RECORD.md#environment)                                  |
| `EvaluationRecord`        | type | One verdict from a check or a judge, as `evaluation.recorded` stores it                | [RECORD.md](RECORD.md#evaluations)                                  |
| `EvaluationScore`         | type | One named score of an evaluation: a number, boolean, string or `null`                  | [RECORD.md](RECORD.md#evaluations)                                  |
| `EvaluatorRef`            | type | Who evaluated: a kind, an ID, and optionally a version, model and prompt hash          | [RECORD.md](RECORD.md#evaluations)                                  |
| `EventCategory`           | type | An event's category: `context`, `trace` or `control`                                   | [EVENTS.md](EVENTS.md#the-envelope)                                 |
| `EvidenceClaim`           | type | A claim with the artifact references that support it                                   | [CONCEPTS.md](CONCEPTS.md#artifacts)                                |
| `FeedbackAuthor`          | type | Who gave feedback: a kind and an optional ID                                           | [RECORD.md](RECORD.md#feedback)                                     |
| `FeedbackKind`            | type | The kind of a feedback record: `rating`, `label`, `comment` or `correction`            | [RECORD.md](RECORD.md#feedback)                                     |
| `FeedbackRecord`          | type | One piece of feedback, as `feedback.recorded` stores it                                | [RECORD.md](RECORD.md#feedback)                                     |
| `FeedbackValue`           | type | The value of a feedback record: a number, string, boolean or `null`                    | [RECORD.md](RECORD.md#feedback)                                     |
| `FileBlock`               | type | A content block that refers to a file stored as an artifact                            | [PROVIDERS.md](PROVIDERS.md#images-and-files)                       |
| `HeldCall`                | type | One tool call held for approval, as a `checkpointed` outcome names it                  | [GUARDS.md](GUARDS.md#after-an-authorization-checkpoint)            |
| `ImageBlock`              | type | A content block that refers to an image stored as an artifact                          | [PROVIDERS.md](PROVIDERS.md#images-and-files)                       |
| `ImmutableRunConfig`      | type | A config: provider, model, system prompt, tools and sampling settings                  | [CONCEPTS.md](CONCEPTS.md#sessions-and-configs)                     |
| `InputTokenAccounting`    | type | Whether a provider's `inputTokens` includes cached tokens                              | [CACHING.md](CACHING.md#usage-fields)                               |
| `JournalEvent`            | type | One event as the journal stores it: the envelope and its data                          | [EVENTS.md](EVENTS.md#the-envelope)                                 |
| `LoopLimitKind`           | type | Which bound ended a `limited` loop call                                                | [LOOP.md](LOOP.md#outcomes)                                         |
| `LoopOutcome`             | type | What `runAgentLoop()` returns: a status and the fields that go with it                 | [LOOP.md](LOOP.md#outcomes)                                         |
| `MessageRole`             | type | A message's role: `system`, `user`, `assistant` or `tool`                              | [EVENTS.md](EVENTS.md#messageappended)                              |
| `Metadata`                | type | A free-form JSON object carried on messages, receipts and records                      | [EVENTS.md](EVENTS.md#messageappended)                              |
| `ModelStopReason`         | type | Why a model reply ended, in the kernel's vocabulary                                    | [MODEL-AND-TOOLS.md](MODEL-AND-TOOLS.md#stop-reasons)               |
| `ModelStreamEvent`        | type | One increment of streamed model output, passed to `onStream`                           | [MODEL-AND-TOOLS.md](MODEL-AND-TOOLS.md#streaming)                  |
| `ModelTelemetry`          | type | What one model call used: model, latency, tokens, stop reason, cost                    | [MODEL-AND-TOOLS.md](MODEL-AND-TOOLS.md#writing-a-model-invoker)    |
| `NetworkPolicy`           | type | The network access a run started with, in an `EnvironmentRecord`                       | [RECORD.md](RECORD.md#environment)                                  |
| `NormalizedModelResponse` | type | What a `ModelInvoker` returns: the message, its telemetry, an optional raw copy        | [MODEL-AND-TOOLS.md](MODEL-AND-TOOLS.md#writing-a-model-invoker)    |
| `ProviderBlock`           | type | A content block that keeps provider-specific content the kernel does not interpret     | [PROVIDERS.md](PROVIDERS.md#normalization)                          |
| `ProviderRef`             | type | The provider, model and optional endpoint a config names                               | [CONCEPTS.md](CONCEPTS.md#sessions-and-configs)                     |
| `ReasoningBlock`          | type | A content block of model reasoning, with what the provider needs to accept it back     | [PROVIDERS.md](PROVIDERS.md#reasoning)                              |
| `ReasoningDetail`         | type | One provider-native reasoning fragment, kept as it arrived                             | [PROVIDERS.md](PROVIDERS.md#reasoning)                              |
| `RecordTarget`            | type | What a feedback or evaluation record is about: a session, a turn or an event           | [RECORD.md](RECORD.md#targets)                                      |
| `ResourceLimits`          | type | The CPU, memory, disk and time a run was given, in an `EnvironmentRecord`              | [RECORD.md](RECORD.md#environment)                                  |
| `SessionDescriptor`       | type | A session's identity: its ID, config ID, parent and fork point                         | [CONCEPTS.md](CONCEPTS.md#sessions-and-configs)                     |
| `TextBlock`               | type | A content block of text                                                                | [EVENTS.md](EVENTS.md#messageappended)                              |
| `TokenUsage`              | type | Token counts of one model call, with cache and reasoning counts when reported          | [CACHING.md](CACHING.md#usage-fields)                               |
| `ToolCallBlock`           | type | A content block in which the model asks for a tool to be run                           | [EVENTS.md](EVENTS.md#messageappended)                              |
| `ToolDefinition`          | type | A tool as the config declares it: name, description and input schema                   | [CONCEPTS.md](CONCEPTS.md#sessions-and-configs)                     |
| `ToolResultBlock`         | type | A content block that answers one tool call                                             | [EVENTS.md](EVENTS.md#messageappended)                              |
| `WorkspaceChange`         | type | One file change attributed to an action, as `workspace.changed` stores it              | [RECORD.md](RECORD.md#file-changes)                                 |

## `/events`

| Name                         | Kind     | What it is                                                                                 | Guide                                             |
| ---------------------------- | -------- | ------------------------------------------------------------------------------------------ | ------------------------------------------------- |
| `ActionCompletedData`        | type     | Data of `action.completed`                                                                 | [EVENTS.md](EVENTS.md#actioncompleted)            |
| `ActionStartedData`          | type     | Data of `action.started`                                                                   | [EVENTS.md](EVENTS.md#actionstarted)              |
| `AuthorizationDecidedData`   | type     | Data of `authorization.decided`                                                            | [EVENTS.md](EVENTS.md#authorizationdecided)       |
| `AuthorizationRequestedData` | type     | Data of `authorization.requested`                                                          | [EVENTS.md](EVENTS.md#authorizationrequested)     |
| `BudgetExceededData`         | type     | Data of `budget.exceeded`                                                                  | [EVENTS.md](EVENTS.md#budgetexceeded)             |
| `ChildCompletedData`         | type     | Data of `child.completed`                                                                  | [EVENTS.md](EVENTS.md#childcompleted)             |
| `ChildStartedData`           | type     | Data of `child.started`                                                                    | [EVENTS.md](EVENTS.md#childstarted)               |
| `ContextCompactedData`       | type     | Data of `context.compacted`                                                                | [EVENTS.md](EVENTS.md#contextcompacted)           |
| `EnvironmentRecordedData`    | type     | Data of `environment.recorded`                                                             | [EVENTS.md](EVENTS.md#environmentrecorded)        |
| `EvaluationRecordedData`     | type     | Data of `evaluation.recorded`                                                              | [EVENTS.md](EVENTS.md#evaluationrecorded)         |
| `eventData`                  | function | Returns an event's data typed for one event type, or `null` if it is another type or shape | [EVENTS.md](EVENTS.md#reading-event-data)         |
| `FeedbackRecordedData`       | type     | Data of `feedback.recorded`                                                                | [EVENTS.md](EVENTS.md#feedbackrecorded)           |
| `KernelEventDataMap`         | type     | The data type of every kernel event type, keyed by the type's name                         | [EVENTS.md](EVENTS.md#reading-event-data)         |
| `KernelEventType`            | type     | Any event type the kernel writes: a value of `EVENT_TYPES`                                 | [EVENTS.md](EVENTS.md#reading-event-data)         |
| `MailboxMessageReceivedData` | type     | Data of `mailbox.message.received`                                                         | [EVENTS.md](EVENTS.md#mailboxmessagereceived)     |
| `MessageAppendedData`        | type     | Data of `message.appended`                                                                 | [EVENTS.md](EVENTS.md#messageappended)            |
| `ModelCallCompletedData`     | type     | Data of `model.call.completed`                                                             | [EVENTS.md](EVENTS.md#modelcallcompleted)         |
| `ModelCallConfigChange`      | type     | The `configChange` field of `model.call.started`                                           | [TELEMETRY.md](TELEMETRY.md#config-change-marker) |
| `ModelCallFingerprintChange` | type     | The `fingerprintChange` field of `model.call.started`                                      | [TELEMETRY.md](TELEMETRY.md#context-fingerprint)  |
| `ModelCallInterruptedData`   | type     | Data of `model.call.interrupted`                                                           | [EVENTS.md](EVENTS.md#modelcallinterrupted)       |
| `ModelCallStartedData`       | type     | Data of `model.call.started`                                                               | [EVENTS.md](EVENTS.md#modelcallstarted)           |
| `ModelProtocolErrorData`     | type     | Data of `model.protocol.error`                                                             | [EVENTS.md](EVENTS.md#modelprotocolerror)         |
| `RunCompletedData`           | type     | Data of `run.completed`                                                                    | [EVENTS.md](EVENTS.md#runcompleted)               |
| `SessionStartedData`         | type     | Data of `session.started`                                                                  | [EVENTS.md](EVENTS.md#sessionstarted)             |
| `WorkspaceChangedData`       | type     | Data of `workspace.changed`                                                                | [EVENTS.md](EVENTS.md#workspacechanged)           |

## `/journal`

| Name                        | Kind     | What it is                                                                          | Guide                                   |
| --------------------------- | -------- | ----------------------------------------------------------------------------------- | --------------------------------------- |
| `AppendOptions`             | type     | Options of `append()`: the head the writer expects                                  | [STORAGE.md](STORAGE.md#the-journal)    |
| `assertExpectedJournalHead` | function | Throws `JournalConflictError` when the head is not the expected one; for adapters   | [STORAGE.md](STORAGE.md#the-journal)    |
| `assertSessionId`           | function | Throws when a session ID is not a non-empty string safe to use as a key             | [STORAGE.md](STORAGE.md#the-journal)    |
| `createJournalEvent`        | function | Builds the next event of a journal from an input and the current head; for adapters | [STORAGE.md](STORAGE.md#the-journal)    |
| `JournalConflictError`      | class    | Thrown by `append()` when another writer appended first                             | [STORAGE.md](STORAGE.md#the-journal)    |
| `JournalReadOptions`        | type     | Options of `read()`: a range of sequence numbers                                    | [STORAGE.md](STORAGE.md#the-journal)    |
| `JournalStore`              | type     | The journal interface: `append`, `read` and `head`                                  | [STORAGE.md](STORAGE.md#the-journal)    |
| `MemoryJournalStore`        | class    | A journal kept in memory, for tests and short-lived processes                       | [STORAGE.md](STORAGE.md#the-journal)    |
| `selectJournalEvents`       | function | Applies `JournalReadOptions` to a list of events; for adapters                      | [STORAGE.md](STORAGE.md#the-journal)    |
| `validateChain`             | function | Throws when events do not form one unbroken journal for a session                   | [EVENTS.md](EVENTS.md#how-events-chain) |
| `ValidateChainOptions`      | type     | Options of `validateChain()` for checking a slice of a journal                      | [EVENTS.md](EVENTS.md#how-events-chain) |

## `/projection`

| Name                               | Kind     | What it is                                                                          | Guide                                                   |
| ---------------------------------- | -------- | ----------------------------------------------------------------------------------- | ------------------------------------------------------- |
| `assertProjectionSnapshot`         | function | Throws when a stored snapshot is malformed or belongs to another view; for adapters | [STORAGE.md](STORAGE.md#projections)                    |
| `AWAITING_AUTHORIZATION_STATUS`    | constant | `metadata.status` of the placeholder result of a held call                          | [EVENTS.md](EVENTS.md#message-metadata-the-loop-writes) |
| `compactionBoundaryError`          | function | Says why a compaction may not end at an event, or returns `null` if it may          | [CONCEPTS.md](CONCEPTS.md#compaction)                   |
| `compactionEvent`                  | function | Builds the append input for a `context.compacted` event                             | [CONCEPTS.md](CONCEPTS.md#compaction)                   |
| `DENIED_STATUS`                    | constant | `metadata.status` of the result of a call the gate denied                           | [EVENTS.md](EVENTS.md#message-metadata-the-loop-writes) |
| `EVENT_TYPES`                      | constant | The name of every event type the kernel writes                                      | [EVENTS.md](EVENTS.md#event-types)                      |
| `foldProjection`                   | function | Computes a derived view from events, from scratch or from a stored snapshot         | [STORAGE.md](STORAGE.md#projections)                    |
| `LoopMessageStatus`                | type     | Every `metadata.status` the loop writes on a message                                | [EVENTS.md](EVENTS.md#message-metadata-the-loop-writes) |
| `MALFORMED_CALL_STATUS`            | constant | `metadata.status` of the error result of a malformed tool call                      | [EVENTS.md](EVENTS.md#message-metadata-the-loop-writes) |
| `MemoryProjectionStore`            | class    | A snapshot store kept in memory                                                     | [STORAGE.md](STORAGE.md#projections)                    |
| `messageEvent`                     | function | Builds the append input for a `message.appended` event                              | [EVENTS.md](EVENTS.md#messageappended)                  |
| `omitUnansweredToolCalls`          | function | Removes from a list of messages the tool calls that have no result                  | [LOOP.md](LOOP.md#what-a-child-inherits)                |
| `OmitUnansweredToolCallsOptions`   | type     | Options of `omitUnansweredToolCalls()`: `followedBy`, `startedPlaceholderIds`       | [LOOP.md](LOOP.md#what-a-child-inherits)                |
| `OUTPUT_LIMIT_CONTINUATION_STATUS` | constant | `metadata.status` of the continue message after a cut-off answer                    | [EVENTS.md](EVENTS.md#message-metadata-the-loop-writes) |
| `projectContext`                   | function | Computes the context of a session from its events                                   | [CONCEPTS.md](CONCEPTS.md#context-and-derived-views)    |
| `ProjectContextOptions`            | type     | Options of `projectContext()`: messages and evidence inherited from a parent        | [LOOP.md](LOOP.md#what-a-child-inherits)                |
| `ProjectionDefinition`             | type     | A derived view: a name, a version, an initial state and a reducer                   | [STORAGE.md](STORAGE.md#projections)                    |
| `ProjectionSnapshot`               | type     | A stored state of a derived view and the event it is computed through               | [STORAGE.md](STORAGE.md#projections)                    |
| `ProjectionStore`                  | type     | The interface for storing snapshots: `load` and `save`                              | [STORAGE.md](STORAGE.md#projections)                    |
| `userMessage`                      | function | Builds the append input for a user text message                                     | [EVENTS.md](EVENTS.md#messageappended)                  |
| `UserMessageOptions`               | type     | Options of `userMessage()`: `runtime` and `metadata`                                | [EVENTS.md](EVENTS.md#messageappended)                  |

## `/loop`

| Name                                 | Kind     | What it is                                                                                 | Guide                                                                           |
| ------------------------------------ | -------- | ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------- |
| `ActionExecutor`                     | type     | The interface the host implements to run a tool call, and to reconcile one                 | [MODEL-AND-TOOLS.md](MODEL-AND-TOOLS.md#writing-an-action-executor)             |
| `ActionStateInspection`              | type     | What `inspectActionState()` returns: calls unstarted, unresolved, held or denied           | [LOOP.md](LOOP.md#resuming)                                                     |
| `AgentLoopOptions`                   | type     | The options of `runAgentLoop()`                                                            | [LOOP.md](LOOP.md#options)                                                      |
| `appendActionReconciliation`         | function | Appends a final receipt for an action a host resolved outside a loop call                  | [LOOP.md](LOOP.md#resuming)                                                     |
| `BudgetUsage`                        | type     | What a journal has used: cost, tokens, actions, model calls, unpriced calls                | [GUARDS.md](GUARDS.md#measuring-usage-yourself)                                 |
| `inspectActionState`                 | function | Lists the tool calls of a journal that a loop call would repair before a model call        | [LOOP.md](LOOP.md#resuming)                                                     |
| `isModelCallError`                   | function | Says whether a value is a `ModelCallError`, from this copy of the kernel or another        | [MODEL-AND-TOOLS.md](MODEL-AND-TOOLS.md#saying-what-failed-with-modelcallerror) |
| `LoopBudget`                         | type     | The `budget` option: bounds on cost, tokens, actions and model calls, and pricing hooks    | [GUARDS.md](GUARDS.md#budget)                                                   |
| `MalformedToolCallDescription`       | type     | What the `message` function of `recoverMalformedToolCalls` receives                        | [CUTOFF.md](CUTOFF.md#wording-the-result-yourself)                              |
| `MalformedToolCallRecovery`          | type     | The object form of the `recoverMalformedToolCalls` option                                  | [CUTOFF.md](CUTOFF.md)                                                          |
| `measureBudgetUsage`                 | function | Measures what a journal has used, the way the loop's budget does                           | [GUARDS.md](GUARDS.md#measuring-usage-yourself)                                 |
| `ModelCallError`                     | class    | An error a `ModelInvoker` throws to journal detail, latency and telemetry of a failed call | [MODEL-AND-TOOLS.md](MODEL-AND-TOOLS.md#saying-what-failed-with-modelcallerror) |
| `ModelCallErrorOptions`              | type     | The options of the `ModelCallError` constructor                                            | [MODEL-AND-TOOLS.md](MODEL-AND-TOOLS.md#saying-what-failed-with-modelcallerror) |
| `ModelCallFailure`                   | type     | The `failure` field of `model.call.completed`: what a `ModelCallError` carried             | [EVENTS.md](EVENTS.md#modelcallcompleted)                                       |
| `ModelCallFailureTelemetry`          | type     | The telemetry a `ModelCallError` may carry: any part of `ModelTelemetry`                   | [MODEL-AND-TOOLS.md](MODEL-AND-TOOLS.md#saying-what-failed-with-modelcallerror) |
| `ModelInvoker`                       | type     | The interface the host implements to call a model                                          | [MODEL-AND-TOOLS.md](MODEL-AND-TOOLS.md#writing-a-model-invoker)                |
| `ModelRequest`                       | type     | What `invoke()` receives: the session, the turn, the config, the context, `onStream`       | [MODEL-AND-TOOLS.md](MODEL-AND-TOOLS.md#writing-a-model-invoker)                |
| `OutputLimitContinuation`            | type     | The object form of the `continueAfterOutputLimit` option                                   | [CUTOFF.md](CUTOFF.md#cut-off-answers)                                          |
| `OutputLimitContinuationDescription` | type     | What the `message` function of `continueAfterOutputLimit` receives                         | [CUTOFF.md](CUTOFF.md#cut-off-answers)                                          |
| `projectToolCalls`                   | function | Lists every tool call of a journal with its decisions, receipts, results and status        | [EVENTS.md](EVENTS.md#pairing-calls-with-their-facts)                           |
| `runAgentLoop`                       | function | Runs model turns and tool calls on one session until an outcome                            | [LOOP.md](LOOP.md)                                                              |
| `ToolCallAuthorizationRequest`       | type     | One `authorization.requested` event, as `ToolCallFacts.requests` lists it                  | [EVENTS.md](EVENTS.md#pairing-calls-with-their-facts)                           |
| `ToolCallCompletion`                 | type     | One `action.completed` event, as the tool-call facts carry it                              | [EVENTS.md](EVENTS.md#pairing-calls-with-their-facts)                           |
| `ToolCallDecision`                   | type     | One `authorization.decided` event, as `ToolCallFacts.decisions` lists it                   | [EVENTS.md](EVENTS.md#pairing-calls-with-their-facts)                           |
| `ToolCallFacts`                      | type     | Everything a journal records about one tool call                                           | [EVENTS.md](EVENTS.md#pairing-calls-with-their-facts)                           |
| `ToolCallInvocation`                 | type     | One invocation of a tool call: its `action.started`, its receipts, its status              | [EVENTS.md](EVENTS.md#pairing-calls-with-their-facts)                           |
| `ToolCallResult`                     | type     | One journaled result of a tool call, as `ToolCallFacts.results` lists it                   | [EVENTS.md](EVENTS.md#pairing-calls-with-their-facts)                           |
| `ToolCallStart`                      | type     | One `action.started` event, as the tool-call facts carry it                                | [EVENTS.md](EVENTS.md#pairing-calls-with-their-facts)                           |
| `ToolCallStatus`                     | type     | How one tool call stands: unstarted, held, denied, malformed, started, or a receipt status | [EVENTS.md](EVENTS.md#pairing-calls-with-their-facts)                           |

## `/sessions`

| Name                              | Kind     | What it is                                                                                  | Guide                                        |
| --------------------------------- | -------- | ------------------------------------------------------------------------------------------- | -------------------------------------------- |
| `assertChildResult`               | function | Throws when a `ChildResult` is malformed                                                    | [LOOP.md](LOOP.md#running-a-child-session)   |
| `assertRunConfig`                 | function | Throws when a config is malformed                                                           | [STORAGE.md](STORAGE.md#the-session-catalog) |
| `assertSessionDescriptor`         | function | Throws when a session descriptor is malformed                                               | [STORAGE.md](STORAGE.md#the-session-catalog) |
| `compareSessionOrder`             | function | Compares two sessions in the order `listSessions()` returns them; for adapters              | [STORAGE.md](STORAGE.md#listing-sessions)    |
| `CreateSessionOptions`            | type     | Options of `SessionManager.create()`: an ID, a purpose, metadata                            | [LOOP.md](LOOP.md#create-options)            |
| `DEFAULT_SESSION_PAGE_SIZE`       | constant | The page size of `listSessions()` when `limit` is omitted (100)                             | [STORAGE.md](STORAGE.md#listing-sessions)    |
| `ForkSessionOptions`              | type     | Options of `SessionManager.fork()`: the fork point and whether to link it in the parent     | [LOOP.md](LOOP.md#fork-options)              |
| `ImmutableConfigConflictError`    | class    | Thrown when a config ID already holds a different config; names the fields that differ      | [STORAGE.md](STORAGE.md#the-session-catalog) |
| `ImmutableSessionConflictError`   | class    | Thrown by `create()` and `fork()` when the session ID is taken; has `sessionId` and `cause` | [STORAGE.md](STORAGE.md#the-session-catalog) |
| `isImmutableConfigConflictError`  | function | Says whether a value is an `ImmutableConfigConflictError`, from any copy of the kernel      | [STORAGE.md](STORAGE.md#the-session-catalog) |
| `isImmutableSessionConflictError` | function | Says whether a value is an `ImmutableSessionConflictError`, from any copy of the kernel     | [STORAGE.md](STORAGE.md#the-session-catalog) |
| `MemorySessionCatalog`            | class    | A session catalog kept in memory                                                            | [STORAGE.md](STORAGE.md#the-session-catalog) |
| `selectSessionPage`               | function | Sorts descriptors and cuts one page of `listSessions()`; for adapters                       | [STORAGE.md](STORAGE.md#listing-sessions)    |
| `SessionCatalog`                  | type     | The interface that stores session descriptors and configs                                   | [STORAGE.md](STORAGE.md#the-session-catalog) |
| `SessionListOptions`              | type     | Options of `listSessions()`: `limit` and `cursor`                                           | [STORAGE.md](STORAGE.md#listing-sessions)    |
| `SessionListPage`                 | type     | One page of `listSessions()`: the sessions and the cursor of the next page                  | [STORAGE.md](STORAGE.md#listing-sessions)    |
| `SessionManager`                  | class    | Creates, forks and completes sessions, and computes a child's context                       | [LOOP.md](LOOP.md#running-a-child-session)   |

## `/providers`

| Name                                     | Kind     | What it is                                                                            | Guide                                                                          |
| ---------------------------------------- | -------- | ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| `AnthropicCachedInput`                   | type     | What `toAnthropicInput()` returns when cache hints are passed                         | [CACHING.md](CACHING.md#anthropic)                                             |
| `AnthropicEncodeOptions`                 | type     | Options of `toAnthropicInput()`: the shared encode options plus `cache`               | [CACHING.md](CACHING.md#anthropic)                                             |
| `AnthropicInput`                         | type     | What `toAnthropicInput()` returns: `system` and `messages`                            | [PROVIDERS.md](PROVIDERS.md#encoding)                                          |
| `AnthropicSystemBlock`                   | type     | One system text block of an Anthropic request, with optional `cache_control`          | [CACHING.md](CACHING.md#anthropic)                                             |
| `CacheControl`                           | type     | The `cache_control` value Anthropic and OpenRouter accept                             | [CACHING.md](CACHING.md#cache-hints-in-the-encoders)                           |
| `cacheControl`                           | function | Returns the `cache_control` value for a cache lifetime                                | [CACHING.md](CACHING.md#cache-hints-in-the-encoders)                           |
| `CacheHints`                             | type     | Where an encoder places cache breakpoints: tools, system, the tail of the messages    | [CACHING.md](CACHING.md#cache-hints-in-the-encoders)                           |
| `CacheTtl`                               | type     | The lifetime of a cache breakpoint: `short` or `long`                                 | [CACHING.md](CACHING.md#cache-hints-in-the-encoders)                           |
| `ChatCompletionStreamAccumulator`        | type     | Collects Chat Completions stream chunks into one response: `push` and `response`      | [PROVIDERS.md](PROVIDERS.md#streaming)                                         |
| `ChatCompletionStreamAccumulatorOptions` | type     | Options of the accumulator: which reasoning-detail fields arrive as deltas            | [PROVIDERS.md](PROVIDERS.md#reasoning-details-in-a-stream)                     |
| `createChatCompletionStreamAccumulator`  | function | Creates a `ChatCompletionStreamAccumulator`                                           | [PROVIDERS.md](PROVIDERS.md#streaming)                                         |
| `fromAnthropicMessage`                   | function | Normalizes an Anthropic Messages response                                             | [PROVIDERS.md](PROVIDERS.md#normalization)                                     |
| `fromOpenAIChatCompletion`               | function | Normalizes a Chat Completions response (OpenAI, OpenRouter, compatible endpoints)     | [PROVIDERS.md](PROVIDERS.md#normalization)                                     |
| `fromOpenAIResponse`                     | function | Normalizes an OpenAI Responses API response                                           | [PROVIDERS.md](PROVIDERS.md#normalization)                                     |
| `inlineArtifactBytes`                    | function | Loads the bytes of image and file blocks from an artifact store before encoding       | [PROVIDERS.md](PROVIDERS.md#images-and-files)                                  |
| `MAX_CACHE_BREAKPOINTS`                  | constant | The most cache breakpoints Anthropic accepts in one request (4)                       | [CACHING.md](CACHING.md#anthropic)                                             |
| `NormalizeProviderOptions`               | type     | Options of the normalizers: model, latency, request ID, what to preserve              | [PROVIDERS.md](PROVIDERS.md#normalization)                                     |
| `OpenAIChatEncodeOptions`                | type     | Options of `toOpenAIChatInput()`: the shared ones plus `cache` and `toolResultImages` | [PROVIDERS.md](PROVIDERS.md#encoding)                                          |
| `ProviderEncodeOptions`                  | type     | Options every encoder takes: `unencodable`, `imageDetail`, `malformedToolCalls`       | [PROVIDERS.md](PROVIDERS.md#the-encoders-fail-loudly)                          |
| `ProviderEncodingError`                  | class    | Thrown by an encoder for a block the provider cannot express                          | [PROVIDERS.md](PROVIDERS.md#the-encoders-fail-loudly)                          |
| `REASONING_DETAIL_DELTA_FIELDS`          | constant | The reasoning-detail fields the accumulator joins as text deltas by default           | [PROVIDERS.md](PROVIDERS.md#reasoning-details-in-a-stream)                     |
| `sseJsonEvents`                          | function | Parses a server-sent-event byte stream into its JSON payloads                         | [PROVIDERS.md](PROVIDERS.md#streaming)                                         |
| `toAnthropicInput`                       | function | Encodes messages for the Anthropic Messages API                                       | [PROVIDERS.md](PROVIDERS.md#encoding)                                          |
| `toAnthropicTools`                       | function | Encodes tool definitions for the Anthropic Messages API                               | [PROVIDERS.md](PROVIDERS.md#encoding)                                          |
| `ToolEncodeOptions`                      | type     | Options of the tool encoders: `cache`                                                 | [CACHING.md](CACHING.md#cache-hints-in-the-encoders)                           |
| `ToolResultImageMode`                    | type     | What `toOpenAIChatInput()` does with an image in a tool result: `reject` or `relay`   | [PROVIDERS.md](PROVIDERS.md#relaying-a-tool-results-image-on-chat-completions) |
| `toOpenAIChatInput`                      | function | Encodes messages for Chat Completions                                                 | [PROVIDERS.md](PROVIDERS.md#encoding)                                          |
| `toOpenAIChatTools`                      | function | Encodes tool definitions for Chat Completions                                         | [PROVIDERS.md](PROVIDERS.md#encoding)                                          |
| `toOpenAIInput`                          | function | Encodes messages for the OpenAI Responses API                                         | [PROVIDERS.md](PROVIDERS.md#encoding)                                          |

## `/telemetry`

| Name                   | Kind     | What it is                                                                       | Guide                                                   |
| ---------------------- | -------- | -------------------------------------------------------------------------------- | ------------------------------------------------------- |
| `CacheHealthSummary`   | type     | The `cache` section of the telemetry summary: cache reads, writes and hit ratio  | [CACHING.md](CACHING.md#cache-health)                   |
| `CacheUsage`           | type     | One call's input tokens split the same way for every provider                    | [CACHING.md](CACHING.md#one-reading-for-every-provider) |
| `cacheUsage`           | function | Splits one call's input tokens into uncached, cache-read and cache-write parts   | [CACHING.md](CACHING.md#one-reading-for-every-provider) |
| `inputTokenAccounting` | function | Returns how recorded telemetry counts `inputTokens`, or `null` if it cannot tell | [CACHING.md](CACHING.md#one-reading-for-every-provider) |
| `telemetryCacheUsage`  | function | `cacheUsage()` for recorded telemetry, resolving the accounting itself           | [CACHING.md](CACHING.md#one-reading-for-every-provider) |
| `telemetryProjection`  | constant | The derived view that totals a session's calls, tokens, cost and cache use       | [TELEMETRY.md](TELEMETRY.md#compute-the-summary)        |
| `TelemetrySummary`     | type     | The state of `telemetryProjection`                                               | [TELEMETRY.md](TELEMETRY.md#summary-fields)             |

## `/fingerprint`

| Name                    | Kind     | What it is                                                                            | Guide                                               |
| ----------------------- | -------- | ------------------------------------------------------------------------------------- | --------------------------------------------------- |
| `compareFingerprints`   | function | Says which layer changed between two fingerprints, and whether history was rewritten  | [TELEMETRY.md](TELEMETRY.md#the-fingerprint-module) |
| `ContextFingerprint`    | type     | Hashes of one model request's tools, system prompt and message history                | [TELEMETRY.md](TELEMETRY.md#context-fingerprint)    |
| `FingerprintComparison` | type     | What `compareFingerprints()` returns: the first changed layer and the history verdict | [TELEMETRY.md](TELEMETRY.md#the-fingerprint-module) |
| `fingerprintContext`    | function | Computes the `ContextFingerprint` of a config and a message list                      | [TELEMETRY.md](TELEMETRY.md#the-fingerprint-module) |
| `FingerprintLayer`      | type     | The first layer that changed: `none`, `tools`, `system` or `history`                  | [TELEMETRY.md](TELEMETRY.md#the-fingerprint-module) |
| `isContextFingerprint`  | function | Type guard for a `ContextFingerprint` read from a journal                             | [TELEMETRY.md](TELEMETRY.md#the-fingerprint-module) |
| `messageChainHash`      | function | The rolling hash of the first messages of a list, as the fingerprint computes it      | [TELEMETRY.md](TELEMETRY.md#the-fingerprint-module) |

## `/artifacts`

| Name                     | Kind     | What it is                                                           | Guide                              |
| ------------------------ | -------- | -------------------------------------------------------------------- | ---------------------------------- |
| `artifactBytes`          | function | Returns bytes for a `Uint8Array` or a string (UTF-8)                 | [STORAGE.md](STORAGE.md#artifacts) |
| `ArtifactIntegrityError` | class    | Thrown when stored bytes do not match the reference's digest or size | [STORAGE.md](STORAGE.md#artifacts) |
| `artifactReference`      | function | Computes the `ArtifactRef` of some bytes without storing them        | [STORAGE.md](STORAGE.md#artifacts) |
| `ArtifactStore`          | type     | The artifact interface: `put`, `get` and `has`                       | [STORAGE.md](STORAGE.md#artifacts) |
| `assertArtifactRef`      | function | Throws when an `ArtifactRef` is malformed                            | [STORAGE.md](STORAGE.md#artifacts) |
| `MemoryArtifactStore`    | class    | An artifact store kept in memory                                     | [STORAGE.md](STORAGE.md#artifacts) |
| `PutArtifactOptions`     | type     | Options of `put()`: media type and name                              | [STORAGE.md](STORAGE.md#artifacts) |

## `/storage`

| Name                      | Kind     | What it is                                                                    | Guide                                       |
| ------------------------- | -------- | ----------------------------------------------------------------------------- | ------------------------------------------- |
| `createMemoryStorage`     | function | Creates a storage bundle kept in memory                                       | [STORAGE.md](STORAGE.md#the-storage-bundle) |
| `HarnessStorage`          | type     | The storage bundle: journal, artifacts, projections, sessions and a profile   | [STORAGE.md](STORAGE.md#the-storage-bundle) |
| `StorageComponentProfile` | type     | What one adapter declares: its name, durability, coordination and notes       | [STORAGE.md](STORAGE.md#storage-profiles)   |
| `StorageCoordination`     | type     | How many writers an adapter supports, from `single_instance` to `distributed` | [STORAGE.md](STORAGE.md#storage-profiles)   |
| `StorageDurability`       | type     | Whether an adapter survives the process: `ephemeral` or `durable`             | [STORAGE.md](STORAGE.md#storage-profiles)   |
| `StorageProfile`          | type     | The profile of a bundle: one `StorageComponentProfile` per port               | [STORAGE.md](STORAGE.md#storage-profiles)   |

## `/runtime`

| Name              | Kind     | What it is                                                               | Guide                                     |
| ----------------- | -------- | ------------------------------------------------------------------------ | ----------------------------------------- |
| `createId`        | function | Returns a new random ID with an optional prefix                          | [STORAGE.md](STORAGE.md#runtime-services) |
| `defaultRuntime`  | constant | The `RuntimeServices` the kernel uses when none is passed                | [STORAGE.md](STORAGE.md#runtime-services) |
| `nowIso`          | function | Returns the current time as an ISO 8601 string                           | [STORAGE.md](STORAGE.md#runtime-services) |
| `RuntimeServices` | type     | The interface for IDs, the clock and SHA-256                             | [STORAGE.md](STORAGE.md#runtime-services) |
| `sha256`          | function | Returns the lowercase hex SHA-256 digest of some bytes, using Web Crypto | [STORAGE.md](STORAGE.md#runtime-services) |

## `/json`

| Name                     | Kind     | What it is                                                           | Guide                                               |
| ------------------------ | -------- | -------------------------------------------------------------------- | --------------------------------------------------- |
| `assertJsonSerializable` | function | Throws for a value that would not survive a JSON round trip          | [EVENTS.md](EVENTS.md#event-types-you-define)       |
| `canonicalJson`          | function | Encodes a value as JSON with sorted keys, for hashing and comparison | [TELEMETRY.md](TELEMETRY.md#the-fingerprint-module) |
| `cloneJson`              | function | Returns a deep copy of a JSON value                                  | [EVENTS.md](EVENTS.md#event-types-you-define)       |
| `jsonEqual`              | function | Says whether two JSON values are equal regardless of key order       | [STORAGE.md](STORAGE.md#the-session-catalog)        |

## `/execution`

| Name                           | Kind     | What it is                                                                           | Guide                                                                |
| ------------------------------ | -------- | ------------------------------------------------------------------------------------ | -------------------------------------------------------------------- |
| `AcquireExecutionLeaseRequest` | type     | What `acquireExecutionLease()` takes: the session, the owner, the duration           | [ORCHESTRATION.md](ORCHESTRATION.md#queue-leases-and-journal-leases) |
| `bindExecutionLease`           | function | Wraps a fenced journal and a lease as a `JournalStore` whose appends carry the token | [ORCHESTRATION.md](ORCHESTRATION.md#queue-leases-and-journal-leases) |
| `ExecutionLease`               | type     | A journal lease: the session, the owner, the fencing token and the expiry            | [ORCHESTRATION.md](ORCHESTRATION.md#queue-leases-and-journal-leases) |
| `ExecutionLeaseConflictError`  | class    | Thrown when a lease is held by another owner or a fencing token is stale             | [ORCHESTRATION.md](ORCHESTRATION.md#queue-leases-and-journal-leases) |
| `FencedJournalStore`           | type     | The interface of a journal that checks a fencing token inside each append            | [ORCHESTRATION.md](ORCHESTRATION.md#queue-leases-and-journal-leases) |
| `MemoryFencedJournalStore`     | class    | A fenced journal kept in memory                                                      | [ORCHESTRATION.md](ORCHESTRATION.md#queue-leases-and-journal-leases) |

## `/work`

| Name                     | Kind     | What it is                                                                         | Guide                                                                |
| ------------------------ | -------- | ---------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| `ActiveWorkLease`        | type     | The lease of a work item being worked on: worker, fencing token, expiry            | [ORCHESTRATION.md](ORCHESTRATION.md#queue-leases-and-journal-leases) |
| `assertWorkItem`         | function | Throws when a work item is malformed                                               | [ORCHESTRATION.md](ORCHESTRATION.md#work-items)                      |
| `CheckpointWorkInput`    | type     | What `checkpoint()` takes: a reason, an event ID, an earliest time to run again    | [ORCHESTRATION.md](ORCHESTRATION.md#continuation-and-resume)         |
| `ClaimWorkRequest`       | type     | What `claim()` takes: the worker, its capabilities, kinds, the visibility timeout  | [ORCHESTRATION.md](ORCHESTRATION.md#the-worker-host)                 |
| `CompleteWorkInput`      | type     | What `complete()` takes: a result and metadata                                     | [ORCHESTRATION.md](ORCHESTRATION.md#the-worker-host)                 |
| `FailWorkInput`          | type     | What `fail()` takes: a message, whether to retry, and when                         | [ORCHESTRATION.md](ORCHESTRATION.md#the-worker-host)                 |
| `MemoryWorkQueue`        | class    | A work queue kept in memory                                                        | [ORCHESTRATION.md](ORCHESTRATION.md#work-items)                      |
| `WorkCancellation`       | type     | When and why a work item was cancelled                                             | [ORCHESTRATION.md](ORCHESTRATION.md#work-items)                      |
| `WorkCheckpoint`         | type     | When and why a work item was last checkpointed                                     | [ORCHESTRATION.md](ORCHESTRATION.md#continuation-and-resume)         |
| `WorkCompletion`         | type     | When a work item completed, and its result                                         | [ORCHESTRATION.md](ORCHESTRATION.md#work-items)                      |
| `WorkDeliveryPolicy`     | type     | A work item's limits: `maxAttempts` and `maxContinuations`                         | [ORCHESTRATION.md](ORCHESTRATION.md#work-items)                      |
| `WorkerHost`             | class    | Claims one work item, runs its handler, and reports the result to the queue        | [ORCHESTRATION.md](ORCHESTRATION.md#the-worker-host)                 |
| `WorkerHostOptions`      | type     | Options of `WorkerHost`: the queue, the worker ID, capabilities, handlers          | [ORCHESTRATION.md](ORCHESTRATION.md#the-worker-host)                 |
| `WorkerRunOutcome`       | type     | What `WorkerHost.runOnce()` returns: `idle`, or what happened to the item          | [ORCHESTRATION.md](ORCHESTRATION.md#the-worker-host)                 |
| `WorkFailure`            | type     | A work item's last failure: the message, whether it may be retried, when           | [ORCHESTRATION.md](ORCHESTRATION.md#work-items)                      |
| `WorkHandler`            | type     | The interface the host implements to do one kind of work                           | [ORCHESTRATION.md](ORCHESTRATION.md#the-worker-host)                 |
| `WorkHandlerContext`     | type     | What a handler receives besides the lease: worker ID, abort signal, `heartbeat`    | [ORCHESTRATION.md](ORCHESTRATION.md#the-worker-host)                 |
| `WorkItem`               | type     | One unit of work for a queue: a session, a kind, a payload, a policy               | [ORCHESTRATION.md](ORCHESTRATION.md#work-items)                      |
| `WorkItemConflictError`  | class    | Thrown when a work ID is enqueued again with different content                     | [ORCHESTRATION.md](ORCHESTRATION.md#work-items)                      |
| `WorkLease`              | type     | What `claim()` returns: the item, its attempt and continuation counts, the lease   | [ORCHESTRATION.md](ORCHESTRATION.md#queue-leases-and-journal-leases) |
| `WorkLeaseConflictError` | class    | Thrown when a queue operation names a lease that is no longer the current one      | [ORCHESTRATION.md](ORCHESTRATION.md#queue-leases-and-journal-leases) |
| `WorkQueue`              | type     | The queue interface: enqueue, claim, heartbeat, complete, checkpoint, fail, cancel | [ORCHESTRATION.md](ORCHESTRATION.md#work-items)                      |
| `WorkRecord`             | type     | A work item with its state, counts, lease and last result, as the queue stores it  | [ORCHESTRATION.md](ORCHESTRATION.md#work-items)                      |
| `WorkResolution`         | type     | What a handler returns: `completed`, `checkpointed` or `failed`                    | [ORCHESTRATION.md](ORCHESTRATION.md#the-worker-host)                 |
| `WorkState`              | type     | A work item's state: queued, leased, completed, failed, cancelled, dead_lettered   | [ORCHESTRATION.md](ORCHESTRATION.md#work-items)                      |

## `/orchestration`

| Name                        | Kind     | What it is                                                                      | Guide                                                                        |
| --------------------------- | -------- | ------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| `createSessionRunWork`      | function | Builds the work item that runs one session, with an ID that is safe to retry    | [ORCHESTRATION.md](ORCHESTRATION.md#dispatching-a-child-session-to-a-worker) |
| `DEFAULT_AGENT_WORK_POLICY` | constant | The delivery policy of a session work item when none is given                   | [ORCHESTRATION.md](ORCHESTRATION.md#work-items)                              |
| `DispatchedSessionRun`      | type     | What the dispatcher returns: the session and its work record                    | [ORCHESTRATION.md](ORCHESTRATION.md#dispatching-a-child-session-to-a-worker) |
| `SessionRunPayload`         | type     | The payload of a session work item: config ID, parent, purpose, input           | [ORCHESTRATION.md](ORCHESTRATION.md#dispatching-a-child-session-to-a-worker) |
| `SessionRunWorkOptions`     | type     | Options of `createSessionRunWork()`: work ID, kind, capabilities, policy, input | [ORCHESTRATION.md](ORCHESTRATION.md#dispatching-a-child-session-to-a-worker) |
| `SessionWorkDispatcher`     | class    | Creates or forks a session and enqueues the work item that runs it              | [ORCHESTRATION.md](ORCHESTRATION.md#dispatching-a-child-session-to-a-worker) |

## `/mailbox`

| Name                       | Kind     | What it is                                                                       | Guide                                                  |
| -------------------------- | -------- | -------------------------------------------------------------------------------- | ------------------------------------------------------ |
| `assertMailboxDelivery`    | function | Throws when a delivery record is malformed; for adapters                         | [MAILBOX.md](MAILBOX.md#storage-adapters)              |
| `assertMailboxMessage`     | function | Throws when a mailbox message is malformed                                       | [MAILBOX.md](MAILBOX.md#the-message-contract)          |
| `assertMailboxReadOptions` | function | Throws when read options are malformed; for adapters                             | [MAILBOX.md](MAILBOX.md#storage-adapters)              |
| `assertMailboxSnapshot`    | function | Throws when an adapter snapshot is malformed; for adapters                       | [MAILBOX.md](MAILBOX.md#storage-adapters)              |
| `MailboxConflictError`     | class    | Thrown when a message ID is sent again with different content                    | [MAILBOX.md](MAILBOX.md#the-message-contract)          |
| `MailboxContentBlock`      | type     | A block mail may carry: text, image or file                                      | [MAILBOX.md](MAILBOX.md#the-message-contract)          |
| `MailboxDelivery`          | type     | Where mail was delivered: the recipient's session, event and sequence            | [MAILBOX.md](MAILBOX.md#the-message-contract)          |
| `mailboxEvent`             | function | Builds the append input for a `mailbox.message.received` event                   | [MAILBOX.md](MAILBOX.md#using-a-mailbox-with-the-loop) |
| `MailboxMessage`           | type     | One message: sender, recipient, body, and an optional message it replies to      | [MAILBOX.md](MAILBOX.md#the-message-contract)          |
| `MailboxReadOptions`       | type     | Options of `read()`: a starting sequence, a status and a limit                   | [MAILBOX.md](MAILBOX.md#the-message-contract)          |
| `MailboxReceiveResult`     | type     | What `receiveMailbox()` returns: the events appended and the mail acknowledged   | [MAILBOX.md](MAILBOX.md#using-a-mailbox-with-the-loop) |
| `MailboxRecord`            | type     | A message as the mailbox stores it: sequence, status and delivery                | [MAILBOX.md](MAILBOX.md#the-message-contract)          |
| `MailboxSnapshot`          | type     | The whole state of a mailbox as an adapter may persist it                        | [MAILBOX.md](MAILBOX.md#storage-adapters)              |
| `MailboxStore`             | type     | The mailbox interface: `send`, `get`, `read`, `acknowledge`, `pendingRecipients` | [MAILBOX.md](MAILBOX.md#the-message-contract)          |
| `MailboxWaitResult`        | type     | What `waitForMailbox()` returns: `available`, `timeout` or `cancelled`           | [MAILBOX.md](MAILBOX.md#waiting-monitoring-and-waking) |
| `MemoryMailboxStore`       | class    | A mailbox kept in memory                                                         | [MAILBOX.md](MAILBOX.md#what-ships)                    |
| `receiveMailbox`           | function | Appends a session's pending mail to its journal, then acknowledges it            | [MAILBOX.md](MAILBOX.md#using-a-mailbox-with-the-loop) |
| `ReceiveMailboxOptions`    | type     | Options of `receiveMailbox()`: session, mailbox, journal, a limit                | [MAILBOX.md](MAILBOX.md#using-a-mailbox-with-the-loop) |
| `waitForMailbox`           | function | Waits until a session has pending mail, a timeout passes or a signal aborts      | [MAILBOX.md](MAILBOX.md#waiting-monitoring-and-waking) |
| `WaitForMailboxOptions`    | type     | Options of `waitForMailbox()`: timeout, poll interval, abort signal              | [MAILBOX.md](MAILBOX.md#waiting-monitoring-and-waking) |

## `/record`

| Name                      | Kind     | What it is                                                              | Guide                                         |
| ------------------------- | -------- | ----------------------------------------------------------------------- | --------------------------------------------- |
| `assertEnvironmentRecord` | function | Throws when an `EnvironmentRecord` is malformed                         | [RECORD.md](RECORD.md#environment)            |
| `assertEvaluationRecord`  | function | Throws when an `EvaluationRecord` is malformed                          | [RECORD.md](RECORD.md#evaluations)            |
| `assertFeedbackRecord`    | function | Throws when a `FeedbackRecord` is malformed                             | [RECORD.md](RECORD.md#feedback)               |
| `assertWorkspaceChange`   | function | Throws when a `WorkspaceChange` is malformed                            | [RECORD.md](RECORD.md#file-changes)           |
| `environmentEvent`        | function | Builds the append input for an `environment.recorded` event             | [RECORD.md](RECORD.md#append-a-record)        |
| `evaluationEvent`         | function | Builds the append input for an `evaluation.recorded` event              | [RECORD.md](RECORD.md#append-a-record)        |
| `evaluationProjection`    | constant | The derived view that summarizes a session's feedback and verdicts      | [RECORD.md](RECORD.md#the-evaluation-summary) |
| `EvaluationSummary`       | type     | The state of `evaluationProjection`                                     | [RECORD.md](RECORD.md#the-evaluation-summary) |
| `EvaluationVerdict`       | type     | The most recent verdict one evaluator recorded, as the summary holds it | [RECORD.md](RECORD.md#the-evaluation-summary) |
| `feedbackEvent`           | function | Builds the append input for a `feedback.recorded` event                 | [RECORD.md](RECORD.md#append-a-record)        |
| `workspaceChangeEvent`    | function | Builds the append input for a `workspace.changed` event                 | [RECORD.md](RECORD.md#append-a-record)        |

## `/atif`

| Name                        | Kind     | What it is                                                                    | Guide                                           |
| --------------------------- | -------- | ----------------------------------------------------------------------------- | ----------------------------------------------- |
| `ATIF_EXTRA_KEY`            | constant | The key under which kernel-specific data sits in ATIF `extra` objects         | [EXPORT.md](EXPORT.md#mapping)                  |
| `ATIF_SCHEMA_VERSION`       | constant | The ATIF version the exporter writes                                          | [EXPORT.md](EXPORT.md#root-and-agent)           |
| `AtifAgent`                 | type     | The `agent` object of a trajectory                                            | [EXPORT.md](EXPORT.md#root-and-agent)           |
| `AtifChildReference`        | type     | Where the exporter finds a child session's trajectory: embedded or by path    | [EXPORT.md](EXPORT.md#child-sessions)           |
| `AtifContent`               | type     | ATIF message content: a string or a list of parts                             | [EXPORT.md](EXPORT.md#content-images-and-files) |
| `AtifContentPart`           | type     | One part of ATIF content: text or a media reference                           | [EXPORT.md](EXPORT.md#content-images-and-files) |
| `AtifExportInput`           | type     | What `toAtifTrajectory()` takes: session, events, config, optional references | [EXPORT.md](EXPORT.md#usage)                    |
| `AtifFinalMetrics`          | type     | The `final_metrics` object of a trajectory                                    | [EXPORT.md](EXPORT.md#metrics)                  |
| `AtifMediaSource`           | type     | The media type and path of an ATIF media part                                 | [EXPORT.md](EXPORT.md#content-images-and-files) |
| `AtifMetrics`               | type     | The `metrics` object of one step                                              | [EXPORT.md](EXPORT.md#metrics)                  |
| `AtifObservation`           | type     | The `observation` object of one step: its tool results                        | [EXPORT.md](EXPORT.md#steps)                    |
| `AtifObservationResult`     | type     | One tool result inside an observation                                         | [EXPORT.md](EXPORT.md#steps)                    |
| `AtifStep`                  | type     | One step of a trajectory                                                      | [EXPORT.md](EXPORT.md#steps)                    |
| `AtifSubagentTrajectoryRef` | type     | A reference from a tool result to a child's trajectory                        | [EXPORT.md](EXPORT.md#child-sessions)           |
| `AtifToolCall`              | type     | One tool call of a step                                                       | [EXPORT.md](EXPORT.md#steps)                    |
| `AtifTrajectory`            | type     | The exported document                                                         | [EXPORT.md](EXPORT.md#root-and-agent)           |
| `toAtifTrajectory`          | function | Converts one session into an ATIF trajectory                                  | [EXPORT.md](EXPORT.md#usage)                    |

## `/conformance`

| Name                             | Kind     | What it is                                                                   | Guide                                                      |
| -------------------------------- | -------- | ---------------------------------------------------------------------------- | ---------------------------------------------------------- |
| `assertOrchestrationConformance` | function | Throws `OrchestrationConformanceError` when a report has a failed check      | [ORCHESTRATION.md](ORCHESTRATION.md#qualifying-an-adapter) |
| `assertStorageConformance`       | function | Throws `StorageConformanceError` when a report has a failed check            | [STORAGE.md](STORAGE.md#conformance-checks)                |
| `checkArtifactStore`             | function | Checks an `ArtifactStore`                                                    | [STORAGE.md](STORAGE.md#conformance-checks)                |
| `checkFencedJournalStore`        | function | Checks a `FencedJournalStore`                                                | [ORCHESTRATION.md](ORCHESTRATION.md#qualifying-an-adapter) |
| `checkHarnessStorage`            | function | Checks every port of a storage bundle and returns one report                 | [STORAGE.md](STORAGE.md#conformance-checks)                |
| `checkJournalStore`              | function | Checks a `JournalStore`                                                      | [STORAGE.md](STORAGE.md#conformance-checks)                |
| `checkMailboxStore`              | function | Checks a `MailboxStore`                                                      | [MAILBOX.md](MAILBOX.md#storage-adapters)                  |
| `checkOrchestration`             | function | Checks a queue, and a fenced journal and a mailbox when given, in one report | [ORCHESTRATION.md](ORCHESTRATION.md#qualifying-an-adapter) |
| `CheckOrchestrationOptions`      | type     | Options of `checkOrchestration()`: the adapters to check                     | [ORCHESTRATION.md](ORCHESTRATION.md#qualifying-an-adapter) |
| `checkProjectionStore`           | function | Checks a `ProjectionStore`                                                   | [STORAGE.md](STORAGE.md#conformance-checks)                |
| `checkRuntimeServices`           | function | Checks a `RuntimeServices`                                                   | [STORAGE.md](STORAGE.md#conformance-checks)                |
| `checkSessionCatalog`            | function | Checks a `SessionCatalog`, including listing when the adapter has it         | [STORAGE.md](STORAGE.md#conformance-checks)                |
| `checkWorkQueue`                 | function | Checks a `WorkQueue`                                                         | [ORCHESTRATION.md](ORCHESTRATION.md#qualifying-an-adapter) |
| `ConformanceCheck`               | type     | One check's result: scope, name, passed or skipped, and the error            | [STORAGE.md](STORAGE.md#conformance-checks)                |
| `OrchestrationConformanceError`  | class    | Thrown by `assertOrchestrationConformance()`; carries the report             | [ORCHESTRATION.md](ORCHESTRATION.md#qualifying-an-adapter) |
| `OrchestrationConformanceReport` | type     | The result of `checkOrchestration()`                                         | [ORCHESTRATION.md](ORCHESTRATION.md#qualifying-an-adapter) |
| `StorageConformanceError`        | class    | Thrown by `assertStorageConformance()`; carries the report                   | [STORAGE.md](STORAGE.md#conformance-checks)                |
| `StorageConformanceReport`       | type     | The result of `checkHarnessStorage()`                                        | [STORAGE.md](STORAGE.md#conformance-checks)                |

## `/testing`

Import these from `@sagapranav/harness-kernel/testing`. They are for tests and examples, and the package root does not re-export them.

| Name                   | Kind     | What it is                                                                                        | Guide                                                               |
| ---------------------- | -------- | ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| `FIXED_RUNTIME_NOW`    | constant | The time `fixedRuntime()` reports when none is given                                              | [MODEL-AND-TOOLS.md](MODEL-AND-TOOLS.md#testing-without-a-provider) |
| `fixedRuntime`         | function | A `RuntimeServices` with counter IDs and a clock that does not move                               | [MODEL-AND-TOOLS.md](MODEL-AND-TOOLS.md#testing-without-a-provider) |
| `FixedRuntimeOptions`  | type     | Options of `fixedRuntime()`: `now`                                                                | [MODEL-AND-TOOLS.md](MODEL-AND-TOOLS.md#testing-without-a-provider) |
| `ScriptedAnswer`       | type     | What one scripted call answers with: a string, a `ScriptedReply`, or a complete response          | [MODEL-AND-TOOLS.md](MODEL-AND-TOOLS.md#testing-without-a-provider) |
| `ScriptedModel`        | type     | What `scriptedModel()` returns: a `ModelInvoker` with the requests it has `seen`                  | [MODEL-AND-TOOLS.md](MODEL-AND-TOOLS.md#testing-without-a-provider) |
| `scriptedModel`        | function | A `ModelInvoker` that returns scripted replies in order and records its requests                  | [MODEL-AND-TOOLS.md](MODEL-AND-TOOLS.md#testing-without-a-provider) |
| `ScriptedModelOptions` | type     | Options of `scriptedModel()`: runtime, default usage, default latency, `recordSeen`               | [MODEL-AND-TOOLS.md](MODEL-AND-TOOLS.md#testing-without-a-provider) |
| `ScriptedReply`        | type     | One scripted reply: text, tool calls, stop reason, usage, cost, or an error to throw              | [MODEL-AND-TOOLS.md](MODEL-AND-TOOLS.md#testing-without-a-provider) |
| `ScriptedReplyInput`   | type     | One script entry: an answer, or a function that returns one. A script is a `ScriptedReplyInput[]` | [MODEL-AND-TOOLS.md](MODEL-AND-TOOLS.md#testing-without-a-provider) |
| `ScriptedToolCall`     | type     | One tool call of a scripted reply                                                                 | [MODEL-AND-TOOLS.md](MODEL-AND-TOOLS.md#testing-without-a-provider) |

## `/version`

| Name             | Kind     | What it is                                                | Guide                              |
| ---------------- | -------- | --------------------------------------------------------- | ---------------------------------- |
| `KERNEL_VERSION` | constant | The package version, equal to `version` in `package.json` | [RECORD.md](RECORD.md#environment) |

## `/node`

Import these from `@sagapranav/harness-kernel/node`. They use Node.js built-ins, and the package root does not re-export them.

| Name                   | Kind     | What it is                                                         | Guide                                                 |
| ---------------------- | -------- | ------------------------------------------------------------------ | ----------------------------------------------------- |
| `collectSessionBundle` | function | Reads a session and its children into the data the viewer renders  | [INSPECTING.md](INSPECTING.md#render-the-html-viewer) |
| `createFileStorage`    | function | Creates a storage bundle of local files under one root folder      | [STORAGE.md](STORAGE.md#the-storage-bundle)           |
| `FileArtifactStore`    | class    | An artifact store of one file per digest                           | [STORAGE.md](STORAGE.md#artifacts)                    |
| `FileMailboxStore`     | class    | A mailbox in one snapshot file, for one writing process            | [MAILBOX.md](MAILBOX.md#storage-adapters)             |
| `FileProjectionStore`  | class    | A snapshot store of one file per session and view                  | [STORAGE.md](STORAGE.md#projections)                  |
| `FileSessionCatalog`   | class    | A session catalog of one JSON file per session and per config      | [STORAGE.md](STORAGE.md#the-session-catalog)          |
| `JsonlJournalStore`    | class    | A journal of one JSON Lines file per session                       | [STORAGE.md](STORAGE.md#the-file-journal)             |
| `renderSessionViewer`  | function | Renders a session and its children as one self-contained HTML page | [INSPECTING.md](INSPECTING.md#render-the-html-viewer) |
| `SessionViewerOptions` | type     | Options of the viewer: image inlining, children, title             | [INSPECTING.md](INSPECTING.md#render-the-html-viewer) |
| `ViewerBundle`         | type     | What `collectSessionBundle()` returns                              | [INSPECTING.md](INSPECTING.md#render-the-html-viewer) |
| `ViewerSession`        | type     | One session inside a `ViewerBundle`                                | [INSPECTING.md](INSPECTING.md#render-the-html-viewer) |
