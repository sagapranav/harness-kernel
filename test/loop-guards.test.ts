import assert from "node:assert/strict";
import test from "node:test";
import {
  AWAITING_AUTHORIZATION_STATUS,
  EVENT_TYPES,
  MemoryJournalStore,
  canonicalJson,
  compactionBoundaryError,
  compactionEvent,
  compareFingerprints,
  defaultRuntime,
  fingerprintContext,
  foldProjection,
  inspectActionState,
  measureBudgetUsage,
  messageChainHash,
  messageEvent,
  projectContext,
  runAgentLoop,
  telemetryProjection,
  type ActionAuthorization,
  type ActionExecutor,
  type ActionInvocation,
  type AgentLoopOptions,
  type CanonicalMessage,
  type ImmutableRunConfig,
  type JournalEvent,
  type ModelInvoker,
  type RuntimeServices,
  type ToolResultBlock,
} from "../src/index.js";

const NOW = "2026-01-01T00:00:00.000Z";

/** Counter ids and a fixed clock make every journal reproducible. */
function fixedRuntime(): RuntimeServices {
  let counter = 0;
  return {
    createId: (prefix) => `${prefix ?? "id"}_${(counter += 1)}`,
    nowIso: () => NOW,
    sha256: defaultRuntime.sha256,
  };
}

function runConfig(
  overrides: Partial<ImmutableRunConfig> = {},
): ImmutableRunConfig {
  return {
    id: "guard-config",
    version: 1,
    createdAt: NOW,
    provider: { provider: "test", model: "test-model" },
    systemPrompt: "be brief",
    tools: [
      { name: "alpha", description: "a", inputSchema: { type: "object" } },
      { name: "beta", description: "b", inputSchema: { type: "object" } },
    ],
    ...overrides,
  };
}

interface Step {
  calls?: Array<{ id: string; name: string }>;
  text?: string;
  costUsd?: number;
  inputTokens?: number;
  outputTokens?: number;
  throws?: string;
}

/** Replays a fixed script and records the context each call was shown. */
function scriptedModel(
  runtime: RuntimeServices,
  steps: Step[],
): ModelInvoker & { seen: CanonicalMessage[][] } {
  const seen: CanonicalMessage[][] = [];
  return {
    seen,
    async invoke(request) {
      const step = steps[seen.length];
      seen.push(structuredClone(request.context.messages));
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
              : step.calls.map((call) => ({
                  type: "tool_call" as const,
                  id: call.id,
                  name: call.name,
                  input: {},
                })),
        },
        telemetry: {
          provider: "test",
          model: "test-model",
          latencyMs: 1,
          stopReason: step.calls === undefined ? "end" : "tool_use",
          usage: {
            inputTokens: step.inputTokens ?? 10,
            outputTokens: step.outputTokens ?? 2,
          },
          ...(step.costUsd === undefined ? {} : { costUsd: step.costUsd }),
        },
      };
    },
  };
}

function recordingExecutor(): ActionExecutor & { ran: ActionInvocation[] } {
  const ran: ActionInvocation[] = [];
  return {
    ran,
    async execute(invocation) {
      ran.push(structuredClone(invocation));
      return {
        invocationId: invocation.invocationId,
        status: "succeeded",
        content: [{ type: "text", text: `ran ${invocation.call.name}` }],
      };
    },
  };
}

function userEvent(runtime: RuntimeServices, text: string) {
  return messageEvent({
    id: runtime.createId("msg"),
    role: "user",
    createdAt: runtime.nowIso(),
    content: [{ type: "text", text }],
  });
}

function ofType(events: JournalEvent[], type: string): JournalEvent[] {
  return events.filter((event) => event.type === type);
}

function dataOf(event: JournalEvent | undefined): Record<string, unknown> {
  assert.ok(event !== undefined, "expected an event");
  return event.data;
}

function toolResults(messages: CanonicalMessage[]): ToolResultBlock[] {
  return messages.flatMap((message) =>
    message.content.filter(
      (block): block is ToolResultBlock => block.type === "tool_result",
    ),
  );
}

function resultText(block: ToolResultBlock | undefined): string {
  assert.ok(block !== undefined, "expected a tool result");
  return block.content
    .map((part) => (part.type === "text" ? part.text : ""))
    .join("");
}

/** Providers reject a tool call without exactly one result, and vice versa. */
function assertPaired(messages: CanonicalMessage[]): void {
  const calls = messages.flatMap((message) =>
    message.content.flatMap((block) =>
      block.type === "tool_call" ? [block.id] : [],
    ),
  );
  const results = toolResults(messages).map((block) => block.toolCallId);
  assert.deepEqual([...results].sort(), [...calls].sort());
  assert.equal(new Set(results).size, results.length);
}

interface Harness {
  runtime: RuntimeServices;
  journal: MemoryJournalStore;
  sessionId: string;
  model: ReturnType<typeof scriptedModel>;
  actions: ReturnType<typeof recordingExecutor>;
  run(extra?: Partial<AgentLoopOptions>): ReturnType<typeof runAgentLoop>;
  events(): Promise<JournalEvent[]>;
}

async function harness(sessionId: string, steps: Step[]): Promise<Harness> {
  const runtime = fixedRuntime();
  const journal = new MemoryJournalStore(runtime);
  const model = scriptedModel(runtime, steps);
  const actions = recordingExecutor();
  await journal.append(sessionId, userEvent(runtime, "begin"));
  return {
    runtime,
    journal,
    sessionId,
    model,
    actions,
    run: (extra = {}) =>
      runAgentLoop({
        sessionId,
        config: runConfig(),
        journal,
        model,
        actions,
        runtime,
        ...extra,
      }),
    events: () => journal.read(sessionId),
  };
}

const ONE_CALL: Step[] = [
  { calls: [{ id: "call-a", name: "alpha" }] },
  { text: "done" },
];
const TWO_CALLS: Step[] = [
  {
    calls: [
      { id: "call-a", name: "alpha" },
      { id: "call-b", name: "beta" },
    ],
  },
  { text: "done" },
];

// ---------------------------------------------------------------------------
// Authorization gate
// ---------------------------------------------------------------------------

