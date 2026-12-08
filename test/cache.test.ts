import assert from "node:assert/strict";
import test from "node:test";
import {
  cacheControl,
  cacheUsage,
  foldProjection,
  fromAnthropicMessage,
  fromOpenAIChatCompletion,
  inputTokenAccounting,
  MAX_CACHE_BREAKPOINTS,
  MemoryJournalStore,
  ProviderEncodingError,
  telemetryCacheUsage,
  telemetryProjection,
  toAnthropicInput,
  toAnthropicTools,
  toOpenAIChatInput,
  toOpenAIChatTools,
  toOpenAIInput,
  type AnthropicEncodeOptions,
  type CanonicalMessage,
  type ContentBlock,
  type ModelTelemetry,
  type ToolDefinition,
} from "../src/index.js";

const createdAt = "2026-01-01T00:00:00.000Z";

function message(
  id: string,
  role: CanonicalMessage["role"],
  content: ContentBlock[],
): CanonicalMessage {
  return { id, role, createdAt, content };
}

const tools: ToolDefinition[] = [
  {
    name: "read",
    description: "Read a file",
    inputSchema: { type: "object", properties: { path: { type: "string" } } },
  },
  {
    name: "search",
    description: "Search the repository",
    inputSchema: { type: "object", properties: { query: { type: "string" } } },
  },
];

/** System prompt, a user task, one assistant tool turn, and its result. */
const transcript: CanonicalMessage[] = [
  message("m1", "system", [{ type: "text", text: "You are careful." }]),
  message("m2", "user", [{ type: "text", text: "Find the bug." }]),
  message("m3", "assistant", [
    { type: "text", text: "Reading." },
    { type: "tool_call", id: "call_1", name: "read", input: { path: "a.ts" } },
  ]),
  message("m4", "tool", [
    {
      type: "tool_result",
      toolCallId: "call_1",
      name: "read",
      isError: false,
      content: [{ type: "text", text: "export const a = 1;" }],
    },
  ]),
];

function anthropicResponse(usage: Record<string, unknown>): unknown {
  return {
    id: "msg_usage",
    model: "claude-served",
    stop_reason: "end_turn",
    content: [{ type: "text", text: "done" }],
    usage,
  };
}

test("Anthropic usage keeps cache writes by lifetime beside the unchanged totals", () => {
  // The usage object from Anthropic's 1-hour cache documentation.
  const normalized = fromAnthropicMessage(
    anthropicResponse({
      input_tokens: 2048,
      cache_read_input_tokens: 1800,
      cache_creation_input_tokens: 248,
      output_tokens: 503,
      cache_creation: {
        ephemeral_5m_input_tokens: 148,
        ephemeral_1h_input_tokens: 100,
      },
    }),
    { model: "claude-requested" },
  );
  assert.deepEqual(normalized.telemetry.usage, {
    inputTokens: 2048,
    outputTokens: 503,
    cacheReadTokens: 1800,
    cacheWriteTokens: 248,
    cacheWrites: [
      { ttl: "5m", tokens: 148 },
      { ttl: "1h", tokens: 100 },
    ],
  });
  const detail = normalized.telemetry.usage.cacheWrites ?? [];
  assert.equal(
    detail.reduce((total, write) => total + write.tokens, 0),
    normalized.telemetry.usage.cacheWriteTokens,
  );
});

test("cache write detail is absent when unreported and omits lifetimes that wrote nothing", () => {
  const unreported = fromAnthropicMessage(
    anthropicResponse({
      input_tokens: 100,
      output_tokens: 20,
      cache_read_input_tokens: 80,
      cache_creation_input_tokens: 10,
    }),
    { model: "claude" },
  );
  assert.deepEqual(unreported.telemetry.usage, {
    inputTokens: 100,
    outputTokens: 20,
    cacheReadTokens: 80,
    cacheWriteTokens: 10,
  });

  const oneLifetime = fromAnthropicMessage(
    anthropicResponse({
      input_tokens: 5,
      output_tokens: 1,
      cache_creation_input_tokens: 40,
      cache_creation: {
        ephemeral_5m_input_tokens: 0,
        ephemeral_1h_input_tokens: 40,
        unrelated_counter: 9,
      },
    }),
    { model: "claude" },
  );
  assert.deepEqual(oneLifetime.telemetry.usage.cacheWrites, [
    { ttl: "1h", tokens: 40 },
  ]);
  // The exact provider payload is still retained for anything not modelled.
  assert.deepEqual(
    (
      oneLifetime.providerSnapshot?.raw as {
        usage: { cache_creation: Record<string, number> };
      }
    ).usage.cache_creation.unrelated_counter,
    9,
  );
});

