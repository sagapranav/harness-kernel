import assert from "node:assert/strict";
import test from "node:test";
import {
  FIXED_RUNTIME_NOW,
  MemoryJournalStore,
  defaultRuntime,
  fixedRuntime,
  runAgentLoop,
  scriptedModel,
  userMessage,
  type ActionExecutor,
  type ImmutableRunConfig,
  type ModelRequest,
} from "../src/index.js";
import * as testing from "../src/testing.js";

const config: ImmutableRunConfig = {
  id: "testing-config",
  version: 1,
  createdAt: FIXED_RUNTIME_NOW,
  provider: { provider: "example", model: "scripted" },
  tools: [
    { name: "lookup", description: "l", inputSchema: { type: "object" } },
  ],
};

function request(overrides: Partial<ModelRequest> = {}): ModelRequest {
  return {
    sessionId: "s",
    turnId: "t",
    config,
    context: {
      sessionId: "s",
      messages: [],
      rawThroughEventId: null,
      rawThroughSequence: 0,
      compactionEventId: null,
      evidenceRefs: [],
    },
    ...overrides,
  };
}

test("the testing subpath exports the helpers the root re-exports", () => {
  assert.equal(testing.fixedRuntime, fixedRuntime);
  assert.equal(testing.scriptedModel, scriptedModel);
  assert.equal(testing.userMessage, userMessage);
  assert.deepEqual(Object.keys(testing).sort(), [
    "FIXED_RUNTIME_NOW",
    "fixedRuntime",
    "scriptedModel",
    "userMessage",
  ]);
});

test("fixedRuntime counts ids from one counter and never moves its clock", async () => {
  const runtime = fixedRuntime();
  assert.deepEqual(
    [runtime.createId("evt"), runtime.createId(), runtime.createId("msg")],
    ["evt_1", "id_2", "msg_3"],
  );
  assert.equal(runtime.nowIso(), "2026-01-01T00:00:00.000Z");
  assert.equal(runtime.nowIso(), FIXED_RUNTIME_NOW);
  // Each runtime has its own counter, and the hash is the real one.
  assert.equal(fixedRuntime().createId("evt"), "evt_1");
  const bytes = new TextEncoder().encode("abc");
  assert.equal(await runtime.sha256(bytes), await defaultRuntime.sha256(bytes));

  const later = fixedRuntime({ now: "2030-05-06T07:08:09.000Z" });
  assert.equal(later.nowIso(), "2030-05-06T07:08:09.000Z");
  assert.throws(() => fixedRuntime({ now: "soon" }), TypeError);
});

test("scriptedModel fills ids, timestamps and telemetry around a terse reply", async () => {
  const runtime = fixedRuntime();
  const model = scriptedModel(
    [
      "plain text",
      {
        toolCalls: [
          { name: "lookup" },
          { id: "given", name: "lookup", input: { q: 1 } },
        ],
      },
      {
        text: "thinking aloud",
        toolCalls: [{ id: "c", name: "lookup" }],
        usage: { outputTokens: 7, cacheReadTokens: 3 },
        costUsd: 0.25,
        latencyMs: 40,
        metadata: { note: "kept" },
      },
      { text: "cut off", stopReason: "length" },
      {},
    ],
    { runtime },
  );

  assert.deepEqual(await model.invoke(request()), {
    message: {
      id: "msg_1",
      role: "assistant",
      createdAt: FIXED_RUNTIME_NOW,
      content: [{ type: "text", text: "plain text" }],
    },
    telemetry: {
      // Taken from the request's config, whatever it is.
      provider: "example",
      model: "scripted",
      latencyMs: 0,
      stopReason: "end",
      usage: { inputTokens: 0, outputTokens: 0 },
    },
  });

  const called = await model.invoke(request());
  // The message id is taken before the generated call id.
  assert.equal(called.message.id, "msg_2");
  assert.deepEqual(called.message.content, [
    { type: "tool_call", id: "call_3", name: "lookup", input: {} },
    { type: "tool_call", id: "given", name: "lookup", input: { q: 1 } },
  ]);
  assert.equal(called.telemetry.stopReason, "tool_use");

  const mixed = await model.invoke(request());
  assert.deepEqual(mixed.message.content, [
    { type: "text", text: "thinking aloud" },
    { type: "tool_call", id: "c", name: "lookup", input: {} },
  ]);
  assert.deepEqual(mixed.message.metadata, { note: "kept" });
  assert.deepEqual(mixed.telemetry, {
    provider: "example",
    model: "scripted",
    latencyMs: 40,
    stopReason: "tool_use",
    usage: { inputTokens: 0, outputTokens: 7, cacheReadTokens: 3 },
    costUsd: 0.25,
  });

  assert.equal((await model.invoke(request())).telemetry.stopReason, "length");
  // An empty reply is an assistant message with no content.
  assert.deepEqual((await model.invoke(request())).message.content, []);
  await assert.rejects(model.invoke(request()), /model script exhausted/);
  // Every invocation was recorded, including the one that found no reply.
  assert.equal(model.seen.length, 6);
});