test("gate allow journals the decision first and passes the grant to the action", async () => {
  const h = await harness("allow", ONE_CALL);
  const consulted: ActionInvocation[] = [];
  const outcome = await h.run({
    authorizeAction: async (invocation) => {
      consulted.push(structuredClone(invocation));
      return { decision: "allow", grant: "grant-7", reason: "policy ok" };
    },
  });
  assert.deepEqual(outcome, { status: "completed", turns: 2 });

  const events = await h.events();
  const decided = ofType(events, EVENT_TYPES.authorizationDecided);
  const started = ofType(events, EVENT_TYPES.actionStarted);
  assert.equal(decided.length, 1);
  assert.equal(started.length, 1);
  assert.ok(decided[0]!.sequence < started[0]!.sequence);
  assert.equal(decided[0]!.category, "trace");
  assert.equal(decided[0]!.affectsContext, false);
  const invocation = dataOf(started[0]).invocation as ActionInvocation;
  assert.deepEqual(decided[0]!.data, {
    callId: "call-a",
    toolName: "alpha",
    invocationId: invocation.invocationId,
    decision: "allow",
    reason: "policy ok",
    grant: "grant-7",
  });
  assert.equal(invocation.authorityGrant, "grant-7");
  assert.equal(h.actions.ran[0]!.authorityGrant, "grant-7");
  // The hook saw the call before any grant existed.
  assert.equal(consulted[0]!.call.id, "call-a");
  assert.equal(consulted[0]!.authorityGrant, undefined);
  assert.equal(consulted[0]!.idempotencyKey, "allow:call-a");
  assert.equal(ofType(events, EVENT_TYPES.authorizationRequested).length, 0);

  // An allow without a grant leaves the invocation exactly as it is today.
  const plain = await harness("allow-plain", ONE_CALL);
  await plain.run({ authorizeAction: async () => ({ decision: "allow" }) });
  assert.equal("authorityGrant" in plain.actions.ran[0]!, false);
  assert.equal(
    "grant" in dataOf(ofType(await plain.events(), "authorization.decided")[0]),
    false,
  );
});

test("gate deny shows the model the reason, starts nothing, and the run continues", async () => {
  const h = await harness("deny", ONE_CALL);
  const outcome = await h.run({
    authorizeAction: async () => ({
      decision: "deny",
      reason: "production writes are frozen",
    }),
  });
  assert.deepEqual(outcome, { status: "completed", turns: 2 });
  assert.equal(h.actions.ran.length, 0);

  const events = await h.events();
  assert.equal(ofType(events, EVENT_TYPES.actionStarted).length, 0);
  assert.equal(ofType(events, EVENT_TYPES.actionCompleted).length, 0);
  assert.equal(
    dataOf(ofType(events, EVENT_TYPES.authorizationDecided)[0]).reason,
    "production writes are frozen",
  );

  const shown = toolResults(h.model.seen[1]!);
  assert.equal(shown.length, 1);
  assert.equal(shown[0]!.toolCallId, "call-a");
  assert.equal(shown[0]!.isError, true);
  assert.match(resultText(shown[0]), /denied/i);
  assert.match(resultText(shown[0]), /production writes are frozen/);
  assertPaired(h.model.seen[1]!);

  // A denied call is resolved: nothing is left for crash recovery to repair.
  assert.deepEqual(inspectActionState(events), {
    unstartedCalls: [],
    unresolved: [],
    missingResults: [],
    awaitingAuthorization: [],
    deniedWithoutResult: [],
  });
});

test("gate ask checkpoints, then a resumed allow executes the held call", async () => {
  const h = await harness("ask-allow", ONE_CALL);
  const first = await h.run({
    authorizeAction: async () => ({
      decision: "ask",
      reason: "needs a human",
      request: { approver: "oncall", risk: "high" },
    }),
  });
  assert.equal(first.status, "checkpointed");
  assert.match((first as { reason: string }).reason, /await authorization/);
  assert.equal(h.actions.ran.length, 0);
  assert.equal(h.model.seen.length, 1);

  let events = await h.events();
  const requested = ofType(events, EVENT_TYPES.authorizationRequested);
  assert.equal(requested.length, 1);
  assert.equal(requested[0]!.category, "control");
  assert.equal(requested[0]!.affectsContext, false);
  assert.deepEqual(requested[0]!.data, {
    callId: "call-a",
    toolName: "alpha",
    decisionEventId: ofType(events, EVENT_TYPES.authorizationDecided)[0]!.id,
    reason: "needs a human",
    request: { approver: "oncall", risk: "high" },
  });
  assert.equal(ofType(events, EVENT_TYPES.actionStarted).length, 0);

  // The checkpointed transcript is paired by a placeholder result that the
  // inspection does not mistake for the call's outcome.
  const held = projectContext(h.sessionId, events).messages;
  assertPaired(held);
  assert.equal(held.at(-1)!.metadata?.status, AWAITING_AUTHORIZATION_STATUS);
  assert.match(resultText(toolResults(held)[0]), /awaiting authorization/);
  const inspection = inspectActionState(events);
  assert.deepEqual(inspection.unstartedCalls, []);
  assert.equal(inspection.awaitingAuthorization.length, 1);
  assert.equal(
    inspection.awaitingAuthorization[0]!.requestEventId,
    requested[0]!.id,
  );
  assert.equal(inspection.awaitingAuthorization[0]!.hasPlaceholder, true);

  const second = await h.run({
    authorizeAction: async () => ({ decision: "allow", grant: "approved-1" }),
  });
  assert.deepEqual(second, { status: "completed", turns: 1 });
  assert.equal(h.actions.ran.length, 1);
  assert.equal(h.actions.ran[0]!.authorityGrant, "approved-1");

  events = await h.events();
  assert.equal(ofType(events, EVENT_TYPES.authorizationRequested).length, 1);
  assert.deepEqual(
    ofType(events, EVENT_TYPES.authorizationDecided).map(
      (event) => event.data.decision,
    ),
    ["ask", "allow"],
  );
  // The model sees one result for the call: the real one, not the placeholder.
  const shown = toolResults(h.model.seen[1]!);
  assert.equal(shown.length, 1);
  assert.equal(resultText(shown[0]), "ran alpha");
  assert.equal(shown[0]!.isError, false);
  assertPaired(h.model.seen[1]!);
  assert.deepEqual(inspectActionState(events).awaitingAuthorization, []);
});

