# Changelog

The kernel changes by addition. Unless an entry says otherwise, existing
events, fields, and default behavior are unchanged, and journals written by an
earlier version read the same.

## 0.3.2 — 2026-12-08

This release makes two failure modes of long-running models recoverable
inside the loop, and then closes gaps found by reading, probing and adopting
the library before release.

The two failure modes are both an output limit reached at a bad moment. A
reply cut off inside a tool call ended the run `failed` and discarded the
assistant message, so the model could not be told to send the call again. A
reply cut off in the middle of an answer ended the run `checkpointed`, and
asking for the rest was left to the host. Each now has an opt-in loop option.

**What stays the same.** With no guard option set on any loop call of a
session (`authorizeAction`, `budget`, `markConfigChanges`,
`fingerprintContext`, `completeOnReceipt`, `recoverMalformedToolCalls`,
`continueAfterOutputLimit`) and no `ModelCallError` thrown, `runAgentLoop()`
appends the events and returns the outcomes it did in 0.3.1, byte for byte,
with four exceptions, each listed below: a loop call whose signal is aborted
when it starts or becomes aborted during crash repair; a loop call with
`maxTurns` unset that would have reached 100 turns, which now continues;
crash repair of a tool call whose id a result in the same journal named
before any call of that journal carried it; and crash repair of a
never-started tool call that carries `inputParseError`, which only a host
can have appended to such a journal. Eight pinned digests of whole journals
check this: the one that has guarded the loop's default path since the
guards were added, whose value is unchanged, and seven added here, which
give the same values when the same test file is run against 0.2.0 and
0.3.1.

**What changes without a new option** is listed in the next section. It
matters to a host that relied on the loop stopping at 100 turns, or that
already uses `authorizeAction`, a `budget` with a retry hook,
`telemetryProjection`, a forked session, a session id of its own choosing,
or the file adapters' profile notes.

### Changed for options and views that already existed

- **`maxTurns` has no default.** The loop stopped a loop call at 100 turns
  when the option was not set. It now imposes no turn limit the host did not
  ask for: with `maxTurns` unset a loop call runs until the model finishes,
  a checkpoint, a failure, a cancel, or a bound the host set (`maxTurns`,
  `budget`, a `maxConsecutive` of the cut-off options). The one case that
  differs is a loop call that reaches 100 turns without the option, which
  used to end `limited` with `limit: 100` and now continues. Pass
  `maxTurns: 100` for the old behaviour. A loop call with `maxTurns` set
  does what it did, including the outcome and the events at the limit, and
  `maxTurns: 0` still repairs and ends `limited` without a model call. The
  model is not told about the limit; it is the host's backstop.
- **A journal written with `authorizeAction` gains two fields.** Every
  `authorization.decided` event and every `authorization.requested` event now
  carries `idempotencyKey`, and the `checkpointed` outcome of a run that
  holds calls for authorization carries `heldCalls` next to `heldCallIds`,
  both in the value `runAgentLoop()` returns and in the `run.completed`
  event. Nothing else in a gate journal differs: a new pinned digest covers a
  gate path (allow, deny, ask then allow, ask then deny), and the same
  journal with exactly these two fields removed has the digest 0.3.1 gives.
  A reader that compares whole events or outcomes with ones written by 0.3.1
  will see the difference; a reader that ignores unknown fields will not.
- **A budget is checked before each retry of a model call**, not only before
  each turn. With `budget` and `modelRetryDelayMs` both set, a bound that the
  failed attempt reached now stops the loop call before the retry: `limited`
  with the bound's `kind` and the turn under way counted in `turns`, after a
  `budget.exceeded` event; or, under `maxCostUsd` with an attempt whose cost
  is unknown, `failed` with `budget.maxCostUsd cannot be enforced: ...`.
  Before, retries went on until the hook gave up, whatever the bound.
- **`telemetryProjection` is at version 4**, so a stored version-3 view is
  rebuilt from the journal. Three counts can differ from version 3:
  - `actionCalls` counts `action.started` events instead of
    `action.completed` events, which is what the budget counts. An action
    reconciled after a `pending` or `unknown` receipt is one action, not two;
    an action with no receipt yet is counted; and a hand-written journal with
    an `action.completed` and no `action.started` now counts 0 for it.
  - `thrownModelCalls` counts every model call that threw. Version 3 left out
    a thrown call whose placeholder telemetry carried a `costUsd`, a shape
    the loop never writes.
  - `unpricedModelCalls` also counts a thrown call whose `ModelCallError`
    reported usage or a cost that cannot be read (see `ModelCallError`
    below). Such a call adds to both `thrownModelCalls` and
    `unpricedModelCalls`.
