import assert from "node:assert/strict";
import test from "node:test";
import {
  MemoryJournalStore,
  defaultRuntime,
  runAgentLoop,
  userMessage,
  type ActionExecutor,
  type ImmutableRunConfig,
  type JournalEvent,
  type ModelRequest,
  type ModelStreamEvent,
  type NormalizedModelResponse,
} from "../src/index.js";
import {
  FIXED_RUNTIME_NOW,
  fixedRuntime,
  scriptedModel,
} from "../src/testing.js";
import * as root from "../src/index.js";
import * as projection from "../src/projection.js";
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

test("the helpers are exported from the testing subpath and not from the root", () => {
  assert.deepEqual(Object.keys(testing).sort(), [
    "FIXED_RUNTIME_NOW",
    "fixedRuntime",
    "scriptedModel",
  ]);
  // A runtime whose ids repeat is not one import away from production code.
  for (const name of Object.keys(testing)) {
    assert.equal(name in root, false, `${name} is exported from the root`);
  }
  // userMessage() is for production code too: it is in the root and in the
  // projection subpath beside messageEvent(), and not here.
  assert.equal(root.userMessage, projection.userMessage);
  assert.equal(typeof root.userMessage, "function");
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
  // A list has to cover every invocation: one past its end throws, and
  // the error says how long the script was.
  await assert.rejects(model.invoke(request()), {
    name: "Error",
    message:
      "model script exhausted: the script has 5 entries and this is invocation 6",
  });
  // Every invocation was recorded, including the one that found no reply.
  assert.equal(model.seen.length, 6);
});

test("a script entry can be a complete response, a function that returns one, or a function that streams", async () => {
  const runtime = fixedRuntime();
  const complete: NormalizedModelResponse = {
    message: {
      id: "msg-from-provider",
      role: "assistant",
      createdAt: "2026-02-02T00:00:00.000Z",
      content: [
        {
          type: "text",
          text: "served elsewhere",
          providerMetadata: { raw: { type: "text", text: "served elsewhere" } },
        },
      ],
    },
    telemetry: {
      provider: "openrouter",
      model: "vendor/model",
      servedModel: "vendor/model-2026-01",
      upstreamProvider: "vendor-cloud",
      requestId: "req_1",
      latencyMs: 12,
      stopReason: "end",
      usage: { inputTokens: 3, outputTokens: 4 },
      costUsd: 0.001,
    },
    providerSnapshot: { provider: "openrouter", raw: { id: "gen-1" } },
  };
  const streamed: ModelStreamEvent[] = [];
  const model = scriptedModel(
    [
      complete,
      async () => ({ ...complete, message: { ...complete.message, id: "b" } }),
      (incoming) => {
        incoming.onStream?.({ type: "text_delta", text: "str" });
        incoming.onStream?.({ type: "text_delta", text: "eamed" });
        return "streamed";
      },
      "terse",
    ],
    { runtime },
  );
  // A complete response is answered as it is: nothing filled in from the
  // request's config or the runtime.
  const first = await model.invoke(request());
  assert.deepEqual(first, complete);
  // A copy: editing what the loop got does not change the script entry.
  assert.notEqual(first, complete);
  first.message.content.length = 0;
  assert.equal(complete.message.content.length, 1);
  assert.equal((await model.invoke(request())).message.id, "b");
  const third = await model.invoke(
    request({ onStream: (event) => streamed.push(event) }),
  );
  assert.deepEqual(streamed, [
    { type: "text_delta", text: "str" },
    { type: "text_delta", text: "eamed" },
  ]);
  // The complete responses took no id from the runtime.
  assert.equal(third.message.id, "msg_1");
  assert.equal((await model.invoke(request())).message.id, "msg_2");

  // Through the loop: the journal has the served model the script named.
  const journal = new MemoryJournalStore(runtime);
  await journal.append("served", userMessage("hi", { runtime }));
  assert.deepEqual(
    await runAgentLoop({
      sessionId: "served",
      config,
      journal,
      runtime,
      model: scriptedModel([complete], { runtime }),
      actions: {
        async execute() {
          throw new Error("no tools");
        },
      },
    }),
    { status: "completed", turns: 1 },
  );
  const completed = (await journal.read("served")).find(
    (event) => event.type === "model.call.completed",
  )!;
  assert.deepEqual(
    (completed.data as { telemetry: unknown }).telemetry,
    complete.telemetry,
  );
});

