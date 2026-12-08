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
npm install github:sagapranav/harness-kernel
```

Import from `@sagapranav/harness-kernel`. The package is built from source
when it is installed. The Node filesystem adapters and the viewer are under
`@sagapranav/harness-kernel/node`; everything else runs in any runtime with
ES2022 and Web Crypto.

## Quickstart

One session, one tool, a scripted stand-in for the model, and storage in
local files. Save it as `quickstart.mts` and run `node quickstart.mts` (Node
22.18 or newer runs TypeScript directly; on Node 20, compile it with `tsc`
first).

```ts
import {
  SessionManager,
  createId,
  messageEvent,
  nowIso,
  runAgentLoop,
  type ContentBlock,
} from "@sagapranav/harness-kernel";
import { createFileStorage } from "@sagapranav/harness-kernel/node";

const storage = createFileStorage("./harness-data");
const sessions = new SessionManager(storage.journal, storage.sessions);
const provider = { provider: "example", model: "scripted" };
const config = {
  id: createId("config"),
  version: 1,
  createdAt: nowIso(),
  provider,
  tools: [{ name: "add", description: "Add a and b.", inputSchema: {} }],
};
const message = (role: "user" | "assistant", content: ContentBlock[]) => ({
  id: createId("msg"),
  role,
  createdAt: nowIso(),
  content,
});

// A stand-in for a real model: one scripted reply per model call, in order.
const script: ContentBlock[][] = [
  [{ type: "tool_call", id: "call-1", name: "add", input: { a: 2, b: 3 } }],
  [{ type: "text", text: "2 + 3 = 5." }],
];

const session = await sessions.create(config);
const question = message("user", [{ type: "text", text: "What is 2 + 3?" }]);
await storage.journal.append(session.id, messageEvent(question));

const outcome = await runAgentLoop({
  sessionId: session.id,
  config,
  journal: storage.journal,
  model: {
    async invoke() {
      const content = script.shift() ?? [{ type: "text", text: "Done." }];
      const stopReason = content[0]?.type === "tool_call" ? "tool_use" : "end";
      const usage = { inputTokens: 0, outputTokens: 0 };
      return {
        message: message("assistant", content),
        telemetry: { ...provider, latencyMs: 0, stopReason, usage },
      };
    },
  },
  actions: {
    async execute({ invocationId, call }) {
      const { a, b } = call.input as { a: number; b: number };
      const content: ContentBlock[] = [{ type: "text", text: `${a + b}` }];
      return { invocationId, status: "succeeded", content };
    },
  },
});

