# Agent Guide

Start here. This file is the entry point for a coding agent, or an engineer,
who opens the repository cold.

## What this repository is

Harness Kernel is a zero-dependency TypeScript library of provider-neutral,
append-only primitives for agent harnesses: an immutable event journal, pure
projections over it, a small agent loop, provider adapters, and storage and
execution ports. It is a reusable library, not an application: the host
supplies the model call, the tools, the policy, and the storage. Its value is
a set of durable contracts that must stay true across versions, so most of
this guide is about what must not change.

## Where things are

| Path             | Contents                                                            |
| ---------------- | ------------------------------------------------------------------- |
| `src/*.ts`       | The portable core, one module per package subpath (`src/index.ts`)  |
| `src/node/`      | Node-only filesystem adapters and the viewer, exported from `/node` |
| `test/*.test.ts` | Contract tests, run with `node --test` against the compiled output  |
| `examples/*.ts`  | Runnable, dependency-free examples; compiled with the build         |
| `docs/*.md`      | One guide per subject; `docs/API.md` indexes every export           |
| `package.json`   | `exports` lists the subpaths; `files` lists what is published       |
| `CHANGELOG.md`   | What each version added                                             |

## Reading order

Read the first four before any change. Read the rest when the row applies.

| Order | Document                                       | Read it                                                                                         |
| ----- | ---------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| 1     | [README.md](README.md)                         | Always: what the library is, the package map, the core invariants                               |
| 2     | [ARCHITECTURE.md](ARCHITECTURE.md)             | Always: the boundary, state layers, the loop, non-goals                                         |
| 3     | [docs/SCOPE.md](docs/SCOPE.md)                 | Always: whether your change belongs in the kernel at all                                        |
| 4     | [docs/EVENTS.md](docs/EVENTS.md)               | Always: every event type, its category, visibility, and data                                    |
| 5     | [docs/API.md](docs/API.md)                     | To locate an export without scanning source                                                     |
| 6     | [docs/GUARDS.md](docs/GUARDS.md)               | When changing `src/loop.ts`, authorization, budgets, config markers, or the context fingerprint |
| 7     | [docs/CACHING.md](docs/CACHING.md)             | When changing token usage, cache hints in encoders, or the telemetry projection                 |
| 8     | [docs/RECORD.md](docs/RECORD.md)               | When changing feedback, evaluation, environment, or workspace events, or `evaluationProjection` |
| 9     | [docs/EXPORT.md](docs/EXPORT.md)               | When changing `toAtifTrajectory()` or adding another export                                     |
| 10    | [docs/PROVIDERS.md](docs/PROVIDERS.md)         | When changing provider normalization or encoding                                                |
| 11    | [docs/STORAGE.md](docs/STORAGE.md)             | When changing runtime or persistence behavior                                                   |
| 12    | [docs/ORCHESTRATION.md](docs/ORCHESTRATION.md) | When changing queues, workers, leases, or deployment                                            |
| 13    | [docs/MAILBOX.md](docs/MAILBOX.md)             | When changing session communication, delivery, or wake-up handoff                               |
| 14    | [docs/ADOPTION.md](docs/ADOPTION.md)           | When integrating the kernel into an existing system                                             |
| 15    | The module and its test                        | Always, last: the source and tests are the truth                                                |

Where a document and the code disagree, the code and its tests win. Fix the
document in the same change.

## Does it belong here?

A change belongs in the kernel only when all five hold
([docs/SCOPE.md](docs/SCOPE.md) has the full test and a table of concerns):

1. It is a durable contract, or the smallest mechanism that enforces one.
2. Every harness needs it, whatever the task.
3. It carries no policy: it takes a host hook or host data and records facts.
4. It needs no runtime dependency and, in the portable core, no Node built-in.
5. It can be pinned by a contract or conformance test.

If one fails, build it as a library on the kernel's ports and hooks. The
kernel changes by addition only: new event types, new optional fields, new
optional hooks, new modules. Existing events, fields, and default behavior
stay as they are.

## Invariants you must preserve

Each rule is short. The reason is in the linked document.

### Journal and projections

- Never rewrite, truncate, or silently repair a raw journal.
- Never make a projection authoritative.
- Never copy a parent transcript into a child journal.
- Never silently drop unknown provider content or unknown event types.
- Never place a compaction boundary between a tool call and its result, or
  past a call that is still awaiting authorization.
- Never change what an existing event type or field means. Add a new event
  type or an optional field instead.
- Never change the state of a released projection without raising its
  `version`. Stored snapshots are keyed by version, so a new version is
  rebuilt from the journal instead of extended with figures that miss earlier
  events.

