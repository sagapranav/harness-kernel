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
   it throws, journal the failure and consult `modelRetryDelayMs`.
6. **Journal the reply.** Validate it, then append `model.call.completed` and
   the assistant message.
7. **No tool calls: end by stop reason.** `end` returns `completed`; the
   others are listed under [Stop reasons](MODEL-AND-TOOLS.md#stop-reasons).
8. **Tool calls: decide and run them.** The authorization gate
   (`authorizeAction`), if set, decides each call first. The calls that may
   run start in parallel: `action.started`, your executor, `action.completed`.
9. **Append the results**: one tool-result message per call, in the order the
   model issued the calls.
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
  createId,
  createMemoryStorage,
  messageEvent,
  nowIso,
  runAgentLoop,
  type ActionExecutor,
  type ImmutableRunConfig,
  type ModelInvoker,
} from "@sagapranav/harness-kernel";

const storage = createMemoryStorage();
const sessions = new SessionManager(storage.journal, storage.sessions);

const config: ImmutableRunConfig = {
  id: "assistant-v1",
  version: 1,
  createdAt: nowIso(),
  provider: { provider: "example", model: "example-model" },
  systemPrompt: "You are a helpful assistant.",
  tools: [],
};

// Stand-in for a provider call: always answers "Hello."
const model: ModelInvoker = {
  async invoke() {
    return {
      message: {
        id: createId("msg"),
        role: "assistant",
        createdAt: nowIso(),
        content: [{ type: "text", text: "Hello." }],
      },
      telemetry: {
        provider: "example",
        model: "example-model",
        latencyMs: 0,
        stopReason: "end",
        usage: { inputTokens: 0, outputTokens: 0 },
      },
    };
  },
};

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
await storage.journal.append(
  session.id,
  messageEvent({
    id: createId("msg"),
    role: "user",
    createdAt: nowIso(),
    content: [{ type: "text", text: "Say hello." }],
  }),
);

