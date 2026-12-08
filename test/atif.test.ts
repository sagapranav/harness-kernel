import assert from "node:assert/strict";
import test from "node:test";
import {
  ATIF_SCHEMA_VERSION,
  compactionEvent,
  defaultRuntime,
  projectContext,
  environmentEvent,
  feedbackEvent,
  MemoryJournalStore,
  MemorySessionCatalog,
  messageEvent,
  SessionManager,
  toAtifTrajectory,
  type ArtifactRef,
  type AtifStep,
  type CanonicalMessage,
  type ContentBlock,
  type ImmutableRunConfig,
  type JournalEvent,
  type ModelTelemetry,
  type RuntimeServices,
} from "../src/index.js";

/** Sequential IDs and one-second ticks, so the export is fully predictable. */
function fixedRuntime(): RuntimeServices {
  let ids = 0;
  let clock = Date.parse("2026-03-01T10:00:00.000Z");
  return {
    createId: (prefix = "id") => `${prefix}-${(ids += 1)}`,
    nowIso: () => new Date((clock += 1000)).toISOString(),
    sha256: defaultRuntime.sha256,
  };
}

function fixture(): {
  runtime: RuntimeServices;
  journal: MemoryJournalStore;
  sessions: SessionManager;
  say: (
    role: CanonicalMessage["role"],
    content: ContentBlock[],
  ) => CanonicalMessage;
} {
  const runtime = fixedRuntime();
  const journal = new MemoryJournalStore(runtime);
  const sessions = new SessionManager(
    journal,
    new MemorySessionCatalog(),
    runtime,
  );
  const say = (
    role: CanonicalMessage["role"],
    content: ContentBlock[],
  ): CanonicalMessage => ({
    id: runtime.createId("msg"),
    role,
    createdAt: runtime.nowIso(),
    content,
  });
  return { runtime, journal, sessions, say };
}

const screenshot: ArtifactRef = {
  sha256: "a".repeat(64),
  uri: `sha256:${"a".repeat(64)}`,
  bytes: 2048,
  mediaType: "image/png",
  name: "a.png",
};

const config: ImmutableRunConfig = {
  id: "config-parent",
  version: 3,
  createdAt: "2026-03-01T09:00:00.000Z",
  provider: {
    provider: "openrouter",
    model: "vendor/model-large",
    endpoint: "https://openrouter.ai/api/v1",
  },
  systemPrompt: "You fix bugs.",
  tools: [
    {
      name: "read",
      description: "Read a file",
      inputSchema: {
        type: "object",
        properties: { path: { type: "string" } },
        required: ["path"],
      },
    },
  ],
  maxOutputTokens: 4096,
  temperature: 0,
};

const childConfig: ImmutableRunConfig = {
  id: "config-child",
  version: 1,
  createdAt: "2026-03-01T09:00:00.000Z",
  provider: { provider: "anthropic", model: "claude-small" },
  tools: [],
};

function modelCall(
  turnId: string,
  telemetry: ModelTelemetry,
  extra: Record<string, unknown> = {},
) {
  return {
    category: "trace" as const,
    type: "model.call.completed",
    turnId,
    data: { telemetry, ...extra },
  };
}

function kernel(step: AtifStep | undefined): Record<string, unknown> {
  return (step?.extra as { harness_kernel: Record<string, unknown> })
    .harness_kernel;
}

