# Concepts

This page is the mental model of Harness Kernel: what the pieces are, in the
order you meet them, then a [glossary](#glossary) and the
[invariants](#invariants). Every other guide uses these words with these
meanings.

## The smallest true picture

A **session** is one agent conversation. Each session has a **journal**: an
append-only list of events. One call of `runAgentLoop()` reads the journal,
calls the model, runs the tools the model asked for, appends an event for
each thing that happened, and returns an **outcome**. Everything else (what
the model sees next, token and cost totals, a transcript page) is computed
from the journal and can be thrown away and computed again.

```text
              your host
   ModelInvoker        ActionExecutor
        ▲                    ▲
        │ context            │ tool calls
        │                    │
   runAgentLoop({ sessionId, config, journal, model, actions }) ──► outcome
        │                    ▲
        │ append             │ read
        ▼                    │
   journal: one append-only list of events per session
        │
        └──► computed when asked for: context, telemetry, viewer, export
```

You write the two boxes at the top. The kernel never sends a request to a
model and ships no tools.

## Sessions and configs

`SessionManager.create(config)` makes a session: it stores the config in the
session catalog, writes a `SessionDescriptor` that names it (`configId`), and
appends `session.started` as the journal's first event.

A config (`ImmutableRunConfig`) holds the provider and model names, the
system prompt, the tool definitions, and the generation settings, under an
`id` and a `version`. It is never edited. The provider name is a label: it
is recorded on every model call and selects how token counts are read, and
the kernel calls nothing with it.

You pass the config to `create()` and again to `runAgentLoop()` because the
two use it differently. The catalog copy records what the session started
with, for a viewer or an export to look up. The loop uses the config it is
passed for the model calls of that loop call and never reads the catalog.
The two may differ: to change the prompt, the tools, or the model in the
middle of a session, pass a new config to the next loop call. Every
`model.call.started` event records the config `id` and `version` it ran
under, and the `markConfigChanges` option marks the first call under a new
one ([TELEMETRY.md](TELEMETRY.md)). A catalog stores a config once under
its `id` and rejects a config that differs in any field, `createdAt`
included. Write a config as a constant, and give a changed config a new `id`
([STORAGE.md](STORAGE.md#the-session-catalog)).

## The journal and events

An **event** is one entry in a journal. Every event has the same envelope
(`id`, `sessionId`, `sequence`, `parentId`, `timestamp`, `category`, `type`,
`version`, `turnId`, `affectsContext`) around a `data` object. `parentId` is
the ID of the event before it, so a journal is one chain with one latest
event, the **head**.

Once written, an event is never edited or deleted. An append can name the
head it expects (`expectedHeadId`); if the journal has moved on, the store
rejects the append with `JournalConflictError`. The loop appends this way
every time, so two writers cannot mix their events into one transcript.

`affectsContext` says whether an event can contribute a message to what the
model sees. Such an event is called context-visible. User messages, model
replies, and tool results are; telemetry, receipts, and lifecycle events are
not. [EVENTS.md](EVENTS.md) lists every event type and its data.

## Turns, loop calls, runs and outcomes

A **turn** is one model call and the tool calls it asked for. A **loop
call** is one call of `runAgentLoop()`; it takes turns until the model
answers without asking for a tool, or until something stops it. It then
appends a `run.completed` event carrying the outcome and returns that
outcome. `run.completed` is written at the end of every loop call, whatever
the outcome.

| Outcome        | Meaning                                                                    | What the host does next                                      |
| -------------- | -------------------------------------------------------------------------- | ------------------------------------------------------------ |
| `completed`    | The model gave a final answer                                              | Read it from the journal; append a user message to go on     |
| `checkpointed` | Stopped at a safe point with work left; `reason` says why                  | Supply what is missing (see below), then call the loop again |
| `failed`       | A model call threw, a reply was unusable or refused, or a host hook failed | Read `error`, fix the cause, call the loop again             |
| `cancelled`    | The `signal` you passed was aborted, or a reply came back marked `aborted` | Call the loop again when you want to continue                |
| `limited`      | `maxTurns`, a budget bound, or a cut-off bound was reached; `kind` says    | Raise the limit and call the loop again, or stop             |

A **checkpoint** is an outcome, not a stored object. It means the loop
stopped where it is safe to stop and the journal holds everything needed to
go on. The loop checkpoints when a tool call waits for approval, when an
action's result is not known yet, when your `shouldCheckpoint` hook asks it
to, and when the model stopped without finishing (for example at its output
limit).

A **run** is the work from one request to an outcome that is not a
checkpoint, so one run may span several loop calls. This is what budget
`scope: "run"` counts. [LOOP.md](LOOP.md) has every option and the fields
of each outcome.

An abort is seen in two places. The loop reads `signal` before each turn and
returns `cancelled`. During a model call the signal is passed to your
`ModelInvoker`: an invoker that returns a reply with stop reason `aborted`
gets `cancelled`, and one that throws because of the abort gets `failed`,
like any other thrown model call
([MODEL-AND-TOOLS.md](MODEL-AND-TOOLS.md#cancelling-a-model-call)).

## Context and derived views

The **context** is the list of messages the model is sent on a turn. The
loop computes it from the journal at the start of every turn
(`projectContext()`): the messages of context-visible events in order, with
the latest summary standing in for what it covers, and one result per tool
call. The system prompt is not part of it; it stays in the config, and your
`ModelInvoker` puts it in the request.

A **derived view** (a projection, in the code) is anything else computed
from the journal: `telemetryProjection` for token, cost and tool totals,
`evaluationProjection` for verdicts, your own index for a UI.
`foldProjection()` computes one, and a `ProjectionStore` can save the
result so the next fold starts where the last one ended. A saved view is a
cache. Delete it and it is rebuilt from the journal, so a corrupted or
outdated view is never a loss.

## Compaction

Compaction stands a summary in for old messages so a long session fits in
the model's window. The host writes the summary (a `CanonicalMessage`),
usually with a model call of its own; the kernel does not summarize. The
host appends it with
`compactionEvent({ summarizesThroughEventId, summary, evidenceRefs, scope, projectorVersion })`,
which writes a `context.compacted` event. From then on the context is that
summary followed by every later message. The summarized events stay in the
journal.

Append the event between loop calls, and check the boundary first with
`compactionBoundaryError(sessionId, events, boundaryEventId)`. A summary
that ends between a tool call and its result, or past a tool call that is
waiting for approval, would produce a transcript providers reject, so
`projectContext()` ignores such an event. A child session can use
`scope: "including_inherited"` to summarize the parent messages it
inherited as well as its own. [EVENTS.md](EVENTS.md) has the fields.

## Artifacts

An **artifact** is a blob of bytes (a screenshot, a download, a PDF, a raw
provider response) stored outside the journal under its SHA-256 digest. The
event carries a small `ArtifactRef` with the digest, the byte count, and
the media type. Journals stay small and readable, identical bytes are stored
once, and a read can check the bytes against the digest.
[STORAGE.md](STORAGE.md) covers where the bytes live, and
[PROVIDERS.md](PROVIDERS.md) covers sending an image or file to a model.

## Actions and receipts

A **tool call** is what the model asks for. An **action** is the kernel's
record of executing it. Before your `ActionExecutor` runs, the loop appends
`action.started` with an `ActionInvocation`. When the executor returns, the
loop appends `action.completed` with the **receipt** (`ActionReceipt`) and
then a tool-result message for the model. The tool calls of one turn run in
parallel.

A receipt has one of four statuses: `succeeded`, `failed`, `pending`, or
`unknown`. The last two exist because the outside world is not
transactional. If a call to a payment API times out, the charge may still
have gone through, so a timeout is `unknown`, not `failed`. On `pending` or
`unknown` the loop checkpoints instead of guessing. The next loop call asks
your `reconcileAction` hook what really happened and records the final
receipt. The loop never executes a started action a second time. Your
executor has to report the timeout itself: an executor that throws is
recorded as `failed`.

`config.tools` tells the model which tools exist. The loop does not check
tool names or validate inputs against the schemas; your executor must.

## Child sessions and forks

`SessionManager.fork()` creates a **child session** from a parent at one
event. This is how the sub-agent pattern is built. The child has its own
journal and its own config, and a pointer to the fork event in the parent.
No parent event is copied. The event the child is forked at is its **fork
point**. The **inherited context** (the parent's context as it stood at the
fork point) is computed when asked for, by `sessions.project(child.id)`.

A child is often forked in the middle of a parent's turn, by the tool call
that asked for it. At that moment the parent's last assistant message holds
a tool call with no result, and providers reject such a transcript. The
inherited context therefore shows a tool call only with its result: a
message whose open calls the child does not answer is left out, together
with the results its other calls already have, and a message of which the
child answers one call is shown without the others
([LOOP.md](LOOP.md#what-a-child-inherits)). A child that answers nothing
starts from the context the parent's model was last sent, and its task
arrives as the child's own first message.

A loop call on a child sees only the child's own journal unless you pass
`project: () => sessions.project(child.id)`; see
[LOOP.md](LOOP.md#running-a-child-session). The
child's result returns to the parent as one `child.completed` event whose
conclusion the parent's model reads. A child can report `noneFound`: "I
looked and there is nothing", which is a real answer, distinct from an error
and from no answer yet.

## Crashes

Nothing the loop needs is kept in memory between loop calls. If the process
dies, call `runAgentLoop()` again with the same session ID. The loop starts
by reading the journal and repairing whatever the crash interrupted, then
continues. A tool call that had started and has no receipt is the one case
that needs you: the loop asks `reconcileAction`, and checkpoints if you gave
it no such hook. [LOOP.md](LOOP.md#resuming) has the recovery table.

## Hosts, ports and adapters

The **host** is the program that embeds the kernel: your harness. It owns
the model call, the tools, the rules (policy), credentials, and deployment.

A **port** is an interface the kernel defines; an **adapter** is an
implementation of one. Storage is four ports, grouped in a bundle:
`JournalStore`, `ArtifactStore`, `ProjectionStore`, and `SessionCatalog`.
Three more are used only by the optional layers: `WorkQueue`,
`FencedJournalStore`, and `MailboxStore`. The kernel ships a memory adapter
for every port and a filesystem adapter for storage and the mailbox. For a
database or a cloud queue you write an adapter and run the kernel's
conformance checks against it ([STORAGE.md](STORAGE.md),
[ORCHESTRATION.md](ORCHESTRATION.md)).

## The portable core and `/node`

The **portable core** is everything except the `/node` subpath. It uses no
Node built-in, so it runs anywhere with ES2022 and Web Crypto: Node,
browsers, workers, edge runtimes. IDs, the clock, and hashing can be
replaced through `RuntimeServices`. The `/node` subpath holds the filesystem
adapters and the transcript viewer and needs Node.js 20 or newer.

## Glossary

| Term                | Meaning                                                                                                    |
| ------------------- | ---------------------------------------------------------------------------------------------------------- |
| action              | The kernel's record of executing one tool call: an `ActionInvocation`, then an `ActionReceipt`             |
| adapter             | An implementation of a port, for example `JsonlJournalStore` for `JournalStore`                            |
| artifact            | Bytes stored outside the journal under their SHA-256 digest; events carry an `ArtifactRef`                 |
| ATIF                | Agent Trajectory Interchange Format, a JSON format other tools read; `toAtifTrajectory()` writes it        |
| authorization gate  | The `authorizeAction` option: your function answers allow, deny, or ask before each tool call runs         |
| breakpoint          | A marker in a request that tells the provider to cache the prompt up to that point                         |
| budget              | The `budget` option: limits on cost, tokens, actions, and model calls, measured from the journal           |
| canonical message   | `CanonicalMessage`: the kernel's own message format, the same for every provider                           |
| checkpoint          | An outcome meaning "stopped at a safe point; call the loop again to continue". Not a stored object         |
| child session       | A session forked from a parent session at one event, with its own journal                                  |
| compaction          | Standing a summary in for old messages in the context by appending a `context.compacted` event             |
| config              | `ImmutableRunConfig`: provider, model, system prompt, tools, and settings under an `id` and `version`      |
| conformance check   | A function the kernel ships that tests an adapter against its port, such as `checkHarnessStorage()`        |
| context             | The messages the model is sent on a turn, computed from the journal                                        |
| context fingerprint | Hashes of the tools, system prompt, and messages of a model call, recorded to find what changed            |
| context-visible     | Said of an event with `affectsContext: true`: its message can enter the context                            |
| continuation        | A queue segment that follows a checkpoint: the work item is delivered again to go on                       |
| continue message    | The user message the loop appends after an output-limit cut-off under `continueAfterOutputLimit`           |
| cut-off turn        | A turn whose model output stopped early: unparsable tool call arguments or text at the output limit        |
| dead-letter queue   | Where a queue parks a work item that used up its retries or continuations (state `dead_lettered`)          |
| derived view        | Anything computed from the journal that can be deleted and rebuilt. In the code, a projection              |
| envelope            | The fixed fields every event has around its `data`                                                         |
| event               | One entry in a journal                                                                                     |
| evidence            | Artifact references (`evidenceRefs`) on a receipt, result, summary, or verdict that point at its proof     |
| fencing token       | A number that rises each time a lease changes hands and is checked in the same step as the write           |
| fork                | Creating a child session from a parent at one event (`SessionManager.fork()`)                              |
| fork point          | The parent event a child session is forked at; the child inherits the parent's context through it          |
| grant               | An optional string the gate returns with `allow`; the loop copies it to `invocation.authorityGrant`        |
| guards              | The authorization gate and the budget                                                                      |
| head                | The latest event of a journal                                                                              |
| held                | Said of a tool call the gate answered `ask` for: it does not run until a later answer allows it            |
| host                | The program that embeds the kernel: your harness                                                           |
| idempotency key     | `invocation.idempotencyKey`: `<sessionId>:<callId>`, plus `#<n>` for the n-th reuse of a call ID           |
| inherited context   | The parent messages a child session's model is shown, computed by `SessionManager.project()`               |
| journal             | The append-only list of events for one session. The only source of truth                                   |
| journal lease       | One worker's exclusive right to append to a session's journal for a time (`ExecutionLease`)                |
| loop call           | One call of `runAgentLoop()`                                                                               |
| mailbox             | A store sessions send each other messages through; the recipient's loop journals them between turns        |
| model call          | One request to the model                                                                                   |
| outcome             | What a loop call returns: `completed`, `checkpointed`, `failed`, `cancelled`, or `limited`                 |
| placeholder         | The tool result the loop writes for a held call so the transcript stays whole; the answer replaces it      |
| policy              | The host's rules: what is allowed, what things cost, what counts as good. The kernel holds none            |
| port                | An interface the kernel defines and an adapter implements, for example `JournalStore`                      |
| portable core       | Everything except the `/node` subpath; it uses no Node built-in                                            |
| postcondition       | The state a tool call should leave in the outside world, which the host can check afterward                |
| projection          | The code's name for a derived view (`foldProjection()`, `ProjectionDefinition`)                            |
| queue lease         | One worker's temporary claim on a work item (`WorkLease`); it expires unless renewed                       |
| receipt             | An `ActionReceipt`: the recorded result of one action                                                      |
| reconcile           | Find out what an interrupted or `unknown` action really did and record the final receipt                   |
| retry               | A queue delivering a work item again after a failed delivery. Counted apart from continuations             |
| run                 | The work from one request to an outcome that is not a checkpoint; it may span several loop calls           |
| session             | One agent conversation with its own journal                                                                |
| telemetry           | The usage record of one model call (tokens, cost, latency, stop reason) and the totals computed from those |
| tool call           | What the model asks for: a `tool_call` block with an ID, a tool name, and input                            |
| turn                | One model call and the tool calls it asked for                                                             |
| unpriced            | Said of a model call that may have been billed and has no recorded cost. Never counted as zero             |

## Invariants

These rules hold in every version. "Where enforced" names the test file
that pins the rule, or the code or guide that specifies it. Test files are
in `test/`.

| Rule                                                                                            | Why                                                                                              | Where enforced                                       |
| ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ | ---------------------------------------------------- |
| Events are never edited or deleted. A compaction is another event                               | The original record is always there to audit, and every view can be rebuilt from it              | `projection-sessions.test.ts`                        |
| Every event belongs to one journal, and a journal is one chain with one head                    | Sessions relate through data inside an event, and the order of what happened is never ambiguous  | `validateChain()`, `journal-artifacts.test.ts`       |
| Every append the loop makes names the head it expects                                           | A second writer gets a `JournalConflictError`, not two transcripts mixed into one                | `loop-telemetry.test.ts`                             |
| The host appends to a session between loop calls, not during one                                | The loop is the only writer while it runs; mail for a running session goes through its mailbox   | [MAILBOX.md](MAILBOX.md), `mailbox.test.ts`          |
| Unknown event types survive reads                                                               | An older version can read a newer journal: it skips what it does not know and keeps it           | `journal-artifacts.test.ts`, `record.test.ts`        |
| Kernel events change by addition: new types and new optional fields                             | A journal written today must mean the same under every later version                             | [SCOPE.md](SCOPE.md)                                 |
| Configs are immutable. A change is a new config                                                 | You can always see which prompt, tools, and model produced a model call                          | `projection-sessions.test.ts`                        |
| Provider content is converted without being dropped                                             | What the format has no field for is kept as a `provider` block, and the raw reply is retained    | `providers.test.ts`                                  |
| An encoder encodes a block or a cache hint, or throws. Reasoning is the one exception           | Leaving content out sends a false transcript; reasoning another provider wrote cannot be sent    | `providers.test.ts`, `cache.test.ts`                 |
| An encoder never reorders tools or changes its input, and adds nothing without a `cache` option | Requests stay reproducible, and prompt caches depend on a stable prefix                          | `cache.test.ts`                                      |
| Cache figures go through `cacheUsage()`; unknown accounting is `null`                           | Providers disagree on whether input tokens include cached ones, so a guess corrupts the totals   | `cache.test.ts`                                      |
| `action.started` is written before a tool runs, and a started action is never run again         | The effect may already have happened; the host reconciles it from the outside world              | `loop-telemetry.test.ts`                             |
| A timeout is `unknown`, not `failed`                                                            | No answer is not proof of no effect                                                              | [MODEL-AND-TOOLS.md](MODEL-AND-TOOLS.md)             |
| A tool call ID is unique only within the message that issued it                                 | Providers reuse IDs from turn to turn; a fact recorded by call ID belongs to the latest issuance | `loop-guards.test.ts`                                |
| Every tool call has exactly one result in the context, next to its call                         | Providers reject a transcript with a missing, repeated, or separated result                      | `projection-sessions.test.ts`, `loop-guards.test.ts` |
| A summary never ends between a tool call and its result, or past a held call                    | The same pairing rule, applied to compaction                                                     | `projection-sessions.test.ts`                        |
| A child session owns its journal. No parent event is copied                                     | Each journal can be compacted and audited alone; inherited context is computed on demand         | `projection-sessions.test.ts`                        |
| A child's context never holds an inherited tool call without a result                           | A child forked in the middle of a parent's turn still gets a transcript providers accept         | `fork.test.ts`                                       |
| Absence is a value: `noneFound`, `not_evaluated`, a `null` score                                | "Found nothing" and "could not judge" must not look like an error, a failure, or silence         | `record.test.ts`, `mailbox.test.ts`                  |
| A verdict carries its evidence references, even if the list is empty                            | A claim of verification can be checked, or is visibly unsupported                                | `record.test.ts`                                     |
| Derived views are disposable and never the source of truth                                      | Context, telemetry, and indexes are caches rebuilt from the journal and artifacts                | `projection-sessions.test.ts`                        |
| A projection's `version` rises when its state changes shape or meaning                          | Saved views are keyed by version, so an old one is rebuilt instead of extended wrongly           | `foldProjection()` in `src/projection.ts`            |
| Guard events and run-record events never enter the context                                      | They are facts beside the conversation; the model is not shown them                              | `loop-guards.test.ts`, `record.test.ts`              |
| With no guard option set, a loop call journals and returns the same in every version            | Existing sessions gain no event they did not ask for; the scope is below                         | `loop-guards.test.ts`, `default-journal.test.ts`     |
| Hooks fail closed: a gate that throws or answers nonsense ends the loop call `failed`           | A broken check is never read as permission                                                       | `loop-guards.test.ts`                                |
| A hook decides and cannot edit: the gate gets a copy of its input                               | Only the `grant` it returns reaches the journal and the executor                                 | `loop-guards.test.ts`                                |
| Every call of a turn is decided before any call of that turn starts                             | A failing gate leaves nothing half-started                                                       | `loop-guards.test.ts`                                |
| A denied or held tool call never executes, with or without a gate on the next loop call         | Dropping the gate must not turn an unanswered question into a yes                                | `loop-guards.test.ts`                                |
| An allow covers one start and is asked again after a crash. A deny is final                     | Approval for an action that never began may be stale; a refusal stays refused                    | `loop-guards.test.ts`                                |
| Unknown cost is not zero                                                                        | With `maxCostUsd`, an unpriced call fails the run; telemetry counts it as unpriced               | `loop-guards.test.ts`, `cache.test.ts`               |
| Telemetry and the budget agree on cost and on which calls are unpriced                          | Two totals for one journal that disagree cannot both be trusted                                  | `loop-guards.test.ts`                                |
| Limits are measured from the journal, never from memory                                         | A crash, a checkpoint, or a new process must not hand out a fresh allowance                      | `loop-guards.test.ts`, `loop-cutoff.test.ts`         |
| `maxTurns` counts one loop call; `budget.maxModelCalls` counts the journal                      | They answer different questions and are never folded into one                                    | `loop-guards.test.ts`                                |
| An unparsable tool call is never executed or shown to the gate; it gets one error result        | Its arguments are not what the model meant to send                                               | `loop-cutoff.test.ts`                                |
| Cut-off recovery is bounded by a streak read from the journal                                   | A model that keeps overrunning its output limit must not loop forever                            | `loop-cutoff.test.ts`                                |
| A tool ends a run only if every call of its turn succeeded and nothing followed                 | A failed, denied, or unsettled sibling call still needs the model's attention                    | `loop-guards.test.ts`                                |
| A diagnostic never fails a run, and a marker is a field on the event it describes               | A fingerprint that cannot be computed is recorded as such; a crash cannot orphan a marker        | `loop-guards.test.ts`                                |
| Crashes stall a run, never a session                                                            | Every point where the process can die has a defined repair on the next loop call                 | [CRASH-CASES.md](internals/CRASH-CASES.md)           |
| An export invents nothing, counts what it left out, and is never read back as truth             | A field the journal cannot support is omitted; a journal cannot be rebuilt from an export        | `atif.test.ts`                                       |
| Queue delivery is at least once. Retries and continuations are counted apart                    | Handlers must be safe to run again; a long healthy run must not look like a failing one          | `orchestration.test.ts`                              |
| The queue lease and the journal lease are separate                                              | A queue lease stops a stale acknowledgement; only the journal lease stops a stale write          | `orchestration.test.ts`                              |
| A fencing token is checked in the same step as the append                                       | A paused worker that wakes up believing it is in charge is rejected at the write                 | `orchestration.test.ts`, `checkFencedJournalStore()` |
| Mail is acknowledged only after the recipient's journal event commits                           | A crash between the two redelivers the message instead of losing it                              | `mailbox.test.ts`                                    |
| Delivered means journaled, not read or acted on                                                 | The mailbox knows what entered the journal, not what the model did with it                       | [MAILBOX.md](MAILBOX.md)                             |
| A wake-up notification is a hint; pending mail and unfinished work are found by scanning        | A lost notification must not strand a message or a session                                       | [MAILBOX.md](MAILBOX.md), `mailbox.test.ts`          |
| The portable core imports no Node built-in and the package has no runtime dependency            | The same code runs in Node, browsers, workers, and edge runtimes                                 | `storage-runtime.test.ts`                            |
| An adapter declares a `StorageProfile` and passes the conformance checks                        | "Durable" and "distributed" are claims a test can check, not labels                              | `storage-runtime.test.ts`, `orchestration.test.ts`   |
| The kernel holds no policy                                                                      | Rules, prices, judges, and screens differ per host; the kernel takes a hook and records facts    | [SCOPE.md](SCOPE.md)                                 |

Four of these need a sentence more.

**Never edited.** If the process dies while the file adapter is writing a
line, the half-written last line was never an event: the append did not
return. `JsonlJournalStore` ignores a last line that is not whole JSON when
reading and removes it before the next append. Damage anywhere before the
last line makes the read fail loudly ([STORAGE.md](STORAGE.md#the-file-journal)).

**By addition.** The envelope has a `version` field, and every event the
kernel writes has version 1. The kernel does not change what an existing
event or field means; it adds a new event type or a new optional field. The
field is there for a host that must change the data of one of its own event
types.

**Fencing.** When work runs on several machines, one worker at a time may
write to a session. Ownership is a number that rises every time it changes
hands, and the store checks that number in the same step as the write. A
slow or paused worker that comes back still believing it is in charge is
rejected at the append, whatever its own clock says.

**Unchanged journal.** The guard options are `authorizeAction`, `budget`,
`markConfigChanges`, `fingerprintContext`, `completeOnReceipt`,
`recoverMalformedToolCalls` and `continueAfterOutputLimit`. With none of
them set and no `ModelCallError` thrown, a loop call appends the same events
and returns the same outcomes in every version, byte for byte. Pinned
digests of whole journals hold the loop to this, in
`test/loop-guards.test.ts` and `test/default-journal.test.ts`. The rule
covers the default path only. A release may add a field to the events
written under an option that already existed, and says so in the changelog.
A fix to the default path is an exception the changelog names; a loop call
that starts with its signal already aborted is one
([LOOP.md](LOOP.md#cancelling-a-loop-call)).
