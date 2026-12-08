import assert from "node:assert/strict";
import test from "node:test";
import {
  SessionManager,
  createMemoryStorage,
  fixedRuntime,
  messageEvent,
  omitUnansweredToolCalls,
  runAgentLoop,
  scriptedModel,
  toAnthropicInput,
  toOpenAIChatInput,
  toOpenAIInput,
  userMessage,
  type ActionExecutor,
  type AgentLoopOptions,
  type CanonicalMessage,
  type ContentBlock,
  type ImmutableRunConfig,
  type ScriptedReplyInput,
  type SessionDescriptor,
} from "../src/index.js";

const NOW = "2026-01-01T00:00:00.000Z";

const config: ImmutableRunConfig = {
  id: "fork-config",
  version: 1,
  createdAt: NOW,
  provider: { provider: "test", model: "test-model" },
  tools: [
    { name: "spawn", description: "s", inputSchema: { type: "object" } },
    { name: "lookup", description: "l", inputSchema: { type: "object" } },
  ],
};

async function world() {
  const runtime = fixedRuntime();
  const storage = createMemoryStorage(runtime);
  const sessions = new SessionManager(
    storage.journal,
    storage.sessions,
    runtime,
  );
  const parent = await sessions.create(config, { id: "parent" });
  await storage.journal.append(parent.id, userMessage("the task", runtime));
  const children: SessionDescriptor[] = [];
  /** A tool executor whose `spawn` tool forks the running session. */
  const actions: ActionExecutor = {
    async execute(invocation) {
      if (invocation.call.name === "spawn") {
        const child = await sessions.fork(invocation.sessionId, config, {
          id: `child-of-${invocation.call.id}`,
          linkInParent: false,
        });
        children.push(child);
        await storage.journal.append(
          child.id,
          userMessage(`child task from ${invocation.call.id}`, runtime),
        );
      }
      return {
        invocationId: invocation.invocationId,
        status: "succeeded",
        content: [{ type: "text", text: `ran ${invocation.call.id}` }],
      };
    },
  };
  const run = (
    script: ScriptedReplyInput[],
    extra: Partial<AgentLoopOptions> = {},
  ) =>
    runAgentLoop({
      sessionId: parent.id,
      config,
      journal: storage.journal,
      model: scriptedModel(script, { runtime }),
      actions,
      runtime,
      ...extra,
    });
  const texts = (messages: CanonicalMessage[]) =>
    messages.map(
      (message) =>
        `${message.role}:` +
        message.content
          .map((block) =>
            block.type === "text"
              ? block.text
              : block.type === "tool_call"
                ? `call(${block.id})`
                : block.type === "tool_result"
                  ? `result(${block.toolCallId})`
                  : block.type,
          )
          .join("+"),
    );
  const seenBy = async (sessionId: string) =>
    texts((await sessions.project(sessionId)).messages);
  return { runtime, storage, sessions, parent, children, run, seenBy, texts };
}

/** Every encoder accepts the transcript: no call without its result. */
function assertEncodable(messages: CanonicalMessage[]) {
  toAnthropicInput(messages);
  toOpenAIInput(messages);
  toOpenAIChatInput(messages);
  const open = new Set<string>();
  for (const message of messages) {
    for (const block of message.content) {
      if (block.type === "tool_call") open.add(block.id);
      if (block.type === "tool_result") open.delete(block.toolCallId);
    }
  }
  assert.deepEqual([...open], []);
}

// ---------------------------------------------------------------------------
// Fork points
// ---------------------------------------------------------------------------