test("cacheUsage reads OpenAI-style and Anthropic-style usage the same way", () => {
  // The same request seen through both conventions: a 10,000-token prompt of
  // which 7,000 were read from cache and 2,000 written to it.
  const openai = fromOpenAIChatCompletion(
    {
      id: "chat_usage",
      choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
      usage: {
        prompt_tokens: 10000,
        completion_tokens: 60,
        prompt_tokens_details: {
          cached_tokens: 7000,
          cache_write_tokens: 2000,
        },
      },
    },
    { model: "anthropic/claude" },
  ).telemetry;
  const anthropic = fromAnthropicMessage(
    anthropicResponse({
      input_tokens: 1000,
      output_tokens: 60,
      cache_read_input_tokens: 7000,
      cache_creation_input_tokens: 2000,
    }),
    { model: "claude" },
  ).telemetry;

  // The raw field differs: OpenAI counts cached tokens inside it.
  assert.equal(openai.usage.inputTokens, 10000);
  assert.equal(anthropic.usage.inputTokens, 1000);

  const expected = {
    uncachedInputTokens: 1000,
    cacheReadTokens: 7000,
    cacheWriteTokens: 2000,
    totalInputTokens: 10000,
    hitRatio: 0.7,
  };
  assert.deepEqual(cacheUsage(openai.usage, "cache_inclusive"), expected);
  assert.deepEqual(cacheUsage(anthropic.usage, "cache_exclusive"), expected);
  assert.equal(inputTokenAccounting(openai), "cache_inclusive");
  assert.equal(inputTokenAccounting(anthropic), "cache_exclusive");
  assert.deepEqual(telemetryCacheUsage(openai), expected);
  assert.deepEqual(telemetryCacheUsage(anthropic), expected);
});

test("cacheUsage reports absence instead of guessing", () => {
  assert.deepEqual(
    cacheUsage({ inputTokens: 0, outputTokens: 0 }, "cache_inclusive"),
    {
      uncachedInputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      totalInputTokens: 0,
      hitRatio: null,
    },
  );
  // More cache tokens than input contradicts inclusive accounting.
  assert.equal(
    cacheUsage(
      { inputTokens: 100, outputTokens: 1, cacheReadTokens: 900 },
      "cache_inclusive",
    ),
    null,
  );
  assert.equal(
    cacheUsage({ inputTokens: -1, outputTokens: 0 }, "cache_exclusive"),
    null,
  );
  assert.throws(
    () => cacheUsage({ inputTokens: 1, outputTokens: 0 }, "openai" as never),
    /accounting must be/,
  );

  const unknownWithCache = {
    provider: "bedrock-custom",
    usage: { inputTokens: 100, outputTokens: 1, cacheReadTokens: 900 },
  };
  assert.equal(inputTokenAccounting(unknownWithCache), null);
  assert.equal(telemetryCacheUsage(unknownWithCache), null);

  // Without cache tokens both conventions agree, so no family is needed.
  assert.deepEqual(
    telemetryCacheUsage({
      provider: "bedrock-custom",
      usage: { inputTokens: 100, outputTokens: 1 },
    }),
    {
      uncachedInputTokens: 100,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      totalInputTokens: 100,
      hitRatio: 0,
    },
  );
  // An adapter can declare its accounting in the recorded usage.
  assert.deepEqual(
    telemetryCacheUsage({
      provider: "bedrock-custom",
      usage: {
        inputTokens: 100,
        outputTokens: 1,
        cacheReadTokens: 900,
        inputAccounting: "cache_exclusive",
      },
    }),
    {
      uncachedInputTokens: 100,
      cacheReadTokens: 900,
      cacheWriteTokens: 0,
      totalInputTokens: 1000,
      hitRatio: 0.9,
    },
  );
});

