# The agent loop

`runAgentLoop()` moves one session forward. It calls the model, runs the tool
calls the model asks for, and appends every step to the session's journal
before the next step can depend on it. One call of the function is a **loop
call**. It returns an **outcome** that says why it stopped. To continue after
any outcome, or after a crash, call it again with the same session ID.

The loop never sends a request to a model and never runs a tool itself. The
host (your program) supplies a `ModelInvoker` and an `ActionExecutor`;
[MODEL-AND-TOOLS.md](MODEL-AND-TOOLS.md) shows how to write both.
[CONCEPTS.md](CONCEPTS.md) defines session, journal, turn, run and the other
terms used here.

## What a loop call does

1. **Repair.** Read the journal and finish whatever a crash or a checkpoint
   left half done ([Resuming](#resuming)). Repair alone can end the loop call.
2. **Check whether to stop.** Before every turn, in this order: `maxTurns`
   reached (`limited`), `signal` aborted (`cancelled`), `shouldCheckpoint`
   returned a reason (`checkpointed`), a `budget` bound reached (`limited`).
3. **Prepare the turn.** Await `beforeTurn`, then move pending mailbox
   messages into the journal.
4. **Compute the context**: the messages the model will see, from the journal
   or from your `project` hook.
5. **Call the model.** Append `model.call.started` and call your invoker. If
   it throws, journal the failure and consult `modelRetryDelayMs`; the
   `budget` is checked again before a retry.
6. **Journal the reply.** Validate it, then append `model.call.completed` and
   the assistant message.
7. **No tool calls: end by stop reason.** `end` returns `completed`; the
   others are listed under [Stop reasons](MODEL-AND-TOOLS.md#stop-reasons).
8. **Tool calls: decide and run them.** The authorization gate
   (`authorizeAction`), if set, decides each call first. The calls that may
   run start in parallel: `action.started`, your executor, `action.completed`.
9. **Append the results**: one tool-result message per call, in the order the
   model issued the calls. A turn that a later loop call had to finish can
   hold them in another order ([Resuming](#resuming)).
10. **Repeat from step 2.** If a receipt is `pending` or `unknown`, or the
    gate is holding a call, return `checkpointed` instead.

Whatever the outcome, the last event a loop call appends is `run.completed`
with the outcome in it. A run with one tool call leaves this journal:

```text
session.started
message.appended        user
model.call.started      turn 1
model.call.completed
message.appended        assistant, one tool call
action.started
action.completed
message.appended        tool result
model.call.started      turn 2
model.call.completed
message.appended        assistant, final answer
run.completed           { outcome: { status: "completed", turns: 2 } }
```

Every append names the event the loop expects to be the journal's last. If
something else appended to the session in the meantime, the store rejects the
append and the loop call throws `JournalConflictError`, so two writers cannot
interleave one transcript.

## A first loop call

The five required options and nothing else. The model and the tool executor
here are stand-ins that you replace.

```ts
import {
  SessionManager,
  createMemoryStorage,
  runAgentLoop,
  userMessage,
  type ActionExecutor,
  type ImmutableRunConfig,
} from "@sagapranav/harness-kernel";
import { scriptedModel } from "@sagapranav/harness-kernel/testing";

const storage = createMemoryStorage();
const sessions = new SessionManager(storage.journal, storage.sessions);

const config: ImmutableRunConfig = {
  id: "assistant-v1",
  version: 1,
  createdAt: "2026-01-01T00:00:00.000Z",
  provider: { provider: "example", model: "example-model" },
  systemPrompt: "You are a helpful assistant.",
  tools: [],
};

// Stand-in for a provider call: one scripted reply.
const model = scriptedModel(["Hello."]);

// Stand-in for your tools: refuses every tool call.
const actions: ActionExecutor = {
  async execute(invocation) {
    return {
      invocationId: invocation.invocationId,
      status: "failed",
      content: [{ type: "text", text: `unknown tool ${invocation.call.name}` }],
    };
  },
};

const session = await sessions.create(config);
await storage.journal.append(session.id, userMessage("Say hello."));

const outcome = await runAgentLoop({
  sessionId: session.id,
  config,
  journal: storage.journal,
  model,
  actions,
});
console.log(outcome); // { status: "completed", turns: 1 }
```

`scriptedModel()` is a stand-in from the `/testing` subpath
([MODEL-AND-TOOLS.md](MODEL-AND-TOOLS.md#testing-without-a-provider)).
`userMessage(text)` builds the append input for a user text message
([EVENTS.md](EVENTS.md#messageappended)).
`createMemoryStorage()` loses everything when the process exits; for storage
on disk, see [STORAGE.md](STORAGE.md). The loop uses the `config` you pass
and does not read the session catalog, so a later loop call can run the same
session under a different config. The config's `createdAt` is a literal
because the catalog stores a config once under its `id` and compares every
field ([STORAGE.md](STORAGE.md#the-session-catalog)).

## Options

`AgentLoopOptions` has five required fields. Every other field is optional
and off unless you set it.

| Option                      | Type                                       | Default                    | What it does                                                                      | More                                                             |
| --------------------------- | ------------------------------------------ | -------------------------- | --------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| **Required**                |                                            |                            |                                                                                   |                                                                  |
| `sessionId`                 | `string`                                   | none                       | The session to move forward                                                       | [Resuming](#resuming)                                            |
| `config`                    | `ImmutableRunConfig`                       | none                       | Model, system prompt, tool definitions and settings for this loop call            | [Model invoker](MODEL-AND-TOOLS.md#writing-a-model-invoker)      |
| `journal`                   | `JournalStore`                             | none                       | Where events are read and appended                                                | [STORAGE.md](STORAGE.md)                                         |
| `model`                     | `ModelInvoker`                             | none                       | Calls the model                                                                   | [Model invoker](MODEL-AND-TOOLS.md#writing-a-model-invoker)      |
| `actions`                   | `ActionExecutor`                           | none                       | Runs tool calls                                                                   | [Action executor](MODEL-AND-TOOLS.md#writing-an-action-executor) |
| **Control**                 |                                            |                            |                                                                                   |                                                                  |
| `maxTurns`                  | `number`                                   | `100`                      | Most turns this loop call may make; then `limited`                                | [Limits](#turn-limit-and-model-call-budget)                      |
| `signal`                    | `AbortSignal`                              | none                       | Checked before each turn; passed to the invoker and the executor                  | [Cancelling](#cancelling-a-loop-call)                            |
| `beforeTurn`                | hook                                       | none                       | Awaited before each turn; renew leases here                                       | [Hooks](#hook-signatures)                                        |
| `shouldCheckpoint`          | hook                                       | none                       | Return a reason before a turn to stop with `checkpointed`                         | [Hooks](#hook-signatures)                                        |
| `runtime`                   | `RuntimeServices`                          | `defaultRuntime`           | Source of IDs, timestamps and hashes                                              | [STORAGE.md](STORAGE.md)                                         |
| **Context**                 |                                            |                            |                                                                                   |                                                                  |
| `project`                   | hook                                       | this journal's own context | Computes the context for each turn                                                | [Child sessions](#running-a-child-session)                       |
| **Model**                   |                                            |                            |                                                                                   |                                                                  |
| `modelRetryDelayMs`         | hook                                       | none: no retry             | Decides whether a thrown model call is retried, and after how long                | [Retries](MODEL-AND-TOOLS.md#when-the-invoker-throws)            |
| `onModelStream`             | hook                                       | none                       | Receives incremental model output for display                                     | [Streaming](MODEL-AND-TOOLS.md#streaming)                        |
| **Recovery**                |                                            |                            |                                                                                   |                                                                  |
| `reconcileAction`           | hook                                       | none: checkpoint           | Establishes the result of a tool call whose result is not known                   | [Resuming](#resuming)                                            |
| **Mailbox**                 |                                            |                            |                                                                                   |                                                                  |
| `mailbox`                   | `MailboxStore`                             | none                       | Delivers pending messages from other sessions before each turn                    | [MAILBOX.md](MAILBOX.md)                                         |
| `maxMailboxMessagesPerTurn` | `number`                                   | `100`                      | Most mailbox messages delivered at one turn boundary                              | [MAILBOX.md](MAILBOX.md)                                         |
| **Guards**                  |                                            |                            |                                                                                   |                                                                  |
| `authorizeAction`           | hook                                       | none: every call runs      | Allows, denies or holds each tool call before it starts                           | [GUARDS.md](GUARDS.md#authorization-gate)                        |
| `budget`                    | `LoopBudget`                               | none                       | Checked before each model call: stops once cost, tokens, actions or calls run out | [GUARDS.md](GUARDS.md#budget)                                    |
| **Diagnostics**             |                                            |                            |                                                                                   |                                                                  |
| `markConfigChanges`         | `boolean`                                  | `false`                    | Marks the first model call made under a changed config                            | [TELEMETRY.md](TELEMETRY.md)                                     |
| `fingerprintContext`        | `boolean`                                  | `false`                    | Records a hash of each request's tools, system prompt and messages                | [TELEMETRY.md](TELEMETRY.md)                                     |
| **Completion and cut-off**  |                                            |                            |                                                                                   |                                                                  |
| `completeOnReceipt`         | `boolean`                                  | `false`                    | Lets a tool result end the run without one more model call                        | [Ending a run](MODEL-AND-TOOLS.md#ending-a-run-from-a-tool)      |
| `recoverMalformedToolCalls` | `boolean \| { maxConsecutive?, message? }` | `false`                    | Answers a tool call with unparsable arguments instead of failing                  | [CUTOFF.md](CUTOFF.md#cut-off-tool-calls)                        |
| `continueAfterOutputLimit`  | `boolean \| { maxConsecutive?, message? }` | `false`                    | Asks for the rest of an answer that hit the output limit                          | [CUTOFF.md](CUTOFF.md#cut-off-answers)                           |

An option with an invalid value (a negative `maxTurns`, a `budget` that is
not an object, an unknown key in a cut-off option) throws `TypeError` before
anything is appended.

### Hook signatures

```text
beforeTurn?:        () => Promise<void>
shouldCheckpoint?:  () => string | null
project?:           () => Promise<ContextProjection>
modelRetryDelayMs?: (error: unknown, attempt: number) => number | null | Promise<number | null>
onModelStream?:     (event: ModelStreamEvent, turnId: string) => void
reconcileAction?:   (item: { invocation: ActionInvocation; receipt?: ActionReceipt })
                      => Promise<ActionReceipt | null>
authorizeAction?:   (invocation: ActionInvocation) => Promise<ActionAuthorization>
```

- `modelRetryDelayMs` receives the value the invoker threw, which is a
  `ModelCallError` when the invoker threw one. Test for it with
  `isModelCallError()`
  ([MODEL-AND-TOOLS.md](MODEL-AND-TOOLS.md#saying-what-failed-with-modelcallerror)).
- `beforeTurn` runs after the stop checks of step 2. If it throws (for
  example because a lease was lost), the loop call throws and appends no
  outcome.
- `shouldCheckpoint` is synchronous and is consulted only between turns,
  never during a model call or a retry wait. Return a non-empty string to
  stop with that string as the checkpoint's `reason`, or `null` to go on.
- `project` takes no arguments and is called once per turn. It replaces the
  default, which is `projectContext()` over this session's own journal. Use
  it for a child session, for retrieval, or for any context you assemble
  yourself.

## Outcomes

A loop call returns a `LoopOutcome`, a union on `status`. Every outcome
carries `turns`, the number of turns this loop call made. An outcome produced
by repair, before any turn, has `turns: 0`.

| Status         | Other fields                                        | Caused by                                                   | What the host does next                                    |
| -------------- | --------------------------------------------------- | ----------------------------------------------------------- | ---------------------------------------------------------- |
| `completed`    | `completedByCallIds?`                               | A reply with no tool calls and stop reason `end`, or a tool | Read the answer. For a new request, append a message first |
| `checkpointed` | `reason`, `awaiting?`, `heldCallIds?`, `heldCalls?` | The loop stopped at a safe point with work left             | Call again once the cause is dealt with (table below)      |
| `failed`       | `error`                                             | A model call, a reply, a host hook or a cost bound failed   | Read `error`, fix the cause, call again                    |
| `cancelled`    | none                                                | `signal` was aborted, or a reply had stop reason `aborted`  | Stop. Call again later to continue                         |
| `limited`      | `limit`, `kind?`                                    | A bound was reached                                         | Depends on `kind` (second table below)                     |

`completedByCallIds` is present only when a tool ended the run
([Ending a run from a tool](MODEL-AND-TOOLS.md#ending-a-run-from-a-tool)). `failed` covers a
model call that threw and was not retried, a reply that broke the protocol, a
stop reason of `error` or `content_filter`, an `authorizeAction` hook that
threw or returned an invalid decision, a `message` function of either
cut-off option that threw or returned no text
([CUTOFF.md](CUTOFF.md)), and a cost bound that met a call it could not
price. A failure is not sticky: the next loop call starts from the journal
and tries again.

**Finding the model call a failed loop call ended on.** It is the nearest
`model.call.completed` before the loop call's `run.completed`. What lies
between the two says which kind of failure it was:

| The failure                               | The journal ends with                                           | `error` is on        |
| ----------------------------------------- | --------------------------------------------------------------- | -------------------- |
| A model call threw and was not retried    | `model.call.completed`, `run.completed`                         | Both events          |
| A reply broke the protocol                | `model.call.completed`, `model.protocol.error`, `run.completed` | All three events     |
| A stop reason of `error`/`content_filter` | `model.call.completed`, the assistant message, `run.completed`  | `run.completed` only |
| A hook or a cost bound failed             | Whatever the turn had journaled, then `run.completed`           | `run.completed` only |

For the third row `error` is `provider returned an error termination` or
`provider refused or filtered the response`. In the fourth row `error`
starts with the option's name (`authorizeAction failed for tool call ...`,
`budget.maxCostUsd cannot be enforced: ...`), and the nearest
`model.call.completed` is the call whose turn was under way, not a call
that failed. `turns: 0` means the failure came before this loop call made a
model call of its own.

A `checkpointed` outcome has one of these causes:

| `reason`                                                         | Cause                                                      | Call again                                                       |
| ---------------------------------------------------------------- | ---------------------------------------------------------- | ---------------------------------------------------------------- |
| `<n> action(s) await authorization`                              | The gate returned `ask` for a tool call                    | When you have an answer ([GUARDS.md](GUARDS.md))                 |
| `an action requires postcondition reconciliation`                | A receipt of this turn is `pending` or `unknown`           | With `reconcileAction` ([Resuming](#resuming))                   |
| `<n> action(s) require receipt reconciliation`                   | On entry, a tool call had no final result                  | With `reconcileAction` ([Resuming](#resuming))                   |
| The string `shouldCheckpoint` returned                           | The host asked to stop                                     | At once, usually from another process                            |
| `model output limit reached`                                     | A reply with no tool call stopped with reason `length`     | See [Output that was cut off](CUTOFF.md#output-that-was-cut-off) |
| `provider stopped with <stopReason> and no executable tool call` | Stop reason `pause`, `tool_use` or `unknown`, no tool call | Your decision; the partial reply is in the context               |

Only the authorization checkpoint is marked in fields: it carries
`awaiting: "authorization"`, `heldCallIds`, and `heldCalls`, which gives each
held call's `callId`, the `idempotencyKey` to file its approval under, and
its `requestEventId` ([GUARDS.md](GUARDS.md#after-an-authorization-checkpoint)).
If the same turn also has a
`pending` or `unknown` receipt, `reason` holds both phrases joined by `; `.
The output-limit checkpoint has no field of its own. To recognize it, compare
`reason` with the exact string `model output limit reached`, or check that
the journal's last `model.call.completed` has
`data.telemetry.stopReason === "length"`. For a typed outcome instead, set
`continueAfterOutputLimit: { maxConsecutive: 0 }`: the same situation then
returns `{ status: "limited", kind: "output_limit" }` and appends nothing
extra.

A `limited` outcome names its bound in `kind`:

| `kind`                                     | `limit` is       | Cause                                            | What the host does next                                  |
| ------------------------------------------ | ---------------- | ------------------------------------------------ | -------------------------------------------------------- |
| absent, or `turns`                         | `maxTurns`       | This loop call made `maxTurns` turns             | Call again: each loop call gets the full `maxTurns`      |
| `cost`, `tokens`, `actions`, `model_calls` | the budget bound | A `budget` bound was reached                     | Raise the bound, or stop ([GUARDS.md](GUARDS.md#budget)) |
| `malformed_tool_calls`                     | `maxConsecutive` | Too many turns in a row with a cut-off tool call | Raise `maxOutputTokens`, reword the task, or stop        |
| `output_limit`                             | `maxConsecutive` | Too many cut-off answers in a row                | The same                                                 |

`kind` is absent only for the turn limit, and only when no `budget` is set;
with a `budget` the turn limit reports `kind: "turns"`. To tell "stopped by
the budget" from "finished": finished is `status === "completed"`; stopped by
the budget is `status === "limited"` with `kind` one of `cost`, `tokens`,
`actions`, `model_calls`.

### Cancelling a loop call

The loop reads `signal` before each turn, and before repair starts a tool
call or consults the gate. What an abort does depends on when it arrives.

| The signal is aborted               | What the loop call does                                                                 |
| ----------------------------------- | --------------------------------------------------------------------------------------- |
| Before the loop call starts         | Starts no tool call, asks no gate, makes no model call; returns `cancelled`, `turns: 0` |
| While repair is running a tool call | Lets that call finish and appends its result, starts no other; returns `cancelled`      |
| While tool calls are running        | Lets the turn finish with its receipts and results, then returns `cancelled`            |
| While waiting to retry a model call | Ends the wait at once and returns `cancelled`                                           |
| During a model call                 | Whatever the invoker makes of it: a reply marked `aborted`, or a thrown error           |

The signal is also passed to the invoker and the executor. A model call that
returns a reply with stop reason `aborted` ends the loop call `cancelled`,
with the partial message journaled. A model call that throws because of the
abort ends it `failed` with the thrown message, and the retry hook is not
consulted. To get `cancelled` for a user's cancel, write the invoker as in
[Cancelling a model call](MODEL-AND-TOOLS.md#cancelling-a-model-call).

### What a loop call journals

Each loop call that returns appends one
`run.completed` event whose `data.outcome` is the returned object. A budget
stop also appends `budget.exceeded` directly before it. A loop call that
throws (an invalid option, a storage error, a `beforeTurn` or `project` hook
that throws, `JournalConflictError`) appends no `run.completed`; the next
loop call repairs what it left. [EVENTS.md](EVENTS.md) has the fields of
every event, and [ORCHESTRATION.md](ORCHESTRATION.md) maps outcomes to queue
resolutions.

## Resuming

To resume a session, call `runAgentLoop()` again with the same `sessionId`.
There is no resume function and no checkpoint object: the journal is the
state. This is the same after a crash, a checkpoint, a `limited`, `failed` or
`cancelled` outcome, and in a different process or on a different machine.

Before its first turn the loop call reads the journal and repairs what it
finds:

| The journal was left with                                  | The next loop call                                                | The host supplies                            |
| ---------------------------------------------------------- | ----------------------------------------------------------------- | -------------------------------------------- |
| A tool call in an assistant message, never started         | Runs it (through the gate, if set) and appends its result         | Nothing new                                  |
| `action.started` with no `action.completed`                | Asks `reconcileAction`; without an answer, returns `checkpointed` | `reconcileAction`                            |
| A `pending` or `unknown` receipt                           | The same; the hook also receives the receipt                      | `reconcileAction`                            |
| A final receipt whose tool-result message is missing       | Appends the message from the receipt                              | Nothing                                      |
| `model.call.started` with no reply journaled               | Appends `model.call.interrupted` and calls the model again        | Nothing (a cost budget needs a price for it) |
| A model call that threw or was rejected, and no outcome    | Calls the model again; the `failed` outcome is not written late   | Nothing                                      |
| A reply with no tool calls and no `run.completed` after it | Appends the outcome from the recorded stop reason; no model call  | Nothing                                      |
| A tool call the gate is holding                            | Consults the gate again; without a gate, checkpoints again        | `authorizeAction` with the answer            |
| `run.completed` with any outcome except `completed`        | Goes on to the next turn                                          | Whatever the outcome called for              |
| `run.completed` with `completed`, nothing appended since   | Calls the model again on the same context                         | A new message first, or no loop call at all  |

A started tool call is never run a second time; it has to be reconciled. The
`reconcileAction` hook receives the `ActionInvocation` and, when one was
journaled, the `pending` or `unknown` receipt. It checks the outside world
(the `idempotencyKey` and `externalOperationId` are there for this) and
returns a receipt with status `succeeded` or `failed`, or `null` when the
result is not known yet. A `null` keeps the session checkpointed. When the
check happens outside a loop call, record its result with
`appendActionReconciliation(journal, invocation, receipt)` and then call the
loop. `inspectActionState(events)` lists what a journal has open.

```ts
// Fragment: assumes `options` (the five required options) and `tickets`, your client.
const outcome = await runAgentLoop({
  ...options,
  reconcileAction: async ({ invocation }) => {
    const ticket = await tickets.findByIdempotencyKey(
      invocation.idempotencyKey,
    );
    if (ticket === null) return null; // not known yet: stay checkpointed
    return {
      invocationId: invocation.invocationId,
      status: "succeeded",
      content: [{ type: "text", text: `created ticket ${ticket.id}` }],
      externalOperationId: ticket.id,
    };
  },
});
```

**Repair runs before the stop checks.** The checks of step 2 (`maxTurns`,
`signal`, `shouldCheckpoint`, `budget`) are made at turn boundaries, and
repair comes before the first one. A loop call that starts with
`maxTurns: 0` or a budget that is already used up therefore still runs a
tool call that was journaled and never started: a tool call the model
already issued is completed. It then returns `limited` with `turns: 0` and
makes no model call.

The abort signal is the exception. A loop call that starts with its signal
already aborted does not execute a never-started tool call and does not
consult the gate. It returns `cancelled` with `turns: 0` and leaves the call
for the next loop call. An abort that arrives while repair is running one
call stops repair before the next call starts. Repair that only appends to
the journal is still made: the result message of a receipt that has none
and, when those options are set, the error result of a cut-off tool call
and the continue message.

Repair appends a result where the journal ends, so a turn that a later loop
call finished can hold its results in an order other than the one the model
issued the calls in.

**A loop call on a completed session makes a model call.** There is no
"nothing to do" outcome. If the last event is `run.completed` with
`data.outcome.status === "completed"` and you have appended nothing, do not
call the loop.

The options described below add their own repair rules, and so do the gate
and the budget. [internals/CRASH-CASES.md](internals/CRASH-CASES.md) lists
every case with the test that pins it.

## Running a child session

A child session is forked from a parent at one event, its fork point. It has
its own journal, and no parent events are copied into it. **The loop computes
context from the child's own journal only.** For the child's model to see
what the parent's model saw, pass `project` on every loop call for the child,
resumes included:

```text
project: () => sessions.project(child.id)
```

`sessions.project(child.id)` returns the inherited context (the parent's
context as of the fork point) followed by the child's own messages. Without
`project` the loop call runs, and the model sees only the child's messages.

### Spawning a child from a tool call

The supported way to start a child is from inside the parent's
`ActionExecutor`, in the tool call that asked for it:

```ts
// Fragment: assumes `storage`, `sessions`, `model` and `actions` from the first snippet,
// `childConfig`, and the `invocation` the parent's ActionExecutor received.
const child = await sessions.fork(invocation.sessionId, childConfig, {
  id: `child_${invocation.idempotencyKey}`,
  purpose: "Check the answer independently",
  linkInParent: false,
});
await storage.journal.append(child.id, userMessage("Verify the answer above."));

const outcome = await runAgentLoop({
  sessionId: child.id,
  config: childConfig,
  journal: storage.journal,
  model,
  actions,
  project: () => sessions.project(child.id),
});
```

Four things make this recipe work:

- **The child ID comes from `invocation.idempotencyKey`.** The key names this
  one tool call and is the same after a crash, so the child of a call can be
  found again (by `reconcileAction`, for example). The call ID alone can
  repeat on a later turn. `fork()` with an ID that already exists throws
  `immutable session conflict`; `SessionWorkDispatcher.forkAndDispatch()`
  reuses the session instead ([ORCHESTRATION.md](ORCHESTRATION.md)).
- **`linkInParent: false`.** The loop is the only writer of the parent's
  journal during a loop call. A `child.started` append from the executor
  would make the loop's next append fail with `JournalConflictError`. The
  tool call's receipt records the spawn.
- **The task is the child's first message.** The child does not inherit the
  assistant message that asked for it (next section), so whatever the parent
  wants done has to be appended to the child's journal.
- **`project`**, as above.

The executor can run the child to its outcome and return the conclusion as
its receipt, as here, or dispatch it to a worker and return at once
([ORCHESTRATION.md](ORCHESTRATION.md#dispatching-a-child-session-to-a-worker)).
[`examples/manager-workers.ts`](../examples/manager-workers.ts) runs the
recipe end to end and prints the child's first context.

### What a child inherits

A child inherits the parent's context up to the fork point, with one
exception. The fork point defaults to the parent's last event at the moment
of the fork. Inside a tool executor that is the call's own `action.started`:
the middle of a turn, where the parent's last assistant message has a tool
call with no result. Providers reject such a transcript, so
`sessions.project(child.id)` shows a tool call only with its result. For
each inherited assistant message with tool calls:

| Its calls                                                  | The child is shown                                                         |
| ---------------------------------------------------------- | -------------------------------------------------------------------------- |
| All have a result, inherited or in the child's own journal | The message and the results, as they are                                   |
| Some have no result, and the child answers none of them    | Neither the message nor the results its other calls already had            |
| Some have no result, and the child answers another of them | A copy of the message without the unanswered calls, and the results it has |

Everything else is inherited. For a parent the loop wrote, only the turn
that is open at the fork point can be affected, so a child that answers
nothing starts from the context the parent's model was last sent.

**A child that answers the call that spawned it keeps the message.** When
the child's own journal holds a tool result for the open call (a host that
writes "you are the sub-agent for this call" as that result, say), the call
and the result are shown, paired. If the same message issued other calls
that are still running, the child is shown a copy of the message without
them (the third row).

The projection names what it changed. Both fields are absent when
everything inherited is shown:

| Field of the projection | Lists                                                              |
| ----------------------- | ------------------------------------------------------------------ |
| `omittedMessageIds`     | Inherited messages left out: the assistant message and its results |
| `trimmedMessageIds`     | Inherited messages shown as a copy without their unanswered calls  |

What a few fork points give:

| Fork point                                      | The child inherits                                                         |
| ----------------------------------------------- | -------------------------------------------------------------------------- |
| Inside a tool call (the default in an executor) | The context up to the turn that issued the call, and that turn by the rule |
| After the turn's last tool result, or any later | That turn whole, calls and results                                         |
| While the gate holds a call of the turn         | That turn with the held call's placeholder as its result                   |
| The parent's first event                        | Nothing                                                                    |

Five consequences:

- A child that does not answer its spawn call does not see the text the
  parent's model wrote in the spawning message ("I will delegate this"). Put
  what the child needs in its task.
- A call is judged against the session that projects. A result counts when
  it is in what that session inherits or in its own journal that the model
  still sees. A grandchild forked before its parent answered the call does
  not inherit the answer, and a child whose own compaction has summarized
  its answer away no longer counts as having answered.
- A placeholder stands for a held call's result only while the call is
  held. A child forked between two loop calls of the parent, while a call
  is held, inherits the turn with the placeholder and keeps it after the
  parent's call is answered. A spawn call that was held and then allowed is
  a started call: its placeholder is left out of the child with the message.
- The `evidenceRefs` of a message that is left out are not inherited. A
  ref that an inherited message also carries stays, and a message shown as
  a copy keeps its refs.
- Only what the child inherits is filtered. The child's own messages are
  never left out, the parent's projection does not change, and no journal
  is written.

`sessions.inheritedMessages(child.id)` returns the inherited part alone,
judged against everything the child has journaled, whatever the child has
compacted since. `omitUnansweredToolCalls(messages, options)` applies the rule to one
list of messages, for a host that assembles a child's context itself:

| Option                  | Meaning                                                                                    |
| ----------------------- | ------------------------------------------------------------------------------------------ |
| `followedBy`            | The messages that come after: the child's own. A call they answer is not unanswered        |
| `startedPlaceholderIds` | IDs of placeholder messages whose call has since started, which no longer count as results |

### Fork options

`sessions.fork(parentId, config, options)` takes:

| Option         | Default                 | Meaning                                                                    |
| -------------- | ----------------------- | -------------------------------------------------------------------------- |
| `id`           | a generated ID          | The child's session ID. It must be new                                     |
| `purpose`      | none                    | Free text stored on the child's descriptor and in `child.started`          |
| `metadata`     | none                    | Host data stored on the child's descriptor; the kernel never reads it      |
| `atEventId`    | the parent's last event | The fork point: the child inherits the parent's context through this event |
| `linkInParent` | `true`                  | Whether to append `child.started` to the parent's journal                  |

Any event of the parent's journal can be the fork point, whether or not the
model sees it. An ID that is not in the parent's journal throws
`fork event not found in <parent ID>` and writes nothing. `child.started` is
appended after the fork point and does not move it, and later parent events
are not inherited.

Outside a loop call (between two loop calls of the parent, or from an API
handler) keep the default `linkInParent`, and pass `atEventId` to fork at an
earlier point. [`examples/forked-review.ts`](../examples/forked-review.ts)
forks a reviewer at the parent's first answer.

A child's spending is not counted in its parent's budget
([GUARDS.md](GUARDS.md#scope)). Returning a child's result to the parent is
covered in
[ORCHESTRATION.md](ORCHESTRATION.md#returning-a-childs-result) and
[MAILBOX.md](MAILBOX.md).

## Turn limit and model-call budget

Two bounds stop a loop that keeps calling the model. They count different
things over different spans.

| Bound                  | Counts                                     | Span                             | Counted in     | Default |
| ---------------------- | ------------------------------------------ | -------------------------------- | -------------- | ------- |
| `maxTurns`             | Turns; a retried model call is one turn    | One loop call; 0 again each time | Process memory | `100`   |
| `budget.maxModelCalls` | `model.call.started` events; every attempt | The session, or the current run  | The journal    | none    |

`maxTurns` bounds one slice of work: how long a single loop call may go on
before it hands control back. A host that calls again after every
`checkpointed` or `limited` outcome gives each loop call the full `maxTurns`,
so it does not bound a run. `budget.maxModelCalls` with `scope: "run"` is the
bound for "this run may call the model at most N times, however many loop
calls and crashes that takes". When both are reached at the same turn
boundary, the turn limit is reported. [GUARDS.md](GUARDS.md#budget) describes
the budget.

## What stays with the host

- Calling the provider: the HTTP request, authentication, and which errors
  are worth a retry.
- The tools, their input validation, and making their effects safe to repeat.
- When to call the loop again after each outcome, and whether to at all.
- Establishing the result of an interrupted tool call (`reconcileAction`).
- Deadlines. The loop has no clock; use `signal`, `shouldCheckpoint`, and
  your retry hook.
- Which tool may finish a run, where the final answer is stored, and how
  often a cut-off model gets another turn.
- Writing compaction summaries, approving tool calls, and pricing model
  calls. [SCOPE.md](SCOPE.md) lists everything the kernel leaves out.
