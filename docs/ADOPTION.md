# Adoption recipes

These recipes add the kernel to a harness you already have, one step at a
time. They are in the order most hosts adopt them. Each one works without the
ones after it, and each links to the guide that owns the detail.

| Step | Recipe                                                              | Guide                                      |
| ---- | ------------------------------------------------------------------- | ------------------------------------------ |
| 1    | [Wrap your agent loop](#wrap-your-agent-loop)                       | [MODEL-AND-TOOLS.md](MODEL-AND-TOOLS.md)   |
| 2    | [Keep the data](#keep-the-data)                                     | [STORAGE.md](STORAGE.md)                   |
| 3    | [Add approvals and a budget](#add-approvals-and-a-budget)           | [GUARDS.md](GUARDS.md)                     |
| 4    | [Record feedback and evaluations](#record-feedback-and-evaluations) | [RECORD.md](RECORD.md)                     |
| 5    | [Inspect and export](#inspect-and-export)                           | [INSPECTING.md](INSPECTING.md)             |
| 6    | [Add child sessions](#add-child-sessions)                           | [LOOP.md](LOOP.md#running-a-child-session) |
| 7    | [Move to workers and a queue](#move-to-workers-and-a-queue)         | [ORCHESTRATION.md](ORCHESTRATION.md)       |

## Wrap your agent loop

You keep your model call and your tools. The kernel takes over the loop that
connects them and writes every step to a journal. You supply three things: a
`ModelInvoker` around your model call, an `ActionExecutor` around your tools,
and one immutable config that names the model, the system prompt and the
tools.

```ts
import {
  SessionManager,
  createMemoryStorage,
  fromOpenAIChatCompletion,
  runAgentLoop,
  toOpenAIChatInput,
  toOpenAIChatTools,
  type ActionExecutor,
  type ImmutableRunConfig,
  type ModelInvoker,
} from "@sagapranav/harness-kernel";
import { userMessage } from "@sagapranav/harness-kernel/testing";

/** What your harness already has. */
export interface ExistingHarness {
  /** Sends a Chat Completions request body and returns the response JSON. */
  callModel(body: Record<string, unknown>): Promise<unknown>;
  /** Your tools, by name. Each returns text for the model. */
  tools: Record<string, (input: unknown) => Promise<string>>;
}

export function createAgent(existing: ExistingHarness) {
  const storage = createMemoryStorage();
  const sessions = new SessionManager(storage.journal, storage.sessions);

  // Stored once under its id. Keep every field fixed, createdAt included.
  const config: ImmutableRunConfig = {
    id: "support-agent-v1",
    version: 1,
    createdAt: "2026-01-01T00:00:00.000Z",
    provider: { provider: "openai-chat", model: "your-model" },
    systemPrompt: "You are a support agent.",
    tools: [
      {
        name: "lookup_order",
        description: "Look up an order by its number.",
        inputSchema: {
          type: "object",
          properties: { orderNumber: { type: "string" } },
          required: ["orderNumber"],
        },
      },
    ],
  };

  const model: ModelInvoker = {
    async invoke(request) {
      const started = Date.now();
      const raw = await existing.callModel({
        model: request.config.provider.model,
        messages: [
          { role: "system", content: request.config.systemPrompt },
          ...toOpenAIChatInput(request.context.messages),
        ],
        tools: toOpenAIChatTools(request.config.tools),
      });
      return fromOpenAIChatCompletion(raw, {
        model: request.config.provider.model,
        latencyMs: Date.now() - started,
      });
    },
  };

  const actions: ActionExecutor = {
    async execute(invocation) {
      // The loop does not check tool names or inputs. This is the place.
      const tool = existing.tools[invocation.call.name];
      if (tool === undefined) {
        return {
          invocationId: invocation.invocationId,
          status: "failed",
          content: [{ type: "text", text: "unknown tool" }],
        };
      }
      const text = await tool(invocation.call.input);
      return {
        invocationId: invocation.invocationId,
        status: "succeeded",
        content: [{ type: "text", text }],
      };
    },
  };

  const run = (sessionId: string) =>
    runAgentLoop({
      sessionId,
      config,
      journal: storage.journal,
      model,
      actions,
    });

  return {
    storage,
    sessions,
    async start(userText: string) {
      const session = await sessions.create(config);
      await storage.journal.append(session.id, userMessage(userText));
      return { sessionId: session.id, outcome: await run(session.id) };
    },
    /** After a crash or a checkpoint: the same call, the same session ID. */
    resume: run,
  };
}
```

The loop returns an outcome: `completed`, `checkpointed`, `failed`,
`cancelled` or `limited`. To continue a session, append the next user message
and call the loop again with the same session ID. `userMessage(text)` builds
the append input for a plain text message; for a message with images or
other blocks, build a `CanonicalMessage` and wrap it with `messageEvent()`.
To test the wrapper without a provider, pass a `scriptedModel()` as `model`
([MODEL-AND-TOOLS.md](MODEL-AND-TOOLS.md#testing-without-a-provider)). To
recover after a crash, call it again without appending anything. The options,
the outcomes and what the loop repairs when it starts are in
[LOOP.md](LOOP.md). The contracts of the invoker and the executor are in
[MODEL-AND-TOOLS.md](MODEL-AND-TOOLS.md), and complete invokers that call a
provider with `fetch` are in [PROVIDERS.md](PROVIDERS.md).

If your harness has transcripts from before the kernel, you can migrate in
two stages. First append each old message as a `message.appended` event and
compare `projectContext()` with your old transcript. Switch the model call
over to the loop once they match.

The session catalog stores a config once under its `id` and rejects a
different config with the same `id`. A different `createdAt` counts as
different, so write the config as a constant and give every changed version a
new `id` ([STORAGE.md](STORAGE.md#the-session-catalog) has the error).

## Keep the data

Changing one line stores everything on disk:

```ts
// Fragment: assumes the first recipe; these lines replace its createMemoryStorage() line.
import { createFileStorage } from "@sagapranav/harness-kernel/node";

const storage = createFileStorage("./harness-data");
```

For a database, implement the ports you need, starting with `JournalStore`,
and put them in a bundle. Then run the conformance checks against a
disposable database. The contract for each port, including what must be
atomic, is in [STORAGE.md](STORAGE.md).

```ts
// Fragment: assumes journal is your own JournalStore adapter on a disposable database.
const base = createMemoryStorage();
const storage: HarnessStorage = {
  ...base,
  journal,
  profile: {
    ...base.profile,
    name: "postgres-journal",
    journal: {
      adapter: "PostgresJournalStore",
      durability: "durable",
      coordination: "distributed",
    },
  },
};
assertStorageConformance(await checkHarnessStorage(storage));
```

## Add approvals and a budget

The authorization gate is a hook the loop calls for every tool call before
the tool starts. It returns `allow`, `deny` or `ask`. A denied call never
runs, and the model is shown your reason. An `ask` holds the call: the loop
returns a `checkpointed` outcome with `awaiting: "authorization"`, and you
call the loop again when you have an answer. A budget stops the loop with a
`limited` outcome before the model call that would exceed a bound.

```ts
// Fragment: assumes sessionId, config, journal, model and actions from the first recipe, and approvals, a Map your host fills in.
const outcome = await runAgentLoop({
  sessionId,
  config,
  journal,
  model,
  actions,
  authorizeAction: async (invocation) => {
    if (invocation.call.name === "lookup_order") return { decision: "allow" };
    const answer = approvals.get(invocation.idempotencyKey ?? "");
    if (answer === "approved") return { decision: "allow" };
    if (answer === "rejected") {
      return { decision: "deny", reason: "A supervisor declined this." };
    }
    return { decision: "ask", reason: "Refunds need a supervisor." };
  },
  budget: {
    maxModelCalls: 40,
    maxCostUsd: 2,
    priceModelCall: (telemetry) =>
      (telemetry.usage.inputTokens * 3 + telemetry.usage.outputTokens * 15) /
      1_000_000,
  },
});
```

Key your approvals on `invocation.idempotencyKey`, because providers can
reuse a call ID in a later turn. When a call is held, the outcome's
`heldCalls` gives that key for each one, so the code that collects the
answer stores it with `approvals.set(held.idempotencyKey, "approved")`. Your rules, the place approvals are stored
and the screen that shows a request stay in your host. Make the gate the only
place that decides: a second check inside `ActionExecutor.execute()` runs
after the action is journaled as started, so its refusal is recorded as a
failed action. Keep credentials out of messages and tool inputs; an `allow`
decision can carry a `grant` string, which reaches the executor as
`invocation.authorityGrant`. How a held call gets its answer is in
[After an authorization checkpoint](GUARDS.md#after-an-authorization-checkpoint).

## Record feedback and evaluations

Record the starting environment once, before the first turn. After a loop
call has returned, append what people and checks said about the session. These
are ordinary journal events that your host appends; the kernel runs no checks
and no judges.

```ts
// Fragment: assumes session and journal from the first recipe.
await journal.append(
  session.id,
  environmentEvent({ harness: { name: "support-agent", version: "1.4.0" } }),
);

// ...the loop call...

const target = { sessionId: session.id };
await journal.append(
  session.id,
  feedbackEvent({
    target,
    author: { kind: "human", id: "agent-lead" },
    kind: "rating",
    value: true,
  }),
);
await journal.append(
  session.id,
  evaluationEvent({
    evaluator: { kind: "code", id: "refund-policy-check", version: "1.0.0" },
    target,
    outcome: "evaluated",
    scores: { violations: 0 },
    passed: true,
    evidenceRefs: [],
  }),
);

const events = await journal.read(session.id);
const summary = foldProjection(session.id, events, evaluationProjection).state;
```

`evaluationProjection` is a derived view (a projection, in the code):
`foldProjection()` computes it from the events, and you can compute it again
at any time. An evaluator that could not reach a verdict records
`outcome: "not_evaluated"`, which is distinct from a failing score. See
[RECORD.md](RECORD.md).

## Inspect and export

Everything about a session can be computed from its journal. Three views
ship: an HTML viewer, a telemetry summary, and an export to the Agent
Trajectory Interchange Format (ATIF) for other tools.

```ts
// Fragment: assumes storage, session and config from the first recipe; renderSessionViewer is from the /node subpath.
const html = await renderSessionViewer(storage, session.id);

const events = await storage.journal.read(session.id);
const telemetry = foldProjection(session.id, events, telemetryProjection).state;

const trajectory = toAtifTrajectory({
  session,
  events,
  config,
  agent: { name: "support-agent", version: "1.4.0" },
});
```

For a view of your own (a UI index, a search table), write a
`ProjectionDefinition` and fold it the same way; `storage.projections` can
save the result ([STORAGE.md](STORAGE.md#projections)).

Your host writes the HTML and the JSON to files. The export leaves out what
ATIF has no field for, so keep the journal. See
[INSPECTING.md](INSPECTING.md), [TELEMETRY.md](TELEMETRY.md) and
[EXPORT.md](EXPORT.md).

## Add child sessions

Fork a child session when a separate context buys isolation or an independent
check. The child gets its own journal and its own config, which may name a
different model. The usual place to start one is the tool call that asked
for it:

```ts
// Fragment: assumes sessions, storage, model and actions from the first recipe, a childConfig, and invocation from ActionExecutor.execute.
const child = await sessions.fork(invocation.sessionId, childConfig, {
  id: `child_${invocation.idempotencyKey}`,
  purpose: "Check the refund against policy",
  linkInParent: false,
});
await storage.journal.append(
  child.id,
  userMessage("Check this refund against the refund policy."),
);

const outcome = await runAgentLoop({
  sessionId: child.id,
  config: childConfig,
  journal: storage.journal,
  model,
  actions,
  // Without this the child's model sees none of the parent's messages.
  project: () => sessions.project(child.id),
});
// Return the child's conclusion as this tool call's receipt.
```

The four parts of the recipe (the child ID from the idempotency key,
`linkInParent: false`, the task as the child's first message, and
`project`) and what the child inherits are explained in
[Running a child session](LOOP.md#running-a-child-session). To run the child
on a worker instead, and for the other ways to bring its result back, see
[ORCHESTRATION.md](ORCHESTRATION.md#dispatching-a-child-session-to-a-worker).

## Move to workers and a queue

When work has to outlive the process that accepted it, enqueue a small
reference to the session and let a worker run the loop. The journal and your
`ModelInvoker` and `ActionExecutor` stay as they are.

```ts
// Fragment: assumes sessions and session from the first recipe, and agentWorker from ORCHESTRATION.md.
const queue = new MemoryWorkQueue();
const dispatcher = new SessionWorkDispatcher(sessions, queue);

// Where a request is accepted:
await dispatcher.dispatch(session.id);

// In each worker process:
const worker = agentWorker("worker-1", workerParts);
while ((await worker.runOne()).status !== "idle") {
  // One delivery per call.
}
```

For more than one worker you need a `WorkQueue` adapter for your queue and a
`FencedJournalStore` adapter for your database, both checked with
`checkOrchestration()`. Use a mailbox to bring results to a parent that may
be running. See [ORCHESTRATION.md](ORCHESTRATION.md) and
[MAILBOX.md](MAILBOX.md).

## Other additions

| To add                    | Use                                                   | Guide                                |
| ------------------------- | ----------------------------------------------------- | ------------------------------------ |
| Retrieval or memory       | The `project` loop option: build the context yourself | [LOOP.md](LOOP.md)                   |
| Prompt caching            | The `cache` option of the encoders                    | [CACHING.md](CACHING.md)             |
| Messages between sessions | A `MailboxStore` and the `mailbox` loop option        | [MAILBOX.md](MAILBOX.md)             |
| A workflow engine         | Steps that call `runAgentLoop()` or dispatch sessions | [ORCHESTRATION.md](ORCHESTRATION.md) |

For retrieval, your `project` function calls `projectContext()`, adds the
retrieved text as clearly labeled messages, and returns the result. The
journal is not changed. If the queries and results matter for debugging,
append them as events of your own type.

A workflow engine decides which session runs next. Let it store its own
definition and step results, call the loop for the work a model controls,
record results that cannot be recomputed instead of recomputing them on
resume, and pass artifact references between steps. Freeze a workflow
definition before it runs, including one a model wrote.