- **The `profile.*.notes` strings of `createFileStorage()` and
  `FileMailboxStore` have new text** (see "Clarified"). They are exported
  data; no `coordination` value changed.
- **The message of the config conflict error is longer** (see "Fixed"). It
  still starts with `immutable config conflict: <id>`.
- **A taken session id is one error.** `SessionManager.create()` and
  `fork()` throw `ImmutableSessionConflictError` for it (see "Fixed"). The
  message a host saw with the memory catalog, `immutable session conflict:
<id>`, is the message of the new error. With the file catalog the message
  was `immutable value conflict: <path>`, and when both calls read the same
  clock value the error was a `JournalConflictError`; each of those is now
  the `cause` of the new error.
- The fork, abort, tool call id, file journal and encoder entries under
  "Fixed" each change a default in one or two narrow cases and say which.

### Added

- **`recoverMalformedToolCalls`** (loop option). When a model's output is cut
  off inside a tool call, the normalized message carries a `tool_call` with
  `inputParseError`. By default the loop still rejects that response as a
  protocol error. With the option, the message is journaled as it arrived.
  The malformed call is not shown to the gate and not executed. It gets an
  error tool result (`metadata.status: "malformed_call"`) that states the
  parse error and the stop reason and advises smaller steps. The other calls
  of the turn run as usual, and the run continues. `maxConsecutive`, when
  the host sets it, bounds the cut-off turns in a row that are answered this
  way; one more ends the run `limited` with `kind: "malformed_tool_calls"`.
  The streak is read from the journal, so a checkpoint, a turn limit, a
  failed model call or a crash does not reset it, and crash recovery gives a
  malformed call its result instead of executing it.

  A loop call that ends before the turn is settled still answers the
  malformed calls of that turn: when the gate fails or the wording function
  fails (`failed`), and when crash repair is stopped by the abort signal
  (`cancelled`), unless the wording is a function, which is not called once
  the signal is aborted. The other calls stay never-started for the next
  loop call. The results of that one turn can then be out of source order.

  Keep the option set on every later loop call of the session. A crash
  between the assistant message and its results is the one thing that leaves
  a malformed call unanswered, and a loop call without the option does not
  execute such a call: before the gate is asked and before any call of the
  turn runs, it ends `failed` with `turns: 0` and the error
  `tool call <id> has invalid JSON arguments: <parse error>`, the text the
  loop gives a malformed response when the option is off. It does so on
  every loop call until one with the option answers the call.

- **`continueAfterOutputLimit`** (loop option). A turn with no tool call that
  stops with reason `length` still ends the run `checkpointed` by default.
  With the option the loop appends a user message asking the model to
  continue (`metadata.status: "output_limit_continuation"`) and takes another
  turn, under the same streak and its own `maxConsecutive`. When the host
  sets that bound, one more cut-off turn ends the run `limited` with
  `kind: "output_limit"`. A session that checkpointed at the output limit is
  continued when it is resumed with the option.
- **Neither option has a bound of its own.** Set to `true`, or to an object
  without `maxConsecutive`, an option recovers however many cut-off turns
  come in a row. Without `maxConsecutive` and without a `budget`, a model
  that is cut off the same way every time is asked again until the host
  cancels; the bound and the budget are the host's backstops. The two
  options count one streak, the cut-off turns in a row of either kind, and
  each option's `maxConsecutive` is applied to turns of its own kind only.
  When only one option sets a bound, a turn of that option's kind ends the
  run once that many cut-off turns of either kind came directly before it,
  and a turn of the other kind is always recovered.
- **`message` on both options** is a non-empty string or a function. A
  string is used as it is. For `recoverMalformedToolCalls` the function
  receives `{ call, parseError, stopReason }` and words one call's result; if
  it throws or returns anything but a non-empty string, the loop call ends
  `failed` and the malformed calls of the turn are answered with the default
  text. For `continueAfterOutputLimit` the function receives
  `{ message, consecutive }`, a copy of the cut-off assistant message and how
  many cut-off turns in a row this one makes; if it fails, the loop call ends
  `failed`, no continuation message is appended, and the next loop call under
  the option asks again.
