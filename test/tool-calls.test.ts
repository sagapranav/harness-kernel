import assert from "node:assert/strict";
import test from "node:test";
import {
  MemoryJournalStore,
  canonicalJson,
  inspectActionState,
  messageEvent,
  projectToolCalls,
  runAgentLoop,
  type ActionExecutor,
  type AgentLoopOptions,
  type ImmutableRunConfig,
  type JournalEvent,
  type ToolCallFacts,
} from "../src/index.js";
import {
  fixedRuntime,
  scriptedModel,
  userMessage,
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
      decisionEventId: held.decisions[0]!.eventId,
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
    messageId: "tool-1",
    block: facts[0]!.result!.block,
    status: null,
    invocationId: null,
    placeholder: false,
  });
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