test("ATIF export maps a session field by field", async () => {
  const { journal, sessions, say } = fixture();
  const agent = { name: "example-harness", version: "2.1.0" };

  const parent = await sessions.create(config, { purpose: "fix the bug" });
  const id = parent.id;
  const user1 = await journal.append(
    id,
    messageEvent(say("user", [{ type: "text", text: "Find the bug." }])),
  );

  // Turn 1: reasoning, text, and two parallel tool calls, one of which fails.
  const startTurn = (turnId: string) =>
    journal.append(id, {
      category: "trace",
      type: "model.call.started",
      turnId,
      data: { configId: config.id },
    });
  await startTurn("turn-1");
  await journal.append(
    id,
    modelCall(
      "turn-1",
      {
        provider: "openai-chat",
        model: "vendor/model-large",
        servedModel: "vendor/model-large-0301",
        latencyMs: 1200,
        stopReason: "tool_use",
        requestId: "gen-1",
        costUsd: 0.25,
        usage: {
          inputTokens: 1000,
          outputTokens: 50,
          cacheReadTokens: 600,
          cacheWriteTokens: 100,
          reasoningTokens: 20,
        },
      },
      { providerSnapshot: { provider: "openai-chat", raw: { id: "gen-1" } } },
    ),
  );
  const assistant1 = await journal.append(
    id,
    messageEvent(
      say("assistant", [
        { type: "reasoning", text: "Check both files.", signature: "sig" },
        { type: "reasoning", redacted: true },
        { type: "text", text: "Reading both files." },
        {
          type: "tool_call",
          id: "call_a",
          name: "read",
          input: { path: "a.ts" },
        },
        {
          type: "tool_call",
          id: "call_b",
          name: "read",
          input: { path: "missing.ts" },
        },
      ]),
      "turn-1",
    ),
  );
  for (const call of ["call_a", "call_b"]) {
    await journal.append(id, {
      category: "trace",
      type: "action.started",
      turnId: "turn-1",
      data: { invocation: { invocationId: `inv-${call}` } },
    });
  }
  for (const [call, status] of [
    ["call_b", "failed"],
    ["call_a", "succeeded"],
  ]) {
    await journal.append(id, {
      category: "trace",
      type: "action.completed",
      turnId: "turn-1",
      data: { receipt: { invocationId: `inv-${call}`, status } },
    });
  }
  const resultA = await journal.append(
    id,
    messageEvent(
      {
        ...say("tool", [
          {
            type: "tool_result",
            toolCallId: "call_a",
            name: "read",
            isError: false,
            content: [
              { type: "text", text: "export const a = 1;" },
              { type: "image", artifact: screenshot },
            ],
          },
        ]),
        metadata: { invocationId: "inv-call_a", status: "succeeded" },
      },
      "turn-1",
    ),
  );
  const resultB = await journal.append(
    id,
    messageEvent(
      {
        ...say("tool", [
          {
            type: "tool_result",
            toolCallId: "call_b",
            name: "read",
            isError: true,
            content: [{ type: "text", text: "ENOENT: missing.ts" }],
          },
        ]),
        metadata: { invocationId: "inv-call_b", status: "failed" },
      },
      "turn-1",
    ),
  );

  // A child session investigates and reports back.
  const child = await sessions.fork(id, childConfig, { purpose: "check a.ts" });
  await journal.append(
    child.id,
    messageEvent(say("user", [{ type: "text", text: "Is a.ts wrong?" }])),
  );
  await journal.append(
    child.id,
    modelCall("child-turn-1", {
      provider: "anthropic",
      model: "claude-small",
      latencyMs: 300,
      stopReason: "end",
      usage: {
        inputTokens: 40,
        outputTokens: 12,
        cacheReadTokens: 900,
        cacheWriteTokens: 60,
        cacheWrites: [{ ttl: "5m", tokens: 60 }],
      },
    }),
  );
  await journal.append(
    child.id,
    messageEvent(
      say("assistant", [{ type: "text", text: "Yes: a should be 2." }]),
      "child-turn-1",
    ),
  );
  await sessions.completeChild(id, {
    childSessionId: child.id,
    status: "completed",
    conclusion: "a.ts exports the wrong constant.",
    confidence: 0.9,
    evidenceRefs: [],
    artifactRefs: [],
  });
  const parentEvents = await journal.read(id);
  const childStarted = parentEvents.find(
    (event) => event.type === "child.started",
  ) as JournalEvent;
  const childCompleted = parentEvents.at(-1) as JournalEvent;
  assert.equal(childCompleted.type, "child.completed");

  // A user message arrives, then the host compacts through the child result.
  const user2 = await journal.append(
    id,
    messageEvent(say("user", [{ type: "text", text: "Continue." }])),
  );
  const compaction = await journal.append(
    id,
    compactionEvent({
      summarizesThroughEventId: childCompleted.id,
      summary: say("user", [
        { type: "text", text: "Summary: a.ts exports 1, should be 2." },
      ]),
      evidenceRefs: [],
      scope: "local",
      projectorVersion: 1,
    }),
  );

  // Turn 2: one failed attempt, then the final answer.
  await startTurn("turn-2");
  await journal.append(
    id,
    modelCall("turn-2", {
      provider: "openrouter",
      model: "vendor/model-large",
      latencyMs: 0,
      stopReason: "error",
      usage: { inputTokens: 0, outputTokens: 0 },
    }),
  );
  await startTurn("turn-2");
  await journal.append(
    id,
    modelCall("turn-2", {
      provider: "openai-chat",
      model: "vendor/model-large",
      latencyMs: 800,
      stopReason: "end",
      costUsd: 0.5,
      usage: {
        inputTokens: 1500,
        outputTokens: 30,
        cacheReadTokens: 1400,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
      },
    }),
  );
  const assistant2 = await journal.append(
    id,
    messageEvent(
      say("assistant", [{ type: "text", text: "The bug is in a.ts." }]),
      "turn-2",
    ),
  );
  await journal.append(id, {
    category: "control",
    type: "run.completed",
    data: { outcome: { status: "completed", turns: 2 } },
  });
  await journal.append(
    id,
    feedbackEvent({
      target: { sessionId: id },
      author: { kind: "human" },
      kind: "rating",
      value: true,
    }),
  );

  const childTrajectory = toAtifTrajectory({
    session: child,
    events: await journal.read(child.id),
    config: childConfig,
    agent,
  });
  const events = await journal.read(id);
  const trajectory = toAtifTrajectory({
    session: parent,
    events,
    config,
    agent,
    children: [{ sessionId: child.id, trajectory: childTrajectory }],
    artifactPath: (artifact) => `images/${artifact.sha256.slice(0, 8)}.png`,
  });

  // Root: RFC "Root-Level Metadata" and "AgentSchema".
  assert.equal(ATIF_SCHEMA_VERSION, "ATIF-v1.8");
  assert.deepEqual(Object.keys(trajectory), [
    "schema_version",
    "session_id",
    "trajectory_id",
    "agent",
    "steps",
    "final_metrics",
    "extra",
    "subagent_trajectories",
  ]);
  assert.equal(trajectory.schema_version, "ATIF-v1.8");
  assert.equal(trajectory.session_id, id);
  assert.equal(trajectory.trajectory_id, id);
  assert.deepEqual(trajectory.agent, {
    name: "example-harness",
    version: "2.1.0",
    model_name: "vendor/model-large",
    // OpenAI function-calling schema, as the RFC requires.
    tool_definitions: [
      {
        type: "function",
        function: {
          name: "read",
          description: "Read a file",
          parameters: {
            type: "object",
            properties: { path: { type: "string" } },
            required: ["path"],
          },
        },
      },
    ],
    extra: {
      harness_kernel: {
        config_id: "config-parent",
        config_version: 3,
        provider: "openrouter",
        endpoint: "https://openrouter.ai/api/v1",
        max_output_tokens: 4096,
        temperature: 0,
      },
    },
  });

  // Steps: RFC "StepObject". IDs are sequential from 1.
  assert.deepEqual(
    trajectory.steps.map((step) => [step.step_id, step.source]),
    [
      [1, "system"],
      [2, "user"],
      [3, "agent"],
      [4, "system"],
      [5, "system"],
      [6, "user"],
      [7, "agent"],
    ],
  );
  assert.deepEqual(trajectory.steps[0], {
    step_id: 1,
    source: "system",
    message: "You fix bugs.",
    extra: { harness_kernel: { config_id: "config-parent" } },
  });
  assert.deepEqual(trajectory.steps[1], {
    step_id: 2,
    timestamp: user1.timestamp,
    source: "user",
    message: "Find the bug.",
    extra: { harness_kernel: { event_id: user1.id } },
  });

  // The agent turn: reasoning, parallel calls, observations, and metrics.
  assert.deepEqual(trajectory.steps[2], {
    step_id: 3,
    timestamp: assistant1.timestamp,
    source: "agent",
    model_name: "vendor/model-large-0301",
    message: "Reading both files.",
    reasoning_content: "Check both files.",
    tool_calls: [
      {
        tool_call_id: "call_a",
        function_name: "read",
        arguments: { path: "a.ts" },
      },
      {
        tool_call_id: "call_b",
        function_name: "read",
        arguments: { path: "missing.ts" },
      },
    ],
    observation: {
      results: [
        {
          source_call_id: "call_a",
          // An image is a reference to a file beside the trajectory.
          content: [
            { type: "text", text: "export const a = 1;" },
            {
              type: "image",
              source: { media_type: "image/png", path: "images/aaaaaaaa.png" },
            },
          ],
          extra: {
            harness_kernel: {
              event_id: resultA.id,
              turn_id: "turn-1",
              is_error: false,
              status: "succeeded",
              invocation_id: "inv-call_a",
              artifacts: [screenshot],
            },
          },
        },
        {
          source_call_id: "call_b",
          content: "ENOENT: missing.ts",
          extra: {
            harness_kernel: {
              event_id: resultB.id,
              turn_id: "turn-1",
              is_error: true,
              status: "failed",
              invocation_id: "inv-call_b",
            },
          },
        },
      ],
    },
    metrics: {
      // prompt_tokens is the whole prompt; cached_tokens is its cached part.
      prompt_tokens: 1000,
      completion_tokens: 50,
      cached_tokens: 600,
      cost_usd: 0.25,
      extra: {
        cache_creation_input_tokens: 100,
        reasoning_tokens: 20,
        latency_ms: 1200,
        stop_reason: "tool_use",
        request_id: "gen-1",
      },
    },
    extra: {
      harness_kernel: {
        event_id: assistant1.id,
        turn_id: "turn-1",
        opaque_reasoning_blocks: 1,
      },
    },
    llm_call_count: 1,
  });

  // The child's result: a system step whose observation references it.
  assert.deepEqual(trajectory.steps[3], {
    step_id: 4,
    timestamp: childCompleted.timestamp,
    source: "system",
    message: "",
    observation: {
      results: [
        {
          content: "a.ts exports the wrong constant.",
          subagent_trajectory_ref: [
            {
              trajectory_id: child.id,
              session_id: child.id,
              extra: {
                harness_kernel: { status: "completed", confidence: 0.9 },
              },
            },
          ],
        },
      ],
    },
    extra: {
      harness_kernel: {
        event_id: childCompleted.id,
        event_type: "child.completed",
        child_session_id: child.id,
        status: "completed",
        confidence: 0.9,
      },
    },
  });

  // Compaction: RFC section VII. It sits directly after the step it
  // summarizes through, ahead of the later "Continue." message, so the
  // normative "replace" rule rebuilds the context the model really had.
  assert.deepEqual(trajectory.steps[4], {
    step_id: 5,
    source: "system",
    message: "",
    observation: {
      results: [{ content: "Summary: a.ts exports 1, should be 2." }],
    },
    extra: {
      context_management: { type: "compaction", boundary: "replace" },
      harness_kernel: {
        event_id: compaction.id,
        event_type: "context.compacted",
        recorded_at: compaction.timestamp,
        summarizes_through_event_id: childCompleted.id,
        scope: "local",
      },
    },
  });
  assert.deepEqual(trajectory.steps[5], {
    step_id: 6,
    timestamp: user2.timestamp,
    source: "user",
    message: "Continue.",
    extra: { harness_kernel: { event_id: user2.id } },
  });
  assert.ok(compaction.timestamp > user2.timestamp);

  // The final turn took two model calls; their metrics are aggregated.
  assert.deepEqual(trajectory.steps[6], {
    step_id: 7,
    timestamp: assistant2.timestamp,
    source: "agent",
    model_name: "vendor/model-large",
    message: "The bug is in a.ts.",
    metrics: {
      prompt_tokens: 1500,
      completion_tokens: 30,
      cached_tokens: 1400,
      cost_usd: 0.5,
      extra: {
        cache_creation_input_tokens: 0,
        reasoning_tokens: 0,
        latency_ms: 800,
        stop_reason: "end",
      },
    },
    extra: { harness_kernel: { event_id: assistant2.id, turn_id: "turn-2" } },
    llm_call_count: 2,
  });

  // RFC "FinalMetricsSchema": sums across steps.
  assert.deepEqual(trajectory.final_metrics, {
    total_prompt_tokens: 2500,
    total_completion_tokens: 80,
    total_cached_tokens: 2000,
    total_cost_usd: 0.75,
    total_steps: 7,
    extra: {
      total_cache_creation_input_tokens: 100,
      total_reasoning_tokens: 20,
    },
  });

  // What ATIF has no place for is counted, not silently dropped.
  assert.deepEqual(trajectory.extra, {
    harness_kernel: {
      session: {
        id,
        config_id: "config-parent",
        created_at: parent.createdAt,
        purpose: "fix the bug",
      },
      journal: { events: events.length, through_event_id: events.at(-1)?.id },
      run_outcomes: [{ status: "completed", turns: 2 }],
      omitted_events: {
        "session.started": 1,
        "model.call.started": 3,
        "action.started": 2,
        "action.completed": 2,
        "child.started": 1,
        "feedback.recorded": 1,
      },
    },
  });
  assert.equal(childStarted.sessionId, id);

  // The embedded child is a complete trajectory with its own step IDs, and
  // the reference above resolves to it by trajectory_id.
  assert.deepEqual(trajectory.subagent_trajectories, [childTrajectory]);
  assert.equal(childTrajectory.trajectory_id, child.id);
  assert.deepEqual(
    childTrajectory.steps.map((step) => [step.step_id, step.source]),
    [
      [1, "user"],
      [2, "agent"],
    ],
  );
  // Anthropic reports uncached input separately; the prompt is the sum.
  assert.deepEqual(childTrajectory.steps[1]?.metrics, {
    prompt_tokens: 1000,
    completion_tokens: 12,
    cached_tokens: 900,
    extra: {
      cache_creation_input_tokens: 60,
      cache_creation_by_ttl: { "5m": 60 },
      latency_ms: 300,
      stop_reason: "end",
    },
  });
  assert.deepEqual(childTrajectory.final_metrics, {
    total_prompt_tokens: 1000,
    total_completion_tokens: 12,
    total_cached_tokens: 900,
    total_steps: 2,
    extra: { total_cache_creation_input_tokens: 60 },
  });
  assert.deepEqual(childTrajectory.agent.tool_definitions, []);
  assert.deepEqual(
    (childTrajectory.extra as { harness_kernel: { session: unknown } })
      .harness_kernel.session,
    {
      id: child.id,
      config_id: "config-child",
      created_at: child.createdAt,
      parent_session_id: id,
      fork_event_id: child.forkEventId,
      purpose: "check a.ts",
    },
  );

  // Every source_call_id names a tool call of its own step (RFC validator).
  for (const step of trajectory.steps) {
    const ids = new Set(step.tool_calls?.map((call) => call.tool_call_id));
    for (const result of step.observation?.results ?? []) {
      if (result.source_call_id !== undefined) {
        assert.ok(ids.has(result.source_call_id));
      }
    }
  }
  // The export is a pure function of its inputs and plain JSON.
  assert.deepEqual(
    toAtifTrajectory({
      session: parent,
      events,
      config,
      agent,
      children: [{ sessionId: child.id, trajectory: childTrajectory }],
      artifactPath: (artifact) => `images/${artifact.sha256.slice(0, 8)}.png`,
    }),
    trajectory,
  );
  assert.deepEqual(JSON.parse(JSON.stringify(trajectory)), trajectory);
});

