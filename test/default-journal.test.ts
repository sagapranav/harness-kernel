import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  MemoryJournalStore,
  MemoryMailboxStore,
  canonicalJson,
  defaultRuntime,
  messageEvent,
  runAgentLoop,
  type ActionExecutor,
  type AgentLoopOptions,
  type ImmutableRunConfig,
  type JournalEvent,
  type JournalStore,
  type LoopOutcome,
  type ModelInvoker,
  type ModelStopReason,
  type RuntimeServices,
} from "../src/index.js";
import { JsonlJournalStore } from "../src/node.js";

// Pinned digests of journals written on default paths: no guard option, no
// cut-off option, nothing 0.3.2 or later added. Each digest covers every
// event envelope and every outcome of its scenario, so a change to an id, an
// order, a field, or a default on that path fails here. A digest that has to
// change means the change was not an addition.
//
// `test/loop-guards.test.ts` pins the first such scenario; these widen the
// coverage to the paths it does not reach. The values were produced by
// running this file against the commit before guards existed (dc7a55e,
// version 0.2.0); the same file gives the same values on 0.3.1 (eb305bf).

const NOW = "2026-01-01T00:00:00.000Z";

function fixedRuntime(): RuntimeServices {
  let counter = 0;
  return {
    createId: (prefix) => `${prefix ?? "id"}_${(counter += 1)}`,
    nowIso: () => NOW,
    sha256: defaultRuntime.sha256,
  };
}

function config(version = 1): ImmutableRunConfig {
  return {
    id: "golden-config",
    version,
    createdAt: NOW,
    provider: { provider: "test", model: "test-model" },
    systemPrompt: "be brief",
    tools: [
      { name: "alpha", description: "a", inputSchema: { type: "object" } },
      { name: "beta", description: "b", inputSchema: { type: "object" } },
    ],
  };
}

interface Step {
  calls?: Array<{ id: string; name: string }>;
  text?: string;
  stop?: ModelStopReason;
  throws?: string;
}

function scriptedModel(runtime: RuntimeServices, steps: Step[]): ModelInvoker {
  let call = 0;
  return {
    async invoke() {
      const step = steps[call];
      call += 1;
      if (step === undefined) throw new Error("model script exhausted");
      if (step.throws !== undefined) throw new Error(step.throws);
      return {
        message: {
          id: runtime.createId("msg"),
          role: "assistant",
          createdAt: runtime.nowIso(),
          content:
            step.calls === undefined
              ? [{ type: "text", text: step.text ?? "done" }]
              : step.calls.map((entry) => ({
                  type: "tool_call" as const,
                  id: entry.id,
                  name: entry.name,
                  input: {},
                })),
        },
        telemetry: {
          provider: "test",
          model: "test-model",
          latencyMs: 1,
          stopReason:
            step.stop ?? (step.calls === undefined ? "end" : "tool_use"),
          usage: { inputTokens: 10, outputTokens: 2 },
        },
      };
    },
  };
}

const succeeding: ActionExecutor = {
  async execute(invocation) {
    return {
      invocationId: invocation.invocationId,
      status: "succeeded",
      content: [{ type: "text", text: `ran ${invocation.call.name}` }],
    };
  },
};

function userEvent(runtime: RuntimeServices, text: string) {
  return messageEvent({
    id: runtime.createId("msg"),
    role: "user",
    createdAt: runtime.nowIso(),
    content: [{ type: "text", text }],
  });
}

interface Scenario {
  runtime: RuntimeServices;
  journal: JournalStore;
  sessionId: string;
  run(steps: Step[], extra?: Partial<AgentLoopOptions>): Promise<LoopOutcome>;
}

async function digestOf(
  sessionId: string,
  body: (scenario: Scenario) => Promise<LoopOutcome[]>,
  makeJournal: (runtime: RuntimeServices) => JournalStore = (runtime) =>
    new MemoryJournalStore(runtime),
): Promise<{ digest: string; outcomes: LoopOutcome[]; types: string[] }> {
  const runtime = fixedRuntime();
  const journal = makeJournal(runtime);
  await journal.append(sessionId, userEvent(runtime, "begin"));
  const outcomes = await body({
    runtime,
    journal,
    sessionId,
    run: (steps, extra = {}) =>
      runAgentLoop({
        sessionId,
        config: config(),
        journal,
        model: scriptedModel(runtime, steps),
        actions: succeeding,
        runtime,
        ...extra,
      }),
  });
  const events: JournalEvent[] = await journal.read(sessionId);
  const digest = await defaultRuntime.sha256(
    new TextEncoder().encode(canonicalJson({ outcomes, events })),
  );
  return { digest, outcomes, types: events.map((event) => event.type) };
}