test("gate ask then a resumed deny never starts the action", async () => {
  const h = await harness("ask-deny", ONE_CALL);
  const first = await h.run({
    authorizeAction: async () => ({ decision: "ask" }),
  });
  assert.equal(first.status, "checkpointed");

  const second = await h.run({
    authorizeAction: async () => ({
      decision: "deny",
      reason: "approver declined",
    }),
  });
  assert.deepEqual(second, { status: "completed", turns: 1 });
  assert.equal(h.actions.ran.length, 0);

  const events = await h.events();
  assert.equal(ofType(events, EVENT_TYPES.actionStarted).length, 0);
  const shown = toolResults(h.model.seen[1]!);
  assert.equal(shown.length, 1);
  assert.equal(shown[0]!.isError, true);
  assert.match(resultText(shown[0]), /approver declined/);
  assertPaired(h.model.seen[1]!);
  const inspection = inspectActionState(events);
  assert.deepEqual(inspection.awaitingAuthorization, []);
  assert.deepEqual(inspection.deniedWithoutResult, []);
});

test("gate ask on one of two parallel calls runs the other and keeps the transcript paired", async () => {
  const h = await harness("ask-parallel", TWO_CALLS);
  const decide = async (
    invocation: ActionInvocation,
  ): Promise<ActionAuthorization> =>
    invocation.call.id === "call-a"
      ? { decision: "ask", reason: "alpha is sensitive" }
      : { decision: "allow" };
  const first = await h.run({ authorizeAction: decide });
  assert.deepEqual(first, {
    status: "checkpointed",
    turns: 1,
    reason: "1 action(s) await authorization",
  });
  // The sibling call ran in the same turn; the model was not called again.
  assert.deepEqual(
    h.actions.ran.map((invocation) => invocation.call.id),
    ["call-b"],
  );
  assert.equal(h.model.seen.length, 1);

  let events = await h.events();
  const held = projectContext(h.sessionId, events).messages;
  assertPaired(held);
  // Source order is preserved: the held call's placeholder, then the result.
  assert.deepEqual(
    toolResults(held).map((block) => [block.toolCallId, resultText(block)]),
    [
      [
        "call-a",
        'Tool "alpha" is awaiting authorization; the action has not run. Reason: alpha is sensitive',
      ],
      ["call-b", "ran beta"],
    ],
  );
  // Compacting past a held call would orphan the result that arrives later.
  assert.match(
    compactionBoundaryError(h.sessionId, events, events.at(-1)!.id) ?? "",
    /call-a/,
  );

  const second = await h.run({
    authorizeAction: async (invocation) => {
      assert.equal(invocation.call.id, "call-a");
      return { decision: "allow" };
    },
  });
  assert.deepEqual(second, { status: "completed", turns: 1 });
  assert.deepEqual(
    h.actions.ran.map((invocation) => invocation.call.id),
    ["call-b", "call-a"],
  );
  const shown = toolResults(h.model.seen[1]!);
  assert.deepEqual(shown.map((block) => resultText(block)).sort(), [
    "ran alpha",
    "ran beta",
  ]);
  assertPaired(h.model.seen[1]!);
  events = await h.events();
  assert.equal(ofType(events, EVENT_TYPES.actionStarted).length, 2);
  assert.equal(
    compactionBoundaryError(h.sessionId, events, events.at(-1)!.id),
    null,
  );
});

test("an unanswered request is not duplicated across resumes and never runs without a gate", async () => {
  const h = await harness("ask-twice", ONE_CALL);
  const ask = async (): Promise<ActionAuthorization> => ({ decision: "ask" });
  for (let resume = 0; resume < 3; resume += 1) {
    const outcome = await h.run({ authorizeAction: ask });
    assert.equal(outcome.status, "checkpointed");
  }
  // Resuming with the gate removed must hold the call, not execute it.
  const ungated = await h.run();
  assert.deepEqual(ungated, {
    status: "checkpointed",
    turns: 0,
    reason: "1 action(s) await authorization",
  });

  const events = await h.events();
  assert.equal(h.actions.ran.length, 0);
  assert.equal(h.model.seen.length, 1);
  assert.equal(ofType(events, EVENT_TYPES.authorizationRequested).length, 1);
  assert.equal(ofType(events, EVENT_TYPES.authorizationDecided).length, 3);
  assert.equal(ofType(events, EVENT_TYPES.runCompleted).length, 4);
  const placeholders = ofType(events, EVENT_TYPES.messageAppended).filter(
    (event) =>
      (event.data.message as CanonicalMessage).metadata?.status ===
      AWAITING_AUTHORIZATION_STATUS,
  );
  assert.equal(placeholders.length, 1);
  assertPaired(projectContext(h.sessionId, events).messages);
});

test("a gate that throws or answers nonsense fails the run and never allows", async () => {
  const h = await harness("gate-throws", TWO_CALLS);
  let consultations = 0;
  const failed = await h.run({
    authorizeAction: async (invocation) => {
      consultations += 1;
      if (invocation.call.id === "call-b")
        throw new Error("policy service down");
      return { decision: "allow" };
    },
  });
  assert.equal(failed.status, "failed");
  assert.match((failed as { error: string }).error, /authorizeAction failed/);
  assert.match((failed as { error: string }).error, /call-b/);
  assert.match((failed as { error: string }).error, /policy service down/);
  assert.equal(consultations, 2);
  // Nothing ran, not even the call that had already been allowed.
  assert.equal(h.actions.ran.length, 0);

  let events = await h.events();
  assert.equal(ofType(events, EVENT_TYPES.actionStarted).length, 0);
  assert.deepEqual(dataOf(events.at(-1)).outcome, failed);

  // A resume under the same broken gate fails the same way, before any of
  // the turn's calls has started.
  const again = await h.run({
    authorizeAction: async (invocation) => {
      if (invocation.call.id === "call-b") throw new Error("still down");
      return { decision: "allow" };
    },
  });
  assert.equal(again.status, "failed");
  assert.equal((again as { turns: number }).turns, 0);
  assert.match((again as { error: string }).error, /still down/);
  assert.equal(h.actions.ran.length, 0);
  assert.equal(ofType(await h.events(), EVENT_TYPES.actionStarted).length, 0);

  // The failure is not sticky: a working gate resumes the same turn.
  const resumed = await h.run({
    authorizeAction: async () => ({ decision: "allow" }),
  });
  assert.deepEqual(resumed, { status: "completed", turns: 1 });
  assert.equal(h.actions.ran.length, 2);
  events = await h.events();
  assert.equal(ofType(events, EVENT_TYPES.actionStarted).length, 2);

  for (const [name, bad] of [
    ["deny-without-reason", { decision: "deny" }],
    ["unknown-decision", { decision: "maybe" }],
    ["empty-grant", { decision: "allow", grant: "" }],
    ["undurable-request", { decision: "ask", request: { at: new Date() } }],
    ["not-an-object", true],
  ] as const) {
    const invalid = await harness(name, ONE_CALL);
    const outcome = await invalid.run({
      authorizeAction: async () => bad as never,
    });
    assert.equal(outcome.status, "failed", name);
    assert.match((outcome as { error: string }).error, /invalid decision/);
    assert.equal(invalid.actions.ran.length, 0, name);
    assert.equal(
      ofType(await invalid.events(), EVENT_TYPES.authorizationDecided).length,
      0,
      name,
    );
  }
});

