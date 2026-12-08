import assert from "node:assert/strict";
import test from "node:test";
import {
  MemoryJournalStore,
  canonicalJson,
  inspectActionState,
  messageEvent,
  projectToolCalls,
  runAgentLoop,
  userMessage,
  type ActionExecutor,
  type AgentLoopOptions,
  type ImmutableRunConfig,
  type JournalEvent,
  type ToolCallFacts,
} from "../src/index.js";
import {
  fixedRuntime,
  scriptedModel,
  type ScriptedReplyInput,
} from "../src/testing.js";
import { kitchenSink } from "./support/kitchen-sink.js";

const NOW = "2026-01-01T00:00:00.000Z";

const config: ImmutableRunConfig = {
  id: "pairing-config",
  version: 1,
  createdAt: NOW,
  provider: { provider: "test", model: "test-model" },
  tools: [{ name: "alpha", description: "a", inputSchema: { type: "object" } }],
};

const succeeding: ActionExecutor = {
  async execute(invocation) {
    return {
      invocationId: invocation.invocationId,
      status: "succeeded",
      content: [{ type: "text", text: `ran ${invocation.idempotencyKey}` }],
    };
  },
};

async function harness(sessionId: string) {
  const runtime = fixedRuntime();
  const journal = new MemoryJournalStore(runtime);
  await journal.append(sessionId, userMessage("begin", { runtime }));
  return {
    runtime,
    journal,
    run: (
      script: ScriptedReplyInput[],
      extra: Partial<AgentLoopOptions> = {},
    ) =>
      runAgentLoop({
        sessionId,
        config,
        journal,
        model: scriptedModel(script, { runtime }),
        actions: succeeding,
        runtime,
        ...extra,
      }),
    events: () => journal.read(sessionId),
  };
}

/** What `inspectActionState()` says, restated from the pairing alone. */
function inspectionFrom(facts: ToolCallFacts[]) {
  const unresolved = facts.filter(
    (fact) =>
      fact.status === "started" ||
      fact.status === "pending" ||
      fact.status === "unknown",
  );
  const missing = facts.filter((fact) => {
    if (fact.status !== "succeeded" && fact.status !== "failed") return false;
    const real = fact.results.filter((result) => !result.placeholder);
    const named = real
      .filter((result) => result.invocationId === fact.receipt!.invocationId)
      .at(-1);
    return named === undefined
      ? real.length === 0
      : named.status !== fact.receipt!.status;
  });
  return {
    unstartedCalls: facts
      .filter((fact) => fact.status === "unstarted")
      .map((fact) => ({ call: fact.call, turnId: fact.turnId })),
    awaitingAuthorization: facts
      .filter((fact) => fact.status === "awaiting_authorization")
      .map((fact) => ({
        call: fact.call,
        turnId: fact.turnId,
        requestEventId: fact.openRequestEventId,
        hasPlaceholder: fact.results.some((result) => result.placeholder),
      })),
    deniedWithoutResult: facts
      .filter((fact) => fact.status === "denied" && fact.result === null)
      .map((fact) => {
        const deny = fact.decisions.find((entry) => entry.decision === "deny")!;
        return {
          call: fact.call,
          turnId: fact.turnId,
          decisionEventId: deny.eventId,
          reason: deny.reason ?? "",
        };
      }),
    unresolved: unresolved.map((fact) => fact.receipt?.invocationId).sort(),
    missingResults: missing.map((fact) => fact.receipt!.invocationId).sort(),
  };
}

function inspectionOf(events: JournalEvent[]) {
  const state = inspectActionState(events);
  return {
    unstartedCalls: state.unstartedCalls,
    awaitingAuthorization: state.awaitingAuthorization,
    deniedWithoutResult: state.deniedWithoutResult,
    unresolved: state.unresolved
      .map((entry) => entry.receipt?.invocationId)
      .sort(),
    missingResults: state.missingResults
      .map((entry) => entry.receipt.invocationId)
      .sort(),
  };
}

