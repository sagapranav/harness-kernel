// Run with:
//   npm install && npm run build && node dist/examples/guarded-agent.js
//
// One session, two invocations of the loop. The model asks for three tools in
// one turn. The host's gate allows the first, denies the second, and holds
// the third until someone approves it. The first invocation checkpoints; the
// second, after the approval, runs the held call and finishes. A budget
// bounds the whole session. Afterwards the host records what the run started
// from and what was thought of it, folds the verdicts, and exports the
// session as an ATIF trajectory.
import {
  EVENT_TYPES,
  MemoryJournalStore,
  MemorySessionCatalog,
  SessionManager,
  defaultRuntime,
  environmentEvent,
  evaluationEvent,
  evaluationProjection,
  feedbackEvent,
  foldProjection,
  measureBudgetUsage,
  messageEvent,
  runAgentLoop,
  telemetryProjection,
  toAtifTrajectory,
  type ActionAuthorization,
  type ActionExecutor,
  type ActionInvocation,
  type AgentLoopOptions,
  type ImmutableRunConfig,
  type LoopBudget,
  type ModelInvoker,
  type RuntimeServices,
} from "@sagapranav/harness-kernel";

// Counter IDs and a stepping clock make every run print the same output.
let counter = 0;
const runtime: RuntimeServices = {
  createId: (prefix) => `${prefix ?? "id"}_${(counter += 1)}`,
  nowIso: () => new Date(Date.UTC(2026, 0, 1, 0, 0, counter)).toISOString(),
  sha256: defaultRuntime.sha256,
};

const journal = new MemoryJournalStore(runtime);
const sessions = new SessionManager(
  journal,
  new MemorySessionCatalog(),
  runtime,
);

const noInput = { type: "object", properties: {} };
const config: ImmutableRunConfig = {
  id: "release-config",
  version: 1,
  createdAt: runtime.nowIso(),
  provider: { provider: "example", model: "deterministic-demo" },
  systemPrompt: "You ship releases. Use the tools.",
  tools: [
    {
      name: "read_changelog",
      description: "Read the changelog of the build.",
      inputSchema: noInput,
    },
    {
      name: "delete_backups",
      description: "Delete old database backups.",
      inputSchema: noInput,
    },
    {
      name: "deploy",
      description: "Deploy the build to staging.",
      inputSchema: noInput,
    },
  ],
};

const session = await sessions.create(config, { purpose: "Ship build 42" });

// What the run starts from. The harness name and version recorded here are
// also what the ATIF export uses for its required agent identity.
await journal.append(
  session.id,
  environmentEvent({
    harness: { name: "guarded-agent-example", version: "0.3.0" },
    repository: { commit: "0d67ef5", ref: "main" },
    networkPolicy: { mode: "allowlist", allowedHosts: ["staging.example"] },
    resourceLimits: { wallClockMs: 60_000 },
  }),
);
await journal.append(
  session.id,
  messageEvent({
    id: runtime.createId("msg"),
    role: "user",
    createdAt: runtime.nowIso(),
    content: [{ type: "text", text: "Ship build 42 to staging." }],
  }),
);

let modelCalls = 0;
const model: ModelInvoker = {
  async invoke() {
    modelCalls += 1;
    const first = modelCalls === 1;
    return {
      message: {
        id: runtime.createId("msg"),
        role: "assistant",
        createdAt: runtime.nowIso(),
        content: first
          ? [
              {
                type: "tool_call",
                id: "call-read",
                name: "read_changelog",
                input: {},
              },
              {
                type: "tool_call",
                id: "call-delete",
                name: "delete_backups",
                input: {},
              },
              {
                type: "tool_call",
                id: "call-deploy",
                name: "deploy",
                input: {},
              },
            ]
          : [
              {
                type: "text",
                text: "Build 42 is on staging. Deleting backups was refused, so they are untouched.",
              },
            ],
      },
      telemetry: {
        provider: "example",
        model: "deterministic-demo",
        latencyMs: 0,
        stopReason: first ? "tool_use" : "end",
        // No costUsd: the budget prices each call with priceModelCall below.
        usage: first
          ? { inputTokens: 400, outputTokens: 60 }
          : { inputTokens: 520, outputTokens: 40 },
      },
    };
  },
};

const executed: string[] = [];
const actions: ActionExecutor = {
  async execute(invocation) {
    executed.push(invocation.call.name);
    const text =
      invocation.call.name === "deploy"
        ? `deployed build 42 to staging (grant: ${invocation.authorityGrant})`
        : "42: fix the login redirect";
    return {
      invocationId: invocation.invocationId,
      status: "succeeded",
      content: [{ type: "text", text }],
    };
  },
};