test("default journal: a thrown model call that is retried", async () => {
  const { digest, outcomes, types } = await digestOf(
    "golden-retry",
    async ({ run }) => [
      await run([{ throws: "connection reset" }, { throws: "timeout" }, {}], {
        modelRetryDelayMs: () => 0,
      }),
      // Without a retry hook the first throw ends the run.
      await run([{ throws: "connection reset" }]),
    ],
  );
  assert.deepEqual(outcomes, [
    { status: "completed", turns: 1 },
    { status: "failed", turns: 1, error: "connection reset" },
  ]);
  assert.deepEqual(types, [
    "message.appended",
    "model.call.started",
    "model.call.completed",
    "model.call.started",
    "model.call.completed",
    "model.call.started",
    "model.call.completed",
    "message.appended",
    "run.completed",
    "model.call.started",
    "model.call.completed",
    "run.completed",
  ]);
  assert.equal(
    digest,
    "fd30f5c30d41b64600267a924a4b7c46ab79349f3b7f6440c0939cb0a21189f5",
  );
});

test("default journal: a response rejected as a protocol error", async () => {
  const { digest, outcomes, types } = await digestOf(
    "golden-protocol-error",
    async ({ run }) => [
      await run([
        {
          calls: [
            { id: "same", name: "alpha" },
            { id: "same", name: "beta" },
          ],
        },
      ]),
    ],
  );
  assert.deepEqual(outcomes, [
    { status: "failed", turns: 1, error: "duplicate tool call id: same" },
  ]);
  assert.deepEqual(types, [
    "message.appended",
    "model.call.started",
    "model.call.completed",
    "model.protocol.error",
    "run.completed",
  ]);
  assert.equal(
    digest,
    "658e1899235ceadc57f8b7ec4387fbb92902fd83cf4bdac22cad6a01e09f0a9c",
  );
});

test("default journal: an answer that stops at the output limit", async () => {
  const { digest, outcomes, types } = await digestOf(
    "golden-length",
    async ({ run, journal, runtime, sessionId }) => {
      const first = await run([{ text: "a long answer that", stop: "length" }]);
      // The host's own reply after the checkpoint, and a plain end.
      await journal.append(sessionId, userEvent(runtime, "go on"));
      return [first, await run([{ text: "ends here" }])];
    },
  );
  assert.deepEqual(outcomes, [
    { status: "checkpointed", turns: 1, reason: "model output limit reached" },
    { status: "completed", turns: 1 },
  ]);
  assert.deepEqual(types, [
    "message.appended",
    "model.call.started",
    "model.call.completed",
    "message.appended",
    "run.completed",
    "message.appended",
    "model.call.started",
    "model.call.completed",
    "message.appended",
    "run.completed",
  ]);
  assert.equal(
    digest,
    "11215942d6fe41aea6a6e2e3f37319e8bca85eb39707a2089b1221cb0fb74d5c",
  );
});

test("default journal: a failed receipt and an executor that throws", async () => {
  const actions: ActionExecutor = {
    async execute(invocation) {
      if (invocation.call.name === "beta") throw new Error("disk full");
      return {
        invocationId: invocation.invocationId,
        status: "failed",
        content: [{ type: "text", text: "no such file" }],
      };
    },
  };
  const { digest, outcomes, types } = await digestOf(
    "golden-failed-receipt",
    async ({ run }) => [
      await run(
        [
          {
            calls: [
              { id: "call-a", name: "alpha" },
              { id: "call-b", name: "beta" },
            ],
          },
          { text: "both failed" },
        ],
        { actions },
      ),
    ],
  );
  assert.deepEqual(outcomes, [{ status: "completed", turns: 2 }]);
  assert.deepEqual(types, [
    "message.appended",
    "model.call.started",
    "model.call.completed",
    "message.appended",
    "action.started",
    "action.started",
    "action.completed",
    "action.completed",
    "message.appended",
    "message.appended",
    "model.call.started",
    "model.call.completed",
    "message.appended",
    "run.completed",
  ]);
  assert.equal(
    digest,
    "52d2fc940f24ea7465c31494d23c48d5fedd87626cd620e67574ec498b6b4183",
  );
});