const events = await storage.journal.read(session.id);
const types = events.map((event) => event.type);
console.log(outcome, types);
```

It prints the outcome and the type of every event the session's journal now
holds on disk:

```text
{ status: 'completed', turns: 2 } [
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
```

To resume a session after a crash or a `checkpointed` outcome, call
`runAgentLoop()` again with the same session ID. The loop reads the journal,
repairs what was interrupted, and continues. To write a real `ModelInvoker`,
see [docs/MODEL-AND-TOOLS.md](docs/MODEL-AND-TOOLS.md) and
[docs/PROVIDERS.md](docs/PROVIDERS.md).

## Five things to know

1. **A session is one agent conversation with its own journal.** A journal
   is an append-only list of events; nothing in it is ever edited.
2. **The journal is the only source of truth.** What the model sees on the
   next turn is computed from it every time.
3. **`runAgentLoop()` returns an outcome, and you call it again to
   continue.** The outcome is `completed`, `checkpointed`, `failed`,
   `cancelled`, or `limited`. Nothing is kept in memory between calls.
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
| Storage           | Memory storage, single-process file storage, and conformance checks          | A database or object-store adapter              |
| Queue and workers | The queue interface, an in-memory queue, a one-delivery worker, and leases   | A durable queue adapter and the polling process |
| Approvals         | A hook that is asked before each tool call, and the journaled decisions      | The rules, the approval screen, the answers     |
| Spend limits      | A budget that stops the loop                                                 | Prices for calls the provider did not price     |
| Evaluation        | Events for feedback and verdicts, and a summary computed from them           | The checks and the judges                       |
| Viewing           | A static HTML transcript page for one session, and export to the ATIF format | Any interactive UI or dashboard                 |

## Optional layers

The quickstart uses the whole core. Add a layer when you need it.

| Layer                           | When you need it                                                     | Guide                                          |
| ------------------------------- | -------------------------------------------------------------------- | ---------------------------------------------- |
| Approvals and budgets           | A rule or a person must approve tool calls, or spend must be capped  | [docs/GUARDS.md](docs/GUARDS.md)               |
| Cut-off recovery                | The model's output is cut off inside an answer or a tool call        | [docs/CUTOFF.md](docs/CUTOFF.md)               |
| Cost and token totals           | You want to know what a session used and cost                        | [docs/TELEMETRY.md](docs/TELEMETRY.md)         |
| Prompt caching                  | You place cache breakpoints or read cache hit figures                | [docs/CACHING.md](docs/CACHING.md)             |
| Child sessions                  | An agent hands part of its work to another agent                     | [docs/LOOP.md](docs/LOOP.md)                   |
| Mailboxes                       | Sessions send each other notes or results while they run             | [docs/MAILBOX.md](docs/MAILBOX.md)             |
| Queue, workers, and leases      | Work runs in background workers or on several machines               | [docs/ORCHESTRATION.md](docs/ORCHESTRATION.md) |
| Feedback and evaluation records | You record ratings, verdicts, the starting environment, file changes | [docs/RECORD.md](docs/RECORD.md)               |
| Transcript viewer               | You want to read a finished session as a page                        | [docs/INSPECTING.md](docs/INSPECTING.md)       |
| ATIF export                     | Another tool should read your sessions as trajectories               | [docs/EXPORT.md](docs/EXPORT.md)               |

## Documentation

The docs, the source, and the examples ship inside the package, so they are
also in `node_modules/@sagapranav/harness-kernel/` of any project that
installs it.

| Reader       | Document                                                       | What it covers                                                               |
| ------------ | -------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| Using it     | [docs/CONCEPTS.md](docs/CONCEPTS.md)                           | The mental model, the glossary, the invariants. Read this first              |
|              | [docs/LOOP.md](docs/LOOP.md)                                   | Every loop option and outcome, resuming, running a child session             |
|              | [docs/MODEL-AND-TOOLS.md](docs/MODEL-AND-TOOLS.md)             | Writing the model invoker and the tool executor                              |
|              | [docs/PROVIDERS.md](docs/PROVIDERS.md)                         | Converting to and from provider formats, streaming, images, files            |
|              | [docs/EVENTS.md](docs/EVENTS.md)                               | Every event type and its data                                                |
|              | [docs/INSPECTING.md](docs/INSPECTING.md)                       | Seeing what a session did                                                    |
|              | [docs/ADOPTION.md](docs/ADOPTION.md)                           | Adding the kernel to a harness you already have                              |
|              | [docs/API.md](docs/API.md)                                     | Every export, by module                                                      |
|              | [examples/](examples)                                          | Runnable programs: `npm run build`, then `node dist/examples/basic-agent.js` |
| Deploying it | [docs/STORAGE.md](docs/STORAGE.md)                             | The storage interfaces, the shipped adapters, writing your own               |
|              | [docs/ORCHESTRATION.md](docs/ORCHESTRATION.md)                 | Queues, workers, leases, running on several machines                         |
|              | [docs/MAILBOX.md](docs/MAILBOX.md)                             | Messages between sessions                                                    |
| Changing it  | [ARCHITECTURE.md](ARCHITECTURE.md)                             | Why it is built this way                                                     |
|              | [docs/SCOPE.md](docs/SCOPE.md)                                 | What belongs in the kernel and what does not                                 |
|              | [docs/internals/CRASH-CASES.md](docs/internals/CRASH-CASES.md) | What the loop does when the journal ends after each event                    |
|              | [CHANGELOG.md](CHANGELOG.md)                                   | What each version added                                                      |

Coding agents: to build on the library, read this file, then
[docs/CONCEPTS.md](docs/CONCEPTS.md), [docs/LOOP.md](docs/LOOP.md), and
[docs/ADOPTION.md](docs/ADOPTION.md). To change the library, read
[AGENTS.md](AGENTS.md).
