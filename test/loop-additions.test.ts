import assert from "node:assert/strict";
import test from "node:test";
import {
  AWAITING_AUTHORIZATION_STATUS,
  DENIED_STATUS,
  EVENT_TYPES,
  MALFORMED_CALL_STATUS,
  MemoryJournalStore,
  ModelCallError,
  OUTPUT_LIMIT_CONTINUATION_STATUS,
  foldProjection,
  isModelCallError,
  measureBudgetUsage,
  runAgentLoop,
  telemetryProjection,
  userMessage,
  type ActionExecutor,
  type ActionInvocation,
  type AgentLoopOptions,
  type CanonicalMessage,
  type HeldCall,
  type ImmutableRunConfig,
  type JournalEvent,
  type LoopMessageStatus,
  type LoopOutcome,
  type MalformedToolCallDescription,
  type OutputLimitContinuationDescription,
  type RuntimeServices,
} from "../src/index.js";
import {
  FIXED_RUNTIME_NOW,
  fixedRuntime,
  scriptedModel,
  type ScriptedModel,
  type ScriptedReplyInput,
} from "../src/testing.js";

// Contract tests for the small additions of 0.3.2 that are not guards of
// their own: the exported status strings, the `message` option of
// recoverMalformedToolCalls and continueAfterOutputLimit, the detail a thrown model call can carry, and
// the approval key on authorization events and outcomes.

const config: ImmutableRunConfig = {
  id: "additions-config",
  version: 1,
  createdAt: FIXED_RUNTIME_NOW,
  provider: { provider: "test", model: "test-model" },
  tools: [
    { name: "alpha", description: "a", inputSchema: { type: "object" } },
    { name: "beta", description: "b", inputSchema: { type: "object" } },
  ],
};

/** Arguments that stop part-way through a string, as a cut-off call does. */
const RAW = '{"path":"notes.md","content":"first line';
const PARSE_ERROR = "Unterminated string in JSON at position 39";
const CUT_CALL = {
  toolCalls: [
    {
      id: "call-cut",
      name: "alpha",
      input: { raw: RAW },
      inputParseError: PARSE_ERROR,
    },
  ],
  stopReason: "length" as const,
};

interface Harness {
  runtime: RuntimeServices;
  journal: MemoryJournalStore;
  sessionId: string;
  model: ScriptedModel;
  ran: ActionInvocation[];
  run(extra?: Partial<AgentLoopOptions>): Promise<LoopOutcome>;
  events(): Promise<JournalEvent[]>;
  messages(): Promise<CanonicalMessage[]>;
}

async function harness(
  sessionId: string,
  script: ScriptedReplyInput[],
): Promise<Harness> {
  const runtime = fixedRuntime();
  const journal = new MemoryJournalStore(runtime);
  const model = scriptedModel(script, { runtime });
  const ran: ActionInvocation[] = [];
  const actions: ActionExecutor = {
    async execute(invocation) {
      ran.push(structuredClone(invocation));
      return {
        invocationId: invocation.invocationId,
        status: "succeeded",
        content: [{ type: "text", text: `ran ${invocation.call.name}` }],
      };
    },
  };
  await journal.append(sessionId, userMessage("begin", { runtime }));
  const events = () => journal.read(sessionId);
  return {
    runtime,
    journal,
    sessionId,
    model,
    ran,
    run: (extra = {}) =>
      runAgentLoop({
        sessionId,
        config,
        journal,
        model,
        actions,
        runtime,
        ...extra,
      }),
    events,
    messages: async () =>
      (await events())
        .filter((event) => event.type === EVENT_TYPES.messageAppended)
        .map((event) => event.data.message as CanonicalMessage),
  };
}

function statuses(messages: CanonicalMessage[]): unknown[] {
  return messages
    .map((message) => message.metadata?.status)
    .filter((status) => status !== undefined);
}

function textOf(message: CanonicalMessage | undefined): string {
  assert.ok(message !== undefined, "expected a message");
  return message.content
    .flatMap((block) =>
      block.type === "tool_result"
        ? block.content.map((part) => (part.type === "text" ? part.text : ""))
        : block.type === "text"
          ? [block.text]
          : [],
    )
    .join("");
}

// ---------------------------------------------------------------------------
// metadata.status constants
// ---------------------------------------------------------------------------

test("the status constants are the strings the loop writes", async () => {
  // The values are part of every journal already written; they never change.
  assert.equal(AWAITING_AUTHORIZATION_STATUS, "awaiting_authorization");
  assert.equal(DENIED_STATUS, "denied");
  assert.equal(MALFORMED_CALL_STATUS, "malformed_call");
  assert.equal(OUTPUT_LIMIT_CONTINUATION_STATUS, "output_limit_continuation");

  // One run that makes the loop write every status it has.
  const h = await harness("statuses", [
    {
      toolCalls: [
        { id: "call-ok", name: "alpha" },
        { id: "call-denied", name: "beta" },
        { id: "call-held", name: "beta" },
      ],
    },
  ]);
  const first = await h.run({
    authorizeAction: async (invocation) =>
      invocation.call.id === "call-ok"
        ? { decision: "allow" }
        : invocation.call.id === "call-denied"
          ? { decision: "deny", reason: "frozen" }
          : { decision: "ask" },
  });
  assert.equal(first.status, "checkpointed");
  assert.deepEqual(statuses(await h.messages()), [
    "succeeded",
    DENIED_STATUS,
    AWAITING_AUTHORIZATION_STATUS,
  ]);

  const cut = await harness("statuses-cut", [
    CUT_CALL,
    { text: "a long answer that", stopReason: "length" },
    "ends here",
  ]);
  assert.deepEqual(
    await cut.run({
      recoverMalformedToolCalls: true,
      continueAfterOutputLimit: true,
    }),
    { status: "completed", turns: 3 },
  );
  assert.deepEqual(statuses(await cut.messages()), [
    MALFORMED_CALL_STATUS,
    OUTPUT_LIMIT_CONTINUATION_STATUS,
  ]);

  // The union names every value above plus the four receipt statuses.
  const known: Record<LoopMessageStatus, true> = {
    succeeded: true,
    failed: true,
    pending: true,
    unknown: true,
    awaiting_authorization: true,
    denied: true,
    malformed_call: true,
    output_limit_continuation: true,
  };
  assert.equal(Object.keys(known).length, 8);
});

// ---------------------------------------------------------------------------
// recoverMalformedToolCalls.message
// ---------------------------------------------------------------------------

const DEFAULT_MALFORMED_TEXT =
  `Tool "alpha" was not run: its arguments were incomplete or not valid JSON (${PARSE_ERROR}).` +
  ' The model output stopped with reason "length".' +
  " Send the call again with complete arguments. If the output limit cut it off, do the work in smaller steps.";

