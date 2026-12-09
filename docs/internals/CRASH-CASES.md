# Crash cases

This is the specification of what `runAgentLoop()` does when it starts on a
journal that an earlier loop call left unfinished. It is for people changing
`src/loop.ts`; a host author needs only [LOOP.md](../LOOP.md#resuming).

**A change to the loop starts here**: add or edit a row, then write the test
that pins it, then change the code.

## How to read the tables

A loop call appends one event at a time, and a process can die between any
two appends. Each row names the last event that reached the journal, what the
next loop call does on entry, and the test that pins the behavior. The same
rows apply when the previous loop call returned normally (for example with a
checkpoint): the journal is the only input.

- Nothing is kept in memory between loop calls. Every decision below is
  derived again from the journal.
- A tool call that has an `action.started` event is never executed a second
  time.
- An outcome that repair produces has `turns: 0`.
- The **current run** is the part of the journal after the most recent
  `run.completed` whose outcome is not `checkpointed`.
- A turn is **last** when no `model.call.started` follows it and nothing in
  the model's context follows it except its own tool results.
- Tests whose names start with `a crash at any point of` kill the loop
  before every append of a scenario, resume it, and compare the result with
  the uncrashed run.
- **A phrase in double quotes is the name of a test**, written exactly as
  in `test/`. Nothing else in this file is in double quotes: a string value
  is written as code. `npm run check` fails when a quoted phrase is not the
  name of a test, so a renamed test must be renamed here too.

## Order of repair

On entry the loop reads the whole journal and works through these steps. Any
step can end the loop call by appending `run.completed`.

1. **Missing results.** For each final receipt (`succeeded` or `failed`)
   whose tool-result message is not in the journal, append the message from
   the receipt.
2. **Unresolved actions.** For each `action.started` with no receipt, or
   with a `pending` or `unknown` receipt, call `reconcileAction`. A final
   receipt is appended as `action.completed`, followed by its tool-result
   message. If any action is left unresolved, return `checkpointed` with the
   reason `<n> action(s) require receipt reconciliation`.
3. **Calls that never started.** Under `recoverMalformedToolCalls`, word
   the result of every malformed call first. With `authorizeAction` set,
   consult the gate for the others, in the model's order, skipping calls
   already denied. Then, per call: append the denial; or append the
   malformed-call result; or finish the request and placeholder of a held
   call; or execute the call and append its result. Calls are executed one
   at a time. If a call is held, or a receipt is `pending` or `unknown`,
   return `checkpointed`. If the step ends early (the wording function
   fails, the gate throws, or `signal` is aborted), append the result of
   every malformed call that has its wording before the outcome
   ([below](#cut-off-tool-calls)).
4. **Completion by a tool.** With `completeOnReceipt`, apply the completion
   rule to the journal ([below](#completion-by-a-tool)).
5. **Model call state.** Look at the events after the last `run.completed`.
   A model call with no completion, or a completion with no assistant
   message, is marked `model.call.interrupted`. A reply with no tool calls
   that is last gets the outcome its recorded stop reason calls for.
6. **Pending mail.** If steps 1 to 5 produced an outcome, return it, with
   one exception: after a `completed` outcome, if the mailbox holds pending
   mail, go on into the turn loop.
7. **Cut-off turns.** With either cut-off option, apply its bound, when
   `maxConsecutive` is set, to a cut-off turn that is last, or append the
   continue message
   ([below](#cut-off-tool-calls)).

Then the turn loop begins, and with it the checks of `maxTurns`, `signal`,
`shouldCheckpoint` and `budget`. Repair consults none of `maxTurns`,
`shouldCheckpoint` and `budget`: a loop call that starts with `maxTurns: 0`
completes every step above, and returns a repair outcome if one arises,
before it returns its turn limit. `signal` is read before every step that
calls a host function: `reconcileAction` in step 2; a `message` function,
the gate and the executor in step 3; a `message` function in step 7. Once
it is aborted the loop call returns `cancelled` at the first such step
([The abort signal](#the-abort-signal)). What calls no host function is
completed under an aborted signal too.

`inspectActionState(events)` reports what steps 1 to 3 will find:
`missingResults`, `unresolved`, `unstartedCalls`, `awaitingAuthorization`
(held calls, with `hasPlaceholder` and a `requestEventId` that is `null` when
the request was never journaled) and `deniedWithoutResult`. Held and denied
calls are not listed in `unstartedCalls`.

## Base loop

These rows hold with no option set. Tests are in
`test/loop-telemetry.test.ts` unless another file is named.

| The journal ends after                                    | The next loop call                                                   | Test                                                                                                |
| --------------------------------------------------------- | -------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| An assistant message with tool calls, no `action.started` | Executes each call and appends its result, then calls the model      | "loop detects interrupted actions and repairs terminal receipts missing context"                    |
| `action.started`, no `action.completed`                   | Calls `reconcileAction`; no hook, or `null`, returns `checkpointed`  | The same test                                                                                       |
| `action.completed` with a `pending` or `unknown` receipt  | The same; the hook also receives the receipt                         | `loop-guards`: "a run does not complete past a call that failed, was denied, or is not settled"     |
| `action.completed` with a final receipt, no tool result   | Appends the tool-result message from the receipt                     | "loop detects interrupted actions and repairs terminal receipts missing context"                    |
| `model.call.started`, no completion                       | Appends `model.call.interrupted`, `phase: "invoke"`; calls the model | "loop marks lost model responses and re-invokes"                                                    |
| `model.call.completed` without `error`, no message        | Appends `model.call.interrupted`, `phase: "record"`; calls the model | The same test                                                                                       |
| A reply with no tool calls, no `run.completed`            | Appends the outcome for the recorded stop reason; no model call      | "loop replays a lost outcome without re-invoking the model"                                         |
| `model.call.completed` with `error`, no `run.completed`   | Calls the model: a call that threw or was rejected answered nothing  | `loop-paths`: "crash after a failed model call was journaled: the next run calls the model again"   |
| `run.completed`                                           | Repairs nothing in the model state; goes to the turn loop            | `loop-guards`: "maxTurns restarts with every invocation; maxModelCalls is counted from the journal" |

Notes on these rows:

- **Reconciliation.** A `reconcileAction` result with status `pending` or
  `unknown` counts as no answer. A final receipt that is not a valid receipt
  for the action makes the loop call throw `TypeError`.
  `appendActionReconciliation()` records the same repair outside a loop
  call; it accepts only `succeeded` and `failed`, and the next loop call
  appends the matching tool-result message (step 1).
- **Two results for one call.** When a reconciled receipt replaces a
  `pending` one, the journal keeps both receipts and both tool-result
  messages. `projectContext()` shows only the latest result per call, at the
  position where it was appended
  (`test/projection-sessions.test.ts`: "a later tool result supersedes an
  earlier one in the projected context").
- **Lost responses.** `model.call.interrupted` carries `interruptedEventId`
  and a `reason`. A call interrupted in `phase: "invoke"` may have been
  billed; see [Budget](#budget).
- **Lost outcome.** The outcome is appended only when the reply is last and
  its `model.call.completed` recorded a stop reason. The mapping from stop
  reason to outcome is the live one
  ([MODEL-AND-TOOLS.md](../MODEL-AND-TOOLS.md#stop-reasons)), so a lost
  `checkpointed`, `failed` or `cancelled` outcome is appended too
  (`test/loop-paths.test.ts`: "a lost outcome is replayed from an `aborted`
  or `content_filter` stop reason").
- **Failed model call.** The row above it is the exception: after a
  `model.call.completed` that carries `error`, nothing is replayed. No
  `model.call.interrupted` is written, the lost `failed` outcome is not
  appended, and a `model.protocol.error` that the crash lost is not written
  late. The next loop call calls the model in a new turn.
- **Concurrent writers.** Every loop append names the head it expects. An
  append by anything else makes the loop call throw `JournalConflictError`
  ("loop refuses to interleave with a foreign writer"). The next loop call
  repairs whatever the interrupted one left.
- **Default journal.** With none of the opt-in loop options set on any
  loop call of a session, the events a loop call appends are those of
  version 0.3.1, with four exceptions
  ([CONCEPTS.md](../CONCEPTS.md#invariants) has the rule and lists them).
  `test/loop-guards.test.ts`, "with no guard option set the journal is
  byte-for-byte what it was", compares a whole journal with a recorded
  digest, so a change to the default path fails it.
  `test/default-journal.test.ts` pins seven more default paths the same way:
  a retried thrown call, a rejected reply, an answer at the output limit, a
  failed receipt with a throwing executor, a `shouldCheckpoint` checkpoint
  with its continuation, mail at a turn boundary and after a final answer,
  and the file journal against the memory journal.

### The abort signal

`signal` is read at each turn boundary, and before every repair step that
calls a host function. A loop call that is aborted when it starts, or
becomes aborted during repair, calls none from then on. Tests are in
`test/loop-paths.test.ts`.

| When the signal is aborted                        | The loop call                                                                            | Test    |
| ------------------------------------------------- | ---------------------------------------------------------------------------------------- | ------- |
| Before the loop call, nothing to repair           | Returns `cancelled`, `turns: 0`; no model call; one `run.completed`                      | S1      |
| Before the loop call, a call never started        | Does not execute it or consult the gate; returns `cancelled`; the next loop call runs it | S2      |
| Before the loop call, an action has no receipt    | Does not ask `reconcileAction`; `cancelled`. Without the hook: `checkpointed`            | S11     |
| Before the loop call, a receipt has no result     | Appends the result message from the receipt, then `cancelled`                            | S9      |
| Before the loop call, a denial after an open call | Runs nothing and leaves the denial's result to the next loop call; `cancelled`           | S12     |
| Before the loop call, a malformed call open       | Appends its error result, then `cancelled`; with a `message` function, appends nothing   | S3, S11 |
| Before the loop call, a cut-off answer last       | Appends the continue message, then `cancelled`; with a `message` function, nothing       | S4, S11 |
| While repair executes a never-started call        | Finishes that call and its result, starts no other; `cancelled`, `turns: 0`              | S10     |
| While the tool calls of a turn run                | Finishes the turn with its receipts and results, then `cancelled`                        | S5      |
| During a model call that then throws              | Returns `failed` with the thrown message; the retry hook is not asked                    | S6      |
| During the wait before a retry                    | Ends the wait and returns `cancelled`                                                    | S7      |
| Never; the reply's stop reason is `aborted`       | Journals the partial message and returns `cancelled`                                     | S8      |

| ID  | Test                                                                                                     |
| --- | -------------------------------------------------------------------------------------------------------- |
| S1  | "a run that starts aborted ends cancelled before any model call"                                         |
| S2  | "a run that starts aborted leaves a call that never started for the next run"                            |
| S3  | "a run that starts aborted answers a malformed call left by a crash, without running it"                 |
| S4  | "a run that starts aborted still settles a cut-off turn when the options are set"                        |
| S5  | "an abort during a tool turn lets the turn finish and cancels at the next boundary"                      |
| S6  | "known limitation: a model call that throws because of the abort ends the run failed, not cancelled"     |
| S7  | "an abort while waiting to retry a model call ends the run cancelled"                                    |
| S8  | "the `aborted` and `content_filter` stop reasons end the run cancelled and failed"                       |
| S9  | "a run that starts aborted still writes the repairs that run nothing"                                    |
| S10 | "an abort that arrives during repair stops it before the next call starts"                               |
| S11 | "a run that starts aborted calls no host function during repair and leaves that repair for the next run" |
| S12 | "a run that starts aborted leaves a journaled denial after the first executable call for the next run"   |

S6 is the one row a host is likely to find surprising: the outcome of an
abort during a model call is decided by what the invoker does with it
([MODEL-AND-TOOLS.md](../MODEL-AND-TOOLS.md#cancelling-a-model-call)).

- **What an aborted loop call still writes** needs no host function and
  comes before the first step that needs one: the result message of a
  receipt, the result of a call the gate had already denied, a
  `model.call.interrupted` marker, and a malformed call's result or a
  continue message in a fixed or the default text.
- **Source order (S12).** Repair settles the calls of a turn in the order
  the model issued them and stops at the first one that needs the gate or
  the executor. A journaled denial or hold that stands after it is written
  by the next loop call, after that call has run.
- **Outcomes the signal does not change.** A repair outcome that needs no
  host function is returned in place of `cancelled`. An action with no
  receipt and no `reconcileAction` still returns `checkpointed` (S11), a
  finished turn whose outcome was lost still gets that outcome, and a
  cut-off bound that is reached still returns `limited`
  ([Cut-off tool calls](#cut-off-tool-calls)).

### Mail and repair

Tests are in `test/mailbox.test.ts`.

| The journal ends after                              | The next loop call                                                 | Test                                                                                   |
| --------------------------------------------------- | ------------------------------------------------------------------ | -------------------------------------------------------------------------------------- |
| A final answer, then a delivered mailbox message    | Calls the model: the mail is context the answer did not cover      | "recovery does not mistake mail after a final answer for a lost final outcome"         |
| A final answer, no `run.completed`; mail is pending | Appends `completed`, then takes a turn that delivers the mail      | "a recovered final outcome does not strand pending mail"                               |
| An unresolved action; mail is pending               | Returns `checkpointed` before any delivery; the mail stays pending | "unresolved actions prevent mail from being injected into an incomplete tool exchange" |

### Reused tool call IDs

A tool call ID identifies a call only within the assistant message that
issued it. Some providers reuse IDs from turn to turn (`call_0` every turn),
so nothing in the kernel treats an ID as unique across a journal:

- A fact journaled by call ID (a tool result, an authorization decision or
  request) belongs to the latest issuance of that ID before it. A fact that
  names an `invocationId` belongs to the call that action executed.
- `inspectActionState()` and repair see the second `call_0` as a call that
  has not started, whatever happened to the first.
- A `tool_call` block always starts a new call, in repair,
  `inspectActionState()` and `projectToolCalls()`. A result, decision or
  request that names an ID before any call of that journal carried it
  belongs to no call of that journal. A child's own answer to an inherited
  call is such a result, so a later call of the child that reuses the ID is
  still gated and run (`test/fork.test.ts`: "a held call that reuses the id
  of an inherited call the child answered runs once it is approved", "a
  call left unstarted that reuses the id of an inherited call the child
  answered is run by the next loop call").
- `projectContext()` keeps the latest tool result per issuance, so a later
  turn's result does not replace an earlier turn's.
- `idempotencyKey` is `<sessionId>:<callId>` for the first issuance of an ID
  in a session and `<sessionId>:<callId>#<n>` for the n-th, so an executor
  that deduplicates on it does not answer the second call with the first
  call's result.

A reader that joins results to calls by ID alone must apply the same rule;
`projectToolCalls()` does it for one
([EVENTS.md](../EVENTS.md#pairing-calls-with-their-facts)), and
`test/tool-calls.test.ts` checks it against `inspectActionState()` on every
prefix of a journal that uses every loop option
("projectToolCalls agrees with inspectActionState on every prefix of a
journal"). Pinned in `test/loop-guards.test.ts` by "a call id reused on a later turn is
a new call, live and across a crash at every append" (plain, gate, budget and
completion variants) and "action state and the projected context scope a
reused call id to its turn".

## Authorization gate

Tests are in `test/loop-guards.test.ts`. In the table, _consults_ means the
hook is called and its decision is journaled and applied as in a live turn.

| The journal ends after                    | With the hook                                     | Without the hook                       | Test   |
| ----------------------------------------- | ------------------------------------------------- | -------------------------------------- | ------ |
| The assistant message, no decision        | Consults the gate                                 | Executes the call                      | G1     |
| An `allow` decision, no `action.started`  | Consults again; the old grant is not reused       | Executes the call without a grant      | G2     |
| A `deny` decision, no denial message      | Appends the denial; does not consult              | The same                               | G3     |
| An `ask` decision, no request             | Consults; an `ask` writes request and placeholder | Writes both; returns `checkpointed`    | G4, G5 |
| `authorization.requested`, no placeholder | Consults; an `ask` adds only the placeholder      | Writes the placeholder; `checkpointed` | G4     |
| The placeholder, no `run.completed`       | Consults; an `ask` adds only its decision         | Returns `checkpointed`                 | G6     |
| `action.started` for an allowed call      | `reconcileAction` or `checkpointed`               | The same                               | G7     |
| A `failed` outcome from a hook that threw | Consults for every call not already denied        | Executes calls not denied or held      | G8     |

| ID  | Test                                                                                                            |
| --- | --------------------------------------------------------------------------------------------------------------- |
| G1  | "a call id reused on a later turn is a new call, live and across a crash at every append" (gate variant)        |
| G2  | "a crash between an allow decision and action.started consults the gate again"                                  |
| G3  | "a crash after a deny decision is repaired from the journal without re-asking"                                  |
| G4  | "a crash around authorization.requested neither loses nor duplicates the request"                               |
| G5  | "an ask holds the call from its decision, even if the request was never journaled and the gate is gone"         |
| G6  | "an unanswered request is not duplicated across resumes and never runs without a gate"                          |
| G7  | `test/loop-telemetry.test.ts`: "loop detects interrupted actions and repairs terminal receipts missing context" |
| G8  | "a gate that throws or answers nonsense fails the run and never allows"                                         |

Rules behind the rows:

- **An allow authorizes one start.** If the start never happened, the gate
  is asked again and may now refuse. The journaled allow and its grant are
  not carried across the crash.
- **A deny is durable.** It is repaired from the journal and never reopened,
  with or without the hook.
- **A hold begins with the `ask` decision**, not with
  `authorization.requested`. The two are separate appends. A loop call
  without the hook finishes an interrupted hold from the journaled decision,
  copying its `reason` and `request`, and returns the same checkpoint. It
  never executes a held call.
- **A repeated `ask` writes no second request.** It adds one
  `authorization.decided` and the loop call's `run.completed`.
- **A hook failure writes no decision** for that consultation, and no call
  of the turn starts, including calls the hook had already allowed. During
  repair the outcome is `failed` with `turns: 0`.
- **The third column** (without the hook) is why a gated session keeps its
  hook: the gate guards only the calls it is asked about.
- **The answer to a hold** is shown by `projectContext()` where the
  placeholder stood ("context that arrives during a hold does not separate
  the answer from its call"). The placeholder never counts as the call's
  result, for `inspectActionState()` or for a compaction boundary
  (`test/projection-sessions.test.ts`: "compaction boundaries cannot split a
  tool call from its result").
- **The hook cannot edit.** It receives a copy of the `ActionInvocation` ("a hook
  that mutates its invocation cannot change what is journaled or run").
- **The approval key survives repair.** Both authorization events and the
  outcome's `heldCalls` carry the call's `idempotencyKey`, and a hold that a
  loop call without the hook finishes from the journal names the same key
  (`test/loop-additions.test.ts`: "the key to file an approval under is in
  the outcome and on both authorization events" and "a reused call id gets
  its own approval key, and a hold repaired without a gate names it").
- **The journal a gate writes is pinned whole.** One digest covers allow,
  deny, ask then allow and ask then deny
  (`test/default-journal.test.ts`: "gate journal: allow, deny, and ask then
  resume, pinned as 0.3.2 writes it and against 0.3.1").

## Budget

The budget keeps no state. Each check reads the events it has not yet
folded and re-derives usage. Checks are made at each turn boundary and
before each retry of a model call that threw. Tests are in
`test/loop-guards.test.ts`.

| The journal ends after                              | The next loop call                                                   | Test                                                                                         |
| --------------------------------------------------- | -------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| Any event of a turn                                 | Repairs first, then measures the journal at its first turn boundary  | "a run budget carries across a checkpoint continuation"                                      |
| `budget.exceeded`, no `run.completed`               | Measures again, appends a second `budget.exceeded`, then the outcome | `loop-paths`: "crash between budget.exceeded and run.completed: the stop is journaled again" |
| `model.call.started`, no completion                 | Marks it interrupted; the call counts toward `maxModelCalls`         | "maxModelCalls counts every attempt, including a throw and a call lost to a crash"           |
| The same, under `maxCostUsd`                        | Returns `failed` unless `priceInterruptedCall` prices the call       | "a model call lost to a crash is unpriced, not free"                                         |
| A rejected reply's `model.call.completed`           | Counts its `responseTelemetry`; `null` or absent is unpriced         | "a rejected response keeps its real telemetry for the budget"                                |
| A never-started call, with the budget already spent | Executes the call during repair, then stops at the first boundary    | B1                                                                                           |
| A thrown model call, with a retry due               | Live: measures before the retry; at a bound, no retry is made        | B2                                                                                           |

| ID  | Test                                                                                                       |
| --- | ---------------------------------------------------------------------------------------------------------- |
| B1  | `loop-paths`: "known limitation: a call left unstarted is still executed when the budget is already spent" |
| B2  | `loop-additions`: "the budget is checked before each retry of a model call"                                |

- **`budget.exceeded` is not a counter.** A crash between it and
  `run.completed` produces a second, identical one. Nothing is replayed from
  the first: a loop call without the budget ignores it and goes on. Read the
  event as a record that a stop was decided at that point.
- **Repair comes before the first check.** A tool call the model already
  issued is completed, so the call repair executes in row B1 is counted
  afterwards (with `maxActions: 1` already used, the measurement reads 2
  and the outcome is `limited` with `kind: "actions"`).
- **A stop before a retry (B2)** is `limited` after a `budget.exceeded`
  event, with the turn under way counted in `turns`. Under `maxCostUsd`,
  when the attempt's cost is unknown, it is `failed` with the
  `budget.maxCostUsd cannot be enforced` error and no `budget.exceeded`.
- **A thrown call is free unless it says otherwise.** A plain error costs
  nothing, and so does a `ModelCallError` whose telemetry reports no cost
  and no tokens; it is retried under a budget exactly as without one ("a
  thrown call that reports nothing is retried under a budget exactly as
  without one"). A valid `costUsd` is counted. Tokens above zero and no
  `costUsd` are priced by `priceModelCall`, and the call is unpriced
  without the hook. A `costUsd` or telemetry that cannot be read makes the
  call unpriced whatever hook there is, and one bad figure does not discard
  the others ("one bad figure in a ModelCallError's telemetry does not cost
  the rest"). Reported tokens count toward `maxTokens`. The table is in
  [MODEL-AND-TOOLS.md](../MODEL-AND-TOOLS.md#saying-what-failed-with-modelcallerror),
  and the tests are in `test/loop-additions.test.ts` ("a thrown call is
  free unless its ModelCallError says what it consumed, and the projection
  agrees").
- **Repair is not budgeted.** Steps 1 to 7 above run before the first
  measurement. If repair ends the loop call, the budget is not measured in
  that loop call at all.
- **Each event is counted once.** The boundary reads
  `journal.read(sessionId, { afterSequence })` and skips any event at or
  before the sequence it has folded, so a store that ignores read bounds
  cannot make the budget count an event twice ("the budget counts each event
  once on a store that ignores read bounds"). `checkJournalStore()` checks
  that a store honors `afterSequence` and `throughSequence`.
- **Run scope.** With `scope: "run"`, measurement restarts after every
  `run.completed` whose outcome is not `checkpointed` ("budget scope counts
  the whole session by default and one run on request").
- **Agreement with telemetry.** The telemetry projection and
  `measureBudgetUsage()` use the same definitions of cost and of an unpriced
  call ("the telemetry projection and the budget agree on cost and on what
  is unpriced"; [TELEMETRY.md](../TELEMETRY.md)).

## Completion by a tool

With `completeOnReceipt`, repair step 4 applies the completion rule to the
journal: the run is completed when the finishing turn is last in the current
run, every call of the turn has exactly one action whose latest receipt
is `succeeded`, the transcript shows that succeeded result for each call,
and at least one of the receipts has `completesRun: true`. Tests are in
`test/loop-guards.test.ts`.

| The journal ends after                              | The next loop call, with `completeOnReceipt`                          | Test   |
| --------------------------------------------------- | --------------------------------------------------------------------- | ------ |
| The assistant message, no `action.started`          | Executes the calls (through the gate, if set), then applies the rule  | C1     |
| `action.started`, no `action.completed`             | Reconciles or returns `checkpointed`; once settled, applies the rule  | C1     |
| `action.completed` for the marked call, no result   | Appends the result from the receipt, then applies the rule            | C1     |
| Every tool result, no `run.completed`               | Applies the rule: `completed`, `turns: 0`, no model call              | C1     |
| A `checkpointed` outcome for a pending or held call | Settles the call; if every call succeeded, `completed`, no model call | C2, C3 |
| `run.completed` with `completed`                    | Calls the model: a new run, which the old turn does not end           | C2     |
| A later `model.call.started`, or a later message    | Calls the model: the turn is not last                                 | C2     |

| ID  | Test                                                                                    |
| --- | --------------------------------------------------------------------------------------- |
| C1  | "a crash at any point of a finishing turn resumes without another model call"           |
| C2  | "recovery completes a run only when the finishing turn is the last thing that happened" |
| C3  | "a run does not complete past a call that failed, was denied, or is not settled"        |

Without the option every row makes the same repairs and then calls the
model. Further rules:

- **The option is read when the decision is made.** A turn that settled
  while the option was off, in a run that then checkpointed before another
  model call started, is completed by a later loop call that sets the
  option. A turn the loop already moved on from is not.
- **A message appended to a crashed session is answered.** If the host
  appends a message before resuming, the finished turn is not last and does
  not end the run.
- **Only a checkpoint keeps a turn open.** If the run that contains the turn
  ended any other way before its calls ran (for example `failed` because the
  gate threw), the calls are executed on the next loop call, but they belong
  to a closed run, and the model is called.
- **A reconciled receipt must carry the mark itself.** A pending receipt
  marked `completesRun` that is reconciled by a receipt without the mark
  does not complete the run.
- **Mail.** Mail that arrives after the last tool result is delivered before
  the run can complete ("mail that races a finishing receipt is read before
  the run ends").
- C1 kills the loop before each of the ten appends of a two-call finishing
  turn. It checks that the resumed loop call completes the run, that no
  action runs twice, and that the model is not called again once its
  assistant message is durable.

## Cut-off tool calls

Whether a call is malformed is recorded on the journaled block
(`inputParseError`), the stop reason is on the turn's
`model.call.completed`, and the streak is counted from the journal. Tests
are in `test/loop-cutoff.test.ts`.

| The journal ends after                                  | The next loop call, with `recoverMalformedToolCalls`                 | Test   |
| ------------------------------------------------------- | -------------------------------------------------------------------- | ------ |
| `model.call.started` or `model.call.completed`          | Marks the call interrupted and calls the model again                 | M1     |
| The assistant message                                   | Gives the malformed call its error result; gates and runs the others | M1     |
| A sibling's `action.started`, no `action.completed`     | Reconciles or checkpoints the sibling; never reruns it               | M1     |
| A sibling's result, the malformed call's result missing | Appends the error result from the journaled block and stop reason    | M1     |
| The malformed call's result, a sibling never started    | Gates and runs the sibling; the malformed call is not answered again | M6, X1 |
| Every result of the turn                                | Applies the bound: under it, calls the model; at it, `limited`       | M2     |
| A `checkpointed` outcome for a held or pending sibling  | Settles the sibling, then applies the bound                          | M3     |
| An outcome from `maxTurns`, a failure or a cancellation | Applies the bound: the streak carries over                           | M4     |
| This bound's own `limited` outcome                      | Calls the model, with the full allowance                             | M5     |

| ID  | Test                                                                                                                 |
| --- | -------------------------------------------------------------------------------------------------------------------- |
| M1  | "a crash at any point of a cut-off turn resumes with one result per call and no second run"                          |
| M2  | "a crash around the bound replays the limited outcome without another model call"                                    |
| M3  | "a held sibling does not let a turn slip past the bound"                                                             |
| M4  | "a turn limit, a failure, or a slice of one turn does not restart the streak"                                        |
| M5  | "after the bound has stopped a run, a bound of zero does not stop the next one before it starts"                     |
| M6  | `loop-paths`: "a malformed call that a failed or cancelled run answered is not executed by a run without the option" |

- **The malformed call is never executed and never shown to the gate** under
  the option, live or during repair ("the gate is never asked about a
  malformed call, and a held sibling still checkpoints"). In the third row
  it gets its result on the loop call that settles the sibling.
- **No bound unless one is set.** Without `maxConsecutive` every cut-off
  turn is answered ("with no maxConsecutive a cut-off turn is recovered
  however many came before, until the model stops being cut off"), and a
  budget still stops the streak ("a budget stops a streak of cut-off turns
  that has no bound of its own").
- **The bound is applied only while the cut-off turn is last.** If the host
  appended a message to the session, that message is answered, and the next
  cut-off turn is judged against the streak then.
- **A `limited` outcome from repair has `turns: 0`** and makes no model
  call. It is returned even when the loop call starts with an aborted
  signal, because applying the bound does not read the signal.
- **Without the option**, a malformed call that has no result yet is not
  executed and not shown to the gate. The loop call returns `failed` with
  `turns: 0` and the error
  `tool call <id> has invalid JSON arguments: <parse error>`, for the first
  such call in source order, before any call of the turn runs. Every loop
  call without the option ends the same way until one with the option
  answers the call ("a journaled malformed call resumed without the option
  is not executed: the loop call fails until one with the option answers
  it"). Where the table applies the bound, a loop call without the option
  calls the model. `inspectActionState()` lists such a call in
  `unstartedCalls` with `call.inputParseError` set.
- **The loop closes that door wherever it controls the ending.** A loop
  call under the option that ends a turn early appends the error result of
  every malformed call of the turn before its outcome
  ([When a turn with a malformed call ends early](../CUTOFF.md#when-a-turn-with-a-malformed-call-ends-early)).
  Row M6 is what a later loop call then finds, with the option (X1) or
  without it (M6): an answered malformed call, which it does not execute.
- **A crash leaves the same protection.** In the second row (the
  assistant message, no result yet), a next loop call without the option
  fails as above and runs nothing (`loop-paths`: "a malformed call left by
  a crash is not executed by a run without recoverMalformedToolCalls").
- M1 runs with and without a gate and kills the loop before every append of
  a turn with one valid and one malformed call. Each resumed loop call must
  end as the uncrashed one did: the valid call executed at most once, the
  malformed call never executed, exactly one error result, a paired
  transcript, and no model call beyond those a lost response required.

How the option combines with the others, live and during repair:

| Also in use                      | What happens                                                                    | Test                                                                                   |
| -------------------------------- | ------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| `authorizeAction`                | Consulted for the valid calls only, all before any runs                         | "the gate is never asked about a malformed call, and a held sibling still checkpoints" |
| A held sibling                   | Returns `checkpointed`; the malformed call is not in `heldCallIds`              | The same test                                                                          |
| A gate that throws               | Returns `failed`; the malformed calls have their results, the others have none  | X1                                                                                     |
| A `message` function that fails  | Returns `failed`; every malformed call is answered in the default text          | X2                                                                                     |
| An abort during repair           | Returns `cancelled`; malformed calls have results unless a function has to word | S3, M6, S11                                                                            |
| `budget`                         | The model call is measured from its real telemetry; no action starts            | "a cut-off turn is measured by the budget and starts no action"                        |
| `completeOnReceipt`              | The turn never completes the run                                                | "a finishing receipt does not end the run past a malformed call"                       |
| A `pending` or `unknown` sibling | Returns `checkpointed` for reconciliation; the bound is applied once it settles | M3                                                                                     |

| ID  | Test                                                                                                                          |
| --- | ----------------------------------------------------------------------------------------------------------------------------- |
| X1  | `loop-paths`: "a gate that throws on a turn with a malformed call answers the malformed call and leaves the other for repair" |
| X2  | `loop-additions`: "a wording function that fails ends the run failed with the malformed call answered in the default text"    |

- **Order of results.** A turn that runs to its end has its results in the
  model's order, the malformed call's among them. A turn that ends early
  (the three rows above) has the malformed calls' results first, appended
  before the outcome, and the other calls' results after them, appended by
  the loop call that runs those calls. Repair appends the results it
  restores where the journal ends. In every case each call gets exactly one
  result.
- **A gate that throws (X1).** No call of the turn is started. While the
  gate keeps throwing, every later loop call fails at `turns: 0` before any
  model call. Once the gate answers, the next loop call consults it for the
  calls that are left, in the model's order.
- **A `message` function that fails (X2).** No call of the turn has been
  gated or run. The `error` names the first malformed call the function
  failed for. Every malformed call of the turn is answered in the default
  text, so the function is not asked about that turn again, and the next
  loop call gates and runs the turn's other calls. A `message` that is a
  string cannot fail ("a fixed text words the result of every malformed
  call").
- **Completion.** A turn with a malformed call cannot complete a run,
  because that call has no succeeded receipt and the model has not seen its
  error.

## Continued answers

With `continueAfterOutputLimit`, repair step 7 looks at whether the context
ends with a cut-off answer (a reply with no tool call whose stop reason is
`length`) and does what the live loop does at the end of such a turn. Repair
step 5 leaves that reply alone under the option. Tests are in
`test/loop-cutoff.test.ts`.

| The journal ends after                                       | The next loop call, with `continueAfterOutputLimit`                     | Test |
| ------------------------------------------------------------ | ----------------------------------------------------------------------- | ---- |
| The cut-off assistant message                                | Under the bound: appends the continue message, calls the model          | A1   |
| The same, with the streak at the bound                       | Returns `limited`, `kind: "output_limit"`, `turns: 0`                   | A1   |
| The continue message                                         | Calls the model; the continue message is not appended twice             | A1   |
| A `checkpointed` outcome from a loop call without the option | As the first row: this is the first cut-off turn the option answers     | A2   |
| A failed or interrupted model call on the cut-off context    | As the first row: an attempt that produced no message answered nothing  | A2   |
| This bound's own `limited` outcome                           | With the full allowance: appends the continue message, calls the model  | A3   |
| A `failed` outcome from a `message` function that failed     | As the first row: nothing was appended, and the function is asked again | A4   |

| ID  | Test                                                                                                                             |
| --- | -------------------------------------------------------------------------------------------------------------------------------- |
| A1  | "a crash at any point of a continued answer neither loses nor repeats the continuation"                                          |
| A2  | "a run that checkpointed at the output limit is continued when the option is set later"                                          |
| A3  | "after the bound has stopped a run, a bound of zero does not stop the next one before it starts"                                 |
| A4  | `loop-additions`: "a continuation function that fails ends the run failed with no request appended, and the next run asks again" |

- **Without the option**, the first row returns `checkpointed` with the
  reason `model output limit reached` (the base lost-outcome rule), and
  every other row calls the model on a context that ends with the cut-off
  message.
- **A bound of 0** in the last row appends nothing and calls the model: the
  bound has already stopped one loop call on that turn and does not stop a
  second.
- **Only continued answers count toward the streak.** A cut-off answer that
  returned `checkpointed`, and that the host or a later model call followed,
  is not a cut-off turn ("a cut-off answer the loop did not continue does
  not count toward the bound").
- **Repair order.** The continue message, or the `limited` outcome, is
  appended before the first turn boundary. A loop call that starts with an
  aborted signal or `maxTurns: 0` appends it and then returns `cancelled` or
  its turn limit. An aborted loop call does not ask a `message` function:
  it then appends no continue message and leaves it to the next loop call
  (S11 in [The abort signal](#the-abort-signal)).
- **The streak is shared.** Both cut-off options count one streak
  ("continuations are bounded and share one streak with malformed calls").
  Each option's bound applies to turns of its own kind and counts the
  cut-off turns of both ("when only one option sets a bound, it applies to
  turns of its own kind and counts turns of both").
  It survives a checkpoint ("the streak is read from the journal, so a
  checkpoint does not reset it"), and a finished answer followed by mail
  ends it ("a final answer followed by mail ends the streak").
- A1 kills the loop before every append of a continued answer and of a loop
  call that reaches the bound, and checks that each resumed loop call ends
  as the uncrashed one did, with exactly the continue messages it had.

## Children forked inside a turn

A tool executor that forks a child does so between the parent's
`action.started` and `action.completed`, where the parent's context ends in
an unanswered tool call. Nothing here is repaired by the loop:
`SessionManager.project()` computes the child's context every time it is
asked, and shows an inherited tool call only with its result
([LOOP.md](../LOOP.md#what-a-child-inherits)). Tests are in
`test/fork.test.ts`.

| The fork point is                                         | The child inherits                                                     | Test |
| --------------------------------------------------------- | ---------------------------------------------------------------------- | ---- |
| The spawn call's own `action.started`                     | The parent's context without the spawning assistant message            | F1   |
| The same, and the child's journal answers the call        | The spawning message too, paired with the child's result               | F7   |
| The same, among parallel calls                            | Earlier finished turns whole; nothing of the open turn                 | F2   |
| The same, among parallel calls; the child answers its own | A copy of the message with the spawn call only, and the child's result | F8   |
| The same, after a sibling's result was journaled          | The same as F2: the sibling's result is left out with its turn         | F3   |
| The same, after a sibling's result; the child answers     | The message without the open calls, and the sibling's result with it   | F9   |
| The same, for a spawn call that was held and then allowed | Neither the spawning message nor the placeholder                       | F10  |
| After the turn's last result                              | The turn whole                                                         | F4   |
| After a checkpoint, while the gate holds a call           | The turn, with the placeholder as the held call's result               | F5   |
| An event ID the parent does not have                      | Nothing: `fork()` throws and writes nothing                            | F6   |

| ID  | Test                                                                                                 |
| --- | ---------------------------------------------------------------------------------------------------- |
| F1  | "a child forked from inside a tool executor inherits a transcript providers accept"                  |
| F2  | "a spawn among parallel calls leaves the whole unanswered turn out of the child"                     |
| F3  | "results of sibling calls already journaled are left out with their turn"                            |
| F4  | "a fork after the turn has settled inherits the turn whole"                                          |
| F5  | "a held call is inherited with its placeholder, and a grandchild inherits what its parent did"       |
| F6  | "fork at an event the parent does not have throws and writes nothing"                                |
| F7  | "a child that answers the inherited call itself projects as it did in 0.3.1"                         |
| F8  | "a child that answers its spawn call while sibling calls are open is shown the message without them" |
| F9  | "a child that answers its spawn call keeps the sibling results the parent already had"               |
| F10 | "a spawn that was held and then allowed does not leave its placeholder in the child"                 |

F3 is the repair case: repair executes never-started calls one at a time, so
a spawn that runs during repair can find a sibling's result already in the
journal. Further rules:

- **Lineage is resolved one level at a time.** A session inherits what its
  parent's model was shown at the fork point, the parent's own answers
  included ("a session forked from a worker inherits what the worker's
  model was shown", "three levels: every session below inherits each answer
  an ancestor wrote in its own journal").
- **A call is judged against the session that projects.** A result counts
  when it follows the call on the way down: in the journal of the child
  forked inside the call, in that of a session in between, or in the
  messages of the projecting session's own journal that its model still
  sees. A grandchild forked before its parent answered the call does not
  inherit the answer ("a call is judged against the session that projects,
  not against its ancestors"), a grandchild that answers the call itself is
  shown it, and a child whose compaction has summarized its own answer away
  no longer counts as having answered ("a child's own compaction decides
  what answers an inherited call").
- **A placeholder is a result only while the call is held.** Once the
  call's `action.started` follows the placeholder in the parent's journal,
  the call is running and the placeholder is left out with it (F10). A
  child forked while the call is held keeps the placeholder after the
  parent's call is answered (F5).
- **Evidence refs follow their messages.** The refs of a message that is
  left out are not inherited; a ref an inherited message also carries stays
  ("evidence refs of the messages left out are not inherited"). A message
  shown as a copy keeps its refs.
- **What was changed is named.** The projection lists the messages left out
  in `omittedMessageIds` and the copies in `trimmedMessageIds`, and has
  neither field when it shows everything it inherited. Both are counted
  against the whole lineage, so a grandchild also names what its parent
  left out.
- **A copy never ends in reasoning.** A copy without some calls keeps the
  message's text, the calls that have a result, and the reasoning before or
  between them. Reasoning left at the end of the copy is dropped.
- **The inherited part.** `SessionManager.inheritedMessages()` returns the
  inherited part of `project()`, taken before the session's own compaction.
  It is not always a prefix: the session's own answer to a held call stands
  where the placeholder stood ("inheritedMessages() is the inherited part
  of project(), also when the session's answer replaces a placeholder").
  `toAtifTrajectory()` takes it as `inherited` ("the ATIF export of a child
  copies the context its model was shown").
- **Seeded trees.** One test builds fork trees from a seed and checks every
  session of them ("seeded fork trees: no call without a result, and
  inheritedMessages() is project() without the session's own"). It also
  checks that no copy ends in reasoning.
- **Known limitation.** A compaction of the child's own whose boundary lies
  before the child's answer to an inherited call separates the two, and
  `compactionBoundaryError()` reports that boundary as safe ("known
  limitation: a compaction boundary before the child's own answer to an
  inherited call separates the two";
  [LOOP.md](../LOOP.md#what-a-child-inherits) says which boundary to
  choose).
- **The rule alone.** `omitUnansweredToolCalls()` is tested without a
  session ("omitUnansweredToolCalls drops a message with an open call and
  that message's results").
