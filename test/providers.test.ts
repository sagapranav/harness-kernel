import assert from "node:assert/strict";
import test from "node:test";
import {
  createChatCompletionStreamAccumulator,
  fromAnthropicMessage,
  fromOpenAIChatCompletion,
  fromOpenAIResponse,
  inlineArtifactBytes,
  MemoryArtifactStore,
  MemoryJournalStore,
  nowIso,
  ProviderEncodingError,
  REASONING_DETAIL_DELTA_FIELDS,
  runAgentLoop,
  sseJsonEvents,
  toAnthropicInput,
  toOpenAIChatInput,
  toOpenAIChatTools,
  toOpenAIInput,
  type CanonicalMessage,
} from "../src/index.js";

test("OpenAI Responses normalization retains tools, usage, and unknown blocks", () => {
  const normalized = fromOpenAIResponse(
    {
      id: "resp_1",
      model: "served-model",
      status: "completed",
      output: [
        {
          type: "message",
          content: [
            { type: "output_text", text: "hello" },
            { type: "future_block", payload: 1 },
          ],
        },
        {
          type: "function_call",
          call_id: "call_1",
          name: "search",
          arguments: '{"query":"logs"}',
        },
      ],
      usage: {
        input_tokens: 20,
        output_tokens: 5,
        input_tokens_details: { cached_tokens: 10 },
      },
    },
    { model: "requested-model", latencyMs: 50 },
  );

  assert.equal(normalized.message.id, "resp_1");
  assert.equal(normalized.telemetry.servedModel, "served-model");
  assert.equal(normalized.telemetry.usage.cacheReadTokens, 10);
  assert.equal(
    normalized.message.content.some((block) => block.type === "provider"),
    true,
  );
  const call = normalized.message.content.find(
    (block) => block.type === "tool_call",
  );
  assert.equal(call?.type, "tool_call");
  if (call?.type === "tool_call") {
    assert.equal(call.id, "call_1");
    assert.equal(call.name, "search");
    assert.deepEqual(call.input, { query: "logs" });
  }
  assert.equal(normalized.providerSnapshot?.provider, "openai");
});

test("OpenAI Chat Completions normalization supports compatible endpoints", () => {
  const normalized = fromOpenAIChatCompletion(
    {
      id: "chat_1",
      model: "compat-model",
      choices: [
        {
          finish_reason: "tool_calls",
          message: {
            content: null,
            tool_calls: [
              {
                id: "call_2",
                function: { name: "lookup", arguments: '{"id":2}' },
              },
            ],
          },
        },
      ],
      usage: { prompt_tokens: 7, completion_tokens: 3 },
    },
    { model: "compat-model" },
  );
  assert.equal(normalized.telemetry.stopReason, "tool_use");
  assert.equal(normalized.message.content[0]?.type, "tool_call");
});

test("Anthropic normalization and outbound encoders preserve shared semantics", () => {
  const normalized = fromAnthropicMessage(
    {
      id: "msg_1",
      model: "served-claude",
      stop_reason: "tool_use",
      content: [
        { type: "thinking", thinking: "inspect", signature: "sig" },
        { type: "text", text: "I will inspect." },
        {
          type: "tool_use",
          id: "tool_1",
          name: "read",
          input: { path: "a.ts" },
        },
      ],
      usage: {
        input_tokens: 100,
        output_tokens: 20,
        cache_read_input_tokens: 80,
        cache_creation_input_tokens: 10,
        output_tokens_details: { thinking_tokens: 12 },
      },
    },
    { model: "requested-claude" },
  );

  assert.equal(normalized.telemetry.stopReason, "tool_use");
  assert.equal(normalized.telemetry.usage.cacheReadTokens, 80);
  assert.equal(normalized.telemetry.usage.cacheWriteTokens, 10);
  assert.equal(normalized.telemetry.usage.reasoningTokens, 12);
  const encoded = toAnthropicInput([normalized.message]);
  assert.equal(encoded.messages[0]?.role, "assistant");
  assert.equal(
    (encoded.messages[0]?.content as Array<{ type: string }>).some(
      (block) => block.type === "tool_use",
    ),
    true,
  );
  // OpenAI has no input concept for Anthropic thinking; it is dropped on the
  // wire (kept in the journal), and the rest of the message still encodes.
  const asOpenAI = toOpenAIInput([normalized.message]);
  assert.equal(
    asOpenAI.some((item) => item.type === "reasoning"),
    false,
  );
  assert.ok(asOpenAI.some((item) => item.type === "function_call"));
});

test("OpenAI Responses encoding preserves item order and fails on unsupported artifacts", () => {
  const messages = [
    {
      id: "assistant",
      role: "assistant" as const,
      createdAt: "2026-01-01T00:00:00.000Z",
      content: [
        { type: "text" as const, text: "before" },
        {
          type: "tool_call" as const,
          id: "call-1",
          name: "lookup",
          input: { id: 1 },
        },
      ],
    },
    {
      id: "tool",
      role: "tool" as const,
      createdAt: "2026-01-01T00:00:00.000Z",
      content: [
        {
          type: "tool_result" as const,
          toolCallId: "call-1",
          isError: false,
          content: [{ type: "text" as const, text: "result" }],
        },
      ],
    },
  ];
  assert.deepEqual(
    toOpenAIInput(messages).map((item) => item.type),
    ["message", "function_call", "function_call_output"],
  );

  assert.throws(
    () =>
      toOpenAIInput([
        {
          id: "image",
          role: "user",
          createdAt: "2026-01-01T00:00:00.000Z",
          content: [
            {
              type: "image",
              artifact: {
                sha256: "0".repeat(64),
                uri: `sha256:${"0".repeat(64)}`,
                bytes: 1,
                mediaType: "image/png",
              },
            },
          ],
        },
      ]),
    /resolver/,
  );
});

test("multi-tool-call transcripts round-trip through both encoders", () => {
  const messages = [
    {
      id: "user",
      role: "user" as const,
      createdAt: "2026-01-01T00:00:00.000Z",
      content: [{ type: "text" as const, text: "check both files" }],
    },
    {
      id: "assistant",
      role: "assistant" as const,
      createdAt: "2026-01-01T00:00:01.000Z",
      content: [
        { type: "text" as const, text: "Reading both." },
        {
          type: "tool_call" as const,
          id: "call-1",
          name: "read",
          input: { path: "a.ts" },
        },
        {
          type: "tool_call" as const,
          id: "call-2",
          name: "read",
          input: { path: "b.ts" },
        },
      ],
    },
    {
      id: "tool-1",
      role: "tool" as const,
      createdAt: "2026-01-01T00:00:02.000Z",
      content: [
        {
          type: "tool_result" as const,
          toolCallId: "call-1",
          name: "read",
          isError: false,
          content: [{ type: "text" as const, text: "contents of a" }],
        },
      ],
    },
    {
      id: "tool-2",
      role: "tool" as const,
      createdAt: "2026-01-01T00:00:03.000Z",
      content: [
        {
          type: "tool_result" as const,
          toolCallId: "call-2",
          name: "read",
          isError: true,
          content: [{ type: "text" as const, text: "b is missing" }],
        },
      ],
    },
  ];

  const anthropic = toAnthropicInput(messages);
  assert.deepEqual(
    anthropic.messages.map((message) => message.role),
    ["user", "assistant", "user"],
  );
  const merged = anthropic.messages[2]?.content as Array<{
    type: string;
    tool_use_id: string;
    is_error: boolean;
  }>;
  assert.deepEqual(
    merged.map((block) => [block.type, block.tool_use_id, block.is_error]),
    [
      ["tool_result", "call-1", false],
      ["tool_result", "call-2", true],
    ],
  );

  const openai = toOpenAIInput(messages);
  assert.deepEqual(
    openai.map((item) => item.type),
    [
      "message",
      "message",
      "function_call",
      "function_call",
      "function_call_output",
      "function_call_output",
    ],
  );
  assert.deepEqual(
    openai
      .filter((item) => item.type === "function_call_output")
      .map((item) => item.call_id),
    ["call-1", "call-2"],
  );
});

test("Anthropic encodes native tool-result images and rejects bare artifacts", () => {
  const artifact = {
    sha256: "0".repeat(64),
    uri: `sha256:${"0".repeat(64)}`,
    bytes: 4,
    mediaType: "image/png",
  };
  const nativeSource = {
    type: "image",
    source: { type: "base64", media_type: "image/png", data: "aGk=" },
  };
  const toolMessage = (image: object) => [
    {
      id: "tool",
      role: "tool" as const,
      createdAt: "2026-01-01T00:00:00.000Z",
      content: [
        {
          type: "tool_result" as const,
          toolCallId: "call-1",
          isError: false,
          content: [{ type: "text" as const, text: "screenshot" }, image],
        },
      ],
    },
  ];

  const encoded = toAnthropicInput(
    toolMessage({
      type: "image",
      artifact,
      providerMetadata: { raw: nativeSource },
    }) as never,
  );
  const result = (
    encoded.messages[0]?.content as Array<{ content: unknown }>
  )[0];
  assert.deepEqual(result?.content, [
    { type: "text", text: "screenshot" },
    nativeSource,
  ]);

  assert.throws(
    () => toAnthropicInput(toolMessage({ type: "image", artifact }) as never),
    ProviderEncodingError,
  );
});