/** A journal that stopped right after the assistant message for `call-a`. */
async function crashedAfterAssistant(sessionId: string): Promise<Harness> {
  const h = await harness(sessionId, [{ text: "done" }]);
  await h.journal.append(
    sessionId,
    messageEvent(
      {
        id: "assistant-crashed",
        role: "assistant",
        createdAt: NOW,
        content: [
          { type: "tool_call", id: "call-a", name: "alpha", input: {} },
        ],
      },
      "turn-crashed",
    ),
  );
  return h;
}

test("a crash between an allow decision and action.started consults the gate again", async () => {
  const h = await crashedAfterAssistant("crash-allow");
  await h.journal.append(h.sessionId, {
    category: "trace",
    type: EVENT_TYPES.authorizationDecided,
    turnId: "turn-crashed",
    data: {
      callId: "call-a",
      toolName: "alpha",
      invocationId: "invocation-lost",
      decision: "allow",
      grant: "stale-grant",
    },
  });
  assert.equal(inspectActionState(await h.events()).unstartedCalls.length, 1);

  let consultations = 0;
  const outcome = await h.run({
    authorizeAction: async () => {
      consultations += 1;
      return { decision: "allow", grant: "fresh-grant" };
    },
  });
  assert.deepEqual(outcome, { status: "completed", turns: 1 });
  assert.equal(consultations, 1);
  assert.equal(h.actions.ran.length, 1);
  // The journaled allow never reached an action, so its grant is not reused.
  assert.equal(h.actions.ran[0]!.authorityGrant, "fresh-grant");

  const events = await h.events();
  assert.equal(ofType(events, EVENT_TYPES.authorizationDecided).length, 2);
  assert.equal(ofType(events, EVENT_TYPES.actionStarted).length, 1);
  assertPaired(h.model.seen[0]!);

  // The same crash resumed under a gate that now refuses stays refused.
  const revoked = await crashedAfterAssistant("crash-allow-revoked");
  await revoked.journal.append(revoked.sessionId, {
    category: "trace",
    type: EVENT_TYPES.authorizationDecided,
    turnId: "turn-crashed",
    data: { callId: "call-a", toolName: "alpha", decision: "allow" },
  });
  await revoked.run({
    authorizeAction: async () => ({ decision: "deny", reason: "revoked" }),
  });
  assert.equal(revoked.actions.ran.length, 0);
  assert.match(resultText(toolResults(revoked.model.seen[0]!)[0]), /revoked/);
});

test("a crash after a deny decision is repaired from the journal without re-asking", async () => {
  const h = await crashedAfterAssistant("crash-deny");
  const decided = await h.journal.append(h.sessionId, {
    category: "trace",
    type: EVENT_TYPES.authorizationDecided,
    turnId: "turn-crashed",
    data: {
      callId: "call-a",
      toolName: "alpha",
      decision: "deny",
      reason: "not on the allowlist",
    },
  });
  assert.deepEqual(inspectActionState(await h.events()).deniedWithoutResult, [
    {
      call: { type: "tool_call", id: "call-a", name: "alpha", input: {} },
      turnId: "turn-crashed",
      decisionEventId: decided.id,
      reason: "not on the allowlist",
    },
  ]);

  const outcome = await h.run({
    authorizeAction: async () => {
      throw new Error("a journaled denial must not be re-decided");
    },
  });
  assert.deepEqual(outcome, { status: "completed", turns: 1 });
  assert.equal(h.actions.ran.length, 0);
  const shown = toolResults(h.model.seen[0]!);
  assert.equal(shown.length, 1);
  assert.match(resultText(shown[0]), /not on the allowlist/);

  // The repair does not depend on the gate still being configured.
  const ungated = await crashedAfterAssistant("crash-deny-ungated");
  await ungated.journal.append(ungated.sessionId, {
    category: "trace",
    type: EVENT_TYPES.authorizationDecided,
    turnId: "turn-crashed",
    data: {
      callId: "call-a",
      toolName: "alpha",
      decision: "deny",
      reason: "no",
    },
  });
  assert.equal((await ungated.run()).status, "completed");
  assert.equal(ungated.actions.ran.length, 0);
});

test("a crash around authorization.requested neither loses nor duplicates the request", async () => {
  // Crash after the ask decision but before the request: the request is made.
  const beforeRequest = await crashedAfterAssistant("crash-before-request");
  await beforeRequest.journal.append(beforeRequest.sessionId, {
    category: "trace",
    type: EVENT_TYPES.authorizationDecided,
    turnId: "turn-crashed",
    data: { callId: "call-a", toolName: "alpha", decision: "ask" },
  });
  const ask = async (): Promise<ActionAuthorization> => ({ decision: "ask" });
  assert.equal(
    (await beforeRequest.run({ authorizeAction: ask })).status,
    "checkpointed",
  );
  let events = await beforeRequest.events();
  assert.equal(ofType(events, EVENT_TYPES.authorizationRequested).length, 1);
  assertPaired(projectContext(beforeRequest.sessionId, events).messages);

  // Crash after the request but before its placeholder: only the placeholder
  // is added.
  const afterRequest = await crashedAfterAssistant("crash-after-request");
  await afterRequest.journal.append(afterRequest.sessionId, {
    category: "control",
    type: EVENT_TYPES.authorizationRequested,
    turnId: "turn-crashed",
    data: { callId: "call-a", toolName: "alpha" },
  });
  events = await afterRequest.events();
  assert.equal(
    inspectActionState(events).awaitingAuthorization[0]!.hasPlaceholder,
    false,
  );
  assert.equal(
    (await afterRequest.run({ authorizeAction: ask })).status,
    "checkpointed",
  );
  events = await afterRequest.events();
  assert.equal(ofType(events, EVENT_TYPES.authorizationRequested).length, 1);
  assertPaired(projectContext(afterRequest.sessionId, events).messages);
  assert.equal(afterRequest.actions.ran.length, 0);
  assert.equal(afterRequest.model.seen.length, 0);
});