const outcome = await runAgentLoop({
  sessionId: session.id,
  config,
  journal: storage.journal,
  model,
  actions,
});
console.log(outcome); // { status: "completed", turns: 1 }
```

`createMemoryStorage()` loses everything when the process exits; for storage
on disk, see [STORAGE.md](STORAGE.md). The loop uses the `config` you pass
and does not read the session catalog, so a later loop call can run the same
session under a different config.

## Options

`AgentLoopOptions` has five required fields. Every other field is optional
and off unless you set it.

| Option                      | Type                                       | Default                    | What it does                                                           | More                                                             |
| --------------------------- | ------------------------------------------ | -------------------------- | ---------------------------------------------------------------------- | ---------------------------------------------------------------- |
| **Required**                |                                            |                            |                                                                        |                                                                  |
| `sessionId`                 | `string`                                   | none                       | The session to move forward                                            | [Resuming](#resuming)                                            |
| `config`                    | `ImmutableRunConfig`                       | none                       | Model, system prompt, tool definitions and settings for this loop call | [Model invoker](MODEL-AND-TOOLS.md#writing-a-model-invoker)      |
| `journal`                   | `JournalStore`                             | none                       | Where events are read and appended                                     | [STORAGE.md](STORAGE.md)                                         |
| `model`                     | `ModelInvoker`                             | none                       | Calls the model                                                        | [Model invoker](MODEL-AND-TOOLS.md#writing-a-model-invoker)      |
| `actions`                   | `ActionExecutor`                           | none                       | Runs tool calls                                                        | [Action executor](MODEL-AND-TOOLS.md#writing-an-action-executor) |
| **Control**                 |                                            |                            |                                                                        |                                                                  |
| `maxTurns`                  | `number`                                   | `100`                      | Most turns this loop call may make; then `limited`                     | [Limits](#turn-limit-and-model-call-budget)                      |
| `signal`                    | `AbortSignal`                              | none                       | Checked before each turn; passed to the invoker and the executor       | [Outcomes](#outcomes)                                            |
| `beforeTurn`                | hook                                       | none                       | Awaited before each turn; renew leases here                            | [Hooks](#hook-signatures)                                        |
| `shouldCheckpoint`          | hook                                       | none                       | Return a reason before a turn to stop with `checkpointed`              | [Hooks](#hook-signatures)                                        |
| `runtime`                   | `RuntimeServices`                          | `defaultRuntime`           | Source of IDs, timestamps and hashes                                   | [STORAGE.md](STORAGE.md)                                         |
| **Context**                 |                                            |                            |                                                                        |                                                                  |
| `project`                   | hook                                       | this journal's own context | Computes the context for each turn                                     | [Child sessions](#running-a-child-session)                       |
| **Model**                   |                                            |                            |                                                                        |                                                                  |
| `modelRetryDelayMs`         | hook                                       | none: no retry             | Decides whether a thrown model call is retried, and after how long     | [Retries](MODEL-AND-TOOLS.md#when-the-invoker-throws)            |
| `onModelStream`             | hook                                       | none                       | Receives incremental model output for display                          | [Streaming](MODEL-AND-TOOLS.md#streaming)                        |
| **Recovery**                |                                            |                            |                                                                        |                                                                  |
| `reconcileAction`           | hook                                       | none: checkpoint           | Establishes the result of a tool call whose result is not known        | [Resuming](#resuming)                                            |
| **Mailbox**                 |                                            |                            |                                                                        |                                                                  |
| `mailbox`                   | `MailboxStore`                             | none                       | Delivers pending messages from other sessions before each turn         | [MAILBOX.md](MAILBOX.md)                                         |
| `maxMailboxMessagesPerTurn` | `number`                                   | `100`                      | Most mailbox messages delivered at one turn boundary                   | [MAILBOX.md](MAILBOX.md)                                         |
| **Guards**                  |                                            |                            |                                                                        |                                                                  |
| `authorizeAction`           | hook                                       | none: every call runs      | Allows, denies or holds each tool call before it starts                | [GUARDS.md](GUARDS.md#authorization-gate)                        |
| `budget`                    | `LoopBudget`                               | none                       | Stops before a model call once cost, tokens, actions or calls run out  | [GUARDS.md](GUARDS.md#budget)                                    |
| **Diagnostics**             |                                            |                            |                                                                        |                                                                  |
| `markConfigChanges`         | `boolean`                                  | `false`                    | Marks the first model call made under a changed config                 | [TELEMETRY.md](TELEMETRY.md)                                     |
| `fingerprintContext`        | `boolean`                                  | `false`                    | Records a hash of each request's tools, system prompt and messages     | [TELEMETRY.md](TELEMETRY.md)                                     |
| **Completion and cut-off**  |                                            |                            |                                                                        |                                                                  |
| `completeOnReceipt`         | `boolean`                                  | `false`                    | Lets a tool result end the run without one more model call             | [Ending a run](MODEL-AND-TOOLS.md#ending-a-run-from-a-tool)      |
| `recoverMalformedToolCalls` | `boolean \| { maxConsecutive? }`           | `false`                    | Answers a tool call with unparsable arguments instead of failing       | [Cut-off](CUTOFF.md#output-that-was-cut-off)                     |
| `continueAfterOutputLimit`  | `boolean \| { maxConsecutive?, message? }` | `false`                    | Asks for the rest of an answer that hit the output limit               | [Cut-off](CUTOFF.md#output-that-was-cut-off)                     |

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

| Status         | Other fields                          | Caused by                                                   | What the host does next                                    |
| -------------- | ------------------------------------- | ----------------------------------------------------------- | ---------------------------------------------------------- |
| `completed`    | `completedByCallIds?`                 | A reply with no tool calls and stop reason `end`, or a tool | Read the answer. For a new request, append a message first |
| `checkpointed` | `reason`, `awaiting?`, `heldCallIds?` | The loop stopped at a safe point with work left             | Call again once the cause is dealt with (table below)      |
| `failed`       | `error`                               | A model call, a reply, a guard hook or a cost bound failed  | Read `error`, fix the cause, call again                    |
| `cancelled`    | none                                  | `signal` was aborted, or the model stopped with `aborted`   | Stop. Call again later to continue                         |
| `limited`      | `limit`, `kind?`                      | A bound was reached                                         | Depends on `kind` (second table below)                     |

`completedByCallIds` is present only when a tool ended the run
([Ending a run from a tool](MODEL-AND-TOOLS.md#ending-a-run-from-a-tool)). `failed` covers a
model call that threw and was not retried, a reply that broke the protocol, a
stop reason of `error` or `content_filter`, an `authorizeAction` hook that
threw or returned an invalid decision, and a cost bound that met a call it
could not price. A failure is not sticky: the next loop call starts from the
journal and tries again.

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
`awaiting: "authorization"` and `heldCallIds`. If the same turn also has a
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

**What is journaled.** Each loop call that returns appends one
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

**A loop call on a completed session makes a model call.** There is no
"nothing to do" outcome. If the last event is `run.completed` with
`data.outcome.status === "completed"` and you have appended nothing, do not
call the loop.

The options described below add their own repair rules, and so do the gate
and the budget. [internals/CRASH-CASES.md](internals/CRASH-CASES.md) lists
every case with the test that pins it.

## Running a child session

A child session is forked from a parent at one event. It has its own journal,
and no parent events are copied into it. **The loop computes context from the
child's own journal only.** For the model to see what the parent saw up to
the fork point, pass `project`:

```ts
// Fragment: assumes `storage`, `sessions`, `config`, `model` and `actions` from the
// first snippet, and `parent`, a session that has finished a loop call.
const child = await sessions.fork(parent.id, config, {
  purpose: "Check the answer independently",
});
await storage.journal.append(
  child.id,
  messageEvent({
    id: createId("msg"),
    role: "user",
    createdAt: nowIso(),
    content: [{ type: "text", text: "Verify the answer above." }],
  }),
);