test("a host can word the result of a malformed call; the default text is unchanged", async () => {
  const plain = await harness("malformed-default", [CUT_CALL, "done"]);
  assert.deepEqual(await plain.run({ recoverMalformedToolCalls: true }), {
    status: "completed",
    turns: 2,
  });
  const defaultResult = (await plain.messages()).find(
    (message) => message.metadata?.status === MALFORMED_CALL_STATUS,
  );
  assert.equal(textOf(defaultResult), DEFAULT_MALFORMED_TEXT);
  // An options object without `message` gives the same text.
  const bounded = await harness("malformed-default", [CUT_CALL, "done"]);
  await bounded.run({ recoverMalformedToolCalls: { maxConsecutive: 1 } });
  assert.deepEqual(await bounded.events(), await plain.events());

  const asked: MalformedToolCallDescription[] = [];
  const worded = await harness("malformed-default", [CUT_CALL, "done"]);
  assert.deepEqual(
    await worded.run({
      recoverMalformedToolCalls: {
        message: (description) => {
          asked.push(structuredClone(description));
          // The hook gets a copy: editing it changes nothing journaled.
          description.call.name = "edited";
          return `write_file was cut off (${description.parseError}); split the file into parts under 200 lines.`;
        },
      },
    }),
    { status: "completed", turns: 2 },
  );
  assert.deepEqual(asked, [
    {
      call: {
        type: "tool_call",
        id: "call-cut",
        name: "alpha",
        input: { raw: RAW },
        inputParseError: PARSE_ERROR,
      },
      parseError: PARSE_ERROR,
      stopReason: "length",
    },
  ]);
  const wordedResult = (await worded.messages()).find(
    (message) => message.metadata?.status === MALFORMED_CALL_STATUS,
  )!;
  assert.equal(
    textOf(wordedResult),
    `write_file was cut off (${PARSE_ERROR}); split the file into parts under 200 lines.`,
  );
  // Only the text differs from the default run: same events, ids, metadata.
  const strip = (events: JournalEvent[]) =>
    JSON.parse(
      JSON.stringify(events, (key, value: unknown) =>
        key === "text" ? "<text>" : value,
      ),
    ) as unknown;
  assert.deepEqual(strip(await worded.events()), strip(await plain.events()));
  assert.deepEqual(wordedResult.metadata, {
    status: "malformed_call",
    parseError: PARSE_ERROR,
    stopReason: "length",
  });
  assert.equal(wordedResult.content[0]!.type, "tool_result");
  assert.equal(
    (wordedResult.content[0] as { isError: boolean; name?: string }).isError,
    true,
  );
  assert.equal(
    (wordedResult.content[0] as { isError: boolean; name?: string }).name,
    "alpha",
  );
  // The model was shown the host's text.
  assert.match(textOf(worded.model.seen[1]!.at(-1)), /^write_file was cut off/);
  assert.equal(worded.ran.length, 0);
});

test("a wording function that fails ends the run failed with the malformed call answered in the default text", async () => {
  const turn = {
    toolCalls: [{ id: "call-ok", name: "beta" }, ...CUT_CALL.toolCalls],
    stopReason: "length" as const,
  };
  for (const [label, message, problem] of [
    [
      "throws",
      () => {
        throw new Error("template missing");
      },
      "recoverMalformedToolCalls.message failed for tool call call-cut (alpha): template missing",
    ],
    [
      "empty",
      () => "",
      "recoverMalformedToolCalls.message returned an invalid text for tool call call-cut (alpha): it must be a non-empty string",
    ],
    [
      "not-a-string",
      () => ({ text: "x" }) as unknown as string,
      "recoverMalformedToolCalls.message returned an invalid text for tool call call-cut (alpha): it must be a non-empty string",
    ],
  ] as const) {
    for (const resume of ["with the option", "without the option"] as const) {
      const h = await harness(`malformed-hook-${label}`, [turn, "done"]);
      const gated: string[] = [];
      const authorizeAction: AgentLoopOptions["authorizeAction"] = async (
        invocation,
      ) => {
        gated.push(invocation.call.id);
        return { decision: "allow" };
      };
      assert.deepEqual(
        await h.run({
          recoverMalformedToolCalls: { message },
          authorizeAction,
        }),
        { status: "failed", turns: 1, error: problem },
      );
      // No call of the turn ran or was shown to the gate. The malformed
      // call has its result all the same, in the default text: left
      // unanswered, a later run without the option would execute it.
      assert.deepEqual(gated, []);
      assert.equal(h.ran.length, 0);
      const types = (await h.events()).map((event) => event.type);
      assert.deepEqual(types.slice(-4), [
        "model.call.completed",
        "message.appended",
        "message.appended",
        "run.completed",
      ]);
      const answered = (await h.messages()).at(-1)!;
      assert.equal(answered.metadata?.status, MALFORMED_CALL_STATUS);
      assert.equal(textOf(answered), DEFAULT_MALFORMED_TEXT);

      // The next run finds one call left: the well-formed one. It is
      // authorized and executed whether or not the option is still set, the
      // function is not asked again, and the malformed call never runs.
      let asked = 0;
      assert.deepEqual(
        await h.run({
          authorizeAction,
          ...(resume === "with the option"
            ? {
                recoverMalformedToolCalls: {
                  message: () => {
                    asked += 1;
                    return "send it again";
                  },
                },
              }
            : {}),
        }),
        { status: "completed", turns: 1 },
      );
      assert.equal(asked, 0);
      assert.deepEqual(gated, ["call-ok"]);
      assert.deepEqual(
        h.ran.map((invocation) => invocation.call.id),
        ["call-ok"],
      );
      // The malformed call's result was written first, so here the two
      // results are not in source order; each still names its own call.
      const results = (await h.messages()).filter(
        (candidate) => candidate.role === "tool",
      );
      assert.deepEqual(
        results.map((result) => [result.metadata?.status, textOf(result)]),
        [
          ["malformed_call", DEFAULT_MALFORMED_TEXT],
          ["succeeded", "ran beta"],
        ],
      );
      assert.deepEqual(
        results.map(
          (result) => (result.content[0] as { toolCallId: string }).toolCallId,
        ),
        ["call-cut", "call-ok"],
      );
    }
  }
});

test("a message option of the wrong kind is rejected before anything is journaled", async () => {
  const h = await harness("malformed-option", [CUT_CALL]);
  const before = await h.events();
  for (const option of [
    "recoverMalformedToolCalls",
    "continueAfterOutputLimit",
  ] as const) {
    for (const message of ["", 7, null, { text: "x" }]) {
      await assert.rejects(
        h.run({ [option]: { message } } as unknown as AgentLoopOptions),
        {
          name: "TypeError",
          message: `${option}.message must be a non-empty string or a function`,
        },
      );
    }
  }
  await assert.rejects(
    h.run({
      recoverMalformedToolCalls: {
        text: () => "x",
      } as unknown as AgentLoopOptions["recoverMalformedToolCalls"],
    }),
    {
      name: "TypeError",
      message: "recoverMalformedToolCalls.text is not an option",
    },
  );
  assert.deepEqual(await h.events(), before);
  assert.equal(h.model.seen.length, 0);
});