test("projectToolCalls pairs every call of a journal that uses every loop option", async () => {
  const { events, sessionId } = await kitchenSink();
  const facts = projectToolCalls(events);
  assert.deepEqual(
    facts.map((fact) => [fact.callId, fact.status]),
    [
      ["call-ok", "succeeded"],
      ["call-throws", "failed"],
      ["call-allowed", "succeeded"],
      ["call-denied", "denied"],
      ["call-held", "succeeded"],
      ["call-pending", "succeeded"],
      ["call-cut", "malformed"],
      ["call-finish", "succeeded"],
    ],
  );
  const by = (callId: string) => facts.find((fact) => fact.callId === callId)!;
  const eventOf = (id: string) => events.find((event) => event.id === id)!;

  // Every entry points at the assistant message that holds its block.
  for (const fact of facts) {
    const issuing = eventOf(fact.messageEventId);
    assert.equal(issuing.type, "message.appended");
    const message = (issuing.data as { message: { id: string; content: [] } })
      .message;
    assert.equal(message.id, fact.messageId);
    assert.ok((message.content as unknown[]).includes(fact.call));
    assert.equal(fact.turnId, issuing.turnId);
    assert.equal(fact.ordinal, 1);
    assert.equal(fact.idempotencyKey, `${sessionId}:${fact.callId}`);
    if (fact.started !== null) {
      assert.equal(eventOf(fact.started.eventId).type, "action.started");
      assert.equal(fact.started.invocation.idempotencyKey, fact.idempotencyKey);
      assert.equal(fact.started.invocation.call.id, fact.callId);
    }
    for (const decision of fact.decisions) {
      assert.equal(eventOf(decision.eventId).type, "authorization.decided");
      assert.equal(decision.idempotencyKey, fact.idempotencyKey);
    }
    assert.equal(fact.receipt, fact.completions.at(-1)?.receipt ?? null);
  }

  // A plain call: no gate, one start, one receipt, one result.
  const ok = by("call-ok");
  assert.deepEqual(
    [ok.decisions, ok.requests, ok.malformed, ok.denied, ok.stopReason],
    [[], [], false, false, "tool_use"],
  );
  assert.equal(ok.completions.length, 1);
  assert.equal(ok.results.length, 1);
  assert.equal(ok.result, ok.results[0]);
  assert.equal(ok.result!.status, "succeeded");
  assert.equal(ok.result!.invocationId, ok.started!.invocation.invocationId);
  assert.equal(ok.result!.block.toolCallId, "call-ok");

  // An executor that threw: the loop journals a `failed` receipt for it.
  assert.equal(by("call-throws").receipt!.status, "failed");
  assert.equal(by("call-throws").result!.status, "failed");
  assert.equal(by("call-throws").result!.block.isError, true);

  // Allowed by the gate: one decision carrying the grant.
  assert.deepEqual(
    by("call-allowed").decisions.map((entry) => [entry.decision, entry.grant]),
    [["allow", "grant-1"]],
  );

  // Denied: never started, answered with the denial.
  const denied = by("call-denied");
  assert.equal(denied.denied, true);
  assert.equal(denied.started, null);
  assert.equal(denied.receipt, null);
  assert.deepEqual(
    denied.decisions.map((entry) => [entry.decision, entry.reason]),
    [["deny", "frozen"]],
  );
  assert.equal(denied.result!.status, "denied");

  // Held, then allowed on the next run: both decisions, the request, the
  // placeholder and the real result are all there.
  const held = by("call-held");
  assert.deepEqual(
    held.decisions.map((entry) => entry.decision),
    ["ask", "allow"],
  );
  assert.equal(held.requests.length, 1);
  assert.equal(held.requests[0]!.decisionEventId, held.decisions[0]!.eventId);
  assert.deepEqual(held.requests[0]!.request, { level: 2 });
  assert.equal(held.openRequestEventId, null);
  assert.deepEqual(
    held.results.map((entry) => [entry.placeholder, entry.status]),
    [
      [true, "awaiting_authorization"],
      [false, "succeeded"],
    ],
  );
  assert.equal(held.result, held.results[1]);

  // A pending receipt the host reconciled: two receipts, the later stands.
  const pending = by("call-pending");
  assert.deepEqual(
    pending.completions.map((entry) => entry.receipt.status),
    ["pending", "succeeded"],
  );
  assert.equal(pending.receipt, pending.completions[1]!.receipt);

  // Cut off mid-arguments and answered by the loop: never run.
  const cut = by("call-cut");
  assert.equal(cut.malformed, true);
  assert.equal(cut.stopReason, "length");
  assert.equal(cut.started, null);
  assert.equal(cut.result!.status, "malformed_call");
});