// Host policy. The kernel journals each decision; the rules, and the place
// approvals are stored, belong to the host. Approvals are keyed on the tool
// call ID, which is stable across invocations (the invocation ID is not).
const approvals = new Map<string, "approved" | "rejected">();
async function authorizeAction(
  invocation: ActionInvocation,
): Promise<ActionAuthorization> {
  const { id, name } = invocation.call;
  if (name === "read_changelog") return { decision: "allow" };
  if (name === "delete_backups") {
    return { decision: "deny", reason: "agents never delete backups" };
  }
  const answer = approvals.get(id);
  if (answer === "approved") {
    return { decision: "allow", grant: `approval:${id}` };
  }
  if (answer === "rejected") {
    return { decision: "deny", reason: "the release manager declined" };
  }
  return {
    decision: "ask",
    reason: "deploys need a release manager",
    request: { approver: "release-manager", build: 42 },
  };
}

// Unknown cost is never counted as zero, so a cost bound needs a price for
// calls whose telemetry has none. The price list is the host's.
const budget: LoopBudget = {
  maxCostUsd: 0.05,
  maxActions: 5,
  priceModelCall: (telemetry) =>
    (telemetry.usage.inputTokens * 3 + telemetry.usage.outputTokens * 15) /
    1_000_000,
};

const options: AgentLoopOptions = {
  sessionId: session.id,
  config,
  journal,
  model,
  actions,
  runtime,
  authorizeAction,
  budget,
};

const first = await runAgentLoop(options);
console.log("First invocation:", first);
let events = await journal.read(session.id);
for (const event of events) {
  if (event.type !== EVENT_TYPES.authorizationDecided) continue;
  const { toolName, decision, reason } = event.data as Record<string, string>;
  console.log(`  ${toolName}: ${decision}${reason ? ` (${reason})` : ""}`);
}
console.log("  executed so far:", executed);

// The checkpoint names the calls it is holding, so the host does not parse
// `reason`. Someone approves out of band; the host stores each answer and
// calls the loop again with the same options. The gate is consulted again
// for the held call, and only then does it run.
if (first.status !== "checkpointed" || first.awaiting !== "authorization") {
  throw new Error("expected the first invocation to await authorization");
}
for (const callId of first.heldCallIds ?? []) {
  approvals.set(callId, "approved");
}
console.log("Second invocation:", await runAgentLoop(options));
console.log("  executed so far:", executed);

events = await journal.read(session.id);
const {
  costUsd,
  tokens,
  actions: actionsStarted,
} = measureBudgetUsage(events, budget);
console.log("Budget usage:", { costUsd, tokens, actions: actionsStarted });

// The telemetry projection has no price list. Its cost is the sum of what
// the provider reported, here nothing, and it says how many calls that
// leaves out, so the zero is read as unknown rather than free.
const telemetry = foldProjection(session.id, events, telemetryProjection).state;
console.log("Telemetry cost:", {
  costUsd: telemetry.costUsd,
  unpricedModelCalls: telemetry.unpricedModelCalls,
});

// The run is over, so the host may append to the session again. A person
// rates it, a check passes it, and a judge that timed out says so instead of
// recording a failing score.
const target = { sessionId: session.id };
await journal.append(
  session.id,
  feedbackEvent({
    target,
    author: { kind: "human", id: "release-manager" },
    kind: "rating",
    value: true,
    comment: "Deployed cleanly.",
  }),
);
await journal.append(
  session.id,
  evaluationEvent({
    evaluator: { kind: "code", id: "staging-smoke-test", version: "1.0.0" },
    target,
    outcome: "evaluated",
    scores: { healthChecksPassed: 3, healthChecksFailed: 0 },
    passed: true,
    evidenceRefs: [],
  }),
);
await journal.append(
  session.id,
  evaluationEvent({
    evaluator: { kind: "model", id: "release-notes-judge", version: "2" },
    target,
    outcome: "not_evaluated",
    scores: {},
    explanation: "The judge timed out.",
    evidenceRefs: [],
  }),
);

events = await journal.read(session.id);
const verdicts = foldProjection(session.id, events, evaluationProjection).state;
console.log("Evaluation summary:", {
  passed: verdicts.passed,
  evaluations: verdicts.evaluations,
  feedback: verdicts.feedback,
});

// A lossy view for other tools; the journal stays the authority.
console.log("ATIF trajectory:");
console.log(
  JSON.stringify(toAtifTrajectory({ session, events, config }), null, 2),
);
