# Harness Kernel

Provider-neutral, append-only primitives for building agent harnesses.

A harness is the program around a model: it calls the model, runs its tools,
and keeps the record. Harness Kernel is the part of that program that has to
be right and is the same for every agent: the durable record of what
happened, the loop that writes it, and the contracts for storage, providers,
and distributed execution. It is a TypeScript library with no runtime
dependencies. You bring the model call, the tools, and the policy.

Use it if you are building a harness and want sessions that survive crashes,
can be audited and replayed, and are not tied to one provider, database, or
queue. You do not need it if you want a ready-made agent, tool catalog, or
UI: it ships none (see [What this is not](#what-this-is-not)).

Harness Kernel is deliberately smaller than an agent framework. It gives you
the pieces that remain useful across coding agents, research agents, browser
agents, scheduled agents, and deterministic multi-agent workflows:

- an immutable, causally linked event journal;
- pure context and cold projections over that journal;
- content-addressed artifact offloading;
- portable storage/runtime ports with reusable adapter conformance checks;
- canonical messages and telemetry with OpenAI, Anthropic, and
  OpenAI-compatible (OpenRouter) adapters, including streaming accumulation;
- a small provider-neutral agent loop;
- opt-in loop guards: an authorization gate, a budget stop, a config-change
  marker, and a context fingerprint, each a host hook or flag plus journaled
  facts;
- opt-in recovery when a model's output is cut off: a tool call whose
  arguments did not parse is answered with an error instead of failing the
  run, and an answer that hit the output limit is continued, both bounded;
- prompt-cache support: cache usage that reads the same for every provider,
  cache breakpoints in the encoders on request, and cache health in the
  telemetry projection;
- first-class child journals with inherited-context projection;
- a provider-neutral work queue, worker host, continuations, retries, and DLQ
  semantics;
- fenced single-writer execution leases for distributed session journals;
- bidirectional session mailboxes with recipient-owned delivery, crash-safe
  acknowledgement, bounded waiting, and memory/filesystem adapters;
- action receipts, idempotency, evidence, and explicit absence semantics;
- crash-boundary recovery: interrupted actions reconcile against external
  postconditions, lost model responses are marked and re-invoked, and lost
  run outcomes are replayed from recorded telemetry;
- a run-record vocabulary: events for the starting environment, workspace
  changes, feedback, and evaluations, with a projection over the verdicts;
- a pure export of one session as an ATIF trajectory for other viewers and
  dataset tools;
- a self-contained local transcript viewer that renders a session and its
  sub-agents from the raw logs.

It does **not** prescribe a tool catalog, model SDK, database, UI, workflow
engine, sandbox, or policy system.

## The model

```text
API / CLI ──→ work queue ──→ worker host ──→ browser / sandbox / tools
                  │               │
            retry + lease     fenced session writer
                                  │
              host hooks: authorization gate, budget
                                  │
Provider adapter ──→ flat agent loop ──→ immutable raw journal ←── host records:
       │                                      │                    environment, workspace,
       └─ canonical message + telemetry       ├─→ artifacts        feedback, evaluations
          (cache usage; cache hints out)      ├─→ context
                                              ├─→ cold views / audit / evaluation summary
                                              └─→ ATIF trajectory export
```

The raw journal is authoritative. Context, compaction, UI state, telemetry,
search indexes, evaluation summaries, exported trajectories, and child
summaries are replaceable projections.

## What this is not

Not an agent framework, a tool library, a model gateway, a permission system,
a sandbox, an evaluation bench, or a UI. Each of those is built on the
kernel's ports and hooks and lives outside it. Where the kernel touches one
of them, it stops at the contract: it has an authorization hook but no rules
and no approval screen, a budget stop but no price table, cache hints but no
cache-key or keep-alive strategy, evaluation events but no checks or judges.

[docs/SCOPE.md](docs/SCOPE.md) gives the five-part test for what belongs in
the kernel and a table of where each concern lives.

## Install

```bash
npm install github:sagapranav/harness-kernel
```

The package has no runtime dependencies and is ESM-only. The portable core
requires ES2022 and Web Crypto; `@sagapranav/harness-kernel/node` requires
Node.js 20 or newer. The package name is reserved as
`@sagapranav/harness-kernel` if it is later published to npm.

## A minimal agent

```ts
import {
  MemoryJournalStore,
  MemorySessionCatalog,
  SessionManager,
  createId,
  messageEvent,
  nowIso,
  runAgentLoop,
  type ActionExecutor,
  type ImmutableRunConfig,
  type ModelInvoker,
} from "@sagapranav/harness-kernel";

const journal = new MemoryJournalStore();
const sessions = new SessionManager(journal, new MemorySessionCatalog());

const config: ImmutableRunConfig = {
  id: createId("config"),
  version: 1,
  createdAt: nowIso(),
  provider: { provider: "openai", model: "your-model" },
  tools: [
    {
      name: "search",
      description: "Search the application corpus.",
      inputSchema: {
        type: "object",
        properties: { query: { type: "string" } },
        required: ["query"],
      },
    },
  ],
};

const session = await sessions.create(config, { purpose: "Answer a question" });
await journal.append(
  session.id,
  messageEvent({
    id: createId("msg"),
    role: "user",
    createdAt: nowIso(),
    content: [{ type: "text", text: "What changed?" }],
  }),
);

const model: ModelInvoker = {
  async invoke(request) {
    // Call an SDK, then normalize with fromOpenAIResponse(),
    // fromOpenAIChatCompletion(), or fromAnthropicMessage().
    return callYourProvider(request);
  },
};

const actions: ActionExecutor = {
  async execute(invocation) {
    return {
      invocationId: invocation.invocationId,
      status: "succeeded",
      content: [{ type: "text", text: "Result from your tool adapter" }],
    };
  },
};

const outcome = await runAgentLoop({
  sessionId: session.id,
  config,
  journal,
  model,
  actions,
});
```

The two integration points every harness fills in are both visible above:
`tools` in the immutable config declare what the model may call, and the
`ActionExecutor` executes those calls behind journaled receipts. Sub-agents
use the same mechanism — spawning a child is just another tool whose executor
calls `SessionWorkDispatcher.forkAndDispatch()`; see
[`examples/manager-workers.ts`](examples/manager-workers.ts) for the complete
composition.

Runnable, dependency-free examples (build once, then run the compiled file):

```bash
npm install && npm run build
node dist/examples/basic-agent.js
```

- [`examples/basic-agent.ts`](examples/basic-agent.ts) — the loop against a
  deterministic model and tool;
- [`examples/forked-review.ts`](examples/forked-review.ts) — child-session
  forking, inherited context, and `noneFound` results;
- [`examples/manager-workers.ts`](examples/manager-workers.ts) — agents and
  tools together: the manager's `spawn_agent` tool forks a capability-routed
  child worker on a different provider, the child runs its own tool, and its
  conclusion returns to the manager as one model-visible observation;
- [`examples/mailbox-handoff.ts`](examples/mailbox-handoff.ts) — parent notes,
  parallel children, final findings, and persisted bidirectional delivery;
- [`examples/guarded-agent.ts`](examples/guarded-agent.ts) — the opt-in
  additions in one session: the authorization gate denies one call and holds
  another until a second invocation allows it, under a budget; then an
  environment record, feedback, evaluations and their projection, and an ATIF
  export;
- [`examples/durable-worker.ts`](examples/durable-worker.ts) — the full
  durable composition: queue delivery, fenced session lease, lease renewal,
  deadline checkpoint, and a continuation finishing the run;
- [`examples/provider-normalization.ts`](examples/provider-normalization.ts)
  — provider payloads normalized to canonical messages and re-encoded for
  both providers;
- [`examples/openrouter-streaming.ts`](examples/openrouter-streaming.ts) — a
  live streaming agent over OpenRouter with tools (needs
  `OPENROUTER_API_KEY`; skips politely without it);
- [`examples/render-viewer.ts`](examples/render-viewer.ts) — render a manager +
  sub-agent session to a self-contained HTML transcript viewer.

## Package map

| Import                                | Responsibility                                                 |
| ------------------------------------- | -------------------------------------------------------------- |
| `@sagapranav/harness-kernel/protocol` | Canonical messages, events, configs, receipts and evidence     |
| `…/journal`                           | Portable journal contract and memory implementation            |
| `…/execution`                         | Fenced single-writer leases for distributed journals           |
| `…/artifacts`                         | Portable artifact contract and memory implementation           |
| `…/conformance`                       | Reusable storage and execution-adapter contract checks         |
| `…/json`                              | Durable JSON validation and defensive cloning                  |
| `…/projection`                        | Context folds, compaction events and cold projections          |
| `…/providers`                         | OpenAI/Anthropic normalization, outbound encoding, cache hints |
| `…/loop`                              | The flat model → tools → model loop and its opt-in guards      |
| `…/fingerprint`                       | Context fingerprint for diagnosing prompt-cache drift          |
| `…/mailbox`                           | Session mail, recipient delivery, waiting, and recovery        |
| `…/work`                              | Work queue, leases, retries, continuations and worker host     |
| `…/orchestration`                     | Idempotent session and child-run dispatch                      |
| `…/runtime`                           | Injectable identity, time, and SHA-256 host services           |
| `…/sessions`                          | Immutable configs, sessions, forks and inherited context       |
| `…/storage`                           | Complete storage bundles and operational profiles              |
| `…/telemetry`                         | Rebuildable usage and action metrics, cache usage and health   |
| `…/record`                            | Run-record events and the evaluation projection                |
| `…/atif`                              | ATIF trajectory export                                         |
| `…/node`                              | Node-only filesystem adapters and bundle factory               |

The root import re-exports the portable public API. Node adapters are only
available from the explicit `/node` subpath.

## Session mailboxes

A parent can send notes while children work, and children can return findings
while the parent runs. Senders write a `MailboxStore`; each recipient loop
incorporates pending observations through its own journal writer between turns.

```ts
import { MemoryMailboxStore, runAgentLoop } from "@sagapranav/harness-kernel";

const mailbox = new MemoryMailboxStore();
// Pass this same store to the communicating sessions' runAgentLoop calls.
// Supply the normal sessionId, config, journal, model, and actions options too.
await runAgentLoop({ ...options, mailbox });
```

Use `FileMailboxStore` from `/node` for durable local delivery, or implement the
portable interface for a database. Delivery appends before acknowledging and
recovers lost acknowledgements from raw history without duplicate context.
`waitForMailbox()` waits for pending observations; `pendingRecipients()` supports
host wake recovery. Scheduling, authorization, durable wait conditions, and
urgent interruption remain host responsibilities. **Delivered means journaled,
not necessarily read or acted upon.** Read [docs/MAILBOX.md](docs/MAILBOX.md) for
the complete handoff contract, crash cases, and integration checklist.

## Loop guards

Four opt-in options on `runAgentLoop()` let a host gate tool calls, bound
spend, and see config and prompt-prefix drift. Each is a hook or flag plus
journaled facts; the policy, the approval experience, and the price list stay
with the host. With none set, the loop appends exactly the events it always
did.

```ts
const approvals = new Map<string, "approved" | "rejected">(); // host-owned

const outcome = await runAgentLoop({
  ...options, // sessionId, config, journal, model, actions
  authorizeAction: async (invocation) => {
    if (invocation.call.name !== "deploy") return { decision: "allow" };
    const answer = approvals.get(invocation.call.id);
    if (answer === "approved")
      return { decision: "allow", grant: `approval:${invocation.call.id}` };
    if (answer === "rejected")
      return { decision: "deny", reason: "the release manager declined" };
    return { decision: "ask", reason: "deploys need a release manager" };
  },
  budget: {
    maxCostUsd: 2,
    maxActions: 50,
    priceModelCall: (t) =>
      (t.usage.inputTokens * 3 + t.usage.outputTokens * 15) / 1_000_000,
  },
});
// { status: "checkpointed", turns: 1, reason: "1 action(s) await authorization",
//   awaiting: "authorization", heldCallIds: ["call_1"] }
// After approvals.set("call_1", "approved"), call runAgentLoop() again.
```

A denied call never executes and the model is shown the reason. A held call
never executes until a later invocation's gate allows it, and the checkpoint
names the held calls so the host need not parse `reason`. A hook that throws
fails the run; it is never read as permission. The budget stops before the
next model call with a `limited` outcome that names the bound, and fails
rather than count an unpriced call as free, including a call lost to a crash.
`markConfigChanges` and `fingerprintContext` add fields to
`model.call.started` that record a changed config and which layer of the
prompt prefix changed. A fifth option, `completeOnReceipt`, lets a tool end
the run: when every call of a turn succeeded and a receipt is marked
`completesRun: true`, the loop appends the tool results and returns
`completed` without paying for one more model call.

Two more options deal with output the model did not finish. By default a
response cut off inside a tool call ends the run `failed` and its message
is not journaled, and an answer cut off at the output limit ends the run
`checkpointed`. With `recoverMalformedToolCalls` the cut-off message is
journaled as it arrived, the unparsable call is never run and gets an error
result telling the model to send it again in smaller steps, and the run
continues. With `continueAfterOutputLimit` the loop appends a user message
asking for the rest and takes another turn. Each answers at most
`maxConsecutive` cut-off turns in a row (default 3); one more ends the run
with a `limited` outcome. The count is read from the journal, so a crash, a
checkpoint, or a turn limit does not reset it.

`maxTurns` bounds one invocation of the loop and starts again on every
call. `budget.maxModelCalls` bounds the model calls of a session or a run,
counted from the journal across checkpoints and crashes. Read
[docs/GUARDS.md](docs/GUARDS.md) for the events, the transcript while a call
is held, and every crash case.

## Prompt caching

The kernel records cache usage as each provider reports it, gives one helper
that reads those records the same way for every provider, places cache
breakpoints in the encoders when asked, and folds cache health into the
telemetry projection. It sends no requests, so cache keys, keep-alive, and
the choice of lifetime stay with the host.

```ts
import {
  foldProjection,
  telemetryProjection,
  toAnthropicInput,
  toAnthropicTools,
} from "@sagapranav/harness-kernel";

// In a ModelInvoker: the same hints go to both encoders of one request.
const cache = { tools: "long", system: "long", tail: "short" } as const;
const { system, messages } = toAnthropicInput(
  [systemMessage, ...request.context.messages],
  { cache },
);
const tools = toAnthropicTools(request.config.tools, { cache });

// Afterwards: is the cache being hit?
const { cache: health } = foldProjection(
  sessionId,
  await journal.read(sessionId),
  telemetryProjection,
).state;
// health.hitRatio, health.totalInputTokens, health.callsWithCacheRead, …
```

Providers disagree on whether an input-token count includes cached tokens, so
never add or subtract cache counters by hand; use `cacheUsage()` or
`telemetryCacheUsage()`. Without a `cache` option every encoder's output is
unchanged, and an encoder that cannot express a hint throws instead of
dropping it. Read [docs/CACHING.md](docs/CACHING.md) for the usage fields per
provider, the breakpoint rules, and what stays the host's job.

## Run record

A transcript says what an agent did. Four more event types say what it
started from, what it changed, and what anyone thought of the result:
`environment.recorded`, `workspace.changed`, `feedback.recorded`, and
`evaluation.recorded`. The kernel defines the events, validating builders,
and one projection. Capturing environments, diffing workspaces, and running
checks or judges stay with the host.

```ts
import {
  evaluationEvent,
  evaluationProjection,
  foldProjection,
} from "@sagapranav/harness-kernel";

await journal.append(
  sessionId,
  evaluationEvent({
    evaluator: { kind: "code", id: "unit-tests", version: "1.4.0" },
    target: { sessionId },
    outcome: "evaluated",
    scores: { passedTests: 41, failedTests: 0 },
    passed: true,
    evidenceRefs: [testLogArtifact],
  }),
);

const { state } = foldProjection(
  sessionId,
  await journal.read(sessionId),
  evaluationProjection,
);
// state.passed is true, false, or null (nothing reached a verdict yet)
```

An evaluator that crashed or timed out records `outcome: "not_evaluated"`,
which is never counted as a failure. These events never enter the model's
context. Append them between runs, not while the loop is running the session.
Read [docs/RECORD.md](docs/RECORD.md) for every field and rule.

## Trajectory export

`toAtifTrajectory()` converts one session into an
[ATIF](https://github.com/harbor-framework/harbor/blob/main/rfcs/0001-trajectory-format.md)
document, the JSON format Harbor and other trajectory viewers, dataset tools,
and training pipelines read. It is a pure function with no I/O.

```ts
import { toAtifTrajectory } from "@sagapranav/harness-kernel";

const trajectory = toAtifTrajectory({
  session, // the SessionDescriptor
  events: await journal.read(session.id),
  config, // the session's ImmutableRunConfig
  agent: { name: "my-harness", version: "1.2.0" },
});
await writeFile("trajectory.json", JSON.stringify(trajectory, null, 2));
```

The export is lossy by design: the journal stays the authority and cannot be
rebuilt from an ATIF file. Fields the journal cannot support are omitted, not
estimated, and events with no ATIF form are counted in the output. Read
[docs/EXPORT.md](docs/EXPORT.md) for the field mapping, sub-agents, and the
list of what ATIF cannot carry.

## Transcript viewer

Point the viewer at a session and it renders a self-contained, dependency-free
HTML page from the raw logs — no server, no network, opens locally. Give it a
storage bundle and a session id; it reads the journal, the immutable config,
computed telemetry, and every sub-agent session, and returns a complete HTML
string that you write to a file:

```ts
import {
  createFileStorage,
  renderSessionViewer,
} from "@sagapranav/harness-kernel/node";
import { writeFile } from "node:fs/promises";

const storage = createFileStorage("./harness-data"); // the same bundle the run used
const html = await renderSessionViewer(storage, sessionId, {
  title: "My agent run", // optional
});
await writeFile("session-viewer.html", html);
// open session-viewer.html in a browser
```

`renderSessionViewer(storage, sessionId, options?)` works with any
`HarnessStorage` — the durable `createFileStorage` bundle or an in-memory one —
so you can render a run straight from disk after it finished. Options:
`inlineImages` (default true), `maxImageBytes` (default 4 MB), `includeChildren`
(default true), and `title`. `collectSessionBundle(storage, sessionId, options?)`
returns the same data as a plain object if you want to build your own UI.

The page is dark, has no external dependencies, and shows three tabs:

- **Overview** — pins the model configuration, the system prompt (agent
  instructions), the tools, the initial user prompt, the aggregate telemetry
  (tokens, cost, tool calls, failures), and the final outcome.
- **Transcript** — the readable conversation. Assistant/user text renders as
  **Markdown** (headings, lists, bold, links, inline code, code fences). Each
  turn, each tool call, and each large code block is independently
  **collapsible** (with Expand-all / Collapse-all); a tool call shows its name,
  arguments, and result together — the code it wrote and the output it produced
  — so a tool trajectory reads as one unit. Reasoning, inline images, and a
  per-turn telemetry chip are shown too.
- **Raw** — every event as clean, syntax-highlighted, per-event JSON.

A session switcher and in-transcript links navigate into sub-agent
(child-session) transcripts and back to the parent. Small image artifacts are
inlined as data URLs so they render; large ones show a reference placeholder.
The page is a disposable projection — the raw events remain authoritative. See
[`examples/render-viewer.ts`](examples/render-viewer.ts).

## Core invariants

1. **Raw events are never rewritten. A compaction is another event.** Once an
   event is written it is never edited or deleted. Summarizing old history to
   save context does not remove those events; it appends a new
   `context.compacted` event that points at them, so the original record is
   always still there to audit or replay.
2. **Every event belongs to exactly one session journal.** An event is never
   shared between two sessions. If two sessions relate (a parent and its
   child), the link is stored as data inside an event, not by putting the same
   event in both journals.
3. **Every session has one linear causal head.** Each session is a single
   ordered chain: every event records the id of the event before it, and there
   is exactly one latest event ("the head"). There are no branches inside one
   session, so the order of what happened is never ambiguous.
4. **Configs are immutable and versioned.** The prompt, tool list, and model
   settings for a run are stored as a fixed, numbered version. To change them
   you write a new version instead of editing the old one, so you can always
   see exactly which configuration produced any given run.
5. **Provider-native data is normalized without being silently discarded.**
   Responses from OpenAI, Anthropic, or OpenRouter are converted into one
   common shape, but nothing is thrown away in the process: content this
   version does not recognize is kept as a `provider` block, and the exact
   original response is retained for audit.
6. **Tool effects return receipts; timeouts may mean `unknown`, not `failed`.**
   Every tool call records a receipt describing what happened. If a call times
   out, the kernel does not assume it failed — the effect may have succeeded —
   so it records the status as `unknown` and reconciles it later instead of
   blindly retrying and doing the work twice.
7. **A child owns a new journal. Its inherited parent context and its result in
   the parent are projections.** A sub-agent gets its own separate journal. It
   can read a snapshot of the parent's history up to the point it was forked,
   but that snapshot is computed on demand — no parent events are copied — and
   the child's answer shows up in the parent as a single summarizing event.
8. **Absence is representable. Child results support `noneFound`.** A sub-agent
   can explicitly report "I looked and found nothing." That is a real, distinct
   result, not an empty response or an error, so the parent can tell the
   difference between "no answer yet" and "the answer is that there is nothing."
9. **Unknown event types survive reads.** An older version of the code can read
   a journal that contains newer event types it does not understand. It ignores
   those events but preserves them, so upgrading and downgrading never destroys
   data written by another version.
10. **Cold projections are disposable. They can always be rebuilt from raw
    events and artifacts.** Derived views — the model's context, telemetry
    totals, search indexes, UI state — are caches. You can delete any of them
    and recompute it exactly from the raw events and stored artifacts, so a
    corrupted or outdated view is never a real loss.
11. **Queue delivery is at least once. Retries and continuations are distinct.**
    A work item may be delivered more than once, so handlers must be safe to
    run again. A "retry" means re-running a delivery that failed; a
    "continuation" means picking up after a successful pause (like a serverless
    deadline). They are counted separately so a long, healthy run is not
    mistaken for a flaky, failing one.
12. **One distributed worker owns a session journal at a time. A stale writer
    is rejected by an atomic fencing token, not merely a liveness check.** When
    work runs across machines, only one worker may write to a session at once.
    Ownership is enforced by a number that increases each time ownership
    changes and is checked in the same step as the write — so a slow or paused
    old worker that "comes back to life" cannot corrupt the journal, even if it
    still believes it is in charge.
13. **The loop never writes blind. Every loop append is an expected-head
    compare-and-append; a foreign write surfaces as a conflict, not an
    interleaved transcript.** Before adding an event, the loop states which
    event it expects to currently be the head. If anything else has written in
    the meantime, the write is rejected with a conflict instead of quietly
    mixing two writers' events together and producing a garbled transcript.
14. **Crashes stall a run, never a session.** If the process dies at any point
    — mid-tool-call, after a model reply but before it was saved, or after the
    work finished but before that was recorded — the next start inspects the
    journal and has a defined repair for that exact situation. A crash pauses
    progress; it never leaves a session permanently broken or unusable.
15. **Guards are opt-in and fail closed.** A guard does nothing unless its
    option is set, so existing sessions gain no event they did not ask for.
    Once a gate is set, a denied or held tool call never executes, and a gate
    that throws or answers nonsense fails the run. A broken policy check is
    never read as permission.
16. **Unknown is not zero, and "not evaluated" is not "failed".** A cost
    budget fails the run rather than count an unpriced model call as free,
    and the telemetry summary counts the same calls as unpriced, by the
    budget's own definition, so its total is not mistaken for a complete
    one.
    Cache figures leave out a call whose accounting is unknown instead of
    guessing. An evaluator that could not reach a verdict records exactly
    that, so one crashed judge cannot drag down an aggregate.
17. **Exports and hints say what they could not do.** An encoder given a
    cache hint it cannot express throws. The ATIF export omits a field it
    cannot support and counts every event it left out. Nothing is estimated
    and nothing disappears silently.

## Images, files, and other large payloads

Large or binary data — screenshots, downloads, PDFs, model image output — is
never stored inside events. The bytes go into the `ArtifactStore`, which keys
them by their SHA-256 digest, and the event carries only a small `ArtifactRef`
(the digest, a `sha256:` URI, the byte count, and a media type). This keeps
journals small and text-only, makes identical bytes deduplicate automatically,
and lets reads verify integrity by re-checking the digest.

```ts
// store the bytes, get back a reference
const ref = await storage.artifacts.put(pngBytes, { mediaType: "image/png" });

// the reference (not the bytes) travels inside a tool result / message
const block = { type: "image", artifact: ref };

// resolve the bytes back by reference, integrity-checked
const bytes = await storage.artifacts.get(ref);
```

With `createFileStorage`, the bytes live on disk under
`<root>/artifacts/<first-two-digest-chars>/<digest>`; with `createMemoryStorage`
they live in memory.

**Passing a tool-produced image back to the model.** When a tool returns an
image, that image needs to reach the model on the next turn. The reference
travels through the journal and into the next turn's context automatically, but
the encoders are synchronous and cannot read the artifact store, so before
encoding you resolve the bytes with `inlineArtifactBytes(messages, artifacts)`.
It fetches each image/file's bytes (including images nested in tool results) and
attaches base64, which the encoders then emit as a real provider image payload:

```ts
const model: ModelInvoker = {
  async invoke(request) {
    const messages = await inlineArtifactBytes(
      request.context.messages,
      storage.artifacts,
    );
    return callProvider(toAnthropicInput(messages)); // or toOpenAIChatInput
  },
};
```

One provider difference is enforced by the APIs: **Anthropic** accepts an image
directly inside the tool result, so this just works. A **Chat Completions**
tool message (OpenAI and OpenRouter) carries text only, so the image has to
follow in a `user` message. Pass `{ toolResultImages: "relay" }` to
`toOpenAIChatInput` and the encoder does that: the tool message keeps its text
with a marker where the image stood, and the image is attached to one user
message after the turn's last tool message. Without the option the encode
throws, as before. `toOpenAIInput` (Responses) also throws on an image in a
tool result. If you skip resolution entirely, the encoders throw (or emit an
explicit `[unencodable …]` placeholder under `{ unencodable: "describe" }`)
rather than silently dropping the image.

Images are sent as a real `image_url`/`input_image`, not base64 text, so the
provider processes them as images. Pass `{ imageDetail: "low" }` to
`toOpenAIChatInput`/`toOpenAIInput` to send a fixed low-resolution image when
exact detail is not needed and image input tokens matter. See
[docs/STORAGE.md](docs/STORAGE.md) and [docs/PROVIDERS.md](docs/PROVIDERS.md).

## Compaction

Compaction does not mutate history:

```ts
await journal.append(
  session.id,
  compactionEvent({
    summarizesThroughEventId: boundary.id,
    summary,
    evidenceRefs,
    scope: "including_inherited",
    projectorVersion: 1,
  }),
);
```

`projectContext()` uses the latest valid compaction event and retains later
messages verbatim. Child sessions can use `including_inherited` to summarize
the parent context they received at their fork point. Validate the boundary
with `compactionBoundaryError()` first: a boundary that separates a tool call
from its result would produce a transcript providers reject, and
`projectContext()` ignores such compactions.

## Provider policy

The protocol is a semantic intermediate representation, not a union of vendor
JSON schemas. OpenAI- and Anthropic-specific behavior belongs in adapters.
Unknown blocks may remain as `provider` blocks or be offloaded to an artifact.
Normalization retains an exact provider snapshot by default. Pass a
`rawArtifact` to keep that snapshot content-addressed instead of inline, or set
`preserveRawResponse: false` when another layer already owns the raw payload.
Outbound encoders throw `ProviderEncodingError` for content they cannot encode;
they never silently discard a canonical block. Pass
`{ unencodable: "describe" }` to downgrade such blocks to explicit text
placeholders instead — for example when re-encoding history across providers.

Adding another provider should require a new adapter, not a journal migration.
The `provider` field is therefore an extensible string. OpenRouter and other
OpenAI-compatible endpoints work through `toOpenAIChatInput()` /
`fromOpenAIChatCompletion()`; streaming responses fold through
`sseJsonEvents()` and `createChatCompletionStreamAccumulator()` while the loop
forwards live deltas via `onModelStream` and journals only the complete
response.

## Storage and runtime adaptation

The portable root never loads Node built-ins. Use the complete in-memory bundle
for transient work:

```ts
import { createMemoryStorage } from "@sagapranav/harness-kernel";

const storage = createMemoryStorage();
```

Node applications can opt into the durable filesystem reference bundle:

```ts
import { createFileStorage } from "@sagapranav/harness-kernel/node";

const storage = createFileStorage("./harness-data");
```

For SQLite, Postgres, object storage, browser storage, workers, or a distributed
runtime, implement the small persistence and execution ports. Run
`checkHarnessStorage()` and `checkOrchestration()` against isolated adapter
namespaces. Runtime-created IDs, timestamps, and SHA-256 hashing are also
injectable through `RuntimeServices`.

A catalog can list its sessions, so a viewer or an operator tool does not
have to know how an adapter lays out its files. `listSessions()` is an
optional method of the `SessionCatalog` port, implemented by the memory and
filesystem catalogs, and pages oldest first:

```ts
const page = await storage.sessions.listSessions?.({ limit: 50 });
// { sessions: SessionDescriptor[], nextCursor: string | null }
```

`JsonlJournalStore` remains single-instance. It heals a torn tail line left by
a crash and caches its tail so appends stay O(1), but multiple writers require
a transactional journal implementation with atomic expected-head comparison.

Read [ARCHITECTURE.md](ARCHITECTURE.md) before extending the event model and
[docs/STORAGE.md](docs/STORAGE.md) before implementing a storage/runtime adapter.
Read [docs/ORCHESTRATION.md](docs/ORCHESTRATION.md) before building a manager,
CLI worker pool, queue adapter, or multi-machine deployment.
Read [docs/PROVIDERS.md](docs/PROVIDERS.md) before writing a provider adapter.
Read [docs/ADOPTION.md](docs/ADOPTION.md) for recipes that add the kernel to an
existing harness, database, retrieval layer, or workflow engine.
[docs/API.md](docs/API.md) indexes every exported symbol by module. Use
[AGENTS.md](AGENTS.md) when asking an implementation agent to adopt the library.

## Documentation

| Document                                       | Read it when                                                         |
| ---------------------------------------------- | -------------------------------------------------------------------- |
| [AGENTS.md](AGENTS.md)                         | You, or a coding agent, are about to change or adopt the library     |
| [ARCHITECTURE.md](ARCHITECTURE.md)             | You want the boundary, the state layers, the loop, and the non-goals |
| [docs/SCOPE.md](docs/SCOPE.md)                 | You are deciding whether something belongs in the kernel             |
| [docs/EVENTS.md](docs/EVENTS.md)               | You read or write journal events                                     |
| [docs/API.md](docs/API.md)                     | You are looking for an export                                        |
| [docs/GUARDS.md](docs/GUARDS.md)               | You add approvals, spend limits, or prompt-prefix diagnostics        |
| [docs/CACHING.md](docs/CACHING.md)             | You place cache breakpoints or read cache and token figures          |
| [docs/RECORD.md](docs/RECORD.md)               | You record environments, file changes, feedback, or evaluations      |
| [docs/EXPORT.md](docs/EXPORT.md)               | You export sessions to other trajectory tools                        |
| [docs/PROVIDERS.md](docs/PROVIDERS.md)         | You write or change a provider adapter                               |
| [docs/STORAGE.md](docs/STORAGE.md)             | You implement a storage or runtime adapter                           |
| [docs/ORCHESTRATION.md](docs/ORCHESTRATION.md) | You build a worker pool, queue adapter, or multi-machine deployment  |
| [docs/MAILBOX.md](docs/MAILBOX.md)             | Sessions send each other notes or results                            |
| [docs/ADOPTION.md](docs/ADOPTION.md)           | You add the kernel to an existing harness                            |
| [CHANGELOG.md](CHANGELOG.md)                   | You want to know what a version added                                |

## Development

```bash
npm install
npm run check
npm run pack:check
```

## License

MIT