test("telemetry projection folds session cache health across providers", async () => {
  const journal = new MemoryJournalStore();
  const calls: ModelTelemetry[] = [
    {
      provider: "anthropic",
      model: "claude",
      latencyMs: 10,
      stopReason: "tool_use",
      usage: {
        inputTokens: 50,
        outputTokens: 5,
        cacheWriteTokens: 950,
        cacheWrites: [
          { ttl: "1h", tokens: 900 },
          { ttl: "5m", tokens: 50 },
        ],
      },
    },
    {
      provider: "anthropic",
      model: "claude",
      latencyMs: 10,
      stopReason: "end",
      usage: {
        inputTokens: 20,
        outputTokens: 5,
        cacheReadTokens: 950,
        cacheWriteTokens: 30,
        cacheWrites: [{ ttl: "5m", tokens: 30 }],
      },
    },
    {
      provider: "openai-chat",
      model: "gpt",
      latencyMs: 10,
      stopReason: "end",
      usage: {
        inputTokens: 1000,
        outputTokens: 5,
        cacheReadTokens: 800,
        cacheWriteTokens: 0,
      },
    },
    {
      provider: "custom",
      model: "x",
      latencyMs: 10,
      stopReason: "end",
      usage: {
        inputTokens: 10,
        outputTokens: 1,
        cacheReadTokens: 400,
        cacheWriteTokens: 70,
        cacheWrites: [{ ttl: "5m", tokens: 70 }],
      },
    },
    // A thrown model call is journaled with zero usage and any provider name.
    {
      provider: "custom",
      model: "x",
      latencyMs: 0,
      stopReason: "error",
      usage: { inputTokens: 0, outputTokens: 0 },
    },
  ];
  for (const telemetry of calls) {
    await journal.append("cache-session", {
      category: "trace",
      type: "model.call.completed",
      data: { telemetry },
    });
  }
  const events = await journal.read("cache-session");
  const summary = foldProjection("cache-session", events, telemetryProjection);

  assert.equal(summary.version, 4);
  // Existing sums keep their raw, provider-reported meaning.
  assert.equal(summary.state.modelCalls, 5);
  assert.equal(summary.state.inputTokens, 1080);
  assert.equal(summary.state.cacheReadTokens, 2150);
  assert.equal(summary.state.cacheWriteTokens, 1050);
  // The unattributed call is excluded from every cache figure, including
  // the split by lifetime: its 70 five-minute tokens are not in the 80.
  assert.deepEqual(summary.state.cache, {
    attributedCalls: 4,
    unattributedCalls: 1,
    uncachedInputTokens: 50 + 20 + 200,
    cacheReadTokens: 950 + 800,
    cacheWriteTokens: 950 + 30,
    totalInputTokens: 1000 + 1000 + 1000,
    hitRatio: 1750 / 3000,
    callsWithCacheRead: 2,
    callsWithCacheWrite: 2,
    cacheWriteTokensByTtl: { "1h": 900, "5m": 80 },
  });

  // Folding from a snapshot gives the same view as folding from the start.
  const prefix = foldProjection(
    "cache-session",
    events.slice(0, 2),
    telemetryProjection,
  );
  assert.deepEqual(
    foldProjection("cache-session", events, telemetryProjection, prefix).state,
    summary.state,
  );
  assert.equal(telemetryProjection.initial().cache.hitRatio, null);
});