test("ATIF export references children by path, by tool call, or not at all", async () => {
  const { journal, sessions, say } = fixture();
  const agent = { name: "h", version: "1" };
  const parent = await sessions.create(config);
  const running = await sessions.fork(parent.id, childConfig);
  const spawned = await sessions.fork(parent.id, childConfig, {
    linkInParent: false,
  });
  const unknown = await sessions.fork(parent.id, childConfig);
  await journal.append(
    parent.id,
    messageEvent(
      say("assistant", [
        { type: "tool_call", id: "spawn_1", name: "read", input: ["a", "b"] },
      ]),
    ),
  );
  await sessions.completeChild(parent.id, {
    childSessionId: unknown.id,
    status: "failed",
    noneFound: true,
    evidenceRefs: [],
    artifactRefs: [],
  });

  const events = await journal.read(parent.id);
  const trajectory = toAtifTrajectory({
    session: parent,
    events,
    config,
    agent,
    children: [
      { sessionId: running.id, trajectoryPath: "children/running.json" },
      {
        sessionId: spawned.id,
        trajectoryPath: "children/spawned.json",
        toolCallId: "spawn_1",
      },
      { sessionId: "never-linked", trajectoryPath: "children/other.json" },
    ],
  });
  const [, started, agentStep, completed] = trajectory.steps;

  // A child still running is referenced from its child.started event.
  assert.deepEqual(started?.observation, {
    results: [
      {
        subagent_trajectory_ref: [
          { trajectory_path: "children/running.json", session_id: running.id },
        ],
      },
    ],
  });
  assert.equal(kernel(started).event_type, "child.started");

  // A child spawned by a tool is referenced from that call's observation,
  // even before the tool result exists. Non-object tool input cannot be an
  // ATIF `arguments` object, so it is kept under `extra`.
  assert.deepEqual(agentStep?.tool_calls, [
    {
      tool_call_id: "spawn_1",
      function_name: "read",
      arguments: {},
      extra: { harness_kernel: { input: ["a", "b"] } },
    },
  ]);
  assert.deepEqual(agentStep?.observation, {
    results: [
      {
        source_call_id: "spawn_1",
        subagent_trajectory_ref: [
          { trajectory_path: "children/spawned.json", session_id: spawned.id },
        ],
      },
    ],
  });
  // No model call was recorded for this message: no metrics, no call count.
  assert.equal(agentStep?.metrics, undefined);
  assert.equal(agentStep?.llm_call_count, undefined);

  // With no reference supplied, no ref is invented; the ID stays in extra.
  assert.deepEqual(completed?.observation, {
    results: [{ content: `Child ${unknown.id} found no relevant evidence.` }],
  });
  assert.equal(kernel(completed).child_session_id, unknown.id);
  assert.equal(kernel(completed).none_found, true);
  assert.equal(trajectory.subagent_trajectories, undefined);
  assert.deepEqual(
    (
      trajectory.extra as {
        harness_kernel: { unlinked_child_sessions: unknown };
      }
    ).harness_kernel.unlinked_child_sessions,
    [{ session_id: "never-linked", trajectory_path: "children/other.json" }],
  );

  for (const children of [
    [{ sessionId: running.id }],
    [
      { sessionId: running.id, trajectoryPath: "a.json" },
      { sessionId: running.id, trajectoryPath: "b.json" },
    ],
    [
      {
        sessionId: running.id,
        trajectory: { ...trajectory, trajectory_id: undefined },
      },
    ],
  ]) {
    assert.throws(
      () =>
        toAtifTrajectory({
          session: parent,
          events,
          config,
          agent,
          children: children as never,
        }),
      TypeError,
    );
  }
});

