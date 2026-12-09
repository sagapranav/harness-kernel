// Run with:
//   npm install && npm run build && node dist/examples/basic-agent.js
//
// The smallest complete harness: one session, one tool, and a model invoker
// and an action executor written out by hand, so every field the loop needs
// from each is visible. The model asks for the tool once and then answers.
// The program prints the loop's outcome and the context computed from the
// journal.
import {
  SessionManager,
  createId,
  createMemoryStorage,
  messageEvent,
  nowIso,
  runAgentLoop,
  type ActionExecutor,
  type ImmutableRunConfig,
  type ModelInvoker,
} from "@sagapranav/harness-kernel";

// Everything the harness keeps lives behind one storage bundle. This one is
// in memory. To keep sessions on disk, change this line and nothing else:
//   import { createFileStorage } from "@sagapranav/harness-kernel/node";
//   const storage = createFileStorage("./harness-data");
const storage = createMemoryStorage();
const journal = storage.journal;
const sessions = new SessionManager(storage.journal, storage.sessions);

const config: ImmutableRunConfig = {
  id: "basic-agent-v1",
  version: 1,
  // A config is stored once under its id and compared whole, so every field
  // is a constant: a timestamp read from the clock here would make the
  // second start against file storage a config conflict. Change the config,
  // change the id.
  createdAt: "2026-01-01T00:00:00.000Z",
  provider: { provider: "example", model: "deterministic-demo" },
  tools: [
    {
      name: "lookup",
      description: "Return one deterministic fact.",
      inputSchema: { type: "object", properties: {} },
    },
  ],
};

const session = await sessions.create(config, {
  purpose: "Demonstrate the loop",
});
await journal.append(
  session.id,
  messageEvent({
    id: createId("msg"),
    role: "user",
    createdAt: nowIso(),
    content: [{ type: "text", text: "Look up the answer." }],
  }),
);

let calls = 0;
const model: ModelInvoker = {
  async invoke() {
    calls += 1;
    return {
      message: {
        id: createId("msg"),
        role: "assistant",
        createdAt: nowIso(),
        content:
          calls === 1
            ? [{ type: "tool_call", id: "lookup-1", name: "lookup", input: {} }]
            : [{ type: "text", text: "The tool returned 42." }],
      },
      telemetry: {
        provider: "example",
        model: "deterministic-demo",
        latencyMs: 0,
        stopReason: calls === 1 ? "tool_use" : "end",
        usage: { inputTokens: 0, outputTokens: 0 },
      },
    };
  },
};

const actions: ActionExecutor = {
  async execute(invocation) {
    return {
      invocationId: invocation.invocationId,
      status: "succeeded",
      content: [{ type: "text", text: "42" }],
    };
  },
};

console.log(
  await runAgentLoop({
    sessionId: session.id,
    config,
    journal,
    model,
    actions,
  }),
);
console.log(await sessions.project(session.id));