test("telemetry projection counts the calls whose cost is unknown", async () => {
  const journal = new MemoryJournalStore();
  const completed = (
    costUsd?: number,
    error?: string,
    extra: Record<string, unknown> = {},
  ) => ({
    category: "trace" as const,
    type: "model.call.completed",
    data: {
      ...(error === undefined ? {} : { error }),
      telemetry: {
        provider: "openai-chat",
        model: "gpt",
        latencyMs: 1,
        stopReason: error === undefined ? "end" : "error",
        usage: { inputTokens: 10, outputTokens: 1 },
        ...(costUsd === undefined ? {} : { costUsd }),
      },
      ...extra,
    },
  });
  const trace = (type: string, data: Record<string, unknown> = {}) => ({
    category: "trace" as const,
    type,
    data,
  });
  const fold = async (sessionId: string) =>
    foldProjection(
      sessionId,
      await journal.read(sessionId),
      telemetryProjection,
    ).state;

  // Nothing reported a cost: the zero is unknown, not free.
  await journal.append("unpriced", completed());
  await journal.append("unpriced", completed());
  const unknown = await fold("unpriced");
  assert.equal(unknown.costUsd, 0);
  assert.equal(unknown.unpricedModelCalls, 2);
  assert.equal(unknown.thrownModelCalls, 0);
  assert.equal(unknown.modelCalls, 2);

  // Every call reported a cost, one of them a real zero: the sum is complete.
  await journal.append("priced", completed(0));
  await journal.append("priced", completed(0.25));
  const known = await fold("priced");
  assert.equal(known.costUsd, 0.25);
  assert.equal(known.unpricedModelCalls, 0);

  // An invocation that threw has nothing to price. It is counted on its own
  // and does not turn a complete cost into a lower bound.
  await journal.append("thrown", completed(0.5));
  await journal.append("thrown", completed(undefined, "connection reset"));
  await journal.append("thrown", trace("model.call.started"));
  await journal.append("thrown", completed(0.25));
  const thrown = await fold("thrown");
  assert.equal(thrown.costUsd, 0.75);
  assert.equal(thrown.unpricedModelCalls, 0);
  assert.equal(thrown.thrownModelCalls, 1);
  assert.equal(thrown.lastModelCallThrown, false);
  assert.equal(thrown.modelCalls, 3);
  assert.equal(thrown.stopReasons.error, 1);

  // A failure followed by model.protocol.error was a response that arrived
  // and was rejected. With no recorded telemetry its cost is unknown.
  await journal.append("rejected", completed(undefined, "duplicate ids"));
  const pending = await fold("rejected");
  assert.equal(pending.thrownModelCalls, 1);
  assert.equal(pending.lastModelCallThrown, true);
  await journal.append("rejected", trace("model.protocol.error"));
  // A second protocol error does not reclassify anything twice.
  await journal.append("rejected", trace("model.protocol.error"));
  const rejected = await fold("rejected");
  assert.equal(rejected.thrownModelCalls, 0);
  assert.equal(rejected.unpricedModelCalls, 1);
  assert.equal(rejected.lastModelCallThrown, false);

  // A rejected response journaled with its real telemetry is priced from
  // it, and one whose telemetry was unusable is unpriced.
  await journal.append(
    "response-telemetry",
    completed(undefined, "duplicate ids", {
      responseTelemetry: { costUsd: 0.4 },
    }),
  );
  await journal.append("response-telemetry", trace("model.protocol.error"));
  await journal.append(
    "response-telemetry",
    completed(undefined, "bad telemetry", { responseTelemetry: null }),
  );
  await journal.append("response-telemetry", trace("model.protocol.error"));
  const withResponse = await fold("response-telemetry");
  assert.equal(withResponse.costUsd, 0.4);
  assert.equal(withResponse.unpricedModelCalls, 1);
  assert.equal(withResponse.thrownModelCalls, 0);

  // A call lost to a crash may have been billed. A lost assistant message
  // (phase "record") is not a second call: its completion was counted.
  await journal.append("lost", trace("model.call.started"));
  await journal.append(
    "lost",
    trace("model.call.interrupted", { phase: "invoke" }),
  );
  await journal.append("lost", completed(0.1));
  await journal.append(
    "lost",
    trace("model.call.interrupted", { phase: "record" }),
  );
  const lost = await fold("lost");
  assert.equal(lost.unpricedModelCalls, 1);
  assert.equal(lost.costUsd, 0.1);
  assert.equal(lost.modelCalls, 1);

  // A completion with no telemetry at all, or a cost that is not a
  // non-negative finite number, is unknown rather than free or garbage.
  await journal.append("odd", trace("model.call.completed", {}));
  await journal.append("odd", completed(-1));
  await journal.append("odd", completed("0.5" as unknown as number));
  const odd = await fold("odd");
  assert.equal(odd.costUsd, 0);
  assert.equal(odd.unpricedModelCalls, 3);
  assert.equal(odd.modelCalls, 2);

  // The figures fold incrementally like every other, including across the
  // pair of events that reclassifies a failure.
  for (const sessionId of [
    "thrown",
    "rejected",
    "response-telemetry",
    "lost",
  ]) {
    const events = await journal.read(sessionId);
    for (let cut = 0; cut <= events.length; cut += 1) {
      const prefix = foldProjection(
        sessionId,
        events.slice(0, cut),
        telemetryProjection,
      );
      assert.deepEqual(
        foldProjection(sessionId, events, telemetryProjection, prefix).state,
        await fold(sessionId),
        `${sessionId} resumed at ${cut}`,
      );
    }
  }
  const initial = telemetryProjection.initial();
  assert.equal(initial.unpricedModelCalls, 0);
  assert.equal(initial.thrownModelCalls, 0);
  assert.equal(initial.lastModelCallThrown, false);
});

