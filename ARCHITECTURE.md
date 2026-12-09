# Architecture

Why Harness Kernel is built the way it is. For what the words mean, read
[docs/CONCEPTS.md](docs/CONCEPTS.md) first; for how to call the loop, read
[docs/LOOP.md](docs/LOOP.md).

## Boundary

The kernel defines what is recorded and how it is read back. The host (your
program) supplies three things: a `ModelInvoker` that calls the model, an
`ActionExecutor` that runs tools, and a `JournalStore` that saves events.
`runAgentLoop()` connects them. IDs, the clock, and hashing can be replaced
through `RuntimeServices`.

Work that runs in the background or on several machines adds three more
things, all optional: a `WorkQueue` that delivers work, a `WorkerHost` that
processes one delivery, and two leases that say who owns what. These are
interfaces, not a scheduler or a cloud.

The host owns its models, tools, rules, credentials, user experience, and
deployment. The kernel has no runtime dependency: where it needs something
from outside (storage, a queue, a clock), it defines a small interface.

## State layers

There are four layers of state. The journal and the artifacts it refers to
are the record. Everything in the fourth layer can be deleted.

**Config.** An `ImmutableRunConfig` holds the provider and model names, the
system prompt, the tool definitions, and the generation settings. It is
never edited; a change is a new config. That makes a config behave like
code: it can be versioned, rolled back, and compared in an A/B test, and
every model call records which one it ran under.

**Journal.** Every session owns one append-only chain of events. Each event
has a category: `context` for what the conversation consists of, `trace`
for execution facts such as telemetry and receipts, and `control` for
lifecycle facts. Whether the model sees an event is a separate flag,
`affectsContext`, because category and visibility are different questions.
[docs/EVENTS.md](docs/EVENTS.md) lists every event.

**Artifacts.** Large, binary, repeated, or provider-native payloads go to an
`ArtifactStore`, and events carry SHA-256 references to them. The
filesystem adapter checks digest and byte count on every read, so
corruption fails loudly.

**Derived views.** A derived view (a projection, in the code) is a pure
function of the events: no I/O, no clock. It may be saved for speed, but it
is never the source of truth. The context the model is sent is one such
view, and compaction changes it by adding an event, not by replacing
earlier ones. Telemetry totals and the evaluation summary are others
([docs/TELEMETRY.md](docs/TELEMETRY.md), [docs/RECORD.md](docs/RECORD.md)).
An export is a derived view written for another tool: it is lossy, and a
journal cannot be rebuilt from it ([docs/EXPORT.md](docs/EXPORT.md)).

Keeping one source of truth is the central decision. Anything that looks
wrong in a view is fixed by recomputing it, and anything a later feature
needs to know can be computed from sessions that already exist.

**Where state is kept.** Persistence comes from four ports (`JournalStore`,
`ArtifactStore`, `ProjectionStore`, `SessionCatalog`). The portable core
contains no Node built-in, and the filesystem adapters live behind the
`/node` subpath, so a database, an object store, or a browser can implement
the same ports without any change to events, derived views, or the loop. An
interface alone does not carry the whole guarantee: an adapter must also
pass the kernel's conformance checks, for example that comparing the
expected head and appending are one atomic operation
([docs/STORAGE.md](docs/STORAGE.md)).

## The loop

`runAgentLoop()` knows very little on purpose. One loop call does this
([docs/LOOP.md](docs/LOOP.md) has the detail of each step):

1. Repair what an interrupted loop call left unfinished.
2. Check whether to stop: the turn limit, the abort signal, the host's
   checkpoint hook, the budget.
3. Let the host renew its leases, and take in pending mail.
4. Compute the context.
5. Append `model.call.started` and call the model.
6. Append the telemetry and the assistant message.
7. If the model asked for no tool, end according to its stop reason.
8. Otherwise run the tool calls in parallel, each between an
   `action.started` and an `action.completed` event.
9. Append the tool-result messages, in the order the model asked.
10. Repeat from step 2, or append `run.completed` and return the outcome.

Four properties follow from how those steps are written.

- **Recorded before used.** Every observation is appended before it can
  affect the next model call, so the journal never trails what the model
  has seen.
- **One writer.** Every append names the head the loop last saw. A second
  writer makes the append fail with `JournalConflictError`; the two
  transcripts are never interleaved. This holds without any lease.
- **Nothing in memory.** Budget usage, held tool calls, and cut-off streaks
  are read from the journal, so a crash, a checkpoint, or a new process
  changes nothing. `maxTurns` is the one deliberate exception: it bounds a
  single loop call.
