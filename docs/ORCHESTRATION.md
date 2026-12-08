# Orchestration

The kernel keeps two kinds of state apart. The journal says what the agent did
and must not be lost. The queue says where and when work runs and can be
replaced. Because they are separate, the same agent code runs:

- inside one CLI process;
- as a manager and a pool of local workers;
- across processes or machines;
- behind a stateless API and a managed queue;
- in serverless functions that stop before a deadline and continue later.

You do not need any of this to run an agent in one process: `runAgentLoop()`
works without a queue ([LOOP.md](LOOP.md)). Add a queue when work has to
outlive the process that accepted it, or when several workers share it.

| Kind of state | Examples                                                    | Port           |
| ------------- | ----------------------------------------------------------- | -------------- |
| Journal       | Messages, model responses, receipts, outcomes               | `JournalStore` |
| Queue         | Delivery attempts, queue leases, retries, dead-letter state | `WorkQueue`    |

Keep each fact in one of the two. A queue adapter owns its delivery counters
and its dead-letter queue; do not copy them into the journal. You can replace
the queue without touching any journal, and rebuild every derived view without
running a tool again.

## Work items

A `WorkItem` is a small, immutable reference to work: which session, what kind
of work, and what a worker needs in order to take it.

| Field                                                 | Meaning                                                |
| ----------------------------------------------------- | ------------------------------------------------------ |
| `id`                                                  | The work ID. Enqueuing the same item twice is one item |
| `sessionId`                                           | The session the work belongs to                        |
| `kind`                                                | Selects the handler, for example `agent.run`           |
| `createdAt`                                           | ISO timestamp                                          |
| `requiredCapabilities`                                | A worker must advertise all of these to claim the item |
| `policy`                                              | `maxAttempts` and `maxContinuations`                   |
| `payload`                                             | Optional JSON for the handler                          |
| `priority`, `notBefore`, `idempotencyKey`, `metadata` | Optional                                               |

`createSessionRunWork(session)` builds the item for running a session. Its
work ID is `session:<session ID>:run`, its kind is `agent.run`, its required
capability is `agent`, and its `createdAt` is the session's. Because all of
these come from the session descriptor, building and enqueuing the item again
after a crash produces the same item. The default policy,
`DEFAULT_AGENT_WORK_POLICY`, allows 3 attempts and 12 continuations.

The two counters in the policy mean different things:

- An **attempt** repeats the same segment of work after a worker crashed or
  the handler failed.
- A **continuation** starts the next segment after a checkpoint, for example
  when a serverless function stopped before its deadline. Each continuation
  starts with a fresh attempt count.

Keeping them apart means a long run that checkpoints many times does not look
like a failing one, and the retry limit does not cap the length of a run.

Put IDs and references in the payload: a config ID, artifact references,
routing data. Leave out credentials, prompts, cookies and journal contents. A
worker loads what it needs from storage after it claims the item.

A work item that reached `completed` stays completed. Enqueuing the same ID
again returns the existing record, so a follow-up run of the same session
needs a new work ID (`createSessionRunWork(session, { workId })`).

## The worker host

`WorkerHost` claims one work item, calls your handler for its kind, and
reports the handler's answer to the queue. This worker runs agent sessions and
contains everything the following sections explain:

```ts
import {
  ExecutionLeaseConflictError,
  JournalConflictError,
  WorkerHost,
  bindExecutionLease,
  runAgentLoop,
  type ActionExecutor,
  type FencedJournalStore,
  type ModelInvoker,
  type SessionManager,
  type WorkQueue,
  type WorkResolution,
} from "@sagapranav/harness-kernel";

export interface AgentWorkerParts {
  queue: WorkQueue;
  journal: FencedJournalStore;
  sessions: SessionManager;
  model: ModelInvoker;
  actions: ActionExecutor;
  /** Milliseconds until this process must stop, from a monotonic clock. */
  msRemaining(): number;
}

export function agentWorker(
  workerId: string,
  parts: AgentWorkerParts,
): WorkerHost {
  const { queue, journal, sessions, model, actions } = parts;
  return new WorkerHost({
    queue,
    workerId,
    capabilities: ["agent"],
    visibilityTimeoutMs: 60_000,
    handlers: {
      "agent.run": {
        async handle(item, context): Promise<WorkResolution> {
          const session = await sessions.catalog.getSession(item.sessionId);
          const config =
            session === null
              ? null
              : await sessions.catalog.getConfig(session.configId);
          if (config === null) {
            return {
              status: "failed",
              message: "unknown session or config",
              retryable: false,
            };
          }
          const acquired = await journal.acquireExecutionLease({
            sessionId: item.sessionId,
            ownerId: workerId,
            durationMs: 60_000,
          });
          if (acquired === null) {
            return {
              status: "failed",
              message: "another worker is writing this session",
              retryable: true,
            };
          }
          let lease = acquired;
          try {
            const outcome = await runAgentLoop({
              sessionId: item.sessionId,
              config,
              journal: bindExecutionLease(journal, lease),
              model,
              actions,
              project: () => sessions.project(item.sessionId),
              beforeTurn: async () => {
                await context.heartbeat();
                lease = await journal.renewExecutionLease(lease, 60_000);
              },
              shouldCheckpoint: () =>
                parts.msRemaining() < 120_000 ? "deadline approaching" : null,
            });
            if (outcome.status === "completed") {
              return { status: "completed", result: outcome };
            }
            if (outcome.status === "checkpointed") {
              if (outcome.reason === "deadline approaching") {
                return { status: "checkpointed", reason: outcome.reason };
              }
              // Any other checkpoint waits on something: see the table below.
              return { status: "completed", result: outcome };
            }
            if (outcome.status === "cancelled") return { status: "cancelled" };
            return {
              status: "failed",
              message: `loop call ended ${outcome.status}`,
              retryable: false,
              details: outcome,
            };
          } catch (error) {
            if (
              error instanceof JournalConflictError ||
              error instanceof ExecutionLeaseConflictError
            ) {
              return {
                status: "failed",
                message: "lost ownership of the session",
                retryable: true,
              };
            }
            throw error;
          } finally {
            // A lease that already expired has nothing left to release.
            await journal.releaseExecutionLease(lease).catch(() => undefined);
          }
        },
      },
    },
  });
}
```

`runOne()` handles at most one delivery and resolves to one of three results:

| `status`     | Meaning                                                                           |
| ------------ | --------------------------------------------------------------------------------- |
| `idle`       | Nothing this worker can claim is ready                                            |
| `processed`  | The handler's answer was recorded. `resolution` and the queue `record` are set    |
| `lease_lost` | The queue lease expired or moved to another worker before the answer was recorded |

After `lease_lost` the queue delivers the item again. Everything the handler
wrote to the journal is kept, and the next delivery resumes from it. Log this
result and carry on. A handler that throws is recorded as a retryable failure,
with `resolution: "threw"`.

Polling and concurrency belong to your host. A CLI calls `runOne()` until it
returns `idle`; a daemon polls with a fixed number of concurrent calls; a
serverless function calls it once per queue event. Bound the concurrency by
what the tools, the model's rate limits and memory can take.

Workers advertise capabilities, and an item goes only to a worker that has all
the capabilities it requires. That is how a browser task reaches a machine
with a browser and a coding task reaches a sandbox pool.

## Queue leases and journal leases

A **queue lease** is the claim a worker holds on a work item until its
visibility timeout. It stops the queue from handing the item to a second
worker. `context.heartbeat()` extends it. Each delivery of an item carries a
higher number than the one before, so the queue rejects an answer that
arrives from an earlier delivery.

A queue lease alone is not enough. When it expires, the queue gives the item
to another worker, and nothing proves the first worker has stopped: a network
partition or a long pause can leave it alive and about to write. Two workers
would then append to one journal.

A **journal lease** closes that gap. `FencedJournalStore` extends
`JournalStore` with `acquireExecutionLease`, `renewExecutionLease`,
`releaseExecutionLease` and `appendFenced`. Each lease carries a
**fencing token**, a number that grows with every new lease on the session.
`bindExecutionLease(journal, lease)` returns a `JournalStore` whose every
append goes through `appendFenced`, and that is the journal you pass to the
loop. An append from a worker whose lease expired or was replaced throws
`ExecutionLeaseConflictError`.

