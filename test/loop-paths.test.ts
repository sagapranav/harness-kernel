import assert from "node:assert/strict";
import test from "node:test";
import {
  EVENT_TYPES,
  MemoryJournalStore,
  foldProjection,
  measureBudgetUsage,
  messageEvent,
  projectContext,
  runAgentLoop,
  telemetryProjection,
  toAnthropicInput,
  toOpenAIChatInput,
  toOpenAIInput,
  userMessage,
  type ActionExecutor,
  type AgentLoopOptions,
  type CanonicalMessage,
  type ImmutableRunConfig,
  type JournalEvent,
  type ModelInvoker,
} from "../src/index.js";
import {
  fixedRuntime,
  scriptedModel,
  type ScriptedReplyInput,
} from "../src/testing.js";
import { kitchenSink } from "./support/kitchen-sink.js";

// Paths of the loop that were implemented and had no test: cancellation by
// the abort signal, the `content_filter` and `aborted` stop reasons, and
// four crash windows. Each test pins what the loop does; a test whose name
// begins "known limitation" pins something a host would rather were
// otherwise, so that changing it is a decision and not an accident.

const NOW = "2026-01-01T00:00:00.000Z";

const config: ImmutableRunConfig = {
  id: "paths-config",
  version: 1,
  createdAt: NOW,
  provider: { provider: "test", model: "test-model" },
  tools: [{ name: "alpha", description: "a", inputSchema: { type: "object" } }],
};

async function harness(sessionId = "paths") {
  const runtime = fixedRuntime();
  const journal = new MemoryJournalStore(runtime);
  await journal.append(sessionId, userMessage("begin", { runtime }));
  const executed: string[] = [];
  const actions: ActionExecutor = {
    async execute(invocation) {
      executed.push(invocation.call.id);
      return {
        invocationId: invocation.invocationId,
        status: "succeeded",
        content: [{ type: "text", text: `ran ${invocation.call.id}` }],
      };
    },
  };
  const run = (
    script: ScriptedReplyInput[] | ModelInvoker,
    extra: Partial<AgentLoopOptions> = {},
  ) => {
    const model = Array.isArray(script)
      ? scriptedModel(script, { runtime })
      : script;
    return runAgentLoop({
      sessionId,
      config,
      journal,
      model,
      actions,
      runtime,
      ...extra,
    });
  };
  const events = () => journal.read(sessionId);
  const types = async (from = 0) =>
    (await events()).slice(from).map((event) => event.type);
  return { runtime, journal, sessionId, executed, run, events, types };
}

const aborted = (): AbortSignal => {
  const controller = new AbortController();
  controller.abort();
  return controller.signal;
};

const outcomes = (events: JournalEvent[]) =>
  events
    .filter((event) => event.type === EVENT_TYPES.runCompleted)
    .map((event) => (event.data as { outcome: unknown }).outcome);

/** An assistant message as a crashed run left it, in turn `turn-crashed`. */
function crashedAssistant(content: unknown[], id = "assistant-crashed") {
  return messageEvent(
    {
      id,
      role: "assistant",
      createdAt: NOW,
      content: content as never,
    },
    "turn-crashed",
  );
}

test("a run that starts aborted ends cancelled before any model call", async () => {
  const h = await harness();
  const model = scriptedModel(["never asked"], { runtime: h.runtime });
  const outcome = await h.run(model, { signal: aborted() });
  assert.deepEqual(outcome, { status: "cancelled", turns: 0 });
  assert.equal(model.seen.length, 0);
  assert.deepEqual(await h.types(), ["message.appended", "run.completed"]);
  assert.deepEqual(outcomes(await h.events()), [
    { status: "cancelled", turns: 0 },
  ]);
  // The cut-off options change nothing when there is no cut-off turn.
  const again = await h.run(model, {
    signal: aborted(),
    recoverMalformedToolCalls: true,
    continueAfterOutputLimit: true,
  });
  assert.deepEqual(again, { status: "cancelled", turns: 0 });
  assert.deepEqual(await h.types(2), ["run.completed"]);
  // Nothing sticks: the same session runs normally without the signal.
  assert.deepEqual(await h.run(["done"]), { status: "completed", turns: 1 });
});

test("with maxTurns unset a loop call has no turn limit and runs past 100 turns", async () => {
  const h = await harness();
  // 149 turns with a tool call each, then the answer.
  const model = scriptedModel(
    [
      ...Array.from({ length: 149 }, (_unused, turn) => ({
        toolCalls: [{ id: `call-${turn}`, name: "alpha" }],
      })),
      "done at last",
    ],
    { runtime: h.runtime, recordSeen: false },
  );
  assert.deepEqual(await h.run(model), { status: "completed", turns: 150 });
  assert.equal(h.executed.length, 149);
  const types = await h.types();
  assert.equal(
    types.filter((type) => type === "model.call.started").length,
    150,
  );
  assert.deepEqual(outcomes(await h.events()), [
    { status: "completed", turns: 150 },
  ]);
});