test("unencodable: describe downgrades blocks to deterministic placeholders", () => {
  const artifact = {
    sha256: "1".repeat(64),
    uri: `sha256:${"1".repeat(64)}`,
    bytes: 4,
    mediaType: "image/png",
  };
  const messages = [
    {
      id: "assistant",
      role: "assistant" as const,
      createdAt: "2026-01-01T00:00:00.000Z",
      content: [
        {
          // Foreign-provider reasoning: replayable only to its origin.
          type: "reasoning" as const,
          text: "inspect",
          providerMetadata: { raw: { type: "thinking", thinking: "inspect" } },
        },
        { type: "text" as const, text: "done" },
      ],
    },
    {
      id: "tool",
      role: "tool" as const,
      createdAt: "2026-01-01T00:00:01.000Z",
      content: [
        {
          type: "tool_result" as const,
          toolCallId: "call-1",
          isError: false,
          content: [
            { type: "text" as const, text: "screenshot" },
            { type: "image" as const, artifact },
          ],
        },
      ],
    },
  ];

  // The image inside the tool result is the unencodable content here;
  // reasoning is dropped on the wire regardless of mode.
  assert.throws(() => toOpenAIInput(messages), ProviderEncodingError);
  const openai = toOpenAIInput(messages, { unencodable: "describe" });
  const assistant = openai[0]?.content as Array<{ type: string; text: string }>;
  assert.deepEqual(assistant[0], { type: "output_text", text: "done" });
  assert.equal(
    openai.some((item) => item.type === "reasoning"),
    false,
  );
  const output = openai.find((item) => item.type === "function_call_output");
  assert.equal(
    output?.output,
    `screenshot\n[unencodable image block: ${artifact.uri}]`,
  );

  // An image with no encodable payload downgrades the same way for Anthropic.
  const imageMessage = [
    {
      id: "assistant",
      role: "assistant" as const,
      createdAt: "2026-01-01T00:00:00.000Z",
      content: [
        { type: "text" as const, text: "see" },
        { type: "image" as const, artifact },
      ],
    },
  ];
  assert.throws(() => toAnthropicInput(imageMessage), ProviderEncodingError);
  const anthropic = toAnthropicInput(imageMessage, { unencodable: "describe" });
  assert.deepEqual(anthropic.messages[0]?.content, [
    { type: "text", text: "see" },
    { type: "text", text: `[unencodable image block: ${artifact.uri}]` },
  ]);

  assert.throws(
    () => toAnthropicInput(imageMessage, { unencodable: "discard" as never }),
    TypeError,
  );
});

test("provider normalization exposes malformed tool arguments and ambiguous stops", () => {
  const malformed = fromOpenAIResponse(
    {
      id: "resp-malformed",
      status: "completed",
      output: [
        {
          type: "function_call",
          call_id: "bad-call",
          name: "lookup",
          arguments: "{",
        },
      ],
      usage: {
        input_tokens: 1,
        output_tokens: 1,
        input_tokens_details: { cache_write_tokens: 1 },
      },
    },
    { model: "test" },
  );
  const call = malformed.message.content[0];
  assert.equal(call?.type, "tool_call");
  if (call?.type === "tool_call")
    assert.equal(typeof call.inputParseError, "string");
  assert.equal(malformed.telemetry.usage.cacheWriteTokens, 1);

  const paused = fromAnthropicMessage(
    {
      id: "paused",
      stop_reason: "pause_turn",
      content: [],
      usage: { input_tokens: 1, output_tokens: 0 },
    },
    { model: "test" },
  );
  assert.equal(paused.telemetry.stopReason, "pause");
});

test("provider normalization rejects non-durable inputs and sanitizes token counts", () => {
  assert.throws(
    () => fromOpenAIResponse(undefined, { model: "test" }),
    /provider response/,
  );
  assert.throws(
    () =>
      fromAnthropicMessage(
        { content: [], usage: {} },
        { model: "", latencyMs: -1 },
      ),
    /model must be a non-empty string/,
  );
  const normalized = fromOpenAIChatCompletion(
    {
      id: "invalid-usage",
      choices: [{ message: { content: "done" }, finish_reason: "stop" }],
      usage: { prompt_tokens: -1, completion_tokens: 1.5 },
    },
    { model: "test" },
  );
  assert.deepEqual(normalized.telemetry.usage, {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
  });
  assert.throws(
    () =>
      toOpenAIInput([
        {
          id: "malformed",
          role: "user",
          createdAt: nowIso(),
          content: [null] as never,
        },
      ]),
    ProviderEncodingError,
  );
});

test("Chat Completions outbound encoding links tools and results", () => {
  const wire = toOpenAIChatInput([
    {
      id: "msg-sys",
      role: "system",
      createdAt: nowIso(),
      content: [{ type: "text", text: "Be precise." }],
    },
    {
      id: "msg-user",
      role: "user",
      createdAt: nowIso(),
      content: [{ type: "text", text: "Add and check the clock." }],
    },
    {
      id: "msg-call",
      role: "assistant",
      createdAt: nowIso(),
      content: [
        { type: "tool_call", id: "call-1", name: "add", input: { a: 1, b: 2 } },
        { type: "tool_call", id: "call-2", name: "clock", input: {} },
      ],
    },
    {
      id: "msg-result-1",
      role: "tool",
      createdAt: nowIso(),
      content: [
        {
          type: "tool_result",
          toolCallId: "call-1",
          isError: false,
          content: [{ type: "text", text: "3" }],
        },
      ],
    },
    {
      id: "msg-result-2",
      role: "tool",
      createdAt: nowIso(),
      content: [
        {
          type: "tool_result",
          toolCallId: "call-2",
          isError: false,
          content: [{ type: "text", text: "12:00" }],
        },
      ],
    },
  ]);

  assert.deepEqual(
    wire.map((message) => message.role),
    ["system", "user", "assistant", "tool", "tool"],
  );
  const assistant = wire[2] as {
    content: unknown;
    tool_calls: Array<{ id: string; function: { arguments: string } }>;
  };
  assert.equal(assistant.content, null);
  assert.deepEqual(
    assistant.tool_calls.map((call) => call.id),
    ["call-1", "call-2"],
  );
  assert.deepEqual(JSON.parse(assistant.tool_calls[0]!.function.arguments), {
    a: 1,
    b: 2,
  });
  assert.deepEqual(wire[3], {
    role: "tool",
    tool_call_id: "call-1",
    content: "3",
  });

  const tools = toOpenAIChatTools([
    {
      name: "add",
      description: "Add numbers.",
      inputSchema: { type: "object" },
    },
  ]);
  assert.deepEqual(tools, [
    {
      type: "function",
      function: {
        name: "add",
        description: "Add numbers.",
        parameters: { type: "object" },
      },
    },
  ]);

  // Reasoning is output-only for Chat Completions: dropped on the wire.
  const reasoningOnly = toOpenAIChatInput([
    {
      id: "msg-reasoning",
      role: "assistant",
      createdAt: nowIso(),
      content: [{ type: "reasoning", text: "hidden" }],
    },
  ]);
  assert.equal(reasoningOnly[0]!.content, null);
  assert.equal(JSON.stringify(reasoningOnly).includes("hidden"), false);
});

test("chat completion streams accumulate into a normalizable response", async () => {
  // Modeled on a captured OpenRouter SSE stream: a comment heartbeat, a tool
  // call split across chunks, empty-content finish chunks, and a usage chunk.
  const sse = [
    ": OPENROUTER PROCESSING",
    "",
    'data: {"id":"gen-1","model":"openai/gpt-4o-mini","choices":[{"index":0,"delta":{"role":"assistant","content":null,"tool_calls":[{"index":0,"id":"call-9","type":"function","function":{"name":"add","arguments":""}}]},"finish_reason":null}]}',
    "",
    'data: {"id":"gen-1","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\\"a\\":1,"}}]},"finish_reason":null}]}',
    "",
    'data: {"id":"gen-1","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"b\\":2}"}}]},"finish_reason":null}]}',
    "",
    'data: {"id":"gen-1","choices":[{"index":0,"delta":{"content":""},"finish_reason":"tool_calls"}]}',
    "",
    'data: {"id":"gen-1","choices":[{"index":0,"delta":{"content":""},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":10,"completion_tokens":5,"cost":0.001}}',
    "",
    "data: [DONE]",
    "",
  ].join("\n");
  const bytes = new TextEncoder().encode(sse);
  async function* jaggedChunks(): AsyncGenerator<Uint8Array> {
    for (let index = 0; index < bytes.length; index += 7) {
      yield bytes.subarray(index, index + 7);
    }
  }

  const accumulator = createChatCompletionStreamAccumulator();
  const events: string[] = [];
  for await (const chunk of sseJsonEvents(jaggedChunks())) {
    for (const event of accumulator.push(chunk)) events.push(event.type);
  }
  assert.deepEqual(events, [
    "tool_call_started",
    "tool_call_arguments_delta",
    "tool_call_arguments_delta",
    "stream_completed",
  ]);

  const normalized = fromOpenAIChatCompletion(accumulator.response(), {
    model: "openai/gpt-4o-mini",
  });
  // The empty streamed content must not become an empty text block.
  assert.deepEqual(
    normalized.message.content.map((block) => block.type),
    ["tool_call"],
  );
  const call = normalized.message.content[0]!;
  assert.deepEqual(call.type === "tool_call" ? call.input : null, {
    a: 1,
    b: 2,
  });
  assert.equal(normalized.telemetry.stopReason, "tool_use");
  assert.equal(normalized.telemetry.usage.inputTokens, 10);
  assert.equal(normalized.telemetry.costUsd, 0.001);
});

