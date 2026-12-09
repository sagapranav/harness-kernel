# See what a run did

Everything a session did is in its journal, so every way of looking at a run
is a way of reading the journal. There are five, shortest first.

## Read the journal and print it

```ts
import { createFileStorage } from "@sagapranav/harness-kernel/node";

const storage = createFileStorage("./harness-data"); // the folder the run used
const page = await storage.sessions.listSessions?.({ limit: 20 });
for (const session of page?.sessions ?? []) {
  console.log(`\n${session.id}  ${session.purpose ?? ""}`);
  for (const event of await storage.journal.read(session.id)) {
    console.log(event.sequence, event.timestamp, event.type);
  }
}
```

Sessions are listed oldest first; pass `page.nextCursor` back as `cursor` to
read on ([STORAGE.md](STORAGE.md#listing-sessions)). To see one event in
full, print `event.data` with `console.dir(event.data, { depth: null })`.
[EVENTS.md](EVENTS.md) says what each event type carries, and
`eventData()` reads it with its type
([EVENTS.md](EVENTS.md#reading-event-data)). Two that answer
most questions: the last `run.completed` event holds the outcome of the most
recent loop call in `data.outcome`, and each `message.appended` event holds
one message of the conversation in `data.message`.

### Where the files are

`createFileStorage(root)` writes plain files under `root`:

| Path                                                                       | Holds                                     |
| -------------------------------------------------------------------------- | ----------------------------------------- |
| `journals/<sha256 of session ID>/events.jsonl`                             | The journal: one event per line, in order |
| `catalog/sessions/<sha256 of session ID>/session.json`                     | The session descriptor                    |
| `catalog/configs/<sha256 of config ID>.json`                               | One config                                |
| `artifacts/<first two characters of the digest>/<SHA-256 digest>`          | The bytes of one artifact                 |
| `projections/<sha256 of session ID>/<sha256 of view name>-v<version>.json` | A saved snapshot of a derived view        |

A derived view (a projection, in the code) is anything computed from a
journal, such as the telemetry summary. Folder names are SHA-256 hashes
because a session ID may be any string, so a journal cannot be found by its
session ID by eye. Two ways to find one:

- The first line of every `events.jsonl` is the `session.started` event,
  which contains the session ID: `head -n 1 journals/*/events.jsonl`.
- Hash the ID yourself: `printf %s "<session ID>" | shasum -a 256` (or
  `sha256sum`).

A mailbox is not part of this bundle; `FileMailboxStore` takes its own folder
([MAILBOX.md](MAILBOX.md)).

Reading these files from another process while a host is running is safe: a
reader sees whole events and whole files, never a line in flight. Do not
append to a session another process is writing. Files ending in `.tmp` are
leftovers of an interrupted write and are never read
([STORAGE.md](STORAGE.md#sharing-a-file-root-between-processes)).

## List the tool calls

`projectToolCalls(events)` returns every tool call of a journal with what
happened to it: whether it ran, what the gate decided, its receipt, its
result, and one `status` word
([EVENTS.md](EVENTS.md#pairing-calls-with-their-facts)).

## Summarize what it cost

`telemetryProjection` adds up a journal's model calls, tokens, cost, and tool
calls into one summary. [TELEMETRY.md](TELEMETRY.md) has the snippet and
every field.

## Render the HTML viewer

`renderSessionViewer()` turns a session into one HTML page that opens from
disk: no server, no network, no dependencies.

```ts
import { writeFile } from "node:fs/promises";
import {
  createFileStorage,
  renderSessionViewer,
} from "@sagapranav/harness-kernel/node";

const storage = createFileStorage("./harness-data");
const sessionId = process.argv[2]!;
const html = await renderSessionViewer(storage, sessionId);
await writeFile("session-viewer.html", html);
```

It reads the journal, the config, the telemetry summary, and every child
session it finds through `child.started` and `child.completed` events. It
works with any storage bundle, including `createMemoryStorage()`. The third
argument is optional:

| Option            | Default                  | Effect                                           |
| ----------------- | ------------------------ | ------------------------------------------------ |
| `inlineImages`    | `true`                   | Embed image artifacts in the page so they render |
| `maxImageBytes`   | 4 MB (`4 * 1024 * 1024`) | Skip any single image larger than this           |
| `includeChildren` | `true`                   | Include child sessions, and their children       |
| `title`           | `Harness session <id>`   | The page title                                   |

The page has three tabs:

| Tab        | Shows                                                                                        |
| ---------- | -------------------------------------------------------------------------------------------- |
| Overview   | Session, model configuration, system prompt, tools, first user message, totals, last outcome |
| Transcript | The conversation, turn by turn, with each tool call shown beside its arguments and result    |
| Raw        | Every event as JSON, with its sequence, type, and category                                   |

The totals on the Overview tab are the telemetry summary: model calls, tool
calls, tokens, cost, tool failures, and stop reasons. In the Transcript tab,
text renders as Markdown; each turn, tool call, and large code block
collapses on its own; and reasoning, images, and a telemetry line for each
turn are shown in place. A session switcher and links in the transcript move
into a child session and back. An image that is too large, or whose artifact
is missing, shows as a reference.

`collectSessionBundle(storage, sessionId, options?)` returns the same data as
a plain object for a host that builds its own page: `rootSessionId`,
`sessions` (for each session ID its `descriptor`, `config`, `events`,
`telemetry`, and `childIds`), and `images` (data URLs by digest).

The page is computed from the journal, which stays the source of truth.
[`examples/render-viewer.ts`](../examples/render-viewer.ts) builds a parent
and a child session in memory and renders them.

## Export to ATIF

`toAtifTrajectory()` converts one session into an ATIF document, the JSON
format that trajectory viewers, dataset tools, and training pipelines read.
See [EXPORT.md](EXPORT.md).