test("a fixed text words the result of every malformed call", async () => {
  const turn = {
    toolCalls: [
      ...CUT_CALL.toolCalls,
      { ...CUT_CALL.toolCalls[0]!, id: "call-cut-2", name: "beta" },
    ],
    stopReason: "length" as const,
  };
  const fixed = "That call was cut off. Send it again in smaller parts.";
  const h = await harness("malformed-fixed", [turn, "done"]);
  assert.deepEqual(
    await h.run({ recoverMalformedToolCalls: { message: fixed } }),
    { status: "completed", turns: 2 },
  );
  const results = (await h.messages()).filter(
    (message) => message.role === "tool",
  );
  assert.deepEqual(results.map(textOf), [fixed, fixed]);
  // Only the text is the host's: the result is the same error result.
  assert.deepEqual(results[1]!.metadata, {
    status: "malformed_call",
    parseError: PARSE_ERROR,
    stopReason: "length",
  });
  assert.equal(h.ran.length, 0);
});

const CUT_ANSWER = { text: "a long answer", stopReason: "length" as const };

test("a function words the continuation request from the cut-off answer and the count", async () => {
  const asked: OutputLimitContinuationDescription[] = [];
  const message = (cutOff: OutputLimitContinuationDescription): string => {
    asked.push(structuredClone(cutOff));
    // The function gets a copy: editing it changes nothing journaled.
    cutOff.message.content = [];
    return `Continue (request ${cutOff.consecutive}).`;
  };
  const h = await harness("continuation-function", [
    CUT_CALL,
    CUT_ANSWER,
    { text: "and more", stopReason: "length" },
    "the end",
  ]);
  assert.deepEqual(
    await h.run({
      recoverMalformedToolCalls: true,
      continueAfterOutputLimit: { message },
    }),
    { status: "completed", turns: 4 },
  );
  const messages = await h.messages();
  const requests = messages.filter(
    (candidate) =>
      candidate.metadata?.status === OUTPUT_LIMIT_CONTINUATION_STATUS,
  );
  // The count is the one `maxConsecutive` bounds: the malformed turn before
  // the first cut-off answer is part of the same streak.
  assert.deepEqual(requests.map(textOf), [
    "Continue (request 2).",
    "Continue (request 3).",
  ]);
  assert.deepEqual(
    asked.map((description) => [
      description.consecutive,
      description.message.role,
      textOf(description.message),
    ]),
    [
      [2, "assistant", "a long answer"],
      [3, "assistant", "and more"],
    ],
  );
  const cutOff = messages.find(
    (candidate) => candidate.id === asked[0]!.message.id,
  );
  assert.deepEqual(asked[0]!.message, cutOff);
  assert.equal(requests[0]!.metadata?.continuesMessageId, cutOff!.id);

  // An answer an earlier run left cut off is worded the same way, by the
  // run that continues it.
  const later = await harness("continuation-function-later", [
    CUT_ANSWER,
    "the end",
  ]);
  assert.equal((await later.run()).status, "checkpointed");
  asked.length = 0;
  assert.deepEqual(await later.run({ continueAfterOutputLimit: { message } }), {
    status: "completed",
    turns: 1,
  });
  assert.deepEqual(
    asked.map((description) => [
      description.consecutive,
      textOf(description.message),
    ]),
    [[1, "a long answer"]],
  );
  assert.equal(
    textOf(
      (await later.messages()).find(
        (candidate) =>
          candidate.metadata?.status === OUTPUT_LIMIT_CONTINUATION_STATUS,
      ),
    ),
    "Continue (request 1).",
  );
});

test("a continuation function that fails ends the run failed with no request appended, and the next run asks again", async () => {
  for (const [label, message, problem] of [
    [
      "throws",
      () => {
        throw new Error("template missing");
      },
      "continueAfterOutputLimit.message failed: template missing",
    ],
    [
      "empty",
      () => "",
      "continueAfterOutputLimit.message returned an invalid text: it must be a non-empty string",
    ],
    [
      "not-a-string",
      () => 7 as unknown as string,
      "continueAfterOutputLimit.message returned an invalid text: it must be a non-empty string",
    ],
  ] as const) {
    const h = await harness(`continuation-fails-${label}`, [
      CUT_ANSWER,
      "the end",
    ]);
    assert.deepEqual(await h.run({ continueAfterOutputLimit: { message } }), {
      status: "failed",
      turns: 1,
      error: problem,
    });
    const types = async () => (await h.events()).map((event) => event.type);
    assert.deepEqual((await types()).slice(-3), [
      "model.call.completed",
      "message.appended",
      "run.completed",
    ]);
    // A function that still fails does so again, before any model call.
    assert.deepEqual(await h.run({ continueAfterOutputLimit: { message } }), {
      status: "failed",
      turns: 0,
      error: problem,
    });
    assert.equal(h.model.seen.length, 1);
    assert.deepEqual((await types()).slice(-2), [
      "run.completed",
      "run.completed",
    ]);
    // One that works is asked about the same answer, as the first request.
    const asked: number[] = [];
    assert.deepEqual(
      await h.run({
        continueAfterOutputLimit: {
          message: ({ consecutive }) => {
            asked.push(consecutive);
            return "Go on.";
          },
        },
      }),
      { status: "completed", turns: 1 },
    );
    assert.deepEqual(asked, [1]);
    assert.equal(textOf(h.model.seen[1]!.at(-1)), "Go on.");
  }
});

// ---------------------------------------------------------------------------
// The approval key
// ---------------------------------------------------------------------------

function ofType(events: JournalEvent[], type: string): JournalEvent[] {
  return events.filter((event) => event.type === type);
}