test("projectToolCalls agrees with inspectActionState on every prefix of a journal", async () => {
  const { events } = await kitchenSink();
  let checked = 0;
  for (let length = 0; length <= events.length; length += 1) {
    const prefix = events.slice(0, length);
    assert.deepEqual(
      inspectionFrom(projectToolCalls(prefix)),
      inspectionOf(prefix),
      `prefix of ${length} events`,
    );
    checked += 1;
  }
  assert.equal(checked, events.length + 1);
  // The prefixes pass through every state worth recovering from.
  const seen = new Set<string>();
  for (let length = 0; length <= events.length; length += 1) {
    for (const fact of projectToolCalls(events.slice(0, length))) {
      seen.add(fact.status);
      if (fact.status === "denied" && fact.result === null) seen.add("denied*");
    }
  }
  assert.deepEqual([...seen].sort(), [
    "awaiting_authorization",
    "denied",
    "denied*",
    "failed",
    "malformed",
    "pending",
    "started",
    "succeeded",
    "unstarted",
  ]);
});

test("a reused call id gives each use its own entry and its own key", async () => {
  const h = await harness("reuse");
  const gate: AgentLoopOptions["authorizeAction"] = async () => ({
    decision: "allow",
  });
  await h.run(
    [
      { toolCalls: [{ id: "call_0", name: "alpha", input: { n: 1 } }] },
      { toolCalls: [{ id: "call_0", name: "alpha", input: { n: 2 } }] },
      { toolCalls: [{ id: "call_0", name: "alpha", input: { n: 3 } }] },
      "done",
    ],
    { authorizeAction: gate },
  );
  const facts = projectToolCalls(await h.events());
  assert.deepEqual(
    facts.map((fact) => [
      fact.callId,
      fact.ordinal,
      fact.idempotencyKey,
      fact.call.input,
      fact.status,
    ]),
    [
      ["call_0", 1, "reuse:call_0", { n: 1 }, "succeeded"],
      ["call_0", 2, "reuse:call_0#2", { n: 2 }, "succeeded"],
      ["call_0", 3, "reuse:call_0#3", { n: 3 }, "succeeded"],
    ],
  );
  // Three different messages issued them, and nothing is shared or lost.
  assert.equal(new Set(facts.map((fact) => fact.messageEventId)).size, 3);
  assert.equal(new Set(facts.map((fact) => fact.turnId)).size, 3);
  for (const fact of facts) {
    assert.equal(fact.decisions.length, 1);
    assert.equal(fact.decisions[0]!.idempotencyKey, fact.idempotencyKey);
    assert.equal(fact.started!.invocation.idempotencyKey, fact.idempotencyKey);
    assert.deepEqual(fact.started!.invocation.call.input, fact.call.input);
    assert.equal(fact.completions.length, 1);
    assert.equal(fact.results.length, 1);
    assert.deepEqual(fact.result!.block.content, [
      { type: "text", text: `ran ${fact.idempotencyKey}` },
    ]);
  }
});

test("a late result that names its invocation goes to the call that ran it", async () => {
  // The first use of the id ends `pending`; the id is issued again before
  // the host reconciles the first. The reconciled result names the first
  // invocation, so it belongs to the first call although the id's latest
  // use is the second.
  const h = await harness("late");
  const first = await h.run(
    [{ toolCalls: [{ id: "call_0", name: "alpha" }] }],
    {
      actions: {
        async execute(invocation) {
          return {
            invocationId: invocation.invocationId,
            status: "pending",
            content: [{ type: "text", text: "queued" }],
          };
        },
      },
    },
  );
  assert.equal(first.status, "checkpointed");
  const before = projectToolCalls(await h.events());
  assert.deepEqual(
    before.map((fact) => fact.status),
    ["pending"],
  );
  const invocation = before[0]!.started!.invocation;
  // A host-written second use of the same id, then the first one's result.
  await h.journal.append(
    "late",
    messageEvent({
      id: "assistant-2",
      role: "assistant",
      createdAt: NOW,
      content: [{ type: "tool_call", id: "call_0", name: "alpha", input: {} }],
    }),
  );
  await h.journal.append(
    "late",
    messageEvent({
      id: "tool-1",
      role: "tool",
      createdAt: NOW,
      content: [
        {
          type: "tool_result",
          toolCallId: "call_0",
          content: [{ type: "text", text: "confirmed" }],
          isError: false,
        },
      ],
      metadata: { status: "succeeded", invocationId: invocation.invocationId },
    }),
  );
  const after = projectToolCalls(await h.events());
  assert.deepEqual(
    after.map((fact) => [fact.ordinal, fact.status, fact.results.length]),
    [
      [1, "pending", 2],
      [2, "unstarted", 0],
    ],
  );
  assert.equal(after[0]!.result!.messageId, "tool-1");
  assert.equal(after[1]!.idempotencyKey, "late:call_0#2");
});

