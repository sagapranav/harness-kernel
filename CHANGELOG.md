# Changelog

The kernel changes by addition. Unless an entry says otherwise, existing
events, fields, and default behavior are unchanged, and journals written by an
earlier version read the same.

## 0.3.2 — 2026-12-06

Two additions found by running fleets of agents on 0.3.1. Both are opt-in:
with no new option set, the loop appends the events it did in 0.3.1, a
budget journals the `budget.exceeded` data it did, and every encoder's
output is the same.

### Added

- **Recovery from a cut-off tool call**
  ([docs/GUARDS.md](docs/GUARDS.md#6-cut-off-tool-calls)). When a model's
  output is cut off inside a tool call, the normalized message carries a
  `tool_call` with `inputParseError`. The loop rejects that response as a
  protocol error: the run ends `failed` and the assistant message is lost,
  so the model cannot be told to send the call again. That stays the
  default. With the new loop option `recoverMalformedToolCalls`, the
  message is journaled as it arrived; the malformed call is not shown to
  the gate and not executed, and gets an error tool result
  (`metadata.status: "malformed_call"`) that states the parse error and the
  stop reason and advises smaller steps; the other calls of the turn run as
  usual; and the run continues. `maxConsecutive` (default 3) bounds the
  cut-off turns in a row that are answered this way; one more ends the run
  `limited` with `kind: "malformed_tool_calls"`. The streak is read from
  the journal, so a checkpoint, a turn limit, a failed model call, or a
  crash does not reset it, and crash recovery gives a malformed call its
  result instead of executing it.
- **Continuation after the output limit**
  ([docs/GUARDS.md](docs/GUARDS.md#7-continuation-after-the-output-limit)).
  A turn with no tool call that stops with reason `length` still ends the
  run `checkpointed` by default. With `continueAfterOutputLimit` the loop
  appends a user message asking the model to continue
  (`metadata.status: "output_limit_continuation"`, text from the option's
  `message` or a default) and takes another turn, under the same streak
  and its own `maxConsecutive` (default 3); one more cut-off turn ends the
  run `limited` with `kind: "output_limit"`. A session that checkpointed at
  the output limit is continued when it is resumed with the option.
- **`malformedToolCalls: "encode"` on the encoders**
  ([docs/PROVIDERS.md](docs/PROVIDERS.md#tool-calls-whose-arguments-did-not-parse)).
  `toOpenAIInput()`, `toOpenAIChatInput()` and `toAnthropicInput()` reject
  a tool call that has `inputParseError`, as before. With the new
  `ProviderEncodeOptions.malformedToolCalls: "encode"` they send it with
  the `input` it was journaled with (`{ raw: "<the unparsed text>" }` from
  the kernel's normalizers), so a transcript the loop recovered can be sent
  back to the provider.
- **`budget.maxModelCalls`**
  ([docs/GUARDS.md](docs/GUARDS.md#maxturns-and-maxmodelcalls)). `maxTurns`
  counts the turns of one `runAgentLoop()` invocation in memory, so a host
  that resumes after checkpoints gets a fresh allowance each time. The new
  budget bound counts `model.call.started` events in the journal, with the
  budget's `scope`, across invocations and crashes: every attempt, including
  one that threw, one that was rejected, and one lost to a crash. Reaching
  it appends `budget.exceeded` and ends the run `limited` with
  `kind: "model_calls"`. `measureBudgetUsage()` reports the figure as the
  new `BudgetUsage.modelCallsStarted`, and `budget.exceeded.usage` carries
  it when the bound is configured. `maxTurns` is unchanged.

### Changed

- `LoopLimitKind` gains `model_calls`, `malformed_tool_calls` and
  `output_limit`. A `switch` over the kinds that is checked for
  exhaustiveness needs the three new cases.
- `BudgetUsage` has a new required field, `modelCallsStarted`. Code that
  only reads the value `measureBudgetUsage()` returns is unaffected; code
  that builds a `BudgetUsage` itself must supply it. `modelCalls` still
  counts `model.call.completed` events.

## 0.3.1 — 2026-12-05

Follow-ups from the first agent runs built on 0.3.0. Every loop and encoder
addition is opt-in: with no new option set, the loop appends the events it
did in 0.3.0 and every encoder's output is the same. The one exception is a
session whose provider reuses tool call ids from turn to turn, which did not
work before and is fixed below.

### Added

- **Session listing** ([docs/STORAGE.md](docs/STORAGE.md#listing-sessions)).
  `SessionCatalog` has an optional `listSessions({ limit?, cursor? })` that
  pages every descriptor oldest first: by the instant `createdAt` names, then
  by `id` in code point order. `MemorySessionCatalog` and
  `FileSessionCatalog` implement it. `selectSessionPage()`,
  `compareSessionOrder()`, and `DEFAULT_SESSION_PAGE_SIZE` are exported for
  adapter authors. A cursor that is malformed or names no session, and a
  `limit` that is not a positive safe integer, throw.
  `checkSessionCatalog()` checks the listing of an adapter that has one and
  otherwise reports a check with the new `ConformanceCheck.skipped` and
  `note` fields instead of passing silently.
- **OpenRouter response metadata**
  ([docs/PROVIDERS.md](docs/PROVIDERS.md#normalization)).
  `fromOpenAIChatCompletion()` records the response's top-level `provider`
  as the new optional `ModelTelemetry.upstreamProvider`, and
  `usage.cost_details` as `telemetry.providerMetadata.costDetails`. Both
  were previously only in the raw snapshot. `costUsd` is unchanged. The loop
  does not validate the new field, so telemetry that carries another value
  under that name runs as it did in 0.3.0.
- **Tool-result images on Chat Completions**
  ([docs/PROVIDERS.md](docs/PROVIDERS.md#relaying-tool-result-images-on-chat-completions)).
  `toOpenAIChatInput()` takes `toolResultImages: "relay"`: a tool result
  that contains an image keeps its text in the tool message, with a marker
  where each image stood, and the images are attached to one user message
  after the turn's last tool message. The default, `"reject"`, is the
  earlier behavior: the encode throws. `ToolResultImageMode` is exported.
  `toAnthropicInput()` and `toOpenAIInput()` throw if given the option.
  docs/PROVIDERS.md now states, per API and with sources, where an image
  may appear inside a tool result.
- **Run completion by a tool**
  ([docs/GUARDS.md](docs/GUARDS.md#5-run-completion-by-a-tool)). A new loop
  option, `completeOnReceipt`, lets a `succeeded` receipt marked with the
  new `ActionReceipt.completesRun` end the run: the loop appends the tool
  results as usual and returns `completed` with `completedByCallIds`,
  without another model call. The run is not completed past a call of the
  same turn that failed, was denied, is pending or unknown, or is held for
  authorization. Crash recovery applies the same rule from the journal, so
  a crash after the receipt and before `run.completed` resumes without a
  model call. Without the option the flag is journaled and ignored.

### Changed

- `LoopOutcome`'s `completed` variant has an optional `completedByCallIds`,
  present only when a tool result ended the run.
- `telemetryProjection` is version 3, and its cost figures now mean what
  the loop's budget means
  ([docs/CACHING.md](docs/CACHING.md#cost-figures)). This is the one change
  in this version to the meaning of an existing figure; stored version 2
  snapshots are rebuilt from the journal.
  - `unpricedModelCalls` no longer counts a model invocation that threw,
    which the budget treats as free. Those are counted in the new
    `thrownModelCalls`. In 0.3.0 a single retried network error made the
    count non-zero and `costUsd` read as a lower bound when it was complete.
  - `unpricedModelCalls` now counts a call lost to a crash
    (`model.call.interrupted`, phase `invoke`) and a `model.call.completed`
    event with no telemetry, as the budget does.
  - `costUsd` includes the cost of a rejected response journaled with
    `responseTelemetry`, as the budget does, and a `costUsd` that is not a
    non-negative finite number is left out and counted as unpriced. The
    loop never journals such a value, so every journal the loop wrote
    without a rejected response gives the same `costUsd` as before.
  - `lastModelCallThrown` is new fold bookkeeping, not a metric.
  - With no pricing hook, `unpricedModelCalls` equals
    `measureBudgetUsage(events).unpriced.length` and `costUsd` equals
    `measureBudgetUsage(events).costUsd` at every point of a journal.

### Fixed

- `createChatCompletionStreamAccumulator()` kept only the `type`, `format`,
  `signature`, `data`, `id`, and `text` of a streamed `reasoning_details`
  entry and dropped every other field, so a streamed `reasoning.summary`
  lost its `summary` and the accumulated response differed from the
  non-streaming one. It now keeps every field. `text` and `summary` are
  concatenated across fragments; any other field takes the latest whole
  value. Two details of different `type` that share an `index` stay two
  details. The new `reasoningDetailDeltaFields` option names further fields
  a provider streams in pieces; `REASONING_DETAIL_DELTA_FIELDS` is the
  default. A key named `__proto__` is kept as data, and a delta field whose
  pieces are not all strings throws instead of losing one of them.
- **Tool call ids reused across turns.** Some providers name their call
  `call_0` on every turn. The kernel keyed calls by id across the whole
  journal, so with such a provider:
  - `projectContext()` kept only the last result for the id, leaving every
    earlier turn's call without a result in the context;
  - after a crash that followed the second assistant message, recovery took
    the new call for the old, already-started one and never executed it;
  - a denial of the first call was applied to the second;
  - the ATIF export wrote the second result over the first;
  - both calls had the same `idempotencyKey`.

  A call is now identified by the message that issued it
  ([docs/EVENTS.md](docs/EVENTS.md#actions)). The n-th issuance of an id in
  a session has the idempotency key `<sessionId>:<callId>#<n>`; the first
  keeps `<sessionId>:<callId>`. Sessions whose ids are unique, which this
  bug did not affect, produce the same events and outcomes as before.

## 0.3.0 — 2026-12-05

Everything in this version is opt-in. With no new option set, the loop
appends exactly the events it did in 0.2.0, and every encoder's output is
byte-for-byte the same.

### Added

- **Loop guards** ([docs/GUARDS.md](docs/GUARDS.md)). Four `runAgentLoop()`
  options:
  - `authorizeAction` gates every tool call before `action.started`. The
    hook returns `allow`, `deny`, or `ask`; each decision is journaled as
    `authorization.decided`. A denied call never runs and the model sees the
    reason. An `ask` records `authorization.requested`, holds the call behind
    a placeholder result, and checkpoints the run until a later invocation's
    hook answers; the `checkpointed` outcome carries
    `awaiting: "authorization"` and `heldCallIds`. The answer is projected
    where the placeholder stood. A hook that throws or returns a malformed
    decision fails the run. The hook receives a copy of the invocation.
  - `budget` stops before a model call once journaled cost, tokens, or
    started actions reach a bound, appends `budget.exceeded`, and returns a
    `limited` outcome with a `kind`. Under a cost bound, a call that cannot
    be priced fails the run instead of counting as free. A call lost to a
    crash is unpriced unless `priceInterruptedCall` prices it, and a rejected
    response is priced from its real telemetry, journaled as
    `responseTelemetry` when a budget is configured. `measureBudgetUsage()`
    exposes the same measurement.
  - `markConfigChanges` adds a `configChange` field to the first
    `model.call.started` made under a different config.
  - `fingerprintContext` adds a fingerprint of the tools, system prompt, and
    message history to `model.call.started`, with the first layer that
    changed since the previous call. A context that cannot be fingerprinted
    is journaled with `fingerprintError` and the run proceeds.
- **`/fingerprint`**: `fingerprintContext()`, `compareFingerprints()`,
  `messageChainHash()`, and `isContextFingerprint()`.
- **Prompt caching** ([docs/CACHING.md](docs/CACHING.md)):
  - an optional `cache` option on `toAnthropicInput()`,
    `toOpenAIChatInput()`, and `toOpenAIChatTools()` that places
    `cache_control` breakpoints on the last tool, the system prompt, and the
    tail of the messages; `toOpenAIInput()` rejects it;
  - `toAnthropicTools()`, `cacheControl()`, and `MAX_CACHE_BREAKPOINTS`;
  - `TokenUsage.cacheWrites` (cache writes by lifetime, read from Anthropic's
    `usage.cache_creation`) and `TokenUsage.inputAccounting` (for adapters
    whose provider name the kernel does not know);
  - `cacheUsage()`, `inputTokenAccounting()`, and `telemetryCacheUsage()`,
    which read input tokens the same way for every provider and return `null`
    rather than guess;
  - a `cache` section in `telemetryProjection` with session-level cache
    health.
- **Run record** ([docs/RECORD.md](docs/RECORD.md)). Four trace events that
  never enter the model's context, with typed data and validating builders:
  `environment.recorded`, `workspace.changed`, `feedback.recorded`, and
  `evaluation.recorded`. An evaluation can record `not_evaluated`, which is
  not a failing score. `evaluationProjection` folds feedback and verdicts
  into counts, the latest verdict per evaluator, and an overall `passed` that
  is `null` until something reaches a verdict.
- **Trajectory export** ([docs/EXPORT.md](docs/EXPORT.md)).
  `toAtifTrajectory()` converts one session into an ATIF-v1.8 document. It is
  pure and lossy by design: it omits what the journal cannot support and
  counts the events it left out.
- Package subpaths `/fingerprint`, `/record`, and `/atif`.
- [docs/SCOPE.md](docs/SCOPE.md): the test for what belongs in the kernel
  and what belongs in a library built on it.
- `examples/guarded-agent.ts`: the gate, a budget, the run record, the
  evaluation projection, and an ATIF export in one session.

### Changed

- `telemetryProjection` is version 2. Its existing fields keep their values
  and meaning; stored version 1 snapshots are rebuilt from the journal
  because the new `cache` section and the new `unpricedModelCalls` count
  must cover earlier calls. `unpricedModelCalls` is the number of completed
  model calls with no `costUsd`; while it is above zero, `costUsd` is a lower
  bound.
- `LoopOutcome`'s `limited` variant has an optional `kind`. A turn limit
  reached without a `budget` configured still has none. Its `checkpointed`
  variant has optional `awaiting` and `heldCallIds`, present only when calls
  are held.
- `ActionStateInspection` has two more fields, `awaitingAuthorization` and
  `deniedWithoutResult`. Calls listed there are not in `unstartedCalls`.
- `EVENT_TYPES` has seven more names. None of the new events is
  context-visible.
- `projectContext()` shows the answer to a held call at its placeholder's
  position. Sessions without a gate project exactly as before.
- `checkJournalStore()`, and so `checkHarnessStorage()`, also checks that
  reads honor `afterSequence` and `throughSequence`. An adapter that ignores
  them now fails conformance.

## 0.2.0 — 2026-09-12

- Durable bidirectional session mailboxes: the `MailboxStore` port, memory
  and filesystem adapters, recipient-owned delivery at turn boundaries with
  append-before-acknowledge recovery, bounded `waitForMailbox()`, the
  `mailbox.message.received` event, and mailbox conformance checks
  ([docs/MAILBOX.md](docs/MAILBOX.md)).

## 0.1.0 — 2026-07-23

- The initial kernel: the append-only journal, context and cold projections,
  artifacts, the agent loop with crash-boundary repair, OpenAI, Anthropic,
  and OpenAI-compatible adapters with streaming, sessions and forks, storage
  and runtime ports with conformance suites, the work queue, worker host and
  fenced execution leases, and the local transcript viewer.
