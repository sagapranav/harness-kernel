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
  runAgentLoop,
  userMessage,
  type ActionAuthorization,
  type ActionExecutor,
  type AgentLoopOptions,
  type ImmutableRunConfig,
  type JournalEvent,
  type JournalStore,
  type LoopOutcome,
  type RuntimeServices,
} from "../src/index.js";
import {
  fixedRuntime,
  scriptedModel,
  type ScriptedReplyInput,
} from "../src/testing.js";
import { JsonlJournalStore } from "../src/node.js";

// Pinned digests of journals written on default paths: no guard option, no
// cut-off option, nothing 0.3.2 or later added. (The last test of the file
// is the exception and says so: it pins a journal written with a gate.) Each digest covers every
// event envelope and every outcome of its scenario, so a change to an id, an
// order, a field, or a default on that path fails here. A digest that has to
// change means the change was not an addition.
//
// `test/loop-guards.test.ts` pins the first such scenario; these widen the
// coverage to the paths it does not reach. The values were produced by
// running this file against the commit before guards existed (dc7a55e,
// version 0.2.0); the same file gives the same values on 0.3.1 (eb305bf).

const NOW = "2026-01-01T00:00:00.000Z";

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

/** Latency and usage every scripted reply reports unless it says otherwise. */
const TELEMETRY = { latencyMs: 1, usage: { inputTokens: 10, outputTokens: 2 } };

const succeeding: ActionExecutor = {
  async execute(invocation) {
    return {
      invocationId: invocation.invocationId,
      status: "succeeded",
      content: [{ type: "text", text: `ran ${invocation.call.name}` }],
    };
  },
};

interface Scenario {
  runtime: RuntimeServices;
  journal: JournalStore;
  sessionId: string;
  run(
    steps: ScriptedReplyInput[],
    extra?: Partial<AgentLoopOptions>,
  ): Promise<LoopOutcome>;
}

async function digestOf(
  sessionId: string,
  body: (scenario: Scenario) => Promise<LoopOutcome[]>,
  makeJournal: (runtime: RuntimeServices) => JournalStore = (runtime) =>
    new MemoryJournalStore(runtime),
): Promise<{
  digest: string;
  outcomes: LoopOutcome[];
  types: string[];
  events: JournalEvent[];
}> {
  const runtime = fixedRuntime();
  const journal = makeJournal(runtime);
  await journal.append(sessionId, userMessage("begin", { runtime }));
  const outcomes = await body({
    runtime,
    journal,
    sessionId,
    run: (steps, extra = {}) =>
      runAgentLoop({
        sessionId,
        config: config(),
        journal,
        model: scriptedModel(steps, { runtime, ...TELEMETRY }),
        actions: succeeding,
        runtime,
        ...extra,
      }),
  });
  const events: JournalEvent[] = await journal.read(sessionId);
  const digest = await defaultRuntime.sha256(
    new TextEncoder().encode(canonicalJson({ outcomes, events })),
  );
  return { digest, outcomes, types: events.map((event) => event.type), events };
}