test("a held call shows as awaiting authorization under the key the outcome reports", async () => {
  const h = await harness("held");
  const outcome = await h.run(
    [
      {
        toolCalls: [
          { id: "call-a", name: "alpha" },
          { id: "call-b", name: "alpha" },
        ],
      },
    ],
    {
      authorizeAction: async (invocation) =>
        invocation.call.id === "call-b"
          ? { decision: "ask", reason: "needs a human", request: { level: 2 } }
          : { decision: "allow" },
    },
  );
  assert.equal(outcome.status, "checkpointed");
  const facts = projectToolCalls(await h.events());
  assert.deepEqual(
    facts.map((fact) => [fact.callId, fact.status]),
    [
      ["call-a", "succeeded"],
      ["call-b", "awaiting_authorization"],
    ],
  );
  const held = facts[1]!;
  assert.equal(
    outcome.status === "checkpointed" && outcome.heldCalls?.length,
    1,
  );
  const reported =
    outcome.status === "checkpointed" ? outcome.heldCalls![0]! : null;
  assert.deepEqual(reported, {
    callId: held.callId,
    idempotencyKey: held.idempotencyKey,
    requestEventId: held.openRequestEventId,
  });
  assert.equal(held.started, null);
  assert.equal(held.receipt, null);
  // The placeholder pairs the transcript and is not the call's result.
  assert.equal(held.results.length, 1);
  assert.equal(held.results[0]!.placeholder, true);
  assert.equal(held.result, null);
  assert.deepEqual(held.decisions, [
    {
      eventId: held.decisions[0]!.eventId,
      sequence: held.decisions[0]!.sequence,
      decision: "ask",
      reason: "needs a human",
      request: { level: 2 },
      invocationId: held.decisions[0]!.invocationId,
      idempotencyKey: "held:call-b",
    },
  ]);
  assert.deepEqual(held.requests, [
    {
      eventId: held.openRequestEventId,
      sequence: held.openRequestSequence,
      decisionEventId: held.decisions[0]!.eventId,
      decisionSequence: held.decisions[0]!.sequence,
      reason: "needs a human",
      request: { level: 2 },
    },
  ]);
});

test("a malformed call is unstarted until the loop answers it, then malformed", async () => {
  const h = await harness("cut");
  // The crash window: the message is journaled and nothing answers it yet.
  await h.journal.append(
    "cut",
    messageEvent({
      id: "assistant-1",
      role: "assistant",
      createdAt: NOW,
      content: [
        {
          type: "tool_call",
          id: "call-cut",
          name: "alpha",
          input: { raw: '{"a":' },
          inputParseError: "Unexpected end of JSON input",
        },
      ],
    }),
  );
  const open = projectToolCalls(await h.events());
  assert.deepEqual(
    open.map((fact) => [fact.status, fact.malformed, fact.stopReason]),
    // A message the loop did not write has no model call to take a stop
    // reason from.
    [["unstarted", true, null]],
  );
  // The next run answers it without running it.
  let executed = 0;
  const outcome = await h.run(["done"], {
    recoverMalformedToolCalls: true,
    actions: {
      async execute(invocation) {
        executed += 1;
        return succeeding.execute(invocation);
      },
    },
  });
  assert.deepEqual(outcome, { status: "completed", turns: 1 });
  assert.equal(executed, 0);
  const answered = projectToolCalls(await h.events());
  assert.deepEqual(
    answered.map((fact) => [fact.status, fact.malformed, fact.started]),
    [["malformed", true, null]],
  );
  assert.equal(answered[0]!.result!.status, "malformed_call");
  assert.equal(answered[0]!.messageEventId, open[0]!.messageEventId);
});

