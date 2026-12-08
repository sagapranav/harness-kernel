# Harness Kernel

A TypeScript library that records everything an AI agent does in a
crash-safe journal and runs the model-and-tools loop that writes it. You
supply the model call and the tools.

**Status:** version 0.3.2. ESM only, Node.js 20 or newer, no runtime
dependencies, [MIT](LICENSE). Installed from GitHub; not published to npm.

## What it is

A harness is the program around a model: it calls the model, runs its tools,
and keeps the record. Harness Kernel is the part of that program that has to
be right and is the same for every agent:

- a journal: one append-only list of events per session, never edited;
- a loop, `runAgentLoop()`, that calls your model, runs your tools, and
  writes each step to the journal before the next step depends on it;
- recovery: after a crash or a pause, the same call picks the session up
  from its journal;
- interfaces for storage, queues, and messaging between sessions, with
  in-memory and local-file implementations, and converters for the OpenAI
  and Anthropic message formats.

Use it if you are building a harness and want sessions that survive crashes,
can be audited, and are not tied to one provider, database, or queue. It is
not an agent framework, a tool library, or a model gateway;
[docs/SCOPE.md](docs/SCOPE.md) draws the line.

## What you supply

1. A `ModelInvoker`: the function that sends a request to your provider and
   returns the reply. The kernel never calls a model itself.
2. An `ActionExecutor`: the function that runs a tool call and returns a
   receipt.
3. Storage beyond memory and local files, if you need it.

## Install

```bash
npm install github:sagapranav/harness-kernel#v0.3.2
```

Release tags are named `vX.Y.Z`; pin one so an install does not move when
the repository does. Import from `@sagapranav/harness-kernel`. The package is
built from source when it is installed. The Node filesystem adapters and the
viewer are under `@sagapranav/harness-kernel/node`; everything else runs in
any runtime with ES2022 and Web Crypto.

## Quickstart

One session, one tool, a scripted stand-in for the model, and storage in
local files. Save it as `quickstart.mts` and run `node quickstart.mts` (Node
22.18 or newer runs TypeScript directly; on Node 20, compile it with `tsc`
first).

```ts
import {
  SessionManager,
  runAgentLoop,
  userMessage,
  type ActionExecutor,
} from "@sagapranav/harness-kernel";
import { createFileStorage } from "@sagapranav/harness-kernel/node";
import { scriptedModel } from "@sagapranav/harness-kernel/testing";

const { journal, sessions: catalog } = createFileStorage("./harness-data");
const sessions = new SessionManager(journal, catalog);
const config = {
  id: "quickstart-v1",
  version: 1,
  createdAt: "2026-01-01T00:00:00.000Z",
  provider: { provider: "example", model: "scripted" },
  tools: [{ name: "add", description: "Add a and b.", inputSchema: {} }],
};

// A stand-in for a real model: one scripted reply per model call, in order.
const model = scriptedModel([
  { toolCalls: [{ id: "call-1", name: "add", input: { a: 2, b: 3 } }] },
  "2 + 3 = 5.",
  "Doubled, that is 10.",
]);
const actions: ActionExecutor = {
  async execute({ invocationId, call }) {
    const { a, b } = call.input as { a: number; b: number };
    const content = [{ type: "text" as const, text: String(a + b) }];
    return { invocationId, status: "succeeded", content };
  },
};

const session = await sessions.create(config);
const run = () =>
  runAgentLoop({ sessionId: session.id, config, journal, model, actions });

await journal.append(session.id, userMessage("What is 2 + 3?"));
console.log(await run());
console.log((await journal.read(session.id)).map((event) => event.type));

// To continue a session, append a message and call the loop again.
await journal.append(session.id, userMessage("And doubled?"));
console.log(await run());
```

It prints the outcome of the first loop call, the type of every event the
session's journal holds on disk at that point, and the outcome of the second
loop call:

```text
{ status: 'completed', turns: 2 }
[
  'session.started',
  'message.appended',
  'model.call.started',
  'model.call.completed',
  'message.appended',
  'action.started',
  'action.completed',
  'message.appended',
  'model.call.started',
  'model.call.completed',
  'message.appended',
  'run.completed'
]
{ status: 'completed', turns: 1 }
```

