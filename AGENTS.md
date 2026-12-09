# Agent guide: changing this repository

Harness Kernel is a TypeScript library with no runtime dependencies. It
records what an agent does in an append-only journal per session and runs
the model-and-tools loop that writes it. Its value is a set of contracts
that stay true across versions, so most of this guide is about what must
not change.

This file is only for changing the library. If you are building on it,
read [README.md](README.md), then [docs/LOOP.md](docs/LOOP.md) and
[docs/MODEL-AND-TOOLS.md](docs/MODEL-AND-TOOLS.md), then one guide for each
layer you need, with [docs/EVENTS.md](docs/EVENTS.md) as the reference and
[docs/CONCEPTS.md](docs/CONCEPTS.md) for terms; those ship inside the
package.

Where a document and the code disagree, the code and its tests win. Fix the
document in the same change.

## File map

Each `src/*.ts` file in the table is one module and one package subpath
(`src/loop.ts` is `@sagapranav/harness-kernel/loop`). Tests are in `test/`
and guides in `docs/`. Grep the large files; do not read them whole.

| Source file            | Lines | What it owns                                                                   | Tests                                            | Guide                     |
| ---------------------- | ----- | ------------------------------------------------------------------------------ | ------------------------------------------------ | ------------------------- |
| `src/protocol.ts`      | 624   | Every shared type: messages, events, config, receipts, outcomes. No code       | All                                              | EVENTS.md, API.md         |
| `src/events.ts`        | 722   | The data type of every kernel event, `eventData()`                             | `events`                                         | EVENTS.md                 |
| `src/journal.ts`       | 217   | `JournalStore`, the memory journal, chain validation                           | `journal-artifacts`                              | STORAGE.md                |
| `src/projection.ts`    | 827   | `EVENT_TYPES`, the status constants, `projectContext()`, compaction, the fold  | `projection-sessions`, `fork`                    | CONCEPTS.md, EVENTS.md    |
| `src/loop.ts`          | 4,710 | `runAgentLoop()`, crash recovery, the gate, the budget, cut-off recovery       | The eight loop test files listed below           | The loop guides below     |
| `src/providers.ts`     | 2,495 | Normalizers, encoders, cache hints, the stream accumulator                     | `providers`, `cache`                             | PROVIDERS.md, CACHING.md  |
| `src/telemetry.ts`     | 513   | `telemetryProjection`, `cacheUsage()`                                          | `cache`, `loop-guards`                           | TELEMETRY.md, CACHING.md  |
| `src/fingerprint.ts`   | 164   | The context fingerprint                                                        | `loop-guards`                                    | TELEMETRY.md              |
| `src/sessions.ts`      | 1,229 | `SessionManager` (create, fork, complete, project), `SessionCatalog`           | `projection-sessions`, `storage-runtime`, `fork` | STORAGE.md, LOOP.md       |
| `src/artifacts.ts`     | 102   | `ArtifactStore` and the memory store                                           | `journal-artifacts`                              | STORAGE.md                |
| `src/storage.ts`       | 60    | The storage bundle, profiles, `createMemoryStorage()`                          | `storage-runtime`                                | STORAGE.md                |
| `src/conformance.ts`   | 1,298 | The conformance checks for every port                                          | `storage-runtime`, `orchestration`, `mailbox`    | STORAGE.md                |
| `src/runtime.ts`       | 63    | `RuntimeServices`: IDs, the clock, SHA-256                                     | `storage-runtime`                                | STORAGE.md                |
| `src/json.ts`          | 123   | JSON validation, `cloneJson()`, `canonicalJson()`                              | `journal-artifacts`                              | API.md                    |
| `src/execution.ts`     | 245   | The journal lease: `FencedJournalStore`, `bindExecutionLease()`                | `orchestration`                                  | ORCHESTRATION.md          |
| `src/work.ts`          | 717   | `WorkQueue`, the memory queue, `WorkerHost`                                    | `orchestration`                                  | ORCHESTRATION.md          |
| `src/orchestration.ts` | 284   | `SessionWorkDispatcher`: sessions to queue work                                | `orchestration`                                  | ORCHESTRATION.md          |
| `src/mailbox.ts`       | 561   | `MailboxStore`, `receiveMailbox()`, `waitForMailbox()`                         | `mailbox`                                        | MAILBOX.md                |
| `src/record.ts`        | 664   | Builders for the four record events, `evaluationProjection`                    | `record`                                         | RECORD.md                 |
| `src/atif.ts`          | 1,144 | `toAtifTrajectory()`                                                           | `atif`                                           | EXPORT.md                 |
| `src/testing.ts`       | 428   | `scriptedModel()` and `fixedRuntime()`, for tests and examples                 | `testing`                                        | MODEL-AND-TOOLS.md        |
| `src/version.ts`       | 8     | `KERNEL_VERSION`                                                               | `version`                                        | API.md                    |
| `src/node/*.ts`        | 1,335 | Filesystem adapters, `createFileStorage()`, the viewer. The only `node:` users | The four file-adapter test files listed below    | STORAGE.md, INSPECTING.md |