test("maxTurns set ends the loop call limited at that turn, with the events it always wrote", async () => {
  const endless = (runtime: ReturnType<typeof fixedRuntime>) =>
    scriptedModel(
      (_request, call) => ({
        toolCalls: [{ id: `call-${call}`, name: "alpha" }],
      }),
      { runtime, recordSeen: false },
    );
  // The value that used to be the default.
  const hundred = await harness("limit-100");
  assert.deepEqual(
    await hundred.run(endless(hundred.runtime), { maxTurns: 100 }),
    { status: "limited", turns: 100, limit: 100 },
  );
  assert.equal(hundred.executed.length, 100);
  // The hundredth turn is settled, then the outcome: no model call follows.
  assert.deepEqual((await hundred.types()).slice(-6), [
    "model.call.completed",
    "message.appended",
    "action.started",
    "action.completed",
    "message.appended",
    "run.completed",
  ]);
  assert.deepEqual(outcomes(await hundred.events()), [
    { status: "limited", turns: 100, limit: 100 },
  ]);
  // With a budget configured the outcome names the bound.
  const named = await harness("limit-kind");
  assert.deepEqual(
    await named.run(endless(named.runtime), {
      maxTurns: 2,
      budget: { maxModelCalls: 50 },
    }),
    { status: "limited", turns: 2, limit: 2, kind: "turns" },
  );
  // 0 makes no model call.
  const none = await harness("limit-0");
  assert.deepEqual(await none.run(endless(none.runtime), { maxTurns: 0 }), {
    status: "limited",
    turns: 0,
    limit: 0,
  });
  assert.deepEqual(await none.types(), ["message.appended", "run.completed"]);
  // The option is still validated.
  for (const maxTurns of [-1, 1.5, Number.POSITIVE_INFINITY, Number.NaN]) {
    await assert.rejects(
      none.run(endless(none.runtime), { maxTurns }),
      /maxTurns must be a non-negative safe integer/,
    );
  }
});

test("a run that starts aborted leaves a call that never started for the next run", async () => {
  // Repair of what an earlier run left comes before the first turn
  // boundary. It still does not start a side effect, or ask the gate, for a
  // host that has already said stop.
  const h = await harness();
  await h.journal.append(
    h.sessionId,
    crashedAssistant([
      { type: "tool_call", id: "call-left", name: "alpha", input: {} },
    ]),
  );
  const asked: string[] = [];
  const gate: AgentLoopOptions["authorizeAction"] = async ({ call }) => {
    asked.push(call.id);
    return { decision: "allow" };
  };
  for (const extra of [{}, { authorizeAction: gate }]) {
    const before = (await h.events()).length;
    assert.deepEqual(await h.run([], { signal: aborted(), ...extra }), {
      status: "cancelled",
      turns: 0,
    });
    assert.deepEqual(await h.types(before), ["run.completed"]);
  }
  assert.deepEqual(h.executed, []);
  assert.deepEqual(asked, []);

  // The call is still there: the next run without the signal executes it.
  const before = (await h.events()).length;
  assert.deepEqual(await h.run(["done"], { authorizeAction: gate }), {
    status: "completed",
    turns: 1,
  });
  assert.deepEqual(asked, ["call-left"]);
  assert.deepEqual(h.executed, ["call-left"]);
  assert.deepEqual(await h.types(before), [
    "authorization.decided",
    "action.started",
    "action.completed",
    "message.appended",
    "model.call.started",
    "model.call.completed",
    "message.appended",
    "run.completed",
  ]);
});

test("an abort that arrives during repair stops it before the next call starts", async () => {
  const h = await harness();
  await h.journal.append(
    h.sessionId,
    crashedAssistant([
      { type: "tool_call", id: "call-one", name: "alpha", input: {} },
      { type: "tool_call", id: "call-two", name: "alpha", input: {} },
    ]),
  );
  const controller = new AbortController();
  const ran: string[] = [];
  const actions: ActionExecutor = {
    async execute(invocation) {
      ran.push(invocation.call.id);
      controller.abort();
      return {
        invocationId: invocation.invocationId,
        status: "succeeded",
        content: [{ type: "text", text: "ran" }],
      };
    },
  };
  const outcome = await h.run([], { signal: controller.signal, actions });
  assert.deepEqual(outcome, { status: "cancelled", turns: 0 });
  // The call under way was completed and answered; the second never began.
  assert.deepEqual(ran, ["call-one"]);
  assert.deepEqual(await h.types(2), [
    "action.started",
    "action.completed",
    "message.appended",
    "run.completed",
  ]);
  // The next run executes only the call that was left.
  assert.deepEqual(await h.run(["done"], { actions }), {
    status: "completed",
    turns: 1,
  });
  assert.deepEqual(ran, ["call-one", "call-two"]);
});

test("a run that starts aborted still writes the repairs that run nothing", async () => {
  // A receipt whose result message was lost, and a call the gate had
  // already denied: both only need their result written.
  const h = await harness();
  await h.journal.append(
    h.sessionId,
    crashedAssistant([
      { type: "tool_call", id: "call-done", name: "alpha", input: {} },
    ]),
  );
  const invocation = {
    invocationId: "inv-done",
    sessionId: h.sessionId,
    turnId: "turn-crashed",
    call: { type: "tool_call", id: "call-done", name: "alpha", input: {} },
  };
  await h.journal.append(h.sessionId, {
    category: "trace",
    type: EVENT_TYPES.actionStarted,
    turnId: "turn-crashed",
    data: { invocation },
  });
  await h.journal.append(h.sessionId, {
    category: "trace",
    type: EVENT_TYPES.actionCompleted,
    turnId: "turn-crashed",
    data: {
      invocation,
      receipt: {
        invocationId: "inv-done",
        status: "succeeded",
        content: [{ type: "text", text: "ran before the crash" }],
      },
    },
  });
  const before = (await h.events()).length;
  assert.deepEqual(await h.run([], { signal: aborted() }), {
    status: "cancelled",
    turns: 0,
  });
  assert.deepEqual(h.executed, []);
  assert.deepEqual(await h.types(before), [
    "message.appended",
    "run.completed",
  ]);
});

