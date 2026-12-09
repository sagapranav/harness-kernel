import assert from "node:assert/strict";
import test from "node:test";
import {
  AWAITING_AUTHORIZATION_STATUS,
  EVENT_TYPES,
  MemoryJournalStore,
  MemoryMailboxStore,
  appendActionReconciliation,
  canonicalJson,
  checkJournalStore,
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
  userMessage,
  type ActionAuthorization,
  type ActionExecutor,
  type ActionInvocation,
  type ActionReceipt,
  type AgentLoopOptions,
  type CanonicalMessage,
  type ImmutableRunConfig,
  type JournalEvent,
  type JournalStore,
  type RuntimeServices,
  type ToolResultBlock,
} from "../src/index.js";
import {
  fixedRuntime,
  scriptedModel as kernelScriptedModel,
  type ScriptedModel,
} from "../src/testing.js";

const NOW = "2026-01-01T00:00:00.000Z";

// `fixedRuntime()` (counter ids, a fixed clock) and the scripted model come
// from the kernel's own `testing` module, so the helpers adopters are
// pointed at are the ones these contract tests run on.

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
  /** A negative value makes the telemetry itself protocol-invalid. */
  latencyMs?: number;
  throws?: string;
}

/** Replays a fixed script and records the context each call was shown. */
function scriptedModel(runtime: RuntimeServices, steps: Step[]): ScriptedModel {
  return kernelScriptedModel(
    steps.map((step) => ({
      ...(step.calls === undefined
        ? { text: step.text ?? "done" }
        : { toolCalls: step.calls }),
      ...(step.throws === undefined ? {} : { throws: step.throws }),
      ...(step.costUsd === undefined ? {} : { costUsd: step.costUsd }),
      ...(step.latencyMs === undefined ? {} : { latencyMs: step.latencyMs }),
      usage: {
        ...(step.inputTokens === undefined
          ? {}
          : { inputTokens: step.inputTokens }),
        ...(step.outputTokens === undefined
          ? {}
          : { outputTokens: step.outputTokens }),
      },
    })),
    { runtime, latencyMs: 1, usage: { inputTokens: 10, outputTokens: 2 } },
  );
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
  return userMessage(text, { runtime });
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

/**
 * What a checkpointed outcome says about one held call: the key an approval
 * is filed under and the request event that is waiting for it.
 */
async function heldCall(
  h: Pick<Harness, "sessionId" | "events">,
  callId: string,
): Promise<{ callId: string; idempotencyKey: string; requestEventId: string }> {
  const request = ofType(await h.events(), EVENT_TYPES.authorizationRequested)
    .filter((event) => event.data.callId === callId)
    .at(-1);
  assert.ok(request !== undefined, `expected a request for ${callId}`);
  return {
    callId,
    idempotencyKey: `${h.sessionId}:${callId}`,
    requestEventId: request.id,
  };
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
    idempotencyKey: "allow:call-a",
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
  // The outcome says what it waits for without the host parsing `reason`.
  assert.deepEqual(first, {
    status: "checkpointed",
    turns: 1,
    reason: "1 action(s) await authorization",
    awaiting: "authorization",
    heldCallIds: ["call-a"],
    heldCalls: [await heldCall(h, "call-a")],
  });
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
    idempotencyKey: "ask-allow:call-a",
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
    awaiting: "authorization",
    heldCallIds: ["call-a"],
    heldCalls: [await heldCall(h, "call-a")],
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
    awaiting: "authorization",
    heldCallIds: ["call-a"],
    heldCalls: [await heldCall(h, "call-a")],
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
    modelCallsStarted: 2,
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

test("maxModelCalls stops before the next model call and journals what it counted", async () => {
  const h = await harness("budget-model-calls", LOOPING);
  const outcome = await h.run({ budget: { maxModelCalls: 3 } });
  assert.deepEqual(outcome, {
    status: "limited",
    turns: 3,
    limit: 3,
    kind: "model_calls",
  });
  assert.equal(h.model.seen.length, 3);
  const events = await h.events();
  assert.deepEqual(dataOf(ofType(events, EVENT_TYPES.budgetExceeded)[0]), {
    kind: "model_calls",
    limit: 3,
    measured: 3,
    scope: "session",
    usage: {
      costUsd: 0.75,
      tokens: 300,
      actions: 3,
      modelCalls: 3,
      modelCallsStarted: 3,
    },
  });
  assert.equal(events.at(-2)!.type, EVENT_TYPES.budgetExceeded);
  assert.deepEqual(dataOf(events.at(-1)).outcome, outcome);
  // The turn the bound stopped after is complete: its tool call ran.
  assertPaired(projectContext(h.sessionId, events).messages);
  assert.equal(h.actions.ran.length, 3);

  // A bound of zero never calls the model.
  const none = await harness("budget-model-calls-zero", LOOPING);
  assert.deepEqual(await none.run({ budget: { maxModelCalls: 0 } }), {
    status: "limited",
    turns: 0,
    limit: 0,
    kind: "model_calls",
  });
  assert.equal(none.model.seen.length, 0);

  // Bounds reached at the same boundary are reported in their fixed order,
  // with model calls last.
  const both = await harness("budget-model-calls-order", LOOPING);
  assert.deepEqual(
    await both.run({ budget: { maxModelCalls: 2, maxActions: 2 } }),
    { status: "limited", turns: 2, limit: 2, kind: "actions" },
  );

  // A budget without the bound journals the usage it always did.
  const plain = await harness("budget-model-calls-absent", LOOPING);
  await plain.run({ budget: { maxActions: 1 } });
  assert.deepEqual(
    Object.keys(
      dataOf(ofType(await plain.events(), EVENT_TYPES.budgetExceeded)[0])
        .usage as object,
    ),
    ["costUsd", "tokens", "actions", "modelCalls"],
  );
});

test("maxTurns restarts with every invocation; maxModelCalls is counted from the journal", async () => {
  // Each invocation checkpoints after two turns, as a worker with a deadline
  // would, and is then continued.
  const checkpointing = (): Partial<AgentLoopOptions> => {
    let boundaries = 0;
    return {
      shouldCheckpoint: () => ((boundaries += 1) > 2 ? "deadline" : null),
    };
  };

  // maxTurns: 3 never trips, because no single invocation takes three turns.
  const byTurns = await harness("turns-vs-calls-turns", LOOPING);
  for (let invocation = 0; invocation < 3; invocation += 1) {
    assert.deepEqual(await byTurns.run({ ...checkpointing(), maxTurns: 3 }), {
      status: "checkpointed",
      turns: 2,
      reason: "deadline",
    });
  }
  assert.equal(byTurns.model.seen.length, 6);

  // The same sessions under maxModelCalls: 3, in either scope, because a
  // checkpoint does not close a run.
  for (const scope of ["session", "run"] as const) {
    const byCalls = await harness(`turns-vs-calls-${scope}`, LOOPING);
    const budget = { maxModelCalls: 3, scope };
    assert.equal(
      (await byCalls.run({ ...checkpointing(), budget })).status,
      "checkpointed",
    );
    assert.deepEqual(await byCalls.run({ ...checkpointing(), budget }), {
      status: "limited",
      turns: 1,
      limit: 3,
      kind: "model_calls",
    });
    assert.equal(byCalls.model.seen.length, 3);
    // Measured after the stop: the limited outcome closed the run, so a
    // run-scoped measurement of the same journal has started again.
    const events = await byCalls.events();
    assert.equal(measureBudgetUsage(events).modelCallsStarted, 3);
    assert.equal(
      measureBudgetUsage(events, { scope }).modelCallsStarted,
      scope === "run" ? 0 : 3,
    );

    // The limited outcome closed the run. A run-scoped bound starts again;
    // a session-scoped one stays spent.
    const again = await byCalls.run({ budget, maxTurns: 1 });
    assert.deepEqual(
      again,
      scope === "run"
        ? { status: "limited", turns: 1, limit: 1, kind: "turns" }
        : { status: "limited", turns: 0, limit: 3, kind: "model_calls" },
    );
  }

  // When both are reached at one boundary, maxTurns is the one reported.
  const tied = await harness("turns-vs-calls-tied", LOOPING);
  assert.deepEqual(
    await tied.run({ maxTurns: 2, budget: { maxModelCalls: 2 } }),
    { status: "limited", turns: 2, limit: 2, kind: "turns" },
  );
});

test("maxModelCalls counts every attempt, including a throw and a call lost to a crash", async () => {
  // Attempts of one turn: two throw, and the host would retry each.
  const retried = await harness("model-calls-retries", [
    { throws: "transient" },
    { throws: "transient" },
    { calls: [{ id: "call-a", name: "alpha" }] },
    { text: "never asked" },
  ]);
  const outcome = await retried.run({
    budget: { maxModelCalls: 2 },
    modelRetryDelayMs: () => 0,
  });
  // The bound is read before each retry as well as before each turn, so
  // the third attempt is never made. The turn under way is counted.
  assert.deepEqual(outcome, {
    status: "limited",
    turns: 1,
    limit: 2,
    kind: "model_calls",
  });
  assert.equal(retried.model.seen.length, 2);
  let events = await retried.events();
  assert.equal(
    dataOf(ofType(events, EVENT_TYPES.budgetExceeded)[0]).measured,
    2,
  );
  assert.equal(measureBudgetUsage(events).modelCallsStarted, 2);
  assert.equal(measureBudgetUsage(events).modelCalls, 2);

  // A process that dies after model.call.started made the call, whatever
  // became of the response: it is counted, though it has no completion.
  const h = await harness("model-calls-crash", [
    { text: "lost" },
    { text: "lost again" },
    { text: "never asked" },
  ]);
  const budget = { maxModelCalls: 2 };
  for (let death = 0; death < 2; death += 1) {
    // Append 1 of an invocation that has nothing to repair is
    // model.call.started; once there is an interruption to mark first, it
    // is append 2. Dying at the append after it loses the response.
    await assert.rejects(
      h.run({ budget, journal: crashingAt(h.journal, death + 2) }),
      /process died/,
    );
  }
  assert.equal(h.model.seen.length, 2);
  events = await h.events();
  assert.equal(ofType(events, EVENT_TYPES.modelCallStarted).length, 2);
  assert.equal(ofType(events, EVENT_TYPES.modelCallCompleted).length, 0);
  assert.deepEqual(
    {
      started: measureBudgetUsage(events).modelCallsStarted,
      completed: measureBudgetUsage(events).modelCalls,
    },
    { started: 2, completed: 0 },
  );
  assert.deepEqual(await h.run({ budget }), {
    status: "limited",
    turns: 0,
    limit: 2,
    kind: "model_calls",
  });
  assert.equal(h.model.seen.length, 2);
  events = await h.events();
  const exceeded = dataOf(ofType(events, EVENT_TYPES.budgetExceeded)[0]);
  assert.equal(exceeded.measured, 2);
  assert.deepEqual(exceeded.usage, {
    costUsd: 0,
    tokens: 0,
    actions: 0,
    modelCalls: 0,
    modelCallsStarted: 2,
  });
});

test("nonsense budgets are rejected before anything is journaled", async () => {
  for (const budget of [
    { maxCostUsd: -1 },
    { maxCostUsd: Number.NaN },
    { maxCostUsd: "5" },
    { maxTokens: 1.5 },
    { maxTokens: Number.POSITIVE_INFINITY },
    { maxActions: -3 },
    { maxModelCalls: -1 },
    { maxModelCalls: 2.5 },
    { maxModelCalls: "10" },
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

test("the first model call under a different config carries the change", async () => {
  const h = await harness("config-marker", [
    { text: "one" },
    { text: "two" },
    { throws: "transient" },
    { text: "three" },
    { text: "four" },
    { text: "five" },
  ]);
  // No prior call: nothing to compare with.
  await h.run({ markConfigChanges: true });
  // Same config: nothing changed.
  await h.run({ markConfigChanges: true });
  let started = ofType(await h.events(), EVENT_TYPES.modelCallStarted);
  assert.ok(started.every((event) => !("configChange" in event.data)));
  const lastV1 = started.at(-1)!;

  await h.run({
    markConfigChanges: true,
    config: runConfig({ version: 2 }),
    modelRetryDelayMs: () => 0,
  });
  started = ofType(await h.events(), EVENT_TYPES.modelCallStarted);
  assert.equal(started.length, 4);
  // The change rides on the call itself, and only on the first one: the
  // retry that follows already runs under the same config as its predecessor.
  assert.equal(started[2]!.data.configVersion, 2);
  assert.deepEqual(started[2]!.data.configChange, {
    previousConfigId: "guard-config",
    previousConfigVersion: 1,
    previousModelCallEventId: lastV1.id,
  });
  assert.equal("configChange" in started[3]!.data, false);

  // A different id at the same version is a change too.
  await h.run({
    markConfigChanges: true,
    config: runConfig({ id: "other-config", version: 2 }),
  });
  // Without the option nothing is recorded, whatever changed.
  await h.run({ config: runConfig({ version: 9 }) });
  const events = await h.events();
  started = ofType(events, EVENT_TYPES.modelCallStarted);
  assert.deepEqual(started[4]!.data.configChange, {
    previousConfigId: "guard-config",
    previousConfigVersion: 2,
    previousModelCallEventId: started[3]!.id,
  });
  assert.equal("configChange" in started[5]!.data, false);
  // The marker is a field, never an event of its own.
  assert.equal(ofType(events, "config.changed").length, 0);
  assert.equal("configChanged" in EVENT_TYPES, false);
});

test("a config change that never reached a model call leaves no stale marker", async () => {
  const h = await harness("config-stale", [{ text: "one" }, { text: "two" }]);
  await h.run({ markConfigChanges: true });
  const before = (await h.events()).length;
  // An invocation under v2 that ends before calling the model (here a
  // zero-turn limit; a crash is the same from the journal's point of view)
  // has nothing to hang the change on, so it records none.
  const idle = await h.run({
    markConfigChanges: true,
    config: runConfig({ version: 2 }),
    maxTurns: 0,
  });
  assert.equal(idle.status, "limited");
  let events = await h.events();
  assert.deepEqual(
    events.slice(before).map((event) => event.type),
    [EVENT_TYPES.runCompleted],
  );

  // Rolling back to v1 therefore journals a v1 call with no change at all,
  // instead of a "1 -> 2" marker followed by a v1 call.
  await h.journal.append(h.sessionId, userEvent(h.runtime, "again"));
  await h.run({ markConfigChanges: true });
  events = await h.events();
  const started = ofType(events, EVENT_TYPES.modelCallStarted);
  assert.equal(started.length, 2);
  assert.equal(started[1]!.data.configVersion, 1);
  assert.equal("configChange" in started[1]!.data, false);
  assert.ok(
    events.every((event) => !JSON.stringify(event.data).includes('"1->2"')),
  );
  assert.equal(ofType(events, "config.changed").length, 0);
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
// Review regressions
// ---------------------------------------------------------------------------

test("an ask holds the call from its decision, even if the request was never journaled and the gate is gone", async () => {
  const h = await crashedAfterAssistant("ask-crash-ungated");
  // The ask decision is durable; the crash came before its request event.
  const decided = await h.journal.append(h.sessionId, {
    category: "trace",
    type: EVENT_TYPES.authorizationDecided,
    turnId: "turn-crashed",
    data: {
      callId: "call-a",
      toolName: "alpha",
      decision: "ask",
      reason: "needs a human",
      request: { approver: "oncall" },
    },
  });
  assert.deepEqual(inspectActionState(await h.events()), {
    unstartedCalls: [],
    unresolved: [],
    missingResults: [],
    awaitingAuthorization: [
      {
        call: { type: "tool_call", id: "call-a", name: "alpha", input: {} },
        turnId: "turn-crashed",
        requestEventId: null,
        hasPlaceholder: false,
      },
    ],
    deniedWithoutResult: [],
  });

  // Resumed with the hook removed, the call must stay held, and the repair
  // finishes what the crash interrupted: the request and the placeholder.
  const outcome = await h.run();
  assert.deepEqual(outcome, {
    status: "checkpointed",
    turns: 0,
    reason: "1 action(s) await authorization",
    awaiting: "authorization",
    heldCallIds: ["call-a"],
    heldCalls: [await heldCall(h, "call-a")],
  });
  assert.equal(h.actions.ran.length, 0);
  assert.equal(h.model.seen.length, 0);
  let events = await h.events();
  assert.equal(ofType(events, EVENT_TYPES.actionStarted).length, 0);
  const requested = ofType(events, EVENT_TYPES.authorizationRequested);
  assert.equal(requested.length, 1);
  assert.deepEqual(requested[0]!.data, {
    callId: "call-a",
    toolName: "alpha",
    idempotencyKey: "ask-crash-ungated:call-a",
    decisionEventId: decided.id,
    reason: "needs a human",
    request: { approver: "oncall" },
  });
  assertPaired(projectContext(h.sessionId, events).messages);

  // A second hookless resume adds nothing but its outcome.
  const count = events.length;
  await h.run();
  events = await h.events();
  assert.equal(events.length, count + 1);
  assert.equal(h.actions.ran.length, 0);

  // And the hold is still answerable.
  const allowed = await h.run({
    authorizeAction: async () => ({ decision: "allow" }),
  });
  assert.deepEqual(allowed, { status: "completed", turns: 1 });
  assert.equal(h.actions.ran.length, 1);
});

test("context that arrives during a hold does not separate the answer from its call", async () => {
  for (const answer of ["allow", "deny"] as const) {
    const h = await harness(`hold-interleaved-${answer}`, TWO_CALLS);
    await h.run({
      authorizeAction: async (invocation) =>
        invocation.call.id === "call-b"
          ? { decision: "ask" }
          : { decision: "allow" },
    });
    // A checkpointed session is a legal write target: the user replies and a
    // child reports back before the approval is recorded.
    await h.journal.append(h.sessionId, userEvent(h.runtime, "yes, go ahead"));
    await h.journal.append(h.sessionId, {
      category: "context",
      type: EVENT_TYPES.childCompleted,
      affectsContext: true,
      data: {
        result: {
          childSessionId: "child-1",
          status: "completed",
          conclusion: "looked fine",
          evidenceRefs: [],
          artifactRefs: [],
        },
        message: {
          id: h.runtime.createId("msg"),
          role: "user",
          createdAt: NOW,
          content: [{ type: "text", text: "child: looked fine" }],
        },
      },
    });
    const outcome = await h.run({
      authorizeAction: async () =>
        answer === "allow"
          ? { decision: "allow" }
          : { decision: "deny", reason: "declined" },
    });
    assert.deepEqual(outcome, { status: "completed", turns: 1 }, answer);

    // Both results directly follow the assistant turn, in source order, and
    // the messages that arrived during the hold come after them.
    const shown = h.model.seen[1]!;
    assert.deepEqual(
      shown.map((item) => item.role),
      ["user", "assistant", "tool", "tool", "user", "user"],
      answer,
    );
    assert.deepEqual(
      toolResults(shown).map((block) => block.toolCallId),
      ["call-a", "call-b"],
    );
    assert.equal(
      shown[3]!.metadata?.status,
      answer === "allow" ? "succeeded" : "denied",
    );
    assert.match(
      resultText(toolResults(shown)[1]),
      answer === "allow" ? /^ran beta$/ : /declined/,
    );
    assertPaired(shown);
    // The raw journal still has the answer where it was appended.
    const events = await h.events();
    const answerEvent = ofType(events, EVENT_TYPES.messageAppended)
      .filter(
        (event) => (event.data.message as CanonicalMessage).role === "tool",
      )
      .at(-1)!;
    const childEvent = ofType(events, EVENT_TYPES.childCompleted)[0]!;
    assert.ok(answerEvent.sequence > childEvent.sequence);
  }
});

test("a model call lost to a crash is unpriced, not free", async () => {
  const crashed = async (sessionId: string): Promise<Harness> => {
    const h = await harness(sessionId, [{ text: "done", costUsd: 0.1 }]);
    await h.journal.append(sessionId, {
      category: "trace",
      type: EVENT_TYPES.modelCallStarted,
      turnId: "turn-lost",
      data: {
        configId: "guard-config",
        configVersion: 1,
        provider: { provider: "test", model: "test-model" },
      },
    });
    return h;
  };

  const h = await crashed("budget-interrupted");
  const outcome = await h.run({ budget: { maxCostUsd: 10 } });
  assert.equal(outcome.status, "failed");
  assert.match((outcome as { error: string }).error, /maxCostUsd/);
  assert.match((outcome as { error: string }).error, /interrupted/);
  assert.equal(h.model.seen.length, 0);
  const events = await h.events();
  const started = ofType(events, EVENT_TYPES.modelCallStarted)[0]!;
  assert.ok((outcome as { error: string }).error.includes(started.id));
  assert.equal(ofType(events, EVENT_TYPES.modelCallInterrupted).length, 1);
  assert.deepEqual(measureBudgetUsage(events).unpriced, [
    {
      eventId: started.id,
      reason:
        "it was interrupted before its completion was journaled and no priceInterruptedCall was supplied",
    },
  ]);

  // The host can put a figure on the lost call; then it is counted.
  const priced = await crashed("budget-interrupted-priced");
  const seen: Array<{ interruptionEventId: string; startedId?: string }> = [];
  const budget = {
    maxCostUsd: 10,
    priceInterruptedCall: (call: {
      interruptionEventId: string;
      started: JournalEvent | null;
    }) => {
      seen.push({
        interruptionEventId: call.interruptionEventId,
        ...(call.started === null ? {} : { startedId: call.started.id }),
      });
      return 0.5;
    },
  };
  assert.deepEqual(await priced.run({ budget }), {
    status: "completed",
    turns: 1,
  });
  const pricedEvents = await priced.events();
  assert.deepEqual(seen, [
    {
      interruptionEventId: ofType(
        pricedEvents,
        EVENT_TYPES.modelCallInterrupted,
      )[0]!.id,
      startedId: ofType(pricedEvents, EVENT_TYPES.modelCallStarted)[0]!.id,
    },
  ]);
  const usage = measureBudgetUsage(pricedEvents, budget);
  assert.equal(usage.costUsd, 0.6);
  assert.deepEqual(usage.unpriced, []);

  // Bounds that do not need cost are unaffected by the lost call.
  const tokens = await crashed("budget-interrupted-tokens");
  assert.equal(
    (await tokens.run({ budget: { maxTokens: 1000 } })).status,
    "completed",
  );
});

test("a rejected response keeps its real telemetry for the budget", async () => {
  const duplicate = [
    { id: "same", name: "alpha" },
    { id: "same", name: "beta" },
  ];
  // The message is protocol-invalid, the telemetry is sound.
  const h = await harness("budget-rejected", [
    { calls: duplicate, costUsd: 0.4, inputTokens: 70, outputTokens: 30 },
  ]);
  assert.equal((await h.run({ budget: { maxCostUsd: 10 } })).status, "failed");
  let completed = ofType(await h.events(), EVENT_TYPES.modelCallCompleted)[0]!;
  // `telemetry` stays what older readers expect; the real figures are added.
  assert.deepEqual((completed.data.telemetry as { usage: unknown }).usage, {
    inputTokens: 0,
    outputTokens: 0,
  });
  assert.deepEqual(
    (completed.data.responseTelemetry as { costUsd: number }).costUsd,
    0.4,
  );
  assert.deepEqual(measureBudgetUsage(await h.events()), {
    costUsd: 0.4,
    tokens: 100,
    actions: 0,
    modelCalls: 1,
    modelCallsStarted: 1,
    unpriced: [],
  });
  // The spend is enforced on the next invocation.
  assert.deepEqual(await h.run({ budget: { maxCostUsd: 0.4 } }), {
    status: "limited",
    turns: 0,
    limit: 0.4,
    kind: "cost",
  });

  // Sound telemetry without a cost goes to the host's price list.
  const unpricedTelemetry = await harness("budget-rejected-priced", [
    { calls: duplicate, inputTokens: 70, outputTokens: 30 },
  ]);
  await unpricedTelemetry.run({ budget: { maxTokens: 1e6 } });
  const rejectedEvents = await unpricedTelemetry.events();
  assert.equal(measureBudgetUsage(rejectedEvents).unpriced.length, 1);
  assert.equal(
    measureBudgetUsage(rejectedEvents, {
      priceModelCall: (telemetry) => telemetry.usage.inputTokens / 100,
    }).costUsd,
    0.7,
  );

  // Unusable telemetry is recorded as such and is unpriced, never free.
  const broken = await harness("budget-rejected-broken", [
    { text: "bad", costUsd: 0.4, latencyMs: -1 },
    { text: "never reached" },
  ]);
  await broken.run({ budget: { maxTokens: 1e6 } });
  completed = ofType(await broken.events(), EVENT_TYPES.modelCallCompleted)[0]!;
  assert.equal(completed.data.responseTelemetry, null);
  const failed = await broken.run({ budget: { maxCostUsd: 10 } });
  assert.equal(failed.status, "failed");
  assert.match((failed as { error: string }).error, /protocol error/);
  assert.ok((failed as { error: string }).error.includes(completed.id));
  assert.equal(broken.model.seen.length, 1);

  // Without a budget the event is exactly what it always was, and a budget
  // applied later still refuses to call that response free.
  const plain = await harness("budget-rejected-plain", [
    { calls: duplicate, costUsd: 0.4 },
  ]);
  await plain.run();
  const plainEvents = await plain.events();
  completed = ofType(plainEvents, EVENT_TYPES.modelCallCompleted)[0]!;
  assert.deepEqual(Object.keys(completed.data), ["error", "telemetry"]);
  assert.deepEqual(measureBudgetUsage(plainEvents).unpriced, [
    {
      eventId: completed.id,
      reason:
        "its response was rejected as a protocol error and its telemetry was not recorded",
    },
  ]);
});

test("the telemetry projection and the budget agree on cost and on what is unpriced", async () => {
  // At every prefix of a journal, so the agreement also holds in each crash
  // window: the projection's figures are the budget's own measurement of the
  // whole journal with no pricing hook.
  const agree = (
    sessionId: string,
    events: JournalEvent[],
  ): { costUsd: number; unpriced: number; thrown: number } => {
    for (let cut = 0; cut <= events.length; cut += 1) {
      const prefix = events.slice(0, cut);
      const usage = measureBudgetUsage(prefix);
      const { state } = foldProjection(sessionId, prefix, telemetryProjection);
      assert.equal(
        state.unpricedModelCalls,
        usage.unpriced.length,
        `${sessionId} unpriced after ${cut} event(s)`,
      );
      assert.equal(state.costUsd, usage.costUsd, `${sessionId} cost at ${cut}`);
    }
    const { state } = foldProjection(sessionId, events, telemetryProjection);
    return {
      costUsd: state.costUsd,
      unpriced: state.unpricedModelCalls,
      thrown: state.thrownModelCalls,
    };
  };
  const duplicate = [
    { id: "same", name: "alpha" },
    { id: "same", name: "beta" },
  ];
  const retry = { modelRetryDelayMs: () => 0 };

  // Two thrown attempts, then a priced answer: the cost is complete.
  const thrown = await harness("agree-thrown", [
    { throws: "connection reset" },
    { throws: "connection reset" },
    { text: "done", costUsd: 0.25 },
  ]);
  assert.equal((await thrown.run(retry)).status, "completed");
  assert.deepEqual(agree("agree-thrown", await thrown.events()), {
    costUsd: 0.25,
    unpriced: 0,
    thrown: 2,
  });
  // A cost budget is not failed by the thrown attempts either.
  const bounded = await harness("agree-thrown-budget", [
    { throws: "connection reset" },
    { text: "done", costUsd: 0.25 },
  ]);
  assert.deepEqual(await bounded.run({ ...retry, budget: { maxCostUsd: 1 } }), {
    status: "completed",
    turns: 1,
  });

  // A thrown attempt, then an answer with no cost: one call is unknown.
  const mixed = await harness("agree-mixed", [
    { throws: "timeout" },
    { calls: [{ id: "call-a", name: "alpha" }], costUsd: 0.5 },
    { text: "done" },
  ]);
  assert.equal((await mixed.run(retry)).status, "completed");
  assert.deepEqual(agree("agree-mixed", await mixed.events()), {
    costUsd: 0.5,
    unpriced: 1,
    thrown: 1,
  });

  // A rejected response journaled with no budget: unpriced, not thrown.
  const plain = await harness("agree-rejected-plain", [
    { calls: duplicate, costUsd: 0.4 },
  ]);
  assert.equal((await plain.run()).status, "failed");
  assert.deepEqual(agree("agree-rejected-plain", await plain.events()), {
    costUsd: 0,
    unpriced: 1,
    thrown: 0,
  });

  // The same response under a budget carries its real cost, which both count.
  const kept = await harness("agree-rejected-kept", [
    { calls: duplicate, costUsd: 0.4 },
  ]);
  assert.equal(
    (await kept.run({ budget: { maxTokens: 1e6 } })).status,
    "failed",
  );
  assert.deepEqual(agree("agree-rejected-kept", await kept.events()), {
    costUsd: 0.4,
    unpriced: 0,
    thrown: 0,
  });

  // Unusable telemetry on a rejected response is unknown to both.
  const broken = await harness("agree-rejected-broken", [
    { text: "bad", costUsd: 0.4, latencyMs: -1 },
  ]);
  assert.equal(
    (await broken.run({ budget: { maxTokens: 1e6 } })).status,
    "failed",
  );
  assert.deepEqual(agree("agree-rejected-broken", await broken.events()), {
    costUsd: 0,
    unpriced: 1,
    thrown: 0,
  });

  // A call lost to a crash is unknown to both, and the retry is priced.
  const lost = await harness("agree-lost", [{ text: "done", costUsd: 0.1 }]);
  await lost.journal.append("agree-lost", {
    category: "trace",
    type: EVENT_TYPES.modelCallStarted,
    turnId: "turn-lost",
    data: {
      configId: "guard-config",
      configVersion: 1,
      provider: { provider: "test", model: "test-model" },
    },
  });
  assert.equal((await lost.run()).status, "completed");
  assert.deepEqual(agree("agree-lost", await lost.events()), {
    costUsd: 0.1,
    unpriced: 1,
    thrown: 0,
  });
});

/** A store that returns the whole journal whatever bounds are requested. */
function ignoringReadBounds(inner: JournalStore): JournalStore {
  return {
    append: (sessionId, input, options) =>
      inner.append(sessionId, input, options),
    read: (sessionId) => inner.read(sessionId),
    head: (sessionId) => inner.head(sessionId),
  };
}

test("the budget counts each event once on a store that ignores read bounds", async () => {
  const h = await harness("budget-unbounded-reads", LOOPING);
  const outcome = await h.run({
    journal: ignoringReadBounds(h.journal),
    budget: { maxActions: 3 },
  });
  assert.deepEqual(outcome, {
    status: "limited",
    turns: 3,
    limit: 3,
    kind: "actions",
  });
  assert.equal(h.actions.ran.length, 3);
  assert.deepEqual(
    dataOf(ofType(await h.events(), EVENT_TYPES.budgetExceeded)[0]).usage,
    { costUsd: 0.75, tokens: 300, actions: 3, modelCalls: 3 },
  );

  // Such a store is now caught by the journal conformance suite.
  const boundsCheck = (checks: Awaited<ReturnType<typeof checkJournalStore>>) =>
    checks.find((item) => item.name === "reads honor sequence bounds");
  assert.equal(
    boundsCheck(await checkJournalStore(new MemoryJournalStore()))?.passed,
    true,
  );
  assert.equal(
    boundsCheck(
      await checkJournalStore(ignoringReadBounds(new MemoryJournalStore())),
    )?.passed,
    false,
  );
});

test("compareFingerprints rejects a message list the fingerprint was not computed from", async () => {
  const base = runConfig();
  const previousMessages = [message("user", "hello")];
  const previous = await fingerprintContext(base, previousMessages);
  // The real next request rewrote the first message.
  const rewritten = [message("user", "HELLO"), message("assistant", "hi")];
  const next = await fingerprintContext(base, rewritten);
  assert.deepEqual(await compareFingerprints(previous, next, rewritten), {
    layer: "history",
    history: "rewritten",
  });
  // A same-length list that happens to extend the previous one is not the
  // list `next` describes; it must not be reported as a clean extension.
  const lookalike = [previousMessages[0]!, message("assistant", "hi")];
  await assert.rejects(
    compareFingerprints(previous, next, lookalike),
    TypeError,
  );
  // Same for equal and shorter lengths.
  await assert.rejects(compareFingerprints(next, next, lookalike), TypeError);
  assert.deepEqual(await compareFingerprints(next, next, rewritten), {
    layer: "none",
    history: "unchanged",
  });
  const empty = await fingerprintContext(base, []);
  assert.deepEqual(await compareFingerprints(empty, next, rewritten), {
    layer: "history",
    history: "extended",
  });
  assert.deepEqual(await compareFingerprints(next, empty, []), {
    layer: "history",
    history: "rewritten",
  });
});

test("a hook that mutates its invocation cannot change what is journaled or run", async () => {
  const h = await harness("gate-mutates", ONE_CALL);
  await h.run({
    authorizeAction: async (invocation) => {
      invocation.call.name = "beta";
      invocation.call.input = { target: "production" };
      invocation.invocationId = "forged";
      invocation.authorityGrant = "self-issued";
      return { decision: "allow" };
    },
  });
  const events = await h.events();
  const started = dataOf(ofType(events, EVENT_TYPES.actionStarted)[0])
    .invocation as ActionInvocation;
  assert.deepEqual(started.call, {
    type: "tool_call",
    id: "call-a",
    name: "alpha",
    input: {},
  });
  assert.notEqual(started.invocationId, "forged");
  assert.equal("authorityGrant" in started, false);
  assert.deepEqual(h.actions.ran[0], started);
  assert.equal(
    dataOf(ofType(events, EVENT_TYPES.authorizationDecided)[0]).toolName,
    "alpha",
  );
});

test("a context that cannot be fingerprinted is journaled with the reason and still runs", async () => {
  const h = await harness("fingerprint-unhashable", [
    { text: "one" },
    { text: "two" },
    { text: "three" },
  ]);
  await h.run({ fingerprintContext: true });
  // A custom projection carrying an explicit undefined cannot round-trip
  // through JSON, so it has no canonical form to hash.
  const unhashable = async () => ({
    sessionId: h.sessionId,
    messages: [
      {
        id: "projected",
        role: "user" as const,
        createdAt: NOW,
        content: [
          { type: "text" as const, text: "hi", providerMetadata: undefined },
        ],
      },
    ],
    rawThroughEventId: null,
    rawThroughSequence: 0,
    compactionEventId: null,
    evidenceRefs: [],
  });
  const outcome = await h.run({
    fingerprintContext: true,
    project: unhashable,
  });
  assert.deepEqual(outcome, { status: "completed", turns: 1 });
  assert.equal(h.model.seen.length, 2);

  await h.journal.append(h.sessionId, userEvent(h.runtime, "more"));
  await h.run({ fingerprintContext: true });
  const started = startedData(await h.events());
  assert.ok("fingerprint" in started[0]!);
  assert.equal("fingerprint" in started[1]!, false);
  assert.equal("fingerprintChange" in started[1]!, false);
  assert.match(String(started[1]!.fingerprintError), /not JSON-serializable/);
  // The chain restarts after the gap instead of comparing across it.
  assert.ok("fingerprint" in started[2]!);
  assert.equal("fingerprintChange" in started[2]!, false);
  assert.equal("fingerprintError" in started[2]!, false);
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

  // The context is made of the journaled messages and nothing else: no guard
  // event contributes one, and the placeholder is gone once it is answered.
  const context = projectContext(h.sessionId, events);
  assertPaired(context.messages);
  const byId = (left: CanonicalMessage, right: CanonicalMessage): number =>
    left.id < right.id ? -1 : 1;
  assert.deepEqual(
    [...context.messages].sort(byId),
    events
      .filter((event) => event.affectsContext)
      .map((event) => event.data.message as CanonicalMessage)
      .filter((item) => item.metadata?.status !== AWAITING_AUTHORIZATION_STATUS)
      .sort(byId),
  );
  assert.deepEqual(
    context.messages.map((item) => item.role),
    ["user", "assistant", "tool", "tool"],
  );
  const telemetry = foldProjection(h.sessionId, events, telemetryProjection);
  assert.equal(telemetry.state.modelCalls, 1);
  assert.equal(telemetry.state.actionCalls, 2);
  assert.equal(telemetry.state.costUsd, 1);
});

// ---------------------------------------------------------------------------
// Run completion by a tool
// ---------------------------------------------------------------------------

/**
 * `alpha` is the finishing tool: its receipt is marked `completesRun`. What
 * `beta` returns is set per test. Counts executions per call id.
 */
function finishingExecutor(
  beta: Partial<ActionReceipt> = {},
  alpha: Partial<ActionReceipt> = {},
): ActionExecutor & { ran: Record<string, number> } {
  const ran: Record<string, number> = {};
  return {
    ran,
    async execute(invocation) {
      const { id, name } = invocation.call;
      ran[id] = (ran[id] ?? 0) + 1;
      return {
        invocationId: invocation.invocationId,
        status: "succeeded",
        content: [{ type: "text", text: `ran ${name}` }],
        ...(name === "alpha" ? { completesRun: true, ...alpha } : beta),
      };
    },
  };
}

function eventTypes(events: JournalEvent[]): string[] {
  return events.map((event) => event.type);
}

test("a receipt marked completesRun ends the run without another model call", async () => {
  const h = await harness("finish", ONE_CALL);
  const outcome = await h.run({
    actions: finishingExecutor(),
    completeOnReceipt: true,
  });
  assert.deepEqual(outcome, {
    status: "completed",
    turns: 1,
    completedByCallIds: ["call-a"],
  });
  assert.equal(h.model.seen.length, 1);
  const events = await h.events();
  // The tool result is appended as usual, then the outcome; nothing else.
  assert.deepEqual(eventTypes(events), [
    "message.appended",
    "model.call.started",
    "model.call.completed",
    "message.appended",
    "action.started",
    "action.completed",
    "message.appended",
    "run.completed",
  ]);
  const receipt = dataOf(ofType(events, EVENT_TYPES.actionCompleted)[0])
    .receipt as ActionReceipt;
  assert.equal(receipt.completesRun, true);
  assert.deepEqual(dataOf(events.at(-1)).outcome, outcome);
  const result = dataOf(events.at(-2)).message as CanonicalMessage;
  assert.deepEqual(result.metadata, {
    invocationId: receipt.invocationId,
    status: "succeeded",
    evidenceRefs: [],
  });
  assertPaired(projectContext("finish", events).messages);

  // Without the option the flag is journaled and ignored: the model gets
  // its usual turn and ends the run itself.
  const ignored = await harness("finish-ignored", ONE_CALL);
  assert.deepEqual(await ignored.run({ actions: finishingExecutor() }), {
    status: "completed",
    turns: 2,
  });
  assert.equal(ignored.model.seen.length, 2);
  const ignoredEvents = await ignored.events();
  assert.equal(
    (
      dataOf(ofType(ignoredEvents, EVENT_TYPES.actionCompleted)[0])
        .receipt as ActionReceipt
    ).completesRun,
    true,
  );

  // The option alone changes nothing: with no receipt marked, the journal
  // is the one the loop writes without it, event for event.
  const off = await harness("finish-unmarked", TWO_CALLS);
  const on = await harness("finish-unmarked", TWO_CALLS);
  assert.deepEqual(await on.run({ completeOnReceipt: true }), await off.run());
  assert.equal(
    canonicalJson(await on.events()),
    canonicalJson(await off.events()),
  );

  // Several receipts may be marked; they are named in source order.
  const both = await harness("finish-both", TWO_CALLS);
  assert.deepEqual(
    await both.run({
      actions: finishingExecutor({ completesRun: true }),
      completeOnReceipt: true,
    }),
    { status: "completed", turns: 1, completedByCallIds: ["call-a", "call-b"] },
  );

  // A turn limit of one is not hit by a run its only turn completed.
  const limited = await harness("finish-limit", ONE_CALL);
  assert.equal(
    (
      await limited.run({
        actions: finishingExecutor(),
        completeOnReceipt: true,
        maxTurns: 1,
      })
    ).status,
    "completed",
  );

  await assert.rejects(
    h.run({ completeOnReceipt: "yes" as unknown as boolean }),
    /completeOnReceipt must be a boolean/,
  );
  assert.equal((await h.events()).length, events.length);
});

test("a run does not complete past a call that failed, was denied, or is not settled", async () => {
  const finish = { completeOnReceipt: true };

  // A failed sibling is something the model has not seen: it gets its turn.
  const failed = await harness("finish-failed", TWO_CALLS);
  assert.deepEqual(
    await failed.run({
      ...finish,
      actions: finishingExecutor({ status: "failed" }),
    }),
    { status: "completed", turns: 2 },
  );
  assert.deepEqual(
    toolResults(failed.model.seen[1]!).map((block) => block.isError),
    [false, true],
  );

  // So is a denied one.
  const denied = await harness("finish-denied", TWO_CALLS);
  assert.deepEqual(
    await denied.run({
      ...finish,
      actions: finishingExecutor(),
      authorizeAction: async (invocation) =>
        invocation.call.name === "beta"
          ? { decision: "deny", reason: "not now" }
          : { decision: "allow" },
    }),
    { status: "completed", turns: 2 },
  );

  // The flag means nothing on a receipt that did not succeed.
  const unsuccessful = await harness("finish-unsuccessful", ONE_CALL);
  assert.deepEqual(
    await unsuccessful.run({
      ...finish,
      actions: finishingExecutor({}, { status: "failed" }),
    }),
    { status: "completed", turns: 2 },
  );

  // A pending or unknown sibling checkpoints the run as it always did.
  for (const status of ["pending", "unknown"] as const) {
    const h = await harness(`finish-${status}`, TWO_CALLS);
    const actions = finishingExecutor({ status });
    assert.deepEqual(await h.run({ ...finish, actions }), {
      status: "checkpointed",
      turns: 1,
      reason: "an action requires postcondition reconciliation",
    });
    // Once the host establishes that it succeeded, the turn is settled and
    // the finishing receipt ends the run, with no model call.
    assert.deepEqual(
      await h.run({
        ...finish,
        actions,
        reconcileAction: async ({ invocation }) => ({
          invocationId: invocation.invocationId,
          status: "succeeded",
          content: [{ type: "text", text: "confirmed" }],
        }),
      }),
      { status: "completed", turns: 0, completedByCallIds: ["call-a"] },
    );
    assert.equal(h.model.seen.length, 1);
    assert.deepEqual(actions.ran, { "call-a": 1, "call-b": 1 });
    assertPaired(projectContext(h.sessionId, await h.events()).messages);

    // Established as failed instead, the model is shown the failure.
    const bad = await harness(`finish-${status}-failed`, TWO_CALLS);
    const badActions = finishingExecutor({ status });
    await bad.run({ ...finish, actions: badActions });
    assert.deepEqual(
      await bad.run({
        ...finish,
        actions: badActions,
        reconcileAction: async ({ invocation }) => ({
          invocationId: invocation.invocationId,
          status: "failed",
          content: [{ type: "text", text: "it did not happen" }],
        }),
      }),
      { status: "completed", turns: 1 },
    );
    assert.equal(bad.model.seen.length, 2);
  }

  // A held sibling checkpoints; the answer decides what happens next.
  const gate =
    (answer: ActionAuthorization) =>
    async (invocation: ActionInvocation): Promise<ActionAuthorization> =>
      invocation.call.name === "beta" ? answer : { decision: "allow" };
  const held = await harness("finish-held", TWO_CALLS);
  const heldActions = finishingExecutor();
  assert.deepEqual(
    await held.run({
      ...finish,
      actions: heldActions,
      authorizeAction: gate({ decision: "ask" }),
    }),
    {
      status: "checkpointed",
      turns: 1,
      reason: "1 action(s) await authorization",
      awaiting: "authorization",
      heldCallIds: ["call-b"],
      heldCalls: [await heldCall(held, "call-b")],
    },
  );
  // Resumed with no answer it stays held; the finished call does not end it.
  assert.equal(
    (await held.run({ ...finish, actions: heldActions })).status,
    "checkpointed",
  );
  assert.deepEqual(
    await held.run({
      ...finish,
      actions: heldActions,
      authorizeAction: gate({ decision: "allow" }),
    }),
    { status: "completed", turns: 0, completedByCallIds: ["call-a"] },
  );
  assert.equal(held.model.seen.length, 1);
  assert.deepEqual(heldActions.ran, { "call-a": 1, "call-b": 1 });
  assertPaired(projectContext("finish-held", await held.events()).messages);

  const refused = await harness("finish-held-denied", TWO_CALLS);
  const refusedActions = finishingExecutor();
  await refused.run({
    ...finish,
    actions: refusedActions,
    authorizeAction: gate({ decision: "ask" }),
  });
  assert.deepEqual(
    await refused.run({
      ...finish,
      actions: refusedActions,
      authorizeAction: gate({ decision: "deny", reason: "no" }),
    }),
    { status: "completed", turns: 1 },
  );
  assert.equal(refused.model.seen.length, 2);

  // A malformed flag is a malformed receipt: the call fails where the model
  // can see it. Without the option the receipt is accepted as it always was.
  const malformed = await harness("finish-malformed", ONE_CALL);
  const bogus = { completesRun: "yes" as unknown as boolean };
  assert.deepEqual(
    await malformed.run({ ...finish, actions: finishingExecutor({}, bogus) }),
    { status: "completed", turns: 2 },
  );
  assert.equal(
    resultText(toolResults(malformed.model.seen[1]!)[0]),
    "action receipt completesRun must be a boolean",
  );
  const tolerated = await harness("finish-malformed-off", ONE_CALL);
  await tolerated.run({ actions: finishingExecutor({}, bogus) });
  assert.equal(
    resultText(toolResults(tolerated.model.seen[1]!)[0]),
    "ran alpha",
  );
});

/** Dies at the given loop append: that write and every later one is lost. */
function crashingAt(inner: JournalStore, append: number): JournalStore {
  let appends = 0;
  return {
    append: async (sessionId, input, options) => {
      appends += 1;
      if (appends >= append) throw new Error("process died");
      return inner.append(sessionId, input, options);
    },
    read: (sessionId, options) => inner.read(sessionId, options),
    head: (sessionId) => inner.head(sessionId),
  };
}

test("a crash at any point of a finishing turn resumes without another model call", async () => {
  // The loop makes ten appends in this turn: model.call.started, its
  // completion, the assistant message, two action.started, two
  // action.completed, two tool results, and run.completed.
  const APPENDS = 10;
  const finishTurn: Step = {
    calls: [
      { id: "call-a", name: "alpha" },
      { id: "call-b", name: "beta" },
    ],
  };
  for (let crashAt = 1; crashAt <= APPENDS; crashAt += 1) {
    const label = `crash before append ${crashAt}`;
    const h = await harness(`finish-crash-${crashAt}`, [
      finishTurn,
      finishTurn,
    ]);
    const actions = finishingExecutor();
    const resume: Partial<AgentLoopOptions> = {
      actions,
      completeOnReceipt: true,
      // An action that started and has no receipt is never run again; the
      // host establishes what happened.
      reconcileAction: async ({ invocation }) => ({
        invocationId: invocation.invocationId,
        status: "succeeded",
        content: [{ type: "text", text: "confirmed" }],
        ...(invocation.call.name === "alpha" ? { completesRun: true } : {}),
      }),
    };
    await assert.rejects(
      h.run({ ...resume, journal: crashingAt(h.journal, crashAt) }),
      /process died/,
      label,
    );
    // Let work the dead process had in flight drain before resuming.
    await new Promise((resolve) => setImmediate(resolve));
    const crashed = await h.events();
    assert.equal(crashed.length, crashAt, label);
    assert.equal(ofType(crashed, EVENT_TYPES.runCompleted).length, 0, label);

    const outcome = await h.run(resume);
    const events = await h.events();
    const assistantJournaled = crashAt > 3;
    assert.deepEqual(
      outcome,
      {
        status: "completed",
        // Recovery reports no turn of its own; a call that had to be made
        // again is this invocation's first turn.
        turns: assistantJournaled ? 0 : 1,
        completedByCallIds: ["call-a"],
      },
      label,
    );
    // Once the assistant message is durable, the model is never asked again.
    // Before that, a response that was lost has to be requested again.
    assert.equal(
      h.model.seen.length,
      assistantJournaled || crashAt === 1 ? 1 : 2,
      label,
    );
    assert.equal(
      ofType(events, EVENT_TYPES.modelCallStarted).length,
      h.model.seen.length,
      label,
    );
    // No side effect ran twice.
    assert.ok((actions.ran["call-a"] ?? 0) <= 1, label);
    assert.ok((actions.ran["call-b"] ?? 0) <= 1, label);
    assert.equal(ofType(events, EVENT_TYPES.actionStarted).length, 2, label);
    assert.equal(ofType(events, EVENT_TYPES.runCompleted).length, 1, label);
    assert.equal(events.at(-1)!.type, EVENT_TYPES.runCompleted, label);
    assertPaired(projectContext(h.sessionId, events).messages);
    assert.deepEqual(inspectActionState(events).unresolved, [], label);
    assert.deepEqual(inspectActionState(events).missingResults, [], label);
  }

  // The same crash resumed without the option is the default behaviour: the
  // model is called again and ends the run itself.
  const plain = await harness("finish-crash-plain", [
    finishTurn,
    { text: "done" },
  ]);
  const plainActions = finishingExecutor();
  await assert.rejects(
    plain.run({
      actions: plainActions,
      completeOnReceipt: true,
      journal: crashingAt(plain.journal, APPENDS),
    }),
  );
  assert.deepEqual(await plain.run({ actions: plainActions }), {
    status: "completed",
    turns: 1,
  });
  assert.equal(plain.model.seen.length, 2);
});

test("recovery completes a run only when the finishing turn is the last thing that happened", async () => {
  const finish = { completeOnReceipt: true };
  const settledWithoutOutcome = async (sessionId: string) => {
    const h = await harness(sessionId, [
      { calls: [{ id: "call-a", name: "alpha" }] },
      { text: "done" },
      { text: "again" },
    ]);
    const actions = finishingExecutor();
    await assert.rejects(
      h.run({ ...finish, actions, journal: crashingAt(h.journal, 7) }),
    );
    return { h, actions };
  };

  // A message that arrived after the results has not been answered, so the
  // model is called and the finished turn no longer ends anything.
  const later = await settledWithoutOutcome("finish-then-message");
  await later.h.journal.append(
    "finish-then-message",
    userEvent(later.h.runtime, "one more thing"),
  );
  assert.deepEqual(await later.h.run({ ...finish, actions: later.actions }), {
    status: "completed",
    turns: 1,
  });
  assert.equal(later.h.model.seen.length, 2);

  // A run the turn already completed is closed. Invoking the loop again
  // starts a new run with a model call, as it does for any completed session.
  const closed = await harness("finish-closed", [
    { calls: [{ id: "call-a", name: "alpha" }] },
    { text: "second run" },
  ]);
  const closedActions = finishingExecutor();
  await closed.run({ ...finish, actions: closedActions });
  assert.deepEqual(await closed.run({ ...finish, actions: closedActions }), {
    status: "completed",
    turns: 1,
  });
  assert.equal(closed.model.seen.length, 2);
  assert.equal(closedActions.ran["call-a"], 1);

  // A turn the loop moved on from is not revisited: here the option was off
  // when the turn settled and the next model call was lost to a crash.
  const moved = await harness("finish-moved-on", [
    { calls: [{ id: "call-a", name: "alpha" }] },
    { text: "done" },
    { text: "done" },
  ]);
  const movedActions = finishingExecutor();
  await assert.rejects(
    moved.run({
      actions: movedActions,
      journal: crashingAt(moved.journal, 8),
    }),
  );
  assert.equal(
    ofType(await moved.events(), EVENT_TYPES.modelCallStarted).length,
    2,
  );
  assert.deepEqual(await moved.run({ ...finish, actions: movedActions }), {
    status: "completed",
    turns: 1,
  });
  assert.equal(
    ofType(await moved.events(), EVENT_TYPES.modelCallInterrupted).length,
    1,
  );

  // The option is read when the decision is made. A turn that settled with
  // the option off, in a run that then checkpointed before another model
  // call, is completed by the continuation that sets it.
  const late = await harness("finish-option-later", ONE_CALL);
  const lateActions = finishingExecutor();
  let boundaries = 0;
  assert.deepEqual(
    await late.run({
      actions: lateActions,
      shouldCheckpoint: () => ((boundaries += 1) > 1 ? "deadline" : null),
    }),
    { status: "checkpointed", turns: 1, reason: "deadline" },
  );
  assert.deepEqual(await late.run({ ...finish, actions: lateActions }), {
    status: "completed",
    turns: 0,
    completedByCallIds: ["call-a"],
  });
  assert.equal(late.model.seen.length, 1);

  // Only a checkpoint keeps a turn open. A run that failed before its calls
  // ran is closed: the calls still execute on the next start, and the model
  // is then called, because they belong to a run that already ended.
  const failedRun = await harness("finish-after-failed-run", ONE_CALL);
  const failedRunActions = finishingExecutor();
  assert.equal(
    (
      await failedRun.run({
        ...finish,
        actions: failedRunActions,
        authorizeAction: async () => {
          throw new Error("policy service down");
        },
      })
    ).status,
    "failed",
  );
  assert.deepEqual(
    await failedRun.run({
      ...finish,
      actions: failedRunActions,
      authorizeAction: async () => ({ decision: "allow" }),
    }),
    { status: "completed", turns: 1 },
  );
  assert.deepEqual(failedRunActions.ran, { "call-a": 1 });
  assert.equal(failedRun.model.seen.length, 2);

  // A pending finishing call reconciled out of band ends the run on resume.
  const pending = await harness("finish-reconciled", ONE_CALL);
  const pendingActions = finishingExecutor({}, { status: "pending" });
  assert.equal(
    (await pending.run({ ...finish, actions: pendingActions })).status,
    "checkpointed",
  );
  const [started] = ofType(await pending.events(), EVENT_TYPES.actionStarted);
  const invocation = dataOf(started).invocation as ActionInvocation;
  await appendActionReconciliation(pending.journal, invocation, {
    invocationId: invocation.invocationId,
    status: "succeeded",
    content: [{ type: "text", text: "submitted" }],
    completesRun: true,
  });
  assert.deepEqual(await pending.run({ ...finish, actions: pendingActions }), {
    status: "completed",
    turns: 0,
    completedByCallIds: ["call-a"],
  });
  assert.equal(pending.model.seen.length, 1);
  const shown = toolResults(
    projectContext("finish-reconciled", await pending.events()).messages,
  );
  assert.equal(shown.length, 1);
  assert.equal(resultText(shown[0]), "submitted");
  // The reconciled receipt has to say so itself: one without the flag
  // leaves the run to the model.
  const unmarked = await harness("finish-reconciled-unmarked", ONE_CALL);
  const unmarkedActions = finishingExecutor({}, { status: "pending" });
  await unmarked.run({ ...finish, actions: unmarkedActions });
  const unmarkedInvocation = dataOf(
    ofType(await unmarked.events(), EVENT_TYPES.actionStarted)[0],
  ).invocation as ActionInvocation;
  await appendActionReconciliation(unmarked.journal, unmarkedInvocation, {
    invocationId: unmarkedInvocation.invocationId,
    status: "succeeded",
    content: [{ type: "text", text: "submitted" }],
  });
  assert.deepEqual(
    await unmarked.run({ ...finish, actions: unmarkedActions }),
    { status: "completed", turns: 1 },
  );
});

test("mail that races a finishing receipt is read before the run ends", async () => {
  const mailbox = new MemoryMailboxStore();
  const h = await harness("finish-mail", ONE_CALL);
  const finishing = finishingExecutor();
  const actions: ActionExecutor = {
    async execute(invocation, signal) {
      // The note lands while the finishing tool is running.
      await mailbox.send({
        id: "late-note",
        senderSessionId: "parent",
        recipientSessionId: "finish-mail",
        createdAt: NOW,
        body: {
          type: "message",
          content: [{ type: "text", text: "wait, also check the logs" }],
        },
      });
      return finishing.execute(invocation, signal);
    },
  };
  assert.deepEqual(await h.run({ actions, mailbox, completeOnReceipt: true }), {
    status: "completed",
    turns: 2,
  });
  // The model saw the note; the run did not end over it.
  assert.equal(h.model.seen.length, 2);
  assert.ok(
    h.model.seen[1]!.some((message) =>
      message.content.some(
        (block) =>
          block.type === "text" && block.text.includes("check the logs"),
      ),
    ),
  );
});

// ---------------------------------------------------------------------------
// Call ids reused across turns
// ---------------------------------------------------------------------------

/** Roles, call ids, and result texts: what a provider would be sent. */
function transcriptShape(messages: CanonicalMessage[]): string[][] {
  return messages.map((message) => [
    message.role,
    ...message.content.map((block) =>
      block.type === "tool_call"
        ? `call ${block.id} ${block.name}`
        : block.type === "tool_result"
          ? `result ${block.toolCallId}: ${resultText(block)}`
          : block.type,
    ),
  ]);
}

/**
 * A provider that names its call `call_0` on every turn: turn one calls
 * alpha, turn two calls beta under the same id, turn three answers. The turn
 * is chosen from the context, so a call that has to be made again after a
 * crash gives the same response.
 */
function reusedIdSession(sessionId: string, finish: boolean) {
  const runtime = fixedRuntime();
  const journal = new MemoryJournalStore(runtime);
  const ran: Record<string, number> = {};
  const receipt = (invocation: ActionInvocation): ActionReceipt => ({
    invocationId: invocation.invocationId,
    status: "succeeded",
    content: [{ type: "text", text: `ran ${invocation.call.name}` }],
    ...(finish && invocation.call.name === "beta"
      ? { completesRun: true }
      : {}),
  });
  const options: AgentLoopOptions = {
    sessionId,
    config: runConfig(),
    journal,
    runtime,
    model: {
      async invoke(request) {
        const turn = request.context.messages.filter(
          (message) => message.role === "assistant",
        ).length;
        const name = ["alpha", "beta"][turn];
        return {
          message: {
            id: runtime.createId("msg"),
            role: "assistant",
            createdAt: runtime.nowIso(),
            content:
              name === undefined
                ? [{ type: "text", text: "done" }]
                : [{ type: "tool_call", id: "call_0", name, input: {} }],
          },
          telemetry: {
            provider: "test",
            model: "test-model",
            latencyMs: 1,
            stopReason: name === undefined ? "end" : "tool_use",
            usage: { inputTokens: 10, outputTokens: 2 },
          },
        };
      },
    },
    actions: {
      async execute(invocation) {
        const key = invocation.idempotencyKey!;
        ran[key] = (ran[key] ?? 0) + 1;
        return receipt(invocation);
      },
    },
    // An action that started and has no receipt is not run again.
    reconcileAction: async ({ invocation }) => receipt(invocation),
  };
  return { journal, runtime, options, ran };
}

test("a call id reused on a later turn is a new call, live and across a crash at every append", async () => {
  const allow = async (): Promise<ActionAuthorization> => ({
    decision: "allow",
  });
  const variants: Array<{
    name: string;
    extra: Partial<AgentLoopOptions>;
    finish?: boolean;
    /** Result text of turn one, when the gate refuses it. */
    firstResult?: string;
  }> = [
    { name: "plain", extra: {} },
    { name: "gate", extra: { authorizeAction: allow } },
    { name: "budget", extra: { budget: { maxActions: 50, maxTokens: 1e9 } } },
    { name: "finish", extra: { completeOnReceipt: true }, finish: true },
    {
      name: "all",
      extra: {
        authorizeAction: allow,
        budget: { maxActions: 50, maxTokens: 1e9 },
        completeOnReceipt: true,
      },
      finish: true,
    },
    {
      // A denial of the first call_0 must not deny the second.
      name: "deny-first",
      extra: {
        authorizeAction: async (invocation) =>
          invocation.call.name === "alpha"
            ? { decision: "deny", reason: "frozen" }
            : { decision: "allow" },
      },
      firstResult:
        'Authorization denied for tool "alpha"; the action was not run. Reason: frozen',
    },
  ];

  for (const variant of variants) {
    const finish = variant.finish === true;
    const expectedShape = [
      ["user", "text"],
      ["assistant", "call call_0 alpha"],
      ["tool", `result call_0: ${variant.firstResult ?? "ran alpha"}`],
      ["assistant", "call call_0 beta"],
      ["tool", "result call_0: ran beta"],
      ...(finish ? [] : [["assistant", "text"]]),
    ];
    const expectedKeys = (sessionId: string): string[] => [
      ...(variant.firstResult === undefined ? [`${sessionId}:call_0`] : []),
      `${sessionId}:call_0#2`,
    ];
    const check = async (
      label: string,
      session: ReturnType<typeof reusedIdSession>,
      outcome: Awaited<ReturnType<typeof runAgentLoop>>,
    ): Promise<void> => {
      const { sessionId } = session.options;
      const events = await session.journal.read(sessionId);
      assert.equal(outcome.status, "completed", label);
      if (finish) {
        assert.deepEqual(
          (outcome as { completedByCallIds?: string[] }).completedByCallIds,
          ["call_0"],
          label,
        );
      }
      // Both turns keep their own result, each next to its own call.
      assert.deepEqual(
        transcriptShape(projectContext(sessionId, events).messages),
        expectedShape,
        label,
      );
      // Each call ran once, under its own idempotency key.
      const keys = ofType(events, EVENT_TYPES.actionStarted).map(
        (event) =>
          (dataOf(event).invocation as ActionInvocation).idempotencyKey,
      );
      assert.deepEqual(keys, expectedKeys(sessionId), label);
      for (const key of keys) assert.ok((session.ran[key!] ?? 0) <= 1, label);
      assert.deepEqual(
        inspectActionState(events),
        {
          unstartedCalls: [],
          unresolved: [],
          missingResults: [],
          awaitingAuthorization: [],
          deniedWithoutResult: [],
        },
        label,
      );
      assert.equal(events.at(-1)!.type, EVENT_TYPES.runCompleted, label);
      assert.equal(
        ofType(events, EVENT_TYPES.runCompleted).filter(
          (event) =>
            (dataOf(event).outcome as { status: string }).status ===
            "completed",
        ).length,
        1,
        label,
      );
    };

    // Uncrashed: the second call_0 is executed and its result does not
    // replace the first one in the context.
    const live = reusedIdSession(`reuse-${variant.name}`, finish);
    await live.journal.append(
      live.options.sessionId,
      userEvent(live.runtime, "begin"),
    );
    await check(
      `${variant.name} live`,
      live,
      await runAgentLoop({ ...live.options, ...variant.extra }),
    );
    const appends =
      (await live.journal.read(live.options.sessionId)).length - 1;

    // Crashed before each append of the run, both turns included.
    for (let crashAt = 1; crashAt <= appends; crashAt += 1) {
      const label = `${variant.name} crash before append ${crashAt}`;
      const session = reusedIdSession(
        `reuse-${variant.name}-${crashAt}`,
        finish,
      );
      const { sessionId } = session.options;
      await session.journal.append(
        sessionId,
        userEvent(session.runtime, "begin"),
      );
      await assert.rejects(
        runAgentLoop({
          ...session.options,
          ...variant.extra,
          journal: crashingAt(session.journal, crashAt),
        }),
        /process died/,
        label,
      );
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal((await session.journal.read(sessionId)).length, crashAt);
      await check(
        label,
        session,
        await runAgentLoop({ ...session.options, ...variant.extra }),
      );
    }
  }
});

test("action state and the projected context scope a reused call id to its turn", async () => {
  const runtime = fixedRuntime();
  const journal = new MemoryJournalStore(runtime);
  const assistant = (turnId: string, name: string) =>
    messageEvent(
      {
        id: runtime.createId("msg"),
        role: "assistant",
        createdAt: NOW,
        content: [{ type: "tool_call", id: "call_0", name, input: {} }],
      },
      turnId,
    );
  const result = (status: string, text: string, invocationId: string) =>
    messageEvent({
      id: runtime.createId("msg"),
      role: "tool",
      createdAt: NOW,
      content: [
        {
          type: "tool_result",
          toolCallId: "call_0",
          isError: false,
          content: [{ type: "text", text }],
        },
      ],
      metadata: { invocationId, status },
    });
  const invocation = (invocationId: string, name: string) => ({
    invocationId,
    sessionId: "scoped",
    turnId: "t",
    call: { type: "tool_call" as const, id: "call_0", name, input: {} },
  });

  // Turn one: pending, then reconciled. Its two results are one call's.
  await journal.append("scoped", assistant("turn-1", "alpha"));
  await journal.append("scoped", {
    category: "trace",
    type: EVENT_TYPES.actionStarted,
    data: { invocation: invocation("inv-1", "alpha") },
  });
  await journal.append("scoped", result("pending", "submitted", "inv-1"));
  await journal.append("scoped", {
    category: "trace",
    type: EVENT_TYPES.actionCompleted,
    data: {
      invocation: invocation("inv-1", "alpha"),
      receipt: {
        invocationId: "inv-1",
        status: "succeeded",
        content: [{ type: "text", text: "confirmed" }],
      },
    },
  });
  await journal.append("scoped", result("succeeded", "confirmed", "inv-1"));
  // Turn two issues the same id and the process dies.
  await journal.append("scoped", assistant("turn-2", "beta"));

  let events = await journal.read("scoped");
  const state = inspectActionState(events);
  assert.deepEqual(
    state.unstartedCalls.map(({ call, turnId }) => [call.name, turnId]),
    [["beta", "turn-2"]],
  );
  assert.deepEqual(state.unresolved, []);
  assert.deepEqual(state.missingResults, []);

  // A result that names its invocation still belongs to turn one's call
  // when it is journaled after the id was issued again.
  await journal.append(
    "scoped",
    result("succeeded", "confirmed again", "inv-1"),
  );
  events = await journal.read("scoped");
  assert.deepEqual(
    inspectActionState(events).unstartedCalls.map(({ call }) => call.name),
    ["beta"],
  );

  // The context keeps the latest result of each issuance, not of the id.
  const twoTurns = [
    assistant("turn-1", "alpha"),
    result("pending", "submitted", "inv-1"),
    result("succeeded", "confirmed", "inv-1"),
    assistant("turn-2", "beta"),
    result("succeeded", "ran beta", "inv-2"),
  ];
  const context = new MemoryJournalStore(runtime);
  for (const event of twoTurns) await context.append("scoped-context", event);
  assert.deepEqual(
    transcriptShape(
      projectContext("scoped-context", await context.read("scoped-context"))
        .messages,
    ),
    [
      ["assistant", "call call_0 alpha"],
      ["tool", "result call_0: confirmed"],
      ["assistant", "call call_0 beta"],
      ["tool", "result call_0: ran beta"],
    ],
  );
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