test("the key to file an approval under is in the outcome and on both authorization events", async () => {
  const h = await harness("approvals", [
    {
      toolCalls: [
        { id: "call-a", name: "alpha" },
        { id: "call-b", name: "beta" },
      ],
    },
    "done",
  ]);
  // The host's approval store, keyed on the idempotency key.
  const approvals = new Map<string, "approved" | "rejected">();
  const shown: string[] = [];
  const gate: AgentLoopOptions["authorizeAction"] = async (invocation) => {
    const key = invocation.idempotencyKey!;
    shown.push(key);
    const answer = approvals.get(key);
    if (answer === "approved") return { decision: "allow" };
    if (answer === "rejected") return { decision: "deny", reason: "rejected" };
    return { decision: "ask", request: { tool: invocation.call.name } };
  };

  const first = await h.run({ authorizeAction: gate });
  assert.equal(first.status, "checkpointed");
  assert.deepEqual(shown, ["approvals:call-a", "approvals:call-b"]);
  let events = await h.events();
  const requests = ofType(events, EVENT_TYPES.authorizationRequested);
  const expected: HeldCall[] = [
    {
      callId: "call-a",
      idempotencyKey: "approvals:call-a",
      requestEventId: requests[0]!.id,
    },
    {
      callId: "call-b",
      idempotencyKey: "approvals:call-b",
      requestEventId: requests[1]!.id,
    },
  ];
  assert.deepEqual(first, {
    status: "checkpointed",
    turns: 1,
    reason: "2 action(s) await authorization",
    awaiting: "authorization",
    heldCallIds: ["call-a", "call-b"],
    heldCalls: expected,
  });
  // The journal alone gives a restarted host the same keys three ways: the
  // outcome, each request, and each decision.
  assert.deepEqual(
    (
      ofType(events, EVENT_TYPES.runCompleted).at(-1)!.data.outcome as {
        heldCalls: HeldCall[];
      }
    ).heldCalls,
    expected,
  );
  assert.deepEqual(
    requests.map((event) => [event.data.callId, event.data.idempotencyKey]),
    [
      ["call-a", "approvals:call-a"],
      ["call-b", "approvals:call-b"],
    ],
  );
  assert.deepEqual(
    ofType(events, EVENT_TYPES.authorizationDecided).map((event) => [
      event.data.callId,
      event.data.decision,
      event.data.idempotencyKey,
    ]),
    [
      ["call-a", "ask", "approvals:call-a"],
      ["call-b", "ask", "approvals:call-b"],
    ],
  );

  // A person answers; the host files each answer under the key it read.
  approvals.set(expected[0]!.idempotencyKey, "approved");
  approvals.set(expected[1]!.idempotencyKey, "rejected");
  shown.length = 0;
  assert.deepEqual(await h.run({ authorizeAction: gate }), {
    status: "completed",
    turns: 1,
  });
  // The resumed gate is shown the same keys, and the action runs under it.
  assert.deepEqual(shown, ["approvals:call-a", "approvals:call-b"]);
  assert.deepEqual(
    h.ran.map((invocation) => [invocation.call.id, invocation.idempotencyKey]),
    [["call-a", "approvals:call-a"]],
  );
  events = await h.events();
  assert.deepEqual(
    ofType(events, EVENT_TYPES.authorizationDecided)
      .slice(2)
      .map((event) => [event.data.decision, event.data.idempotencyKey]),
    [
      ["allow", "approvals:call-a"],
      ["deny", "approvals:call-b"],
    ],
  );
});

test("a reused call id gets its own approval key, and a hold repaired without a gate names it", async () => {
  // The provider issues `call_0` on every turn; the second one is held.
  const h = await harness("reuse", [
    { toolCalls: [{ id: "call_0", name: "alpha" }] },
    { toolCalls: [{ id: "call_0", name: "beta" }] },
    "done",
  ]);
  const outcome = await h.run({
    authorizeAction: async (invocation) =>
      invocation.call.name === "alpha"
        ? { decision: "allow" }
        : { decision: "ask" },
  });
  const request = ofType(
    await h.events(),
    EVENT_TYPES.authorizationRequested,
  )[0]!;
  assert.deepEqual(outcome, {
    status: "checkpointed",
    turns: 2,
    reason: "1 action(s) await authorization",
    awaiting: "authorization",
    heldCallIds: ["call_0"],
    heldCalls: [
      {
        callId: "call_0",
        // Not the first call's key: an approval for one is not the other's.
        idempotencyKey: "reuse:call_0#2",
        requestEventId: request.id,
      },
    ],
  });
  assert.equal(request.data.idempotencyKey, "reuse:call_0#2");
  assert.equal(h.ran[0]!.idempotencyKey, "reuse:call_0");

  // Resumed with no gate the call stays held, and the outcome still names
  // the key and the same request.
  assert.deepEqual(await h.run(), { ...outcome, turns: 0 });

  // A journal written by 0.3.1 has an `ask` with no key on it. The repair
  // that finishes its request works the key out from the journal.
  const old = await harness("old-ask", []);
  await old.journal.append(old.sessionId, {
    category: "context",
    type: EVENT_TYPES.messageAppended,
    affectsContext: true,
    turnId: "turn-crashed",
    data: {
      message: {
        id: "msg-crashed",
        role: "assistant",
        createdAt: FIXED_RUNTIME_NOW,
        content: [
          { type: "tool_call", id: "call-a", name: "alpha", input: {} },
        ],
      },
    },
  });
  await old.journal.append(old.sessionId, {
    category: "trace",
    type: EVENT_TYPES.authorizationDecided,
    turnId: "turn-crashed",
    data: { callId: "call-a", toolName: "alpha", decision: "ask" },
  });
  const repaired = await old.run();
  const created = ofType(
    await old.events(),
    EVENT_TYPES.authorizationRequested,
  );
  assert.equal(created.length, 1);
  assert.equal(created[0]!.data.idempotencyKey, "old-ask:call-a");
  assert.deepEqual((repaired as { heldCalls?: HeldCall[] }).heldCalls, [
    {
      callId: "call-a",
      idempotencyKey: "old-ask:call-a",
      requestEventId: created[0]!.id,
    },
  ]);
});

test("an outcome with nothing held has no heldCalls, and no gate means no key is journaled", async () => {
  const pending = await harness("no-hold", [
    { toolCalls: [{ id: "call-a", name: "alpha" }] },
  ]);
  const outcome = await pending.run({
    actions: {
      async execute(invocation) {
        return {
          invocationId: invocation.invocationId,
          status: "pending",
          content: [{ type: "text", text: "queued" }],
        };
      },
    },
  });
  assert.deepEqual(outcome, {
    status: "checkpointed",
    turns: 1,
    reason: "an action requires postcondition reconciliation",
  });
  assert.equal(
    ofType(await pending.events(), EVENT_TYPES.authorizationDecided).length,
    0,
  );
});

// ---------------------------------------------------------------------------
// ModelCallError: detail on a thrown model call
// ---------------------------------------------------------------------------

const PLACEHOLDER_TELEMETRY = {
  provider: "test",
  model: "test-model",
  latencyMs: 0,
  usage: { inputTokens: 0, outputTokens: 0 },
  stopReason: "error",
};

function completions(events: JournalEvent[]): Array<Record<string, unknown>> {
  return ofType(events, EVENT_TYPES.modelCallCompleted).map(
    (event) => event.data,
  );
}