test("fork defaults to the parent's last event and inherits through it", async () => {
  const w = await world();
  await w.run(["first answer"]);
  const head = (await w.storage.journal.read("parent")).at(-1)!;
  assert.equal(head.type, "run.completed");
  const child = await w.sessions.fork("parent", config, { id: "kid" });
  // The fork point is whatever event was last, context-visible or not.
  assert.equal(child.forkEventId, head.id);
  assert.equal(child.parentSessionId, "parent");
  // The link is written after the fork point and does not move it.
  const after = await w.storage.journal.read("parent");
  assert.equal(after.at(-1)!.type, "child.started");
  assert.deepEqual(after.at(-1)!.data, {
    childSessionId: "kid",
    forkEventId: head.id,
    configId: config.id,
  });
  assert.deepEqual(await w.seenBy("kid"), [
    "user:the task",
    "assistant:first answer",
  ]);
  // What the parent does next is not the child's.
  await w.storage.journal.append("parent", userMessage("later", w.runtime));
  assert.deepEqual(await w.seenBy("kid"), [
    "user:the task",
    "assistant:first answer",
  ]);
  await w.storage.journal.append("kid", userMessage("own", w.runtime));
  assert.deepEqual(await w.seenBy("kid"), [
    "user:the task",
    "assistant:first answer",
    "user:own",
  ]);
});

test("fork accepts any event of the parent as atEventId", async () => {
  const w = await world();
  await w.run([{ toolCalls: [{ id: "c1", name: "lookup" }] }, "the answer"]);
  await w.storage.journal.append("parent", userMessage("more", w.runtime));
  const events = await w.storage.journal.read("parent");
  const at = (type: string, nth = 0) =>
    events.filter((event) => event.type === type)[nth]!;

  // The first event: nothing is inherited.
  const atStart = await w.sessions.fork("parent", config, {
    id: "at-start",
    atEventId: events[0]!.id,
    linkInParent: false,
  });
  assert.equal(atStart.forkEventId, events[0]!.id);
  assert.deepEqual(await w.seenBy("at-start"), []);

  // A context-visible event in the middle: the history through it.
  const first = at("message.appended", 0);
  await w.sessions.fork("parent", config, {
    id: "at-first-message",
    atEventId: first.id,
    linkInParent: false,
  });
  assert.deepEqual(await w.seenBy("at-first-message"), ["user:the task"]);

  // A trace event is as legal as a message: the history through it.
  const completed = at("run.completed", 0);
  await w.sessions.fork("parent", config, {
    id: "at-outcome",
    atEventId: completed.id,
    linkInParent: false,
  });
  assert.deepEqual(await w.seenBy("at-outcome"), [
    "user:the task",
    "assistant:call(c1)",
    "tool:result(c1)",
    "assistant:the answer",
  ]);

  // The last event is the default.
  const last = await w.sessions.fork("parent", config, {
    id: "at-last",
    atEventId: events.at(-1)!.id,
    linkInParent: false,
  });
  assert.equal(last.forkEventId, events.at(-1)!.id);
  assert.equal((await w.seenBy("at-last")).at(-1), "user:more");
});

test("fork at an event the parent does not have throws and writes nothing", async () => {
  const w = await world();
  const other = await w.sessions.create(config, { id: "other" });
  const foreign = (await w.storage.journal.read(other.id))[0]!;
  const before = await w.storage.journal.read("parent");
  for (const atEventId of ["no-such-event", foreign.id, ""]) {
    await assert.rejects(
      w.sessions.fork("parent", config, { id: "kid", atEventId }),
      /^Error: fork event not found in parent$/,
    );
  }
  assert.equal(await w.storage.sessions.getSession("kid"), null);
  assert.deepEqual(await w.storage.journal.read("kid"), []);
  assert.deepEqual(await w.storage.journal.read("parent"), before);
  // An unknown parent is a different error.
  await assert.rejects(
    w.sessions.fork("nobody", config, { id: "kid" }),
    /^Error: session not found: nobody$/,
  );
  // A parent in the catalog with an empty journal has no event to fork at.
  await w.storage.sessions.putSession({
    id: "empty",
    configId: config.id,
    createdAt: NOW,
  });
  await assert.rejects(
    w.sessions.fork("empty", config, { id: "kid" }),
    /^Error: fork event not found in empty$/,
  );
});

// ---------------------------------------------------------------------------
// A fork inside a tool call
// ---------------------------------------------------------------------------

