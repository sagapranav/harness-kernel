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