An adapter must check the token in the same transaction as the append. Asking
"is my lease valid?" and then appending in a second step leaves a window in
which the old worker can write.

The loop adds a second, independent check. Every append it makes is
conditional on the head it last saw ([STORAGE.md](STORAGE.md#the-journal)). If
another writer added an event, the loop's next append throws
`JournalConflictError` and the loop writes nothing more, including its
outcome. Treat both errors as lost ownership and return a retryable failure,
as the worker above does. The journal stays linear, and the next delivery
resumes from it.

Renew both leases in `beforeTurn`, so a turn never starts on a lease about to
expire. Measure the remaining time with a monotonic clock. The clock in
`RuntimeServices` produces timestamps for events and is not meant for
deadlines.

## Continuation and resume

The loop appends every model response and every receipt before the next turn
can use it, so a session can stop after any turn and be picked up by another
process. A worker with a deadline does this:

1. `shouldCheckpoint` returns a reason when the safety margin is reached.
2. Before it starts the next turn, the loop returns a `checkpointed` outcome
   with that reason.
3. The handler returns a `checkpointed` resolution.
4. The queue makes the item ready again as a **continuation**: it adds one to
   the continuation count and resets the attempt count.
5. Another worker claims it and calls `runAgentLoop()` with the same session
   ID. The loop reads the journal and carries on.

Once the continuation count has reached `maxContinuations`, the next
checkpoint moves the item to the dead-letter state instead. A `checkpointed`
resolution can carry `notBefore` to delay the continuation, and
`checkpointEventId` to record the journal event it stopped at.

Continue only the checkpoints that more work can finish. A checkpoint that
waits for an approval or for an action to be reconciled returns the same
outcome on every continuation until someone supplies the answer, and each one
uses up continuation count. What the loop repairs by itself when it starts
(tool calls that never ran, a lost model response, a lost outcome) is in
[Resuming](LOOP.md#resuming).

## From loop outcome to queue

Your handler decides how each loop outcome maps to a queue resolution, because
only your host knows which failures are safe to retry. This mapping follows
from what the queue can do:

| Loop outcome                                               | Handler returns                | The queue then                                      |
| ---------------------------------------------------------- | ------------------------------ | --------------------------------------------------- |
| `completed`                                                | `completed`                    | Marks the item `completed`                          |
| `checkpointed`, with your `shouldCheckpoint` reason        | `checkpointed`                 | Requeues it as a continuation                       |
| `checkpointed`, `awaiting: "authorization"`                | `completed`, outcome as result | Ends the item; see below                            |
| `checkpointed`, an action needs reconciliation             | `completed`, outcome as result | Ends the item; see below                            |
| `checkpointed`, any other reason                           | Your decision                  | See [Outcomes](LOOP.md#outcomes) for each reason    |
| `limited` by `maxTurns`, used as a slice on purpose        | `checkpointed`                 | Requeues it as a continuation                       |
| `limited` with a budget `kind`                             | `failed`, `retryable: false`   | Marks the item `failed`                             |
| `limited`, `kind` `malformed_tool_calls` or `output_limit` | `failed`, `retryable: false`   | Marks the item `failed`                             |
| `failed`, the model or network failed for now              | `failed`, `retryable: true`    | Requeues it, or dead-letters it after `maxAttempts` |
| `failed`, a refusal or an invalid task                     | `failed`, `retryable: false`   | Marks the item `failed`                             |
| `cancelled`                                                | `cancelled`                    | Marks the item `cancelled`                          |
| The loop throws a conflict error                           | `failed`, `retryable: true`    | Requeues it; the next delivery resumes              |

For the two waiting rows, the session is not finished but this work item has
nothing more to do. The queue has no paused state: a `checkpointed`
resolution makes the item ready again at once and uses up one continuation
each time, and a completed item is not reopened. So end the item, with the
outcome as its result, and dispatch the session again under a new work ID
when the answer exists:

```ts
// Fragment: assumes `dispatcher`, `session`, and `outcome`, the loop outcome the
// first work item completed with (`awaiting: "authorization"`).
const [held] = outcome.heldCalls ?? [];
if (held !== undefined) {
  // Derived from the request, so dispatching twice is one work item.
  await dispatcher.dispatch(session.id, {
    workId: `session:${session.id}:after:${held.requestEventId}`,
  });
}
```

Dispatch once the approval is stored where the gate will find it, under each
held call's `idempotencyKey`
([After an authorization checkpoint](GUARDS.md#after-an-authorization-checkpoint)).
For a reconciliation, give the loop a `reconcileAction` hook, or append the
result with `appendActionReconciliation()` before the next loop call
([Resuming](LOOP.md#resuming)).

A model call that fails for a moment can also be retried inside the delivery
with the `modelRetryDelayMs` loop option, which uses no queue attempt.

## Action idempotency under at-least-once delivery

A queue delivers each item at least once, and a worker can perform an action
in the outside world and die before the receipt is journaled. The next
delivery cannot tell from the journal whether the action happened.

For any action with consequences, the executor must pass
`invocation.idempotencyKey` to the outside system, keep the operation ID that
system returns, and check the expected result after an ambiguous failure.
When it cannot tell, it returns a receipt with the status `pending` or
`unknown`, and the loop checkpoints instead of guessing.

The journal lease protects the journal. Idempotency keys and result checks
protect everything outside it. A deployment with more than one worker needs
both.

## Dispatching a child session to a worker

A manager is an ordinary session with a tool that starts child sessions (the
sub-agent pattern). The tool's executor forks a child and enqueues work for
it with `SessionWorkDispatcher`:

```ts
// Fragment: assumes sessions, queue, journal and childConfig from your host, and invocation from ActionExecutor.execute.
const dispatcher = new SessionWorkDispatcher(sessions, queue);

const { session: child } = await dispatcher.forkAndDispatch(
  invocation.sessionId,
  childConfig,
  {
    id: `child_${invocation.idempotencyKey}`,
    purpose: "Collect evidence from the account portal",
    linkInParent: false,
  },
  { requiredCapabilities: ["agent", "browser"] },
);
await journal.append(
  child.id,
  userMessage("Task: collect evidence from the account portal."),
);
```

This is the spawn recipe of
[Spawning a child from a tool call](LOOP.md#spawning-a-child-from-a-tool-call)
with the child's loop call moved to a worker:

- **`linkInParent: false`** is required here, because the executor runs
  during the parent's own loop call and that loop is the only writer of the
  parent's journal. Forking from outside a loop call (an API handler, a
  workflow step) keeps the default, which records `child.started` in the
  parent's journal.
- **A child ID from the idempotency key** makes the call repeatable. When a
  session with that ID already exists, `forkAndDispatch()` reuses it, writes
  any start event a crash left missing, and enqueues the same work item. A
  fresh ID on every retry would start a second child.
- **The task is the child's first message.** The fork point is inside the
  parent's turn, so the child does not inherit the assistant message that
  asked for it ([What a child inherits](LOOP.md#what-a-child-inherits)).
- **The child's config** names its own provider and model, independent of the
  parent's.

The worker that runs the child must pass
`project: () => sessions.project(child.id)` to the loop, or the child's model
sees none of the parent's messages: see
[Running a child session](LOOP.md#running-a-child-session).

Creating a session and enqueuing its work are two writes to two systems, and
a crash can fall between them. `dispatcher.dispatch(sessionId)` is safe to
repeat because the work ID comes from the session ID. A local CLI simply
calls it again. A database-backed API writes an outbox row in the same
transaction as the session and lets a relay enqueue from it. A workflow
engine retries only the enqueue step.

## Returning a child's result

There are three ways to bring a child's result to its parent. Which one is
right depends on whether a loop call is running on the parent.

| Way                              | Use it when                                           | What the parent's journal gets         |
| -------------------------------- | ----------------------------------------------------- | -------------------------------------- |
| The tool result                  | The parent should wait for the child within the turn  | The receipt of the spawn tool call     |
| `sessions.completeChild()`       | No loop call is running on the parent                 | A `child.completed` event              |
| A `child_result` mailbox message | The parent may be running, or the sender is elsewhere | A `child.completed` event, on delivery |

**The tool result.** The executor runs the child to its outcome and returns
the conclusion as the receipt's content. This needs no queue.

**`completeChild()`** appends `child.completed` to the parent's journal
directly, with a conditional append. Use it only when the parent is idle. If a
loop call is running on the parent, this append makes that loop's next append
throw `JournalConflictError`.

**The mailbox.** The child's worker sends the result as a mailbox message, and
the parent's own loop appends it between turns, so there is one writer. This
is the way to use when children finish while the parent works. See
[MAILBOX.md](MAILBOX.md).

In the second and third ways the parent's model sees one message with the
child's conclusion and its evidence references. It does not see the child's
messages. [`examples/manager-workers.ts`](../examples/manager-workers.ts) runs
a manager and two workers end to end.

## Deployment compositions

The same handler runs in each of these. Only the adapters and the code that
calls `runOne()` change.

| Composition           | Queue                           | Journal and storage                              | Who calls `runOne()`              |
| --------------------- | ------------------------------- | ------------------------------------------------ | --------------------------------- |
| One CLI, one process  | `MemoryWorkQueue`               | `createMemoryStorage()` or a file bundle         | The CLI, until the queue is empty |
| Durable local CLI     | Your SQLite queue adapter       | Your SQLite adapters; file artifacts             | Local worker processes            |
| Multi-machine service | A managed or database queue     | Transactional `FencedJournalStore`; object store | Worker pools, one per capability  |
| Serverless workers    | A queue that triggers functions | The same as multi-machine                        | One call per function invocation  |
| Workflow engine       | Any                             | Any                                              | A workflow step                   |

The library ships the memory queue and the memory journal lease. Every other
queue or lease adapter is yours to write and qualify. In the multi-machine and
serverless rows a worker can be killed after any append, so nothing needed for
recovery may live only in process memory, and a serverless handler should
checkpoint with a safety margin before its deadline. A workflow engine owns
the order of steps and their dependencies; a step enqueues child sessions and
waits for the queue state or for `child.completed` events.

## Qualifying an adapter

The memory adapters are references for the contract, not production
components. Run the same checks against your own adapters:

```ts
import {
  MemoryFencedJournalStore,
  MemoryWorkQueue,
  assertOrchestrationConformance,
  checkOrchestration,
} from "@sagapranav/harness-kernel";

const report = await checkOrchestration({
  adapter: "memory",
  queue: new MemoryWorkQueue(),
  // The FencedJournalStore itself, not a bindExecutionLease() view.
  journal: new MemoryFencedJournalStore(),
});
assertOrchestrationConformance(report);
```

The checks cover idempotent enqueue, routing by capability, exclusive claims,
retries and dead-lettering, bounded continuations, exclusive journal leases,
rejection of an old owner's append, conditional fenced appends, and rejection
after a lease expires. The expiry check needs a clock that advances, so it
fails with a clear message under a frozen test clock. Pass `mailbox` to check
a `MailboxStore` in the same report. The checks write records: run them in an
isolated namespace. Run `checkHarnessStorage()` for the storage bundle as well
([STORAGE.md](STORAGE.md#conformance-checks)).

A managed queue may lack one of the operations the port needs, such as a
lookup by work ID or an atomic checkpoint. Such an adapter can pair the queue
with a table of work records. Delivery can happen twice with such a pair; the
stable work ID, the journal lease and action idempotency are what make that
harmless.

## What stays with the host

- The choice of queue, database, cloud and model provider.
- Polling, concurrency and scaling of workers.
- Workflow order and dependencies between steps.
- Credentials and how workers obtain them.
- Browsers, sandboxes and other tool resources, including their cleanup
  between sessions. They sit behind your `ActionExecutor`.
- Deciding which failures are retried.

The full list of what the kernel leaves out is in [SCOPE.md](SCOPE.md).
