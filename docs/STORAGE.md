# Storage

The kernel defines what has to be saved and what guarantees the store must
give. It does not choose a database. Each kind of data is saved through a
**port**, an interface the kernel defines, and an **adapter** is one
implementation of a port. Adapters for memory and for the local filesystem
ship with the library. You write an adapter for anything else: SQLite,
Postgres, object storage, browser storage, or a remote service.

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
projection store can be deleted and rebuilt from them.

The mailbox, the work queue and the journal lease are separate ports outside
the bundle. See [Ports outside the bundle](#ports-outside-the-bundle).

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
session. The adapter takes no lock across instances or processes. Several
processes may share one root as long as each session has one writer at a time:
before each append the adapter checks whether the file changed and reloads it,
so a session can pass from one process to the next. Two writers that append to
the same session at the same moment can both succeed and write the same
sequence twice; the next read of that journal then throws. Any number of
processes may read. For several writers on one session, use a journal with a
transactional head check and a journal lease
([ORCHESTRATION.md](ORCHESTRATION.md#queue-leases-and-journal-leases)).

A crash in the middle of a write can leave a partial last line. The adapter
handles exactly that case: reads ignore a last line that is not complete
JSON, and the next append cuts the file back to the end of the last complete
line before it writes. This removes no event. `append` resolves only after
its line is written and synced, so a partial line was never reported as
stored and no read ever returned it. A line that does not parse anywhere
before the last line is corruption, and every read of that journal throws.
The adapter never repairs or rewrites a complete line.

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

A profile is a declaration by the adapter's author, not a proof. The file
bundle declares its journal `single_instance` and its other three ports
`multi_process`. Use the profile to decide whether an adapter fits a
deployment, and use the conformance checks to test what it actually does.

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

`FileMailboxStore` (from `/node`) is durable and takes one writing instance
per root. It replaces a flushed snapshot file atomically on each change. The
mailbox port has its own profile and its own check, `checkMailboxStore()`. The
queue and the journal lease are checked by `checkOrchestration()`.

## The portable core and the Node subpath

The portable core is everything except the `/node` subpath. It uses no Node
built-in modules and runs in browsers, edge runtimes and workers that have
ES2022 and Web Crypto. Import it from the package root.

The filesystem adapters, the file mailbox and the session viewer are in
`@sagapranav/harness-kernel/node`. Do not import that subpath from a bundle
that runs outside Node. The full list of subpaths is in [API.md](API.md).

## What stays with the host

- The choice of database, and writing and qualifying its adapters.
- Backups, retention and deletion. The ports have no delete method, so the
  kernel never removes a session, an event or an artifact.
- Access control and encryption for what is stored.
