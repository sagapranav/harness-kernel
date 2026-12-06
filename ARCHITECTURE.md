# Architecture

## Boundary

Harness Kernel owns durable semantic contracts. An application owns its models,
tools, policy, credentials, workflow topology, user experience, and deployment.
[docs/SCOPE.md](docs/SCOPE.md) is the test for which side of that line a
change falls on.

The semantic core is organized around five runtime objects:

1. **Policy:** an injected `ModelInvoker`.
2. **Log:** an injected `JournalStore`.
3. **Action surface:** an injected `ActionExecutor`.
4. **Environment:** whatever the action executor operates.
5. **Host services:** injected identity, time, hashing, and storage ports.

Everything else is a transformation around those objects.

For asynchronous or distributed execution, a second plane adds:

6. **Dispatch:** an injected `WorkQueue`.
7. **Worker boundary:** a bounded `WorkerHost`.
8. **Ownership:** a queue visibility lease plus a journal fencing lease.

These are execution contracts, not a prescribed scheduler or cloud.

## State layers

### Immutable run config

An `ImmutableRunConfig` identifies the worker, prompt, tool definitions, and
generation settings for a session. It is code-like state: versionable,
rollbackable, and suitable for A/B evaluation.

### Raw journal

Every session owns one append-only causal chain. Events distinguish:

- `context`: observations that may influence a future policy call;
- `trace`: telemetry and execution facts;
- `control`: lifecycle and orchestration facts.

`affectsContext` is explicit because category and model visibility are separate
concerns.

Two groups of events are not part of the conversation and are never
context-visible. The loop's opt-in guards journal what a host hook decided or
what the loop measured: `authorization.decided`, `authorization.requested`,
and `budget.exceeded`, plus optional fields on `model.call.started` for a
changed config and a context fingerprint. The run record is appended by the
host, between runs, to say what a run started from, what it changed, and what
was thought of it: `environment.recorded`, `workspace.changed`,
`feedback.recorded`, and `evaluation.recorded`. Both are facts beside the
transcript; neither changes what the model sees. See
[docs/EVENTS.md](docs/EVENTS.md).

### Artifacts

Large, binary, repeated, or provider-native payloads belong in an
`ArtifactStore`. Events carry immutable SHA-256 references.
Filesystem reads re-check digest and byte count so corruption fails loudly.

### Projections

A projection is a pure fold over raw events. It may be materialized for speed,
but it is never authoritative. Version every projection whose semantics can
change.

The model-facing context is one projection. Compaction changes that projection
by adding a `context.compacted` event; it does not replace earlier events.

The built-in cold projections follow the same rule. `telemetryProjection`
folds usage, actions, outcomes, and prompt-cache health; because providers
disagree on whether an input-token count includes cached tokens, its cache
figures go through one accounting helper and leave out a call whose
accounting is unknown rather than guess
([docs/CACHING.md](docs/CACHING.md)). Its `costUsd` sums the costs that were
journaled, `unpricedModelCalls` counts the calls that may have been billed
and have no journaled cost, and `thrownModelCalls` counts the invocations
that threw; these are the loop budget's own definitions, so the two agree.
`evaluationProjection` folds feedback and verdicts, and keeps "not
evaluated" distinct from "failed" ([docs/RECORD.md](docs/RECORD.md)).

An export is a projection for another tool. `toAtifTrajectory()` writes one
session as an ATIF trajectory. It is lossy by design, omits what the journal
cannot support, and counts what it left out; a journal cannot be rebuilt from
it ([docs/EXPORT.md](docs/EXPORT.md)).

## Runtime and storage boundary

Portable modules contain no Node built-ins. Identity, timestamps, and SHA-256
hashing come from `RuntimeServices`. Persistence comes from four capability
ports: `JournalStore`, `ArtifactStore`, `ProjectionStore`, and
`SessionCatalog`.

The Node filesystem implementations live behind the explicit `/node` package
subpath. Database, object-store, browser, edge, and remote-service adapters can
implement the same ports without changing events, projections, or the loop.

The interface is not the complete guarantee. Adapter implementations must pass
the reusable conformance suite. In particular, journal expected-head comparison
and append are one atomic operation; projection storage remains disposable; and
config/session puts remain immutable.

## Loop

`runAgentLoop()` intentionally knows very little:

1. repair crash boundaries left by an interrupted run;
2. project context;
3. append `model.call.started`;
4. invoke the model;
5. append telemetry and the canonical assistant message;
6. execute tool calls concurrently;
7. append completion-order receipts;
8. append source-order tool-result messages;
9. repeat or return a data-shaped outcome.

Four opt-in guards attach to those steps. Each is a host hook or flag plus
journaled facts, and with none set the sequence above is unchanged, event for
event:

- `budget` is checked at each turn boundary, before step 2. It measures cost,
  tokens, started actions, and started model calls from the journal and,
  once a bound is reached, appends `budget.exceeded` and returns a `limited`
  outcome. `maxTurns` is the loop's own count of the turns of one
  invocation; the budget's `maxModelCalls` is the bound that survives a
  checkpoint or a crash. Under a cost
  bound, a call whose cost is unknown fails the run instead of counting as
  free. A call lost to a crash and a response the loop rejected are not
  assumed free either: the provider may have billed both.
- `markConfigChanges` adds a `configChange` field to the first
  `model.call.started` of an invocation when the config differs from the one
  the last model call used. The marker and the call are one append, so a
  crash cannot leave one without the other.
- `fingerprintContext` adds a hash of the tools, system prompt, and message
  history to `model.call.started` in step 3, and how it differs from the
  previous call. It is a diagnostic and never fails a run: a context that
  cannot be fingerprinted is journaled with the reason and still gets its
  model call.
- `authorizeAction` is consulted between steps 5 and 6, once per tool call,
  in source order, and for every call of the turn before any of them runs.
  Each decision is journaled. An allowed call executes. A denied call never
  starts; its tool result is an error naming the reason. A held call
  (`ask`) never starts either: the loop records `authorization.requested`,
  gives the call a placeholder result so the transcript stays paired, and
  ends the run `checkpointed`, naming the held calls, until a later
  invocation's gate answers. The context then shows the answer where the
  placeholder stood, so anything appended during the hold does not separate
  a result from its call. Step 1 consults the same gate for calls a crash
  left unstarted. The hook receives a copy of the invocation; it decides and
  cannot edit.

A hook that throws or returns a malformed decision ends the run `failed`. It
is never read as permission. See [docs/GUARDS.md](docs/GUARDS.md).

One more opt-in option changes where step 9 can return. By default only a
model turn without tool calls ends a run. With `completeOnReceipt`, a turn
in which every tool call succeeded and at least one receipt is marked
`completesRun` ends the run `completed` after step 8, without another model
call. Which tool may do that is the executor's decision; the loop only
applies the rule, records the calls in the outcome, and applies the same
rule to the journal during step 1, so a crash between the receipt and
`run.completed` does not cost a model call either. A turn with a failed,
denied, pending, unknown, or held call is never completed this way.

Two opt-in options change what step 5 accepts and what step 9 does with a
response the model did not finish. By default a tool call whose arguments
did not parse makes the whole response a protocol error, and an answer that
stopped at the output limit ends the run `checkpointed`. With
`recoverMalformedToolCalls` the response is journaled as it arrived; in
step 6 the unparsable call is neither authorized nor executed, and in step 8
it gets an error result, so the transcript stays paired and the model can
send the call again. With `continueAfterOutputLimit` the loop appends a
user message asking for the rest and repeats. Both are bounded by a streak
of cut-off turns that is counted from the journal, and step 1 applies the
same rules to a turn a crash interrupted: a journaled unparsable call is
given its result rather than executed. The kernel supplies the mechanism
and a fixed, factual error text; whether to retry and how often is the
host's setting.

Every append the loop makes is an expected-head compare-and-append serialized
behind the head it last observed. A concurrent foreign writer therefore
surfaces as a `JournalConflictError` instead of an interleaved transcript,
independent of any lease machinery.

Policy, approvals, sandboxing, retrieval, and UI broadcasting remain outside
this function. The gate is a place to ask, not a policy: the rules, who may
approve, how a request reaches them, and where the answer is stored are the
host's. The budget is a stop, not a price list. Streaming passes through the
loop without touching durability: the
invoker forwards incremental `ModelStreamEvent`s to the host's
`onModelStream` hook, and the journal records only the complete normalized
response.

`beforeTurn` lets a host renew queue and session leases. `shouldCheckpoint`
lets a bounded runtime stop before its deadline and continue from durable
history in another process. `modelRetryDelayMs` lets a host retry thrown
model invocations with its own backoff; every attempt is journaled.
`reconcileAction` lets a host resolve an interrupted action from its external
postcondition so a crashed session can resume instead of checkpointing
forever.

## Execution plane

`WorkQueue` defines at-least-once work submission, capability routing,
visibility leases, heartbeats, retries, dead-lettering, and bounded
continuations. Queue state is operational state; it is not a replacement for
the semantic journal.

Retries repeat a failed delivery segment. Continuations begin a new segment
after a successful checkpoint. Each has an independent limit.

`WorkerHost` processes one delivery. Polling, concurrency, autoscaling, and
process lifecycle stay in the CLI, service, workflow activity, or serverless
host.