- **`malformedToolCalls: "encode"`** (encoder option). `toOpenAIInput()`,
  `toOpenAIChatInput()` and `toAnthropicInput()` reject a tool call that has
  `inputParseError`, as before. With the option they send it with the `input`
  it was journaled with, so a transcript the loop recovered can be sent back
  to the provider. The whole unparsed text goes out again with every later
  request; a host that wants it smaller rewrites the call's input in the
  messages it passes to the encoder.
- **`budget.maxModelCalls`**. `maxTurns` counts the turns of one
  `runAgentLoop()` invocation in memory, so a host that resumes after
  checkpoints gets a fresh allowance each time. The new bound counts
  `model.call.started` events in the journal, with the budget's `scope`,
  across invocations and crashes: every attempt, including one that threw,
  one that was rejected and one lost to a crash. Reaching it appends
  `budget.exceeded` and ends the run `limited` with `kind: "model_calls"`.
  `measureBudgetUsage()` reports the figure as `BudgetUsage.modelCallsStarted`,
  and `budget.exceeded.usage` carries it when the bound is configured.
- **The approval key.** `heldCalls` on the outcome gives, for each held call,
  its `callId`, its `idempotencyKey` and its `requestEventId`; the two
  authorization events carry the same `idempotencyKey` (see the section
  above). The key names one call of one session, is the same every time the
  gate is asked about that call, and is not reused when a provider reuses a
  call id, so it is the key to file an approval under. Journals written
  before 0.3.2 have neither field.
- **`ModelCallError` and `isModelCallError()`**. A model invoker can throw
  the error to say what a failed call cost and what the provider reported:
  `detail`, `latencyMs` and `telemetry` (request id, usage, `costUsd` and
  the rest). The loop journals them as `failure` on the
  `model.call.completed` event of the failed call. Any other thrown value is
  journaled exactly as before.
  - The telemetry is read field by field. A field that cannot be journaled
    is left out and named in `failure.invalid`; the valid ones are kept. In
    `detail`, an object property whose value is `undefined` is treated as
    absent, at any depth; anything else that is not JSON drops the `detail`
    and is named in `failure.invalid`.
  - A cost that is not known is never counted as zero. An error with no
    telemetry, or with telemetry that reports no cost and no tokens, is
    free, as any thrown call is. A valid `costUsd` is counted. Usage above
    zero with no `costUsd` is priced by the budget's `priceModelCall`, and
    without that hook the call is unpriced. A `costUsd` that was given and is
    not a non-negative finite number, or telemetry that cannot be read,
    makes the call unpriced whatever hook there is; `failure.unpriced` says
    why. `measureBudgetUsage()` and `telemetryProjection` agree on all of
    it.
  - The loop recognises the error with `isModelCallError()`, a mark that
    survives two copies of the kernel in one process, not with `instanceof`.
- **`projectToolCalls(events)`**. A pure function that pairs every tool call
  in a journal with what the journal records about it: the message that
  issued it, the gate's decisions and requests, its invocations, its
  `action.started`, its receipts, its tool results and a status. A call is
  identified by its issuing message and its id, so a reused call id gives
  each use its own entry. Every event id in the facts has the event's journal
  sequence number beside it. Entries come in the order the calls were
  issued. It reads the same scan as `inspectActionState()`, so the two agree
  on any journal, including one with several invocations of one call. The
  loop does not use it.