test("any thrown value that is not a ModelCallError journals exactly what it did", async () => {
  class HttpError extends Error {
    // Looks like the new class; is not it.
    readonly detail = { status: 429 };
    readonly latencyMs = 12;
    readonly telemetry = { costUsd: 1 };
  }
  const h = await harness("thrown-plain", [
    { throws: "connection reset" },
    { throws: new HttpError("rate limited") },
    { throws: { code: "ECONNRESET" } },
    "done",
  ]);
  assert.deepEqual(await h.run({ modelRetryDelayMs: () => 0 }), {
    status: "completed",
    turns: 1,
  });
  const failed = completions(await h.events()).slice(0, 3);
  for (const data of failed) {
    assert.deepEqual(Object.keys(data), ["error", "telemetry"]);
    assert.deepEqual(data.telemetry, PLACEHOLDER_TELEMETRY);
  }
  assert.deepEqual(
    failed.map((data) => data.error),
    ["connection reset", "rate limited", "[object Object]"],
  );
  // Free to the budget and to the projection, as before.
  const events = await h.events();
  assert.equal(measureBudgetUsage(events).costUsd, 0);
  assert.equal(
    foldProjection(h.sessionId, events, telemetryProjection).state
      .thrownModelCalls,
    3,
  );
});

test("a ModelCallError journals its detail, latency and telemetry under failure", async () => {
  const cause = new Error("socket hang up");
  const outage = new ModelCallError("stream ended after 900 s", {
    detail: { kind: "stream_cut", httpStatus: 200, bytes: 48_213 },
    latencyMs: 900_000,
    telemetry: {
      requestId: "req_123",
      servedModel: "test-model-0613",
      upstreamProvider: "Example",
      usage: { inputTokens: 1200, outputTokens: 4096, cacheReadTokens: 800 },
      costUsd: 0.07,
    },
    cause,
  });
  assert.equal(outage.name, "ModelCallError");
  assert.equal(outage.message, "stream ended after 900 s");
  assert.equal(outage.cause, cause);
  assert.ok(outage instanceof Error);

  const seen: Array<{ error: unknown; attempt: number }> = [];
  const h = await harness("thrown-detail", [
    { throws: outage },
    { throws: new ModelCallError("rate limited") },
    "done",
  ]);
  assert.deepEqual(
    await h.run({
      modelRetryDelayMs: (error, attempt) => {
        seen.push({ error, attempt });
        // The policy reads the detail instead of parsing the message.
        return error instanceof ModelCallError ? 0 : null;
      },
    }),
    { status: "completed", turns: 1 },
  );
  // The retry hook is handed the very object the invoker threw.
  assert.equal(seen.length, 2);
  assert.equal(seen[0]!.error, outage);
  assert.equal(seen[0]!.attempt, 1);
  assert.equal(seen[1]!.attempt, 2);

  const events = await h.events();
  const [first, second, answered] = completions(events);
  assert.deepEqual(first, {
    // What every reader already sees for a thrown call, unchanged.
    error: "stream ended after 900 s",
    telemetry: PLACEHOLDER_TELEMETRY,
    // What the host knew, verbatim. The cause is not journaled.
    failure: {
      detail: { kind: "stream_cut", httpStatus: 200, bytes: 48_213 },
      latencyMs: 900_000,
      telemetry: {
        requestId: "req_123",
        servedModel: "test-model-0613",
        upstreamProvider: "Example",
        usage: { inputTokens: 1200, outputTokens: 4096, cacheReadTokens: 800 },
        costUsd: 0.07,
      },
    },
  });
  // The class alone, with nothing to add, still marks the event.
  assert.deepEqual(second, {
    error: "rate limited",
    telemetry: PLACEHOLDER_TELEMETRY,
    failure: {},
  });
  assert.equal("failure" in answered!, false);
  // Nothing about the failure reaches the model.
  assert.equal(JSON.stringify(h.model.seen).includes("stream_cut"), false);

  // Without a retry policy the run ends failed with the message, as before.
  const once = await harness("thrown-detail-once", [{ throws: outage }]);
  assert.deepEqual(await once.run(), {
    status: "failed",
    turns: 1,
    error: "stream ended after 900 s",
  });
});

test("a detail property left undefined is journaled as absent, and what is not JSON is still refused", async () => {
  class Status {
    code = 503;
  }
  const circular: Record<string, unknown> = { kind: undefined };
  circular.self = circular;
  const details: unknown[] = [
    // The natural way to write an optional field.
    { kind: "http", httpStatus: undefined },
    {
      kind: "stream_cut",
      response: { status: 200, retryAfter: undefined },
      chunks: [{ bytes: 10, note: undefined }],
    },
    // Still not JSON, whatever else the object holds.
    { kind: "http", parse: () => 1, httpStatus: undefined },
    { kind: "http", at: 10n },
    { kind: "http", headers: [undefined] },
    { kind: "http", status: new Status() },
    circular,
    Object.defineProperty({ kind: "http" }, "status", {
      get: () => 503,
      enumerable: true,
    }),
  ];
  const h = await harness("thrown-undefined", [
    ...details.map((detail) => ({
      throws: new ModelCallError("failed", {
        detail,
        // The same rule for a telemetry field the kernel does not know.
        telemetry: { region: { name: "eu", zone: undefined } } as never,
      }),
    })),
    "done",
  ]);
  assert.deepEqual(await h.run({ modelRetryDelayMs: () => 0 }), {
    status: "completed",
    turns: 1,
  });
  const failures = completions(await h.events())
    .slice(0, details.length)
    .map((data) => data.failure as { detail?: unknown; invalid?: string[] });
  for (const failure of failures) {
    assert.deepEqual((failure as { telemetry?: unknown }).telemetry, {
      region: { name: "eu" },
    });
  }
  assert.deepEqual(
    failures.map((failure) => [failure.detail, failure.invalid]),
    [
      [{ kind: "http" }, undefined],
      [
        {
          kind: "stream_cut",
          response: { status: 200 },
          chunks: [{ bytes: 10 }],
        },
        undefined,
      ],
      [
        undefined,
        ["detail is not durable JSON: $.parse is not JSON-serializable"],
      ],
      [
        undefined,
        ["detail is not durable JSON: $.at is not JSON-serializable"],
      ],
      [
        undefined,
        ["detail is not durable JSON: $.headers[0] is not JSON-serializable"],
      ],
      [
        undefined,
        ["detail is not durable JSON: $.status must be a plain object"],
      ],
      [undefined, ["detail is not durable JSON: $.self contains a cycle"]],
      [
        undefined,
        [
          "detail is not durable JSON: $.status must be an enumerable data property",
        ],
      ],
    ],
  );
  // The detail on the error object itself is the host's, untouched.
  assert.deepEqual(details[0], { kind: "http", httpStatus: undefined });
});