test("default journal: a shouldCheckpoint checkpoint and its continuation", async () => {
  const { digest, outcomes, types } = await digestOf(
    "golden-checkpoint",
    async ({ run }) => {
      let boundaries = 0;
      const first = await run([{ calls: [{ id: "call-a", name: "alpha" }] }], {
        // The first boundary passes; the second asks for a checkpoint.
        shouldCheckpoint: () =>
          (boundaries += 1) > 1 ? "host deadline approaching" : null,
      });
      return [first, await run([{ text: "done" }])];
    },
  );
  assert.deepEqual(outcomes, [
    { status: "checkpointed", turns: 1, reason: "host deadline approaching" },
    { status: "completed", turns: 1 },
  ]);
  assert.deepEqual(types, [
    "message.appended",
    "model.call.started",
    "model.call.completed",
    "message.appended",
    "action.started",
    "action.completed",
    "message.appended",
    "run.completed",
    "model.call.started",
    "model.call.completed",
    "message.appended",
    "run.completed",
  ]);
  assert.equal(
    digest,
    "bed0fefe610d9c69b9b2535348bff8123345dcb35fe1111aad83bea226beb5a2",
  );
});

test("default journal: mail delivered at a turn boundary and after a final answer", async () => {
  const { digest, outcomes, types } = await digestOf(
    "golden-mailbox",
    async ({ run, runtime, sessionId }) => {
      const mailbox = new MemoryMailboxStore(runtime);
      const send = (id: string, text: string) =>
        mailbox.send({
          id,
          senderSessionId: "parent",
          recipientSessionId: sessionId,
          createdAt: NOW,
          body: { type: "message", content: [{ type: "text", text }] },
        });
      await send("note-1", "also check the logs");
      const actions: ActionExecutor = {
        async execute(invocation) {
          // Lands while the turn's tool runs; read at the next boundary.
          await send("note-2", "and the metrics");
          return succeeding.execute(invocation);
        },
      };
      return [
        await run(
          [{ calls: [{ id: "call-a", name: "alpha" }] }, { text: "done" }],
          { mailbox, actions },
        ),
      ];
    },
  );
  assert.deepEqual(outcomes, [{ status: "completed", turns: 2 }]);
  assert.deepEqual(types, [
    "message.appended",
    "mailbox.message.received",
    "model.call.started",
    "model.call.completed",
    "message.appended",
    "action.started",
    "action.completed",
    "message.appended",
    "mailbox.message.received",
    "model.call.started",
    "model.call.completed",
    "message.appended",
    "run.completed",
  ]);
  assert.equal(
    digest,
    "9438334257459234321018337325c835c36e4c7da76c858a49b4737421a7e529",
  );
});

test("default journal: the file journal writes the events the memory journal does", async () => {
  const body = async ({ run }: Scenario): Promise<LoopOutcome[]> => [
    await run([
      {
        calls: [
          { id: "call-a", name: "alpha" },
          { id: "call-b", name: "beta" },
        ],
      },
      { text: "done" },
    ]),
    await run([{ text: "again" }]),
  ];
  const root = await mkdtemp(join(tmpdir(), "kernel-golden-"));
  try {
    const memory = await digestOf("golden-file", body);
    const file = await digestOf(
      "golden-file",
      body,
      (runtime) => new JsonlJournalStore(root, runtime),
    );
    assert.deepEqual(file.outcomes, [
      { status: "completed", turns: 2 },
      { status: "completed", turns: 1 },
    ]);
    assert.deepEqual(file.types, memory.types);
    assert.equal(file.digest, memory.digest);
    assert.equal(
      file.digest,
      "625ad0532f46de5294951cecc65739a175e3adebe50ecba4fd80c5430b84e6b5",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
