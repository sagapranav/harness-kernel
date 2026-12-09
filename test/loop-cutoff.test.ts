import assert from "node:assert/strict";
import test from "node:test";
import {
  EVENT_TYPES,
  MemoryJournalStore,
  MemoryMailboxStore,
  ProviderEncodingError,
  createChatCompletionStreamAccumulator,
  foldProjection,
  fromOpenAIChatCompletion,
  inspectActionState,
  measureBudgetUsage,
  messageEvent,
  projectContext,
  runAgentLoop,
  telemetryProjection,
  toAnthropicInput,
  toOpenAIChatInput,
  toOpenAIInput,
  type ActionExecutor,
  type ActionInvocation,
  type AgentLoopOptions,
  type CanonicalMessage,
  type ImmutableRunConfig,
  type JournalEvent,
  type JournalStore,
  type LoopOutcome,
  type ModelInvoker,
  type ModelStopReason,
  type NormalizedModelResponse,
  type RuntimeServices,
  type ToolCallBlock,
  type ToolResultBlock,
} from "../src/index.js";
import { fixedRuntime } from "../src/testing.js";

const NOW = "2026-01-01T00:00:00.000Z";

/** Arguments that stop part-way through a string, as a cut-off call does. */
const RAW = '{"path":"notes.md","content":"first line';
const PARSE_ERROR = (() => {
  try {
    JSON.parse(RAW);
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error("RAW must not parse");
})();

function runConfig(): ImmutableRunConfig {
  return {
    id: "cutoff-config",
    version: 1,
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
  /** `cutOff` makes the call's arguments the unparsed text in `RAW`. */
  calls?: Array<{ id: string; name: string; cutOff?: boolean }>;
  /** No tool call; an empty string is a message with no content at all. */
  text?: string;
  /** Defaults to `length` for a cut-off call, else `tool_use` or `end`. */
  stop?: ModelStopReason;
  costUsd?: number;
  /** The invocation throws instead of answering. */
  throws?: string;
}

function respond(
  runtime: RuntimeServices,
  step: Step,
): NormalizedModelResponse {
  const cutOff = step.calls?.some((call) => call.cutOff === true) ?? false;
  return {
    message: {
      id: runtime.createId("msg"),
      role: "assistant",
      createdAt: runtime.nowIso(),
      content:
        step.calls === undefined
          ? step.text === ""
            ? []
            : [{ type: "text", text: step.text ?? "done" }]
          : step.calls.map((call): ToolCallBlock =>
              call.cutOff === true
                ? {
                    type: "tool_call",
                    id: call.id,
                    name: call.name,
                    input: { raw: RAW },
                    inputParseError: PARSE_ERROR,
                  }
                : {
                    type: "tool_call",
                    id: call.id,
                    name: call.name,
                    input: {},
                  },
            ),
    },
    telemetry: {
      provider: "test",
      model: "test-model",
      latencyMs: 1,
      stopReason:
        step.stop ??
        (cutOff ? "length" : step.calls === undefined ? "end" : "tool_use"),
      usage: { inputTokens: 10, outputTokens: 2 },
      ...(step.costUsd === undefined ? {} : { costUsd: step.costUsd }),
    },
  };
}

type Model = ModelInvoker & { seen: CanonicalMessage[][] };

/**
 * A model that answers from the context it is shown, so a call that has to
 * be made again after a crash gets the answer the lost one would have had.
 */
function reactiveModel(
  runtime: RuntimeServices,
  next: (messages: CanonicalMessage[], call: number) => Step,
): Model {
  const seen: CanonicalMessage[][] = [];
  return {
    seen,
    async invoke(request) {
      seen.push(structuredClone(request.context.messages));
      const step = next(request.context.messages, seen.length - 1);
      if (step.throws !== undefined) throw new Error(step.throws);
      return respond(runtime, step);
    },
  };
}

function scriptedModel(runtime: RuntimeServices, steps: Step[]): Model {
  return reactiveModel(runtime, (_messages, call) => {
    const step = steps[call];
    if (step === undefined) throw new Error("model script exhausted");
    return step;
  });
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
        ...(invocation.call.name === "beta" ? { completesRun: true } : {}),
      };
    },
  };
}

function ofType(events: JournalEvent[], type: string): JournalEvent[] {
  return events.filter((event) => event.type === type);
}

function messagesOf(events: JournalEvent[]): CanonicalMessage[] {
  return ofType(events, EVENT_TYPES.messageAppended).map(
    (event) => event.data.message as CanonicalMessage,
  );
}

function withStatus(events: JournalEvent[], status: string) {
  return messagesOf(events).filter(
    (message) => message.metadata?.status === status,
  );
}

function toolResults(messages: CanonicalMessage[]): ToolResultBlock[] {
  return messages.flatMap((message) =>
    message.content.filter(
      (block): block is ToolResultBlock => block.type === "tool_result",
    ),
  );
}

function textOf(message: CanonicalMessage | ToolResultBlock): string {
  return message.content
    .map((part) => (part.type === "text" ? part.text : ""))
    .join("");
}

/**
 * Providers reject a tool call without exactly one result, a result without
 * a call, and a result that does not directly follow the turn that made the
 * call. Checked turn by turn so a reused id cannot hide a gap.
 */
function assertPaired(messages: CanonicalMessage[], label = ""): void {
  let open: string[] = [];
  for (const message of messages) {
    if (message.role === "tool") {
      for (const block of toolResults([message])) {
        assert.ok(
          open.includes(block.toolCallId),
          `${label} result for ${block.toolCallId} has no open call`,
        );
        open = open.filter((id) => id !== block.toolCallId);
      }
      continue;
    }
    assert.deepEqual(open, [], `${label} calls left without a result`);
    open = message.content.flatMap((block) =>
      block.type === "tool_call" ? [block.id] : [],
    );
  }
  assert.deepEqual(open, [], `${label} calls left without a result`);
}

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

interface Harness {
  runtime: RuntimeServices;
  journal: MemoryJournalStore;
  sessionId: string;
  model: Model;
  actions: ReturnType<typeof recordingExecutor>;
  run(extra?: Partial<AgentLoopOptions>): Promise<LoopOutcome>;
  events(): Promise<JournalEvent[]>;
}