The outcome does not carry the model's answer. The answer is the last
assistant message in the journal, and
[docs/LOOP.md](docs/LOOP.md#outcomes) has the lines that read it.

`scriptedModel()` comes from the `/testing` subpath, which holds stand-ins
for tests and examples; it is the one line to replace. To write a real
`ModelInvoker`, see
[docs/MODEL-AND-TOOLS.md](docs/MODEL-AND-TOOLS.md) and
[docs/PROVIDERS.md](docs/PROVIDERS.md).

To resume a session after a crash or a `checkpointed` outcome, call
`runAgentLoop()` again with the same session ID and append nothing. The loop
reads the journal, repairs what was interrupted, and continues
([docs/LOOP.md](docs/LOOP.md#resuming)).

## Five things to know

1. **A session is one agent conversation with its own journal.** A journal
   is an append-only list of events; nothing in it is ever edited.
2. **The journal is the only source of truth.** What the model sees on the
   next turn is computed from it every time.
3. **`runAgentLoop()` returns an outcome, and you call it again to
   continue.** The outcome is `completed`, `checkpointed`, `failed`,
   `cancelled`, or `limited`. Nothing is kept in memory between calls. A
   `run.completed` event is written at the end of every loop call, whatever
   the outcome; the name does not mean a run finished.
4. **Every tool call leaves a receipt, so nothing runs twice.** The loop
   records that a tool call started before it runs and what it returned
   after. Following a crash it does not run a started call again; it asks
   your code what happened.
5. **Everything derived can be rebuilt.** Token and cost totals, the
   transcript page, and exports are computed from the journal and can be
   deleted and computed again.

[docs/CONCEPTS.md](docs/CONCEPTS.md) explains each of these, defines every
term the guides use, and lists the rules that hold in every version.

## What ships and what you build

| Area              | Ships in the package                                                         | You build                                       |
| ----------------- | ---------------------------------------------------------------------------- | ----------------------------------------------- |
| Loop              | `runAgentLoop()` and crash recovery                                          | The `ModelInvoker` and the `ActionExecutor`     |
| Providers         | Converters for OpenAI Responses, Chat Completions, and Anthropic Messages    | The HTTP or SDK call, retries, credentials      |
| Tools             | The tool definition type and the receipt record                              | Every tool                                      |
| Storage           | Memory storage, local-file storage for one machine, and conformance checks   | A database or object-store adapter              |
| Queue and workers | The queue interface, an in-memory queue, a one-delivery worker, and leases   | A durable queue adapter and the polling process |
| Approvals         | A hook that is asked before each tool call, and the journaled decisions      | The rules, the approval screen, the answers     |
| Spend limits      | A budget that stops the loop                                                 | Prices for calls the provider did not price     |
| Evaluation        | Events for feedback and verdicts, and a summary computed from them           | The checks and the judges                       |
| Viewing           | A static HTML transcript page for one session, and export to the ATIF format | Any interactive UI or dashboard                 |

The file storage lets several processes share one folder as long as each
session has one writer at a time; [docs/STORAGE.md](docs/STORAGE.md) has the
exact contract.

## Optional layers

The quickstart uses the whole core. Add a layer when you need it.

| Layer                           | When you need it                                                     | Guide                                                |
| ------------------------------- | -------------------------------------------------------------------- | ---------------------------------------------------- |
| Approvals and budgets           | A rule or a person must approve tool calls, or spend must be capped  | [docs/GUARDS.md](docs/GUARDS.md)                     |
| Cut-off recovery                | The model's output is cut off inside an answer or a tool call        | [docs/CUTOFF.md](docs/CUTOFF.md)                     |
| Cost and token totals           | You want to know what a session used and cost                        | [docs/TELEMETRY.md](docs/TELEMETRY.md)               |
| Prompt caching                  | You place cache breakpoints or read cache hit figures                | [docs/CACHING.md](docs/CACHING.md)                   |
| Child sessions                  | An agent hands part of its work to another agent                     | [docs/LOOP.md](docs/LOOP.md#running-a-child-session) |
| Mailboxes                       | Sessions send each other notes or results while they run             | [docs/MAILBOX.md](docs/MAILBOX.md)                   |
| Queue, workers, and leases      | Work runs in background workers or on several machines               | [docs/ORCHESTRATION.md](docs/ORCHESTRATION.md)       |
| Feedback and evaluation records | You record ratings, verdicts, the starting environment, file changes | [docs/RECORD.md](docs/RECORD.md)                     |
| Transcript viewer               | You want to read a finished session as a page                        | [docs/INSPECTING.md](docs/INSPECTING.md)             |
| ATIF export                     | Another tool should read your sessions as trajectories               | [docs/EXPORT.md](docs/EXPORT.md)                     |

## Documentation

The docs, the source, and the examples ship inside the package, so they are
also in `node_modules/@sagapranav/harness-kernel/` of any project that
installs it. The guide for each optional layer is linked from the table
above; the rest are here. To build on the library, read this file, then
LOOP and MODEL-AND-TOOLS, then the guide for each layer you need.
[AGENTS.md](AGENTS.md) is only for changing the library.

| Reader       | Document                                                       | What it covers                                                      |
| ------------ | -------------------------------------------------------------- | ------------------------------------------------------------------- |
| Using it     | [docs/LOOP.md](docs/LOOP.md)                                   | Every loop option and outcome, resuming, running a child session    |
|              | [docs/MODEL-AND-TOOLS.md](docs/MODEL-AND-TOOLS.md)             | Writing the model invoker and the tool executor                     |
|              | [docs/PROVIDERS.md](docs/PROVIDERS.md)                         | Converting to and from provider formats, streaming, images, files   |
|              | [docs/EVENTS.md](docs/EVENTS.md)                               | Reference: every event type and its data                            |
|              | [docs/CONCEPTS.md](docs/CONCEPTS.md)                           | The mental model, the glossary for every term, the invariants       |
|              | [docs/INSPECTING.md](docs/INSPECTING.md)                       | Seeing what a session did                                           |
|              | [docs/API.md](docs/API.md)                                     | Every subpath and every export, one line each                       |
|              | [examples/README.md](examples/README.md)                       | Runnable programs; `npm run examples` runs all that need no network |
|              | [docs/ADOPTION.md](docs/ADOPTION.md)                           | Only for a harness that already exists: adding the kernel in steps  |
| Deploying it | [docs/STORAGE.md](docs/STORAGE.md)                             | The storage interfaces, the shipped adapters, writing your own      |
|              | [docs/ORCHESTRATION.md](docs/ORCHESTRATION.md)                 | Queues, workers, leases, running on several machines                |
|              | [docs/MAILBOX.md](docs/MAILBOX.md)                             | Messages between sessions                                           |
| Changing it  | [ARCHITECTURE.md](ARCHITECTURE.md)                             | Why it is built this way                                            |
|              | [docs/SCOPE.md](docs/SCOPE.md)                                 | What belongs in the kernel and what does not                        |
|              | [AGENTS.md](AGENTS.md)                                         | The rules for a change, the commands, where each thing lives        |
|              | [docs/internals/CRASH-CASES.md](docs/internals/CRASH-CASES.md) | What the loop does when the journal ends after each event           |
|              | [docs/internals/INVARIANTS.md](docs/internals/INVARIANTS.md)   | Every rule that holds in every version, with the test that pins it  |
|              | [CHANGELOG.md](CHANGELOG.md)                                   | What each version added                                             |

Coding agents: to build on the library, read this file, then
[docs/LOOP.md](docs/LOOP.md) and
[docs/MODEL-AND-TOOLS.md](docs/MODEL-AND-TOOLS.md), then one guide for each
layer you need, with [docs/EVENTS.md](docs/EVENTS.md) as the reference and
[docs/CONCEPTS.md](docs/CONCEPTS.md) for terms. To change the library, read
[AGENTS.md](AGENTS.md); a builder does not need it.