test("default journal: a thrown model call that is retried", async () => {
  const { digest, outcomes, types } = await digestOf(
    "golden-retry",
    async ({ run }) => [
      await run(
        [{ throws: "connection reset" }, { throws: "timeout" }, "done"],
        {
          modelRetryDelayMs: () => 0,
        },
      ),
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
          toolCalls: [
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
      const first = await run([
        { text: "a long answer that", stopReason: "length" },
      ]);
      // The host's own reply after the checkpoint, and a plain end.
      await journal.append(sessionId, userMessage("go on", { runtime }));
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
            toolCalls: [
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
      const first = await run(
        [{ toolCalls: [{ id: "call-a", name: "alpha" }] }],
        {
          // The first boundary passes; the second asks for a checkpoint.
          shouldCheckpoint: () =>
            (boundaries += 1) > 1 ? "host deadline approaching" : null,
        },
      );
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
          [{ toolCalls: [{ id: "call-a", name: "alpha" }] }, { text: "done" }],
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
        toolCalls: [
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

// ---------------------------------------------------------------------------
// A gate path
// ---------------------------------------------------------------------------
//
// The digests above are of journals written with no guard option set, and
// those are the journals 0.3.2 leaves byte for byte as they were. A journal
// written with `authorizeAction` (an option since 0.3.0) is not among them:
// 0.3.2 adds `idempotencyKey` to every `authorization.decided` and
// `authorization.requested` event, and `heldCalls` to the `checkpointed`
// outcome of a held call, in the return value and in `run.completed`.
//
// This test pins that journal twice. The first digest is of the journal as
// 0.3.2 writes it, so the next change to a gate journal cannot go
// unnoticed. The second is of the same journal with exactly those two
// fields removed, and it is the digest 0.3.1 (eb305bf) gives for this
// scenario: the two fields are the whole difference.

test("gate journal: allow, deny, and ask then resume, pinned as 0.3.2 writes it and against 0.3.1", async () => {
  const answers: Record<string, ActionAuthorization> = {
    "call-allow": { decision: "allow", grant: "policy:read" },
    "call-deny": { decision: "deny", reason: "not in this workspace" },
    "call-ask": {
      decision: "ask",
      reason: "needs a human",
      request: { level: 2 },
    },
    "call-ask-2": { decision: "ask", reason: "needs a human" },
  };
  const authorizeAction: AgentLoopOptions["authorizeAction"] = async (
    invocation,
  ) => answers[invocation.call.id]!;
  const { digest, outcomes, types, events } = await digestOf(
    "golden-gate",
    async ({ run }) => {
      const first = await run(
        [
          {
            toolCalls: [
              { id: "call-allow", name: "alpha" },
              { id: "call-deny", name: "beta" },
              { id: "call-ask", name: "alpha" },
            ],
          },
        ],
        { authorizeAction },
      );
      // The host has an answer: the held call is allowed on resume, and
      // the model's next call is held in turn.
      answers["call-ask"] = { decision: "allow" };
      const second = await run(
        [{ toolCalls: [{ id: "call-ask-2", name: "beta" }] }],
        { authorizeAction },
      );
      // That one is denied on resume, and the model finishes.
      answers["call-ask-2"] = {
        decision: "deny",
        reason: "the reviewer said no",
      };
      return [first, second, await run(["done"], { authorizeAction })];
    },
  );
  assert.deepEqual(
    outcomes.map((outcome) => [
      outcome.status,
      outcome.turns,
      outcome.status === "checkpointed" ? outcome.heldCalls : undefined,
    ]),
    [
      [
        "checkpointed",
        1,
        [
          {
            callId: "call-ask",
            idempotencyKey: "golden-gate:call-ask",
            requestEventId: "evt_14",
          },
        ],
      ],
      [
        "checkpointed",
        1,
        [
          {
            callId: "call-ask-2",
            idempotencyKey: "golden-gate:call-ask-2",
            requestEventId: "evt_37",
          },
        ],
      ],
      ["completed", 1, undefined],
    ],
  );
  assert.deepEqual(types, [
    "message.appended",
    "model.call.started",
    "model.call.completed",
    "message.appended",
    "authorization.decided",
    "authorization.decided",
    "authorization.decided",
    "authorization.requested",
    "action.started",
    "action.completed",
    "message.appended",
    "message.appended",
    "message.appended",
    "run.completed",
    "authorization.decided",
    "action.started",
    "action.completed",
    "message.appended",
    "model.call.started",
    "model.call.completed",
    "message.appended",
    "authorization.decided",
    "authorization.requested",
    "message.appended",
    "run.completed",
    "authorization.decided",
    "message.appended",
    "model.call.started",
    "model.call.completed",
    "message.appended",
    "run.completed",
  ]);
  // The journal as 0.3.2 writes it.
  assert.equal(
    digest,
    "704712048439f6e16666859fd8a943c3c8508ace75dd5dc311bb372b26db0774",
  );

  // Every authorization event carries the key, and nothing else does that
  // 0.3.1 did not write.
  const authorizations = events.filter(
    (event) =>
      event.type === "authorization.decided" ||
      event.type === "authorization.requested",
  );
  assert.equal(authorizations.length, 8);
  for (const event of authorizations) {
    assert.equal(
      (event.data as { idempotencyKey?: string }).idempotencyKey,
      `golden-gate:${(event.data as { callId: string }).callId}`,
    );
  }
  // The same journal without the two fields is the journal 0.3.1 writes.
  const before = JSON.parse(JSON.stringify({ outcomes, events })) as {
    outcomes: Array<Record<string, unknown>>;
    events: Array<{ type: string; data: Record<string, unknown> }>;
  };
  for (const outcome of before.outcomes) delete outcome.heldCalls;
  for (const event of before.events) {
    if (
      event.type === "authorization.decided" ||
      event.type === "authorization.requested"
    ) {
      delete event.data.idempotencyKey;
    }
    if (event.type === "run.completed") {
      delete (event.data.outcome as Record<string, unknown>).heldCalls;
    }
  }
  assert.equal(
    await defaultRuntime.sha256(
      new TextEncoder().encode(canonicalJson(before)),
    ),
    "82e082265e42f176dcbe4bf956b50f1a1a5651c3e54aed83ae15d4228524c734",
  );
});