test("encoders without cache hints produce exactly the output they always did", () => {
  const anthropic = {
    system: "You are careful.",
    messages: [
      { role: "user", content: [{ type: "text", text: "Find the bug." }] },
      {
        role: "assistant",
        content: [
          { type: "text", text: "Reading." },
          {
            type: "tool_use",
            id: "call_1",
            name: "read",
            input: { path: "a.ts" },
          },
        ],
      },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "call_1",
            is_error: false,
            content: "export const a = 1;",
          },
        ],
      },
    ],
  };
  const chat = [
    { role: "system", content: "You are careful." },
    { role: "user", content: "Find the bug." },
    {
      role: "assistant",
      content: "Reading.",
      tool_calls: [
        {
          id: "call_1",
          type: "function",
          function: { name: "read", arguments: '{"path":"a.ts"}' },
        },
      ],
    },
    { role: "tool", tool_call_id: "call_1", content: "export const a = 1;" },
  ];
  const chatTools = tools.map((tool) => ({
    type: "function",
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.inputSchema,
    },
  }));

  // String equality, so key order is part of the comparison.
  assert.equal(
    JSON.stringify(toAnthropicInput(transcript)),
    JSON.stringify(anthropic),
  );
  assert.equal(
    JSON.stringify(toAnthropicInput(transcript, {})),
    JSON.stringify(anthropic),
  );
  assert.equal(
    JSON.stringify(toAnthropicInput(transcript, { cache: {} })),
    JSON.stringify(anthropic),
  );
  assert.equal(
    JSON.stringify(toOpenAIChatInput(transcript)),
    JSON.stringify(chat),
  );
  assert.equal(
    JSON.stringify(toOpenAIChatInput(transcript, { cache: {} })),
    JSON.stringify(chat),
  );
  assert.equal(
    JSON.stringify(toOpenAIChatTools(tools)),
    JSON.stringify(chatTools),
  );
  assert.equal(
    JSON.stringify(toOpenAIChatTools(tools, { cache: {} })),
    JSON.stringify(chatTools),
  );
});

test("Anthropic cache hints mark the system prompt and the tail of the messages", () => {
  const before = JSON.stringify(transcript);
  const encoded = toAnthropicInput(transcript, {
    cache: { system: "long", tail: "short" },
  });
  assert.deepEqual(encoded.system, [
    {
      type: "text",
      text: "You are careful.",
      cache_control: { type: "ephemeral", ttl: "1h" },
    },
  ]);
  const messages = encoded.messages as Array<{
    role: string;
    content: Array<Record<string, unknown>>;
  }>;
  // Only the final block of the final message carries the moving breakpoint.
  assert.deepEqual(messages.at(-1)?.content.at(-1), {
    type: "tool_result",
    tool_use_id: "call_1",
    is_error: false,
    content: "export const a = 1;",
    cache_control: { type: "ephemeral" },
  });
  const marked = messages.flatMap((entry) =>
    entry.content.filter((block) => block.cache_control !== undefined),
  );
  assert.equal(marked.length, 1);
  assert.equal(JSON.stringify(transcript), before);

  // The tail moves as the conversation grows; earlier content is unchanged.
  const longer = [
    ...transcript,
    message("m5", "assistant", [{ type: "text", text: "Found it." }]),
    message("m6", "user", [{ type: "text", text: "Fix it." }]),
  ];
  const next = toAnthropicInput(longer, { cache: { tail: "short" } });
  assert.equal(next.system, "You are careful.");
  const nextMessages = next.messages as typeof messages;
  assert.deepEqual(nextMessages.at(-1)?.content, [
    { type: "text", text: "Fix it.", cache_control: { type: "ephemeral" } },
  ]);
  assert.equal(nextMessages[2]?.content[0]?.cache_control, undefined);
});