// ---------------------------------------------------------------------------
// Budget stop
// ---------------------------------------------------------------------------

const LOOPING: Step[] = Array.from({ length: 6 }, (_, index) => ({
  calls: [{ id: `call-${index}`, name: "alpha" }],
  costUsd: 0.25,
  inputTokens: 90,
  outputTokens: 10,
}));

test("each budget kind stops before the next model call and journals the measurement", async () => {
  for (const [kind, budget, limit, measured, modelCalls] of [
    ["cost", { maxCostUsd: 0.5 }, 0.5, 0.5, 2],
    ["tokens", { maxTokens: 250 }, 250, 300, 3],
    ["actions", { maxActions: 1 }, 1, 1, 1],
  ] as const) {
    const h = await harness(`budget-${kind}`, LOOPING);
    const outcome = await h.run({ budget });
    assert.deepEqual(
      outcome,
      { status: "limited", turns: modelCalls, limit, kind },
      kind,
    );
    assert.equal(h.model.seen.length, modelCalls, kind);

    const events = await h.events();
    const exceeded = ofType(events, EVENT_TYPES.budgetExceeded);
    assert.equal(exceeded.length, 1, kind);
    assert.equal(exceeded[0]!.category, "control");
    assert.equal(exceeded[0]!.affectsContext, false);
    assert.deepEqual(exceeded[0]!.data, {
      kind,
      limit,
      measured,
      scope: "session",
      usage: {
        costUsd: 0.25 * modelCalls,
        tokens: 100 * modelCalls,
        actions: modelCalls,
        modelCalls,
      },
    });
    // The stop is the last fact before the outcome, and the turn it stopped
    // left a complete transcript behind.
    assert.equal(events.at(-2)!.type, EVENT_TYPES.budgetExceeded);
    assert.deepEqual(dataOf(events.at(-1)).outcome, outcome);
    assertPaired(projectContext(h.sessionId, events).messages);
  }

  // With a budget configured, a turn limit names itself too.
  const turns = await harness("budget-turn-kind", LOOPING);
  assert.deepEqual(
    await turns.run({ budget: { maxTokens: 1e6 }, maxTurns: 2 }),
    {
      status: "limited",
      turns: 2,
      limit: 2,
      kind: "turns",
    },
  );
});

test("budget scope counts the whole session by default and one run on request", async () => {
  const steps: Step[] = [
    { text: "one", costUsd: 0.3 },
    { text: "two", costUsd: 0.3 },
    { text: "three", costUsd: 0.3 },
  ];
  const session = await harness("budget-session", steps);
  assert.equal(
    (await session.run({ budget: { maxCostUsd: 0.5 } })).status,
    "completed",
  );
  assert.equal(
    (await session.run({ budget: { maxCostUsd: 0.5 } })).status,
    "completed",
  );
  // 0.6 has been spent across two finished runs: the session is out of budget.
  assert.deepEqual(await session.run({ budget: { maxCostUsd: 0.5 } }), {
    status: "limited",
    turns: 0,
    limit: 0.5,
    kind: "cost",
  });
  assert.equal(session.model.seen.length, 2);

  const perRun = await harness("budget-run", steps);
  for (let run = 0; run < 3; run += 1) {
    assert.equal(
      (await perRun.run({ budget: { maxCostUsd: 0.5, scope: "run" } })).status,
      "completed",
    );
  }
  assert.equal(perRun.model.seen.length, 3);
  const events = await perRun.events();
  assert.equal(ofType(events, EVENT_TYPES.budgetExceeded).length, 0);
  assert.equal(measureBudgetUsage(events).costUsd, 0.3 * 3);
  assert.equal(measureBudgetUsage(events, { scope: "run" }).costUsd, 0);
});

test("a cost budget fails loudly when a call cannot be priced", async () => {
  const unpriced: Step[] = [
    { calls: [{ id: "call-a", name: "alpha" }] },
    { text: "done" },
  ];
  const h = await harness("budget-unpriced", unpriced);
  const outcome = await h.run({ budget: { maxCostUsd: 10 } });
  assert.equal(outcome.status, "failed");
  const completed = ofType(await h.events(), EVENT_TYPES.modelCallCompleted);
  assert.match((outcome as { error: string }).error, /maxCostUsd/);
  assert.match((outcome as { error: string }).error, /unknown/);
  assert.ok((outcome as { error: string }).error.includes(completed[0]!.id));
  assert.equal(h.model.seen.length, 1);
  assert.equal(ofType(await h.events(), EVENT_TYPES.budgetExceeded).length, 0);

  // The host's pricing table fills the gap.
  const priced = await harness("budget-priced", unpriced);
  assert.deepEqual(
    await priced.run({
      budget: {
        maxCostUsd: 10,
        priceModelCall: (telemetry) =>
          (telemetry.usage.inputTokens + telemetry.usage.outputTokens) * 0.01,
      },
    }),
    { status: "completed", turns: 2 },
  );
  const usage = measureBudgetUsage(await priced.events(), {
    priceModelCall: () => 0.12,
  });
  assert.equal(usage.costUsd, 0.24);
  assert.deepEqual(usage.unpriced, []);

  // A pricing hook that throws or returns nonsense is still an unknown cost.
  for (const priceModelCall of [
    () => Number.NaN,
    () => -1,
    () => {
      throw new Error("no price for this model");
    },
  ]) {
    const broken = await harness("budget-broken-price", unpriced);
    const failed = await broken.run({
      budget: { maxCostUsd: 10, priceModelCall },
    });
    assert.equal(failed.status, "failed");
    assert.match((failed as { error: string }).error, /priceModelCall/);
  }

  // Unknown cost is only fatal to a cost bound; other bounds do not need it.
  const tokensOnly = await harness("budget-tokens-only", unpriced);
  assert.equal(
    (await tokensOnly.run({ budget: { maxTokens: 1000 } })).status,
    "completed",
  );

  // A thrown model call journals synthetic zero telemetry: nothing to price.
  const retried = await harness("budget-retried", [
    { throws: "transient" },
    { text: "done", costUsd: 0.1 },
  ]);
  assert.deepEqual(
    await retried.run({
      budget: { maxCostUsd: 10 },
      modelRetryDelayMs: () => 0,
    }),
    { status: "completed", turns: 1 },
  );
  assert.deepEqual(measureBudgetUsage(await retried.events()), {
    costUsd: 0.1,
    tokens: 12,
    actions: 0,
    modelCalls: 2,
    unpriced: [],
  });
});