test("ATIF export omits what cannot be derived instead of inventing it", async () => {
  const { journal, sessions, say } = fixture();
  const session = await sessions.create(childConfig);
  const sound: ArtifactRef = {
    ...screenshot,
    sha256: "b".repeat(64),
    uri: `sha256:${"b".repeat(64)}`,
    mediaType: "audio/wav",
  };
  const vector: ArtifactRef = {
    ...screenshot,
    sha256: "c".repeat(64),
    uri: `sha256:${"c".repeat(64)}`,
    mediaType: "image/svg+xml",
  };
  await journal.append(
    session.id,
    messageEvent(
      say("user", [
        { type: "text", text: "Describe these." },
        { type: "image", artifact: screenshot },
        { type: "file", artifact: sound },
        { type: "image", artifact: vector },
        { type: "provider", provider: "anthropic", providerType: "x", raw: {} },
      ]),
    ),
  );
  // Cache tokens from a provider whose accounting the kernel cannot know.
  await journal.append(
    session.id,
    modelCall("turn-1", {
      provider: "custom-gateway",
      model: "m",
      latencyMs: 5,
      stopReason: "end",
      usage: { inputTokens: 70, outputTokens: 9, cacheReadTokens: 500 },
    }),
  );
  await journal.append(
    session.id,
    messageEvent(say("assistant", [{ type: "text", text: "Done." }]), "turn-1"),
  );
  // An orphan tool result and a compaction with a missing boundary.
  await journal.append(
    session.id,
    messageEvent(
      say("tool", [
        {
          type: "tool_result",
          toolCallId: "call_gone",
          isError: false,
          content: [{ type: "text", text: "late" }],
        },
      ]),
    ),
  );
  await journal.append(session.id, {
    category: "context",
    type: "context.compacted",
    affectsContext: true,
    data: {
      summarizesThroughEventId: "missing",
      summary: say("user", [{ type: "text", text: "ignored" }]),
      evidenceRefs: [],
      scope: "local",
      projectorVersion: 1,
    },
  });
  // A model call whose response never became a message.
  await journal.append(
    session.id,
    modelCall("turn-2", {
      provider: "anthropic",
      model: "claude-small",
      latencyMs: 0,
      stopReason: "error",
      usage: { inputTokens: 0, outputTokens: 0 },
    }),
  );
  const events = await journal.read(session.id);

  // ATIF requires an agent name and version; the kernel will not make one up.
  assert.throws(
    () => toAtifTrajectory({ session, events, config: childConfig }),
    /ATIF requires an agent name and version/,
  );
  assert.throws(
    () =>
      toAtifTrajectory({
        session,
        events,
        config,
        agent: { name: "h", version: "1" },
      }),
    /is not the config of session/,
  );

  // The recorded harness supplies it when the caller does not.
  await journal.append(
    session.id,
    environmentEvent({ harness: { name: "recorded-harness", version: "7" } }),
  );
  const trajectory = toAtifTrajectory({
    session,
    events: await journal.read(session.id),
    config: childConfig,
    notes: "Exported for review.",
  });
  assert.equal(trajectory.agent.name, "recorded-harness");
  assert.equal(trajectory.agent.version, "7");
  assert.equal(trajectory.notes, "Exported for review.");
  // No system prompt in the config: no system step.
  assert.deepEqual(
    trajectory.steps.map((step) => step.source),
    ["user", "agent", "system"],
  );

  const [user, agentStep, orphan] = trajectory.steps;
  // Image and audio artifacts are references; without a path resolver the
  // path is the content address. Other blocks become named placeholders.
  assert.deepEqual(user?.message, [
    { type: "text", text: "Describe these." },
    {
      type: "image",
      source: { media_type: "image/png", path: screenshot.uri },
    },
    { type: "audio", source: { media_type: "audio/wav", path: sound.uri } },
    { type: "text", text: `[unencodable image block: ${vector.uri}]` },
    { type: "text", text: "[unencodable provider block anthropic/x]" },
  ]);
  assert.deepEqual(kernel(user).artifacts, [screenshot, sound, vector]);

  // Unknown accounting: no prompt_tokens, and so no cached_tokens either,
  // which ATIF defines as a subset of it. The raw figures say why.
  assert.deepEqual(agentStep?.metrics, {
    completion_tokens: 9,
    extra: {
      reported_input_tokens: 70,
      reported_cache_read_tokens: 500,
      latency_ms: 5,
      stop_reason: "end",
    },
  });
  assert.equal(agentStep?.model_name, "m");
  assert.equal("reasoning_content" in (agentStep ?? {}), false);
  assert.equal("tool_calls" in (agentStep ?? {}), false);
  assert.equal("observation" in (agentStep ?? {}), false);
  assert.deepEqual(trajectory.final_metrics, {
    total_completion_tokens: 9,
    total_steps: 3,
  });

  // A result with no matching call cannot claim a source_call_id.
  assert.deepEqual(orphan?.observation, {
    results: [
      {
        content: "late",
        extra: {
          harness_kernel: {
            event_id: events[4]?.id,
            is_error: false,
            tool_call_id: "call_gone",
          },
        },
      },
    ],
  });
  assert.deepEqual(
    (trajectory.extra as { harness_kernel: { omitted_events: unknown } })
      .harness_kernel.omitted_events,
    {
      "session.started": 1,
      "context.compacted": 1,
      "environment.recorded": 1,
      "model.call.completed": 1,
    },
  );
});