`src/index.ts` re-exports the portable core except `src/testing.ts`, and
`src/node.ts` re-exports `src/node/`. A test named `x` is `test/x.test.ts`.

- **Loop tests.** `loop-guards` (3,231 lines: the gate, the budget, the
  pinned default journal), `loop-cutoff` (1,783), `loop-additions` (1,634:
  `ModelCallError`, the approval key, the `message` options, the budget
  before retries), `loop-telemetry` (935), `loop-paths` (1,381: the abort
  signal and crash rows), `tool-calls` (1,051: `projectToolCalls()`),
  `default-journal` (565: seven more pinned journals and the gate journal),
  and `fork` (1,754: children forked inside a turn).
- **Loop guides.** `docs/LOOP.md` (options, outcomes, resuming, children),
  `docs/MODEL-AND-TOOLS.md` (the invoker, the executor, ending a run from a
  tool), `docs/CUTOFF.md`, `docs/GUARDS.md`, and
  `docs/internals/CRASH-CASES.md`.
- **File-adapter tests.** `journal-artifacts`, `storage-runtime`, `viewer`,
  and `storage-processes`, which starts real processes from
  `test/support/storage-worker.ts` against one file root.
- **Shared fixture.** `test/support/kitchen-sink.ts` builds one session that
  makes the kernel write every event type through every loop option. A test
  that must hold for anything the kernel writes reads it.
- **Examples.** `examples/*.ts` are runnable programs that import the package
  by name; [examples/README.md](examples/README.md) lists them.
- **Scripts.** `scripts/check-docs.mjs` is the documentation check. It is
  not part of the package.

## Commands

| Command                                                 | What it does                                                                | Time       |
| ------------------------------------------------------- | --------------------------------------------------------------------------- | ---------- |
| `npm install`                                           | Installs the three dev dependencies and builds                              | Seconds    |
| `npm run build`                                         | Compiles `src/`, `test/`, and `examples/` to `dist/`                        | About 2 s  |
| `npm test`                                              | Builds, then runs every test with `node --test`                             | About 2 s  |
| `npm run build && node --test dist/test/<name>.test.js` | Runs one test file                                                          | About 2 s  |
| `npm run format`                                        | Runs Prettier over everything, Markdown included                            | Seconds    |
| `npm run examples`                                      | Builds, then runs every example that needs no network or key                | About 4 s  |
| `npm run docs:check`                                    | Builds, then checks the documents against the code (see below)              | About 3 s  |
| `npm run check`                                         | Typecheck, tests, examples, docs check, format check. Run before you commit | About 10 s |
| `npm run pack:check`                                    | Lists what the published tarball would contain                              | Seconds    |

Facts that save a failed run:

- `npm test` always rebuilds.
- The format check covers Markdown and the code inside Markdown, so a
  document edit can fail `npm run check`. Run `npm run format` first.
- The build compiles `examples/`, so an API change must keep every example
  compiling.
- `dist/` is not committed. The package builds on install.
- CI runs `npm run check` and `npm run pack:check` on Ubuntu and macOS, each
  on Node 20, 22, and 24.
- An example that passes a fixed config `id` writes `createdAt` as a literal
  timestamp. A config is stored once and compared whole, so `new Date()`
  makes the second run of the example fail with a config conflict.
- Imports use the `.js` suffix, and types are imported with `import type`.

## The docs check

`scripts/check-docs.mjs` runs inside `npm run check` and prints one
`file:line: message` per problem. It fails when:

- a relative link names a file or a heading that does not exist;
- an export of any subpath has no row in `docs/API.md`, a row names
  something that is not exported, a subpath in `package.json` `exports` has
  no section, or the root re-exports only part of a subpath;
- an event type in `EVENT_TYPES` has no heading in `docs/EVENTS.md`, or a
  heading names an event type that does not exist;