- **Opt-in options.** The gate, the budget, and the other additions do
  nothing until set, and with none set a loop call journals what version
  0.3.1 did ([docs/CONCEPTS.md](docs/CONCEPTS.md#invariants) has the exact
  rule and its exceptions, and
  [docs/internals/INVARIANTS.md](docs/internals/INVARIANTS.md) every rule
  with the test that pins it).
  Each is a host hook or flag plus journaled facts: the loop records what
  was decided and holds no rule of its own.

Streaming does not touch durability. The invoker forwards partial output to
the host's `onModelStream` hook, and the journal records only the complete
reply.

## Two kinds of state: the journal and the queue

The kernel keeps two kinds of state apart. The journal says what the agent
did and must not be lost. The queue says where and when work runs and can
be replaced. Because they are separate, the same agent code runs inside one
process, in a pool of workers, or in serverless functions that stop every
few minutes.

`WorkQueue` delivers each work item at least once, routes it by
capability, and gives the worker a queue lease that expires unless renewed.
A failed delivery is retried. A delivery that ends in a checkpoint is
followed by a continuation: a new delivery that goes on from the journal.
The two are counted apart, so a long healthy session is not mistaken for a
failing one. `WorkerHost` processes one delivery; polling, concurrency, and
process lifecycle stay with the host.

A queue lease stops a stale worker from acknowledging work. It cannot stop
that worker from writing to the session. That is the job of the journal
lease: `FencedJournalStore` hands out a fencing token that rises with each
new owner and is checked in the same step as every append, and
`bindExecutionLease()` presents the fenced store through the ordinary
`JournalStore` interface the loop uses.

`SessionWorkDispatcher` connects a child session to the queue under a
deterministic work ID, so a dispatch that is repeated after a crash is
harmless. Creating a session and enqueuing its work are two separate systems:
a host that needs both or neither uses a transactional outbox.
[docs/ORCHESTRATION.md](docs/ORCHESTRATION.md) has the detail.

Messages between sessions follow the same separation. A sender never
appends to another session's journal, because the recipient's loop may be
running and is that journal's only writer. The sender writes to a
`MailboxStore`; the recipient's own loop appends pending mail to its journal
between turns and only then acknowledges it, so a crash between the two
redelivers the message ([docs/MAILBOX.md](docs/MAILBOX.md)).

## Forks

A child session has its own descriptor, its own config, its own journal,
and a pointer to one event in its parent. No parent event is copied. The
context a child inherits is computed: `SessionManager.project(child.id)`
returns the parent's context as it stood at the fork event, followed by the
child's own messages. A parent tool call that nobody has answered is not
shown, with its message or without it
([docs/LOOP.md](docs/LOOP.md#what-a-child-inherits)), so a child forked in
the middle of a turn gets a transcript providers accept. Because nothing is copied, parent and child can
each be compacted without touching the other.

The loop computes context from the session's own journal, so a loop call on
a child must be given `project: () => sessions.project(child.id)`
([docs/LOOP.md](docs/LOOP.md#running-a-child-session)). A fork made inside a tool executor, while
the parent's own loop call is running, passes `linkInParent: false`: the
loop is the only writer of the parent's journal during the turn, and the
tool's receipt already records the spawn.

The parent receives one `child.completed` event. Its conclusion is visible
to the parent's model, and its evidence and artifact references stay
checkable.

## Effects and reconciliation

Model calls and tool effects cannot be repeated to see what they did. Their
results are recorded, and reading history back never executes anything.

A tool with real consequences should:

- use `invocation.idempotencyKey`, so the system it calls can
  recognize a repeat;
- return an identifier for the external operation;
- return `pending` or `unknown` when it cannot establish that the effect
  happened, for example after a timeout;
- attach evidence that was produced outside the model.

On `pending` or `unknown` the loop checkpoints instead of guessing. The
next loop call asks the host's `reconcileAction` hook to establish the
final receipt from the state of the outside world, and
`appendActionReconciliation()` records the same repair outside the loop.
The journal keeps every receipt; the context keeps the latest result for
each call.

The same reasoning covers a crash around a model call. A reply that never
reached the journal is marked `model.call.interrupted` and the model is
called again. A turn that finished but whose outcome was not written gets
its outcome from the recorded stop reason, with no further model call.
[docs/internals/CRASH-CASES.md](docs/internals/CRASH-CASES.md) lists every
case.

## Extending the protocol

- **Events change by addition.** Add a new namespaced event type or a new
  optional field. Never change what an existing type or field means.
  Readers ignore unknown events and keep them. The envelope's `version`
  field is 1 on every event the kernel writes; it is there for a host that
  must change the data of its own event type incompatibly.
- **Shared meaning only.** Do not add a provider-specific field to
  `CanonicalMessage` unless every provider has the concept. Keep it in a
  `provider` block or an artifact.
- **Encode or throw.** An encoder that cannot express a block or a cache
  hint throws. Leaving it out silently would send the model a false
  transcript. Reasoning written by another provider is the one exception
  ([docs/PROVIDERS.md](docs/PROVIDERS.md#the-encoders-fail-loudly)). Encoders return messages and tool definitions, never whole
  requests, so request-level fields stay with the host.
- **Loop options.** Extend the loop with an optional hook or flag whose
  absence leaves the journal as it was
  ([docs/CONCEPTS.md](docs/CONCEPTS.md#invariants)) and which journals what
  was decided.
- **Derived views.** Raise a projection's `version` when its state changes
  shape or meaning, so saved copies are rebuilt.

[AGENTS.md](AGENTS.md) turns these into steps.

## What is out of scope

[docs/SCOPE.md](docs/SCOPE.md) is the single list of what the kernel leaves
to the host and to other libraries, with the test for where a change
belongs.