test("ATIF export marks inherited context as copied", async () => {
  const { journal, sessions, say } = fixture();
  const parent = await sessions.create(config);
  await journal.append(
    parent.id,
    messageEvent(say("user", [{ type: "text", text: "Parent task." }])),
  );
  const child = await sessions.fork(parent.id, childConfig);
  await journal.append(
    child.id,
    messageEvent(say("user", [{ type: "text", text: "Child task." }])),
  );
  const inherited = await sessions.inheritedMessages(child.id);
  assert.equal(inherited.length, 1);
  const trajectory = toAtifTrajectory({
    session: child,
    events: await journal.read(child.id),
    config: childConfig,
    agent: { name: "h", version: "1" },
    inherited,
  });
  assert.deepEqual(
    trajectory.steps.map((step) => [
      step.message,
      step.is_copied_context ?? false,
    ]),
    [
      ["Parent task.", true],
      ["Child task.", false],
    ],
  );
  assert.deepEqual(trajectory.steps[0]?.extra, {
    harness_kernel: { message_id: inherited[0]?.id },
  });
  assert.equal(trajectory.steps[0]?.timestamp, inherited[0]?.createdAt);
});

test("ATIF export emits one replace boundary when a later compaction reaches further back", async () => {
  const { journal, sessions, say } = fixture();
  const session = await sessions.create(childConfig);
  const id = session.id;
  const text = (role: CanonicalMessage["role"], value: string) =>
    journal.append(
      id,
      messageEvent(say(role, [{ type: "text", text: value }])),
    );
  const compact = (through: JournalEvent, summary: string) =>
    journal.append(
      id,
      compactionEvent({
        summarizesThroughEventId: through.id,
        summary: say("user", [{ type: "text", text: summary }]),
        evidenceRefs: [],
        scope: "local",
        projectorVersion: 1,
      }),
    );
  const exported = async () => {
    const events = await journal.read(id);
    const trajectory = toAtifTrajectory({
      session,
      events,
      config: childConfig,
      agent: { name: "h", version: "1" },
    });
    // The RFC rule: the last "replace" step's observation, then later steps.
    const boundary = trajectory.steps
      .map(
        (step) =>
          (step.extra?.context_management as { boundary?: string } | undefined)
            ?.boundary,
      )
      .lastIndexOf("replace");
    const rebuilt = [
      trajectory.steps[boundary]?.observation?.results[0]?.content,
      ...trajectory.steps.slice(boundary + 1).map((step) => step.message),
    ];
    const projected = projectContext(id, events).messages.map(
      (message) => (message.content[0] as { text: string }).text,
    );
    return { trajectory, rebuilt, projected };
  };

  const first = await text("user", "one");
  await text("assistant", "two");
  const third = await text("user", "three");
  const earlier = await compact(third, "summary through three");
  const fourth = await text("assistant", "four");
  // Journaled later, but it summarizes through an EARLIER event.
  const later = await compact(first, "summary through one");

  let { trajectory, rebuilt, projected } = await exported();
  assert.deepEqual(projected, ["summary through one", "two", "three", "four"]);
  assert.deepEqual(rebuilt, projected);
  assert.deepEqual(
    trajectory.steps.map((step) => [
      step.source,
      step.message,
      kernel(step).event_id,
    ]),
    [
      ["user", "one", first.id],
      ["system", "", later.id],
      ["agent", "two", kernel(trajectory.steps[2]).event_id],
      ["user", "three", third.id],
      ["agent", "four", fourth.id],
    ],
  );
  // The overridden compaction has no step; it is recorded, not dropped.
  assert.deepEqual(
    (trajectory.extra as { harness_kernel: Record<string, unknown> })
      .harness_kernel.superseded_compactions,
    [
      {
        event_id: earlier.id,
        recorded_at: earlier.timestamp,
        summarizes_through_event_id: third.id,
        scope: "local",
        superseded_by_event_id: later.id,
        summary: "summary through three",
      },
    ],
  );
  assert.deepEqual(
    (trajectory.extra as { harness_kernel: Record<string, unknown> })
      .harness_kernel.omitted_events,
    { "session.started": 1 },
  );

  // A compaction that reaches further forward is an ordinary second boundary.
  await compact(fourth, "summary through four");
  ({ trajectory, rebuilt, projected } = await exported());
  assert.deepEqual(projected, ["summary through four"]);
  assert.deepEqual(rebuilt, projected);
  assert.equal(
    trajectory.steps.filter(
      (step) => step.extra?.context_management !== undefined,
    ).length,
    2,
  );
});