test("a run budget carries across a checkpoint continuation", async () => {
  const h = await harness("budget-continuation", LOOPING);
  let boundaries = 0;
  const budget = { maxActions: 3, scope: "run" } as const;
  const first = await h.run({
    budget,
    shouldCheckpoint: () => ((boundaries += 1) > 2 ? "deadline" : null),
  });
  assert.deepEqual(first, {
    status: "checkpointed",
    turns: 2,
    reason: "deadline",
  });

  // The continuation is the same run: two actions are already spent.
  const second = await h.run({ budget });
  assert.deepEqual(second, {
    status: "limited",
    turns: 1,
    limit: 3,
    kind: "actions",
  });
  assert.equal(h.actions.ran.length, 3);
  const events = await h.events();
  assert.equal(
    dataOf(ofType(events, EVENT_TYPES.budgetExceeded)[0]).measured,
    3,
  );
  assert.equal(
    dataOf(ofType(events, EVENT_TYPES.budgetExceeded)[0]).scope,
    "run",
  );

  // The limited outcome closed that run, so the next one starts a new allowance.
  const third = await h.run({ budget, maxTurns: 1 });
  assert.deepEqual(third, {
    status: "limited",
    turns: 1,
    limit: 1,
    kind: "turns",
  });
  assert.equal(h.actions.ran.length, 4);
});

test("nonsense budgets are rejected before anything is journaled", async () => {
  for (const budget of [
    { maxCostUsd: -1 },
    { maxCostUsd: Number.NaN },
    { maxCostUsd: "5" },
    { maxTokens: 1.5 },
    { maxTokens: Number.POSITIVE_INFINITY },
    { maxActions: -3 },
    { scope: "turn" },
    { priceModelCall: 0.01 },
    null,
    7,
  ]) {
    const h = await harness("budget-invalid", ONE_CALL);
    await assert.rejects(h.run({ budget: budget as never }), TypeError);
    assert.equal((await h.events()).length, 1);
    assert.equal(h.model.seen.length, 0);
  }
});

// ---------------------------------------------------------------------------
// Config change marker
// ---------------------------------------------------------------------------

test("config.changed marks the first model call made under a different config", async () => {
  const h = await harness("config-marker", [
    { text: "one" },
    { text: "two" },
    { text: "three" },
    { text: "four" },
  ]);
  // No prior call: nothing to compare with.
  await h.run({ markConfigChanges: true });
  // Same config: nothing changed.
  await h.run({ markConfigChanges: true });
  let events = await h.events();
  assert.equal(ofType(events, EVENT_TYPES.configChanged).length, 0);
  const lastStarted = ofType(events, EVENT_TYPES.modelCallStarted).at(-1)!;

  await h.run({
    markConfigChanges: true,
    config: runConfig({ version: 2 }),
  });
  events = await h.events();
  const changed = ofType(events, EVENT_TYPES.configChanged);
  assert.equal(changed.length, 1);
  assert.equal(changed[0]!.category, "control");
  assert.equal(changed[0]!.affectsContext, false);
  assert.deepEqual(changed[0]!.data, {
    previousConfigId: "guard-config",
    previousConfigVersion: 1,
    configId: "guard-config",
    configVersion: 2,
    previousModelCallEventId: lastStarted.id,
  });
  // It sits directly before the first call made under the new config.
  const next = events[events.indexOf(changed[0]!) + 1]!;
  assert.equal(next.type, EVENT_TYPES.modelCallStarted);
  assert.equal(next.data.configVersion, 2);

  // A different id at the same version is a change too, and is marked once.
  await h.run({
    markConfigChanges: true,
    config: runConfig({ id: "other-config", version: 2 }),
  });
  events = await h.events();
  assert.deepEqual(
    ofType(events, EVENT_TYPES.configChanged).map((event) => [
      event.data.previousConfigId,
      event.data.configId,
    ]),
    [
      ["guard-config", "guard-config"],
      ["guard-config", "other-config"],
    ],
  );
});

test("config.changed is not duplicated by a crash and not written without a model call", async () => {
  const h = await harness("config-crash", [{ text: "one" }, { text: "two" }]);
  await h.run();
  const started = ofType(await h.events(), EVENT_TYPES.modelCallStarted)[0]!;
  // An earlier invocation journaled the marker and crashed before its call.
  await h.journal.append(h.sessionId, {
    category: "control",
    type: EVENT_TYPES.configChanged,
    data: {
      previousConfigId: "guard-config",
      previousConfigVersion: 1,
      configId: "guard-config",
      configVersion: 2,
      previousModelCallEventId: started.id,
    },
  });
  // A run that makes no model call must not add a marker of its own.
  const idle = await h.run({
    markConfigChanges: true,
    config: runConfig({ version: 2 }),
    maxTurns: 0,
  });
  assert.equal(idle.status, "limited");
  await h.run({ markConfigChanges: true, config: runConfig({ version: 2 }) });
  assert.equal(ofType(await h.events(), EVENT_TYPES.configChanged).length, 1);
});

// ---------------------------------------------------------------------------
// Context fingerprint
// ---------------------------------------------------------------------------

function message(role: CanonicalMessage["role"], text: string, id = text) {
  return {
    id,
    role,
    createdAt: NOW,
    content: [{ type: "text" as const, text }],
  };
}