test("recordSeen: false keeps no copy of the contexts", async () => {
  const model = scriptedModel(["one", "two"], {
    runtime: fixedRuntime(),
    recordSeen: false,
  });
  const text = async () =>
    ((await model.invoke(request())).message.content[0] as { text: string })
      .text;
  // The script still advances one entry per invocation.
  assert.deepEqual([await text(), await text()], ["one", "two"]);
  assert.deepEqual(model.seen, []);
  await assert.rejects(model.invoke(request()), /model script exhausted/);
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

test("userMessage is a context-visible user text message from the runtime, with optional metadata", () => {
  const runtime = fixedRuntime();
  assert.deepEqual(userMessage("Look up the answer.", { runtime }), {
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
  assert.match(userMessage("hi", {}).data.message.id, /^msg_[0-9a-f-]{36}$/);
  assert.throws(
    () => userMessage(undefined as unknown as string),
    /userMessage text must be a string/,
  );
  // The runtime goes in an options object, as for scriptedModel(). Passed
  // bare it is refused, not silently replaced by the default runtime.
  assert.throws(
    () => userMessage("hi", runtime as never),
    /^TypeError: userMessage options must be an object such as \{ runtime \}$/,
  );
  assert.throws(
    () => userMessage("hi", null as never),
    /userMessage options must be an object/,
  );
  // Metadata is journaled as given, and absent when not given.
  const tagged = userMessage("hi", {
    runtime,
    metadata: { source: "slack", thread: "T1" },
  }).data.message;
  assert.deepEqual(tagged.metadata, { source: "slack", thread: "T1" });
  assert.equal(
    "metadata" in userMessage("hi", { runtime }).data.message,
    false,
  );
  for (const metadata of [null, "tag", ["tag"]]) {
    assert.throws(
      () => userMessage("hi", { metadata: metadata as never }),
      /^TypeError: userMessage metadata must be an object$/,
    );
  }
});

test("userMessage refuses empty text, an options array, an unknown option key and a runtime that is not one", () => {
  const runtime = fixedRuntime();
  assert.throws(
    () => userMessage("", { runtime }),
    /^TypeError: userMessage text must not be empty$/,
  );
  assert.throws(
    () => userMessage("hi", [] as never),
    /^TypeError: userMessage options must be an object such as \{ runtime \}$/,
  );
  // A misspelt key, or a field of the event, is named and not dropped.
  assert.throws(
    () => userMessage("hi", { runtime, nowIso: () => "x" } as never),
    /^TypeError: userMessage options\.nowIso is not an option$/,
  );
  assert.throws(
    () => userMessage("hi", { runtime, turnId: "t1" } as never),
    /^TypeError: userMessage options\.turnId is not an option$/,
  );
  for (const bad of [{}, { createId: () => "m" }, null, "runtime"]) {
    assert.throws(
      () => userMessage("hi", { runtime: bad as never }),
      /^TypeError: userMessage options\.runtime must have createId and nowIso functions$/,
    );
  }
  // Nothing was taken from the runtime by a refused call.
  assert.equal(runtime.createId("msg"), "msg_1");
  // A key holding undefined is an option left out, as everywhere else.
  assert.equal(
    userMessage("hi", { runtime, metadata: undefined }).data.message.id,
    "msg_2",
  );
});

test("fixedRuntime refuses a bare timestamp and an unknown option key", () => {
  assert.throws(
    () => fixedRuntime("2020-01-01T00:00:00.000Z" as never),
    /^TypeError: fixedRuntime options must be an object such as \{ now \}$/,
  );
  for (const bad of [null, ["2020-01-01T00:00:00.000Z"], 5]) {
    assert.throws(
      () => fixedRuntime(bad as never),
      /^TypeError: fixedRuntime options must be an object such as \{ now \}$/,
    );
  }
  assert.throws(
    () => fixedRuntime({ nowIso: "2020-01-01T00:00:00.000Z" } as never),
    /^TypeError: fixedRuntime options\.nowIso is not an option$/,
  );
  assert.throws(
    () => fixedRuntime({ now: "yesterday" }),
    /^TypeError: fixedRuntime now must be an ISO-compatible timestamp$/,
  );
  assert.equal(fixedRuntime().nowIso(), FIXED_RUNTIME_NOW);
  assert.equal(fixedRuntime({}).nowIso(), FIXED_RUNTIME_NOW);
});

test("scriptedModel refuses an entry that is not a string, an object or a function, and a function that returns none of them", async () => {
  const runtime = fixedRuntime();
  // The form of a list is checked when the model is made.
  for (const [entry, what] of [
    [null, "null"],
    [undefined, "undefined"],
    [5, "a number"],
    [true, "a boolean"],
  ] as const) {
    assert.throws(
      () => scriptedModel(["first", entry as never], { runtime }),
      new RegExp(
        `^TypeError: scriptedModel script entry 1 must be a string, a reply object or a function, not ${what}$`,
      ),
    );
  }
  // An undefined entry before later ones is a bad entry, not an exhausted
  // script.
  assert.throws(
    () => scriptedModel([undefined as never, "b"], { runtime }),
    /^TypeError: scriptedModel script entry 0 must be .*, not undefined$/,
  );
  for (const script of [null, "reply", { text: "reply" }, 5]) {
    assert.throws(
      () => scriptedModel(script as never, { runtime }),
      /^TypeError: scriptedModel script must be a list of entries or a function$/,
    );
  }
  // What a function returns can only be checked when it is called.
  for (const [returned, what] of [
    [undefined, "undefined"],
    [null, "null"],
    [5, "a number"],
  ] as const) {
    const inList = scriptedModel(["first", () => returned as never], {
      runtime,
    });
    await inList.invoke(request());
    await assert.rejects(
      inList.invoke(request()),
      new RegExp(
        `^TypeError: scriptedModel script entry 1 returned ${what}; a script function must return a string, a reply object or a complete response$`,
      ),
    );
    // The invocation still counts and was still recorded.
    assert.equal(inList.seen.length, 2);
    await assert.rejects(
      scriptedModel(async () => returned as never, { runtime }).invoke(
        request(),
      ),
      new RegExp(
        `^TypeError: scriptedModel the script function returned ${what}; `,
      ),
    );
  }
  // Exhaustion is reported only past the end, with the true count.
  const two = scriptedModel(["a", "b"], { runtime });
  await two.invoke(request());
  await two.invoke(request());
  await assert.rejects(
    two.invoke(request()),
    /^Error: model script exhausted: the script has 2 entries and this is invocation 3$/,
  );
  await assert.rejects(
    scriptedModel([], { runtime }).invoke(request()),
    /^Error: model script exhausted: the script has 0 entries and this is invocation 1$/,
  );
  // What an entry answers with is still not validated: a reply may be
  // malformed on purpose.
  const odd = await scriptedModel(
    [{ toolCalls: [{ name: 5 as never, input: "not an object" }] }],
    { runtime },
  ).invoke(request());
  assert.deepEqual(
    odd.message.content.map((block) =>
      block.type === "tool_call" ? [block.name, block.input] : block.type,
    ),
    [[5, "not an object"]],
  );
});

test("what scriptedModel records keeps an own __proto__ key as an own key", async () => {
  const parsed = JSON.parse('{"__proto__": {"x": 1}, "k": 2}') as object;
  const message = {
    id: "m1",
    role: "user" as const,
    createdAt: FIXED_RUNTIME_NOW,
    content: [{ type: "text" as const, text: "hello" }],
    metadata: { parsed } as never,
  };
  const model = scriptedModel(["ok"], { runtime: fixedRuntime() });
  await model.invoke(
    request({ context: { ...request().context, messages: [message] } }),
  );
  const copy = (model.seen[0]![0]!.metadata as { parsed: object }).parsed;
  assert.notEqual(copy, parsed);
  assert.equal(Object.hasOwn(copy, "__proto__"), true);
  assert.equal(Object.getPrototypeOf(copy), Object.prototype);
  assert.equal((copy as { x?: unknown }).x, undefined);
  assert.equal(JSON.stringify(copy), JSON.stringify(parsed));
});

test("a scripted reply's content is copied, and a context no cloner accepts is still recorded", async () => {
  const runtime = fixedRuntime();
  const shared = [{ type: "text" as const, text: "same words" }];
  const model = scriptedModel([{ content: shared }, { content: shared }], {
    runtime,
  });
  const first = (await model.invoke(request())).message;
  const second = (await model.invoke(request())).message;
  assert.deepEqual(first.content, shared);
  assert.notEqual(first.content, shared);
  assert.notEqual(first.content, second.content);
  assert.notEqual(first.content[0], second.content[0]);
  // Changing one message, as a host that post-processes a response might,
  // changes neither the other message nor the script.
  (first.content[0] as { text: string }).text = "edited";
  assert.equal((second.content[0] as { text: string }).text, "same words");
  assert.equal(shared[0]!.text, "same words");

  // A message holding a function cannot be cloned by structuredClone; the
  // helper records it anyway and keeps the function as it is.
  const callback = () => "not data";
  const odd = {
    id: "m1",
    role: "user" as const,
    createdAt: FIXED_RUNTIME_NOW,
    content: [{ type: "text" as const, text: "hello" }],
    metadata: { callback } as never,
  };
  const recorder = scriptedModel(["ok"], { runtime });
  await recorder.invoke(
    request({ context: { ...request().context, messages: [odd] } }),
  );
  const seen = recorder.seen[0]![0]!;
  assert.notEqual(seen, odd);
  assert.notEqual(seen.content, odd.content);
  assert.deepEqual(seen.content, odd.content);
  assert.equal((seen.metadata as { callback?: unknown }).callback, callback);
});

test("with fixedRuntime a journal is reproducible only when tools settle in a fixed order", async () => {
  const run = async (delays: Record<string, number>) => {
    const runtime = fixedRuntime();
    const journal = new MemoryJournalStore(runtime);
    await journal.append("demo", userMessage("two lookups", { runtime }));
    const actions: ActionExecutor = {
      async execute(invocation) {
        await new Promise((resolve) =>
          setTimeout(resolve, delays[invocation.call.id]),
        );
        return {
          invocationId: invocation.invocationId,
          status: "succeeded",
          content: [{ type: "text", text: "found" }],
        };
      },
    };
    await runAgentLoop({
      sessionId: "demo",
      config,
      journal,
      model: scriptedModel(
        [
          {
            toolCalls: [
              { id: "a", name: "lookup" },
              { id: "b", name: "lookup" },
            ],
          },
          "done",
        ],
        { runtime },
      ),
      actions,
      runtime,
    });
    return journal.read("demo");
  };
  const inOrder = { a: 1, b: 15 };
  assert.deepEqual(await run(inOrder), await run(inOrder));
  // The same script with the tools settling the other way round: each
  // receipt is journaled when its tool settles, so the receipts change
  // places and take their event ids in the other order.
  const reversed = await run({ a: 15, b: 1 });
  assert.notDeepEqual(reversed, await run(inOrder));
  const receipts = (events: JournalEvent[]) =>
    events
      .filter((event) => event.type === "action.completed")
      .map(
        (event) =>
          (event.data as { receipt: { invocationId: string } }).receipt
            .invocationId,
      );
  assert.deepEqual(
    receipts(reversed),
    [...receipts(await run(inOrder))].reverse(),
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
    await journal.append(
      "demo",
      userMessage("Look up the answer.", { runtime }),
    );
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