Queue fencing prevents stale acknowledgement but cannot by itself stop an
expired process from writing the session. `FencedJournalStore` therefore
provides an independent execution lease whose monotonically increasing token
must be checked atomically with every append. `bindExecutionLease()` presents
that guarantee through the ordinary `JournalStore` interface consumed by the
loop.

`SessionWorkDispatcher` connects child journals to the queue with a
deterministic work ID. Cross-system atomicity remains an application concern;
durable APIs should use a transactional outbox when session creation and queue
submission use different systems.

## Session communication

`MailboxStore` is an execution-plane port, independent of the four semantic
storage ports. Immutable messages have sender/recipient session IDs and a stable
retry identity. Acceptance order and delivery receipts are mailbox state; the
recipient journal becomes authoritative for incorporated observations.

The agent loop receives bounded batches after crash repair and lease renewal,
using its existing expected-head writer. It never lets a sender directly append
to an active recipient journal. Parent notes and child findings use the same
transport; final findings preserve `child.completed` semantics.

The default handoff is append-before-ack across independent stores. Raw delivery
identity closes a crash between those writes, including after compaction. A
shared transaction is not assumed. Memory and filesystem adapters are references;
mailbox profiles and conformance checks describe their operational contract.

Bounded `waitForMailbox()` polls pending mail without making model calls. Durable
wait predicates, wake coalescing, worker scheduling, authorization, retention,
and urgent interruption remain host policy. Pending-recipient scans recover
missed notifications; after journal delivery, the queue/host must still recover
an interrupted execution. See [docs/MAILBOX.md](docs/MAILBOX.md).

## Forks

A child session contains:

- its own descriptor and immutable config reference;
- its own raw journal;
- a pointer to one immutable event in its parent.

The child’s initial context is a projection of the parent through that event.
No parent events are copied. The parent receives one `child.completed` event,
whose conclusion is model-visible and whose evidence/artifact references remain
checkable.

This supports independent child compaction without destroying either journal.

## Effects and replay

Model calls and tool effects are nondeterministic. Their results must be
recorded rather than re-executed during replay.

Consequential action adapters should:

- accept the invocation’s `idempotencyKey`;
- return an external operation identifier;
- query the expected postcondition after ambiguous timeouts;
- use `pending` or `unknown` when completion cannot be established;
- attach evidence produced outside the model.

The loop checkpoints on `pending` or `unknown` instead of guessing. On the
next run it asks the host's `reconcileAction` hook to establish the terminal
receipt from the external postcondition; `appendActionReconciliation()`
records the same repair out of band. The raw journal keeps every receipt, and
the projected context keeps only the latest tool result per call.

Crash windows around the model call are also repaired on startup: a lost
response is marked with `model.call.interrupted` and re-invoked, and a
finished turn whose outcome append was lost is replayed from recorded
telemetry rather than re-invoked.

## Extending the protocol

Prefer a new namespaced event type over modifying old event data. Readers must
ignore and preserve unknown events. Increase an event’s `version` when its data
contract changes incompatibly.

Do not add provider-specific fields to canonical messages unless the semantics
are genuinely shared. Use a provider adapter and a `provider` block or artifact
reference instead.

Provider encoders must either encode a block or throw. Silent omission creates
a false transcript and is never an acceptable compatibility strategy. The
same holds for prompt-cache hints: an encoder that cannot express a requested
breakpoint throws, and without a `cache` option its output is unchanged.
Encoders return messages and tool definitions, never whole requests, so
request-level cache fields stay with the host.

Extend the loop the same way as the protocol: by an optional hook or flag
whose absence leaves the event sequence unchanged, and which journals what
was decided rather than deciding it.

## Non-goals

- A prescribed durable DAG scheduler or workflow language
- A prescribed queue, lock service, database, or cloud
- Credential vaults
- Approval UX
- Permission rules, modes, or classifiers. The loop has an authorization hook
  and journals each decision; it holds no policy and delivers no request.
- Price tables, currencies, or quotas. The loop has a budget stop; the host
  prices the calls a provider did not.
- Cache-key, keep-alive, or cache-lifetime strategy. The encoders place the
  cache breakpoints they are asked for and telemetry reports cache health;
  the kernel sends no requests.
- Checks, judges, datasets, or benchmarks. The kernel defines the events that
  record their verdicts.
- Capturing environments or diffing workspaces. The kernel defines the events
  that record them.
- Importers for other tools' transcripts, or exporters that need a dependency
- Provider SDK lifecycle
- Prompt management
- Retrieval/vector databases
- Framework-specific dependency injection

Those systems can consume the kernel’s events and implement its interfaces.
[docs/SCOPE.md](docs/SCOPE.md) lists where each concern lives.