test("a run that starts aborted still settles a cut-off turn when the options are set", async () => {
  // An answer cut off at the output limit, left by a run without the option.
  const h = await harness();
  const first = await h.run([{ text: "a long answer", stopReason: "length" }]);
  assert.equal(first.status, "checkpointed");
  const before = (await h.events()).length;

  // Without the option an aborted run only records the cancellation.
  assert.deepEqual(await h.run([], { signal: aborted() }), {
    status: "cancelled",
    turns: 0,
  });
  assert.deepEqual(await h.types(before), ["run.completed"]);

  // With it, the continuation request is journaled first, then the
  // cancellation: the settlement is part of repair, not of a turn.
  const mid = (await h.events()).length;
  const model = scriptedModel(["never asked"], { runtime: h.runtime });
  assert.deepEqual(
    await h.run(model, { signal: aborted(), continueAfterOutputLimit: true }),
    { status: "cancelled", turns: 0 },
  );
  assert.equal(model.seen.length, 0);
  const added = (await h.events()).slice(mid);
  assert.deepEqual(
    added.map((event) => event.type),
    ["message.appended", "run.completed"],
  );
  const continuation = (
    added[0]!.data as {
      message: { role: string; metadata?: { status?: string } };
    }
  ).message;
  assert.equal(continuation.role, "user");
  assert.equal(continuation.metadata?.status, "output_limit_continuation");
  // The next run does not ask for the continuation a second time.
  const last = (await h.events()).length;
  assert.deepEqual(
    await h.run(["the rest"], { continueAfterOutputLimit: true }),
    { status: "completed", turns: 1 },
  );
  assert.deepEqual(await h.types(last), [
    "model.call.started",
    "model.call.completed",
    "message.appended",
    "run.completed",
  ]);
});

test("a run that starts aborted answers a malformed call left by a crash, without running it", async () => {
  const h = await harness();
  await h.journal.append(
    h.sessionId,
    crashedAssistant([
      {
        type: "tool_call",
        id: "call-cut",
        name: "alpha",
        input: { raw: '{"a":' },
        inputParseError: "Unexpected end of JSON input",
      },
    ]),
  );
  const outcome = await h.run([], {
    signal: aborted(),
    recoverMalformedToolCalls: true,
  });
  assert.deepEqual(outcome, { status: "cancelled", turns: 0 });
  assert.deepEqual(h.executed, []);
  const added = (await h.events()).slice(2);
  assert.deepEqual(
    added.map((event) => event.type),
    ["message.appended", "run.completed"],
  );
  assert.equal(
    (added[0]!.data as { message: { metadata: { status: string } } }).message
      .metadata.status,
    "malformed_call",
  );
});

test("a run that starts aborted calls no host function during repair and leaves that repair for the next run", async () => {
  // 1. An action that started and has no receipt: `reconcileAction` is the
  // host's own lookup, so it is not asked.
  const pending = await harness("aborted-reconcile");
  await pending.journal.append(
    pending.sessionId,
    crashedAssistant([
      { type: "tool_call", id: "call-open", name: "alpha", input: {} },
    ]),
  );
  const invocation = {
    invocationId: "inv-open",
    sessionId: pending.sessionId,
    turnId: "turn-crashed",
    call: { type: "tool_call", id: "call-open", name: "alpha", input: {} },
  };
  await pending.journal.append(pending.sessionId, {
    category: "trace",
    type: EVENT_TYPES.actionStarted,
    turnId: "turn-crashed",
    data: { invocation },
  });
  let reconciled = 0;
  const reconcileAction: AgentLoopOptions["reconcileAction"] = async (item) => {
    reconciled += 1;
    return {
      invocationId: item.invocation.invocationId,
      status: "succeeded",
      content: [{ type: "text", text: "it had happened" }],
    };
  };
  let before = (await pending.events()).length;
  assert.deepEqual(
    await pending.run([], { signal: aborted(), reconcileAction }),
    { status: "cancelled", turns: 0 },
  );
  assert.equal(reconciled, 0);
  assert.deepEqual(await pending.types(before), ["run.completed"]);
  // The next run reconciles it.
  assert.deepEqual(await pending.run(["done"], { reconcileAction }), {
    status: "completed",
    turns: 1,
  });
  assert.equal(reconciled, 1);
  // Without the option nobody is asked, and the outcome is the checkpoint
  // it always was.
  const unasked = await harness("aborted-no-reconcile");
  await unasked.journal.append(
    unasked.sessionId,
    crashedAssistant([
      { type: "tool_call", id: "call-open", name: "alpha", input: {} },
    ]),
  );
  await unasked.journal.append(unasked.sessionId, {
    category: "trace",
    type: EVENT_TYPES.actionStarted,
    turnId: "turn-crashed",
    data: { invocation: { ...invocation, sessionId: unasked.sessionId } },
  });
  assert.equal(
    (await unasked.run([], { signal: aborted() })).status,
    "checkpointed",
  );

  // 2. A malformed call left by a crash, with a function for its wording.
  const cut = await harness("aborted-wording");
  await cut.journal.append(
    cut.sessionId,
    crashedAssistant([
      {
        type: "tool_call",
        id: "call-cut",
        name: "alpha",
        input: { raw: '{"a":' },
        inputParseError: "Unexpected end of JSON input",
      },
    ]),
  );
  let worded = 0;
  const recoverMalformedToolCalls = {
    message: () => {
      worded += 1;
      return "send it again";
    },
  };
  before = (await cut.events()).length;
  assert.deepEqual(
    await cut.run([], { signal: aborted(), recoverMalformedToolCalls }),
    { status: "cancelled", turns: 0 },
  );
  assert.equal(worded, 0);
  assert.deepEqual(await cut.types(before), ["run.completed"]);
  assert.deepEqual(await cut.run(["done"], { recoverMalformedToolCalls }), {
    status: "completed",
    turns: 1,
  });
  assert.equal(worded, 1);
  assert.deepEqual(cut.executed, []);

  // 3. An answer cut off at the output limit, with a function for the
  // request that continues it.
  const long = await harness("aborted-continuation");
  await long.run([{ text: "a long answer", stopReason: "length" }]);
  let asked = 0;
  const continueAfterOutputLimit = {
    message: () => {
      asked += 1;
      return "go on";
    },
  };
  before = (await long.events()).length;
  assert.deepEqual(
    await long.run([], { signal: aborted(), continueAfterOutputLimit }),
    { status: "cancelled", turns: 0 },
  );
  assert.equal(asked, 0);
  assert.deepEqual(await long.types(before), ["run.completed"]);
  assert.deepEqual(await long.run(["the rest"], { continueAfterOutputLimit }), {
    status: "completed",
    turns: 1,
  });
  assert.equal(asked, 1);
});

