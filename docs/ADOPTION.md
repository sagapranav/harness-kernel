# Adoption recipes

## Add the kernel to an existing single-agent harness

Start at the append boundary:

1. Convert the current transcript into `message.appended` events.
2. Emit model-call telemetry beside messages.
3. Wrap tools in `ActionExecutor` and produce receipts.
4. Derive the old transcript shape with `projectContext()`.
5. Switch the model caller to the projection only after replay tests match.

This lets storage change before orchestration.

## Use a database

Implement `JournalStore` with a unique key on `(session_id, sequence)` and a
transactional compare-and-append against the expected head. Keep event JSON
opaque enough to preserve unknown types.

Store artifacts by SHA-256 in object storage. Store cold projections in normal
tables or search indexes with `(projection_name, version, through_sequence)`.

Assemble the four implementations into `HarnessStorage`, declare their
durability and coordination in `StorageProfile`, then run
`checkHarnessStorage()` against a disposable adapter namespace. See
[STORAGE.md](STORAGE.md) for the complete contract.

## Add retrieval

Do not mutate the raw journal. Supply a custom `project` function to
`runAgentLoop()` that:

1. calls `projectContext()`;
2. retrieves relevant durable memory;
3. adds clearly labeled retrieval messages;
4. returns a `ContextProjection`.

Record retrieval queries and result artifact references as trace events if they
matter for debugging or evaluation.

## Add policy and approvals

Pass an `authorizeAction` hook to `runAgentLoop()`. It is consulted for every
tool call before the call starts and returns `allow`, `deny`, or `ask`. The
loop journals each decision, shows the model the reason for a denial, and
holds an `ask` call behind a checkpoint until a later invocation's hook
answers it. The checkpoint's outcome lists the held calls in `heldCallIds`.
Keep passing the hook for the life of a gated session. Your rules, your approval store, and the screen that shows a
request stay in the host. Write denial reasons the model can act on.

Do not put a second gate inside `ActionExecutor.execute()` for the same
decision: by then `action.started` is journaled, and a refusal is a failed
action rather than a call that never began.

Credentials should not enter messages or action parameters. Resolve them at the
executor boundary from an authority grant; an `allow` decision's `grant` is
copied to `invocation.authorityGrant` for that purpose.

Add a `budget` to stop a session before it overspends. See
[GUARDS.md](GUARDS.md) for both.

## Add prompt caching

Pass the same `cache` hints to the tool encoder and the message encoder in
your `ModelInvoker`, set any request-level cache key yourself, and watch
`telemetryProjection`'s `cache` section. If a custom adapter reports cache
tokens, have it declare `usage.inputAccounting`. See [CACHING.md](CACHING.md).

## Add feedback and evaluation

Record the starting environment once before the first turn. After a run,
append `feedback.recorded` and `evaluation.recorded` events with the builders
and read them back with `evaluationProjection`. Run the checks and judges in
your own code or in a separate library; an evaluator that could not reach a
verdict records `not_evaluated`, not a failing score. See
[RECORD.md](RECORD.md).

## Export sessions to other tools

Call `toAtifTrajectory()` with the session descriptor, its events, and its
config, and write the result yourself. Keep the journal: the export is a
lossy view. See [EXPORT.md](EXPORT.md).

## Add workflows

A workflow chooses which session journal runs next. It should not bypass the
kernel:

- persist the workflow definition and version;
- journal each step and dependency;
- call `runAgentLoop()` for model-controlled leaf work;
- record nondeterministic results rather than recomputing them on resume;
- pass evidence pointers between steps;
- serialize writes to coupled artifacts.

Runtime-authored workflows should freeze the generated definition before
execution and then use the same deterministic journal.

## Add bidirectional agent communication

Supply a `MailboxStore` separately from `HarnessStorage` and qualify it with
`checkMailboxStore()`. Send immutable, stable-ID envelopes; pass the mailbox to
each recipient's loop. Use ordinary messages for notes/progress and `child_result`
for final conclusions. Delivery does not change the parent's fork inheritance.

Retain active work recovery after acknowledgement, and use pending-recipient
scans to recover missed wake-ups. Implement authorization and any durable
wait-for-all policy in the host. The [mailbox handoff guide](MAILBOX.md) includes
failure cases, duplicate handling, and an integration checklist.

## Add distributed child workers

Persist the child descriptor before scheduling work. Use
`SessionWorkDispatcher` so repeated dispatch is idempotent by child session ID.
For an API spanning a database and external queue, use a transactional outbox
to close the create/enqueue gap.

Implement `WorkQueue` for capability routing, visibility leases, retries,
continuations, and dead-lettering. Implement `FencedJournalStore` so a stale
worker cannot append after ownership transfers. Run `checkOrchestration()`
against isolated adapter namespaces.

The returning worker writes its own journal and sends one `ChildResult` through
`MailboxStore` when the parent may still be running. Pass `mailbox` to the parent
loop so its owner incorporates the result. Direct `completeChild()` is suitable
only when the parent is not actively executing. Retry and continuation counters remain in queue state; the semantic
journal retains model/action/run history.

See [ORCHESTRATION.md](ORCHESTRATION.md) for single-CLI, serverless, and
multi-machine compositions.