test("a result written by the host, with no action trace, is `answered`", async () => {
  const h = await harness("imported");
  await h.journal.append(
    "imported",
    messageEvent({
      id: "assistant-1",
      role: "assistant",
      createdAt: NOW,
      content: [{ type: "tool_call", id: "call-x", name: "alpha", input: {} }],
    }),
  );
  await h.journal.append(
    "imported",
    messageEvent({
      id: "tool-1",
      role: "tool",
      createdAt: NOW,
      content: [
        {
          type: "tool_result",
          toolCallId: "call-x",
          content: [{ type: "text", text: "imported" }],
          isError: false,
        },
      ],
    }),
  );
  const facts = projectToolCalls(await h.events());
  assert.deepEqual(
    facts.map((fact) => [fact.status, fact.started, fact.receipt]),
    [["answered", null, null]],
  );
  assert.deepEqual(facts[0]!.result, {
    eventId: facts[0]!.result!.eventId,
    // The third event of the journal: the user message, the call, this.
    sequence: 3,
    messageId: "tool-1",
    block: facts[0]!.result!.block,
    status: null,
    invocationId: null,
    placeholder: false,
  });
});

// ---------------------------------------------------------------------------
// More than one invocation of one call
// ---------------------------------------------------------------------------

const UNRESOLVED = ["started", "pending", "unknown"];

/** Appends hand-written action events, as an importer or another harness might. */
async function imported(sessionId: string) {
  const h = await harness(sessionId);
  await h.journal.append(
    sessionId,
    messageEvent(
      {
        id: "assistant-1",
        role: "assistant",
        createdAt: NOW,
        content: [
          { type: "tool_call", id: "call-x", name: "alpha", input: {} },
        ],
      },
      "turn-1",
    ),
  );
  const invocation = (invocationId: string) => ({
    invocationId,
    sessionId,
    turnId: "turn-1",
    call: { type: "tool_call", id: "call-x", name: "alpha", input: {} },
    idempotencyKey: `${sessionId}:call-x`,
  });
  return {
    ...h,
    started: (invocationId: string) =>
      h.journal.append(sessionId, {
        category: "trace",
        type: "action.started",
        turnId: "turn-1",
        data: { invocation: invocation(invocationId) },
      }),
    completed: (invocationId: string, status: string) =>
      h.journal.append(sessionId, {
        category: "trace",
        type: "action.completed",
        turnId: "turn-1",
        data: {
          invocation: invocation(invocationId),
          receipt: { invocationId, status, content: [] },
        },
      }),
  };
}