test("a run that starts aborted leaves a journaled denial after the first executable call for the next run", async () => {
  // Repair settles the calls of a turn in source order and stops at the
  // first one that needs the executor. What stands after it waits.
  const h = await harness();
  await h.journal.append(
    h.sessionId,
    crashedAssistant([
      { type: "tool_call", id: "call-run", name: "alpha", input: {} },
      { type: "tool_call", id: "call-denied", name: "alpha", input: {} },
    ]),
  );
  await h.journal.append(h.sessionId, {
    category: "control",
    type: EVENT_TYPES.authorizationDecided,
    turnId: "turn-crashed",
    data: { callId: "call-denied", decision: "deny", reason: "not allowed" },
  });
  const before = (await h.events()).length;
  assert.deepEqual(await h.run([], { signal: aborted() }), {
    status: "cancelled",
    turns: 0,
  });
  assert.deepEqual(await h.types(before), ["run.completed"]);
  assert.deepEqual(await h.run(["done"]), { status: "completed", turns: 1 });
  assert.deepEqual(h.executed, ["call-run"]);
  const statuses = (await h.events()).slice(before).flatMap((event) => {
    const message = (event.data as { message?: CanonicalMessage }).message;
    return message?.role === "tool" ? [message.metadata?.status] : [];
  });
  assert.deepEqual(statuses, ["succeeded", "denied"]);
});

test("an abort during a tool turn lets the turn finish and cancels at the next boundary", async () => {
  const h = await harness();
  const controller = new AbortController();
  const model = scriptedModel(
    [{ toolCalls: [{ id: "call-a", name: "alpha" }] }, "never asked"],
    { runtime: h.runtime },
  );
  const outcome = await h.run(model, {
    signal: controller.signal,
    actions: {
      async execute(invocation, signal) {
        assert.equal(signal, controller.signal);
        controller.abort();
        return {
          invocationId: invocation.invocationId,
          status: "succeeded",
          content: [{ type: "text", text: "ran" }],
        };
      },
    },
  });
  assert.deepEqual(outcome, { status: "cancelled", turns: 1 });
  assert.equal(model.seen.length, 1);
  // The call has its receipt and its result: the transcript is whole.
  assert.deepEqual(await h.types(1), [
    "model.call.started",
    "model.call.completed",
    "message.appended",
    "action.started",
    "action.completed",
    "message.appended",
    "run.completed",
  ]);
});

test("known limitation: a model call that throws because of the abort ends the run failed, not cancelled", async () => {
  // Not the classification a host wants for the most common abort, and
  // pinned so that a change to it is deliberate. The loop does not turn a
  // throw into a cancellation: it journals the failed call and, because
  // the signal is aborted, does not consult the retry hook. The supported
  // way to get `cancelled` is an invoker that returns a response whose stop
  // reason is `aborted`, which the stop-reason test below covers.
  const h = await harness();
  const controller = new AbortController();
  let retries = 0;
  let passed: AbortSignal | undefined;
  const model: ModelInvoker = {
    async invoke(_request, signal) {
      passed = signal;
      controller.abort();
      throw new Error("This operation was aborted");
    },
  };
  const outcome = await h.run(model, {
    signal: controller.signal,
    modelRetryDelayMs: () => {
      retries += 1;
      return 0;
    },
  });
  assert.equal(passed, controller.signal);
  assert.deepEqual(outcome, {
    status: "failed",
    turns: 1,
    error: "This operation was aborted",
  });
  assert.equal(retries, 0);
  assert.deepEqual(await h.types(1), [
    "model.call.started",
    "model.call.completed",
    "run.completed",
  ]);
});

test("an abort while waiting to retry a model call ends the run cancelled", async () => {
  const h = await harness();
  const controller = new AbortController();
  const model = scriptedModel([{ throws: "overloaded" }, "never asked"], {
    runtime: h.runtime,
  });
  const started = Date.now();
  const outcome = await h.run(model, {
    signal: controller.signal,
    modelRetryDelayMs: () => {
      // The abort arrives during the wait, which ends at once.
      setTimeout(() => controller.abort(), 5);
      return 60_000;
    },
  });
  assert.ok(Date.now() - started < 30_000);
  assert.deepEqual(outcome, { status: "cancelled", turns: 1 });
  assert.equal(model.seen.length, 1);
  assert.deepEqual(await h.types(1), [
    "model.call.started",
    "model.call.completed",
    "run.completed",
  ]);
});

