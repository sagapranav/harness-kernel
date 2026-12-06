# Storage and runtime ports

Harness Kernel defines persistence semantics, not a database choice. The same
protocol can run over memory, a local filesystem, SQLite, Postgres, object
storage, browser storage, a worker-local service, or a remote persistence API.

## Portable and host-specific imports

The root package and every subpath except `/node` contain no Node built-ins:
`…/protocol`, `…/journal`, `…/execution`, `…/artifacts`, `…/conformance`,
`…/json`, `…/projection`, `…/providers`, `…/runtime`, `…/loop`, `…/work`,
`…/orchestration`, `…/sessions`, `…/storage`, and `…/telemetry` all run in
browsers, edge runtimes, and workers with ES2022 and Web Crypto.

Node filesystem implementations are isolated behind:

```ts
import { createFileStorage } from "@sagapranav/harness-kernel/node";

const storage = createFileStorage("./harness-data");
```

Do not import `/node` from browser, edge, worker, or other non-Node bundles.

## Complete storage bundle

`HarnessStorage` groups four independently replaceable ports:

| Port              | Required semantics                                                |
| ----------------- | ----------------------------------------------------------------- |
| `JournalStore`    | Linear per-session log and atomic conditional append              |
| `ArtifactStore`   | SHA-256 addressing, idempotent put, verified immutable bytes      |
| `ProjectionStore` | Replaceable versioned snapshots; never authoritative              |
| `SessionCatalog`  | Write-once configs and descriptors; identical puts are idempotent |