test("the tail breakpoint never lands on a thinking block or empty text", () => {
  const thinking = fromAnthropicMessage(
    {
      id: "msg_thinking",
      stop_reason: "end_turn",
      content: [
        { type: "text", text: "Partial answer." },
        { type: "thinking", thinking: "keep going", signature: "sig-1" },
        { type: "redacted_thinking", data: "opaque" },
      ],
      usage: { input_tokens: 1, output_tokens: 1 },
    },
    { model: "claude" },
  ).message;
  const encoded = toAnthropicInput(
    [
      message("u1", "user", [{ type: "text", text: "Go." }]),
      thinking,
      // An empty text block that is still sent. An assistant message of
      // nothing but empty text is left out by the encoder since 0.3.2, so
      // the block is a user's here.
      message("u2", "user", [{ type: "text", text: "" }]),
    ],
    { cache: { tail: "long" } },
  );
  const messages = encoded.messages as Array<{
    content: Array<Record<string, unknown>>;
  }>;
  const flat = messages.flatMap((entry) => entry.content);
  assert.deepEqual(
    flat.map((block) => [block.type, block.cache_control !== undefined]),
    [
      ["text", false],
      ["text", true],
      ["thinking", false],
      ["redacted_thinking", false],
      ["text", false],
    ],
  );
  assert.deepEqual(flat[1]?.cache_control, { type: "ephemeral", ttl: "1h" });
  // The signed thinking block is still echoed verbatim.
  assert.deepEqual(flat[2], {
    type: "thinking",
    thinking: "keep going",
    signature: "sig-1",
  });

  // Nothing cacheable: the hint places no breakpoint and changes nothing else.
  const onlyThinking = toAnthropicInput(
    [{ ...thinking, content: thinking.content.slice(1) }],
    { cache: { tail: "short" } },
  );
  assert.equal(JSON.stringify(onlyThinking).includes("cache_control"), false);
});

test("tool encoders place a breakpoint on the last tool without reordering", () => {
  assert.deepEqual(toAnthropicTools(tools), [
    {
      name: "read",
      description: "Read a file",
      input_schema: tools[0]!.inputSchema,
    },
    {
      name: "search",
      description: "Search the repository",
      input_schema: tools[1]!.inputSchema,
    },
  ]);
  const cached = toAnthropicTools(tools, { cache: { tools: "long" } });
  assert.deepEqual(
    cached.map((tool) => tool.name),
    ["read", "search"],
  );
  assert.equal(cached[0]?.cache_control, undefined);
  assert.deepEqual(cached[1]?.cache_control, { type: "ephemeral", ttl: "1h" });
  assert.deepEqual(toAnthropicTools([], { cache: { tools: "short" } }), []);

  const chat = toOpenAIChatTools(tools, { cache: { tools: "short" } });
  assert.equal(chat[0]?.cache_control, undefined);
  assert.deepEqual(chat[1], {
    type: "function",
    function: {
      name: "search",
      description: "Search the repository",
      parameters: tools[1]!.inputSchema,
    },
    cache_control: { type: "ephemeral" },
  });
});