test("scriptedModel takes defaults, exact content, a malformed call, and a thrown value", async () => {
  const runtime = fixedRuntime();
  class Outage extends Error {}
  const outage = new Outage("503");
  const model = scriptedModel(
    [
      { text: "a" },
      {
        text: "ignored",
        content: [{ type: "reasoning", text: "because" }],
      },
      {
        toolCalls: [
          {
            id: "cut",
            name: "lookup",
            input: { raw: '{"q":' },
            inputParseError: "Unexpected end of JSON input",
          },
        ],
        stopReason: "length",
      },
      { throws: "connection reset" },
      { throws: outage },
    ],
    { runtime, latencyMs: 5, usage: { inputTokens: 10, outputTokens: 2 } },
  );
  const first = await model.invoke(request());
  assert.equal(first.telemetry.latencyMs, 5);
  assert.deepEqual(first.telemetry.usage, { inputTokens: 10, outputTokens: 2 });
  assert.deepEqual((await model.invoke(request())).message.content, [
    { type: "reasoning", text: "because" },
  ]);
  assert.deepEqual((await model.invoke(request())).message.content, [
    {
      type: "tool_call",
      id: "cut",
      name: "lookup",
      input: { raw: '{"q":' },
      inputParseError: "Unexpected end of JSON input",
    },
  ]);
  await assert.rejects(
    model.invoke(request()),
    (error) => error instanceof Error && error.message === "connection reset",
  );
  // Anything but a string is thrown as it is.
  await assert.rejects(model.invoke(request()), (error) => error === outage);
});

test("scriptedModel can answer from what it is shown, and copies what it saw", async () => {
  const runtime = fixedRuntime();
  const messages = [
    {
      id: "m1",
      role: "user" as const,
      createdAt: FIXED_RUNTIME_NOW,
      content: [{ type: "text" as const, text: "hello" }],
    },
  ];
  const shown = request();
  shown.context.messages = messages;

  const reactive = scriptedModel(
    (asked, call) => `call ${call} saw ${asked.context.messages.length}`,
    { runtime },
  );
  const reply = await reactive.invoke(shown);
  assert.deepEqual(reply.message.content, [
    { type: "text", text: "call 0 saw 1" },
  ]);
  // A function never runs out.
  assert.equal((await reactive.invoke(shown)).message.content[0]!.type, "text");

  // A list entry may be a function too.
  const mixed = scriptedModel([(asked) => ({ text: asked.turnId }), "second"], {
    runtime,
  });
  assert.deepEqual((await mixed.invoke(shown)).message.content, [
    { type: "text", text: "t" },
  ]);

  // `seen` is a copy taken at the time of the call.
  messages[0]!.content[0]!.text = "edited later";
  assert.equal(
    (reactive.seen[0]![0]!.content[0] as { text: string }).text,
    "hello",
  );
});

test("userMessage is a context-visible user text message from the runtime", () => {
  const runtime = fixedRuntime();
  assert.deepEqual(userMessage("Look up the answer.", runtime), {
    category: "context",
    type: "message.appended",
    affectsContext: true,
    turnId: null,
    data: {
      message: {
        id: "msg_1",
        role: "user",
        createdAt: FIXED_RUNTIME_NOW,
        content: [{ type: "text", text: "Look up the answer." }],
      },
    },
  });
  // Without a runtime the ids are real ones.
  const live = userMessage("hi").data.message;
  assert.match(live.id, /^msg_[0-9a-f-]{36}$/);
  assert.throws(
    () => userMessage(undefined as unknown as string),
    /userMessage text must be a string/,
  );
});

test("the three helpers are enough to run the loop reproducibly", async () => {
  const run = async () => {
    const runtime = fixedRuntime();
    const journal = new MemoryJournalStore(runtime);
    const model = scriptedModel(
      [{ toolCalls: [{ name: "lookup" }] }, "The tool returned 42."],
      { runtime },
    );
    const actions: ActionExecutor = {
      async execute(invocation) {
        return {
          invocationId: invocation.invocationId,
          status: "succeeded",
          content: [{ type: "text", text: "42" }],
        };
      },
    };
    await journal.append("demo", userMessage("Look up the answer.", runtime));
    const outcome = await runAgentLoop({
      sessionId: "demo",
      config,
      journal,
      model,
      actions,
      runtime,
    });
    return { outcome, events: await journal.read("demo"), model };
  };
  const first = await run();
  const second = await run();
  assert.deepEqual(first.outcome, { status: "completed", turns: 2 });
  assert.deepEqual(first.events, second.events);
  // The second call was shown the tool result.
  assert.deepEqual(
    first.model.seen[1]!.map((message) => message.role),
    ["user", "assistant", "tool"],
  );
});