test("the `aborted` and `content_filter` stop reasons end the run cancelled and failed", async () => {
  const h = await harness();
  const cancelled = await h.run([{ text: "partial", stopReason: "aborted" }]);
  assert.deepEqual(cancelled, { status: "cancelled", turns: 1 });
  // The partial message is journaled like any other.
  assert.deepEqual(await h.types(1), [
    "model.call.started",
    "model.call.completed",
    "message.appended",
    "run.completed",
  ]);

  await h.journal.append(
    h.sessionId,
    userMessage("again", { runtime: h.runtime }),
  );
  const refused = await h.run([{ stopReason: "content_filter" }]);
  assert.deepEqual(refused, {
    status: "failed",
    turns: 1,
    error: "provider refused or filtered the response",
  });
  const completed = (await h.events()).filter(
    (event) => event.type === EVENT_TYPES.modelCallCompleted,
  );
  assert.deepEqual(
    completed.map(
      (event) =>
        (event.data as { telemetry: { stopReason: string }; error?: string })
          .telemetry.stopReason,
    ),
    ["aborted", "content_filter"],
  );
  // Neither is a thrown call: the completions carry no `error`.
  assert.ok(completed.every((event) => !("error" in (event.data as object))));

  // The cut-off options do not touch either stop reason.
  await h.journal.append(
    h.sessionId,
    userMessage("and again", { runtime: h.runtime }),
  );
  assert.deepEqual(
    await h.run([{ text: "partial", stopReason: "content_filter" }], {
      continueAfterOutputLimit: true,
      recoverMalformedToolCalls: true,
    }),
    {
      status: "failed",
      turns: 1,
      error: "provider refused or filtered the response",
    },
  );
});

test("the model call a failed run ended on is the nearest model.call.completed before its outcome", async () => {
  // The three arrangements the `failed` outcome documents. The outcome
  // names no event, so this is how a reader finds the call.
  const tail = async (h: Awaited<ReturnType<typeof harness>>) =>
    (await h.events()).slice(-4).map((event) => ({
      type: event.type,
      error: (event.data as { error?: string }).error,
      stopReason: (event.data as { telemetry?: { stopReason?: string } })
        .telemetry?.stopReason,
    }));

  // The invocation threw and was not retried.
  const thrown = await harness("failed-thrown");
  const first = await thrown.run([{ throws: "socket closed" }]);
  assert.deepEqual(first, {
    status: "failed",
    turns: 1,
    error: "socket closed",
  });
  assert.deepEqual((await tail(thrown)).slice(-2), [
    {
      type: "model.call.completed",
      error: "socket closed",
      stopReason: "error",
    },
    { type: "run.completed", error: undefined, stopReason: undefined },
  ]);

  // The response was rejected.
  const rejected = await harness("failed-rejected");
  const second = await rejected.run([
    { toolCalls: [{ id: "c", name: "alpha", inputParseError: "bad" }] },
  ]);
  assert.equal(second.status, "failed");
  const problem = second.status === "failed" ? second.error : "";
  assert.deepEqual((await tail(rejected)).slice(-3), [
    { type: "model.call.completed", error: problem, stopReason: "error" },
    { type: "model.protocol.error", error: problem, stopReason: undefined },
    { type: "run.completed", error: undefined, stopReason: undefined },
  ]);

  // The response ended with a stop reason that fails the run.
  const filtered = await harness("failed-filtered");
  const third = await filtered.run([
    { text: "partial", stopReason: "content_filter" },
  ]);
  assert.deepEqual(third, {
    status: "failed",
    turns: 1,
    error: "provider refused or filtered the response",
  });
  assert.deepEqual((await tail(filtered)).slice(-3), [
    {
      type: "model.call.completed",
      error: undefined,
      stopReason: "content_filter",
    },
    { type: "message.appended", error: undefined, stopReason: undefined },
    { type: "run.completed", error: undefined, stopReason: undefined },
  ]);

  // A guard that failed is not a model call's failure: the nearest
  // completion has no error and an ordinary stop reason.
  const guarded = await harness("failed-guard");
  const fourth = await guarded.run(
    [{ toolCalls: [{ id: "c", name: "alpha" }] }],
    {
      authorizeAction: async () => {
        throw new Error("policy service down");
      },
    },
  );
  assert.equal(fourth.status, "failed");
  assert.match(
    fourth.status === "failed" ? fourth.error : "",
    /^authorizeAction failed for tool call c \(alpha\): policy service down$/,
  );
  assert.deepEqual((await tail(guarded)).slice(-3), [
    { type: "model.call.completed", error: undefined, stopReason: "tool_use" },
    { type: "message.appended", error: undefined, stopReason: undefined },
    { type: "run.completed", error: undefined, stopReason: undefined },
  ]);
});