test("cache hints reject a longer lifetime after a shorter one", () => {
  for (const cache of [
    { system: "short", tail: "long" },
    { tools: "short", system: "long" },
    { tools: "short", tail: "long" },
  ] as const) {
    assert.throws(
      () => toAnthropicInput(transcript, { cache }),
      /longer lifetimes must come first/,
    );
    assert.throws(
      () => toAnthropicTools(tools, { cache }),
      /longer lifetimes must come first/,
    );
    assert.throws(
      () => toOpenAIChatInput(transcript, { cache }),
      /longer lifetimes must come first/,
    );
    assert.throws(
      () => toOpenAIChatTools(tools, { cache }),
      /longer lifetimes must come first/,
    );
  }
  for (const cache of [
    { tools: "long", system: "long", tail: "long" },
    { tools: "long", system: "long", tail: "short" },
    { tools: "long", system: "short", tail: "short" },
    { tools: "short", system: "short", tail: "short" },
  ] as const) {
    assert.doesNotThrow(() => toAnthropicInput(transcript, { cache }));
  }
  assert.throws(
    () => toAnthropicInput(transcript, { cache: { tail: "1h" as never } }),
    /cache.tail must be "short" or "long"/,
  );
  assert.throws(
    () =>
      toAnthropicInput(transcript, { cache: { messages: "short" } as never }),
    /unknown cache hint: messages/,
  );
  assert.throws(() => cacheControl("5m" as never), /cache ttl must be/);
  assert.deepEqual(cacheControl("short"), { type: "ephemeral" });
  assert.deepEqual(cacheControl("long"), { type: "ephemeral", ttl: "1h" });
});

test("cache hints respect the provider breakpoint limit and existing markers", () => {
  const marker = { type: "ephemeral" };
  const preMarked = (id: string, text: string): CanonicalMessage =>
    message(id, "user", [
      {
        type: "text",
        text,
        providerMetadata: { raw: { type: "text", cache_control: marker } },
      },
    ]);
  const existing = [
    message("s", "system", [{ type: "text", text: "System." }]),
    preMarked("u1", "one"),
    message("a1", "assistant", [{ type: "text", text: "ok" }]),
    preMarked("u2", "two"),
    message("a2", "assistant", [{ type: "text", text: "ok" }]),
    message("u3", "user", [{ type: "text", text: "three" }]),
  ];
  assert.equal(MAX_CACHE_BREAKPOINTS, 4);
  // Two existing markers plus system and tail is exactly the limit.
  assert.doesNotThrow(() =>
    toAnthropicInput(existing, { cache: { system: "short", tail: "short" } }),
  );
  // The planned tools breakpoint is a fifth.
  assert.throws(
    () =>
      toAnthropicInput(existing, {
        cache: { tools: "short", system: "short", tail: "short" },
      }),
    (error: unknown) =>
      error instanceof ProviderEncodingError &&
      /5 cache breakpoints; Anthropic accepts at most 4/.test(error.message),
  );
  // Without hints the encoder never counts or rejects markers.
  assert.doesNotThrow(() => toAnthropicInput(existing));

  // A tail block that is already marked the same way is left alone.
  const same = toAnthropicInput([preMarked("u1", "one")], {
    cache: { tail: "short" },
  });
  assert.deepEqual(same.messages, [
    {
      role: "user",
      content: [{ type: "text", cache_control: marker, text: "one" }],
    },
  ]);
  assert.throws(
    () =>
      toAnthropicInput([preMarked("u1", "one")], { cache: { tail: "long" } }),
    /already carries a different cache_control/,
  );
});

test("OpenAI-compatible cache hints use cache_control on text content parts", () => {
  const before = JSON.stringify(transcript);
  const wire = toOpenAIChatInput(transcript, {
    cache: { system: "long", tail: "short" },
  });
  assert.deepEqual(wire, [
    {
      role: "system",
      content: [
        {
          type: "text",
          text: "You are careful.",
          cache_control: { type: "ephemeral", ttl: "1h" },
        },
      ],
    },
    { role: "user", content: "Find the bug." },
    {
      role: "assistant",
      content: "Reading.",
      tool_calls: [
        {
          id: "call_1",
          type: "function",
          function: { name: "read", arguments: '{"path":"a.ts"}' },
        },
      ],
    },
    {
      role: "tool",
      tool_call_id: "call_1",
      content: [
        {
          type: "text",
          text: "export const a = 1;",
          cache_control: { type: "ephemeral" },
        },
      ],
    },
  ]);
  assert.equal(JSON.stringify(transcript), before);

  // An assistant turn with only tool calls has no text part to mark, so the
  // tail walks back to the nearest message that has one.
  const pendingCalls = toOpenAIChatInput(
    [
      transcript[1]!,
      message("a", "assistant", [
        { type: "tool_call", id: "call_2", name: "read", input: {} },
      ]),
    ],
    { cache: { tail: "short" } },
  );
  assert.deepEqual(pendingCalls[0], {
    role: "user",
    content: [
      {
        type: "text",
        text: "Find the bug.",
        cache_control: { type: "ephemeral" },
      },
    ],
  });
  assert.equal(pendingCalls[1]?.content, null);

  // A lone system message takes one breakpoint, the longer one.
  const systemOnly = toOpenAIChatInput([transcript[0]!], {
    cache: { system: "long", tail: "short" },
  });
  assert.deepEqual(systemOnly, [
    {
      role: "system",
      content: [
        {
          type: "text",
          text: "You are careful.",
          cache_control: { type: "ephemeral", ttl: "1h" },
        },
      ],
    },
  ]);
});