### Effects and absence

- Never interpret timeout as proof that a side effect did not occur.
- Never claim verification without evidence references.
- Never make absence impossible to represent.
- Never re-execute an action whose `action.started` event exists; reconcile it
  from the external postcondition instead.
- Never record "could not evaluate" as a failing score. An evaluation can say
  `outcome: "not_evaluated"`, and one score can be `null`
  ([docs/RECORD.md](docs/RECORD.md)).
- Never let a run-record event (`feedback.recorded`, `evaluation.recorded`,
  `environment.recorded`, `workspace.changed`) become context-visible, and
  keep each record under its own data key so its evidence does not leak into
  the model's context.

- Never treat a tool call id as unique across a journal. Providers reuse
  ids from turn to turn; a call is identified by the message that issued
  it, and a fact recorded by call id belongs to the latest issuance before
  it ([docs/EVENTS.md](docs/EVENTS.md#actions)).

### The loop and its guards ([docs/GUARDS.md](docs/GUARDS.md))

- Never remove the loop's expected-head compare-and-append or write to a
  session the loop is running.
- Never let a guard do anything unless its option is set. With no guard
  option set, the journal must be byte-for-byte what it was; a pinned digest
  in `test/loop-guards.test.ts` enforces this. If that digest has to change,
  the change is not opt-in.
- Never execute a tool call that the gate denied or is holding. A call is
  held from its journaled `ask` decision, whether or not the request event
  was written before a crash, and it stays held even when the next invocation
  supplies no gate.
- Never let a hook edit what it is asked about. The gate receives a copy of
  the invocation; only the `grant` it returns reaches `action.started`.
- Never treat a hook failure as allow. A gate that throws or returns a
  malformed decision ends the run `failed`.
- Never carry a journaled allow across a crash. An allow authorizes one
  start; if `action.started` was never written, ask again. A journaled deny
  is terminal and is never reopened.
- Never start one call of a turn before every call of that turn is decided.
- Never count the awaiting-authorization placeholder as the call's result.
  When the answer arrives, the context shows it where the placeholder stood,
  so a message that arrived during the hold cannot separate a result from its
  call.
- Never treat unknown cost as zero. With `maxCostUsd` set, a call that cannot
  be priced fails the run; `measureBudgetUsage()` lists it in `unpriced`.
  That covers a call lost to a crash and a response that was rejected, both
  of which the provider may have billed. The telemetry summary's `costUsd` is
  a lower bound whenever `unpricedModelCalls` is above zero.
- Never let the telemetry projection and the budget disagree about which
  calls are unpriced. With no pricing hook, `unpricedModelCalls` equals
  `measureBudgetUsage(events).unpriced.length` and the two `costUsd` figures
  are equal; an invocation that threw is free to both and is counted in
  `thrownModelCalls`. A change to one side changes the other, and
  `test/loop-guards.test.ts` checks them against each other at every point
  of a journal.
- Never let a diagnostic fail a run. A context that cannot be fingerprinted
  is journaled with `fingerprintError` and the model call proceeds.
- Never journal a marker that can exist without the event it describes. A
  config change is a field on the `model.call.started` that used the new
  config, not a separate event a crash could leave behind.
- Never measure a budget from process memory. Usage is derived from the
  journal so it survives crashes and continuations.
- Never execute, or show to the gate, a tool call the loop accepted under
  `recoverMalformedToolCalls` with `inputParseError` set. It gets exactly
  one error result, live or in recovery, and the option is what makes that
  so: without it the loop treats a journaled call as it did before the
  option existed.
- Never count a cut-off streak from process memory, and never let a
  cut-off option continue without a bound. The streak is the cut-off turns
  in a row at the end of the journal, shared by `recoverMalformedToolCalls`
  and `continueAfterOutputLimit`. Only a model turn that was not cut off
  ends it, and only the bound's own `limited` outcome restarts it: a
  checkpoint, a turn limit, a failure, or a crash does not.
- Never fold `maxTurns` and `budget.maxModelCalls` into one. `maxTurns`
  counts the turns of one invocation; `maxModelCalls` counts
  `model.call.started` events from the journal, including a call lost to a
  crash.
- Never complete a run on a receipt's `completesRun` past a call of the same
  turn that did not succeed, or once anything context-visible follows the
  turn. Only `completeOnReceipt` makes the mark mean anything, and recovery
  decides from the journal by the same rule as the live loop.

### Providers and caching ([docs/CACHING.md](docs/CACHING.md))

- Never let an encoder drop content or a hint silently. An encoder given a
  cache hint it cannot honour says so: `toOpenAIInput()` throws on a `cache`
  option, a mis-ordered or unknown hint throws, and a fifth breakpoint
  throws. A hint with nothing to mark (no system message, no tools) places
  nothing.
- Never change an encoder's output when no `cache` option is passed.
- Never reorder tool definitions or mutate canonical input while encoding.
- Never add or subtract cache counters by hand, and never guess the
  input-token accounting of an unknown provider. Use `cacheUsage()`; an
  unknown accounting is `null`, and the call is counted as unattributed.

### Exports ([docs/EXPORT.md](docs/EXPORT.md))

- Never invent a value in an export. A field the journal cannot support is
  omitted.
- Never drop content from an export without a trace. Content with no target
  form becomes a placeholder that names it, and events that produce no output
  are counted.
- Never treat an exported file as a source of truth. A journal cannot be
  rebuilt from one.

### Portability and adapters

- Never add a runtime dependency when a small interface is sufficient without
  explaining the tradeoff in `ARCHITECTURE.md`.
- Never import Node built-ins from the portable root dependency graph.
- Never claim an adapter is durable or distributed without declaring its
  `StorageProfile` and running the storage conformance suite.
- Never put policy in the kernel: no permission rules, price tables, judges,
  cache-key strategy, or user interface.

### Execution and mailboxes

- Never treat queue acknowledgement fencing as session-writer fencing.
- Never implement a distributed journal lease as a check-then-append race; the
  fencing token and append must be one atomic operation.
- Never conflate a failed delivery retry with a successful host continuation.
- Never write directly to another actively running session to deliver a note
  or child result; send through its mailbox.
- Never acknowledge mail before its recipient journal event commits, or
  discard the raw delivery identity needed for retry.
- Never confuse mailbox delivery with model consumption or application
  completion.
- Never rely only on a transient notification for wake-up or drop active work
  recovery after acknowledgement.

## How to make a change

1. **Check scope.** Apply the five-part test above. If the change carries
   policy or needs a dependency, it belongs in a library built on the kernel.
2. **Branch** from `main`. Existing branches are named `kernel/<topic>`.
3. **Run `npm install` and `npm run check`** before touching anything, so you
   know the starting state is green.
4. **Write the test first where you can.** Tests live in `test/<area>.test.ts`
   and import from `../src/index.js`. Use a fixed runtime (counter IDs, fixed
   clock) and a scripted model so journals are reproducible; `fixedRuntime()`
   and `scriptedModel()` in `test/loop-guards.test.ts` are the pattern. For a
   loop change, write the crash table first: what the next run does when the
   journal ends after each new event.
5. **Make the change by addition.** Imports use the `.js` suffix and
   `import type` for types. The portable core imports nothing from `node:`.
6. **Update the documents in the same change:** the subject guide,
   `docs/EVENTS.md` for an event, `docs/API.md` for an export, `README.md`
   and `ARCHITECTURE.md` when the feature list or a non-goal moved, and
   `CHANGELOG.md`.
7. **Run `npm run format`, then `npm run check`** (typecheck, build, tests,
   format check). Run one file with
   `npm run build && node --test dist/test/<name>.test.js`.
8. **Run `npm run pack:check`** when you added a file or a subpath, and
   confirm it is in the tarball.
9. **Commit.** The subject is an imperative sentence that says what changed.
   The body says why: the problem first, then what the change does and what
   it deliberately leaves to the host, then a `Validation:` line. No tool or
   assistant attribution lines and no co-author trailers. `git log` shows the
   style.

## How to add things

### A provider

- Put normalization and encoding in `src/providers.ts` or a separate adapter
  package.
- Preserve stable semantic content as canonical blocks.
- Preserve unsupported content as a `provider` block or artifact.
- Record requested model, served model, usage, request ID, latency, stop reason,
  and provider errors where available, and the upstream provider when the
  response comes through an aggregator that names it.
- Say what `inputTokens` contains: use a built-in provider name or set
  `usage.inputAccounting` to `cache_inclusive` or `cache_exclusive`.
- Either honour `cache` hints in the encoder or throw when given them.
- Add fixtures covering text, tools, usage, unusual content, and failure modes.

### An event

- Use a namespaced past-tense name such as `browser.navigation.completed`.
- Decide independently whether it is context-visible.
- Keep data JSON-serializable.
- Include causal identifiers and evidence references rather than prose-only
  claims.
- For a kernel event: add the name to `EVENT_TYPES` in `src/projection.ts`,
  type its data in `src/protocol.ts`, give it a validating builder if hosts
  append it, and add a table row and a data section to `docs/EVENTS.md`.
- Add a projection test proving older unknown events remain harmless.

### A loop hook

- Make it an optional field of `AgentLoopOptions`. Unset, the loop must append
  exactly the events it did before; leave the pinned digest alone.
- Validate the option up front and throw `TypeError` before anything is
  journaled.
- Journal what the hook decided or measured: as a new event type, or as an
  optional field on the event it describes when the two must not be
  separable by a crash. The hook carries the host's policy; the kernel
  records the fact.
- Hand the hook a copy of anything it must not edit.
- Fail closed. A hook that throws or returns a malformed value ends the run
  `failed` with the message in the journaled outcome.
- Keep no state in memory that a resume would need. Re-derive it from the
  journal, and test every row of the crash table.
- Keep the transcript paired: every tool call has exactly one result in the
  projected context.
- Document it in `docs/GUARDS.md`, `docs/EVENTS.md`, and `docs/API.md`.

### A projection

- Write a `ProjectionDefinition` (`name`, `version`, `initial`, `reduce`).
  The fold is pure: no I/O, no clock, no mutation of the prior state.
- Return the state unchanged for event types you do not know. Count known
  events whose data you cannot read instead of throwing.
- Represent absence: `null` for "no figure", never `0` or `false`.
- Raise `version` whenever the state's shape or meaning changes.
- Test a rebuild from raw events, and a journal with unknown and older events
  mixed in. `telemetryProjection` and `evaluationProjection` are the models.

### An export

- Write a pure function over the session descriptor, its events, and its
  config. No I/O, no Node built-ins, no dependency; an exporter that needs a
  dependency belongs outside the kernel.
- Validate the input chain. Throw rather than invent a required value.
- Omit what the journal cannot support. Leave a named placeholder for content
  with no target form, and count the events that produced no output.
- Keep kernel-specific data in the format's extension area under one key.
- Add the module to `src/index.ts`, a subpath to `package.json` `exports`, a
  section to `docs/API.md`, and a guide with the field mapping and the list
  of what the format cannot carry. `src/atif.ts` and `docs/EXPORT.md` are the
  model.

## How to reuse the library in another harness

1. Implement or choose a `JournalStore`.
2. Choose the remaining artifact, projection, and session catalog ports.
3. Run `checkHarnessStorage()` against an isolated adapter namespace.
4. Store one immutable `ImmutableRunConfig` per configuration version.
5. Normalize provider output into `NormalizedModelResponse`.
6. Wrap every tool surface behind `ActionExecutor`.
7. Append user observations with `messageEvent()`.
8. Pass an application-specific context projector to `runAgentLoop()` when
   retrieval or inherited state is needed.
9. Materialize UI, telemetry, and search views with projections.
10. Use `SessionManager.fork()` only when a separate context window buys
    isolation or independent evidence.
11. For asynchronous work, dispatch immutable session references through
    `WorkQueue` and qualify the adapter with `checkOrchestration()`.
12. For multi-machine execution, pass a `bindExecutionLease()` journal view to
    the loop and renew queue plus journal leases before each turn.
13. For approvals and spend limits, pass `authorizeAction` and `budget` to
    `runAgentLoop()`; keep the rules, the approval store, and the prices in
    the host.
14. Record the starting environment, feedback, and evaluations with the
    run-record builders, between runs.

## Pull request checklist

- [ ] The change passes the scope test in `docs/SCOPE.md`.
- [ ] Raw events remain immutable and forward compatible.
- [ ] With no new option set, the loop's event sequence is unchanged.
- [ ] New hooks fail closed, and a hook failure is journaled as the outcome.
- [ ] New side effects have receipts and idempotency semantics.
- [ ] New derived state can be rebuilt, and its projection version was raised
      if its shape changed.
- [ ] Child results can express no findings; new results can express "not
      found", "not evaluated", or "unknown" without looking like failure or
      zero.
- [ ] Provider-native semantics are not flattened unnecessarily.
- [ ] New event types are in `EVENT_TYPES` and `docs/EVENTS.md`.
- [ ] New exports are in `docs/API.md`; a new module has a subpath in
      `package.json` `exports`.
- [ ] Public APIs, examples, the subject guide, and `CHANGELOG.md` are updated.
- [ ] Portable imports do not reach Node-only modules.
- [ ] Storage/runtime adapter changes pass conformance tests.
- [ ] Work queue and fenced-journal changes pass orchestration conformance.
- [ ] `npm run check` passes.
- [ ] `npm run pack:check` contains the expected public files.
- [ ] Commit messages say what and why, with no attribution lines.