test("a call with several invocations stands where crash repair says it does", async () => {
  // The loop runs a call under one invocation. A journal it did not write
  // can hold more, and the loop stops for any of them that is unresolved.
  // The first invocation never got a receipt; a second one succeeded.
  const first = await imported("first-open");
  const firstStart = await first.started("inv-1");
  await first.started("inv-2");
  await first.completed("inv-2", "succeeded");
  let [fact] = projectToolCalls(await first.events());
  assert.deepEqual(
    fact!.invocations.map((entry) => [entry.invocationId, entry.status]),
    [
      ["inv-1", "started"],
      ["inv-2", "succeeded"],
    ],
  );
  // Not `succeeded`: inv-1 may have had its side effect, and the loop will
  // not go on until it is reconciled.
  assert.equal(fact!.status, "started");
  assert.equal(fact!.started?.eventId, firstStart.id);
  assert.equal(fact!.receipt, null);
  assert.equal(fact!.completions.length, 1);
  assert.deepEqual(
    inspectActionState(await first.events()).unresolved.map(
      (entry) => entry.invocation.invocationId,
    ),
    ["inv-1"],
  );

  // The first succeeded; a later one is still pending.
  const second = await imported("second-open");
  await second.started("inv-1");
  await second.completed("inv-1", "succeeded");
  const secondStart = await second.started("inv-2");
  await second.completed("inv-2", "pending");
  [fact] = projectToolCalls(await second.events());
  assert.equal(fact!.status, "pending");
  assert.equal(fact!.started?.eventId, secondStart.id);
  assert.equal(fact!.receipt?.invocationId, "inv-2");
  assert.deepEqual(
    inspectActionState(await second.events()).unresolved.map(
      (entry) => entry.invocation.invocationId,
    ),
    ["inv-2"],
  );

  // Every invocation resolved: the most recent one stands.
  const settled = await imported("all-settled");
  await settled.started("inv-1");
  await settled.completed("inv-1", "failed");
  await settled.started("inv-2");
  await settled.completed("inv-2", "succeeded");
  [fact] = projectToolCalls(await settled.events());
  assert.equal(fact!.status, "succeeded");
  assert.equal(fact!.receipt?.invocationId, "inv-2");
  assert.equal(fact!.completions.length, 2);
  assert.deepEqual(inspectActionState(await settled.events()).unresolved, []);

  // A completion with no action.started is an invocation all the same.
  const bare = await imported("completion-only");
  await bare.completed("inv-1", "unknown");
  [fact] = projectToolCalls(await bare.events());
  assert.equal(fact!.status, "unknown");
  assert.equal(fact!.started, null);
  assert.deepEqual(
    fact!.invocations.map((entry) => [entry.started, entry.status]),
    [[null, "unknown"]],
  );

  // A journal the loop wrote has at most one invocation per call, and the
  // call's own fields are that invocation's.
  const { events } = await kitchenSink();
  for (const call of projectToolCalls(events)) {
    assert.ok(call.invocations.length <= 1);
    const only = call.invocations[0];
    assert.equal(call.started, only?.started ?? null);
    assert.equal(call.receipt, only?.receipt ?? null);
    if (only !== undefined) {
      assert.equal(call.status, only.status);
      assert.deepEqual(call.completions, only.completions);
    }
  }
});

