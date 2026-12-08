import {
  EVENT_TYPES,
  MemoryMailboxStore,
  ModelCallError,
  SessionManager,
  compactionEvent,
  createMemoryStorage,
  environmentEvent,
  evaluationEvent,
  feedbackEvent,
  runAgentLoop,
  workspaceChangeEvent,
  type ActionExecutor,
  type AgentLoopOptions,
  type ImmutableRunConfig,
  type JournalEvent,
  type LoopOutcome,
} from "../../src/index.js";
import {
  fixedRuntime,
  scriptedModel,
  userMessage,
  type ScriptedReplyInput,
} from "../../src/testing.js";

/**
 * One session that makes the kernel write every event type it has, through
 * every loop option, with a fixed runtime so the journal is reproducible.
 * Tests that must hold for "anything the kernel writes" read it instead of
 * each building a partial one.
 */
export interface KitchenSink {
  sessionId: string;
  childSessionId: string;
  events: JournalEvent[];
  childEvents: JournalEvent[];
  outcomes: LoopOutcome[];
}

export async function kitchenSink(): Promise<KitchenSink> {
  const runtime = fixedRuntime();
  const storage = createMemoryStorage(runtime);
  const sessions = new SessionManager(
    storage.journal,
    storage.sessions,
    runtime,
  );
  const mailbox = new MemoryMailboxStore(runtime);
  const now = runtime.nowIso();
  const config = (version: number): ImmutableRunConfig => ({
    id: "sink-config",
    version,
    createdAt: now,
    provider: { provider: "test", model: "test-model" },
    systemPrompt: "be brief",
    tools: [
      { name: "alpha", description: "a", inputSchema: { type: "object" } },
      { name: "beta", description: "b", inputSchema: { type: "object" } },
    ],
  });
  const session = await sessions.create(config(1), { id: "sink" });
  const sessionId = session.id;
  const journal = storage.journal;
  const outcomes: LoopOutcome[] = [];

  const actions: ActionExecutor = {
    async execute(invocation) {
      if (invocation.call.name === "beta") throw new Error("disk full");
      return {
        invocationId: invocation.invocationId,
        status: invocation.call.id === "call-pending" ? "pending" : "succeeded",
        content: [{ type: "text", text: `ran ${invocation.call.id}` }],
      };
    },
  };
  const run = async (
    script: ScriptedReplyInput[],
    extra: Partial<AgentLoopOptions> = {},
  ): Promise<LoopOutcome> => {
    const outcome = await runAgentLoop({
      sessionId,
      config: config(1),
      journal,
      model: scriptedModel(script, {
        runtime,
        latencyMs: 3,
        usage: { inputTokens: 10, outputTokens: 2 },
      }),
      actions,
      runtime,
      ...extra,
    });
    outcomes.push(outcome);
    return outcome;
  };

  // The starting environment, then a plain tool turn: one call succeeds and
  // one executor throws.
  await journal.append(
    sessionId,
    environmentEvent({ harness: { name: "sink", version: "1" } }),
  );
  await journal.append(sessionId, userMessage("begin", { runtime }));
  await run([
    {
      toolCalls: [
        { id: "call-ok", name: "alpha" },
        { id: "call-throws", name: "beta" },
      ],
      costUsd: 0.01,
    },
    { text: "first answer", costUsd: 0.01 },
  ]);
  const firstInvocation = (await journal.read(sessionId)).find(
    (event) => event.type === EVENT_TYPES.actionStarted,
  )!.data.invocation as { invocationId: string };

  // Run-record events between runs.
  await journal.append(
    sessionId,
    workspaceChangeEvent({
      path: "notes.md",
      beforeSha256: null,
      afterSha256: "a".repeat(64),
      invocationId: firstInvocation.invocationId,
    }),
  );
  await journal.append(
    sessionId,
    feedbackEvent({
      target: { sessionId },
      author: { kind: "human", id: "reviewer" },
      kind: "rating",
      value: 4,
    }),
  );
  await journal.append(
    sessionId,
    evaluationEvent({
      evaluator: { kind: "code", id: "tests", version: "1" },
      target: { sessionId },
      outcome: "evaluated",
      scores: { passed: 12 },
      passed: true,
      evidenceRefs: [],
    }),
  );

  // A child: forked, finished through the session manager, and a second one
  // whose result and a note arrive by mail.
  const child = await sessions.fork(sessionId, config(1), { id: "sink-child" });
  await journal.append(child.id, userMessage("child task", { runtime }));
  await sessions.completeChild(sessionId, {
    childSessionId: child.id,
    status: "completed",
    noneFound: true,
    evidenceRefs: [],
    artifactRefs: [],
  });
  const mailed = await sessions.fork(sessionId, config(1), {
    id: "sink-mailed",
    purpose: "second opinion",
  });
  await mailbox.send({
    id: "mail-result",
    senderSessionId: mailed.id,
    recipientSessionId: sessionId,
    createdAt: now,
    body: {
      type: "child_result",
      result: {
        childSessionId: mailed.id,
        status: "failed",
        conclusion: "could not reproduce",
        evidenceRefs: [],
        artifactRefs: [],
      },
    },
  });
  await mailbox.send({
    id: "mail-note",
    senderSessionId: mailed.id,
    recipientSessionId: sessionId,
    createdAt: now,
    body: { type: "message", content: [{ type: "text", text: "a note" }] },
  });

  // Every guard at once: a gate that allows, denies and holds; a budget; a
  // changed config; fingerprints; mail delivered at the boundary.
  const answers = new Map<string, "allow" | "deny" | "ask">([
    ["call-allowed", "allow"],
    ["call-denied", "deny"],
    ["call-held", "ask"],
  ]);
  const gate: AgentLoopOptions["authorizeAction"] = async (invocation) => {
    const answer = answers.get(invocation.call.id) ?? "allow";
    return answer === "deny"
      ? { decision: "deny", reason: "frozen" }
      : answer === "ask"
        ? { decision: "ask", reason: "needs a human", request: { level: 2 } }
        : { decision: "allow", grant: "grant-1" };
  };
  const guards: Partial<AgentLoopOptions> = {
    config: config(2),
    authorizeAction: gate,
    budget: { maxModelCalls: 50, maxTokens: 1e6 },
    markConfigChanges: true,
    fingerprintContext: true,
    mailbox,
  };
  await run(
    [
      {
        toolCalls: [
          { id: "call-allowed", name: "alpha" },
          { id: "call-denied", name: "alpha" },
          { id: "call-held", name: "alpha" },
        ],
      },
    ],
    guards,
  );
  // The held call is answered; then a pending receipt checkpoints.
  answers.set("call-held", "allow");
  await run([{ toolCalls: [{ id: "call-pending", name: "alpha" }] }], guards);
  // The host reconciles it, the model throws twice (once with detail) and
  // is retried, and the reply is cut off inside a tool call and then at the
  // output limit; both are recovered.
  await run(
    [
      { throws: "connection reset" },
      {
        throws: new ModelCallError("rate limited", {
          detail: { status: 429 },
          latencyMs: 20,
          telemetry: { requestId: "req-1", costUsd: 0.001 },
        }),
      },
      {
        toolCalls: [
          {
            id: "call-cut",
            name: "alpha",
            input: { raw: '{"a":' },
            inputParseError: "Unexpected end of JSON input",
          },
        ],
        stopReason: "length",
      },
      { text: "a long answer that", stopReason: "length" },
      { text: "ends here", costUsd: 0.02 },
    ],
    {
      ...guards,
      modelRetryDelayMs: () => 0,
      recoverMalformedToolCalls: true,
      continueAfterOutputLimit: true,
      reconcileAction: async ({ invocation }) => ({
        invocationId: invocation.invocationId,
        status: "succeeded",
        content: [{ type: "text", text: "confirmed" }],
      }),
    },
  );

  // A compaction at a safe boundary, then more work on top of it.
  const head = (await journal.read(sessionId)).at(-1)!;
  await journal.append(
    sessionId,
    compactionEvent({
      summarizesThroughEventId: head.id,
      summary: {
        id: runtime.createId("msg"),
        role: "user",
        createdAt: now,
        content: [{ type: "text", text: "summary so far" }],
      },
      evidenceRefs: [],
      scope: "local",
      projectorVersion: 1,
    }),
  );
  await journal.append(sessionId, userMessage("continue", { runtime }));

  // A rejected response under a budget, and one without.
  const duplicate = {
    toolCalls: [
      { id: "same", name: "alpha" },
      { id: "same", name: "alpha" },
    ],
    costUsd: 0.4,
  };
  await run([duplicate], guards);
  await run([duplicate]);

  // A model call lost to a crash, and a completion whose message was lost.
  await journal.append(sessionId, {
    category: "trace",
    type: EVENT_TYPES.modelCallStarted,
    turnId: "turn-lost",
    data: {
      configId: "sink-config",
      configVersion: 1,
      provider: { provider: "test", model: "test-model" },
      contextThroughEventId: null,
    },
  });
  await run([{ text: "recovered" }]);
  await journal.append(sessionId, userMessage("once more", { runtime }));
  await journal.append(sessionId, {
    category: "trace",
    type: EVENT_TYPES.modelCallStarted,
    turnId: "turn-unrecorded",
    data: {
      configId: "sink-config",
      configVersion: 1,
      provider: { provider: "test", model: "test-model" },
      contextThroughEventId: null,
    },
  });
  await journal.append(sessionId, {
    category: "trace",
    type: EVENT_TYPES.modelCallCompleted,
    turnId: "turn-unrecorded",
    data: {
      telemetry: {
        provider: "test",
        model: "test-model",
        latencyMs: 1,
        stopReason: "end",
        usage: { inputTokens: 1, outputTokens: 1 },
      },
    },
  });
  await run([{ text: "recorded this time" }]);

  // The remaining outcomes: a budget stop, a turn limit, a cancellation, a
  // host checkpoint, and a tool that ends the run.
  await journal.append(sessionId, userMessage("and again", { runtime }));
  await run([], { budget: { maxModelCalls: 1 } });
  await run([], { maxTurns: 0 });
  const aborted = new AbortController();
  aborted.abort();
  await run([], { signal: aborted.signal });
  await run([], { shouldCheckpoint: () => "host deadline approaching" });
  await run([{ toolCalls: [{ id: "call-finish", name: "alpha" }] }], {
    completeOnReceipt: true,
    actions: {
      async execute(invocation) {
        return {
          invocationId: invocation.invocationId,
          status: "succeeded",
          content: [{ type: "text", text: "submitted" }],
          completesRun: true,
        };
      },
    },
  });

  return {
    sessionId,
    childSessionId: child.id,
    events: await journal.read(sessionId),
    childEvents: await journal.read(child.id),
    outcomes,
  };
}