`SessionCatalog` may also list its sessions; that method is optional
([Listing sessions](#listing-sessions)).

The ports may use different backends. A common production layout is:

- Postgres or a transactional KV store for journals and session metadata;
- object storage for artifacts;
- Redis, SQLite, a search index, or normal database tables for projections.

The raw journal and referenced artifacts are the recovery boundary.
Projections may be deleted and rebuilt.

## Storage profiles

Each bundle carries a descriptive `StorageProfile`. Capabilities are declared
per port because one harness may mix a distributed journal, object artifacts,
ephemeral projections, and a transactional session catalog:

- `adapter`: the concrete implementation;
- `durability`: `ephemeral` or `durable`;
- `coordination`: `single_instance`, `single_process`, `multi_process`, or
  `distributed`.

Profiles are operational declarations, not proof. Run conformance checks
against the actual deployed adapter.

```ts
import {
  assertStorageConformance,
  checkHarnessStorage,
} from "@sagapranav/harness-kernel/conformance";

const report = await checkHarnessStorage(freshTestStorage);
assertStorageConformance(report);
```

The suite writes records. Use a disposable database, isolated namespace, or CI
tenant. It checks append conflicts, concurrent conditional-append exclusivity,
concurrent linearization, reads that honor `afterSequence` and
`throughSequence`, defensive copies, content integrity, replaceable
projections, immutable catalog values, and session listing where the catalog
offers it. The read bounds matter because
the loop's budget reads only the events it has not yet counted. Adapter-building helpers —
`createJournalEvent`, `assertExpectedJournalHead`, `selectJournalEvents`,
`validateChain`, `artifactReference`, `artifactBytes`, and the `canonicalJson`
/ `jsonEqual` utilities — implement the fiddly parts of these contracts so a
new adapter mostly supplies I/O.

## Journal implementations

`expectedHeadId` is not an advisory preflight. A durable implementation must
compare the current head and append the next event atomically.

`read()` must honor its bounds: `afterSequence` excludes events at or before
it, and `throughSequence` excludes events after it. `selectJournalEvents`
implements the selection, and `checkJournalStore()` checks it.

For SQL, use one transaction and protect a per-session head row, or use a
conditional update whose affected-row count proves ownership of the next
sequence. A unique key on `(session_id, sequence)` is necessary but is not by
itself sufficient to implement `expectedHeadId`.

The included `JsonlJournalStore` is a single-instance reference adapter. It
serializes calls made through that instance, syncs appended bytes, and keeps a
per-session tail cache so steady-state appends do not re-read the file. A
partial final line left by a crash mid-write is ignored by reads and truncated
before the next append; corruption anywhere before the final line still fails
loudly. It is not a distributed lock and must not have multiple writers for
one root.

## Artifact implementations

The digest is part of the protocol. An adapter must:

1. snapshot caller bytes before awaiting external work;
2. compute SHA-256 over those exact bytes;
3. make repeated puts idempotent;
4. verify digest and byte count on reads;
5. return a fresh byte array rather than mutable internal state.

Provider snapshots and large tool outputs can be offloaded before their
references are appended to the journal.

### Images, files, and other large payloads

Binary and large payloads never live inside events. The flow is always the
same:

1. `artifacts.put(bytes, { mediaType })` stores the bytes and returns an
   `ArtifactRef` — the SHA-256 digest, a `sha256:<digest>` URI, the byte
   count, and the media type. Identical bytes always produce the same
   reference, so puts are idempotent and duplicates are free.
2. The event carries only that reference, inside an `image` or `file` content
   block (`{ type: "image", artifact: ref }`). Journals stay small and
   text-only.
3. `artifacts.get(ref)` resolves the bytes back and re-checks the digest and
   byte count, so silent corruption fails loudly.

`createFileStorage` writes the bytes to
`<root>/artifacts/<first-two-hex-of-digest>/<digest>` with an atomic,
idempotent hard-link write; `createMemoryStorage` keeps them in memory. Either
way the journal only ever holds the reference.

Encoding an image or file back to a provider is a separate step: a provider
needs a URL, a file id, or base64, and the synchronous encoders cannot read the
artifact store. Resolve the bytes first with
`inlineArtifactBytes(messages, artifacts)` — it fetches each image/file's bytes
(including images nested in tool results) and attaches base64 the encoders emit
as a provider image payload. Anthropic accepts the image inside the tool result
directly. A Chat Completions tool message carries text only, so there a
tool-produced image is relayed in a following user message, which
`toOpenAIChatInput(messages, { toolResultImages: "relay" })` does. Without
resolution the encoders throw (or emit an explicit placeholder under
`unencodable: "describe"`) rather than dropping the image. See
[PROVIDERS.md](PROVIDERS.md#passing-images-and-files-to-the-model).

## Projection implementations

Projection storage is a cache. Replacing a snapshot is allowed. Treat the tuple
`(sessionId, name, version)` as its identity and retain the raw-journal boundary
`(throughSequence, throughEventId)` with the state.

Never make progress in the raw journal depend on projection availability.

## Session catalog implementations

Configs and session descriptors are immutable values. An identical repeated
put succeeds; a different value under the same ID fails. Implement this with a
unique key plus semantic comparison or a canonical content hash.

### Listing sessions

`listSessions()` is an optional method of the port. A catalog that can
enumerate its descriptors implements it; one that cannot leaves it undefined,
and a caller checks before calling. `MemorySessionCatalog` and
`FileSessionCatalog` both implement it.

```ts
const sessions: SessionDescriptor[] = [];
if (storage.sessions.listSessions !== undefined) {
  let cursor: string | undefined;
  do {
    const page = await storage.sessions.listSessions({ limit: 200, cursor });
    sessions.push(...page.sessions);
    cursor = page.nextCursor ?? undefined;
  } while (cursor !== undefined);
}
```

The contract every implementation keeps:

- **Order.** Oldest first: ascending by the instant `createdAt` names, with
  ties broken by `id` in Unicode code point order, which is the order of the
  ids' UTF-8 bytes. Two spellings of one instant (`…T00:00:00Z` and
  `…T01:00:00+01:00`) tie. `compareSessionOrder()` is that comparison.
  Newest-first is not offered; read to the end and reverse.
- **Pages.** A page holds at most `limit` sessions (default
  `DEFAULT_SESSION_PAGE_SIZE`, 100). `limit` must be a positive safe integer
  and anything else throws, `null` included; only an omitted `limit` means
  the default. `nextCursor` is `null` when the listing is
  complete and is the only sign of that: an adapter may return a short page
  with a cursor. The two reference adapters fill every page but the last.
- **Cursors** are opaque strings that belong to the catalog that issued
  them. A cursor the catalog cannot have issued throws; it is never treated
  as the start of the listing or as some nearby position. The two reference
  adapters enforce that as far as it can be checked without keeping state:
  their cursor names the last session of its page in one canonical spelling,
  so a string in any other form, or one that names no session in the
  catalog, is rejected. A string that happens to name an existing session
  exactly is a position the catalog could have issued and is accepted.
  Sessions are never deleted, so an issued cursor does not expire.
- **Stability.** Descriptors never change, so the order never changes. A
  session that exists for the whole of a traversal is returned exactly once.
  A session put while a traversal is under way is returned if it sorts after
  the page already read, and is otherwise missed until the next traversal.
  Nothing is returned twice. A listing is not a snapshot, and with clocks
  that disagree a new session can sort before an older one.
- **Copies.** Returned descriptors are isolated copies, as with
  `getSession()`.

Listing returns descriptors only. Whether a session has run, finished, or
failed is in its journal; fold that with a projection.

`selectSessionPage(descriptors, options)` implements the order, the limit,
and a cursor for an adapter that can enumerate its descriptors; a database
adapter instead writes the keyset query (`ORDER BY created_at, id`, with a
binary collation on `id`) and its own cursor. `FileSessionCatalog` reads
every descriptor file for each page, so one page costs a small read per
session in the catalog; that is acceptable for a local reference and is the
reason to move a large catalog to an indexed store. It skips a directory
whose descriptor has not been linked yet (a put in flight, or one a crash
interrupted) and fails on a descriptor it cannot parse or that sits under
another session's key.

`checkSessionCatalog()` checks the order, paging, copies, and limit
validation of an adapter that implements `listSessions()`. For one that does
not, it adds one check with `skipped: true`, `passed: true`, and a `note`
saying what was not checked, so a report shows the gap instead of passing
silently.

## Runtime services

`RuntimeServices` supplies:

- opaque ID creation;
- wall-clock ISO timestamps;
- SHA-256 hashing.

The default uses Web Crypto and therefore works in modern Node, browsers, edge
runtimes, and workers. Inject a replacement for deterministic tests, virtual
clocks, host-provided identity, FIPS-specific hashing, or runtimes without Web
Crypto.

Pass the same runtime instance to storage, `SessionManager`,
`runAgentLoop({ runtime })`, and provider normalization options when complete
determinism is required.

Runtime services must not contain secrets and must not silently weaken SHA-256
content addressing.

## Mailbox persistence

`MailboxStore` is a separate operational port with its own
`StorageComponentProfile`; existing `HarnessStorage` bundles do not change.
`MemoryMailboxStore` is ephemeral. `FileMailboxStore` from `/node` is a durable,
single-instance reference using flushed atomic snapshot replacement. It is not
a distributed database and requires persistent filesystem storage.

The portable handoff does not assume a transaction spanning mailbox and journal:
append the recipient observation first, then acknowledge; recover a lost ack by
matching the immutable envelope in raw journal history. Database adapters may
supply stronger shared-transaction integration, but separately awaited port calls
are not atomic. Run `checkMailboxStore()` and read [MAILBOX.md](MAILBOX.md) for
storage semantics, acknowledgement trust, crash windows, and wake recovery.

## Operational execution state

The work queue is intentionally not a fifth `HarnessStorage` port. Queue
delivery attempts, visibility leases, continuations, and dead-letter state are
operational execution state with different consistency and lifecycle needs.
Use `WorkQueue` for that plane.

Multi-machine workers also need `FencedJournalStore`. Queue fencing prevents a
stale acknowledgement; journal fencing prevents a stale process from writing
semantic history after another worker owns the session. See
[ORCHESTRATION.md](ORCHESTRATION.md).