test("chat completion streams accumulate text and reasoning deltas", async () => {
  const accumulator = createChatCompletionStreamAccumulator();
  const collected: Array<{ type: string; text?: string }> = [];
  for (const chunk of [
    {
      id: "gen-2",
      model: "m",
      choices: [{ index: 0, delta: { role: "assistant", reasoning: "thin" } }],
    },
    { id: "gen-2", choices: [{ index: 0, delta: { reasoning: "king" } }] },
    { id: "gen-2", choices: [{ index: 0, delta: { content: "Hel" } }] },
    { id: "gen-2", choices: [{ index: 0, delta: { content: "lo" } }] },
    {
      id: "gen-2",
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      usage: { prompt_tokens: 3, completion_tokens: 2 },
    },
  ]) {
    collected.push(...accumulator.push(chunk));
  }
  assert.deepEqual(collected, [
    { type: "reasoning_delta", text: "thin" },
    { type: "reasoning_delta", text: "king" },
    { type: "text_delta", text: "Hel" },
    { type: "text_delta", text: "lo" },
    { type: "stream_completed", finishReason: "stop" },
  ]);

  const normalized = fromOpenAIChatCompletion(accumulator.response(), {
    model: "m",
  });
  assert.deepEqual(
    normalized.message.content.map((block) => block.type),
    ["text", "reasoning"],
  );
  const text = normalized.message.content[0]!;
  assert.equal(text.type === "text" ? text.text : null, "Hello");
  const reasoning = normalized.message.content[1]!;
  assert.equal(
    reasoning.type === "reasoning" ? reasoning.text : null,
    "thinking",
  );
  assert.equal(normalized.telemetry.stopReason, "end");
});

test("inlineArtifactBytes passes tool-produced images back to the model", async () => {
  const png = Uint8Array.from(
    atob(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
    ),
    (c) => c.charCodeAt(0),
  );
  const artifacts = new MemoryArtifactStore();
  const ref = await artifacts.put(png, { mediaType: "image/png" });

  // A journaled tool result carrying only an artifact reference (as the loop
  // produces it) cannot be encoded until the bytes are resolved.
  const toolMessages = [
    {
      id: "t",
      role: "tool" as const,
      createdAt: "2026-01-01T00:00:00.000Z",
      content: [
        {
          type: "tool_result" as const,
          toolCallId: "shot-1",
          isError: false,
          content: [{ type: "image" as const, artifact: ref }],
        },
      ],
    },
  ];
  assert.throws(() => toAnthropicInput(toolMessages), ProviderEncodingError);

  // Anthropic accepts the image inside the tool result once inlined.
  const resolved = await inlineArtifactBytes(toolMessages, artifacts);
  const anthropic = toAnthropicInput(resolved);
  const toolResult = anthropic.messages
    .flatMap((message) => message.content as Array<Record<string, unknown>>)
    .find((block) => block.type === "tool_result");
  const image = (toolResult!.content as Array<Record<string, unknown>>)[0]!;
  assert.equal(image.type, "image");
  assert.deepEqual(image.source, {
    type: "base64",
    media_type: "image/png",
    data: btoa(String.fromCharCode(...png)),
  });

  // OpenAI cannot place an image in a tool result; it must be relayed as a
  // user message, where inlining produces a data-url image part.
  const relayed = await inlineArtifactBytes(
    [
      {
        id: "u",
        role: "user" as const,
        createdAt: "2026-01-01T00:00:01.000Z",
        content: [
          { type: "text" as const, text: "Here is the screenshot:" },
          { type: "image" as const, artifact: ref },
        ],
      },
    ],
    artifacts,
  );
  const chat = toOpenAIChatInput(relayed);
  const parts = chat[0]!.content as Array<Record<string, unknown>>;
  assert.deepEqual(
    parts.map((part) => part.type),
    ["text", "image_url"],
  );
  assert.match(
    (parts[1]!.image_url as { url: string }).url,
    /^data:image\/png;base64,/,
  );
  const responses = toOpenAIInput(relayed);
  const item = responses.find(
    (entry) =>
      entry.type === "message" &&
      Array.isArray(entry.content) &&
      (entry.content as Array<Record<string, unknown>>).some(
        (part) => part.type === "input_image",
      ),
  );
  assert.ok(item);

  // An image left in an OpenAI tool result still fails loudly with guidance.
  assert.throws(
    () => toOpenAIChatInput(resolved),
    /relay tool-produced images as a user message/,
  );
});

test("imageDetail sets OpenAI image fidelity and omits by default", async () => {
  const artifacts = new MemoryArtifactStore();
  const ref = await artifacts.put(new Uint8Array([1, 2, 3]), {
    mediaType: "image/png",
  });
  const messages = await inlineArtifactBytes(
    [
      {
        id: "u",
        role: "user" as const,
        createdAt: "2026-01-01T00:00:00.000Z",
        content: [
          { type: "text" as const, text: "look" },
          { type: "image" as const, artifact: ref },
        ],
      },
    ],
    artifacts,
  );

  const defaultChat = toOpenAIChatInput(messages);
  const defaultPart = (
    defaultChat[0]!.content as Array<Record<string, unknown>>
  ).find((part) => part.type === "image_url");
  assert.equal(
    (defaultPart!.image_url as Record<string, unknown>).detail,
    undefined,
  );

  const lowChat = toOpenAIChatInput(messages, { imageDetail: "low" });
  const lowPart = (lowChat[0]!.content as Array<Record<string, unknown>>).find(
    (part) => part.type === "image_url",
  );
  assert.equal((lowPart!.image_url as Record<string, unknown>).detail, "low");

  const responses = toOpenAIInput(messages, { imageDetail: "high" });
  const imageItem = (
    responses.find((item) => item.type === "message")!.content as Array<
      Record<string, unknown>
    >
  ).find((part) => part.type === "input_image");
  assert.equal(imageItem!.detail, "high");

  assert.throws(
    () => toOpenAIChatInput(messages, { imageDetail: "medium" as never }),
    /imageDetail/,
  );
});

test("reasoning blocks are dropped on the wire, not rejected", async () => {
  // A reasoning model (e.g. GLM) returns reasoning in assistant messages. It is
  // output-only for these APIs, so encoders omit it rather than throwing.
  const message = {
    id: "a",
    role: "assistant" as const,
    createdAt: "2026-01-01T00:00:00.000Z",
    content: [
      { type: "reasoning" as const, text: "Let me think about the plan." },
      { type: "text" as const, text: "Writing the file." },
      {
        type: "tool_call" as const,
        id: "call-1",
        name: "write_file",
        input: { path: "a.js" },
      },
    ],
  };

  const chat = toOpenAIChatInput([message]);
  assert.equal(chat.length, 1);
  assert.equal(chat[0]!.content, "Writing the file.");
  assert.equal((chat[0]!.tool_calls as Array<{ id: string }>)[0]!.id, "call-1");
  assert.equal(JSON.stringify(chat).includes("think about the plan"), false);

  const responses = toOpenAIInput([message]);
  assert.equal(
    JSON.stringify(responses).includes("think about the plan"),
    false,
  );
  assert.ok(responses.some((item) => item.type === "function_call"));
});