test("a reply with no content leaves a session that every encoder can still send", async () => {
  // What an invoker returns for a call aborted before any output, and what
  // some providers return for an `end` with nothing in it.
  const h = await harness();
  assert.deepEqual(await h.run([{ content: [], stopReason: "aborted" }]), {
    status: "cancelled",
    turns: 1,
  });
  await h.journal.append(
    h.sessionId,
    userMessage("again", { runtime: h.runtime }),
  );
  assert.deepEqual(
    await h.run([
      { toolCalls: [{ id: "call-a", name: "alpha" }] },
      { content: [], stopReason: "end" },
    ]),
    { status: "completed", turns: 2 },
  );
  await h.journal.append(
    h.sessionId,
    userMessage("and again", { runtime: h.runtime }),
  );
  // The journal and the projection keep both empty messages as they came.
  const context = projectContext(h.sessionId, await h.events());
  assert.deepEqual(
    context.messages.map((message) => [message.role, message.content.length]),
    [
      ["user", 1],
      ["assistant", 0],
      ["user", 1],
      ["assistant", 1],
      ["tool", 1],
      ["assistant", 0],
      ["user", 1],
    ],
  );
  // The next model call's context encodes for all three providers, with no
  // empty assistant message and the one tool result still after its call.
  let encoded = 0;
  const model: ModelInvoker = {
    async invoke(request) {
      const anthropic = toAnthropicInput(request.context.messages).messages;
      assert.deepEqual(
        anthropic.map((message) => message.role),
        ["user", "user", "assistant", "user", "user"],
      );
      const chat = toOpenAIChatInput(request.context.messages);
      assert.deepEqual(
        chat.map((message) => [message.role, message.content]),
        [
          ["user", "begin"],
          ["user", "again"],
          ["assistant", null],
          ["tool", "ran call-a"],
          ["user", "and again"],
        ],
      );
      const responses = toOpenAIInput(request.context.messages);
      assert.deepEqual(
        responses.map((item) => item.type),
        [
          "message",
          "message",
          "function_call",
          "function_call_output",
          "message",
        ],
      );
      encoded += 1;
      return scriptedModel(["done"], { runtime: h.runtime }).invoke(request);
    },
  };
  assert.deepEqual(await h.run(model), { status: "completed", turns: 1 });
  assert.equal(encoded, 1);
});

test("a lost outcome is replayed from an `aborted` or `content_filter` stop reason", async () => {
  for (const [stopReason, expected] of [
    ["aborted", { status: "cancelled", turns: 0 }],
    [
      "content_filter",
      {
        status: "failed",
        turns: 0,
        error: "provider refused or filtered the response",
      },
    ],
  ] as const) {
    const h = await harness(`replay-${stopReason}`);
    await h.run([{ text: "partial", stopReason }]);
    // Drop the run.completed, as a crash just before it would.
    const kept = (await h.events()).slice(0, -1);
    const journal = new MemoryJournalStore(h.runtime);
    for (const event of kept) {
      await journal.append(h.sessionId, {
        category: event.category,
        type: event.type,
        turnId: event.turnId,
        affectsContext: event.affectsContext,
        data: event.data,
      });
    }
    const model = scriptedModel(["never asked"], { runtime: h.runtime });
    const outcome = await runAgentLoop({
      sessionId: h.sessionId,
      config,
      journal,
      model,
      actions: { execute: async () => assert.fail("no action") },
      runtime: h.runtime,
    });
    assert.deepEqual(outcome, expected);
    assert.equal(model.seen.length, 0);
    assert.equal(
      (await journal.read(h.sessionId)).at(-1)!.type,
      "run.completed",
    );
  }
});

// ---------------------------------------------------------------------------
// Crash windows
// ---------------------------------------------------------------------------

test("crash after a failed model call was journaled: the next run calls the model again", async () => {
  const h = await harness();
  // model.call.started and a model.call.completed carrying `error`, and
  // then nothing: the process died before the retry or the outcome.
  await h.journal.append(h.sessionId, {
    category: "trace",
    type: EVENT_TYPES.modelCallStarted,
    turnId: "turn-crashed",
    data: {
      configId: config.id,
      configVersion: 1,
      provider: config.provider,
      contextThroughEventId: null,
    },
  });
  await h.journal.append(h.sessionId, {
    category: "trace",
    type: EVENT_TYPES.modelCallCompleted,
    turnId: "turn-crashed",
    data: {
      error: "connection reset",
      telemetry: {
        provider: "test",
        model: "test-model",
        latencyMs: 0,
        usage: { inputTokens: 0, outputTokens: 0 },
        stopReason: "error",
      },
    },
  });
  const model = scriptedModel(["recovered"], { runtime: h.runtime });
  const outcome = await h.run(model);
  // No marker and no replayed failure: the failed call is complete as it
  // stands, and the run simply goes on with a fresh call in a new turn.
  assert.deepEqual(outcome, { status: "completed", turns: 1 });
  assert.equal(model.seen.length, 1);
  const added = (await h.events()).slice(3);
  assert.deepEqual(
    added.map((event) => event.type),
    [
      "model.call.started",
      "model.call.completed",
      "message.appended",
      "run.completed",
    ],
  );
  assert.notEqual(added[0]!.turnId, "turn-crashed");
  // The same holds when the journaled failure was a rejected response whose
  // model.protocol.error was lost with the crash: it is not written later.
  assert.ok(
    (await h.events()).every(
      (event) =>
        event.type !== EVENT_TYPES.modelProtocolError &&
        event.type !== EVENT_TYPES.modelCallInterrupted,
    ),
  );
});

test("crash between budget.exceeded and run.completed: the stop is journaled again", async () => {
  const h = await harness();
  const budget = { maxModelCalls: 1 };
  assert.deepEqual(await h.run(["one"], { budget }), {
    status: "completed",
    turns: 1,
  });
  await h.journal.append(
    h.sessionId,
    userMessage("more", { runtime: h.runtime }),
  );
  const stopped = await h.run([], { budget });
  assert.equal(stopped.status, "limited");
  const whole = await h.events();
  assert.deepEqual(
    whole.slice(-2).map((event) => event.type),
    ["budget.exceeded", "run.completed"],
  );

  // The same journal with the final run.completed lost.
  const journal = new MemoryJournalStore(h.runtime);
  for (const event of whole.slice(0, -1)) {
    await journal.append(h.sessionId, {
      category: event.category,
      type: event.type,
      turnId: event.turnId,
      affectsContext: event.affectsContext,
      data: event.data,
    });
  }
  const model = scriptedModel(["never asked"], { runtime: h.runtime });
  const rerun = (extra: Partial<AgentLoopOptions>) =>
    runAgentLoop({
      sessionId: h.sessionId,
      config,
      journal,
      model,
      actions: { execute: async () => assert.fail("no action") },
      runtime: h.runtime,
      ...extra,
    });
  // Nothing is replayed from the orphaned budget.exceeded. The budget is
  // measured again, is still spent, and the stop is journaled a second
  // time, followed by the outcome.
  assert.deepEqual(await rerun({ budget }), stopped);
  assert.equal(model.seen.length, 0);
  const after = await journal.read(h.sessionId);
  assert.deepEqual(
    after.slice(-3).map((event) => event.type),
    ["budget.exceeded", "budget.exceeded", "run.completed"],
  );
  assert.deepEqual(after.at(-2)!.data, after.at(-3)!.data);
  // A run without the budget is not held by the orphaned event at all.
  assert.deepEqual(await rerun({}), { status: "completed", turns: 1 });
  assert.equal(model.seen.length, 1);
});