test("fingerprints are deterministic and name the first layer that changed", async () => {
  const base = runConfig();
  const history = [message("user", "hello"), message("assistant", "hi")];
  const first = await fingerprintContext(base, history);
  assert.match(first.tools, /^[0-9a-f]{64}$/);
  assert.match(first.system, /^[0-9a-f]{64}$/);
  assert.match(first.messages.hash, /^[0-9a-f]{64}$/);
  assert.equal(first.messages.count, 2);

  // Key order, message ids, and timestamps are not part of the request.
  const reordered = runConfig({
    tools: base.tools.map((tool) => ({
      inputSchema: tool.inputSchema,
      description: tool.description,
      name: tool.name,
    })),
  });
  const reminted = history.map((item, index) => ({
    ...item,
    id: `other-${index}`,
    createdAt: "2030-01-01T00:00:00.000Z",
  }));
  assert.deepEqual(await fingerprintContext(reordered, reminted), first);
  assert.deepEqual(await compareFingerprints(first, first, history), {
    layer: "none",
    history: "unchanged",
  });

  // Appending keeps the prefix; the stored hash checks against the new list.
  const longer = [...history, message("user", "more")];
  const extended = await fingerprintContext(base, longer);
  assert.deepEqual(await compareFingerprints(first, extended, longer), {
    layer: "history",
    history: "extended",
  });
  assert.equal(
    await messageChainHash(longer, defaultRuntime, 2),
    first.messages.hash,
  );

  // Editing, reordering, or dropping an earlier message is a rewrite.
  for (const rewritten of [
    [message("user", "hello!"), history[1]!, message("user", "more")],
    [history[1]!, history[0]!],
    [history[0]!],
    [],
  ]) {
    const next = await fingerprintContext(base, rewritten);
    assert.deepEqual(await compareFingerprints(first, next, rewritten), {
      layer: "history",
      history: "rewritten",
    });
  }

  // Tools come before the system prompt, which comes before history.
  const toolsChanged = runConfig({ tools: [...base.tools].reverse() });
  const systemChanged = runConfig({ systemPrompt: "be thorough" });
  const bothChanged = runConfig({
    tools: toolsChanged.tools,
    systemPrompt: "be thorough",
  });
  assert.deepEqual(
    await compareFingerprints(
      first,
      await fingerprintContext(toolsChanged, history),
      history,
    ),
    { layer: "tools", history: "unchanged" },
  );
  assert.deepEqual(
    await compareFingerprints(
      first,
      await fingerprintContext(systemChanged, longer),
      longer,
    ),
    { layer: "system", history: "extended" },
  );
  assert.equal(
    (
      await compareFingerprints(
        first,
        await fingerprintContext(bothChanged, history),
        history,
      )
    ).layer,
    "tools",
  );
  // No system prompt is a distinct, stable value.
  const { systemPrompt: _omitted, ...withoutSystem } = base;
  assert.notEqual(
    (await fingerprintContext(withoutSystem, history)).system,
    first.system,
  );
  await assert.rejects(
    compareFingerprints(first, extended, history),
    TypeError,
  );
});

function startedData(events: JournalEvent[]): Array<Record<string, unknown>> {
  return ofType(events, EVENT_TYPES.modelCallStarted).map(
    (event) => event.data,
  );
}

test("loop fingerprints each model call and reports extended history and retries", async () => {
  const h = await harness("fingerprint-loop", [
    { calls: [{ id: "call-a", name: "alpha" }] },
    { throws: "transient" },
    { text: "done" },
    { text: "later" },
  ]);
  const outcome = await h.run({
    fingerprintContext: true,
    modelRetryDelayMs: () => 0,
  });
  assert.deepEqual(outcome, { status: "completed", turns: 2 });

  let events = await h.events();
  let started = startedData(events);
  const startedEvents = ofType(events, EVENT_TYPES.modelCallStarted);
  assert.equal(started.length, 3);
  // The fingerprint is the one a host would compute from the same request.
  assert.deepEqual(
    started[0]!.fingerprint,
    await fingerprintContext(runConfig(), h.model.seen[0]!),
  );
  assert.equal(started[0]!.contextCompactionEventId, null);
  assert.equal("fingerprintChange" in started[0]!, false);
  // Turn two appended the assistant message and its tool result.
  assert.deepEqual(started[1]!.fingerprintChange, {
    layer: "history",
    history: "extended",
    previousEventId: startedEvents[0]!.id,
  });
  // The retry repeated an identical request.
  assert.deepEqual(started[2]!.fingerprintChange, {
    layer: "none",
    history: "unchanged",
    previousEventId: startedEvents[1]!.id,
  });
  assert.deepEqual(started[2]!.fingerprint, started[1]!.fingerprint);

  // A later invocation compares against the journal, not process memory.
  await h.journal.append(h.sessionId, userEvent(h.runtime, "one more"));
  await h.run({ fingerprintContext: true });
  events = await h.events();
  started = startedData(events);
  assert.deepEqual(started[3]!.fingerprintChange, {
    layer: "history",
    history: "extended",
    previousEventId: startedEvents[2]!.id,
  });
});

test("loop labels a compaction rewrite as an expected rebuild and flags tool and system changes", async () => {
  const h = await harness("fingerprint-layers", [
    { calls: [{ id: "call-a", name: "alpha" }] },
    { text: "done" },
    { text: "after compaction" },
    { text: "new tools" },
    { text: "new system" },
    { text: "unfingerprinted" },
    { text: "fresh start" },
  ]);
  await h.run({ fingerprintContext: true });
  let events = await h.events();
  const boundary = events.at(-2)!; // the final assistant message
  assert.equal(compactionBoundaryError(h.sessionId, events, boundary.id), null);
  const compaction = await h.journal.append(
    h.sessionId,
    compactionEvent({
      summarizesThroughEventId: boundary.id,
      summary: message("user", "summary of the work so far", "summary"),
      evidenceRefs: [],
      scope: "local",
      projectorVersion: 1,
    }),
  );
  await h.journal.append(h.sessionId, userEvent(h.runtime, "continue"));

  await h.run({ fingerprintContext: true });
  events = await h.events();
  let started = startedData(events);
  const previousId = ofType(events, EVENT_TYPES.modelCallStarted)[1]!.id;
  assert.deepEqual(started[2]!.fingerprintChange, {
    layer: "history",
    history: "rewritten",
    previousEventId: previousId,
    expectedRebuild: { cause: "compaction", compactionEventId: compaction.id },
  });
  assert.equal(started[2]!.contextCompactionEventId, compaction.id);
  assert.deepEqual(
    h.model.seen[2]!.map((item) => item.role),
    ["user", "user"],
  );

  // Under the same compaction, a tool change is the first layer to differ and
  // the history is no longer an expected rebuild.
  await h.journal.append(h.sessionId, userEvent(h.runtime, "again"));
  await h.run({
    fingerprintContext: true,
    config: runConfig({ version: 2, tools: [runConfig().tools[0]!] }),
  });
  await h.journal.append(h.sessionId, userEvent(h.runtime, "and again"));
  await h.run({
    fingerprintContext: true,
    config: runConfig({
      version: 3,
      tools: [runConfig().tools[0]!],
      systemPrompt: "be thorough",
    }),
  });
  events = await h.events();
  started = startedData(events);
  const change = (index: number): Record<string, unknown> => {
    const { previousEventId: _previous, ...rest } = started[index]!
      .fingerprintChange as Record<string, unknown>;
    return rest;
  };
  assert.deepEqual(change(3), { layer: "tools", history: "extended" });
  assert.deepEqual(change(4), { layer: "system", history: "extended" });

  // A call journaled without a fingerprint breaks the chain: the next
  // fingerprinted call has nothing adjacent to compare with.
  await h.journal.append(h.sessionId, userEvent(h.runtime, "plain"));
  await h.run();
  await h.journal.append(h.sessionId, userEvent(h.runtime, "resume"));
  await h.run({ fingerprintContext: true });
  started = startedData(await h.events());
  assert.equal("fingerprint" in started[5]!, false);
  assert.ok("fingerprint" in started[6]!);
  assert.equal("fingerprintChange" in started[6]!, false);
});