- a field of `AgentLoopOptions` has no row in the options table of
  `docs/LOOP.md`;
- a table that follows a `<!-- fields: TypeName -->` comment does not name
  every field of that exported type. The guides mark the tables of
  `ModelRequest`, `ContextProjection`, `ModelStreamEvent`, `ToolCallFacts`
  and the types inside it, and `ActionStateInspection`;
- a `ts` code block does not typecheck against the built package. A block
  that is not a whole program starts with
  `// Fragment: assumes <names> from <where>.`; it is not compiled, and it
  must still parse as TypeScript;
- a document uses an em dash or wording that describes history
  ("now also", "as before"). Quoted text and `CHANGELOG.md` are exempt;
- two headings in one document have the same text;
- the README's install command does not pin `v` plus the `package.json`
  version, or its status line names another version;
- `docs/internals/CRASH-CASES.md` puts in double quotes anything that is not
  the exact name of a test in `test/`. In that file double quotes are for
  test names only, so renaming a test means renaming it there.

## What you may change

Free to change: the body of any function, private helpers, the layout
inside a file, tests you add, examples, and documents.

Allowed as additions: a new event type, a new optional field, a new optional
loop option or hook, a new export, a new module.

Not allowed:

- Changing what an existing event type, field, export, or default behavior
  means, or removing one. The kernel changes by addition only.
