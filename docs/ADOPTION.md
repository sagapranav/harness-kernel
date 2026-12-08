# Adoption recipes

This page is for a harness that already exists. It adds the kernel to it
one step at a time, in the order most hosts adopt them. A new harness starts
from the [README](../README.md) and [LOOP.md](LOOP.md) and does not need
this page. Each step works without the ones after it. The first step has the
code that is particular to adopting; the others say what the step adds and
link to the guide that has the code.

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
  userMessage,
  type ActionExecutor,
  type ImmutableRunConfig,
  type ModelInvoker,
} from "@sagapranav/harness-kernel";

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
To test the wrapper without a provider, pass a `scriptedModel()` from the
`/testing` subpath as `model`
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
put them in a bundle beside the memory adapters for the rest, and run the
conformance checks against a disposable database
([STORAGE.md](STORAGE.md#conformance-checks)).

## Add approvals and a budget

The authorization gate is a hook the loop calls for every tool call before
the tool starts. It returns `allow`, `deny` or `ask`. A denied call never
runs, and the model is shown your reason. An `ask` holds the call: the loop
returns a `checkpointed` outcome with `awaiting: "authorization"`, and you
call the loop again when you have an answer. A budget stops the loop with a
`limited` outcome before the first model call after a bound is reached.

The gate hook, the budget object and the code that answers a held call are
in [GUARDS.md](GUARDS.md). Pass both options to the `runAgentLoop()` call of
the first recipe.

Key your approvals on `invocation.idempotencyKey`, because providers can
reuse a call ID in a later turn. When a call is held, the outcome's
`heldCalls` gives that key for each one, so the code that collects the
answer stores it under the same key. Your rules, the place approvals are stored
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

`environmentEvent()`, `feedbackEvent()` and `evaluationEvent()` build the
events, and your host appends them with `journal.append()`
([RECORD.md](RECORD.md#append-a-record) has the code).

`evaluationProjection` is a derived view (a projection, in the code):
`foldProjection()` computes it from the events, and you can compute it again
at any time. An evaluator that could not reach a verdict records
`outcome: "not_evaluated"`, which is distinct from a failing score. See
[RECORD.md](RECORD.md).

## Inspect and export

Everything about a session can be computed from its journal. Three views
ship: an HTML viewer, a telemetry summary, and an export to the Agent
Trajectory Interchange Format (ATIF) for other tools.

`renderSessionViewer(storage, sessionId)` returns the page
([INSPECTING.md](INSPECTING.md)), `foldProjection()` with
`telemetryProjection` the summary
([TELEMETRY.md](TELEMETRY.md#compute-the-summary)), and `toAtifTrajectory()`
the export ([EXPORT.md](EXPORT.md)).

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
for it.

The recipe is one function that the tool's executor and the parent's
`reconcileAction` both call, so a crash in the middle neither loses the
child nor starts a second one
([Spawning a child from a tool call](LOOP.md#spawning-a-child-from-a-tool-call)).
What the child inherits is in
[Running a child session](LOOP.md#running-a-child-session). To run the child
on a worker instead, and for the other ways to bring its result back, see
[ORCHESTRATION.md](ORCHESTRATION.md#dispatching-a-child-session-to-a-worker).

## Move to workers and a queue

When work has to outlive the process that accepted it, enqueue a small
reference to the session and let a worker run the loop. The journal and your
`ModelInvoker` and `ActionExecutor` stay as they are.

A `SessionWorkDispatcher` enqueues the reference where a request is
accepted, and each worker process calls `runOne()` on a worker
([ORCHESTRATION.md](ORCHESTRATION.md#the-worker-host) has the code).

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