test("projectToolCalls and inspectActionState agree on journals the loop would never write", async () => {
  // Seeded journals of facts in any order: calls reissued under the same
  // id, results that name an invocation or none, several invocations of
  // one call, receipts with no start, and receipts that name another
  // invocation than the event they are on.
  const prng = (seed: number) => {
    let state = seed >>> 0;
    return () => {
      state = (state + 0x6d2b79f5) | 0;
      let t = Math.imul(state ^ (state >>> 15), 1 | state);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  };
  let multiple = 0;
  for (let seed = 1; seed <= 600; seed += 1) {
    const rand = prng(seed);
    const pick = <T>(items: readonly T[]): T =>
      items[Math.floor(rand() * items.length)]!;
    const wild = seed % 2 === 0;
    const runtime = fixedRuntime();
    const journal = new MemoryJournalStore(runtime);
    const ids = ["c0", "c1"];
    const invocations: Array<{ invocationId: string; call: { id: string } }> =
      [];
    let turn = 0;
    const invocationFor = (callId: string) => ({
      invocationId: runtime.createId("invocation"),
      sessionId: "s",
      turnId: `turn_${turn}`,
      call: { type: "tool_call", id: callId, name: "alpha", input: {} },
      idempotencyKey: `s:${callId}`,
    });
    const steps = 4 + Math.floor(rand() * 14);
    for (let step = 0; step < steps; step += 1) {
      const callId = pick(ids);
      const turnId = `turn_${turn}`;
      const kind = pick([
        "assistant",
        "assistant",
        "result",
        "result",
        "decided",
        "decided",
        "requested",
        "started",
        "started",
        "completed",
        "completed",
      ] as const);
      if (kind === "assistant") {
        turn += 1;
        await journal.append(
          "s",
          messageEvent(
            {
              id: runtime.createId("msg"),
              role: "assistant",
              createdAt: NOW,
              content: (rand() < 0.3 ? ids : [callId]).map((id) => ({
                type: "tool_call" as const,
                id,
                name: "alpha",
                input: {},
              })),
            },
            `turn_${turn}`,
          ),
        );
      } else if (kind === "result") {
        const named =
          rand() < 0.5 && invocations.length > 0 ? pick(invocations) : null;
        const status = pick([
          "succeeded",
          "failed",
          "pending",
          "unknown",
          "awaiting_authorization",
          "denied",
          "malformed_call",
          undefined,
        ]);
        await journal.append(
          "s",
          messageEvent(
            {
              id: runtime.createId("msg"),
              role: "tool",
              createdAt: NOW,
              content: [
                {
                  type: "tool_result",
                  toolCallId: named === null ? callId : named.call.id,
                  isError: false,
                  content: [],
                },
              ],
              metadata: {
                ...(status === undefined ? {} : { status }),
                ...(named === null ? {} : { invocationId: named.invocationId }),
              },
            },
            turnId,
          ),
        );
      } else if (kind === "decided") {
        await journal.append("s", {
          category: "control",
          type: "authorization.decided",
          turnId,
          data: {
            callId,
            toolName: "alpha",
            invocationId: runtime.createId("invocation"),
            decision: pick(["allow", "deny", "ask", "ask"]),
            reason: "r",
          },
        });
      } else if (kind === "requested") {
        await journal.append("s", {
          category: "control",
          type: "authorization.requested",
          turnId,
          data: { callId, toolName: "alpha" },
        });
      } else if (kind === "started") {
        const invocation = invocationFor(callId);
        invocations.push(invocation);
        await journal.append("s", {
          category: "trace",
          type: "action.started",
          turnId,
          data: { invocation },
        });
      } else {
        const known = invocations.length > 0 && rand() < 0.85;
        const invocation = known ? pick(invocations) : invocationFor(callId);
        if (!known) invocations.push(invocation);
        const named =
          wild && rand() < 0.2 && invocations.length > 1
            ? pick(invocations)
            : invocation;
        await journal.append("s", {
          category: "trace",
          type: "action.completed",
          turnId,
          data: {
            invocation,
            receipt: {
              invocationId: named.invocationId,
              status: pick(["succeeded", "failed", "pending", "unknown"]),
              content: [],
            },
          },
        });
      }
    }
    const events = await journal.read("s");
    const facts = projectToolCalls(events);
    const inspection = inspectActionState(events);
    const label = `seed ${seed}`;
    const sorted = (items: unknown[]) =>
      items.map((item) => JSON.stringify(item)).sort();

    // The never-started buckets are the never-started statuses.
    assert.deepEqual(
      sorted(
        facts
          .filter((fact) => fact.status === "unstarted")
          .map((fact) => [fact.callId, fact.turnId]),
      ),
      sorted(
        inspection.unstartedCalls.map((item) => [item.call.id, item.turnId]),
      ),
      label,
    );
    assert.deepEqual(
      sorted(
        facts
          .filter((fact) => fact.status === "awaiting_authorization")
          .map((fact) => [
            fact.callId,
            fact.turnId,
            fact.openRequestEventId,
            fact.results.some((result) => result.placeholder),
          ]),
      ),
      sorted(
        inspection.awaitingAuthorization.map((item) => [
          item.call.id,
          item.turnId,
          item.requestEventId,
          item.hasPlaceholder,
        ]),
      ),
      label,
    );
    assert.deepEqual(
      sorted(
        facts
          .filter((fact) => fact.status === "denied" && fact.result === null)
          .map((fact) => [
            fact.callId,
            fact.decisions.find((entry) => entry.decision === "deny")?.eventId,
          ]),
      ),
      sorted(
        inspection.deniedWithoutResult.map((item) => [
          item.call.id,
          item.decisionEventId,
        ]),
      ),
      label,
    );

    // Every invocation of every call is unresolved for the pairing exactly
    // when crash repair lists it, and a call is unresolved exactly when one
    // of its invocations is.
    const unresolved = new Set(
      inspection.unresolved.map((entry) => entry.invocation.invocationId),
    );
    for (const fact of facts) {
      if (fact.invocations.length > 1) multiple += 1;
      for (const entry of fact.invocations) {
        assert.equal(
          UNRESOLVED.includes(entry.status),
          unresolved.has(entry.invocationId),
          `${label}: invocation ${entry.invocationId}`,
        );
      }
      assert.equal(
        UNRESOLVED.includes(fact.status),
        fact.invocations.some((entry) => unresolved.has(entry.invocationId)),
        `${label}: call ${fact.callId} is ${fact.status}`,
      );
      // The invocation the status describes is one crash repair lists.
      if (UNRESOLVED.includes(fact.status) && fact.started !== null) {
        assert.ok(
          unresolved.has(fact.started.invocation.invocationId),
          `${label}: started`,
        );
      }
    }
  }
  // The generator does produce the case under test.
  assert.ok(multiple > 100, `${multiple} calls with several invocations`);
});

test("every event id in the facts has its journal sequence beside it", async () => {
  // The kitchen sink uses every loop option; a second journal has calls of
  // one turn that finish in the reverse of the order they were issued.
  const sink = await kitchenSink();
  const h = await harness("sequences");
  const release: Array<() => void> = [];
  const outcome = h.run(
    [
      {
        toolCalls: [
          { id: "slow", name: "alpha" },
          { id: "fast", name: "alpha" },
        ],
      },
      "done",
    ],
    {
      actions: {
        async execute(invocation) {
          if (invocation.call.id === "slow") {
            await new Promise<void>((resolve) => release.push(resolve));
          } else {
            setTimeout(() => release.forEach((resolve) => resolve()), 5);
          }
          return {
            invocationId: invocation.invocationId,
            status: "succeeded",
            content: [{ type: "text", text: "ran" }],
          };
        },
      },
    },
  );
  assert.deepEqual(await outcome, { status: "completed", turns: 2 });

  let checked = 0;
  for (const events of [sink.events, sink.childEvents, await h.events()]) {
    const sequenceOf = new Map(
      events.map((event) => [event.id, event.sequence]),
    );
    const pair = (eventId: string | null, sequence: number | null) => {
      assert.equal(sequence, eventId === null ? null : sequenceOf.get(eventId));
      if (eventId !== null) checked += 1;
    };
    for (const fact of projectToolCalls(events)) {
      pair(fact.messageEventId, fact.messageSequence);
      pair(fact.openRequestEventId, fact.openRequestSequence);
      for (const decision of fact.decisions) {
        pair(decision.eventId, decision.sequence);
      }
      for (const request of fact.requests) {
        pair(request.eventId, request.sequence);
        assert.equal(
          request.decisionSequence,
          request.decisionEventId === undefined
            ? undefined
            : sequenceOf.get(request.decisionEventId),
        );
      }
      for (const result of fact.results) pair(result.eventId, result.sequence);
      const starts = [fact.started, ...fact.invocations.map((i) => i.started)];
      for (const started of starts) {
        if (started !== null) pair(started.eventId, started.sequence);
      }
      for (const completion of [
        ...fact.completions,
        ...fact.invocations.flatMap((invocation) => invocation.completions),
      ]) {
        pair(completion.eventId, completion.sequence);
      }
    }
  }
  assert.ok(checked > 40, `only ${checked} event ids were checked`);

  // The facts come in the order the calls were issued. The sequences give
  // the order their receipts were journaled without reading the events.
  const facts = projectToolCalls(await h.events());
  assert.deepEqual(
    facts.map((fact) => fact.callId),
    ["slow", "fast"],
  );
  assert.deepEqual(
    [...facts]
      .sort(
        (left, right) =>
          left.completions.at(-1)!.sequence -
          right.completions.at(-1)!.sequence,
      )
      .map((fact) => fact.callId),
    ["fast", "slow"],
  );
  // A request names the decision it follows, with that decision's sequence.
  const held = projectToolCalls(sink.events).flatMap((fact) => fact.requests);
  assert.ok(held.length > 0);
  for (const request of held) {
    assert.equal(typeof request.decisionSequence, "number");
    assert.ok(request.decisionSequence! < request.sequence);
  }
});

test("projectToolCalls is pure: it changes nothing and repeats itself", async () => {
  assert.deepEqual(projectToolCalls([]), []);
  const { events, childEvents } = await kitchenSink();
  const before = canonicalJson(events);
  const first = projectToolCalls(events);
  const second = projectToolCalls(events);
  assert.equal(canonicalJson(events), before);
  assert.deepEqual(first, second);
  assert.notEqual(first, second);
  // A session with no tool call has no entry, whatever else it holds.
  assert.deepEqual(projectToolCalls(childEvents), []);
  // Events that are not shaped like the loop's are skipped, not thrown on.
  const odd = [
    { ...events[0]!, type: "message.appended", data: { message: null } },
    { ...events[0]!, type: "authorization.decided", data: { callId: 7 } },
    { ...events[0]!, type: "action.started", data: {} },
    { ...events[0]!, type: "action.completed", data: { invocation: "x" } },
  ] as JournalEvent[];
  assert.deepEqual(projectToolCalls(odd), []);
});