// ---------------------------------------------------------------------------
// Forward compatibility and the default path
// ---------------------------------------------------------------------------

test("guard events never reach the model context or existing projections", async () => {
  const h = await harness("guards-harmless", [
    {
      calls: [
        { id: "call-a", name: "alpha" },
        { id: "call-b", name: "beta" },
      ],
      costUsd: 1,
    },
    { text: "done", costUsd: 1 },
  ]);
  const decide = async (
    invocation: ActionInvocation,
  ): Promise<ActionAuthorization> =>
    invocation.call.id === "call-a"
      ? { decision: "ask" }
      : { decision: "allow" };
  await h.run({ authorizeAction: decide });
  await h.run({
    authorizeAction: async () => ({ decision: "allow" }),
    budget: { maxCostUsd: 1 },
    markConfigChanges: true,
    config: runConfig({ version: 2 }),
  });
  const events = await h.events();
  const guardTypes: string[] = [
    EVENT_TYPES.authorizationDecided,
    EVENT_TYPES.authorizationRequested,
    EVENT_TYPES.budgetExceeded,
  ];
  const guards = events.filter((event) => guardTypes.includes(event.type));
  assert.deepEqual(
    [...new Set(guards.map((event) => event.type))].sort(),
    [...guardTypes].sort(),
  );
  assert.ok(guards.every((event) => !event.affectsContext));

  // A reader that has never heard of these types sees the same conversation
  // and the same telemetry as one that reads the journal without them.
  const context = projectContext(h.sessionId, events);
  assertPaired(context.messages);
  assert.deepEqual(
    context.messages,
    events
      .filter((event) => event.affectsContext)
      .map((event) => event.data.message as CanonicalMessage)
      .filter(
        (item) => item.metadata?.status !== AWAITING_AUTHORIZATION_STATUS,
      ),
  );
  const telemetry = foldProjection(h.sessionId, events, telemetryProjection);
  assert.equal(telemetry.state.modelCalls, 1);
  assert.equal(telemetry.state.actionCalls, 2);
  assert.equal(telemetry.state.costUsd, 1);
});

test("with no guard option set the journal is byte-for-byte what it was", async () => {
  // The digest below was produced by running this exact scenario against the
  // commit before guards existed (dc7a55e). It covers every event envelope
  // and outcome, so any default-path change to ids, order, or data fails it.
  const PINNED =
    "20592b2a1dfb106a2e03d14b698eefbe420e158e2137c226f65abe38514e93d4";
  const runtime = fixedRuntime();
  const journal = new MemoryJournalStore(runtime);
  const sessionId = "golden";
  const config = (version: number): ImmutableRunConfig => ({
    id: "golden-config",
    version,
    createdAt: NOW,
    provider: { provider: "test", model: "test-model" },
    systemPrompt: "be brief",
    tools: [
      { name: "alpha", description: "a", inputSchema: { type: "object" } },
      { name: "beta", description: "b", inputSchema: { type: "object" } },
    ],
  });
  const model = scriptedModel(runtime, [
    {
      calls: [
        { id: "call-a", name: "alpha" },
        { id: "call-b", name: "beta" },
      ],
    },
    { text: "done" },
    { text: "again" },
    { text: "recovered" },
  ]);
  const actions = recordingExecutor();
  const base = { sessionId, journal, model, actions, runtime };
  const outcomes = [];

  await journal.append(sessionId, userEvent(runtime, "first"));
  outcomes.push(await runAgentLoop({ ...base, config: config(1) }));
  await journal.append(sessionId, userEvent(runtime, "second"));
  // A changed config version, a zero-turn limit, and a never-started call
  // left by a crash: each is a place a guard could have leaked into.
  outcomes.push(await runAgentLoop({ ...base, config: config(2) }));
  outcomes.push(
    await runAgentLoop({ ...base, config: config(2), maxTurns: 0 }),
  );
  await journal.append(
    sessionId,
    messageEvent(
      {
        id: runtime.createId("msg"),
        role: "assistant",
        createdAt: runtime.nowIso(),
        content: [
          { type: "tool_call", id: "call-c", name: "alpha", input: {} },
        ],
      },
      "turn-crashed",
    ),
  );
  outcomes.push(await runAgentLoop({ ...base, config: config(2) }));

  const events = await journal.read(sessionId);
  assert.deepEqual(outcomes, [
    { status: "completed", turns: 2 },
    { status: "completed", turns: 1 },
    { status: "limited", turns: 0, limit: 0 },
    { status: "completed", turns: 1 },
  ]);
  assert.deepEqual(
    events.map((event) => event.type),
    [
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
      "message.appended",
      "model.call.started",
      "model.call.completed",
      "message.appended",
      "run.completed",
      "run.completed",
      "message.appended",
      "action.started",
      "action.completed",
      "message.appended",
      "model.call.started",
      "model.call.completed",
      "message.appended",
      "run.completed",
    ],
  );
  for (const data of startedData(events)) {
    assert.deepEqual(Object.keys(data), [
      "configId",
      "configVersion",
      "provider",
      "contextThroughEventId",
    ]);
  }
  const digest = await defaultRuntime.sha256(
    new TextEncoder().encode(canonicalJson({ outcomes, events })),
  );
  assert.equal(digest, PINNED);
});