test("a child forked from inside a tool executor inherits a transcript providers accept", async () => {
  const w = await world();
  const outcome = await w.run([
    { text: "delegating", toolCalls: [{ id: "spawn-1", name: "spawn" }] },
    "delegated",
  ]);
  assert.deepEqual(outcome, { status: "completed", turns: 2 });
  const child = w.children[0]!;
  // The default fork point is mid-turn: the spawn call's own action.started.
  const parentEvents = await w.storage.journal.read("parent");
  const fork = parentEvents.find((event) => event.id === child.forkEventId)!;
  assert.equal(fork.type, "action.started");

  // The child does not inherit the assistant message whose call was still
  // running when it was forked: a call with no result is not a transcript.
  const inherited = await w.sessions.project(child.id);
  assert.deepEqual(w.texts(inherited.messages), [
    "user:the task",
    "user:child task from spawn-1",
  ]);
  assertEncodable(inherited.messages);

  // The child runs on that context.
  const model = scriptedModel(["child done"], { runtime: w.runtime });
  assert.deepEqual(
    await runAgentLoop({
      sessionId: child.id,
      config,
      journal: w.storage.journal,
      model,
      actions: { execute: async () => assert.fail("no action") },
      runtime: w.runtime,
      project: () => w.sessions.project(child.id),
    }),
    { status: "completed", turns: 1 },
  );
  assert.deepEqual(w.texts(model.seen[0]!), [
    "user:the task",
    "user:child task from spawn-1",
  ]);

  // The parent's own view is untouched: it has the call and its result.
  assert.deepEqual(await w.seenBy("parent"), [
    "user:the task",
    "assistant:delegating+call(spawn-1)",
    "tool:result(spawn-1)",
    "assistant:delegated",
  ]);
});

test("a spawn among parallel calls leaves the whole unanswered turn out of the child", async () => {
  const w = await world();
  await w.run([
    // An earlier, finished tool turn is inherited whole.
    { toolCalls: [{ id: "look-0", name: "lookup" }] },
    {
      text: "three at once",
      toolCalls: [
        { id: "look-1", name: "lookup" },
        { id: "spawn-1", name: "spawn" },
        { id: "look-2", name: "lookup" },
      ],
    },
    "done",
  ]);
  const child = w.children[0]!;
  const inherited = (await w.sessions.project(child.id)).messages;
  assert.deepEqual(w.texts(inherited), [
    "user:the task",
    "assistant:call(look-0)",
    "tool:result(look-0)",
    "user:child task from spawn-1",
  ]);
  assertEncodable(inherited);
});

test("results of sibling calls already journaled are left out with their turn", async () => {
  // After a crash the loop runs the calls of the interrupted turn one by
  // one, journaling each result before the next call starts. A spawn that
  // runs second is then forked after its sibling's result.
  const w = await world();
  await w.storage.journal.append(
    "parent",
    messageEvent(
      {
        id: "assistant-crashed",
        role: "assistant",
        createdAt: NOW,
        content: [
          { type: "tool_call", id: "look-1", name: "lookup", input: {} },
          { type: "tool_call", id: "spawn-1", name: "spawn", input: {} },
        ],
      },
      "turn-crashed",
    ),
  );
  assert.deepEqual(await w.run(["done"]), { status: "completed", turns: 1 });
  const child = w.children[0]!;
  const parentEvents = await w.storage.journal.read("parent");
  const forkIndex = parentEvents.findIndex(
    (event) => event.id === child.forkEventId,
  );
  // The sibling's result is in the inherited range.
  assert.ok(
    parentEvents
      .slice(0, forkIndex)
      .some(
        (event) =>
          event.type === "message.appended" &&
          (event.data as { message: { role: string } }).message.role === "tool",
      ),
  );
  const inherited = (await w.sessions.project(child.id)).messages;
  assert.deepEqual(w.texts(inherited), [
    "user:the task",
    "user:child task from spawn-1",
  ]);
  assertEncodable(inherited);
});