test("known limitation: a call left unstarted is still executed when the budget is already spent", async () => {
  // A bound stops model calls, not the work a model call already asked
  // for. Repair finishes the turn the model issued before the first
  // boundary where the budget is read, so even the bound on actions does
  // not hold back a call that was left unstarted. Pinned so that a change
  // to it is deliberate: holding the call back would change what hosts
  // with `maxActions` see today.
  const h = await harness();
  const budget = { maxActions: 1 };
  const first = await h.run(
    [{ toolCalls: [{ id: "call-first", name: "alpha" }] }, "never asked"],
    { budget },
  );
  assert.equal(first.status, "limited");
  assert.deepEqual(h.executed, ["call-first"]);
  await h.journal.append(
    h.sessionId,
    crashedAssistant([
      { type: "tool_call", id: "call-left", name: "alpha", input: {} },
    ]),
  );
  const before = (await h.events()).length;
  const model = scriptedModel(["never asked"], { runtime: h.runtime });
  const outcome = await h.run(model, { budget });
  assert.deepEqual(h.executed, ["call-first", "call-left"]);
  assert.equal(model.seen.length, 0);
  assert.deepEqual(await h.types(before), [
    "action.started",
    "action.completed",
    "message.appended",
    "budget.exceeded",
    "run.completed",
  ]);
  // The stop that follows counts the action repair ran: two against a
  // bound of one.
  const exceeded = (await h.events()).at(-2)!.data as {
    kind: string;
    limit: number;
    measured: number;
  };
  assert.deepEqual(
    [exceeded.kind, exceeded.limit, exceeded.measured],
    ["actions", 1, 2],
  );
  assert.deepEqual(outcome, {
    status: "limited",
    turns: 0,
    limit: 1,
    kind: "actions",
  });
});

const CUT_AND_OK_TURN = {
  toolCalls: [
    {
      id: "call-cut",
      name: "alpha",
      input: { raw: '{"a":' },
      inputParseError: "Unexpected end of JSON input",
    },
    { id: "call-ok", name: "alpha" },
  ],
  stopReason: "length" as const,
};

const statusesOf = (events: JournalEvent[]) =>
  events
    .filter((event) => event.type === "message.appended")
    .map(
      (event) =>
        (event.data as { message: { metadata?: { status?: string } } }).message
          .metadata?.status,
    );

test("a gate that throws on a turn with a malformed call answers the malformed call and leaves the other for repair", async () => {
  const h = await harness();
  let gateWorks = false;
  const gate: AgentLoopOptions["authorizeAction"] = async () => {
    if (!gateWorks) throw new Error("policy service down");
    return { decision: "allow" };
  };
  const failed = await h.run([CUT_AND_OK_TURN], {
    authorizeAction: gate,
    recoverMalformedToolCalls: true,
  });
  assert.equal(failed.status, "failed");
  assert.match(
    failed.status === "failed" ? failed.error : "",
    /policy service down/,
  );
  // Nothing ran. The malformed call, whose result needs no gate, has it;
  // the call the gate could not decide has none and never started.
  assert.deepEqual(h.executed, []);
  assert.deepEqual(await h.types(1), [
    "model.call.started",
    "model.call.completed",
    "message.appended",
    "message.appended",
    "run.completed",
  ]);
  assert.deepEqual(statusesOf((await h.events()).slice(1)), [
    undefined,
    "malformed_call",
  ]);

  // While the gate keeps failing, so does every run, before any model call.
  const before = (await h.events()).length;
  const model = scriptedModel(["done"], { runtime: h.runtime });
  const again = await h.run(model, {
    authorizeAction: gate,
    recoverMalformedToolCalls: true,
  });
  assert.equal(again.status, "failed");
  assert.equal(again.turns, 0);
  assert.equal(model.seen.length, 0);
  assert.deepEqual(await h.types(before), ["run.completed"]);

  // Once it answers, repair runs the call that was left and the run goes on.
  gateWorks = true;
  const mid = (await h.events()).length;
  const outcome = await h.run(model, {
    authorizeAction: gate,
    recoverMalformedToolCalls: true,
  });
  assert.deepEqual(outcome, { status: "completed", turns: 1 });
  assert.deepEqual(h.executed, ["call-ok"]);
  const repaired = (await h.events()).slice(mid);
  assert.deepEqual(
    repaired.map((event) => event.type),
    [
      "authorization.decided",
      "action.started",
      "action.completed",
      "message.appended",
      "model.call.started",
      "model.call.completed",
      "message.appended",
      "run.completed",
    ],
  );
  assert.deepEqual(statusesOf(repaired), ["succeeded", undefined]);
});