async function harness(
  sessionId: string,
  script: Step[] | ((messages: CanonicalMessage[], call: number) => Step),
): Promise<Harness> {
  const runtime = fixedRuntime();
  const journal = new MemoryJournalStore(runtime);
  const model = Array.isArray(script)
    ? scriptedModel(runtime, script)
    : reactiveModel(runtime, script);
  const actions = recordingExecutor();
  await journal.append(
    sessionId,
    messageEvent({
      id: runtime.createId("msg"),
      role: "user",
      createdAt: runtime.nowIso(),
      content: [{ type: "text", text: "begin" }],
    }),
  );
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

const CUT_CALL: Step = {
  calls: [{ id: "call-b", name: "beta", cutOff: true }],
};
const MIXED: Step = {
  calls: [
    { id: "call-a", name: "alpha" },
    { id: "call-b", name: "beta", cutOff: true },
  ],
};
const CUT_TEXT: Step = { text: "The answer begins and", stop: "length" };

/**
 * Runs a scenario once to learn its appends, then kills the loop before each
 * of them and resumes. `check` sees every resumed run; `lostResponses` is how
 * many model responses the crash took before they were journaled, each of
 * which has to be asked for again.
 */
async function atEveryCrashPoint(
  name: string,
  script: (messages: CanonicalMessage[], call: number) => Step,
  options: Partial<AgentLoopOptions>,
  check: (run: {
    label: string;
    h: Harness;
    outcome: LoopOutcome;
    events: JournalEvent[];
    reference: { outcome: LoopOutcome; events: JournalEvent[] };
    lostResponses: number;
  }) => void | Promise<void>,
): Promise<number> {
  const whole = await harness(`${name}-whole`, script);
  const reference = {
    outcome: await whole.run(options),
    events: await whole.events(),
  };
  // The first event is the user message the harness wrote.
  const appended = reference.events.slice(1).map((event) => event.type);
  for (let crashAt = 1; crashAt <= appended.length; crashAt += 1) {
    const label = `${name} crash before append ${crashAt} (${appended[crashAt - 1]})`;
    const h = await harness(`${name}-${crashAt}`, script);
    await assert.rejects(
      h.run({ ...options, journal: crashingAt(h.journal, crashAt) }),
      /process died/,
      label,
    );
    // Let work the dead process had in flight drain before resuming.
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal((await h.events()).length, crashAt, label);
    const outcome = await h.run(options);
    // A response is lost when its model.call.started was written and its
    // assistant message, two appends later, was not.
    const lostResponses = appended.filter(
      (type, index) =>
        type === EVENT_TYPES.modelCallStarted &&
        index + 1 < crashAt &&
        crashAt <= index + 3,
    ).length;
    await check({
      label,
      h,
      outcome,
      events: await h.events(),
      reference,
      lostResponses,
    });
  }
  return appended.length;
}

const reconcile: AgentLoopOptions["reconcileAction"] = async ({
  invocation,
}) => ({
  invocationId: invocation.invocationId,
  status: "succeeded",
  content: [{ type: "text", text: "confirmed" }],
});

// ---------------------------------------------------------------------------
// Defaults
// ---------------------------------------------------------------------------

test("without the options a cut-off call fails the run and a cut-off answer checkpoints", async () => {
  for (const off of [{}, { recoverMalformedToolCalls: false }] as const) {
    const h = await harness("default-call", [CUT_CALL]);
    const outcome = await h.run(off);
    assert.deepEqual(outcome, {
      status: "failed",
      turns: 1,
      error: `tool call call-b has invalid JSON arguments: ${PARSE_ERROR}`,
    });
    const events = await h.events();
    assert.deepEqual(
      events.map((event) => event.type),
      [
        "message.appended",
        "model.call.started",
        "model.call.completed",
        "model.protocol.error",
        "run.completed",
      ],
    );
    assert.equal(h.actions.ran.length, 0);
  }

  for (const off of [{}, { continueAfterOutputLimit: false }] as const) {
    const h = await harness("default-text", [CUT_TEXT]);
    assert.deepEqual(await h.run(off), {
      status: "checkpointed",
      turns: 1,
      reason: "model output limit reached",
    });
    assert.deepEqual(
      (await h.events()).map((event) => event.type),
      [
        "message.appended",
        "model.call.started",
        "model.call.completed",
        "message.appended",
        "run.completed",
      ],
    );
  }

  // One option does not switch the other on.
  const call = await harness("default-cross-call", [CUT_CALL]);
  assert.equal(
    (await call.run({ continueAfterOutputLimit: true })).status,
    "failed",
  );
  const text = await harness("default-cross-text", [CUT_TEXT]);
  assert.equal(
    (await text.run({ recoverMalformedToolCalls: true })).status,
    "checkpointed",
  );
});

test("nonsense cut-off options are rejected before anything is journaled", async () => {
  for (const extra of [
    { recoverMalformedToolCalls: "yes" },
    { recoverMalformedToolCalls: null },
    { recoverMalformedToolCalls: 3 },
    { recoverMalformedToolCalls: { maxConsecutive: -1 } },
    { recoverMalformedToolCalls: { maxConsecutive: 1.5 } },
    { recoverMalformedToolCalls: { maxConsecutive: "2" } },
    { recoverMalformedToolCalls: { maxConsecutives: 2 } },
    { recoverMalformedToolCalls: { message: "" } },
    { recoverMalformedToolCalls: { message: 7 } },
    { continueAfterOutputLimit: { message: null } },
    { recoverMalformedToolCalls: new Date(0) },
    { continueAfterOutputLimit: new Map([["maxConsecutive", 1]]) },
    { continueAfterOutputLimit: "yes" },
    { continueAfterOutputLimit: { maxConsecutive: Number.NaN } },
    { continueAfterOutputLimit: { message: "" } },
    { continueAfterOutputLimit: { message: 7 } },
    { continueAfterOutputLimit: { text: "go on" } },
  ]) {
    const h = await harness("invalid", [CUT_CALL]);
    await assert.rejects(
      h.run(extra as never),
      TypeError,
      JSON.stringify(extra),
    );
    assert.equal((await h.events()).length, 1);
    assert.equal(h.model.seen.length, 0);
  }
});

// ---------------------------------------------------------------------------
// Malformed tool calls
// ---------------------------------------------------------------------------

test("a cut-off call is journaled as it arrived, not run, and answered with an error result", async () => {
  const h = await harness("recover", [
    CUT_CALL,
    { calls: [{ id: "call-c", name: "alpha" }] },
    { text: "done" },
  ]);
  const outcome = await h.run({ recoverMalformedToolCalls: true });
  assert.deepEqual(outcome, { status: "completed", turns: 3 });

  const events = await h.events();
  assert.deepEqual(
    events.map((event) => event.type),
    [
      "message.appended",
      // The cut-off turn: a normal completion, the message, and its result.
      "model.call.started",
      "model.call.completed",
      "message.appended",
      "message.appended",
      "model.call.started",
      "model.call.completed",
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
  assert.equal(ofType(events, EVENT_TYPES.modelProtocolError).length, 0);
  // The response is journaled whole: real telemetry, and the block with the
  // unparsed text and the parse error.
  const completed = ofType(events, EVENT_TYPES.modelCallCompleted)[0]!;
  assert.equal("error" in completed.data, false);
  assert.equal(
    (completed.data.telemetry as { stopReason: string }).stopReason,
    "length",
  );
  assert.deepEqual(messagesOf(events)[1]!.content, [
    {
      type: "tool_call",
      id: "call-b",
      name: "beta",
      input: { raw: RAW },
      inputParseError: PARSE_ERROR,
    },
  ]);

  // It never ran, and nothing says it started.
  assert.deepEqual(
    h.actions.ran.map((invocation) => invocation.call.id),
    ["call-c"],
  );
  assert.deepEqual(
    ofType(events, EVENT_TYPES.actionStarted).map(
      (event) => (event.data.invocation as ActionInvocation).call.id,
    ),
    ["call-c"],
  );

  // The model is told what happened and what to do about it.
  const result = messagesOf(events)[2]!;
  assert.equal(result.role, "tool");
  assert.deepEqual(result.metadata, {
    status: "malformed_call",
    parseError: PARSE_ERROR,
    stopReason: "length",
  });
  const block = toolResults([result])[0]!;
  assert.equal(block.toolCallId, "call-b");
  assert.equal(block.name, "beta");
  assert.equal(block.isError, true);
  assert.equal(
    textOf(block),
    `Tool "beta" was not run: its arguments were incomplete or not valid JSON (${PARSE_ERROR}). ` +
      'The model output stopped with reason "length". ' +
      "Send the call again with complete arguments. If the output limit cut it off, do the work in smaller steps.",
  );
  assert.deepEqual(toolResults(h.model.seen[1]!), [block]);
  for (const seen of h.model.seen) assertPaired(seen);
  assertPaired(projectContext(h.sessionId, events).messages);
  assert.deepEqual(inspectActionState(events), {
    unstartedCalls: [],
    unresolved: [],
    missingResults: [],
    awaitingAuthorization: [],
    deniedWithoutResult: [],
  });
});

test("the valid calls of a turn run and the malformed one does not, with results in source order", async () => {
  const h = await harness("mixed", [
    {
      calls: [
        { id: "call-a", name: "alpha" },
        { id: "call-b", name: "beta", cutOff: true },
        { id: "call-c", name: "alpha" },
      ],
      // A provider that ended the stream without a finish reason.
      stop: "unknown",
    },
    { text: "done" },
  ]);
  assert.deepEqual(await h.run({ recoverMalformedToolCalls: true }), {
    status: "completed",
    turns: 2,
  });
  assert.deepEqual(
    h.actions.ran.map((invocation) => invocation.call.id),
    ["call-a", "call-c"],
  );
  const shown = toolResults(h.model.seen[1]!);
  assert.deepEqual(
    shown.map((block) => [block.toolCallId, block.isError]),
    [
      ["call-a", false],
      ["call-b", true],
      ["call-c", false],
    ],
  );
  assert.match(textOf(shown[1]!), /stopped with reason "unknown"/);
  assertPaired(h.model.seen[1]!);
});

test("only an unparsed argument string is tolerated, and a stop reason is never invented", async () => {
  // Two calls with one id are still a protocol error under the option.
  const duplicate = await harness("recover-duplicate", [
    {
      calls: [
        { id: "call-b", name: "beta", cutOff: true },
        { id: "call-b", name: "beta" },
      ],
    },
  ]);
  const outcome = await duplicate.run({ recoverMalformedToolCalls: true });
  assert.deepEqual(outcome, {
    status: "failed",
    turns: 1,
    error: "duplicate tool call id: call-b",
  });
  assert.equal(messagesOf(await duplicate.events()).length, 1);

  // A malformed call the host journaled by hand has no model call behind
  // it, so its result says nothing about how the output stopped.
  const manual = await harness("recover-manual", [{ text: "done" }]);
  await manual.journal.append(
    manual.sessionId,
    messageEvent(respond(manual.runtime, CUT_CALL).message, "turn-manual"),
  );
  assert.deepEqual(await manual.run({ recoverMalformedToolCalls: true }), {
    status: "completed",
    turns: 1,
  });
  const result = withStatus(await manual.events(), "malformed_call")[0]!;
  assert.deepEqual(result.metadata, {
    status: "malformed_call",
    parseError: PARSE_ERROR,
  });
  assert.equal(
    textOf(toolResults([result])[0]!),
    `Tool "beta" was not run: its arguments were incomplete or not valid JSON (${PARSE_ERROR}). ` +
      "Send the call again with complete arguments. If the output limit cut it off, do the work in smaller steps.",
  );
  assert.equal(manual.actions.ran.length, 0);
  assertPaired(manual.model.seen[0]!);
});

test("a bound on consecutive cut-off turns ends the run limited and is journaled", async () => {
  // Three cut-off turns in a row are answered, the fourth ends it.
  const h = await harness("bound", () => CUT_CALL);
  const outcome = await h.run({
    recoverMalformedToolCalls: { maxConsecutive: 3 },
  });
  assert.deepEqual(outcome, {
    status: "limited",
    turns: 4,
    limit: 3,
    kind: "malformed_tool_calls",
  });
  assert.equal(h.model.seen.length, 4);
  const events = await h.events();
  assert.deepEqual(events.at(-1)!.data, { outcome });
  assert.equal(events.at(-1)!.type, EVENT_TYPES.runCompleted);
  // The turn that hit the bound is journaled and answered like the others.
  assert.equal(withStatus(events, "malformed_call").length, 4);
  assertPaired(projectContext(h.sessionId, events).messages);
  assert.equal(h.actions.ran.length, 0);

  // 0 keeps the message and its result and never asks again.
  const none = await harness("bound-zero", () => CUT_CALL);
  assert.deepEqual(
    await none.run({ recoverMalformedToolCalls: { maxConsecutive: 0 } }),
    { status: "limited", turns: 1, limit: 0, kind: "malformed_tool_calls" },
  );
  assert.equal(none.model.seen.length, 1);
  assertPaired(projectContext(none.sessionId, await none.events()).messages);

  // A turn that is not cut off ends the streak.
  const broken = await harness("bound-reset", [
    CUT_CALL,
    CUT_CALL,
    // Complete calls are not a cut-off turn, whatever the stop reason.
    { calls: [{ id: "call-ok", name: "alpha" }], stop: "length" },
    CUT_CALL,
    CUT_CALL,
    { text: "done" },
  ]);
  assert.deepEqual(
    await broken.run({ recoverMalformedToolCalls: { maxConsecutive: 2 } }),
    { status: "completed", turns: 6 },
  );

  // maxTurns still applies, and names itself as before.
  const turns = await harness("bound-turns", () => CUT_CALL);
  assert.deepEqual(
    await turns.run({ recoverMalformedToolCalls: true, maxTurns: 2 }),
    { status: "limited", turns: 2, limit: 2 },
  );
});

test("with no maxConsecutive a cut-off turn is recovered however many came before, until the model stops being cut off", async () => {
  for (const [option, step, status] of [
    ["recoverMalformedToolCalls", CUT_CALL, "malformed_call"],
    ["continueAfterOutputLimit", CUT_TEXT, "output_limit_continuation"],
  ] as const) {
    // `true` and an object without the bound are the same: no bound.
    for (const value of [true, {}, { message: "again" }]) {
      const h = await harness(`unbounded-${status}`, (_messages, call) =>
        call < 7 ? step : { text: "all of it" },
      );
      assert.deepEqual(
        await h.run({ [option]: value }),
        { status: "completed", turns: 8 },
        `${option}: ${JSON.stringify(value)}`,
      );
      assert.equal(h.model.seen.length, 8);
      assert.equal(withStatus(await h.events(), status).length, 7);
      assertPaired(projectContext(h.sessionId, await h.events()).messages);
    }
  }
});

test("a budget stops a streak of cut-off turns that has no bound of its own", async () => {
  for (const [option, step] of [
    ["recoverMalformedToolCalls", CUT_CALL],
    ["continueAfterOutputLimit", CUT_TEXT],
  ] as const) {
    const h = await harness(`unbounded-budget-${option}`, () => step);
    assert.deepEqual(
      await h.run({ [option]: true, budget: { maxModelCalls: 6 } }),
      { status: "limited", turns: 6, limit: 6, kind: "model_calls" },
      option,
    );
    assert.equal(h.model.seen.length, 6);
    // So does the host's turn limit, and its signal.
    const turns = await harness(`unbounded-turns-${option}`, () => step);
    assert.deepEqual(await turns.run({ [option]: true, maxTurns: 5 }), {
      status: "limited",
      turns: 5,
      limit: 5,
    });
    const controller = new AbortController();
    const cancelled = await harness(
      `unbounded-signal-${option}`,
      (_messages, call) => {
        if (call === 4) controller.abort();
        return step;
      },
    );
    assert.deepEqual(
      await cancelled.run({ [option]: true, signal: controller.signal }),
      { status: "cancelled", turns: 5 },
    );
  }
});

test("when only one option sets a bound, it applies to turns of its own kind and counts turns of both", async () => {
  // Two answers cut off at the output limit, then a call cut off: the
  // malformed-call bound of 2 counts the two continued answers.
  const mixed = (): Step[] => [CUT_TEXT, CUT_TEXT, CUT_CALL, { text: "done" }];
  const bounded = await harness("one-bound-malformed", mixed());
  assert.deepEqual(
    await bounded.run({
      recoverMalformedToolCalls: { maxConsecutive: 2 },
      continueAfterOutputLimit: true,
    }),
    { status: "limited", turns: 3, limit: 2, kind: "malformed_tool_calls" },
  );
  // The unbounded kind is never stopped, whatever the streak.
  const answers = await harness("one-bound-answers", (_messages, call) =>
    call < 6 ? CUT_TEXT : { text: "done" },
  );
  assert.deepEqual(
    await answers.run({
      recoverMalformedToolCalls: { maxConsecutive: 2 },
      continueAfterOutputLimit: true,
    }),
    { status: "completed", turns: 7 },
  );
  // The other way round: the continuation bound counts malformed turns.
  const other = await harness("one-bound-continuation", [
    CUT_CALL,
    CUT_CALL,
    CUT_TEXT,
    { text: "done" },
  ]);
  assert.deepEqual(
    await other.run({
      recoverMalformedToolCalls: true,
      continueAfterOutputLimit: { maxConsecutive: 2 },
    }),
    { status: "limited", turns: 3, limit: 2, kind: "output_limit" },
  );
});

test("the streak is read from the journal, so a checkpoint does not reset it", async () => {
  const h = await harness("streak", () => CUT_CALL);
  const options = { recoverMalformedToolCalls: { maxConsecutive: 2 } };
  let boundaries = 0;
  assert.deepEqual(
    await h.run({
      ...options,
      shouldCheckpoint: () => ((boundaries += 1) > 2 ? "deadline" : null),
    }),
    { status: "checkpointed", turns: 2, reason: "deadline" },
  );
  // Two cut-off turns are already in the journal; the next is the third.
  assert.deepEqual(await h.run(options), {
    status: "limited",
    turns: 1,
    limit: 2,
    kind: "malformed_tool_calls",
  });
  assert.equal(h.model.seen.length, 3);

  // The bound's own stop is the one outcome that restarts the count:
  // invoking again after it is the host's decision to allow another round.
  assert.deepEqual(await h.run({ ...options, maxTurns: 1 }), {
    status: "limited",
    turns: 1,
    limit: 1,
  });
  assert.equal(h.model.seen.length, 4);
});

test("a turn limit, a failure, or a slice of one turn does not restart the streak", async () => {
  // Invocations of two turns under a bound of two: the turn limit ends the
  // first, and the second must not start counting again.
  for (const [option, step, kind] of [
    ["recoverMalformedToolCalls", CUT_CALL, "malformed_tool_calls"],
    ["continueAfterOutputLimit", CUT_TEXT, "output_limit"],
  ] as const) {
    const h = await harness(`slices-${kind}`, () => step);
    const options = { [option]: { maxConsecutive: 2 }, maxTurns: 2 };
    assert.deepEqual(await h.run(options), {
      status: "limited",
      turns: 2,
      limit: 2,
    });
    assert.deepEqual(await h.run(options), {
      status: "limited",
      turns: 1,
      limit: 2,
      kind,
    });
    assert.equal(h.model.seen.length, 3, kind);
  }

  // A model call that throws between cut-off turns ends each run `failed`.
  const failing = await harness("slices-failed", (_messages, call) =>
    call % 2 === 1 ? { throws: "provider unavailable" } : CUT_CALL,
  );
  const options = { recoverMalformedToolCalls: { maxConsecutive: 2 } };
  assert.equal((await failing.run(options)).status, "failed");
  assert.equal((await failing.run(options)).status, "failed");
  assert.deepEqual(await failing.run(options), {
    status: "limited",
    turns: 1,
    limit: 2,
    kind: "malformed_tool_calls",
  });
  assert.equal(withStatus(await failing.events(), "malformed_call").length, 3);

  // One turn per invocation: the streak, and the turn that ends it, are
  // both read back from the journal every time.
  const sliced = await harness("slices-reset", [
    CUT_CALL,
    CUT_CALL,
    { calls: [{ id: "call-ok", name: "alpha" }], stop: "length" },
    CUT_CALL,
    CUT_CALL,
    { text: "done" },
  ]);
  const outcomes: string[] = [];
  for (let invocation = 0; invocation < 6; invocation += 1) {
    let boundaries = 0;
    const outcome = await sliced.run({
      ...options,
      shouldCheckpoint: () => ((boundaries += 1) > 1 ? "slice" : null),
    });
    outcomes.push(outcome.status);
  }
  assert.deepEqual(outcomes, [
    "checkpointed",
    "checkpointed",
    "checkpointed",
    "checkpointed",
    "checkpointed",
    "completed",
  ]);
});

test("a final answer followed by mail ends the streak", async () => {
  const mailbox = new MemoryMailboxStore();
  const h = await harness("streak-mail", (_messages, call) => {
    if (call === 1) {
      // The note is sent while the model writes its final answer.
      void mailbox.send({
        id: "late-note",
        senderSessionId: "parent",
        recipientSessionId: "streak-mail",
        createdAt: NOW,
        body: {
          type: "message",
          content: [{ type: "text", text: "one more thing" }],
        },
      });
      return { text: "done" };
    }
    return call === 3 ? { text: "done again" } : CUT_CALL;
  });
  // Cut off, a finished answer that mail reopens, cut off, finished. Under
  // a bound of one the second cut-off turn is answered only if the answer
  // between them ended the streak.
  assert.deepEqual(
    await h.run({
      mailbox,
      recoverMalformedToolCalls: { maxConsecutive: 1 },
    }),
    { status: "completed", turns: 4 },
  );
});

test("a cut-off answer the loop did not continue does not count toward the bound", async () => {
  // Only the malformed-call option is set, so a cut-off answer ends the run
  // `checkpointed` as it always did and the host replies to it.
  const h = await harness("uncontinued", [
    CUT_TEXT,
    CUT_TEXT,
    CUT_CALL,
    CUT_CALL,
  ]);
  const options = { recoverMalformedToolCalls: { maxConsecutive: 1 } };
  for (let reply = 0; reply < 2; reply += 1) {
    assert.equal((await h.run(options)).status, "checkpointed");
    await h.journal.append(
      h.sessionId,
      messageEvent({
        id: `msg-reply-${reply}`,
        role: "user",
        createdAt: NOW,
        content: [{ type: "text", text: "go on" }],
      }),
    );
  }
  // The first cut-off call is the first turn the loop answers, not the
  // third in a row: it gets its retry, and the second one ends the run.
  assert.deepEqual(await h.run(options), {
    status: "limited",
    turns: 2,
    limit: 1,
    kind: "malformed_tool_calls",
  });

  // The same without a reply: resuming the checkpoint calls the model on
  // the cut-off answer, which was therefore not continued by the loop.
  const blind = await harness("uncontinued-blind", [
    CUT_TEXT,
    CUT_CALL,
    CUT_CALL,
  ]);
  assert.equal((await blind.run(options)).status, "checkpointed");
  assert.deepEqual(await blind.run(options), {
    status: "limited",
    turns: 2,
    limit: 1,
    kind: "malformed_tool_calls",
  });
});

test("after the bound has stopped a run, a bound of zero does not stop the next one before it starts", async () => {
  const calls = await harness("zero-again-call", () => CUT_CALL);
  const never = { recoverMalformedToolCalls: { maxConsecutive: 0 } };
  for (let invocation = 1; invocation <= 3; invocation += 1) {
    assert.deepEqual(await calls.run(never), {
      status: "limited",
      turns: 1,
      limit: 0,
      kind: "malformed_tool_calls",
    });
    assert.equal(calls.model.seen.length, invocation);
  }

  // The same for a cut-off answer: with a bound of zero nothing is ever
  // continued, so the next run calls the model as it would with no option.
  const text = await harness("zero-again-text", () => CUT_TEXT);
  const neverContinue = { continueAfterOutputLimit: { maxConsecutive: 0 } };
  for (let invocation = 1; invocation <= 3; invocation += 1) {
    assert.deepEqual(await text.run(neverContinue), {
      status: "limited",
      turns: 1,
      limit: 0,
      kind: "output_limit",
    });
    assert.equal(text.model.seen.length, invocation);
  }
  assert.equal(
    withStatus(await text.events(), "output_limit_continuation").length,
    0,
  );
});

test("the gate is never asked about a malformed call, and a held sibling still checkpoints", async () => {
  const consulted: string[] = [];
  let answer: "ask" | "allow" = "ask";
  const h = await harness("gate", [MIXED, { text: "done" }]);
  const options: Partial<AgentLoopOptions> = {
    recoverMalformedToolCalls: true,
    authorizeAction: async (invocation) => {
      consulted.push(invocation.call.id);
      return { decision: answer };
    },
  };
  assert.deepEqual(await h.run(options), {
    status: "checkpointed",
    turns: 1,
    reason: "1 action(s) await authorization",
    awaiting: "authorization",
    heldCallIds: ["call-a"],
    heldCalls: [
      {
        callId: "call-a",
        idempotencyKey: "gate:call-a",
        requestEventId: ofType(
          await h.events(),
          EVENT_TYPES.authorizationRequested,
        )[0]!.id,
      },
    ],
  });
  let events = await h.events();
  assert.deepEqual(
    ofType(events, EVENT_TYPES.authorizationDecided).map(
      (event) => event.data.callId,
    ),
    ["call-a"],
  );
  // A placeholder for the held call and the error for the malformed one.
  assert.deepEqual(
    messagesOf(events)
      .slice(2)
      .map((message) => message.metadata?.status),
    ["awaiting_authorization", "malformed_call"],
  );
  assertPaired(projectContext(h.sessionId, events).messages);
  assert.equal(h.actions.ran.length, 0);

  answer = "allow";
  assert.deepEqual(await h.run(options), { status: "completed", turns: 1 });
  assert.deepEqual(consulted, ["call-a", "call-a"]);
  assert.deepEqual(
    h.actions.ran.map((invocation) => invocation.call.id),
    ["call-a"],
  );
  events = await h.events();
  assert.equal(withStatus(events, "malformed_call").length, 1);
  assertPaired(h.model.seen[1]!);
  assert.deepEqual(
    toolResults(h.model.seen[1]!).map((block) => [
      block.toolCallId,
      block.isError,
    ]),
    [
      ["call-a", false],
      ["call-b", true],
    ],
  );

  // A denied sibling and a malformed call are both answered in one turn.
  const denied = await harness("gate-deny", [MIXED, { text: "done" }]);
  assert.deepEqual(
    await denied.run({
      recoverMalformedToolCalls: true,
      authorizeAction: async () => ({ decision: "deny", reason: "frozen" }),
    }),
    { status: "completed", turns: 2 },
  );
  assert.equal(denied.actions.ran.length, 0);
  assertPaired(denied.model.seen[1]!);

  // A gate that fails leaves the turn for the next invocation, which gives
  // the malformed call its result without asking about it.
  const broken = await harness("gate-throws", [MIXED, { text: "done" }]);
  const failed = await broken.run({
    recoverMalformedToolCalls: true,
    authorizeAction: async () => {
      throw new Error("policy service down");
    },
  });
  assert.equal(failed.status, "failed");
  assert.equal(broken.actions.ran.length, 0);
  const asked: string[] = [];
  assert.deepEqual(
    await broken.run({
      recoverMalformedToolCalls: true,
      authorizeAction: async (invocation) => {
        asked.push(invocation.call.id);
        return { decision: "allow" };
      },
    }),
    { status: "completed", turns: 1 },
  );
  assert.deepEqual(asked, ["call-a"]);
  assert.deepEqual(
    broken.actions.ran.map((invocation) => invocation.call.id),
    ["call-a"],
  );
  assertPaired(broken.model.seen[1]!);
});

test("a held sibling does not let a turn slip past the bound", async () => {
  let answer: "ask" | "allow" = "ask";
  const h = await harness("gate-bound", () => MIXED);
  const options: Partial<AgentLoopOptions> = {
    recoverMalformedToolCalls: { maxConsecutive: 0 },
    authorizeAction: async () => ({ decision: answer }),
  };
  assert.equal((await h.run(options)).status, "checkpointed");
  answer = "allow";
  // The turn settles on resume; the bound is then applied from the journal.
  assert.deepEqual(await h.run(options), {
    status: "limited",
    turns: 0,
    limit: 0,
    kind: "malformed_tool_calls",
  });
  assert.equal(h.model.seen.length, 1);
  assert.equal(h.actions.ran.length, 1);
  assertPaired(projectContext(h.sessionId, await h.events()).messages);
});

test("a cut-off turn is measured by the budget and starts no action", async () => {
  const h = await harness("budget", [
    { ...CUT_CALL, costUsd: 0.25 },
    { ...CUT_CALL, costUsd: 0.25 },
    { text: "never asked" },
  ]);
  const outcome = await h.run({
    recoverMalformedToolCalls: true,
    budget: { maxCostUsd: 0.5, maxActions: 1 },
  });
  // Two cut-off turns were paid for; the cost bound stops the third call.
  assert.deepEqual(outcome, {
    status: "limited",
    turns: 2,
    limit: 0.5,
    kind: "cost",
  });
  const events = await h.events();
  assert.deepEqual(measureBudgetUsage(events), {
    costUsd: 0.5,
    tokens: 24,
    actions: 0,
    modelCalls: 2,
    modelCallsStarted: 2,
    unpriced: [],
  });
  assertPaired(projectContext(h.sessionId, events).messages);

  // The telemetry projection reads the same journal without complaint.
  const telemetry = foldProjection(h.sessionId, events, telemetryProjection);
  assert.equal(telemetry.state.modelCalls, 2);
  assert.equal(telemetry.state.stopReasons.length, 2);
});

test("a finishing receipt does not end the run past a malformed call", async () => {
  // In this file's executor `beta` marks its receipt completesRun.
  const h = await harness("finish", [
    {
      calls: [
        { id: "call-finish", name: "beta" },
        { id: "call-cut", name: "alpha", cutOff: true },
      ],
    },
    { calls: [{ id: "call-finish-2", name: "beta" }] },
  ]);
  const outcome = await h.run({
    recoverMalformedToolCalls: true,
    completeOnReceipt: true,
  });
  // The first turn has an error the model has not seen; the second, where
  // every call succeeded, ends the run.
  assert.deepEqual(outcome, {
    status: "completed",
    turns: 2,
    completedByCallIds: ["call-finish-2"],
  });
  assert.equal(toolResults(h.model.seen[1]!).length, 2);
  assertPaired(h.model.seen[1]!);
});

test("a crash at any point of a cut-off turn resumes with one result per call and no second run", async () => {
  const script = (messages: CanonicalMessage[]): Step =>
    toolResults(messages).length === 0 ? MIXED : { text: "done" };

  for (const variant of ["plain", "gate"] as const) {
    const consulted: string[] = [];
    const options: Partial<AgentLoopOptions> = {
      recoverMalformedToolCalls: true,
      reconcileAction: reconcile,
      ...(variant === "gate"
        ? {
            authorizeAction: async (invocation: ActionInvocation) => {
              consulted.push(invocation.call.id);
              return { decision: "allow" as const };
            },
          }
        : {}),
    };
    const appends = await atEveryCrashPoint(
      `crash-${variant}`,
      script,
      options,
      ({ label, h, outcome, events, reference, lostResponses }) => {
        assert.equal(outcome.status, "completed", label);
        assert.equal(h.model.seen.length, 2 + lostResponses, label);
        // The valid call ran at most once; the malformed one never did.
        assert.ok(h.actions.ran.length <= 1, label);
        assert.ok(
          h.actions.ran.every((invocation) => invocation.call.id === "call-a"),
          label,
        );
        assert.deepEqual(
          ofType(events, EVENT_TYPES.actionStarted).map(
            (event) => (event.data.invocation as ActionInvocation).call.id,
          ),
          ["call-a"],
          label,
        );
        // Exactly one error result, however often recovery looked.
        assert.equal(withStatus(events, "malformed_call").length, 1, label);
        assert.deepEqual(
          withStatus(events, "malformed_call")[0],
          withStatus(reference.events, "malformed_call")[0] === undefined
            ? undefined
            : {
                ...withStatus(reference.events, "malformed_call")[0]!,
                id: withStatus(events, "malformed_call")[0]!.id,
              },
          label,
        );
        const context = projectContext(h.sessionId, events).messages;
        assertPaired(context, label);
        assertPaired(h.model.seen.at(-1)!, label);
        assert.deepEqual(
          toolResults(context)
            .map((block) => block.toolCallId)
            .sort(),
          ["call-a", "call-b"],
          label,
        );
        assert.equal(ofType(events, EVENT_TYPES.runCompleted).length, 1, label);
        assert.equal(events.at(-1)!.type, EVENT_TYPES.runCompleted, label);
        const state = inspectActionState(events);
        assert.deepEqual(state.unstartedCalls, [], label);
        assert.deepEqual(state.unresolved, [], label);
        assert.deepEqual(state.missingResults, [], label);
      },
    );
    // started, completed, assistant, [decision,] action.started,
    // action.completed, two results, then the final turn and its outcome.
    assert.equal(appends, variant === "gate" ? 12 : 11);
    assert.ok(consulted.every((id) => id === "call-a"));
  }
});

test("a crash around the bound replays the limited outcome without another model call", async () => {
  const appends = await atEveryCrashPoint(
    "crash-bound",
    () => CUT_CALL,
    { recoverMalformedToolCalls: { maxConsecutive: 1 } },
    ({ label, h, outcome, events, lostResponses }) => {
      assert.equal(outcome.status, "limited", label);
      assert.deepEqual(
        { ...outcome, turns: 0 },
        { status: "limited", turns: 0, limit: 1, kind: "malformed_tool_calls" },
        label,
      );
      // One retry was allowed, so two responses were accepted, and a crash
      // never bought the model a third.
      assert.equal(h.model.seen.length, 2 + lostResponses, label);
      assert.equal(withStatus(events, "malformed_call").length, 2, label);
      assert.equal(ofType(events, EVENT_TYPES.runCompleted).length, 1, label);
      assert.deepEqual(events.at(-1)!.data, { outcome }, label);
      assertPaired(projectContext(h.sessionId, events).messages, label);
      assert.equal(h.actions.ran.length, 0, label);
    },
  );
  // Two turns of started, completed, assistant, result; then the outcome.
  assert.equal(appends, 9);

  // Lost only the outcome: recovery reports no turn of its own.
  const h = await harness("crash-bound-outcome", () => CUT_CALL);
  const options = { recoverMalformedToolCalls: { maxConsecutive: 1 } };
  await assert.rejects(
    h.run({ ...options, journal: crashingAt(h.journal, 9) }),
  );
  assert.deepEqual(await h.run(options), {
    status: "limited",
    turns: 0,
    limit: 1,
    kind: "malformed_tool_calls",
  });
  assert.equal(h.model.seen.length, 2);

  // A message the host appended to the crashed session is answered instead.
  const answered = await harness("crash-bound-answered", [
    CUT_CALL,
    CUT_CALL,
    { text: "done" },
  ]);
  await assert.rejects(
    answered.run({ ...options, journal: crashingAt(answered.journal, 9) }),
  );
  await answered.journal.append(
    answered.sessionId,
    messageEvent({
      id: "msg-host",
      role: "user",
      createdAt: NOW,
      content: [{ type: "text", text: "write it in two parts" }],
    }),
  );
  assert.deepEqual(await answered.run(options), {
    status: "completed",
    turns: 1,
  });
});

test("a journaled malformed call resumed without the option is not executed: the loop call fails until one with the option answers it", async () => {
  // Only a loop call with the option journals such a call, and only a crash
  // between the assistant message and its results leaves it unanswered.
  const h = await harness("crash-off", [MIXED, { text: "done" }]);
  await assert.rejects(
    h.run({
      recoverMalformedToolCalls: true,
      // Dies before action.started: the assistant message is durable.
      journal: crashingAt(h.journal, 4),
    }),
  );
  assert.deepEqual(
    inspectActionState(await h.events()).unstartedCalls.map(({ call }) => [
      call.id,
      call.inputParseError,
    ]),
    [
      ["call-a", undefined],
      ["call-b", PARSE_ERROR],
    ],
  );
  // Without the option nothing of the turn runs, and the error is the one
  // the live loop gives a response that carries such a call.
  const before = (await h.events()).length;
  const modelCalls = h.model.seen.length;
  const refused = {
    status: "failed",
    turns: 0,
    error: `tool call call-b has invalid JSON arguments: ${PARSE_ERROR}`,
  };
  assert.deepEqual(await h.run(), refused);
  assert.deepEqual(await h.run(), refused);
  assert.equal(h.actions.ran.length, 0);
  assert.equal(h.model.seen.length, modelCalls);
  assert.deepEqual(
    (await h.events()).slice(before).map((event) => event.type),
    ["run.completed", "run.completed"],
  );
  // A loop call with the option answers the call and runs its sibling.
  assert.deepEqual(await h.run({ recoverMalformedToolCalls: true }), {
    status: "completed",
    turns: 1,
  });
  assert.deepEqual(
    h.actions.ran.map((invocation) => invocation.call.id),
    ["call-a"],
  );
  assert.equal(withStatus(await h.events(), "malformed_call").length, 1);
  // From then on the option is not needed.
  assert.equal(inspectActionState(await h.events()).unstartedCalls.length, 0);
});

// ---------------------------------------------------------------------------
// Output limit
// ---------------------------------------------------------------------------

test("an answer cut off at the output limit is continued with a user message", async () => {
  const h = await harness("continue", [CUT_TEXT, { text: "ends here." }]);
  assert.deepEqual(await h.run({ continueAfterOutputLimit: true }), {
    status: "completed",
    turns: 2,
  });
  const events = await h.events();
  assert.deepEqual(
    events.map((event) => event.type),
    [
      "message.appended",
      "model.call.started",
      "model.call.completed",
      "message.appended",
      "message.appended",
      "model.call.started",
      "model.call.completed",
      "message.appended",
      "run.completed",
    ],
  );
  const [, cut, continuation] = messagesOf(events);
  assert.deepEqual(continuation, {
    id: continuation!.id,
    role: "user",
    createdAt: NOW,
    content: [
      {
        type: "text",
        text: "Your previous message reached the output limit and was cut off. Continue exactly where it stopped.",
      },
    ],
    metadata: {
      status: "output_limit_continuation",
      continuesMessageId: cut!.id,
    },
  });
  // The continuation is context like any other message, in the cut-off turn.
  assert.equal(events[4]!.affectsContext, true);
  assert.equal(events[4]!.turnId, events[3]!.turnId);
  assert.deepEqual(
    h.model.seen[1]!.map((message) => message.role),
    ["user", "assistant", "user"],
  );

  // The host's own wording.
  const worded = await harness("continue-worded", [CUT_TEXT, { text: "." }]);
  await worded.run({ continueAfterOutputLimit: { message: "Go on." } });
  assert.equal(textOf(messagesOf(await worded.events())[2]!), "Go on.");

  // Only `length` with no tool call is continued; other stops are as before.
  const paused = await harness("continue-pause", [
    { text: "thinking", stop: "pause" },
  ]);
  assert.deepEqual(await paused.run({ continueAfterOutputLimit: true }), {
    status: "checkpointed",
    turns: 1,
    reason: "provider stopped with pause and no executable tool call",
  });
});

test("continuations are bounded and share one streak with malformed calls", async () => {
  const h = await harness("continue-bound", () => CUT_TEXT);
  const outcome = await h.run({
    continueAfterOutputLimit: { maxConsecutive: 3 },
  });
  assert.deepEqual(outcome, {
    status: "limited",
    turns: 4,
    limit: 3,
    kind: "output_limit",
  });
  assert.equal(h.model.seen.length, 4);
  const events = await h.events();
  assert.equal(withStatus(events, "output_limit_continuation").length, 3);
  assert.deepEqual(events.at(-1)!.data, { outcome });

  const none = await harness("continue-zero", () => CUT_TEXT);
  assert.deepEqual(
    await none.run({ continueAfterOutputLimit: { maxConsecutive: 0 } }),
    { status: "limited", turns: 1, limit: 0, kind: "output_limit" },
  );
  assert.equal(
    withStatus(await none.events(), "output_limit_continuation").length,
    0,
  );

  // The limited outcome closed the run. Invoking again is a new run: the
  // answer that ended the old one is continued, with a new allowance.
  assert.deepEqual(
    await h.run({ continueAfterOutputLimit: { maxConsecutive: 1 } }),
    { status: "limited", turns: 2, limit: 1, kind: "output_limit" },
  );
  assert.equal(h.model.seen.length, 6);
  assert.equal(
    withStatus(await h.events(), "output_limit_continuation").length,
    5,
  );
  assert.equal(h.model.seen[4]!.at(-1)!.role, "user");

  // An answer cut off before it had any content is continued the same way.
  const empty = await harness("continue-empty", [
    { text: "", stop: "length" },
    { text: "here it is" },
  ]);
  assert.deepEqual(await empty.run({ continueAfterOutputLimit: true }), {
    status: "completed",
    turns: 2,
  });
  assert.deepEqual(messagesOf(await empty.events())[1]!.content, []);

  // A model that alternates the two kinds of cut-off does not escape either
  // bound: the streak counts cut-off turns of both kinds.
  const alternating = await harness("continue-alternating", (_m, call) =>
    call % 2 === 0 ? CUT_CALL : CUT_TEXT,
  );
  assert.deepEqual(
    await alternating.run({
      recoverMalformedToolCalls: { maxConsecutive: 2 },
      continueAfterOutputLimit: { maxConsecutive: 2 },
    }),
    { status: "limited", turns: 3, limit: 2, kind: "malformed_tool_calls" },
  );
  assert.equal(alternating.model.seen.length, 3);
  assertPaired(
    projectContext(alternating.sessionId, await alternating.events()).messages,
  );
});

test("a crash at any point of a continued answer neither loses nor repeats the continuation", async () => {
  const continued = (events: JournalEvent[]) =>
    withStatus(events, "output_limit_continuation").length;
  // Each continuation names the message it continues and is journaled in
  // that message's turn, whether the live loop or recovery appended it.
  const assertInTurn = (events: JournalEvent[], label: string) => {
    for (const event of ofType(events, EVENT_TYPES.messageAppended)) {
      const message = event.data.message as CanonicalMessage;
      if (message.metadata?.status !== "output_limit_continuation") continue;
      const cut = events.find(
        (candidate) =>
          (candidate.data.message as CanonicalMessage | undefined)?.id ===
          message.metadata!.continuesMessageId,
      );
      assert.ok(cut !== undefined, label);
      assert.equal(typeof event.turnId, "string", label);
      assert.equal(event.turnId, cut.turnId, label);
    }
  };

  // Cut off once, then finished.
  let appends = await atEveryCrashPoint(
    "crash-continue",
    (messages) =>
      messages.at(-1)!.metadata?.status === "output_limit_continuation"
        ? { text: "ends here." }
        : CUT_TEXT,
    { continueAfterOutputLimit: true },
    ({ label, h, outcome, events, lostResponses }) => {
      assert.equal(outcome.status, "completed", label);
      assert.equal(continued(events), 1, label);
      assertInTurn(events, label);
      assert.equal(h.model.seen.length, 2 + lostResponses, label);
      assert.deepEqual(
        projectContext(h.sessionId, events).messages.map(
          (message) => message.role,
        ),
        ["user", "assistant", "user", "assistant"],
        label,
      );
      assert.equal(ofType(events, EVENT_TYPES.runCompleted).length, 1, label);
    },
  );
  assert.equal(appends, 8);

  // Always cut off: one continuation is allowed, the second cut-off ends it.
  appends = await atEveryCrashPoint(
    "crash-continue-bound",
    () => CUT_TEXT,
    { continueAfterOutputLimit: { maxConsecutive: 1 } },
    ({ label, h, outcome, events, lostResponses }) => {
      assert.deepEqual(
        { ...outcome, turns: 0 },
        { status: "limited", turns: 0, limit: 1, kind: "output_limit" },
        label,
      );
      assert.equal(continued(events), 1, label);
      assertInTurn(events, label);
      assert.equal(h.model.seen.length, 2 + lostResponses, label);
      assert.equal(ofType(events, EVENT_TYPES.runCompleted).length, 1, label);
      assert.deepEqual(events.at(-1)!.data, { outcome }, label);
    },
  );
  assert.equal(appends, 8);
});

test("a run that checkpointed at the output limit is continued when the option is set later", async () => {
  const h = await harness("continue-later", [CUT_TEXT, { text: "ends here." }]);
  assert.deepEqual(await h.run(), {
    status: "checkpointed",
    turns: 1,
    reason: "model output limit reached",
  });
  // Without the option the model is called on a context that ends with its
  // own cut-off message; with it, the continuation is appended first.
  assert.deepEqual(await h.run({ continueAfterOutputLimit: true }), {
    status: "completed",
    turns: 1,
  });
  assert.deepEqual(
    h.model.seen[1]!.map((message) => message.role),
    ["user", "assistant", "user"],
  );
  const events = await h.events();
  assert.equal(withStatus(events, "output_limit_continuation").length, 1);
  // A model call that was attempted on the cut-off context and failed
  // answered nothing: the context still ends with the cut-off message.
  const attempted = await harness("continue-later-attempted", [
    CUT_TEXT,
    { throws: "provider unavailable" },
    { text: "ends here." },
  ]);
  assert.equal((await attempted.run()).status, "checkpointed");
  assert.equal((await attempted.run()).status, "failed");
  assert.deepEqual(await attempted.run({ continueAfterOutputLimit: true }), {
    status: "completed",
    turns: 1,
  });
  assert.deepEqual(
    attempted.model.seen[2]!.map((message) => message.role),
    ["user", "assistant", "user"],
  );

  // The checkpointed turn is the first cut-off turn the option answers.
  const strict = await harness("continue-later-bound", [CUT_TEXT]);
  await strict.run();
  assert.deepEqual(
    await strict.run({ continueAfterOutputLimit: { maxConsecutive: 0 } }),
    { status: "limited", turns: 0, limit: 0, kind: "output_limit" },
  );
  assert.equal(strict.model.seen.length, 1);
});

// ---------------------------------------------------------------------------
// Providers
// ---------------------------------------------------------------------------

test("a stream that ends inside a tool call is recovered and its transcript encodes for every provider", async () => {
  // The provider sent a call's name and the start of its arguments, then
  // the stream ended with no finish reason.
  const accumulator = createChatCompletionStreamAccumulator();
  accumulator.push({
    id: "gen-1",
    model: "test-model",
    choices: [
      {
        index: 0,
        delta: {
          role: "assistant",
          tool_calls: [
            {
              index: 0,
              id: "call-b",
              type: "function",
              function: { name: "beta", arguments: RAW.slice(0, 12) },
            },
          ],
        },
      },
    ],
  });
  accumulator.push({
    id: "gen-1",
    choices: [
      {
        index: 0,
        delta: {
          tool_calls: [{ index: 0, function: { arguments: RAW.slice(12) } }],
        },
      },
    ],
  });

  const runtime = fixedRuntime();
  const journal = new MemoryJournalStore(runtime);
  const sessionId = "stream";
  await journal.append(
    sessionId,
    messageEvent({
      id: runtime.createId("msg"),
      role: "user",
      createdAt: NOW,
      content: [{ type: "text", text: "begin" }],
    }),
  );
  let calls = 0;
  const outcome = await runAgentLoop({
    sessionId,
    config: runConfig(),
    journal,
    runtime,
    actions: recordingExecutor(),
    recoverMalformedToolCalls: true,
    model: {
      async invoke() {
        calls += 1;
        return calls === 1
          ? fromOpenAIChatCompletion(accumulator.response(), {
              model: "test-model",
              runtime,
              preserveRawResponse: false,
            })
          : respond(runtime, { text: "done" });
      },
    },
  });
  assert.deepEqual(outcome, { status: "completed", turns: 2 });
  const events = await journal.read(sessionId);
  const result = withStatus(events, "malformed_call")[0]!;
  assert.deepEqual(result.metadata, {
    status: "malformed_call",
    parseError: PARSE_ERROR,
    stopReason: "unknown",
  });

  const context = projectContext(sessionId, events).messages;
  assertPaired(context);
  // The encoders refuse a malformed call unless told to send it.
  for (const encode of [toOpenAIChatInput, toOpenAIInput, toAnthropicInput]) {
    assert.throws(
      () => encode(context),
      (error: unknown) =>
        error instanceof ProviderEncodingError &&
        /cannot encode malformed tool arguments/.test(error.message),
    );
    assert.throws(
      () => encode(context, { malformedToolCalls: "send" as never }),
      TypeError,
    );
  }
  const sent = { malformedToolCalls: "encode" } as const;
  const argumentsJson = JSON.stringify({ raw: RAW });

  const chat = toOpenAIChatInput(context, sent);
  assert.deepEqual(chat[1], {
    role: "assistant",
    content: null,
    tool_calls: [
      {
        id: "call-b",
        type: "function",
        function: { name: "beta", arguments: argumentsJson },
      },
    ],
  });
  assert.equal(chat[2]!.role, "tool");
  assert.equal(chat[2]!.tool_call_id, "call-b");
  assert.match(String(chat[2]!.content), /was not run/);

  const responses = toOpenAIInput(context, sent);
  assert.deepEqual(responses[1], {
    type: "function_call",
    call_id: "call-b",
    name: "beta",
    arguments: argumentsJson,
  });
  assert.equal(responses[2]!.type, "function_call_output");
  assert.equal(responses[2]!.call_id, "call-b");

  const anthropic = toAnthropicInput(context, sent);
  assert.deepEqual(anthropic.messages[1], {
    role: "assistant",
    content: [
      { type: "tool_use", id: "call-b", name: "beta", input: { raw: RAW } },
    ],
  });
  const answer = (
    anthropic.messages[2] as { content: Array<Record<string, unknown>> }
  ).content[0]!;
  assert.equal(answer.type, "tool_result");
  assert.equal(answer.tool_use_id, "call-b");
  assert.equal(answer.is_error, true);
});

test("an invoker that does not ask the encoder to send the call fails the run loudly", async () => {
  const encoding = (options: { malformedToolCalls?: "encode" }) => {
    let calls = 0;
    const runtime = fixedRuntime();
    const model: ModelInvoker = {
      async invoke(request) {
        toOpenAIChatInput(request.context.messages, options);
        calls += 1;
        return respond(runtime, calls === 1 ? CUT_CALL : { text: "done" });
      },
    };
    return model;
  };
  const strict = await harness("encode-strict", []);
  const failed = await strict.run({
    recoverMalformedToolCalls: true,
    model: encoding({}),
  });
  assert.equal(failed.status, "failed");
  assert.match(
    (failed as { error: string }).error,
    /cannot encode malformed tool arguments/,
  );
  // Nothing was lost: the cut-off turn and its result are in the journal.
  const events = await strict.events();
  assert.equal(withStatus(events, "malformed_call").length, 1);
  assertPaired(projectContext(strict.sessionId, events).messages);

  const lenient = await harness("encode-lenient", []);
  assert.deepEqual(
    await lenient.run({
      recoverMalformedToolCalls: true,
      model: encoding({ malformedToolCalls: "encode" }),
    }),
    { status: "completed", turns: 2 },
  );
});