test("a ModelCallError from another copy of the kernel is recognised by its mark, not by instanceof", async () => {
  // A second copy of the kernel in one process: the same module loaded
  // under another URL, as a duplicate in node_modules would be.
  const specifier = "../src/loop.js?second-copy";
  const second = (await import(specifier)) as typeof import("../src/loop.js");
  assert.notEqual(second.ModelCallError, ModelCallError);
  const foreign = new second.ModelCallError("rate limited", {
    detail: { httpStatus: 429 },
    telemetry: { requestId: "req_other_copy" },
  });
  assert.equal(foreign instanceof ModelCallError, false);
  assert.equal(isModelCallError(foreign), true);
  assert.equal(second.isModelCallError(new ModelCallError("x")), true);
  assert.equal(isModelCallError(new ModelCallError("x")), true);
  // A subclass, and any error that carries the mark.
  class Throttled extends ModelCallError {}
  assert.equal(isModelCallError(new Throttled("x")), true);
  const lookAlike = Object.assign(new Error("from elsewhere"), {
    [Symbol.for("@sagapranav/harness-kernel/ModelCallError")]: true,
    detail: { httpStatus: 500 },
  });
  assert.equal(isModelCallError(lookAlike), true);
  // Everything else is not one, and nothing makes the check throw.
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  for (const other of [
    new Error("plain"),
    { name: "ModelCallError", message: "named like one" },
    null,
    undefined,
    "ModelCallError",
    proxy,
  ]) {
    assert.equal(isModelCallError(other), false);
  }

  // The loop journals the foreign error's failure, and the retry hook can
  // tell what it is the same way.
  const seen: boolean[] = [];
  const h = await harness("thrown-foreign", [
    { throws: foreign },
    { throws: lookAlike },
    "done",
  ]);
  assert.deepEqual(
    await h.run({
      modelRetryDelayMs: (error) => {
        seen.push(isModelCallError(error));
        return 0;
      },
    }),
    { status: "completed", turns: 1 },
  );
  assert.deepEqual(seen, [true, true]);
  assert.deepEqual(
    completions(await h.events())
      .slice(0, 2)
      .map((data) => [data.error, data.failure]),
    [
      [
        "rate limited",
        {
          detail: { httpStatus: 429 },
          telemetry: { requestId: "req_other_copy" },
        },
      ],
      ["from elsewhere", { detail: { httpStatus: 500 } }],
    ],
  );
});

test("a ModelCallError field that cannot be journaled is left out and named, and the run goes on", async () => {
  const circular: Record<string, unknown> = {};
  circular.self = circular;
  const h = await harness("thrown-invalid", [
    {
      throws: new ModelCallError("bad detail", {
        detail: { when: 10n },
        latencyMs: 250,
        telemetry: { costUsd: 0.5 },
      }),
    },
    {
      throws: new ModelCallError("bad figures", {
        detail: { kind: "http", status: 503 },
        latencyMs: -1,
        telemetry: { costUsd: -2 },
      }),
    },
    {
      throws: new ModelCallError("bad usage", {
        detail: circular,
        telemetry: {
          usage: { outputTokens: 1.5 },
        },
      }),
    },
    {
      throws: new ModelCallError("not telemetry", {
        telemetry: "fast" as unknown as { costUsd: number },
      }),
    },
    { text: "done", costUsd: 0 },
  ]);
  assert.deepEqual(await h.run({ modelRetryDelayMs: () => 0 }), {
    status: "completed",
    turns: 1,
  });
  const failures = completions(await h.events())
    .slice(0, 4)
    .map((data) => data.failure);
  assert.deepEqual(failures, [
    {
      latencyMs: 250,
      telemetry: { costUsd: 0.5 },
      invalid: ["detail is not durable JSON: $.when is not JSON-serializable"],
    },
    {
      detail: { kind: "http", status: 503 },
      invalid: [
        "latencyMs must be a non-negative finite number",
        "telemetry costUsd must be a non-negative finite number",
      ],
      unpriced: "telemetry costUsd must be a non-negative finite number",
    },
    {
      invalid: [
        "detail is not durable JSON: $.self contains a cycle",
        "telemetry outputTokens must be a non-negative safe integer",
      ],
      unpriced:
        "telemetry outputTokens must be a non-negative safe integer, and no costUsd was given",
    },
    {
      invalid: ["telemetry must be an object"],
      unpriced: "telemetry must be an object",
    },
  ]);
  // The valid cost was counted. The three calls whose cost cannot be read
  // are unpriced, not free, for the budget and the projection alike.
  const usage = measureBudgetUsage(await h.events());
  assert.equal(usage.costUsd, 0.5);
  const ids = (await h.events())
    .filter((event) => event.type === EVENT_TYPES.modelCallCompleted)
    .map((event) => event.id);
  assert.deepEqual(usage.unpriced, [
    {
      eventId: ids[1],
      reason:
        "it threw a ModelCallError whose cost cannot be read (telemetry costUsd must be a non-negative finite number)",
    },
    {
      eventId: ids[2],
      reason:
        "it threw a ModelCallError whose cost cannot be read (telemetry outputTokens must be a non-negative safe integer, and no costUsd was given)",
    },
    {
      eventId: ids[3],
      reason:
        "it threw a ModelCallError whose cost cannot be read (telemetry must be an object)",
    },
  ]);
  const { state } = foldProjection(
    "thrown-invalid",
    await h.events(),
    telemetryProjection,
  );
  assert.equal(state.costUsd, 0.5);
  assert.equal(state.unpricedModelCalls, 3);
  assert.equal(state.thrownModelCalls, 4);
});

test("one bad figure in a ModelCallError's telemetry does not cost the rest", async () => {
  const throwing = {
    get costUsd(): number {
      throw new Error("no price table");
    },
    usage: { inputTokens: 5 },
  };
  const h = await harness("thrown-fields", [
    {
      // A fractional count beside a valid cost: the cost stands.
      throws: new ModelCallError("one bad figure", {
        telemetry: {
          costUsd: 5,
          requestId: "req_1",
          servedModel: 7 as unknown as string,
          usage: { inputTokens: 1000, outputTokens: 12.5 },
        },
      }),
    },
    {
      // latencyMs is not a telemetry field of a failure; it is never kept.
      throws: new ModelCallError("latency in the wrong place", {
        telemetry: {
          latencyMs: 900,
          providerMetadata: { region: "eu" },
          usage: { cacheWrites: 4n, cacheReadTokens: 3 },
        } as never,
      }),
    },
    {
      // A field that throws when read is that field's problem only.
      throws: new ModelCallError("a getter throws", { telemetry: throwing }),
    },
    { text: "done", costUsd: 0 },
  ]);
  assert.deepEqual(await h.run({ modelRetryDelayMs: () => 0 }), {
    status: "completed",
    turns: 1,
  });
  const failures = completions(await h.events())
    .slice(0, 3)
    .map((data) => data.failure);
  assert.deepEqual(failures, [
    {
      telemetry: {
        costUsd: 5,
        requestId: "req_1",
        usage: { inputTokens: 1000 },
      },
      invalid: [
        "telemetry servedModel must be a string",
        "telemetry outputTokens must be a non-negative safe integer",
      ],
    },
    {
      telemetry: {
        providerMetadata: { region: "eu" },
        usage: { cacheReadTokens: 3 },
      },
      invalid: [
        "telemetry latencyMs is not read; give latencyMs on the error itself",
        "telemetry usage.cacheWrites is not durable JSON: $ is not JSON-serializable",
      ],
    },
    {
      telemetry: { usage: { inputTokens: 5 } },
      invalid: ["telemetry costUsd could not be read: no price table"],
      unpriced: "telemetry costUsd could not be read: no price table",
    },
  ]);
  const usage = measureBudgetUsage(await h.events());
  assert.equal(usage.costUsd, 5);
  // The second reported tokens and no cost; the third a cost nobody can read.
  assert.deepEqual(
    usage.unpriced.map((entry) => entry.reason),
    [
      "it threw a ModelCallError that reported usage and no costUsd, and no priceModelCall was supplied",
      "it threw a ModelCallError whose cost cannot be read (telemetry costUsd could not be read: no price table)",
    ],
  );
});