test("a fork after the turn has settled inherits the turn whole", async () => {
  const w = await world();
  await w.run([
    { text: "delegating", toolCalls: [{ id: "spawn-1", name: "spawn" }] },
    "delegated",
  ]);
  const late = await w.sessions.fork("parent", config, { id: "late" });
  assert.deepEqual(await w.seenBy(late.id), [
    "user:the task",
    "assistant:delegating+call(spawn-1)",
    "tool:result(spawn-1)",
    "assistant:delegated",
  ]);
  // And an explicit fork point between a call and its result is treated
  // like the default one inside the executor.
  const events = await w.storage.journal.read("parent");
  const issuing = events.find(
    (event) =>
      event.type === "message.appended" &&
      (event.data as { message: { role: string } }).message.role ===
        "assistant",
  )!;
  await w.sessions.fork("parent", config, {
    id: "between",
    atEventId: issuing.id,
    linkInParent: false,
  });
  assert.deepEqual(await w.seenBy("between"), ["user:the task"]);
});

test("a held call is inherited with its placeholder, and a grandchild inherits what its parent did", async () => {
  const w = await world();
  const held = await w.run(
    [{ toolCalls: [{ id: "look-1", name: "lookup" }] }],
    {
      authorizeAction: async () => ({ decision: "ask", reason: "wait" }),
    },
  );
  assert.equal(held.status, "checkpointed");
  // The placeholder is the call's result for now, so the pair is whole.
  const waiting = await w.sessions.fork("parent", config, { id: "waiting" });
  const inherited = (await w.sessions.project(waiting.id)).messages;
  assert.deepEqual(w.texts(inherited), [
    "user:the task",
    "assistant:call(look-1)",
    "tool:result(look-1)",
  ]);
  assertEncodable(inherited);

  // A child forked mid-turn, and a child of that child.
  const w2 = await world();
  await w2.run([{ toolCalls: [{ id: "spawn-1", name: "spawn" }] }, "done"]);
  const child = w2.children[0]!;
  const grandchild = await w2.sessions.fork(child.id, config, { id: "grand" });
  assert.deepEqual(await w2.seenBy(grandchild.id), [
    "user:the task",
    "user:child task from spawn-1",
  ]);
});

test("omitUnansweredToolCalls drops a message with an open call and that message's results", () => {
  const message = (
    id: string,
    role: CanonicalMessage["role"],
    content: CanonicalMessage["content"],
  ): CanonicalMessage => ({ id, role, createdAt: NOW, content });
  const call = (id: string): ContentBlock => ({
    type: "tool_call",
    id,
    name: "lookup",
    input: {},
  });
  const result = (toolCallId: string): ContentBlock => ({
    type: "tool_result",
    toolCallId,
    content: [{ type: "text", text: "ok" }],
    isError: false,
  });
  const user = message("u1", "user", [{ type: "text", text: "hi" }]);
  const answered = message("a1", "assistant", [call("call_0")]);
  const answer = message("t1", "tool", [result("call_0")]);
  // The same id again, as providers reuse them: this one is half answered.
  const open = message("a2", "assistant", [
    { type: "text", text: "two more" },
    call("call_0"),
    call("call_1"),
  ]);
  const partial = message("t2", "tool", [result("call_0")]);
  const later = message("u2", "user", [{ type: "text", text: "later" }]);

  const whole = [user, answered, answer];
  assert.deepEqual(omitUnansweredToolCalls(whole), whole);
  assert.notEqual(omitUnansweredToolCalls(whole), whole);
  assert.deepEqual(omitUnansweredToolCalls([]), []);

  const input = [user, answered, answer, open, partial, later];
  const snapshot = JSON.stringify(input);
  const output = omitUnansweredToolCalls(input);
  // The first use of the id keeps its result; the open message goes, with
  // the one result it did get; what follows stays.
  assert.deepEqual(output, [user, answered, answer, later]);
  assert.equal(output[1], answered);
  assert.equal(JSON.stringify(input), snapshot);

  // A tool message that answers two messages keeps the part that stands.
  const mixed = message("t3", "tool", [result("call_0"), result("call_9")]);
  const kept = message("a3", "assistant", [call("call_9")]);
  assert.deepEqual(omitUnansweredToolCalls([kept, open, mixed]), [
    kept,
    { ...mixed, content: [result("call_9")] },
  ]);
  // A result with no call before it is not this function's business.
  const orphan = message("t4", "tool", [result("nowhere")]);
  assert.deepEqual(omitUnansweredToolCalls([user, orphan]), [user, orphan]);
});
