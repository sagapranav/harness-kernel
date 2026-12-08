import assert from "node:assert/strict";
import test from "node:test";
import {
  AWAITING_AUTHORIZATION_STATUS,
  DENIED_STATUS,
  EVENT_TYPES,
  FIXED_RUNTIME_NOW,
  MALFORMED_CALL_STATUS,
  MemoryJournalStore,
  OUTPUT_LIMIT_CONTINUATION_STATUS,
  fixedRuntime,
  runAgentLoop,
  scriptedModel,
  userMessage,
  type ActionExecutor,
  type ActionInvocation,
  type AgentLoopOptions,
  type CanonicalMessage,
  type ImmutableRunConfig,
  type JournalEvent,
  type LoopMessageStatus,
  type LoopOutcome,
  type MalformedToolCallDescription,
  type RuntimeServices,
  type ScriptedModel,
  type ScriptedReplyInput,
} from "../src/index.js";

// Contract tests for the small additions of 0.3.2 that are not guards of
// their own: the exported status strings, the wording hook of
// recoverMalformedToolCalls, the detail a thrown model call can carry, and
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
  await journal.append(sessionId, userMessage("begin", runtime));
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

test("a wording hook that fails ends the run failed before any call of the turn runs", async () => {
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
    const h = await harness(`malformed-hook-${label}`, [turn, "done"]);
    const gated: string[] = [];
    const authorizeAction: AgentLoopOptions["authorizeAction"] = async (
      invocation,
    ) => {
      gated.push(invocation.call.id);
      return { decision: "allow" };
    };
    assert.deepEqual(
      await h.run({ recoverMalformedToolCalls: { message }, authorizeAction }),
      { status: "failed", turns: 1, error: problem },
    );
    // Nothing of the turn ran or was even shown to the gate.
    assert.deepEqual(gated, []);
    assert.equal(h.ran.length, 0);
    const types = (await h.events()).map((event) => event.type);
    assert.deepEqual(types.slice(-3), [
      "model.call.completed",
      "message.appended",
      "run.completed",
    ]);

    // The failure is the crash table's "journal ends after the assistant
    // message" row. A later run repairs it, and a hook that still fails
    // fails again without running the sibling call.
    assert.deepEqual(
      await h.run({ recoverMalformedToolCalls: { message }, authorizeAction }),
      { status: "failed", turns: 0, error: problem },
    );
    assert.equal(h.ran.length, 0);
    const repaired: MalformedToolCallDescription[] = [];
    assert.deepEqual(
      await h.run({
        authorizeAction,
        recoverMalformedToolCalls: {
          message: (description) => {
            repaired.push(description);
            return "send it again";
          },
        },
      }),
      { status: "completed", turns: 1 },
    );
    // Crash repair reads the stop reason from the journal.
    assert.equal(repaired.length, 1);
    assert.equal(repaired[0]!.stopReason, "length");
    assert.deepEqual(gated, ["call-ok"]);
    assert.deepEqual(
      h.ran.map((invocation) => invocation.call.id),
      ["call-ok"],
    );
    const results = (await h.messages()).filter(
      (candidate) => candidate.role === "tool",
    );
    assert.deepEqual(
      results.map((result) => [result.metadata?.status, textOf(result)]),
      [
        ["succeeded", "ran beta"],
        ["malformed_call", "send it again"],
      ],
    );
  }
});

test("a message option of the wrong kind is rejected before anything is journaled", async () => {
  const h = await harness("malformed-option", [CUT_CALL]);
  const before = await h.events();
  await assert.rejects(
    h.run({
      recoverMalformedToolCalls: {
        message: "fixed text",
      } as unknown as AgentLoopOptions["recoverMalformedToolCalls"],
    }),
    {
      name: "TypeError",
      message: "recoverMalformedToolCalls.message must be a function",
    },
  );
  // The continuation's message is a fixed text, as before.
  await assert.rejects(
    h.run({
      continueAfterOutputLimit: {
        message: () => "go on",
      } as unknown as AgentLoopOptions["continueAfterOutputLimit"],
    }),
    {
      name: "TypeError",
      message: "continueAfterOutputLimit.message must be a non-empty string",
    },
  );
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