test("opaque reasoning round-trips: capture and echo signatures/encrypted data", () => {
  // Anthropic-format reasoning (via an OpenRouter-style response): a signature
  // that must be returned verbatim.
  const signed = fromOpenAIChatCompletion(
    {
      id: "gen-1",
      model: "anthropic/claude-sonnet-4.5",
      choices: [
        {
          finish_reason: "tool_calls",
          message: {
            role: "assistant",
            content: "The answer is 41.",
            reasoning: "c = sqrt(81+1600) = 41",
            tool_calls: [
              {
                id: "call-1",
                type: "function",
                function: { name: "record", arguments: '{"h":41}' },
              },
            ],
            reasoning_details: [
              {
                type: "reasoning.text",
                text: "c = sqrt(81+1600) = 41",
                format: "anthropic-claude-v1",
                index: 0,
                signature: "SIG_ABC",
              },
            ],
          },
        },
      ],
      usage: { prompt_tokens: 5, completion_tokens: 3 },
    },
    { model: "anthropic/claude-sonnet-4.5" },
  );
  const block = signed.message.content.find((b) => b.type === "reasoning");
  assert.ok(block && block.type === "reasoning");
  assert.equal(block.text, "c = sqrt(81+1600) = 41");
  assert.equal(block.details?.[0]?.signature, "SIG_ABC");

  // Chat Completions echo keeps the signature so tool use stays coherent.
  const chat = toOpenAIChatInput([signed.message]);
  const assistant = chat.find((m) => m.role === "assistant")!;
  const echoed = assistant.reasoning_details as Array<{ signature?: string }>;
  assert.equal(echoed[0]!.signature, "SIG_ABC");

  // And it reconstructs a native Anthropic thinking block with the signature.
  const anthropic = toAnthropicInput([signed.message]);
  const thinking = (
    anthropic.messages[0]!.content as Array<Record<string, unknown>>
  ).find((b) => b.type === "thinking");
  assert.equal(thinking?.signature, "SIG_ABC");
  assert.equal(thinking?.thinking, "c = sqrt(81+1600) = 41");

  // OpenAI-format encrypted reasoning: no visible text, opaque data preserved.
  const encrypted = fromOpenAIChatCompletion(
    {
      id: "gen-2",
      model: "openai/o4-mini",
      choices: [
        {
          finish_reason: "stop",
          message: {
            role: "assistant",
            content: "done",
            reasoning_details: [
              {
                type: "reasoning.encrypted",
                data: "ENC_XYZ",
                format: "openai-responses-v1",
                id: "rs_1",
                index: 0,
              },
            ],
          },
        },
      ],
      usage: { prompt_tokens: 1, completion_tokens: 1 },
    },
    { model: "openai/o4-mini" },
  );
  const enc = encrypted.message.content.find((b) => b.type === "reasoning");
  assert.ok(enc && enc.type === "reasoning");
  assert.equal(enc.redacted, true);
  assert.equal(enc.details?.[0]?.data, "ENC_XYZ");
  const responses = toOpenAIInput([encrypted.message]);
  const item = responses.find((i) => i.type === "reasoning") as {
    encrypted_content?: string;
    id?: string;
  };
  assert.equal(item.encrypted_content, "ENC_XYZ");
  assert.equal(item.id, "rs_1");
});