test("a thrown call is free unless its ModelCallError says what it consumed, and the projection agrees", async () => {
  const billed = (costUsd: number | undefined, outputTokens = 100) =>
    new ModelCallError("stream cut", {
      latencyMs: 2_000,
      telemetry: {
        usage: { inputTokens: 1000, outputTokens, reasoningTokens: 7 },
        ...(costUsd === undefined ? {} : { costUsd }),
      },
    });
  const retry = { modelRetryDelayMs: () => 0 };
  /** The projection's figures are the budget's, at every prefix. */
  const agree = (sessionId: string, events: JournalEvent[]) => {
    for (let cut = 0; cut <= events.length; cut += 1) {
      const prefix = events.slice(0, cut);
      const usage = measureBudgetUsage(prefix);
      const { state } = foldProjection(sessionId, prefix, telemetryProjection);
      assert.equal(state.costUsd, usage.costUsd, `${sessionId} cost at ${cut}`);
      assert.equal(
        state.unpricedModelCalls,
        usage.unpriced.length,
        `${sessionId} unpriced at ${cut}`,
      );
      // Both read the same tokens: accepted calls plus what a failure
      // reported. (A rejected response is the one place they differ, and
      // none is journaled here.)
      assert.equal(
        state.inputTokens + state.outputTokens,
        usage.tokens,
        `${sessionId} tokens at ${cut}`,
      );
    }
    return foldProjection(sessionId, events, telemetryProjection);
  };

  // A reported cost is counted by both, and the call is still a thrown one.
  // Tokens reported with no cost are a call that may have been billed.
  const priced = await harness("thrown-cost", [
    { throws: billed(0.25) },
    { throws: billed(undefined, 40) },
    { text: "done", costUsd: 0.5, usage: { inputTokens: 10, outputTokens: 2 } },
  ]);
  assert.deepEqual(await priced.run(retry), { status: "completed", turns: 1 });
  const summary = agree("thrown-cost", await priced.events());
  assert.equal(summary.version, 4);
  assert.equal(summary.state.costUsd, 0.75);
  // The unpriced thrown call is in both counts.
  assert.equal(summary.state.unpricedModelCalls, 1);
  assert.equal(summary.state.thrownModelCalls, 2);
  assert.equal(summary.state.lastModelCallThrown, false);
  assert.equal(summary.state.modelCalls, 3);
  assert.equal(summary.state.stopReasons.error, 2);
  // What the two failures reported is in the sums.
  assert.equal(summary.state.inputTokens, 1000 + 1000 + 10);
  assert.equal(summary.state.outputTokens, 100 + 40 + 2);
  assert.equal(summary.state.reasoningTokens, 14);
  assert.equal(summary.state.latencyMs, 4_000);
  const unpricedEvent = (await priced.events()).filter(
    (event) => event.type === EVENT_TYPES.modelCallCompleted,
  )[1]!;
  assert.deepEqual(measureBudgetUsage(await priced.events()), {
    costUsd: 0.75,
    tokens: 1000 + 100 + 1000 + 40 + 10 + 2,
    actions: 0,
    modelCalls: 3,
    modelCallsStarted: 3,
    unpriced: [
      {
        eventId: unpricedEvent.id,
        reason:
          "it threw a ModelCallError that reported usage and no costUsd, and no priceModelCall was supplied",
      },
    ],
  });
  // With a pricing hook the same call is priced: the hook is given the
  // placeholder telemetry overlaid with what the error reported.
  const asked: unknown[] = [];
  const hooked = measureBudgetUsage(await priced.events(), {
    priceModelCall: (telemetry) => {
      asked.push(telemetry);
      return (telemetry.usage.inputTokens + telemetry.usage.outputTokens) / 1e4;
    },
  });
  assert.deepEqual(asked, [
    {
      provider: "test",
      model: "test-model",
      latencyMs: 2_000,
      stopReason: "error",
      usage: { inputTokens: 1000, outputTokens: 40, reasoningTokens: 7 },
    },
  ]);
  assert.equal(hooked.costUsd, 0.75 + 0.104);
  assert.deepEqual(hooked.unpriced, []);

  // A cost budget is stopped by what failed calls reported...
  const capped = await harness("thrown-cost-capped", [
    { throws: billed(0.6) },
    { throws: billed(0.6) },
    "never reached",
  ]);
  const budget = { maxCostUsd: 1 };
  assert.equal((await capped.run({ budget })).status, "failed");
  assert.equal((await capped.run({ budget })).status, "failed");
  assert.deepEqual(await capped.run({ budget }), {
    status: "limited",
    turns: 0,
    limit: 1,
    kind: "cost",
  });
  assert.equal(capped.model.seen.length, 2);
  agree("thrown-cost-capped", await capped.events());

  // ...by tokens a failed call reported with no cost, once priced...
  const pricedByHook = await harness("thrown-usage-priced", [
    { throws: billed(undefined, 4096) },
    "never reached",
  ]);
  const withHook = {
    maxCostUsd: 1,
    priceModelCall: () => 5.04,
  };
  assert.equal((await pricedByHook.run({ budget: withHook })).status, "failed");
  assert.deepEqual(await pricedByHook.run({ budget: withHook }), {
    status: "limited",
    turns: 0,
    limit: 1,
    kind: "cost",
  });
  assert.equal(pricedByHook.model.seen.length, 1);

  // ...and cannot be enforced when nobody can say what those tokens cost:
  // unknown is never counted as zero.
  for (const [name, error] of [
    ["thrown-usage-unpriced", billed(undefined)],
    ["thrown-cost-unreadable", billed(Number.NaN)],
  ] as const) {
    const unknown = await harness(name, [{ throws: error }, "never reached"]);
    // The unreadable cost is unpriced even with a hook; usage alone is
    // unpriced only without one.
    const bound =
      name === "thrown-cost-unreadable" ? withHook : { maxCostUsd: 1 };
    assert.equal((await unknown.run({ budget: bound })).status, "failed");
    const again = await unknown.run({ budget: bound });
    assert.equal(again.status, "failed");
    assert.match(
      (again as { error: string }).error,
      name === "thrown-cost-unreadable"
        ? /^budget\.maxCostUsd cannot be enforced: the cost of model call \S+ is unknown \(it threw a ModelCallError whose cost cannot be read \(telemetry costUsd must be a non-negative finite number\)\)$/
        : /^budget\.maxCostUsd cannot be enforced: the cost of model call \S+ is unknown \(it threw a ModelCallError that reported usage and no costUsd, and no priceModelCall was supplied\)$/,
    );
    assert.equal(unknown.model.seen.length, 1);
    agree(name, await unknown.events());
  }

  // A ModelCallError that reports no cost and no tokens is free, as a
  // plain throw is: nothing says the call consumed anything.
  const free = await harness("thrown-free", [
    { throws: new ModelCallError("no telemetry") },
    {
      throws: new ModelCallError("an id only", {
        telemetry: { requestId: "r" },
      }),
    },
    {
      throws: new ModelCallError("zeros", {
        telemetry: { usage: { inputTokens: 0, outputTokens: 0 } },
      }),
    },
    { throws: new Error("plain") },
    { text: "done", costUsd: 0.1 },
  ]);
  assert.deepEqual(await free.run({ ...retry, budget: { maxCostUsd: 1 } }), {
    status: "completed",
    turns: 1,
  });
  const freeSummary = agree("thrown-free", await free.events());
  assert.equal(freeSummary.state.costUsd, 0.1);
  assert.equal(freeSummary.state.unpricedModelCalls, 0);
  assert.equal(freeSummary.state.thrownModelCalls, 4);

  // Reported tokens count toward a token budget, and the retry that would
  // follow is not made once the bound is reached.
  const tokens = await harness("thrown-tokens", [
    { throws: billed(undefined, 500) },
    "never reached",
  ]);
  assert.deepEqual(
    await tokens.run({ ...retry, budget: { maxTokens: 1500 } }),
    { status: "limited", turns: 1, limit: 1500, kind: "tokens" },
  );
  assert.equal(tokens.model.seen.length, 1);
  agree("thrown-tokens", await tokens.events());
});