- Changing a pinned digest in `test/loop-guards.test.ts` ("with no guard
  option set the journal is byte-for-byte what it was") or in
  `test/default-journal.test.ts`. If one has to change, your change is not
  opt-in ([docs/CONCEPTS.md](docs/CONCEPTS.md#invariants) has the rule and
  its scope).
- Editing an existing test's expectation so your change passes. That is a
  contract change; stop and reconsider.
- Putting policy in the kernel: no permission rules, price tables, judges,
  cache-key strategy, or user interface.
- Adding a runtime dependency. Define a small interface instead.
- Importing a `node:` module in `src/` anywhere except `src/node/`.

A change belongs in the kernel only if it passes the five-part test in
[docs/SCOPE.md](docs/SCOPE.md): a durable contract, needed by every harness,
no policy, no dependency, and pinned by a test. Otherwise build it as a
library on the kernel's ports and hooks.

## Rules most easily broken

The full table, with reasons and the test that pins each rule, is
[docs/internals/INVARIANTS.md](docs/internals/INVARIANTS.md). Before
changing `src/loop.ts`, read
[docs/internals/CRASH-CASES.md](docs/internals/CRASH-CASES.md).

- Never rewrite, truncate, or repair a journaled event.
- Never make a derived view the source of truth, and raise a projection's
  `version` whenever its state changes shape or meaning.
- Never keep in memory what a later loop call needs. Budget usage, held
  calls, and cut-off streaks are read from the journal.
- Never execute an action whose `action.started` event exists. Reconcile it.
- Never treat a tool call ID as unique across a journal. Providers reuse
  them; a call is identified by the message that issued it.
- Never leave a tool call without exactly one result in the context, next
  to its call. This binds compaction, placeholders, and recovery alike.
- Never read a hook failure as permission. A hook that throws or returns a
  malformed value ends the loop call `failed`. Hand a hook a copy of anything it
  must not edit.
- Never count unknown as zero or "not evaluated" as failed. The telemetry
  projection and the budget must agree on which model calls are unpriced.
- Never let a guard event or a record event become context-visible.
- Never let an encoder drop content or a cache hint silently (reasoning
  written by another provider is the one exception), reorder
  tools, or change its output when no `cache` option is passed.
- Never journal a marker that can exist without the event it describes.
  Make it a field on that event.
- Never check a fencing token and append in two steps, and never treat the
  queue lease as the journal lease.
- Never acknowledge mail before the recipient's journal event commits, and
  never write to a session another loop call is running.

## How to make a change

1. Branch from `main`. Branches are named `kernel/<topic>`.
2. Run `npm install` and `npm run check` first, so you know the starting
   state is green.
3. Write the test first where you can. Tests import from `../src/index.js`.
   Use a fixed runtime (counter IDs, fixed clock) and a scripted model so
   journals are reproducible: `fixedRuntime()` and `scriptedModel()`,
   imported from `../src/testing.js`, and `userMessage(text, { runtime })`
   ([docs/MODEL-AND-TOOLS.md](docs/MODEL-AND-TOOLS.md#testing-without-a-provider)).
   For a loop change, write the
   crash table first: what the next loop call does when the journal ends
   after each new event.
4. Make the change by addition.
5. Update the documents in the same change: the subject guide,
   `docs/EVENTS.md` for an event, `docs/LOOP.md` for a loop option,
   `docs/API.md` for an export, the invariants table if a rule changed, and
   `CHANGELOG.md`.
6. Run `npm run format`, then `npm run check`. Run `npm run pack:check` if
   you added a file or a subpath, and confirm it is in the tarball.

## Recipes

**An event.** Use a namespaced past-tense name such as
`browser.navigation.completed`. Decide separately whether it is
context-visible. Keep the data JSON-serializable, and carry IDs and
evidence references, not prose claims. For a kernel event: add the name to
`EVENT_TYPES` in `src/projection.ts`, type its data in `src/protocol.ts`,
give it a validating builder if hosts append it, and add a row and a data
table to `docs/EVENTS.md`. Add a test that older readers ignore it
harmlessly.

**A loop option.** Make it an optional field of `AgentLoopOptions`.
Validate it up front and throw `TypeError` before anything is journaled.
Journal what the hook decided or measured, as a new event type or as an
optional field on the event it describes when a crash must not separate
the two. Fail closed. Keep no state a resume would need, and test every row
of the crash table. Give it a row in the options table of `docs/LOOP.md`
(the docs check requires one) and document its behavior in the guide for
its subject (`docs/GUARDS.md`, `docs/CUTOFF.md`, `docs/MODEL-AND-TOOLS.md`,
or `docs/LOOP.md` itself), with its events in `docs/EVENTS.md`, its exports
in `docs/API.md`, and its crash rows in `docs/internals/CRASH-CASES.md`.

**A derived view.** Write a `ProjectionDefinition` (`name`, `version`,
`initial`, `reduce`). The fold is pure: no I/O, no clock, no mutation of
the prior state. Return the state unchanged for event types you do not
know, and count known events whose data you cannot read instead of
throwing. Use `null` for "no figure", never `0` or `false`. Test a rebuild
from the events, and a journal with unknown and older events mixed in.
`telemetryProjection` and `evaluationProjection` are the models.

**A provider.** Put normalizing and encoding in `src/providers.ts` or in a
separate package. Keep shared content as canonical blocks and everything
else as a `provider` block or an artifact. Record the requested and served
model, usage, request ID, latency, stop reason, provider errors, and the
upstream provider when an aggregator names it. Say what `inputTokens`
contains: use a built-in provider name or set `usage.inputAccounting`.
Honor `cache` hints in the encoder or throw when given them. Add fixtures
for text, tools, usage, unusual content, and failures.

**An export.** Write a pure function over the session descriptor, its
events, and its config: no I/O, no Node built-in, no dependency. Validate
the event chain and throw before inventing a required value. Omit what the
journal cannot support, leave a named placeholder for content with no
target form, and count the events that produced no output. Keep
kernel-specific data under one key in the format's extension area. Add the
module to `src/index.ts`, a subpath to `package.json` `exports`, a section
to `docs/API.md`, and a guide. `src/atif.ts` and `docs/EXPORT.md` are the
model.

## Release

1. Set the version in `package.json` and `package-lock.json`
   (`npm version --no-git-tag-version X.Y.Z` does both), in `KERNEL_VERSION`
   in `src/version.ts`, and in the README (the status line and the install
   command, which pins the tag). `test/version.test.ts` and the docs check
   fail when one of them is behind.
2. Add the `CHANGELOG.md` entry. History goes there and nowhere else.
3. Merge, then tag the merge commit `vX.Y.Z` and push the tag. The tag name
   is what `npm install github:sagapranav/harness-kernel#vX.Y.Z` resolves.
4. Never land a change under a version that is already tagged. Bump first.

## Commits

The subject is an imperative sentence that says what changed. The body says
why: the problem first, then what the change does and what it leaves to the
host, then a `Validation:` line with the commands you ran. No tool or
assistant attribution lines and no co-author trailers. `git log` shows the
style.

## Pull request checklist

Beyond everything above:

- [ ] New side effects have receipts and an idempotency key.
- [ ] New results can say "not found", "not evaluated", or "unknown"
      without looking like failure or zero.
- [ ] A storage, queue, or mailbox adapter change passes the conformance
      checks.
- [ ] Public APIs, the examples, the subject guide, and `CHANGELOG.md` are
      updated together.