- **`eventData(event, type)` and the event data types.** Every event type the
  kernel writes has a named type for its `data` (`ModelCallCompletedData`,
  `AuthorizationDecidedData` and the rest, collected in
  `KernelEventDataMap`). `eventData()` returns an event's data under that
  type after a shape check, or null; it never throws, whatever it is given.
  The check covers every field the type names, required or optional, down to
  the nested records the kernel writes (the call of an invocation, a
  receipt, telemetry, a model call's `failure`, an outcome, a session
  descriptor, a child result, a compaction, a held call): each has the kind
  of value its type says, a list has members of the right kind, `turns` is a
  non-negative safe integer and the figures of `budget.exceeded` are
  non-negative. It does not check the content blocks of a message, the
  fields of an artifact reference, free-form values (`metadata`,
  `providerMetadata`, a `request`, a failure's `detail`), that a string is
  not empty or a timestamp parses, a number's range apart from the two
  above, or that a stop reason or a limit kind is one the kernel knows. A
  field the type does not name is ignored. It takes one call per type:
  `switch (event.type)` does not narrow the data. New subpath `./events`.
- **`userMessage(text, { runtime?, metadata? })`**. The append input for a
  user text message, exported from the package root and from `./projection`
  beside `messageEvent()`. It throws `TypeError` for empty text, for options
  that are not a plain object, for an option key other than `runtime` and
  `metadata` (the key is named), and for a `runtime` without `createId` and
  `nowIso`.
- **Status constants.** `DENIED_STATUS`, `MALFORMED_CALL_STATUS` and
  `OUTPUT_LIMIT_CONTINUATION_STATUS` name the `metadata.status` strings the
  loop writes, next to the existing `AWAITING_AUTHORIZATION_STATUS`, and
  `LoopMessageStatus` is their union with the action statuses.
- **`KERNEL_VERSION`**. The package version as a constant. New subpath
  `./version`.
- **A testing subpath.** `./testing` exports `fixedRuntime()` (counter ids
  and a fixed clock), `FIXED_RUNTIME_NOW`, and `scriptedModel()`: a model
  invoker that replays a list of entries and records the contexts it was
  shown. An entry is a terse reply, a string, a complete
  `NormalizedModelResponse`, or a function of the request that returns any
  of them. A list entry of any other kind is refused with a `TypeError` when
  the model is made, and a function that returns one when it is called;
  what a reply holds is not validated, so a reply can be malformed on
  purpose. `fixedRuntime()` refuses an argument that is not an options
  object. These names are exported from the subpath only, not from the
  package root.
- **`omitUnansweredToolCalls(messages, options)`,
  `SessionManager.inheritedMessages(sessionId)`**, and
  `ContextProjection.omittedMessageIds` / `trimmedMessageIds`. See the fork
  fix below.
- **`ImmutableConfigConflictError` and `isImmutableConfigConflictError()`.**
  See the config conflict fix below.
- **`ImmutableSessionConflictError` and
  `isImmutableSessionConflictError()`.** See the session id fix below.
- **New example** `examples/cut-off-recovery.ts`: a cut-off answer and a
  cut-off tool call with each option off and on, and the consecutive bound
  ending a run. **`npm run examples`** runs every example that needs no
  network or key; `npm run check` and CI run them too, and CI now runs on
  macOS as well as Linux.

Type changes that come with these additions. `LoopLimitKind` gains
`model_calls`, `malformed_tool_calls` and `output_limit`, so a `switch` over
the kinds that is checked for exhaustiveness needs the three new cases.
`BudgetUsage` has a new required field, `modelCallsStarted`; code that builds
a `BudgetUsage` itself must supply it. The data types of the two
authorization events have an optional `idempotencyKey`, the `checkpointed`
outcome has an optional `heldCalls`, and `ContextProjection` has optional
`omittedMessageIds` and `trimmedMessageIds`.

The types that come with these additions (the per-event data types, the
option and context types of the new loop options, the fact types of
`projectToolCalls()`, and the option types of the new functions) are listed
by name in docs/API.md.

### Fixed

- **A child forked from inside a tool call inherited a transcript that
  providers refuse.** `SessionManager.fork()` defaults to the parent's last
  event. Called from a tool executor, that event is in the middle of the
  turn, and the child's inherited context ended in an assistant message whose
  tool call had no result. `SessionManager.project()` now resolves each
  inherited assistant message against what follows it on the way down to
  the session that is projecting:
  - every call of the message has a result, in the inherited range or
    further down: the message is shown as before. A child that answers the
    inherited call itself therefore projects exactly as it did in 0.3.1;
  - a call has no result and nothing further down answers any of the
    message's calls: the message is left out, with the results its other
    calls already had, and its id is listed in `omittedMessageIds`. A child
    forked from a root session then starts from the context the parent's
    model was last called with;
  - a call has no result but another call of the same message is answered
    further down: the message is shown as a copy without the unanswered
    calls, and its id is listed in `trimmedMessageIds`. The copy keeps the
    message's other blocks in order, including reasoning that stands before
    or between the calls that stay, as the provider sent it. Reasoning that
    the removal leaves at the end of the copy is dropped, so a copy never
    ends in a reasoning block.

  A lineage of several forks is resolved one level at a time. "Further
  down" is the journal of the forked child up to the next fork point, that
  of each session between, and the projecting session's own journal: an
  answer written by a session between counts as an answer, so a session
  forked from a child inherits what that child's model was shown, including
  the child's own answers to calls it inherited. A session also keeps an
  inherited call that only it answers itself, also when the session it was
  forked from did not have that call in its context. The two id lists are
  counted against the whole lineage, so a grandchild names what its parent
  left out as well.

  The evidence refs of a message left out are not inherited. A held call is
  inherited with its placeholder, as before; once the call's action has
  started, the placeholder no longer counts as its result. Only the
  projection changes: no journal, descriptor or fork event is written
  differently, and a root session's projection is the same.

  `SessionManager.inheritedMessages()` returns the inherited part of what
  `project()` shows, taken before any compaction of the session's own: for a
  session that has not compacted, exactly the messages of `project()` that
  are not its own, in order. An awaiting-authorization placeholder is not in
  it when the session's own answer stands in its place. It is what to pass
  to the ATIF export as `inherited`.

  One limitation is not fixed and is pinned by a test named as such; 0.3.1
  has it too. `compactionBoundaryError()` reads one journal, so it does not
  know a call the session inherited. A compaction in a child whose boundary
  is before the child's own answer to an inherited call separates the two:
  with `including_inherited` the result is left without its call, and with
  `local` the summary stands between the call and its result. Choose a
  boundary at or after the child's answer.

- **A tool call that reused the id of an earlier result was taken as
  answered.** A child that answers a call it inherited writes a tool result
  whose call is not in the child's journal. When the child's model then
  issued a call of its own under the same id, as a provider that numbers
  calls per response does, the kernel attributed the earlier result to the
  new call: held by the gate and approved, the call never ran; left
  unstarted by a crash, it was not repaired and reached the provider without
  a result. A tool call block now always starts a new call, in the loop's
  crash repair, `inspectActionState()` and `projectToolCalls()` alike, and
  nothing journaled for its id before it applies to it. Journals in which
  every result follows its call are read as before. This changes a default
  in one case: crash repair of a call left unstarted in this shape now runs
  it, where 0.3.1 left it without a result.

- **A loop call that started already aborted still ran a left-over tool
  call.** Crash repair runs before the first turn boundary, where the signal
  was first read, so a call an earlier loop call had left never started was
  executed, and the gate was asked about it, after the host had said stop.
  A loop call whose signal is aborted when it starts or becomes aborted
  during crash repair now calls no host function from then on: not the
  executor, not `authorizeAction`, not `reconcileAction`, and not a
  `message` function of the cut-off options. Repair ends at the first step
  that would need one of them, the loop call ends `cancelled` with
  `turns: 0`, and the next loop call repairs the rest. Repairs that need no
  host function are still written up to that step: the result of a receipt
  already journaled, a denial already decided, a malformed call's result or
  a continuation message with fixed wording. Calls are settled in source
  order, so a journaled denial or hold that stands after the first call that
  needs the executor is written by the next loop call. Two outcomes are not
  changed by the signal: an action with no receipt and no `reconcileAction`
  still ends the loop call `checkpointed`, and a finished turn whose outcome
  was lost is still replayed.

  This changes a default in two cases. A loop call with an aborted signal
  and a never-started call in the journal used to append `action.started`,
  `action.completed` and the result before `cancelled`, and now appends only
  the outcome. A loop call with an aborted signal and an action that has no
  receipt used to call `reconcileAction` and journal what it returned, and
  now ends `cancelled` without calling it.

- **A model reply with no content made the session impossible to send
  again.** An assistant message with no content blocks (an aborted call, or
  an `end` with nothing in it) made `toAnthropicInput()` throw "Anthropic
  messages cannot be empty" and `toOpenAIChatInput()` send an assistant
  message with `content: null` and no tool calls. The journal and the
  projection keep the message; the encoders now leave it out of the provider
  input. `toAnthropicInput()` leaves out any assistant message that encodes
  to nothing, `toOpenAIChatInput()` one with no content blocks, and
  `toOpenAIInput()` already produced nothing for it. All three also leave
  out an assistant message whose blocks are all text blocks with empty
  text, which 0.3.1 sent and providers refuse. A message left out has no
  tool call, so no result loses its call. The result can therefore hold no
  messages at all, when every message given is one of these (for
  `toAnthropicInput()`, every message that is not a system message); the
  encoders do not throw for that, and a host that sends the result checks.
  `toOpenAIChatInput()` still sends an assistant message that has other
  blocks and no text with `content: null`, as before, including one whose
  only block is reasoning that is not echoed.
- **The file journal could lose two events after a crash.** If a crash
  persisted every byte of the last line except its newline, reads returned
  the event but the next append was written onto the same line, and both
  events were then read as a torn tail and dropped. The next append now ends
  the earlier line first. A last line that does not parse is still cut, as
  before.

  A file an earlier version already damaged this way is not repaired, and
  the next append to it, under any version, cuts the merged line. To find
  one first: its `events.jsonl` ends with a newline and its last line is not
  valid JSON (a torn write has no final newline). That line is two events
  back to back; putting a newline between the two objects restores both.
  With `createFileStorage(root)` the files are
  `<root>/journals/<directory>/events.jsonl`.

- **`telemetryProjection.actionCalls` counted a reconciled action twice.**
  See the version 4 entry above.
- **A leftover temporary file blocked the next write.** The file catalog,
  artifact store, projection store and mailbox named temporary files from the
  runtime id alone. Two processes on a deterministic runtime, or a restart
  after a crash, could collide and fail with `EEXIST`. The name now also
  carries the process id and random bytes.
- **A config conflict did not say what differed.** A config is stored once
  under its `id` and compared whole, so a fixed id with a `createdAt` read
  from the clock threw `immutable config conflict` on the second start
  against file storage. The catalogs now throw
  `ImmutableConfigConflictError`, with `configId` and `fields` (the
  top-level fields that differ; a field that is `null` in one config and
  absent from the other is named). Its message, with `differ` for several
  fields, is:

  ```text
  immutable config conflict: <id>: <fields> differs from the config already stored under this id. A config is stored once per id; keep its fields constant or give the changed config a new id.
  ```

  `isImmutableConfigConflictError()` recognises it across copies of the
  kernel. The comparison is unchanged. The examples that had this shape use
  a literal `createdAt`.

- **A session id that was already taken failed in three different ways.**
  `SessionManager.create()` or `fork()` with an existing `id` threw
  `immutable session conflict: <id>` with the memory catalog,
  `immutable value conflict: <path>` with the file catalog, and
  `JournalConflictError` when both calls read the same clock value (the
  descriptors are then identical, the catalog accepts the second as a no-op,
  and the journal's first append finds the journal not empty). Both methods
  now throw `ImmutableSessionConflictError` in every case, with the message
  `immutable session conflict: <id>`, the id in `sessionId` and what the
  adapter threw in `cause`. `isImmutableSessionConflictError()` recognises
  it across copies of the kernel. A host that derives a child's id from a
  tool call's idempotency key catches it and goes on with the child that
  exists. Nothing else changes: a second creation still writes nothing, and
  the catalogs and journals throw what they threw when called directly. The
  manager decides by reading the adapter, not its error: after a failed put
  it reads the descriptor stored under the id, and after a failed first
  append it accepts a `JournalConflictError` or reads the session's head. An
  error that is not about a taken id is rethrown as it is.

- **`examples/provider-normalization.ts` said the OpenAI encoder throws on an
  Anthropic thinking block.** It does not: reasoning the target provider
  cannot replay is left out. The comment is corrected; the encoders are
  unchanged.

### Clarified

- **What the file adapters allow when several processes share a root.**
  Different sessions can be written at once on every port of
  `createFileStorage()`. Any process can read while another writes and sees a
  whole earlier state. One session's journal can be written by processes
  that take turns. Two processes appending to the same session at the same
  moment are not prevented: both appends succeed, both lines land with one
  sequence number, and every later read and append of that session throws
  until one line is removed. `FileMailboxStore` allows one writing process
  per root; a second writer loses updates without an error. The profile
  `notes` and the adapter documentation say this.
- **When the abort signal and the budget are read.** The `signal` option,
  `ModelInvoker` and `LoopBudget` say it in their JSDoc. Two known
  limitations are stated and pinned by tests named as such: an invoker that
  throws because of the abort ends the loop call `failed`, not `cancelled`
  (return a response with stop reason `aborted` to get `cancelled`); and a
  budget stops model calls, not a tool call already issued, so crash repair
  executes a call left never started even when a bound is already reached.
- **The `sessionId` option of `runAgentLoop()`** says that the loop does not
  check that the session was created. An id with an empty journal gets a
  model call with an empty context, and its journal then has no
  `session.started` event. Create the session first.
- **`isModelCallError()` and `isImmutableConfigConflictError()`** say that
  any object carrying the mark is accepted, by design: that is what lets one
  copy of the kernel recognise another's error.
- **An evaluator is identified by its `id` alone.** `evaluationProjection`
  keeps one latest verdict per evaluator id, whatever the record's `kind` or
  `version`, so a model judge that reuses a code check's id replaces the
  check's verdict. Give evaluators of different kinds different ids. The
  code is unchanged; `EvaluatorRef` and `latestByEvaluator` now say this.
- **`preserveProviderMetadata: false`** means reasoning from the Anthropic
  and Responses normalizers can no longer be sent back to its provider. The
  option's JSDoc says so.
- **The `failed` outcome** says how to find the `model.call.completed` event
  the loop call ended on, and which errors are not a model call's.
- **Fork points.** `ForkSessionOptions` and `CreateSessionOptions` are
  documented field by field: the default of `atEventId`, that any event of
  the parent is a legal fork point, and that an id the parent does not have
  throws `fork event not found in <parent id>` before anything is written.
- **`actionCalls` and `actionFailures`** on the telemetry summary are
  documented.
- **References from source comments to the guides** follow the reorganized
  guides, which ship in this release.
- The unused internal file `src/ids.ts` is removed. It was not exported.

### Tests

- Seven more pinned journal digests, for the default paths the first one did
  not reach: a retried model call, a rejected response, an answer stopped at
  the output limit, a failed receipt and a throwing executor, a host
  checkpoint and its continuation, mail delivered at a turn boundary, and
  the file journal writing what the memory journal writes. One pinned digest
  of a gate path, with a second that ties it to 0.3.1.
- The file adapters under real separate processes: several writers of
  different sessions, a reader during writes, writers taking turns, and
  overlapping writers of one session.
- Paths that were implemented and untested: cancellation by the abort signal
  (a run that starts aborted, with and without the cut-off options; an abort
  during a tool turn, a model call, a retry wait and crash repair), the
  `content_filter` and `aborted` stop reasons, the normalizer options
  `rawArtifact` and `preserveProviderMetadata`, and the viewer's
  `maxImageBytes`.
- Crash windows: a failed model call journaled and then a crash, a crash
  between `budget.exceeded` and `run.completed`, a call left unstarted when
  the budget is already spent, a gate that throws on a turn that also has a
  malformed call, and a malformed call left by a crash and found by a run
  without the option.
- Fork lineages of two and three levels built from real loop calls, and
  generated fork trees in which no projection holds a call without a result
  and `inheritedMessages()` is `project()` without the session's own
  messages.
- A loop call past 100 turns with `maxTurns` unset, the limit outcome with
  it set, and each cut-off option recovering past three turns in a row with
  no bound, stopped by a budget.
- A taken session id on memory and file storage, at a later and at the same
  clock reading, and with a catalog and a journal that throw errors of
  their own.
- `projectToolCalls()` is checked against `inspectActionState()` on every
  prefix of a journal that uses every loop option, and on 600 generated
  journals the loop would never write.
- A second copy of the kernel in one process, for the three error classes.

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
  ([docs/PROVIDERS.md](docs/PROVIDERS.md#relaying-a-tool-results-image-on-chat-completions)).
  `toOpenAIChatInput()` takes `toolResultImages: "relay"`: a tool result
  that contains an image keeps its text in the tool message, with a marker
  where each image stood, and the images are attached to one user message
  after the turn's last tool message. The default, `"reject"`, is the
  earlier behavior: the encode throws. `ToolResultImageMode` is exported.
  `toAnthropicInput()` and `toOpenAIInput()` throw if given the option.
  docs/PROVIDERS.md now states, per API and with sources, where an image
  may appear inside a tool result.
- **Run completion by a tool**
  ([docs/MODEL-AND-TOOLS.md](docs/MODEL-AND-TOOLS.md#ending-a-run-from-a-tool)). A new loop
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
  ([docs/TELEMETRY.md](docs/TELEMETRY.md#cost)). This is the one change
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