test("ATIF export refuses to write a trajectory with no steps", async () => {
  const { journal, sessions } = fixture();
  const session = await sessions.create(childConfig);
  const journalEvents = await journal.read(session.id);
  assert.equal(journalEvents.length, 1);
  assert.throws(
    () =>
      toAtifTrajectory({
        session,
        events: [],
        config: childConfig,
        agent: { name: "h", version: "1" },
      }),
    /ATIF requires at least one step/,
  );
  // Events alone are not steps: this journal holds only session.started.
  assert.throws(
    () =>
      toAtifTrajectory({
        session,
        events: journalEvents,
        config: childConfig,
        agent: { name: "h", version: "1" },
      }),
    /ATIF requires at least one step: session .* has no system prompt/,
  );
});

test("a child's own result for an inherited tool call is the child's own step", async () => {
  const { journal, sessions, say } = fixture();
  const parent = await sessions.create(config);
  const child = await sessions.fork(parent.id, childConfig);
  // The parent context at the fork: one answered call and one still open,
  // as when a child is spawned from inside a tool.
  const inherited = [
    say("user", [{ type: "text", text: "Parent task." }]),
    say("assistant", [
      { type: "tool_call", id: "call_done", name: "read", input: {} },
      { type: "tool_call", id: "call_open", name: "spawn", input: {} },
    ]),
    say("tool", [
      {
        type: "tool_result",
        toolCallId: "call_done",
        isError: false,
        content: [{ type: "text", text: "inherited result" }],
      },
    ]),
  ];
  const own = await journal.append(
    child.id,
    messageEvent(
      say("tool", [
        {
          type: "tool_result",
          toolCallId: "call_open",
          isError: false,
          content: [{ type: "text", text: "the child's own result" }],
        },
      ]),
    ),
  );
  const trajectory = toAtifTrajectory({
    session: child,
    events: await journal.read(child.id),
    config: childConfig,
    agent: { name: "h", version: "1" },
    inherited,
  });
  const [, copiedAgent, ownStep] = trajectory.steps;
  assert.deepEqual(
    trajectory.steps.map((step) => [step.source, step.is_copied_context]),
    [
      ["user", true],
      ["agent", true],
      ["system", undefined],
    ],
  );
  // The copied step holds only what was inherited.
  assert.deepEqual(
    copiedAgent?.observation?.results.map((result) => [
      result.source_call_id,
      result.content,
    ]),
    [["call_done", "inherited result"]],
  );
  // The child's own work survives a consumer that filters copied steps.
  assert.deepEqual(ownStep?.observation, {
    results: [
      {
        content: "the child's own result",
        extra: {
          harness_kernel: {
            event_id: own.id,
            is_error: false,
            tool_call_id: "call_open",
          },
        },
      },
    ],
  });
  assert.equal(kernel(ownStep).answers_copied_tool_call, true);
  assert.equal(ownStep?.timestamp, own.timestamp);
});