test("the budget is checked before each retry of a model call", async () => {
  const billed = () =>
    new ModelCallError("stream cut", {
      telemetry: {
        costUsd: 2,
        usage: { inputTokens: 1000, outputTokens: 4096 },
      },
    });
  const exceeded = async (h: Harness) =>
    (await h.events())
      .filter((event) => event.type === EVENT_TYPES.budgetExceeded)
      .map((event) => event.data);

  // Every attempt fails and is billed; the host would retry five times.
  const attempts: number[] = [];
  const waits: number[] = [];
  const cost = await harness("retry-cost", [
    { throws: billed() },
    { throws: billed() },
    { throws: billed() },
  ]);
  assert.deepEqual(
    await cost.run({
      budget: { maxCostUsd: 1, maxTokens: 100, maxModelCalls: 2 },
      modelRetryDelayMs: (_error, attempt) => {
        attempts.push(attempt);
        return attempt < 6 ? 0 : null;
      },
    }),
    // The turn that was under way is counted.
    { status: "limited", turns: 1, limit: 1, kind: "cost" },
  );
  // One call was made: its cost reached the bound, so no retry started.
  assert.equal(cost.model.seen.length, 1);
  assert.deepEqual(attempts, [1]);
  assert.deepEqual(await exceeded(cost), [
    {
      kind: "cost",
      limit: 1,
      measured: 2,
      scope: "session",
      usage: {
        costUsd: 2,
        tokens: 5096,
        actions: 0,
        modelCalls: 1,
        modelCallsStarted: 1,
      },
    },
  ]);
  assert.deepEqual(
    (await cost.events()).slice(-3).map((event) => event.type),
    ["model.call.completed", "budget.exceeded", "run.completed"],
  );

  // A bound on model calls counts each attempt.
  const calls = await harness("retry-calls", [
    { throws: new Error("down") },
    { throws: new Error("down") },
    { throws: new Error("down") },
  ]);
  assert.deepEqual(
    await calls.run({
      budget: { maxModelCalls: 2 },
      modelRetryDelayMs: () => 0,
    }),
    { status: "limited", turns: 1, limit: 2, kind: "model_calls" },
  );
  assert.equal(calls.model.seen.length, 2);

  // A retry that the budget stops is not waited for.
  const waited = await harness("retry-wait", [
    { throws: billed() },
    "never reached",
  ]);
  const before = Date.now();
  assert.equal(
    (
      await waited.run({
        budget: { maxCostUsd: 1 },
        modelRetryDelayMs: () => {
          waits.push(60_000);
          return 60_000;
        },
      })
    ).status,
    "limited",
  );
  assert.deepEqual(waits, [60_000]);
  assert.ok(Date.now() - before < 5_000);

  // A failed attempt whose cost is unknown stops a cost budget the same
  // way a turn boundary does: it cannot be enforced.
  const unknown = await harness("retry-unpriced", [
    {
      throws: new ModelCallError("stream cut", {
        telemetry: { usage: { outputTokens: 4096 } },
      }),
    },
    "never reached",
  ]);
  const stopped = await unknown.run({
    budget: { maxCostUsd: 1 },
    modelRetryDelayMs: () => 0,
  });
  assert.equal(stopped.status, "failed");
  assert.equal(stopped.turns, 1);
  assert.match(
    (stopped as { error: string }).error,
    /^budget\.maxCostUsd cannot be enforced: the cost of model call \S+ is unknown/,
  );
  assert.equal(unknown.model.seen.length, 1);

  // The host that does not retry gets the failure, not a limit.
  const noRetry = await harness("retry-none", [{ throws: billed() }]);
  assert.deepEqual(await noRetry.run({ budget: { maxCostUsd: 1 } }), {
    status: "failed",
    turns: 1,
    error: "stream cut",
  });
  assert.deepEqual(await exceeded(noRetry), []);
});

test("a thrown call that reports nothing is retried under a budget exactly as without one", async () => {
  // What 0.3.1 could bound (cost, tokens, actions) a plain thrown call
  // never adds to, so the check before a retry cannot fire for it: the
  // journal is the one written with no budget at all.
  const script = (): ScriptedReplyInput[] => [
    { throws: new Error("down") },
    { throws: "still down" },
    { text: "up", costUsd: 0.25, usage: { inputTokens: 40, outputTokens: 2 } },
  ];
  const plain = await harness("retry-same", script());
  const bounded = await harness("retry-same", script());
  const retry = { modelRetryDelayMs: () => 0 };
  assert.deepEqual(await plain.run(retry), { status: "completed", turns: 1 });
  assert.deepEqual(
    await bounded.run({
      ...retry,
      budget: { maxCostUsd: 0.25, maxTokens: 42, maxActions: 1 },
    }),
    { status: "completed", turns: 1 },
  );
  assert.deepEqual(await bounded.events(), await plain.events());
  assert.equal(bounded.model.seen.length, 3);
});