test("streaming accumulates reasoning_details with a trailing signature", () => {
  const accumulator = createChatCompletionStreamAccumulator();
  for (const chunk of [
    {
      id: "g",
      model: "anthropic/claude-sonnet-4.5",
      choices: [
        {
          index: 0,
          delta: {
            role: "assistant",
            reasoning_details: [
              {
                type: "reasoning.text",
                text: "Let me ",
                format: "anthropic-claude-v1",
                index: 0,
              },
            ],
          },
        },
      ],
    },
    {
      id: "g",
      choices: [
        {
          index: 0,
          delta: {
            reasoning_details: [
              { type: "reasoning.text", text: "think.", index: 0 },
            ],
          },
        },
      ],
    },
    {
      id: "g",
      choices: [
        {
          index: 0,
          delta: {
            reasoning_details: [{ index: 0, signature: "SIG_FINAL" }],
          },
        },
      ],
    },
    { id: "g", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
  ]) {
    accumulator.push(chunk);
  }
  const response = accumulator.response() as {
    choices: Array<{
      message: { reasoning_details: Array<Record<string, unknown>> };
    }>;
  };
  const details = response.choices[0]!.message.reasoning_details;
  assert.equal(details.length, 1);
  assert.equal(details[0]!.text, "Let me think.");
  assert.equal(details[0]!.signature, "SIG_FINAL");
  assert.equal(details[0]!.format, "anthropic-claude-v1");

  const normalized = fromOpenAIChatCompletion(response, { model: "m" });
  const block = normalized.message.content.find((b) => b.type === "reasoning");
  assert.equal(
    block?.type === "reasoning" ? block.details?.[0]?.signature : null,
    "SIG_FINAL",
  );
});

/**
 * Fixture: one OpenRouter generation from an OpenAI reasoning model, as its
 * stream chunks and as the non-streaming response for the same output. The
 * reasoning summary arrives in pieces under `summary`; the encrypted item
 * arrives whole. `annotations` stands for a field the kernel has no name for.
 */
const SUMMARY_DETAILS = [
  {
    type: "reasoning.summary",
    summary: "**Checking the logs**\n\nThe error starts at 09:14.",
    id: "rs_0a1b",
    format: "openai-responses-v1",
    index: 0,
    annotations: { effort: "medium", parts: 1 },
  },
  {
    type: "reasoning.encrypted",
    data: "gAAAAABencryptedpayload==",
    id: "rs_0a1b",
    format: "openai-responses-v1",
    index: 1,
  },
];
const SUMMARY_NON_STREAMING = {
  id: "gen-summary-1",
  provider: "OpenAI",
  model: "openai/gpt-5-mini",
  object: "chat.completion",
  created: 1780000000,
  choices: [
    {
      index: 0,
      finish_reason: "stop",
      native_finish_reason: "completed",
      logprobs: null,
      message: {
        role: "assistant",
        content: "The deploy at 09:14 broke it.",
        refusal: null,
        reasoning: "**Checking the logs**\n\nThe error starts at 09:14.",
        reasoning_details: SUMMARY_DETAILS,
      },
    },
  ],
  usage: { prompt_tokens: 40, completion_tokens: 30, total_tokens: 70 },
};
function summaryChunk(delta: Record<string, unknown>, finish?: string) {
  return {
    id: "gen-summary-1",
    provider: "OpenAI",
    model: "openai/gpt-5-mini",
    object: "chat.completion.chunk",
    created: 1780000000,
    choices: [{ index: 0, delta, finish_reason: finish ?? null }],
  };
}
const SUMMARY_STREAM = [
  summaryChunk({
    role: "assistant",
    content: "",
    reasoning: "**Checking the logs**",
    reasoning_details: [
      {
        type: "reasoning.summary",
        summary: "**Checking the logs**",
        id: "rs_0a1b",
        format: "openai-responses-v1",
        index: 0,
      },
    ],
  }),
  summaryChunk({
    reasoning: "\n\nThe error starts ",
    reasoning_details: [
      {
        type: "reasoning.summary",
        summary: "\n\nThe error starts ",
        id: "rs_0a1b",
        format: "openai-responses-v1",
        index: 0,
      },
    ],
  }),
  summaryChunk({
    reasoning: "at 09:14.",
    reasoning_details: [
      {
        type: "reasoning.summary",
        summary: "at 09:14.",
        id: "rs_0a1b",
        format: "openai-responses-v1",
        index: 0,
        annotations: { effort: "medium", parts: 1 },
      },
    ],
  }),
  summaryChunk({
    reasoning_details: [
      {
        type: "reasoning.encrypted",
        data: "gAAAAABencryptedpayload==",
        id: "rs_0a1b",
        format: "openai-responses-v1",
        index: 1,
      },
    ],
  }),
  summaryChunk({ content: "The deploy at 09:14 " }),
  summaryChunk({ content: "broke it." }),
  {
    ...summaryChunk({}, "stop"),
    usage: { prompt_tokens: 40, completion_tokens: 30, total_tokens: 70 },
  },
];

test("a streamed reasoning summary accumulates to the non-streaming response", () => {
  const accumulator = createChatCompletionStreamAccumulator();
  const deltas: string[] = [];
  for (const chunk of SUMMARY_STREAM) {
    for (const event of accumulator.push(structuredClone(chunk))) {
      if (event.type === "reasoning_delta") deltas.push(event.text);
    }
  }
  const accumulated = accumulator.response() as typeof SUMMARY_NON_STREAMING;
  const message = accumulated.choices[0]!.message;
  // Every field of every detail survives, `summary` joined from its pieces
  // and the unnamed `annotations` object carried through untouched.
  assert.deepEqual(message.reasoning_details, SUMMARY_DETAILS);
  assert.equal(
    message.reasoning,
    SUMMARY_NON_STREAMING.choices[0]!.message.reasoning,
  );
  assert.equal(
    message.content,
    SUMMARY_NON_STREAMING.choices[0]!.message.content,
  );
  assert.equal(accumulated.provider, "OpenAI");
  assert.deepEqual(deltas, [
    "**Checking the logs**",
    "\n\nThe error starts ",
    "at 09:14.",
  ]);

  // Normalizing either shape gives the same canonical message and usage.
  let counter = 0;
  const runtime = {
    createId: (prefix?: string) => `${prefix ?? "id"}_${(counter += 1)}`,
    nowIso: () => "2026-01-01T00:00:00.000Z",
    sha256: async () => "",
  };
  const options = { model: "openai/gpt-5-mini", runtime };
  const fromStream = fromOpenAIChatCompletion(accumulated, options);
  const direct = fromOpenAIChatCompletion(SUMMARY_NON_STREAMING, options);
  assert.deepEqual(fromStream.message, direct.message);
  assert.deepEqual(fromStream.telemetry, direct.telemetry);
  const reasoning = fromStream.message.content.find(
    (block) => block.type === "reasoning",
  );
  assert.deepEqual(
    reasoning?.type === "reasoning" ? reasoning.details : null,
    SUMMARY_DETAILS,
  );
  // And the details go back out unchanged on the next request.
  const [assistant] = toOpenAIChatInput([fromStream.message]);
  assert.deepEqual(assistant!.reasoning_details, SUMMARY_DETAILS);
});

test("reasoning detail fragments merge by index and type and never lose a field", () => {
  const push = (
    accumulator: ReturnType<typeof createChatCompletionStreamAccumulator>,
    details: Array<Record<string, unknown>>,
  ): void => {
    accumulator.push({
      id: "g",
      choices: [{ index: 0, delta: { reasoning_details: details } }],
    });
  };
  const details = (
    accumulator: ReturnType<typeof createChatCompletionStreamAccumulator>,
  ): Array<Record<string, unknown>> =>
    (
      accumulator.response() as {
        choices: Array<{
          message: { reasoning_details: Array<Record<string, unknown>> };
        }>;
      }
    ).choices[0]!.message.reasoning_details;

  // Two details that share an index stay two details: a fragment of another
  // type does not overwrite the first one's type or fields.
  const shared = createChatCompletionStreamAccumulator();
  push(shared, [{ type: "reasoning.summary", summary: "Plan", index: 0 }]);
  push(shared, [{ type: "reasoning.encrypted", data: "ENC", index: 0 }]);
  push(shared, [{ type: "reasoning.summary", summary: " B", index: 0 }]);
  push(shared, [{ type: "reasoning.text", text: "later", index: 1 }]);
  // A fragment with no type continues the latest detail at its index.
  push(shared, [{ id: "rs_9", index: 0 }]);
  assert.deepEqual(details(shared), [
    { type: "reasoning.summary", summary: "Plan B", index: 0, id: "rs_9" },
    { type: "reasoning.encrypted", data: "ENC", index: 0 },
    { type: "reasoning.text", text: "later", index: 1 },
  ]);

  // A null placeholder is kept until the value arrives and never erases it;
  // a field that is not a delta field takes the latest whole value.
  const fields = createChatCompletionStreamAccumulator();
  push(fields, [
    {
      type: "reasoning.text",
      text: "a",
      signature: null,
      id: null,
      note: "first",
      index: 0,
    },
  ]);
  push(fields, [
    { type: "reasoning.text", text: "b", signature: "SIG", note: "second" },
  ]);
  push(fields, [{ type: "reasoning.text", signature: null, extra: [1, 2] }]);
  assert.deepEqual(details(fields), [
    {
      type: "reasoning.text",
      text: "ab",
      signature: "SIG",
      id: null,
      note: "second",
      extra: [1, 2],
      index: 0,
    },
  ]);

  // A provider that streams another field in pieces is handled by naming it.
  const custom = createChatCompletionStreamAccumulator({
    reasoningDetailDeltaFields: ["text", "summary", "data"],
  });
  push(custom, [{ type: "reasoning.encrypted", data: "EN", index: 0 }]);
  push(custom, [{ type: "reasoning.encrypted", data: "C==", index: 0 }]);
  assert.deepEqual(details(custom), [
    { type: "reasoning.encrypted", data: "ENC==", index: 0 },
  ]);
  const whole = createChatCompletionStreamAccumulator();
  push(whole, [{ type: "reasoning.encrypted", data: "EN", index: 0 }]);
  push(whole, [{ type: "reasoning.encrypted", data: "C==", index: 0 }]);
  assert.equal(details(whole)[0]!.data, "C==");
  // A field named `__proto__` is data like any other. JSON.parse makes it
  // an own property, and it must still be one after accumulation.
  const proto = createChatCompletionStreamAccumulator();
  push(
    proto,
    JSON.parse(
      '[{"type":"reasoning.text","text":"a","__proto__":{"kept":1},"index":0}]',
    ) as Array<Record<string, unknown>>,
  );
  push(
    proto,
    JSON.parse(
      '[{"type":"reasoning.text","text":"b","__proto__":{"kept":2},"index":0}]',
    ) as Array<Record<string, unknown>>,
  );
  const [kept] = details(proto);
  assert.equal(Object.getPrototypeOf(kept), Object.prototype);
  assert.equal(Object.hasOwn(kept!, "__proto__"), true);
  assert.equal(
    JSON.stringify(kept),
    '{"type":"reasoning.text","text":"ab","__proto__":{"kept":2},"index":0}',
  );
  // It survives normalization and goes back out on the next request.
  const normalizedProto = fromOpenAIChatCompletion(proto.response(), {
    model: "m",
  });
  const [echoed] = toOpenAIChatInput([normalizedProto.message]);
  assert.equal(
    JSON.stringify(echoed!.reasoning_details),
    `[${JSON.stringify(kept)}]`,
  );

  // A delta field holds string pieces. A first value of another type is
  // kept as it is, but it cannot be joined with a later piece, and it is
  // not replaced by one either: the stream is refused.
  const whole1 = createChatCompletionStreamAccumulator();
  push(whole1, [{ type: "reasoning.summary", summary: ["a"], index: 0 }]);
  assert.deepEqual(details(whole1)[0]!.summary, ["a"]);
  assert.throws(
    () =>
      push(whole1, [{ type: "reasoning.summary", summary: "tail", index: 0 }]),
    /reasoning_details\[0\]\.summary is a delta field: a piece of type string cannot be joined to one of type array/,
  );
  const whole2 = createChatCompletionStreamAccumulator();
  push(whole2, [{ type: "reasoning.text", text: "head", index: 2 }]);
  assert.throws(
    () =>
      push(whole2, [{ type: "reasoning.text", text: { more: 1 }, index: 2 }]),
    /reasoning_details\[2\]\.text is a delta field: a piece of type object cannot be joined to one of type string/,
  );
  // What had arrived is still there.
  assert.equal(details(whole2)[0]!.text, "head");
  assert.deepEqual(REASONING_DETAIL_DELTA_FIELDS, ["text", "summary"]);
  assert.throws(
    () =>
      createChatCompletionStreamAccumulator({
        reasoningDetailDeltaFields: "text" as unknown as string[],
      }),
    /must be an array of strings/,
  );
});

test("OpenRouter's upstream provider and cost breakdown are kept, and costUsd is unchanged", async () => {
  const costDetails = {
    upstream_inference_cost: 0.0119,
    upstream_inference_prompt_cost: 0.0042,
    upstream_inference_completions_cost: 0.0077,
    server_tool_cost: null,
  };
  const raw = {
    id: "gen-cost-1",
    provider: "Anthropic",
    model: "anthropic/claude-sonnet-4.5",
    object: "chat.completion",
    choices: [
      {
        index: 0,
        finish_reason: "stop",
        message: { role: "assistant", content: "ok" },
      },
    ],
    usage: {
      prompt_tokens: 1400,
      completion_tokens: 510,
      cost: 0.0123,
      is_byok: false,
      cost_details: costDetails,
    },
  };
  const { telemetry } = fromOpenAIChatCompletion(raw, {
    model: "anthropic/claude-sonnet-4.5",
  });
  assert.equal(telemetry.upstreamProvider, "Anthropic");
  // `provider` still names the adapter, so cache accounting is unaffected.
  assert.equal(telemetry.provider, "openai-chat");
  assert.equal(telemetry.servedModel, "anthropic/claude-sonnet-4.5");
  assert.deepEqual(telemetry.providerMetadata, {
    object: "chat.completion",
    costDetails,
  });
  // The price is still `usage.cost`, not a figure from the breakdown.
  assert.equal(telemetry.costUsd, 0.0123);

  // The same facts survive a streamed response.
  const accumulator = createChatCompletionStreamAccumulator();
  accumulator.push({
    id: "gen-cost-1",
    provider: "Anthropic",
    model: "anthropic/claude-sonnet-4.5",
    choices: [{ index: 0, delta: { role: "assistant", content: "ok" } }],
  });
  accumulator.push({
    id: "gen-cost-1",
    provider: "Anthropic",
    choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
    usage: raw.usage,
  });
  const streamed = fromOpenAIChatCompletion(accumulator.response(), {
    model: "anthropic/claude-sonnet-4.5",
  }).telemetry;
  assert.deepEqual(streamed, telemetry);

  // A response that says neither has neither field: absent, not empty.
  const plain = fromOpenAIChatCompletion(
    {
      id: "chat_2",
      model: "compat-model",
      choices: [{ finish_reason: "stop", message: { content: "hi" } }],
      usage: { prompt_tokens: 7, completion_tokens: 3 },
    },
    { model: "compat-model" },
  ).telemetry;
  assert.deepEqual(plain, {
    provider: "openai-chat",
    model: "compat-model",
    latencyMs: 0,
    stopReason: "end",
    usage: {
      inputTokens: 7,
      outputTokens: 3,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
    },
    providerMetadata: {},
    servedModel: "compat-model",
    requestId: "chat_2",
  });
  // Values of the wrong shape are not recorded as if they were facts.
  const odd = fromOpenAIChatCompletion(
    {
      provider: { name: "x" },
      choices: [{ finish_reason: "stop", message: { content: "hi" } }],
      usage: { prompt_tokens: 1, completion_tokens: 1, cost_details: "n/a" },
    },
    { model: "m" },
  );
  assert.equal("upstreamProvider" in odd.telemetry, false);
  assert.deepEqual(odd.telemetry.providerMetadata, {});
  // The exact response, wrong shapes included, is still in the snapshot.
  assert.deepEqual(
    (odd.providerSnapshot?.raw as { provider: unknown }).provider,
    { name: "x" },
  );

  // The loop journals the upstream with the call. It does not inspect the
  // field: telemetry that carries some other value under that name runs
  // exactly as it did before the field had a meaning.
  const run = async (upstreamProvider: unknown) => {
    const journal = new MemoryJournalStore();
    const outcome = await runAgentLoop({
      sessionId: "upstream",
      config: {
        id: "c",
        version: 1,
        createdAt: nowIso(),
        provider: { provider: "openai-chat", model: "m" },
        tools: [],
      },
      journal,
      model: {
        invoke: async () => ({
          message: {
            id: "m1",
            role: "assistant",
            createdAt: nowIso(),
            content: [{ type: "text", text: "ok" }],
          },
          telemetry: { ...telemetry, upstreamProvider } as typeof telemetry,
        }),
      },
      actions: {
        execute: async () => {
          throw new Error("no tools");
        },
      },
    });
    const events = await journal.read("upstream");
    return {
      outcome,
      types: events.map((event) => event.type),
      telemetry: events.find((event) => event.type === "model.call.completed")!
        .data.telemetry as Record<string, unknown>,
    };
  };
  const good = await run("Anthropic");
  assert.deepEqual(good.outcome, { status: "completed", turns: 1 });
  assert.equal(good.telemetry.upstreamProvider, "Anthropic");
  for (const odd of [null, 42, { name: "x" }]) {
    const tolerated = await run(odd);
    assert.deepEqual(tolerated.outcome, { status: "completed", turns: 1 });
    assert.deepEqual(tolerated.types, good.types);
    assert.deepEqual(tolerated.types, [
      "model.call.started",
      "model.call.completed",
      "message.appended",
      "run.completed",
    ]);
    assert.deepEqual(tolerated.telemetry, {
      ...good.telemetry,
      upstreamProvider: odd,
    });
  }
});

test("toolResultImages: relay moves tool-result images into a following user message", async () => {
  const png = Uint8Array.from(
    atob(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
    ),
    (c) => c.charCodeAt(0),
  );
  const artifacts = new MemoryArtifactStore();
  const ref = await artifacts.put(png, { mediaType: "image/png" });
  const url = `data:image/png;base64,${btoa(String.fromCharCode(...png))}`;
  const at = "2026-01-01T00:00:00.000Z";
  const call = (id: string, name: string) => ({
    type: "tool_call" as const,
    id,
    name,
    input: {},
  });
  const journaled: Parameters<typeof toOpenAIChatInput>[0] = [
    {
      id: "a1",
      role: "assistant",
      createdAt: at,
      content: [
        call("shot-1", "screenshot"),
        call("read-1", "read"),
        call("shot-2", "screenshot"),
      ],
    },
    // The loop journals one tool message per result.
    {
      id: "t1",
      role: "tool",
      createdAt: at,
      content: [
        {
          type: "tool_result",
          toolCallId: "shot-1",
          name: "screenshot",
          isError: false,
          content: [
            { type: "text", text: "captured 1x1" },
            { type: "image", artifact: ref },
            { type: "text", text: "and a second view" },
            { type: "image", artifact: ref, alt: "the login page" },
          ],
        },
      ],
    },
    {
      id: "t2",
      role: "tool",
      createdAt: at,
      content: [
        {
          type: "tool_result",
          toolCallId: "read-1",
          name: "read",
          isError: false,
          content: [{ type: "text", text: "file contents" }],
        },
      ],
    },
    {
      id: "t3",
      role: "tool",
      createdAt: at,
      content: [
        {
          type: "tool_result",
          toolCallId: "shot-2",
          isError: false,
          content: [{ type: "image", artifact: ref }],
        },
      ],
    },
    {
      id: "u1",
      role: "user",
      createdAt: at,
      content: [{ type: "text", text: "what do you see?" }],
    },
    { id: "a2", role: "assistant", createdAt: at, content: [call("s3", "s")] },
    {
      id: "t4",
      role: "tool",
      createdAt: at,
      content: [
        {
          type: "tool_result",
          toolCallId: "s3",
          name: "s",
          isError: true,
          content: [{ type: "image", artifact: ref }],
        },
      ],
    },
  ];
  const resolved = await inlineArtifactBytes(journaled, artifacts);
  const before = structuredClone(resolved);

  // The default is unchanged: an image in a tool result does not encode.
  for (const options of [{}, { toolResultImages: "reject" as const }]) {
    assert.throws(
      () => toOpenAIChatInput(resolved, options),
      /cannot place an image in a tool result.*toolResultImages: "relay"/,
    );
  }

  const wire = toOpenAIChatInput(resolved, { toolResultImages: "relay" });
  assert.deepEqual(resolved, before);
  assert.deepEqual(
    wire.map((message) => message.role),
    [
      "assistant",
      "tool",
      "tool",
      "tool",
      "user",
      "user",
      "assistant",
      "tool",
      "user",
    ],
  );
  // Each tool message still answers its own call, as text, and says where
  // its images went. No user message splits the three results of one turn.
  assert.deepEqual(wire.slice(1, 4), [
    {
      role: "tool",
      tool_call_id: "shot-1",
      content: [
        "captured 1x1",
        "[image 1: attached to the following user message]",
        "and a second view",
        "[image 2: attached to the following user message]",
      ].join("\n"),
    },
    { role: "tool", tool_call_id: "read-1", content: "file contents" },
    {
      role: "tool",
      tool_call_id: "shot-2",
      content: "[image 3: attached to the following user message]",
    },
  ]);
  const image = { type: "image_url", image_url: { url } };
  assert.deepEqual(wire[4], {
    role: "user",
    content: [
      {
        type: "text",
        text: "Image 1 from the result of tool call shot-1 (screenshot):",
      },
      image,
      {
        type: "text",
        text: "Image 2 from the result of tool call shot-1 (screenshot), described as: the login page",
      },
      image,
      { type: "text", text: "Image 3 from the result of tool call shot-2:" },
      image,
    ],
  });
  // The user's own message follows untouched; numbering restarts per turn,
  // and a relay at the very end of the list is not lost.
  assert.deepEqual(wire[5], { role: "user", content: "what do you see?" });
  assert.deepEqual(wire.slice(7), [
    {
      role: "tool",
      tool_call_id: "s3",
      content: "[image 1: attached to the following user message]",
    },
    {
      role: "user",
      content: [
        { type: "text", text: "Image 1 from the result of tool call s3 (s):" },
        image,
      ],
    },
  ]);

  // imageDetail and cache hints apply to the relayed message like any other.
  const tuned = toOpenAIChatInput(resolved, {
    toolResultImages: "relay",
    imageDetail: "low",
    cache: { tail: "short" },
  });
  const last = tuned.at(-1)!.content as Array<Record<string, unknown>>;
  assert.deepEqual(last, [
    {
      type: "text",
      text: "Image 1 from the result of tool call s3 (s):",
      cache_control: { type: "ephemeral" },
    },
    { type: "image_url", image_url: { url, detail: "low" } },
  ]);

  // An image whose bytes were never resolved cannot be relayed. It fails
  // loudly, or is described on request; it is never dropped.
  assert.throws(
    () => toOpenAIChatInput(journaled, { toolResultImages: "relay" }),
    /relayed only once inlineArtifactBytes\(\) has resolved its bytes/,
  );
  const described = toOpenAIChatInput(journaled, {
    toolResultImages: "relay",
    unencodable: "describe",
  });
  assert.deepEqual(
    described.map((message) => message.role),
    ["assistant", "tool", "tool", "tool", "user", "assistant", "tool"],
  );
  assert.equal(described[3]!.content, `[unencodable image block: ${ref.uri}]`);

  // With no image in any tool result the option changes nothing.
  const textOnly = resolved.filter(
    (message) => !["t1", "t3", "t4", "a2"].includes(message.id),
  );
  assert.deepEqual(
    toOpenAIChatInput(textOnly, { toolResultImages: "relay" }),
    toOpenAIChatInput(textOnly),
  );

  // Fail loud on a value the encoder does not know, and on an encoder that
  // does not have the option.
  assert.throws(
    () =>
      toOpenAIChatInput(resolved, {
        toolResultImages: "user" as unknown as "relay",
      }),
    /toolResultImages must be "reject" or "relay"/,
  );
  assert.throws(
    () =>
      toOpenAIInput(resolved, {
        toolResultImages: "relay",
      } as Parameters<typeof toOpenAIInput>[1]),
    /toOpenAIInput does not relay tool-result images/,
  );
  assert.throws(
    () => toOpenAIInput(resolved),
    /relay tool-produced images as a user message/,
  );
  // Anthropic needs no relay, and says so instead of ignoring the option.
  assert.throws(
    () =>
      toAnthropicInput(resolved, {
        toolResultImages: "relay",
      } as Parameters<typeof toAnthropicInput>[1]),
    /toAnthropicInput places an image inside its tool_result and has no relay/,
  );
  assert.equal(toAnthropicInput(resolved).messages.length > 0, true);
});

const ANTHROPIC_RAW = {
  id: "msg_1",
  model: "served",
  stop_reason: "tool_use",
  content: [
    { type: "thinking", thinking: "hmm", signature: "sig" },
    { type: "text", text: "hello" },
    { type: "tool_use", id: "tu_1", name: "search", input: { q: 1 } },
    { type: "future_block", payload: 1 },
  ],
  usage: { input_tokens: 3, output_tokens: 4 },
};
const RESPONSES_RAW = {
  id: "resp_1",
  model: "served",
  status: "completed",
  output: [
    {
      type: "reasoning",
      id: "rs_1",
      summary: [{ type: "summary_text", text: "why" }],
      encrypted_content: "enc",
    },
    {
      type: "message",
      id: "m1",
      content: [{ type: "output_text", text: "hello" }],
    },
    {
      type: "function_call",
      call_id: "call_1",
      name: "search",
      arguments: "{}",
    },
  ],
  usage: { input_tokens: 1, output_tokens: 1 },
};
const CHAT_RAW = {
  id: "chat_1",
  model: "served",
  choices: [{ finish_reason: "stop", message: { content: "hi" } }],
  usage: { prompt_tokens: 1, completion_tokens: 1 },
};

test("rawArtifact replaces the inline raw response in every normalizer", async () => {
  const artifacts = new MemoryArtifactStore();
  const ref = await artifacts.put(JSON.stringify(ANTHROPIC_RAW), {
    mediaType: "application/json",
  });
  const cases = [
    ["anthropic", fromAnthropicMessage, ANTHROPIC_RAW],
    ["openai", fromOpenAIResponse, RESPONSES_RAW],
    ["openai-chat", fromOpenAIChatCompletion, CHAT_RAW],
  ] as const;
  for (const [provider, normalize, raw] of cases) {
    // The default keeps the whole response inline.
    assert.deepEqual(normalize(raw, { model: "m" }).providerSnapshot, {
      provider,
      raw,
    });
    // With an artifact the snapshot is the reference and nothing else.
    assert.deepEqual(
      normalize(raw, { model: "m", rawArtifact: ref }).providerSnapshot,
      { provider, rawArtifact: ref },
    );
    // The artifact wins over an explicit request for the inline copy, and
    // is kept when the inline copy is turned off.
    for (const preserveRawResponse of [true, false]) {
      assert.deepEqual(
        normalize(raw, { model: "m", rawArtifact: ref, preserveRawResponse })
          .providerSnapshot,
        { provider, rawArtifact: ref },
      );
    }
    // Without an artifact, turning the inline copy off leaves no snapshot.
    assert.equal(
      "providerSnapshot" in
        normalize(raw, { model: "m", preserveRawResponse: false }),
      false,
    );
    // The reference is checked, not trusted.
    assert.throws(
      () =>
        normalize(raw, {
          model: "m",
          rawArtifact: { ...ref, sha256: "not-a-digest" },
        }),
      /artifact sha256 must be 64 lowercase hexadecimal characters/,
    );
  }
  // Only the snapshot changes: the message and telemetry are the same.
  const inline = fromAnthropicMessage(ANTHROPIC_RAW, { model: "m" });
  const referenced = fromAnthropicMessage(ANTHROPIC_RAW, {
    model: "m",
    rawArtifact: ref,
  });
  assert.deepEqual(
    { ...referenced.message, createdAt: "" },
    { ...inline.message, createdAt: "" },
  );
  assert.deepEqual(referenced.telemetry, inline.telemetry);

  // The loop journals the reference as the call's provider snapshot.
  const journal = new MemoryJournalStore();
  await journal.append("s", {
    category: "context",
    type: "message.appended",
    affectsContext: true,
    data: {
      message: {
        id: "u1",
        role: "user",
        createdAt: nowIso(),
        content: [{ type: "text", text: "hi" }],
      },
    },
  });
  await runAgentLoop({
    sessionId: "s",
    config: {
      id: "c",
      version: 1,
      createdAt: nowIso(),
      provider: { provider: "openai-chat", model: "m" },
      tools: [],
    },
    journal,
    model: {
      invoke: async () =>
        fromOpenAIChatCompletion(CHAT_RAW, { model: "m", rawArtifact: ref }),
    },
    actions: { execute: async () => assert.fail("no action") },
  });
  const completed = (await journal.read("s")).find(
    (event) => event.type === "model.call.completed",
  )!;
  assert.deepEqual(
    (completed.data as { providerSnapshot: unknown }).providerSnapshot,
    { provider: "openai-chat", rawArtifact: ref },
  );
});

test("preserveProviderMetadata: false drops each block's raw copy and nothing else", () => {
  const withRaw = fromAnthropicMessage(ANTHROPIC_RAW, { model: "m" });
  const without = fromAnthropicMessage(ANTHROPIC_RAW, {
    model: "m",
    preserveProviderMetadata: false,
  });
  // By default every recognized block carries the provider's own block.
  assert.deepEqual(
    withRaw.message.content.map((block) =>
      block.type === "provider"
        ? null
        : (block as { providerMetadata?: { raw: unknown } }).providerMetadata
            ?.raw,
    ),
    [
      ANTHROPIC_RAW.content[0],
      ANTHROPIC_RAW.content[1],
      ANTHROPIC_RAW.content[2],
      null,
    ],
  );
  // Turned off, the canonical fields remain and the raw copies are gone.
  assert.deepEqual(without.message.content, [
    { type: "reasoning", text: "hmm", signature: "sig" },
    { type: "text", text: "hello" },
    { type: "tool_call", id: "tu_1", name: "search", input: { q: 1 } },
    // A block the kernel does not model is kept whole either way: it is
    // content, not metadata.
    {
      type: "provider",
      provider: "anthropic",
      providerType: "future_block",
      placement: "content",
      raw: { type: "future_block", payload: 1 },
    },
  ]);
  // Telemetry and the response snapshot are separate options' business.
  assert.deepEqual(without.telemetry, withRaw.telemetry);
  assert.deepEqual(without.providerSnapshot, withRaw.providerSnapshot);

  const responses = fromOpenAIResponse(RESPONSES_RAW, {
    model: "m",
    preserveProviderMetadata: false,
  });
  assert.deepEqual(responses.message.content, [
    { type: "reasoning", text: "why" },
    { type: "text", text: "hello" },
    { type: "tool_call", id: "call_1", name: "search", input: {} },
  ]);
  assert.throws(
    () =>
      fromAnthropicMessage(ANTHROPIC_RAW, {
        model: "m",
        preserveProviderMetadata: "no" as unknown as boolean,
      }),
    /preserveProviderMetadata must be a boolean/,
  );
});

test("without provider metadata, reasoning cannot be sent back and is left out", () => {
  // Reasoning is replayed from the raw copy only. With the copy dropped the
  // encoders omit the block, with no error and no placeholder, and the rest
  // of the message is encoded as before.
  const anthropic = (preserveProviderMetadata: boolean) =>
    toAnthropicInput([
      fromAnthropicMessage(ANTHROPIC_RAW, {
        model: "m",
        preserveProviderMetadata,
      }).message,
    ]).messages[0]!.content;
  assert.deepEqual(anthropic(true), ANTHROPIC_RAW.content);
  assert.deepEqual(anthropic(false), ANTHROPIC_RAW.content.slice(1));

  const responses = (preserveProviderMetadata: boolean) =>
    toOpenAIInput([
      fromOpenAIResponse(RESPONSES_RAW, {
        model: "m",
        preserveProviderMetadata,
      }).message,
    ]);
  assert.deepEqual(
    responses(true).map((item) => (item as { type: string }).type),
    ["reasoning", "message", "function_call"],
  );
  assert.deepEqual(
    responses(false).map((item) => (item as { type: string }).type),
    ["message", "function_call"],
  );
});

// ---------------------------------------------------------------------------
// An assistant message that encodes to nothing
// ---------------------------------------------------------------------------

const EMPTY_AT = "2026-01-01T00:00:00.000Z";

/**
 * A context in which the model once replied with no content at all (an
 * aborted call, or an `end` with nothing in it), and once with reasoning
 * that no encoder sends back, between two ordinary tool turns.
 */
function contextWithEmptyReplies(): CanonicalMessage[] {
  const message = (
    id: string,
    role: CanonicalMessage["role"],
    content: CanonicalMessage["content"],
  ): CanonicalMessage => ({ id, role, createdAt: EMPTY_AT, content });
  return [
    message("m1", "user", [{ type: "text", text: "task" }]),
    message("m2", "assistant", [
      { type: "tool_call", id: "call_1", name: "read", input: {} },
    ]),
    message("m3", "tool", [
      {
        type: "tool_result",
        toolCallId: "call_1",
        name: "read",
        isError: false,
        content: [{ type: "text", text: "one" }],
      },
    ]),
    message("m4", "assistant", []),
    message("m5", "user", [{ type: "text", text: "go on" }]),
    message("m6", "assistant", [{ type: "reasoning", text: "thinking" }]),
    message("m7", "user", [{ type: "text", text: "still there?" }]),
    message("m8", "assistant", [
      { type: "text", text: "reading again" },
      { type: "tool_call", id: "call_2", name: "read", input: {} },
    ]),
    message("m9", "tool", [
      {
        type: "tool_result",
        toolCallId: "call_2",
        name: "read",
        isError: false,
        content: [{ type: "text", text: "two" }],
      },
    ]),
  ];
}

type Wire = Array<Record<string, unknown>>;

test("toAnthropicInput leaves out an assistant message that encodes to nothing", () => {
  const { messages } = toAnthropicInput(contextWithEmptyReplies()) as {
    messages: Array<{ role: string; content: Wire }>;
  };
  assert.deepEqual(
    messages.map((message) => [
      message.role,
      message.content.map((block) => block.type),
    ]),
    [
      ["user", ["text"]],
      ["assistant", ["tool_use"]],
      ["user", ["tool_result"]],
      ["user", ["text"]],
      ["user", ["text"]],
      ["assistant", ["text", "tool_use"]],
      ["user", ["tool_result"]],
    ],
  );
  // No result lost its call: each follows the message that issued it.
  for (const [index, message] of messages.entries()) {
    for (const block of message.content) {
      if (block.type !== "tool_result") continue;
      const issued = messages[index - 1]!.content.filter(
        (candidate) => candidate.type === "tool_use",
      ).map((candidate) => candidate.id);
      assert.ok(issued.includes(block.tool_use_id), String(block.tool_use_id));
    }
  }
  // Only an assistant message is left out. An empty message of another
  // role is the host's to fix, and still fails loudly.
  assert.throws(
    () =>
      toAnthropicInput([
        { id: "u", role: "user", createdAt: EMPTY_AT, content: [] },
      ]),
    /Anthropic messages cannot be empty/,
  );
});

test("toOpenAIChatInput leaves out an assistant message that has no content blocks", () => {
  const wire = toOpenAIChatInput(contextWithEmptyReplies()) as Wire;
  assert.deepEqual(
    wire.map((message) => [
      message.role,
      message.content,
      ((message.tool_calls as Wire | undefined) ?? []).map((call) => call.id),
    ]),
    [
      ["user", "task", []],
      ["assistant", null, ["call_1"]],
      ["tool", "one", []],
      ["user", "go on", []],
      // Unchanged from 0.3.1: a message with blocks and nothing to send is
      // still encoded, here the one whose only block is plain reasoning.
      ["assistant", null, []],
      ["user", "still there?", []],
      ["assistant", "reading again", ["call_2"]],
      ["tool", "two", []],
    ],
  );
  // No result lost its call.
  const issued = new Set<unknown>();
  for (const message of wire) {
    for (const call of (message.tool_calls as Wire | undefined) ?? []) {
      issued.add(call.id);
    }
    if (message.role === "tool") assert.ok(issued.has(message.tool_call_id));
  }
  // Reasoning a provider must get back is sent with its message.
  const kept = toOpenAIChatInput([
    {
      id: "r",
      role: "assistant",
      createdAt: EMPTY_AT,
      content: [
        {
          type: "reasoning",
          redacted: true,
          details: [{ type: "reasoning.encrypted", data: "opaque" }],
        },
      ],
    },
  ]) as Wire;
  assert.deepEqual(kept, [
    {
      role: "assistant",
      content: null,
      reasoning_details: [{ type: "reasoning.encrypted", data: "opaque" }],
    },
  ]);
});

test("toOpenAIInput leaves out an assistant message that encodes to nothing", () => {
  const items = toOpenAIInput(contextWithEmptyReplies()) as Wire;
  assert.deepEqual(
    items.map((item) => [item.type, item.role ?? item.call_id]),
    [
      ["message", "user"],
      ["function_call", "call_1"],
      ["function_call_output", "call_1"],
      ["message", "user"],
      ["message", "user"],
      ["message", "assistant"],
      ["function_call", "call_2"],
      ["function_call_output", "call_2"],
    ],
  );
  // No result lost its call.
  const issued = new Set<unknown>();
  for (const item of items) {
    if (item.type === "function_call") issued.add(item.call_id);
    if (item.type === "function_call_output") {
      assert.ok(issued.has(item.call_id));
    }
  }
});

test("the encoders leave out an assistant message whose blocks are all empty text, and can return no messages", () => {
  const message = (
    id: string,
    role: CanonicalMessage["role"],
    content: CanonicalMessage["content"],
  ): CanonicalMessage => ({ id, role, createdAt: EMPTY_AT, content });
  const emptyText = message("e1", "assistant", [{ type: "text", text: "" }]);
  const twoEmpty = message("e2", "assistant", [
    { type: "text", text: "" },
    { type: "text", text: "" },
  ]);
  const context = [
    message("u1", "user", [{ type: "text", text: "task" }]),
    emptyText,
    message("u2", "user", [{ type: "text", text: "go on" }]),
    twoEmpty,
    message("a1", "assistant", [{ type: "text", text: "done" }]),
  ];
  const anthropic = toAnthropicInput(context) as {
    messages: Array<{ role: string; content: Wire }>;
  };
  assert.deepEqual(
    anthropic.messages.map((entry) => [
      entry.role,
      entry.content.map((block) => block.text),
    ]),
    [
      ["user", ["task"]],
      ["user", ["go on"]],
      ["assistant", ["done"]],
    ],
  );
  assert.deepEqual(
    (toOpenAIChatInput(context) as Wire).map((entry) => [
      entry.role,
      entry.content,
    ]),
    [
      ["user", "task"],
      ["user", "go on"],
      ["assistant", "done"],
    ],
  );
  assert.deepEqual(
    (toOpenAIInput(context) as Wire).map((item) => [
      item.role,
      (item.content as Wire).map((part) => part.text),
    ]),
    [
      ["user", ["task"]],
      ["user", ["go on"]],
      ["assistant", ["done"]],
    ],
  );
  // With nothing else to send the result holds no messages; the system
  // prompt of the Anthropic shape is still returned.
  const onlyEmpty = [
    message("s1", "system", [{ type: "text", text: "be brief" }]),
    emptyText,
    message("e3", "assistant", []),
  ];
  const bare = toAnthropicInput(onlyEmpty) as {
    system?: unknown;
    messages: unknown[];
  };
  assert.deepEqual(bare.messages, []);
  assert.notEqual(bare.system, undefined);
  assert.deepEqual(toOpenAIChatInput([emptyText, twoEmpty]), []);
  assert.deepEqual(toOpenAIInput([emptyText, twoEmpty]), []);
  // An empty text block beside something that is sent stays as it was, and
  // so does an empty text message of another role.
  const withCall = message("a2", "assistant", [
    { type: "text", text: "" },
    { type: "tool_call", id: "call_9", name: "read", input: {} },
  ]);
  assert.deepEqual(
    (
      toAnthropicInput([context[0]!, withCall]) as {
        messages: Array<{ content: Wire }>;
      }
    ).messages[1]!.content.map((block) => block.type),
    ["text", "tool_use"],
  );
  assert.equal(
    (
      toOpenAIChatInput([
        message("u3", "user", [{ type: "text", text: "" }]),
      ]) as Wire
    ).length,
    1,
  );
});