test("the Responses encoder refuses cache hints instead of ignoring them", () => {
  assert.throws(
    () => toOpenAIInput(transcript, { cache: { tail: "short" } } as never),
    /toOpenAIInput does not place cache breakpoints/,
  );
});

test("lifetime order is checked across hints and markers already on blocks", () => {
  const marked = (
    id: string,
    control: Record<string, unknown>,
  ): CanonicalMessage =>
    message(id, "user", [
      {
        type: "text",
        text: `block ${id}`,
        providerMetadata: { raw: { type: "text", cache_control: control } },
      },
    ]);
  const system = transcript[0]!;
  const reply = message("a", "assistant", [{ type: "text", text: "ok" }]);
  const last = message("u9", "user", [{ type: "text", text: "next" }]);
  const outOfOrder = (error: unknown): boolean =>
    error instanceof ProviderEncodingError &&
    /one-hour cache breakpoint would follow a five-minute one/.test(
      error.message,
    );

  // A five-minute marker already on a block, then a one-hour tail.
  assert.throws(
    () =>
      toAnthropicInput([marked("u1", { type: "ephemeral" }), reply, last], {
        cache: { tail: "long" },
      }),
    outOfOrder,
  );
  assert.throws(
    () =>
      toAnthropicInput(
        [marked("u1", { type: "ephemeral", ttl: "5m" }), reply, last],
        { cache: { tail: "long" } },
      ),
    outOfOrder,
  );
  // A five-minute system or tools hint, then a one-hour marker on a block.
  const oneHour = marked("u1", { type: "ephemeral", ttl: "1h" });
  assert.throws(
    () => toAnthropicInput([system, oneHour], { cache: { system: "short" } }),
    outOfOrder,
  );
  assert.throws(
    () => toAnthropicInput([oneHour], { cache: { tools: "short" } }),
    outOfOrder,
  );

  // Longer first is accepted, whoever placed the markers.
  assert.doesNotThrow(() =>
    toAnthropicInput([system, oneHour, reply, last], {
      cache: { tools: "long", system: "long", tail: "short" },
    }),
  );
  assert.doesNotThrow(() =>
    toAnthropicInput([system, oneHour, reply, last], {
      cache: { tail: "long" },
    }),
  );
  // Without hints the encoder still does not inspect markers.
  assert.doesNotThrow(() =>
    toAnthropicInput([marked("u1", { type: "ephemeral" }), reply, oneHour]),
  );
});

test("toAnthropicInput accepts an options variable that may be undefined", () => {
  // A compile-time regression: this call must type-check.
  const encode = (options: AnthropicEncodeOptions | undefined) =>
    toAnthropicInput(transcript, options);
  assert.equal(encode(undefined).system, "You are careful.");
  assert.deepEqual(encode({ cache: { system: "short" } }).system, [
    {
      type: "text",
      text: "You are careful.",
      cache_control: { type: "ephemeral" },
    },
  ]);
  // Calls without cache hints keep the narrow string-typed result.
  const plain: string | undefined = toAnthropicInput(transcript).system;
  const described: string | undefined = toAnthropicInput(transcript, {
    unencodable: "describe",
  }).system;
  assert.equal(plain, described);
});