test("a malformed call that a failed or cancelled run answered is not executed by a run without the option", async () => {
  // The gate failed on the turn: the next run drops the option.
  const failing = await harness("after-gate-failure");
  await failing.run([CUT_AND_OK_TURN], {
    authorizeAction: async () => {
      throw new Error("policy service down");
    },
    recoverMalformedToolCalls: true,
  });
  assert.deepEqual(await failing.run(["done"]), {
    status: "completed",
    turns: 1,
  });
  assert.deepEqual(failing.executed, ["call-ok"]);

  // A crash left the turn with no result at all, and the run that finds it
  // starts aborted: it answers the malformed call and leaves the other.
  const stopped = await harness("after-abort");
  await stopped.journal.append(
    stopped.sessionId,
    crashedAssistant([
      { type: "tool_call", id: "call-ok", name: "alpha", input: {} },
      {
        type: "tool_call",
        id: "call-cut",
        name: "alpha",
        input: { raw: '{"a":' },
        inputParseError: "Unexpected end of JSON input",
      },
    ]),
  );
  assert.deepEqual(
    await stopped.run([], {
      signal: aborted(),
      recoverMalformedToolCalls: true,
    }),
    { status: "cancelled", turns: 0 },
  );
  assert.deepEqual(stopped.executed, []);
  assert.deepEqual(statusesOf((await stopped.events()).slice(2)), [
    "malformed_call",
  ]);
  assert.deepEqual(await stopped.run(["done"]), {
    status: "completed",
    turns: 1,
  });
  assert.deepEqual(stopped.executed, ["call-ok"]);
});

test("a malformed call left by a crash is not executed by a run without recoverMalformedToolCalls", async () => {
  // Only a crash (or a thrown journal error) between the assistant message
  // and its results leaves a malformed call unanswered. A run without the
  // option does not execute it with whatever input the normalizer kept: it
  // ends as the live loop ends on a response that carries such a call.
  const h = await harness();
  await h.journal.append(
    h.sessionId,
    crashedAssistant([
      { type: "tool_call", id: "call-ok", name: "alpha", input: {} },
      {
        type: "tool_call",
        id: "call-cut",
        name: "alpha",
        input: { raw: '{"a":' },
        inputParseError: "Unexpected end of JSON input",
      },
    ]),
  );
  let gateAsked = 0;
  assert.deepEqual(
    await h.run(["done"], {
      authorizeAction: async () => {
        gateAsked += 1;
        return { decision: "allow" };
      },
    }),
    {
      status: "failed",
      turns: 0,
      error:
        "tool call call-cut has invalid JSON arguments: Unexpected end of JSON input",
    },
  );
  // Nothing of the turn ran and the gate was not asked.
  assert.deepEqual(h.executed, []);
  assert.equal(gateAsked, 0);
  assert.deepEqual((await h.types()).slice(-2), [
    "message.appended",
    "run.completed",
  ]);
  // A run with the option answers it and runs the other call.
  assert.deepEqual(await h.run(["done"], { recoverMalformedToolCalls: true }), {
    status: "completed",
    turns: 1,
  });
  assert.deepEqual(h.executed, ["call-ok"]);
});

// ---------------------------------------------------------------------------
// Telemetry
// ---------------------------------------------------------------------------

test("telemetry counts an action once, however many receipts it has", async () => {
  const h = await harness();
  const telemetry = async () =>
    foldProjection(h.sessionId, await h.events(), telemetryProjection).state;
  // One action that ends `pending`, and one that fails.
  const first = await h.run(
    [
      {
        toolCalls: [
          { id: "call-slow", name: "alpha" },
          { id: "call-bad", name: "alpha" },
        ],
      },
    ],
    {
      actions: {
        async execute(invocation) {
          return {
            invocationId: invocation.invocationId,
            status: invocation.call.id === "call-slow" ? "pending" : "failed",
            content: [{ type: "text", text: "..." }],
          };
        },
      },
    },
  );
  assert.equal(first.status, "checkpointed");
  assert.deepEqual(
    [(await telemetry()).actionCalls, (await telemetry()).actionFailures],
    [2, 1],
  );
  // The host reconciles the pending one: a second action.completed for the
  // same action. It is still one action.
  await h.run(["done"], {
    reconcileAction: async ({ invocation }) => ({
      invocationId: invocation.invocationId,
      status: "failed",
      content: [{ type: "text", text: "it did not happen" }],
    }),
  });
  const events = await h.events();
  assert.equal(
    events.filter((event) => event.type === "action.completed").length,
    3,
  );
  const after = await telemetry();
  assert.deepEqual([after.actionCalls, after.actionFailures], [2, 2]);
  assert.equal(after.actionCalls, measureBudgetUsage(events).actions);

  // An action that started and has no receipt yet is an action too.
  await h.journal.append(h.sessionId, {
    category: "trace",
    type: EVENT_TYPES.actionStarted,
    turnId: "turn-crashed",
    data: {
      invocation: {
        invocationId: "inv-lost",
        sessionId: h.sessionId,
        turnId: "turn-crashed",
        call: { type: "tool_call", id: "call-lost", name: "alpha", input: {} },
      },
    },
  });
  assert.equal((await telemetry()).actionCalls, 3);

  // On a journal that uses every loop option the count is the budget's.
  const sink = await kitchenSink();
  const summary = foldProjection(
    sink.sessionId,
    sink.events,
    telemetryProjection,
  ).state;
  assert.equal(summary.actionCalls, measureBudgetUsage(sink.events).actions);
  assert.equal(
    summary.actionCalls,
    sink.events.filter((event) => event.type === "action.started").length,
  );
  assert.ok(
    sink.events.filter((event) => event.type === "action.completed").length >
      summary.actionCalls,
  );
});
