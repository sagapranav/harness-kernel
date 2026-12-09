# Storage

The kernel defines what has to be saved and what guarantees the store must
give. It does not choose a database. Each kind of data is saved through a
**port**, an interface the kernel defines, and an **adapter** is one
implementation of a port. Adapters for memory and for the local filesystem
ship with the library. You write an adapter for anything else: SQLite,
Postgres, object storage, browser storage, or a remote service. Backups,
retention, access control and encryption are the host's
([SCOPE.md](SCOPE.md#what-stays-with-the-host)).

```ts
import {
  SessionManager,
  createMemoryStorage,
} from "@sagapranav/harness-kernel";
// import { createFileStorage } from "@sagapranav/harness-kernel/node";

const storage = createMemoryStorage();
// const storage = createFileStorage("./harness-data"); // the same bundle, on disk
const sessions = new SessionManager(storage.journal, storage.sessions);
```

Swapping in the commented lines keeps the data on disk. The rest of your host
stays the same.

## The storage bundle

Both functions return a `HarnessStorage`: four ports and a profile, under
these property names.

| Property              | Port              | Memory adapter          | File adapter (`/node`) |
| --------------------- | ----------------- | ----------------------- | ---------------------- |
| `storage.journal`     | `JournalStore`    | `MemoryJournalStore`    | `JsonlJournalStore`    |
| `storage.artifacts`   | `ArtifactStore`   | `MemoryArtifactStore`   | `FileArtifactStore`    |
| `storage.projections` | `ProjectionStore` | `MemoryProjectionStore` | `FileProjectionStore`  |
| `storage.sessions`    | `SessionCatalog`  | `MemorySessionCatalog`  | `FileSessionCatalog`   |
| `storage.profile`     | `StorageProfile`  | name `memory`           | name `node-filesystem` |

| Port              | What it holds                          | What it must guarantee                                 |
| ----------------- | -------------------------------------- | ------------------------------------------------------ |
| `JournalStore`    | The events of each session, in order   | One linear list per session; atomic conditional append |
| `ArtifactStore`   | Bytes too large or binary for an event | SHA-256 addressing; idempotent put; verified reads     |
| `ProjectionStore` | Saved derived views                    | Replaceable snapshots; never the source of truth       |
| `SessionCatalog`  | Session descriptors and configs        | Write once; an identical repeated put succeeds         |

The ports are independent, so a bundle can mix backends: for example a
transactional database for the journal and the session catalog, object storage
for artifacts, and any convenient store for projections. The journal and the
artifacts it refers to are what you must not lose. Everything in the
projection store can be deleted and rebuilt from them. The ports have no
delete method, so the kernel never removes a session, an event or an
artifact.

The mailbox, the work queue and the journal lease are separate ports outside
the bundle. See [Ports outside the bundle](#ports-outside-the-bundle).

Two things carry the name sessions. `storage.sessions` is the session
catalog, a store. The `SessionManager` built over the journal and that
catalog is what creates, forks and projects sessions. In the guides a
variable named `sessions` is always a `SessionManager`, and a variable that
holds the catalog is named `catalog`.

## The journal

`JournalStore` has three methods.

| Method                               | Contract                                                                        |
| ------------------------------------ | ------------------------------------------------------------------------------- |
| `append(sessionId, input, options?)` | Adds one event at the end of the session's journal and returns the stored event |
| `read(sessionId, options?)`          | Returns the events in sequence order, optionally a range                        |
| `head(sessionId)`                    | Returns the last event, or `null` for an empty journal                          |

`append` assigns the event's `id`, its `timestamp`, a `sequence` one greater
than the head's (the first event is 1), and a `parentId` that is the head's
ID (`null` for the first event).

`options.expectedHeadId` makes the append conditional. With an event ID, the
append succeeds only if that event is the current head. With `null`, it
succeeds only if the journal is empty. When the option is omitted, there is no
check. A failed check throws `JournalConflictError`, which carries
`expectedHeadId` and `actualHeadId`, and writes nothing. The loop uses this to
detect a second writer on the same session.

`read` takes `afterSequence` and `throughSequence`. It returns the events
whose sequence is greater than `afterSequence` and at most `throughSequence`.
The loop's budget relies on this: it reads only the events it has not counted
yet.

An adapter must make these things true:

1. **The head check and the append are one atomic step.** Comparing first and
   appending afterwards lets two writers both pass the check. In SQL, use one
   transaction that locks a per-session head row, or a conditional update
   whose affected-row count proves you own the next sequence. A unique key on
   `(session_id, sequence)` is necessary and is not enough by itself.
2. **Concurrent appends to one session form one line.** Every event gets a
   distinct sequence with no gaps, and each `parentId` names the event before
   it.
3. **`append` resolves only after the event is durable**, for an adapter that
   declares itself durable.
4. **Inputs and outputs are copies.** The adapter snapshots the input before
   it awaits anything, and returns events the reader can change without
   changing what is stored.
5. **Events come back as they were stored.** Store each event as whole JSON,
   so that event types and fields the adapter does not know survive.

The helpers `createJournalEvent`, `assertExpectedJournalHead`,
`selectJournalEvents` and `validateChain` implement the event numbering, the
head check, the range selection and the chain validation, so an adapter mostly
supplies the I/O.

### The file journal

`JsonlJournalStore` keeps one file per session,
`<root>/journals/<sha256 of the session ID>/events.jsonl`, with one JSON event
per line. It appends with a sync to disk before `append` resolves, and it
validates the whole chain whenever it loads a file.

Appends made through one `JsonlJournalStore` instance are serialized for each
session. The adapter takes no lock across instances or processes: a session
may have one writer at a time, and
[Sharing a file root between processes](#sharing-a-file-root-between-processes)
says exactly what that allows.

The last line of the file gets special treatment, because a crash can cut a
write short:

| The last line                          | Reads                     | The next append                                          |
| -------------------------------------- | ------------------------- | -------------------------------------------------------- |
| Ends in a newline                      | Return it                 | Adds one line                                            |
| Is whole JSON with no newline after it | Return it: it is an event | Writes the missing newline and the new line in one write |
| Does not parse as JSON                 | Ignore it                 | Cuts the file back to the last whole line, then writes   |

Cutting off a line that does not parse removes no event. `append` resolves
only after its line is written and synced, so a partial line was never
reported as stored and no read ever returned it. A line that does not parse
anywhere before the last line is corruption, and every read of that journal
throws `invalid journal JSON at <path>:<line>`. The adapter never repairs or
rewrites a whole line.

## Artifacts

Large or binary data (screenshots, downloads, PDFs, images a model produced)
is never stored inside an event. The bytes go into the `ArtifactStore`, and
the event carries an `ArtifactRef`: the SHA-256 digest, a `sha256:<digest>`
URI, the byte count and a media type.

```ts
import {
  createMemoryStorage,
  type ImageBlock,
} from "@sagapranav/harness-kernel";

const storage = createMemoryStorage();
const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);

// Store the bytes and get back a reference.
const ref = await storage.artifacts.put(pngBytes, { mediaType: "image/png" });

// The reference, not the bytes, goes into a message or a tool result.
const block: ImageBlock = { type: "image", artifact: ref };

// Read the bytes back. The store re-checks the digest and the byte count.
const bytes = await storage.artifacts.get(ref);
```

Identical bytes always produce the same reference, so a repeated `put` is
free and journals stay small. `get` recomputes the digest and throws
`ArtifactIntegrityError` when the bytes do not match the reference. `has(ref)`
reports whether the store holds the bytes. `put` accepts a `Uint8Array` or a
string; the media type defaults to `application/octet-stream`.

`createFileStorage` writes each artifact to
`<root>/artifacts/<first two hex characters of the digest>/<digest>`. It
writes a temporary file and hard-links it into place, so a repeated or
concurrent `put` of the same bytes is safe. `createMemoryStorage` keeps the
bytes in memory.

An artifact adapter must snapshot the bytes before it awaits anything, compute
SHA-256 over exactly those bytes, make a repeated `put` succeed, verify the
digest and the byte count on every read, and return a fresh byte array. The
helpers `artifactReference` and `artifactBytes` do the hashing and the
conversion.

Sending an image or a file to a model is a separate step, described in
[PROVIDERS.md](PROVIDERS.md#images-and-files).

## Projections

A derived view (a projection, in the code) is anything computed from the
journal: token totals, an evaluation summary, a UI index. `ProjectionStore`
saves the result so the next computation can start from it instead of from
the first event.

| Method                           | Contract                                                   |
| -------------------------------- | ---------------------------------------------------------- |
| `load(sessionId, name, version)` | Returns the saved snapshot, or `null`                      |
| `save(snapshot)`                 | Replaces the snapshot with the same session, name, version |

A snapshot records how far into the journal it reaches (`throughSequence` and
`throughEventId`) next to its state. `foldProjection()` takes a saved snapshot
and applies only the later events. A projection store is a cache: the last
save wins, a lost snapshot costs a recomputation, and nothing in the journal
may depend on a snapshot being there.

## The session catalog

`SessionCatalog` holds two kinds of record: the `SessionDescriptor` of each
session and each `ImmutableRunConfig`. Both are written once. Putting the same
value again succeeds, and putting a different value under an existing ID
throws. An adapter needs a unique key plus a comparison of the stored value
(the `jsonEqual` helper), or a hash of the canonical JSON (`canonicalJson`).
`getSession(id)` and `getConfig(id)` return `null` for an ID that is not
stored.

A config is compared whole: every field counts, `createdAt` and `version`
included. A different config under a stored ID throws
`ImmutableConfigConflictError`, which names the top-level fields that
differ:

```text
immutable config conflict: support-agent-v1: createdAt differs from the config
already stored under this id. A config is stored once per id; keep its fields
constant or give the changed config a new id.
```

With more than one field the message lists them and the verb agrees:
`version, createdAt differ from the config already stored under this id`.

| On the error | Contents                                                           |
| ------------ | ------------------------------------------------------------------ |
| `configId`   | The ID both configs share                                          |
| `fields`     | The top-level fields that differ, the stored config's fields first |
| `name`       | `"ImmutableConfigConflictError"`                                   |

A field one config has and the other lacks is named, also when the one that
has it holds `null`. Test for the error with
`isImmutableConfigConflictError(error)` and read `configId` and `fields`
instead of parsing the message. The function also recognizes an error thrown
by a second copy of the kernel, for which `instanceof` is false. A catalog
adapter reports the conflict the same way:
`throw new ImmutableConfigConflictError(stored, given)`.

The usual cause is a config with a fixed `id` and `createdAt: nowIso()`. It
works with memory storage and throws on the second start with file storage.
Write a config with a fixed `id` as a constant, `createdAt` included, and
give a changed config a new `id`.

A session ID is used once. `sessions.create()` and `sessions.fork()` throw
`ImmutableSessionConflictError` when the ID they are given already has a
session. Creating the same ID twice is refused even with an identical
descriptor, because the journal already has its first event.

- Test for it with `isImmutableSessionConflictError(error)`, which also
  recognizes an error thrown by a second copy of the kernel.
- The error has `sessionId` and, as `cause`, what the adapter threw. Its
  message is `immutable session conflict: <id>`.
- The session that is there and its journal are left as they were, and a
  failed `fork()` appends nothing to the parent. To use that session, read
  it with `getSession(error.sessionId)`.
- A config conflict is checked first and throws
  `ImmutableConfigConflictError`.
- Only `SessionManager.create()` and `fork()` throw it. A catalog or a
  journal adapter that is called directly throws its own error.

A process that stops between the descriptor write and the first append
leaves a descriptor with an empty journal and no `session.started`. A later
`create()` with that ID throws the same conflict error, unless it writes an
identical descriptor (the same `createdAt` included), in which case it
appends the missing `session.started`.

### Listing sessions

`listSessions()` is an optional method. `MemorySessionCatalog` and
`FileSessionCatalog` implement it. An adapter that cannot enumerate its
sessions leaves it undefined, so check before you call it.

```ts
// Fragment: assumes storage from the first snippet.
const page = await storage.sessions.listSessions?.({ limit: 50 });
// page: { sessions: SessionDescriptor[]; nextCursor: string | null } | undefined
```

- **Order.** Oldest first by `createdAt`, with ties broken by `id`.
  `compareSessionOrder()` is the comparison.
- **Pages.** A page holds at most `limit` sessions (default 100). `nextCursor`
  is `null` when the listing is complete, and that is the only sign that it
  is: a short page with a cursor is not the end.
- **Cursors.** A cursor is an opaque string that belongs to the catalog that
  issued it. A cursor the catalog cannot have issued throws, as does a `limit`
  that is not a positive integer.
- **Stability.** A session that exists for the whole of a traversal is
  returned exactly once. One created during a traversal may be missed until
  the next traversal. Nothing is returned twice.

A listing returns descriptors only. Whether a session has finished or failed
is in its journal. An adapter that can enumerate its descriptors can call
`selectSessionPage()` for the ordering and paging; a database adapter writes
the equivalent query (`ORDER BY created_at, id`, with a binary collation on
`id`). `FileSessionCatalog` reads every descriptor file for each page, which
suits a local store and is a reason to move a large catalog to an indexed one.

## Storage profiles

`storage.profile` describes each of the four ports with a
`StorageComponentProfile`.

| Field          | Values                                                                |
| -------------- | --------------------------------------------------------------------- |
| `adapter`      | The name of the implementation                                        |
| `durability`   | `ephemeral` or `durable`                                              |
| `coordination` | `single_instance`, `single_process`, `multi_process` or `distributed` |
| `notes`        | Optional free text                                                    |

A profile is a declaration by the adapter's author, not a proof. Use the
profile to decide whether an adapter fits a deployment, and use the
conformance checks to test what it actually does.

### Sharing a file root between processes

The file adapters take no lock. What several processes may do on one root:

| Port        | `coordination`    | Safe                                                            | Not safe                                 |
| ----------- | ----------------- | --------------------------------------------------------------- | ---------------------------------------- |
| Journal     | `single_instance` | Each process writes different sessions; any process reads any   | Two writers on one session at one moment |
| Artifacts   | `multi_process`   | Everything: bytes are written once under their digest           | Nothing                                  |
| Projections | `multi_process`   | Everything: a snapshot is replaced whole, and the last one wins | Nothing                                  |
| Sessions    | `multi_process`   | Everything: each descriptor and config is written once          | Nothing                                  |
| Mailbox     | `single_instance` | One writing process per root; other processes read              | A second writing process                 |

The `coordination` value has no word for "many processes, one writer per
session", so the journal declares `single_instance` and its `notes` carry
the rule.

**Readers.** A process that reads while another writes sees whole states.
`read()` and `head()` return a whole valid prefix of the journal: a line in
flight is left out, and what was read before never changes.
`listSessions()` skips a session whose descriptor is not in place yet. An
artifact is absent or whole. A projection is the old snapshot or the new
one. Mailbox reads see a whole snapshot.

**One session, one writer at a time.** Processes may write one session one
after another: a hand-off after a process exits, or strict turns. Before
each append the adapter checks whether the file changed since it last wrote
and reads it again if so, and an append with a stale `expectedHeadId` is
refused with `JournalConflictError`.

**Two writers on one session at one moment are not prevented.**
`expectedHeadId` does not prevent it either, because the head is checked and
the line written in two steps. Both appends report success, and both lines
are on disk, whole, with the same sequence number. From then on every
`read()`, `head()` and `append()` of that session, from any process, throws
`non-contiguous sequence at <event ID>` until one of the two lines is
removed by hand. Nothing is overwritten and other sessions are unaffected:
the fault is detected loudly on the next read, not prevented. Give each
session one writer at a time with a queue or a lease your host owns, or use
a `JournalStore` with a transactional head check and a journal lease
([ORCHESTRATION.md](ORCHESTRATION.md#queue-leases-and-journal-leases)).

**The file mailbox takes one writing process per root.** `send()` and
`acknowledge()` each replace the whole snapshot, so a second writing process
loses updates silently: a message reported as sent, or an acknowledgement,
disappears with no error. A sender and a recipient in different processes
need another `MailboxStore`.

**Temporary files.** Each adapter writes a temporary file and moves it into
place. The file is named
`<target>.<sha256 of a runtime ID>.<pid>.<16 hex characters>.tmp`. One left
behind by a crash never blocks a later write and is never read. Nothing
removes leftovers.

Each port's `profile.notes` states its rule, so a host can print it
(`storage.profile.journal.notes`, `mailbox.profile.notes`):

```text
journal      Processes may write different sessions and read any session at
             once. One writer per session at a time: overlapping appends to
             one session are not prevented and leave a journal that fails to
             read. Replace for concurrent writers of one session.
artifacts    Content-addressed and written once; the same bytes from several
             processes are stored once.
projections  Last atomic replacement wins; projections are disposable.
sessions     Descriptors and configs are written once; the same value from
             several processes is stored once, a different value under the
             same id is refused.
mailbox      One writing process per root: send and acknowledge replace the
             whole snapshot, and a second writing process silently loses
             updates. Other processes may read. Atomic snapshots, O(n) I/O.
             Replace for a sender and recipient in different processes.
```

## Conformance checks

`checkHarnessStorage()` runs the contract of every port against a bundle and
returns a report. Run it in your test suite against each adapter you write.

```ts
import {
  assertStorageConformance,
  checkHarnessStorage,
  createMemoryStorage,
} from "@sagapranav/harness-kernel";

const report = await checkHarnessStorage(createMemoryStorage());
for (const check of report.checks) {
  console.log(check.passed ? "ok  " : "FAIL", check.scope, check.name);
}
assertStorageConformance(report); // throws StorageConformanceError on a failure
```

The checks write records, so point them at a disposable database or an
isolated namespace, never at production data. They cover conditional-append
conflicts, concurrent appends, read ranges, copies on input and output,
artifact integrity, replaceable projections, write-once catalog records, and
session listing. For a catalog without `listSessions()` the report holds one
check with `skipped: true` and a `note`, so the gap is visible.

Each port also has its own function, for a host that replaces one port:
`checkJournalStore`, `checkArtifactStore`, `checkProjectionStore`,
`checkSessionCatalog` and `checkRuntimeServices`.

## Runtime services

The kernel creates IDs, reads the clock and hashes bytes through
`RuntimeServices`: `createId(prefix?)`, `nowIso()` and `sha256(bytes)`. The
default uses Web Crypto, which is present in Node 20 and later, browsers, edge
runtimes and workers.

Pass your own implementation for deterministic tests, a virtual clock,
host-assigned IDs, or a runtime without Web Crypto. For full determinism, pass
the same object everywhere a `runtime` is accepted: `createMemoryStorage()` or
`createFileStorage()`, `SessionManager`, `runAgentLoop({ runtime })` and the
normalizer options. A replacement must compute real SHA-256, because
artifact addresses depend on it, and must not carry secrets.

## Ports outside the bundle

Three ports hold state that changes on a different schedule from the journal,
so they are not part of `HarnessStorage`.

| Port                 | Holds                                 | Adapters that ship                       | Guide                                |
| -------------------- | ------------------------------------- | ---------------------------------------- | ------------------------------------ |
| `MailboxStore`       | Messages between sessions, until read | `MemoryMailboxStore`, `FileMailboxStore` | [MAILBOX.md](MAILBOX.md)             |
| `WorkQueue`          | Work items, queue leases, retries     | `MemoryWorkQueue`                        | [ORCHESTRATION.md](ORCHESTRATION.md) |
| `FencedJournalStore` | A journal plus its journal lease      | `MemoryFencedJournalStore`               | [ORCHESTRATION.md](ORCHESTRATION.md) |

`FileMailboxStore` (from `/node`) is durable and takes one writing process
per root ([above](#sharing-a-file-root-between-processes)). It replaces a
flushed snapshot file atomically on each change. The
mailbox port has its own profile and its own check, `checkMailboxStore()`. The
queue and the journal lease are checked by `checkOrchestration()`.

## The portable core and the Node subpath

The portable core is everything except the `/node` subpath. It uses no Node
built-in modules and runs in browsers, edge runtimes and workers that have
ES2022 and Web Crypto. Import it from the package root.

The filesystem adapters, the file mailbox and the session viewer are in
`@sagapranav/harness-kernel/node`. Do not import that subpath from a bundle
that runs outside Node. The full list of subpaths is in [API.md](API.md).