const outcome = await runAgentLoop({
  sessionId: child.id,
  config,
  journal: storage.journal,
  model,
  actions,
  project: () => sessions.project(child.id), // parent context, then the child's
});
```

`sessions.project(child.id)` returns the parent's context as of the fork
point, followed by the child's own messages. Without `project` the loop call
runs, and the model sees only the one message appended above. Pass `project`
on every loop call for the child, including resumes.

`sessions.fork(parentId, config, options)` takes:

| Option         | Default                 | Meaning                                                                      |
| -------------- | ----------------------- | ---------------------------------------------------------------------------- |
| `id`           | a generated ID          | The child's session ID. A stable ID makes a retried fork find the same child |
| `purpose`      | none                    | Free text stored on the child's descriptor                                   |
| `metadata`     | none                    | Host data stored on the child's descriptor                                   |
| `atEventId`    | the parent's last event | The fork point: the child inherits the parent's context through this event   |
| `linkInParent` | `true`                  | Whether to append `child.started` to the parent's journal                    |

Any event of the parent's journal can be the fork point. The kernel checks
only that the event exists, not that the transcript is whole there. Fork
where every tool call has its result: at a `run.completed` event, at a user
message, or after the last tool result of a turn.

Forking inside a tool executor, while the parent's own loop call is running,
needs two options:

- `linkInParent: false`. The loop is the only writer of the parent's journal
  during a loop call. A `child.started` append from the executor would make
  the loop's next append fail with `JournalConflictError`.
- `atEventId`. The parent's last event at that moment is inside the running
  turn, so by default the child would inherit an assistant message whose
  tool call has no result, which providers reject. Fork before the turn:

```ts
// Fragment: inside the parent's ActionExecutor. Assumes `journal`, `sessions`,
// `childConfig` and the `invocation` the executor received.
const events = await journal.read(invocation.sessionId);
const firstOfTurn = events.findIndex(
  (event) => event.turnId === invocation.turnId,
);
const child = await sessions.fork(invocation.sessionId, childConfig, {
  id: `child_${invocation.call.id}`,
  atEventId: events[firstOfTurn - 1]?.id, // the last event before this turn
  linkInParent: false,
});
```

A child's spending is not counted in its parent's budget
([GUARDS.md](GUARDS.md#scope)). Dispatching children to workers and returning
their results to the parent are covered in
[ORCHESTRATION.md](ORCHESTRATION.md) and [MAILBOX.md](MAILBOX.md).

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