test("ATIF export tolerates malformed content and keeps an unreferenced running child", async () => {
  const { journal, sessions, say } = fixture();
  const parent = await sessions.create(childConfig);
  const running = await sessions.fork(parent.id, childConfig, {
    purpose: "look around",
  });
  // projectContext() accepts a non-block content entry; so must the export.
  await journal.append(
    parent.id,
    messageEvent({
      ...say("user", []),
      content: [null, { type: "text", text: "hello" }] as never,
    }),
  );
  const events = await journal.read(parent.id);
  assert.doesNotThrow(() => projectContext(parent.id, events));
  const trajectory = toAtifTrajectory({
    session: parent,
    events,
    config: childConfig,
    agent: { name: "h", version: "1" },
  });
  const [started, user] = trajectory.steps;
  // No reference was supplied, so none is written, but the ID is kept.
  assert.equal(started?.source, "system");
  assert.equal(started?.observation, undefined);
  assert.deepEqual(kernel(started), {
    event_id: events[1]?.id,
    event_type: "child.started",
    child_session_id: running.id,
    fork_event_id: running.forkEventId,
    purpose: "look around",
  });
  assert.equal(user?.message, "[unencodable malformed block]\nhello");
});

test("ATIF export keeps each turn's result when a call id is reused", async () => {
  const { journal, sessions, say } = fixture();
  const session = await sessions.create(config);
  const call = (path: string): ContentBlock => ({
    type: "tool_call",
    id: "call_0",
    name: "read",
    input: { path },
  });
  const result = (text: string, status?: string): CanonicalMessage => ({
    ...say("tool", [
      {
        type: "tool_result",
        toolCallId: "call_0",
        isError: false,
        content: [{ type: "text", text }],
      },
    ]),
    ...(status === undefined ? {} : { metadata: { status } }),
  });
  for (const message of [
    say("user", [{ type: "text", text: "Read both files." }]),
    say("assistant", [call("a.txt")]),
    // A reconciled result still replaces the pending one of the same call.
    result("submitted", "pending"),
    result("contents of a", "succeeded"),
    // The provider names the next turn's call call_0 again.
    say("assistant", [call("b.txt")]),
    result("contents of b"),
    say("assistant", [{ type: "text", text: "Done." }]),
  ]) {
    await journal.append(session.id, messageEvent(message));
  }
  const trajectory = toAtifTrajectory({
    session,
    events: await journal.read(session.id),
    config,
    agent: { name: "h", version: "1" },
  });
  const withCalls = trajectory.steps.filter(
    (step) => step.tool_calls !== undefined,
  );
  assert.deepEqual(
    withCalls.map((step) => [
      step.tool_calls!.map((item) => item.arguments.path),
      step.observation?.results.map((item) => [
        item.source_call_id,
        item.content,
      ]),
    ]),
    [
      [["a.txt"], [["call_0", "contents of a"]]],
      [["b.txt"], [["call_0", "contents of b"]]],
    ],
  );
});
