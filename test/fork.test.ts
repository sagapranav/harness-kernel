import assert from "node:assert/strict";
import test from "node:test";
import {
  SessionManager,
  compactionBoundaryError,
  compactionEvent,
  createMemoryStorage,
  inspectActionState,
  messageEvent,
  omitUnansweredToolCalls,
  projectContext,
  projectToolCalls,
  runAgentLoop,
  toAnthropicInput,
  toAtifTrajectory,
  toOpenAIChatInput,
  toOpenAIInput,
  userMessage,
  type ActionExecutor,
  type AgentLoopOptions,
  type ArtifactRef,
  type CanonicalMessage,
  type ContentBlock,
  type ImmutableRunConfig,
  type SessionDescriptor,
} from "../src/index.js";
import {
  fixedRuntime,
  scriptedModel,
  type ScriptedReplyInput,
} from "../src/testing.js";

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
  await storage.journal.append(parent.id, userMessage("the task", { runtime }));
  const children: SessionDescriptor[] = [];
  const settings: {
    /** The child gets its task as the result of the call that spawned it. */
    answerInChild: boolean;
    /** Evidence a call's receipt carries, by call id. */
    evidence: Record<string, ArtifactRef[]>;
  } = { answerInChild: false, evidence: {} };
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
          settings.answerInChild
            ? messageEvent({
                id: runtime.createId("msg"),
                role: "tool",
                createdAt: runtime.nowIso(),
                content: [
                  {
                    type: "tool_result",
                    toolCallId: invocation.call.id,
                    isError: false,
                    content: [{ type: "text", text: "you are the child" }],
                  },
                ],
              })
            : userMessage(`child task from ${invocation.call.id}`, { runtime }),
        );
      }
      return {
        invocationId: invocation.invocationId,
        status: "succeeded",
        content: [{ type: "text", text: `ran ${invocation.call.id}` }],
        ...(settings.evidence[invocation.call.id] === undefined
          ? {}
          : { evidenceRefs: settings.evidence[invocation.call.id] }),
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
  /** What 0.3.1 projected for a child of a root session, computed as it did. */
  const projectedBefore = async (child: SessionDescriptor) => {
    const parentEvents = await storage.journal.read(child.parentSessionId!);
    const fork = parentEvents.findIndex(
      (event) => event.id === child.forkEventId,
    );
    const inherited = projectContext(
      child.parentSessionId!,
      parentEvents.slice(0, fork + 1),
    );
    return projectContext(child.id, await storage.journal.read(child.id), {
      inheritedMessages: inherited.messages,
      inheritedEvidenceRefs: inherited.evidenceRefs,
    });
  };
  return {
    runtime,
    storage,
    sessions,
    parent,
    children,
    settings,
    run,
    seenBy,
    texts,
    projectedBefore,
  };
}

/**
 * The transcript is one a provider accepts: every tool call is followed by
 * exactly one result, and every result follows its call. The encoders do not
 * check pairing, so this does.
 */
function assertEncodable(messages: CanonicalMessage[]) {
  toAnthropicInput(messages);
  toOpenAIInput(messages);
  toOpenAIChatInput(messages);
  const open = new Set<string>();
  for (const message of messages) {
    for (const block of message.content) {
      if (block.type === "tool_call") {
        assert.ok(!open.has(block.id), `call ${block.id} issued twice`);
        open.add(block.id);
      }
      if (block.type === "tool_result") {
        assert.ok(
          open.has(block.toolCallId),
          `result of ${block.toolCallId} has no call before it`,
        );
        open.delete(block.toolCallId);
      }
    }
  }
  assert.deepEqual([...open], [], "calls with no result");
}

test("the transcript check fails on a call without a result and on a result without a call", () => {
  const message = (
    role: CanonicalMessage["role"],
    content: ContentBlock[],
  ): CanonicalMessage => ({ id: role, role, createdAt: NOW, content });
  const call: ContentBlock = {
    type: "tool_call",
    id: "c1",
    name: "lookup",
    input: {},
  };
  const result: ContentBlock = {
    type: "tool_result",
    toolCallId: "c1",
    isError: false,
    content: [],
  };
  assertEncodable([message("assistant", [call]), message("tool", [result])]);
  assert.throws(
    () => assertEncodable([message("assistant", [call])]),
    /calls with no result/,
  );
  assert.throws(
    () => assertEncodable([message("tool", [result])]),
    /result of c1 has no call before it/,
  );
});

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
  await w.storage.journal.append(
    "parent",
    userMessage("later", { runtime: w.runtime }),
  );
  assert.deepEqual(await w.seenBy("kid"), [
    "user:the task",
    "assistant:first answer",
  ]);
  await w.storage.journal.append(
    "kid",
    userMessage("own", { runtime: w.runtime }),
  );
  assert.deepEqual(await w.seenBy("kid"), [
    "user:the task",
    "assistant:first answer",
    "user:own",
  ]);
});

test("fork accepts any event of the parent as atEventId", async () => {
  const w = await world();
  await w.run([{ toolCalls: [{ id: "c1", name: "lookup" }] }, "the answer"]);
  await w.storage.journal.append(
    "parent",
    userMessage("more", { runtime: w.runtime }),
  );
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
  // The projection says what it left out.
  assert.deepEqual(inherited.omittedMessageIds, [
    (await w.sessions.project("parent")).messages[1]!.id,
  ]);
  assert.equal("trimmedMessageIds" in inherited, false);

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

// ---------------------------------------------------------------------------
// A child that answers the inherited call itself
// ---------------------------------------------------------------------------

test("a child that answers the inherited call itself projects as it did in 0.3.1", async () => {
  // docs/EXPORT.md, "A child's own result for an inherited call": the host
  // hands the child its task as the result of the call that spawned it.
  const w = await world();
  w.settings.answerInChild = true;
  await w.run([
    { text: "delegating", toolCalls: [{ id: "spawn-1", name: "spawn" }] },
    "delegated",
  ]);
  const child = w.children[0]!;
  const projection = await w.sessions.project(child.id);
  assert.deepEqual(w.texts(projection.messages), [
    "user:the task",
    "assistant:delegating+call(spawn-1)",
    "tool:result(spawn-1)",
  ]);
  assertEncodable(projection.messages);
  // Nothing was left out, nothing says so, and the whole projection is the
  // one 0.3.1 computed.
  assert.deepEqual(projection, await w.projectedBefore(child));
  assert.equal("omittedMessageIds" in projection, false);
  assert.equal("trimmedMessageIds" in projection, false);
  assert.deepEqual(w.texts(await w.sessions.inheritedMessages(child.id)), [
    "user:the task",
    "assistant:delegating+call(spawn-1)",
  ]);

  // The child's model is called with the pair.
  const model = scriptedModel(["child done"], { runtime: w.runtime });
  await runAgentLoop({
    sessionId: child.id,
    config,
    journal: w.storage.journal,
    model,
    actions: { execute: async () => assert.fail("no action") },
    runtime: w.runtime,
    project: () => w.sessions.project(child.id),
  });
  assert.deepEqual(w.texts(model.seen[0]!), [
    "user:the task",
    "assistant:delegating+call(spawn-1)",
    "tool:result(spawn-1)",
  ]);
});

test("a child that answers its spawn call while sibling calls are open is shown the message without them", async () => {
  const w = await world();
  w.settings.answerInChild = true;
  await w.run([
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
  const projection = await w.sessions.project(child.id);
  // The spawn call keeps the result the child gave it. Its siblings were
  // still running in the parent, so the child is not shown them: neither a
  // call without a result nor a result without its call.
  assert.deepEqual(w.texts(projection.messages), [
    "user:the task",
    "assistant:three at once+call(spawn-1)",
    "tool:result(spawn-1)",
  ]);
  assertEncodable(projection.messages);
  const issuing = (await w.sessions.project("parent")).messages[1]!;
  assert.deepEqual(projection.trimmedMessageIds, [issuing.id]);
  assert.equal("omittedMessageIds" in projection, false);
  // The parent's message is untouched; the child holds a copy.
  assert.equal(issuing.content.length, 4);
  assert.deepEqual(w.texts(await w.sessions.inheritedMessages(child.id)), [
    "user:the task",
    "assistant:three at once+call(spawn-1)",
  ]);
});

test("a child that answers its spawn call keeps the sibling results the parent already had", async () => {
  // Crash repair runs the calls of an interrupted turn one by one, so the
  // spawn is forked after its first sibling's result and before the last
  // sibling started.
  const w = await world();
  w.settings.answerInChild = true;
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
          { type: "tool_call", id: "look-2", name: "lookup", input: {} },
        ],
      },
      "turn-crashed",
    ),
  );
  await w.run(["done"]);
  const child = w.children[0]!;
  const projection = await w.sessions.project(child.id);
  assert.deepEqual(w.texts(projection.messages), [
    "user:the task",
    "assistant:call(look-1)+call(spawn-1)",
    "tool:result(look-1)",
    "tool:result(spawn-1)",
  ]);
  assertEncodable(projection.messages);
  assert.deepEqual(projection.trimmedMessageIds, ["assistant-crashed"]);

  // With every sibling answered before the fork nothing is trimmed, and
  // the projection is 0.3.1's.
  const v = await world();
  v.settings.answerInChild = true;
  await v.storage.journal.append(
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
  await v.run(["done"]);
  const whole = await v.sessions.project(v.children[0]!.id);
  assert.deepEqual(v.texts(whole.messages), [
    "user:the task",
    "assistant:call(look-1)+call(spawn-1)",
    "tool:result(look-1)",
    "tool:result(spawn-1)",
  ]);
  assert.deepEqual(whole, await v.projectedBefore(v.children[0]!));
});

test("a spawn that was held and then allowed does not leave its placeholder in the child", async () => {
  for (const answerInChild of [false, true]) {
    const w = await world();
    w.settings.answerInChild = answerInChild;
    let decision: "ask" | "allow" = "ask";
    const authorizeAction: AgentLoopOptions["authorizeAction"] = async () =>
      decision === "ask"
        ? { decision, reason: "a human decides" }
        : { decision };
    const held = await w.run(
      [{ text: "delegating", toolCalls: [{ id: "spawn-1", name: "spawn" }] }],
      { authorizeAction },
    );
    assert.equal(held.status, "checkpointed");
    decision = "allow";
    await w.run(["delegated"], { authorizeAction });
    const child = w.children[0]!;
    // When the child was forked the parent's context still held the
    // placeholder, and the call had started.
    const parentEvents = await w.storage.journal.read("parent");
    const fork = parentEvents.findIndex(
      (event) => event.id === child.forkEventId,
    );
    assert.equal(parentEvents[fork]!.type, "action.started");
    const placeholder = projectContext(
      "parent",
      parentEvents.slice(0, fork + 1),
    ).messages.at(-1)!;
    assert.equal(placeholder.metadata?.status, "awaiting_authorization");

    const projection = await w.sessions.project(child.id);
    assertEncodable(projection.messages);
    if (answerInChild) {
      // The child's own result takes the placeholder's place, as in 0.3.1.
      assert.deepEqual(w.texts(projection.messages), [
        "user:the task",
        "assistant:delegating+call(spawn-1)",
        "tool:result(spawn-1)",
      ]);
      assert.equal(projection.messages[2]!.metadata?.status, undefined);
      assert.deepEqual(projection, await w.projectedBefore(child));
    } else {
      // A started call is running, not held: the placeholder is no result.
      assert.deepEqual(w.texts(projection.messages), [
        "user:the task",
        "user:child task from spawn-1",
      ]);
      assert.deepEqual(projection.omittedMessageIds, [
        projectContext("parent", parentEvents.slice(0, fork + 1)).messages[1]!
          .id,
        placeholder.id,
      ]);
    }
  }
});

test("evidence refs of the messages left out are not inherited", async () => {
  const w = await world();
  const put = (text: string, name: string) =>
    w.storage.artifacts.put(text, { mediaType: "text/plain", name });
  const early = await put("read in a finished turn", "early.txt");
  const late = await put("read in the unanswered turn", "late.txt");
  // The unanswered turn read the early file again and a new one.
  w.settings.evidence = { "look-0": [early], "look-1": [early, late] };
  await w.run([
    { toolCalls: [{ id: "look-0", name: "lookup" }] },
    {
      toolCalls: [
        { id: "look-1", name: "lookup" },
        { id: "spawn-1", name: "spawn" },
      ],
    },
    "done",
  ]);
  const events = await w.storage.journal.read("parent");
  const siblingResult = events.find(
    (event) =>
      event.type === "message.appended" &&
      (event.data as { message: CanonicalMessage }).message.content.some(
        (block) =>
          block.type === "tool_result" && block.toolCallId === "look-1",
      ),
  )!;
  const child = await w.sessions.fork("parent", config, {
    id: "at-sibling-result",
    atEventId: siblingResult.id,
    linkInParent: false,
  });
  const projection = await w.sessions.project(child.id);
  assert.deepEqual(w.texts(projection.messages), [
    "user:the task",
    "assistant:call(look-0)",
    "tool:result(look-0)",
  ]);
  // The ref the finished turn carried stays; the one only the omitted
  // result carried goes with it. 0.3.1 kept both.
  assert.deepEqual(
    projection.evidenceRefs.map((ref) => ref.name),
    ["early.txt"],
  );
  assert.deepEqual(
    (await w.projectedBefore(child)).evidenceRefs.map((ref) => ref.name),
    ["early.txt", "late.txt"],
  );
  const before = (await w.projectedBefore(child)).messages;
  assert.deepEqual(projection.omittedMessageIds, [
    before[3]!.id,
    before[4]!.id,
  ]);
  // Reading does not change the journal the refs came from.
  assert.deepEqual(await w.storage.journal.read("parent"), events);
});

test("a call is judged against the session that projects, not against its ancestors", async () => {
  const w = await world();
  await w.run([
    { text: "delegating", toolCalls: [{ id: "spawn-1", name: "spawn" }] },
    "delegated",
  ]);
  const child = w.children[0]!;
  const early = await w.sessions.fork(child.id, config, { id: "grand-early" });
  // The child answers the call that spawned it only now.
  await w.storage.journal.append(
    child.id,
    messageEvent({
      id: "late-answer",
      role: "tool",
      createdAt: NOW,
      content: [
        {
          type: "tool_result",
          toolCallId: "spawn-1",
          isError: false,
          content: [{ type: "text", text: "answered later" }],
        },
      ],
    }),
  );
  const late = await w.sessions.fork(child.id, config, { id: "grand-late" });
  // The child, and a grandchild forked after the answer, see the pair. The
  // result follows the user message because that is where it was appended.
  const withPair = [
    "user:the task",
    "assistant:delegating+call(spawn-1)",
    "user:child task from spawn-1",
    "tool:result(spawn-1)",
  ];
  assert.deepEqual(await w.seenBy(child.id), withPair);
  assert.deepEqual(await w.seenBy(late.id), withPair);
  // A grandchild forked before it inherits no answer, so no call either.
  const earlier = await w.sessions.project(early.id);
  assert.deepEqual(w.texts(earlier.messages), [
    "user:the task",
    "user:child task from spawn-1",
  ]);
  assertEncodable(earlier.messages);
  assert.equal(earlier.omittedMessageIds?.length, 1);
  // A grandchild that answers the root's call itself is shown the pair.
  await w.storage.journal.append(
    early.id,
    messageEvent({
      id: "grand-answer",
      role: "tool",
      createdAt: NOW,
      content: [
        {
          type: "tool_result",
          toolCallId: "spawn-1",
          isError: false,
          content: [{ type: "text", text: "answered by the grandchild" }],
        },
      ],
    }),
  );
  assert.deepEqual(await w.seenBy(early.id), withPair);
});

test("a session forked from a worker inherits what the worker's model was shown", async () => {
  const w = await world();
  w.settings.answerInChild = true;
  // The manager delegates twice in one turn; each worker is forked inside
  // its call and is handed its task as the result of that call.
  await w.run([
    {
      text: "delegating",
      toolCalls: [
        { id: "spawn-a", name: "spawn" },
        { id: "spawn-b", name: "spawn" },
      ],
    },
    "manager done",
  ]);
  const worker = w.children.find(({ id }) => id === "child-of-spawn-a")!;
  await w.run([{ toolCalls: [{ id: "look-1", name: "lookup" }] }, "answer"], {
    sessionId: worker.id,
    project: () => w.sessions.project(worker.id),
  });
  // A reviewer is forked from the worker once the worker has finished.
  const reviewer = await w.sessions.fork(worker.id, config, {
    id: "reviewer",
    linkInParent: false,
  });
  await w.storage.journal.append(
    reviewer.id,
    userMessage("review the worker", { runtime: w.runtime }),
  );

  const shownToWorker = await w.sessions.project(worker.id);
  assert.deepEqual(w.texts(shownToWorker.messages), [
    "user:the task",
    "assistant:delegating+call(spawn-a)",
    "tool:result(spawn-a)",
    "assistant:call(look-1)",
    "tool:result(look-1)",
    "assistant:answer",
  ]);
  // The reviewer starts from exactly that: the delegating turn as the
  // worker saw it, the worker's task, and the worker's own turns.
  const shownToReviewer = await w.sessions.project(reviewer.id);
  assert.deepEqual(shownToReviewer.messages.slice(0, -1), [
    ...shownToWorker.messages,
  ]);
  assert.deepEqual(w.texts(shownToReviewer.messages.slice(-1)), [
    "user:review the worker",
  ]);
  assertEncodable(shownToReviewer.messages);
  // What was left out is named against the whole lineage: the delegating
  // message is a copy without the sibling call, for both.
  assert.equal(shownToReviewer.omittedMessageIds, undefined);
  assert.deepEqual(
    shownToReviewer.trimmedMessageIds,
    shownToWorker.trimmedMessageIds,
  );
  assert.equal(shownToReviewer.trimmedMessageIds?.length, 1);
  assert.deepEqual(
    await w.sessions.inheritedMessages(reviewer.id),
    shownToWorker.messages,
  );
});

test("three levels: every session below inherits each answer an ancestor wrote in its own journal", async () => {
  const w = await world();
  w.settings.answerInChild = true;
  await w.run([
    {
      text: "delegating",
      toolCalls: [
        { id: "spawn-a", name: "spawn" },
        { id: "spawn-b", name: "spawn" },
      ],
    },
    "manager done",
  ]);
  const worker = w.children.find(({ id }) => id === "child-of-spawn-a")!;
  // The worker delegates in turn, beside a call that is still running when
  // its own child is forked.
  await w.run(
    [
      {
        text: "sub-delegating",
        toolCalls: [
          { id: "spawn-c", name: "spawn" },
          { id: "look-2", name: "lookup" },
        ],
      },
      "worker done",
    ],
    { sessionId: worker.id, project: () => w.sessions.project(worker.id) },
  );
  const sub = w.children.find(({ id }) => id === "child-of-spawn-c")!;
  assert.equal(sub.parentSessionId, worker.id);
  await w.run(["sub answer"], {
    sessionId: sub.id,
    project: () => w.sessions.project(sub.id),
  });
  const reviewer = await w.sessions.fork(sub.id, config, {
    id: "reviewer",
    linkInParent: false,
  });
  await w.storage.journal.append(
    reviewer.id,
    userMessage("review", { runtime: w.runtime }),
  );

  const shownToSub = await w.sessions.project(sub.id);
  assert.deepEqual(w.texts(shownToSub.messages), [
    "user:the task",
    "assistant:delegating+call(spawn-a)",
    "tool:result(spawn-a)",
    "assistant:sub-delegating+call(spawn-c)",
    "tool:result(spawn-c)",
    "assistant:sub answer",
  ]);
  assertEncodable(shownToSub.messages);
  assert.equal(shownToSub.trimmedMessageIds?.length, 2);
  const shownToReviewer = await w.sessions.project(reviewer.id);
  assert.deepEqual(shownToReviewer.messages.slice(0, -1), [
    ...shownToSub.messages,
  ]);
  assert.deepEqual(
    shownToReviewer.trimmedMessageIds,
    shownToSub.trimmedMessageIds,
  );
  assertEncodable(shownToReviewer.messages);
  // The worker itself, whose turn has settled, sees its own turn whole.
  assert.deepEqual(await w.seenBy(worker.id), [
    "user:the task",
    "assistant:delegating+call(spawn-a)",
    "tool:result(spawn-a)",
    "assistant:sub-delegating+call(spawn-c)+call(look-2)",
    "tool:result(spawn-c)",
    "tool:result(look-2)",
    "assistant:worker done",
  ]);
});

test("inheritedMessages() is the inherited part of project(), also when the session's answer replaces a placeholder", async () => {
  const w = await world();
  const held = await w.run(
    [
      {
        toolCalls: [
          { id: "look-1", name: "lookup" },
          { id: "look-2", name: "lookup" },
        ],
      },
    ],
    {
      authorizeAction: async (invocation) =>
        invocation.call.id === "look-1"
          ? { decision: "ask", reason: "wait" }
          : { decision: "allow" },
    },
  );
  assert.equal(held.status, "checkpointed");
  const child = await w.sessions.fork("parent", config, { id: "answers" });
  await w.storage.journal.append(
    child.id,
    messageEvent({
      id: "own-answer",
      role: "tool",
      createdAt: NOW,
      content: [
        {
          type: "tool_result",
          toolCallId: "look-1",
          isError: false,
          content: [{ type: "text", text: "the child's answer" }],
        },
      ],
    }),
  );
  // The child's answer stands where the placeholder stood, ahead of the
  // sibling's result, so the inherited part is not a prefix.
  const shown = (await w.sessions.project(child.id)).messages;
  assert.deepEqual(
    shown.map(({ id, metadata }) => [id === "own-answer", metadata?.status]),
    [
      [false, undefined],
      [false, undefined],
      [true, undefined],
      [false, "succeeded"],
    ],
  );
  assertEncodable(shown);
  const inherited = await w.sessions.inheritedMessages(child.id);
  assert.deepEqual(
    inherited,
    shown.filter(({ id }) => id !== "own-answer"),
  );
  assert.ok(
    inherited.every(
      ({ metadata }) => metadata?.status !== "awaiting_authorization",
    ),
  );
});

test("seeded fork trees: no call without a result, and inheritedMessages() is project() without the session's own", async () => {
  let checkedChildren = 0;
  let grandchildren = 0;
  let trimmedCopies = 0;
  for (let seed = 1; seed <= 150; seed += 1) {
    // A small deterministic generator (mulberry32).
    let state = seed;
    const rand = () => {
      state = (state + 0x6d2b79f5) | 0;
      let t = Math.imul(state ^ (state >>> 15), 1 | state);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const pick = <T>(items: T[]): T =>
      items[Math.floor(rand() * items.length)]!;
    const runtime = fixedRuntime();
    const storage = createMemoryStorage(runtime);
    const sessions = new SessionManager(
      storage.journal,
      storage.sessions,
      runtime,
    );
    const journal = storage.journal;
    await sessions.create(config, { id: "root" });
    const say = (
      role: CanonicalMessage["role"],
      content: ContentBlock[],
      metadata?: CanonicalMessage["metadata"],
    ) =>
      messageEvent({
        id: runtime.createId("msg"),
        role,
        createdAt: NOW,
        content,
        ...(metadata === undefined ? {} : { metadata }),
      });
    const result = (toolCallId: string): ContentBlock => ({
      type: "tool_result",
      toolCallId,
      isError: false,
      content: [{ type: "text", text: "ok" }],
    });
    const reasoning: ContentBlock = { type: "reasoning", text: "thinking" };
    const all = ["root"];
    const depth = new Map([["root", 0]]);
    // Per session, the calls of its open turn: open, held or started.
    const turns = new Map<string, Array<{ id: string; state: string }>>();
    const openTurn = async (sessionId: string) => {
      const ids = ["call_0", "call_1", "call_2"].slice(
        0,
        1 + Math.floor(rand() * 3),
      );
      const content: ContentBlock[] = [];
      if (rand() < 0.3) content.push(reasoning);
      if (rand() < 0.5) content.push({ type: "text", text: "doing" });
      for (const id of ids) {
        content.push({ type: "tool_call", id, name: "lookup", input: {} });
        if (rand() < 0.2) content.push(reasoning);
      }
      await journal.append(sessionId, say("assistant", content));
      turns.set(
        sessionId,
        ids.map((id) => ({ id, state: "open" })),
      );
    };
    const stepTurn = async (sessionId: string) => {
      const calls = turns.get(sessionId)!;
      const call = pick(calls.filter(({ state }) => state !== "done"));
      const roll = rand();
      if (call.state === "open" && roll < 0.2) {
        await journal.append(
          sessionId,
          say("tool", [result(call.id)], { status: "awaiting_authorization" }),
        );
        call.state = "held";
      } else if (call.state !== "started" && roll < 0.55) {
        await journal.append(sessionId, {
          category: "trace",
          type: "action.started",
          data: {
            invocation: {
              invocationId: runtime.createId("invocation"),
              sessionId,
              turnId: "",
              call: {
                type: "tool_call",
                id: call.id,
                name: "lookup",
                input: {},
              },
              idempotencyKey: `${sessionId}:${call.id}`,
            },
          },
        });
        call.state = "started";
      } else {
        await journal.append(
          sessionId,
          say("tool", [result(call.id)], { status: "succeeded" }),
        );
        call.state = "done";
      }
      if (calls.every(({ state }) => state === "done")) turns.delete(sessionId);
    };
    const fork = async (sessionId: string) => {
      if (all.length >= 6) return;
      const events = await journal.read(sessionId);
      const at = rand() < 0.6 ? events.at(-1)! : pick(events);
      const id = `s${all.length}`;
      await sessions.fork(sessionId, config, {
        id,
        atEventId: at.id,
        linkInParent: false,
      });
      all.push(id);
      depth.set(id, depth.get(sessionId)! + 1);
      // The child answers some of the calls that are open in what it
      // inherits, as a worker handed its task does.
      const inherited = (await sessions.project(sessionId)).messages;
      const last = [...inherited]
        .reverse()
        .find(({ role }) => role === "assistant");
      const open =
        at.id === events.at(-1)!.id && turns.has(sessionId)
          ? (last?.content ?? []).flatMap((block) =>
              block.type === "tool_call" &&
              turns
                .get(sessionId)!
                .some(
                  ({ id: callId, state }) =>
                    callId === block.id && state !== "done",
                )
                ? [block.id]
                : [],
            )
          : [];
      for (const callId of open) {
        if (rand() < 0.5)
          await journal.append(id, say("tool", [result(callId)]));
      }
      if (rand() < 0.6) {
        await journal.append(id, userMessage("child task", { runtime }));
      }
    };
    const steps = 10 + Math.floor(rand() * 25);
    for (let step = 0; step < steps; step += 1) {
      const sessionId = pick(all);
      const roll = rand();
      if (turns.has(sessionId)) {
        if (roll < 0.75) await stepTurn(sessionId);
        else await fork(sessionId);
      } else if (roll < 0.25) {
        await journal.append(sessionId, userMessage("u", { runtime }));
      } else if (roll < 0.75) await openTurn(sessionId);
      else await fork(sessionId);
    }
    for (const [sessionId, calls] of turns) {
      for (const call of calls) {
        if (call.state === "done") continue;
        await journal.append(
          sessionId,
          say("tool", [result(call.id)], { status: "succeeded" }),
        );
      }
    }

    for (const sessionId of all) {
      const events = await journal.read(sessionId);
      const projection = await sessions.project(sessionId);
      const label = `seed ${seed} ${sessionId}`;
      if (sessionId === "root") {
        assert.deepEqual(projection, projectContext("root", events), label);
        assert.deepEqual(await sessions.inheritedMessages("root"), []);
        continue;
      }
      checkedChildren += 1;
      if (depth.get(sessionId)! > 1) grandchildren += 1;
      // A provider accepts it: no call without a result, no result
      // without its call.
      assertEncodable(projection.messages);
      const own = new Set(
        events.flatMap((event) => {
          const message = (event.data as { message?: CanonicalMessage })
            .message;
          return event.affectsContext && message !== undefined
            ? [message.id]
            : [];
        }),
      );
      assert.deepEqual(
        await sessions.inheritedMessages(sessionId),
        projection.messages.filter(({ id }) => !own.has(id)),
        label,
      );
      for (const id of projection.trimmedMessageIds ?? []) {
        const copy = projection.messages.find((message) => message.id === id)!;
        trimmedCopies += 1;
        assert.notEqual(copy.content.at(-1)?.type, "reasoning", label);
      }
    }
  }
  // The generator reaches the shapes the assertions are about.
  assert.ok(checkedChildren > 300, `children: ${checkedChildren}`);
  assert.ok(grandchildren > 100, `grandchildren: ${grandchildren}`);
  assert.ok(trimmedCopies > 20, `trimmed copies: ${trimmedCopies}`);
});

// A provider that numbers its calls per response reuses ids, so a child's own
// first call can carry the id of the inherited call the child answered.

test("a held call that reuses the id of an inherited call the child answered runs once it is approved", async () => {
  const w = await world();
  w.settings.answerInChild = true;
  await w.run([{ toolCalls: [{ id: "call_0", name: "spawn" }] }, "delegated"]);
  const child = w.children[0]!;
  const ran: string[] = [];
  let decision: "ask" | "allow" = "ask";
  const asked: string[] = [];
  const childRun = (script: ScriptedReplyInput[]) =>
    w.run(script, {
      sessionId: child.id,
      project: () => w.sessions.project(child.id),
      authorizeAction: async () => {
        asked.push(decision);
        return decision === "ask"
          ? { decision: "ask", reason: "a human decides" }
          : { decision: "allow" };
      },
      actions: {
        async execute(invocation) {
          ran.push(invocation.call.id);
          return {
            invocationId: invocation.invocationId,
            status: "succeeded",
            content: [{ type: "text", text: "the real result" }],
          };
        },
      },
    });
  const held = await childRun([
    { toolCalls: [{ id: "call_0", name: "lookup" }] },
  ]);
  assert.equal(held.status, "checkpointed");
  // The child's answer to the inherited call is not this call's result.
  const state = inspectActionState(await w.storage.journal.read(child.id));
  assert.deepEqual(
    state.awaitingAuthorization.map(({ call }) => call.id),
    ["call_0"],
  );
  decision = "allow";
  const resumed = await childRun(["done"]);
  assert.deepEqual(resumed, { status: "completed", turns: 1 });
  assert.deepEqual(asked, ["ask", "allow"]);
  assert.deepEqual(ran, ["call_0"]);
  const shown = (await w.sessions.project(child.id)).messages;
  assertEncodable(shown);
  assert.deepEqual(
    shown.map(({ metadata }) => metadata?.status).filter(Boolean),
    ["succeeded"],
  );
});

test("a call left unstarted that reuses the id of an inherited call the child answered is run by the next loop call", async () => {
  const w = await world();
  w.settings.answerInChild = true;
  await w.run([{ toolCalls: [{ id: "call_0", name: "spawn" }] }, "delegated"]);
  const child = w.children[0]!;
  // The child's first turn, journaled up to the assistant message: the
  // process died before the call started.
  await w.storage.journal.append(
    child.id,
    messageEvent(
      {
        id: "own-turn",
        role: "assistant",
        createdAt: NOW,
        content: [
          { type: "tool_call", id: "call_0", name: "lookup", input: {} },
        ],
      },
      "turn-own",
    ),
  );
  const events = await w.storage.journal.read(child.id);
  assert.deepEqual(
    inspectActionState(events).unstartedCalls.map(({ call }) => call.name),
    ["lookup"],
  );
  assert.deepEqual(
    projectToolCalls(events).map(({ callId, status }) => [callId, status]),
    [["call_0", "unstarted"]],
  );
  const ran: string[] = [];
  const model = scriptedModel(["done"], { runtime: w.runtime });
  const outcome = await runAgentLoop({
    sessionId: child.id,
    config,
    journal: w.storage.journal,
    model,
    runtime: w.runtime,
    project: () => w.sessions.project(child.id),
    actions: {
      async execute(invocation) {
        ran.push(invocation.call.name);
        return {
          invocationId: invocation.invocationId,
          status: "succeeded",
          content: [{ type: "text", text: "looked up" }],
        };
      },
    },
  });
  assert.deepEqual(outcome, { status: "completed", turns: 1 });
  assert.deepEqual(ran, ["lookup"]);
  // The model is called with both calls answered, each by its own result.
  assertEncodable(model.seen[0]!);
  assert.deepEqual(w.texts(model.seen[0]!).slice(-4), [
    "assistant:call(call_0)",
    "tool:result(call_0)",
    "assistant:call(call_0)",
    "tool:result(call_0)",
  ]);
});

test("a child's own compaction decides what answers an inherited call", async () => {
  for (const scope of ["local", "including_inherited"] as const) {
    const w = await world();
    w.settings.answerInChild = true;
    await w.run([
      { text: "delegating", toolCalls: [{ id: "spawn-1", name: "spawn" }] },
      "delegated",
    ]);
    const child = w.children[0]!;
    await w.storage.journal.append(
      child.id,
      userMessage("go on", { runtime: w.runtime }),
    );
    const boundary = (await w.storage.journal.read(child.id)).at(-1)!;
    await w.storage.journal.append(
      child.id,
      compactionEvent({
        summarizesThroughEventId: boundary.id,
        summary: {
          id: "summary",
          role: "user",
          createdAt: NOW,
          content: [{ type: "text", text: "SUMMARY" }],
        },
        evidenceRefs: [],
        scope,
        projectorVersion: 1,
      }),
    );
    const projection = await w.sessions.project(child.id);
    assertEncodable(projection.messages);
    if (scope === "local") {
      // The child's answer is behind the summary now, so the inherited call
      // has no result in the context and is not shown. 0.3.1 showed the
      // call with nothing after it.
      assert.deepEqual(w.texts(projection.messages), [
        "user:the task",
        "user:SUMMARY",
      ]);
      assert.equal(projection.omittedMessageIds?.length, 1);
      assert.deepEqual(w.texts((await w.projectedBefore(child)).messages), [
        "user:the task",
        "assistant:delegating+call(spawn-1)",
        "user:SUMMARY",
      ]);
    } else {
      // Nothing inherited is shown, so nothing was left out of it.
      assert.deepEqual(w.texts(projection.messages), ["user:SUMMARY"]);
      assert.deepEqual(projection, await w.projectedBefore(child));
    }
    // What the child started from does not depend on its own compaction.
    assert.deepEqual(w.texts(await w.sessions.inheritedMessages(child.id)), [
      "user:the task",
      "assistant:delegating+call(spawn-1)",
    ]);
  }
});

test("known limitation: a compaction boundary before the child's own answer to an inherited call separates the two", async () => {
  for (const scope of ["local", "including_inherited"] as const) {
    const w = await world();
    w.settings.answerInChild = true;
    await w.run([
      { text: "delegating", toolCalls: [{ id: "spawn-1", name: "spawn" }] },
      "delegated",
    ]);
    const child = w.children[0]!;
    const events = await w.storage.journal.read(child.id);
    // The child's journal: its start, then its answer to the spawn call.
    const start = events[0]!;
    assert.equal(start.type, "session.started");
    // The check reads the child's journal alone and calls the boundary safe.
    assert.equal(compactionBoundaryError(child.id, events, start.id), null);
    await w.storage.journal.append(
      child.id,
      compactionEvent({
        summarizesThroughEventId: start.id,
        summary: {
          id: "summary",
          role: "user",
          createdAt: NOW,
          content: [{ type: "text", text: "SUMMARY" }],
        },
        evidenceRefs: [],
        scope,
        projectorVersion: 1,
      }),
    );
    const projection = await w.sessions.project(child.id);
    assert.deepEqual(
      w.texts(projection.messages),
      scope === "local"
        ? // The summary stands between the inherited call and its result.
          [
            "user:the task",
            "assistant:delegating+call(spawn-1)",
            "user:SUMMARY",
            "tool:result(spawn-1)",
          ]
        : // The result is left without its call.
          ["user:SUMMARY", "tool:result(spawn-1)"],
    );
    // As 0.3.1 projected it.
    assert.deepEqual(projection, await w.projectedBefore(child));
    // A boundary at the child's own answer is safe in both scopes.
    const later = await w.sessions.fork("parent", config, {
      id: `later-${scope}`,
      atEventId: child.forkEventId!,
      linkInParent: false,
    });
    const answer = await w.storage.journal.append(
      later.id,
      messageEvent({
        id: "task",
        role: "tool",
        createdAt: NOW,
        content: [
          {
            type: "tool_result",
            toolCallId: "spawn-1",
            isError: false,
            content: [{ type: "text", text: "you are the child" }],
          },
        ],
      }),
    );
    await w.storage.journal.append(
      later.id,
      compactionEvent({
        summarizesThroughEventId: answer.id,
        summary: {
          id: "summary-2",
          role: "user",
          createdAt: NOW,
          content: [{ type: "text", text: "SUMMARY" }],
        },
        evidenceRefs: [],
        scope,
        projectorVersion: 1,
      }),
    );
    const safe = (await w.sessions.project(later.id)).messages;
    assertEncodable(safe);
    assert.deepEqual(
      w.texts(safe),
      scope === "local" ? ["user:the task", "user:SUMMARY"] : ["user:SUMMARY"],
    );
  }
});

test("the ATIF export of a child copies the context its model was shown", async () => {
  for (const answerInChild of [false, true]) {
    const w = await world();
    w.settings.answerInChild = answerInChild;
    await w.run([
      { text: "delegating", toolCalls: [{ id: "spawn-1", name: "spawn" }] },
      "delegated",
    ]);
    const child = w.children[0]!;
    const model = scriptedModel(["child done"], { runtime: w.runtime });
    await runAgentLoop({
      sessionId: child.id,
      config,
      journal: w.storage.journal,
      model,
      actions: { execute: async () => assert.fail("no action") },
      runtime: w.runtime,
      project: () => w.sessions.project(child.id),
    });
    const inherited = await w.sessions.inheritedMessages(child.id);
    const trajectory = toAtifTrajectory({
      session: child,
      events: await w.storage.journal.read(child.id),
      config,
      agent: { name: "h", version: "1" },
      inherited,
    });
    const steps = trajectory.steps.map((step) => [
      step.source,
      step.is_copied_context ?? false,
      step.tool_calls?.map((call) => call.tool_call_id) ?? [],
    ]);
    if (answerInChild) {
      // The call is copied context; its result is the child's own step.
      assert.deepEqual(steps, [
        ["user", true, []],
        ["agent", true, ["spawn-1"]],
        ["system", false, []],
        ["agent", false, []],
      ]);
    } else {
      // The model never saw the delegating message, so it is not exported
      // as something the child was given.
      assert.deepEqual(steps, [
        ["user", true, []],
        ["user", false, []],
        ["agent", false, []],
      ]);
    }
    // The copied steps are exactly the inherited part of the first context.
    assert.deepEqual(
      model.seen[0]!.slice(0, inherited.length).map(({ id }) => id),
      inherited.map(({ id }) => id),
    );
  }
  // A root session inherits nothing.
  const w = await world();
  assert.deepEqual(await w.sessions.inheritedMessages("parent"), []);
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

  // followedBy: a call answered by what comes after is not unanswered.
  const ownAnswer = message("t5", "tool", [result("call_1")]);
  const answeredAfter = omitUnansweredToolCalls(input, {
    followedBy: [ownAnswer],
  });
  assert.deepEqual(answeredAfter, input);
  assert.ok(!answeredAfter.includes(ownAnswer));
  // One call answered after, one never: the message is kept without the
  // call that has no result.
  const three = message("a4", "assistant", [
    { type: "text", text: "three" },
    call("x"),
    call("y"),
    call("z"),
  ]);
  const xResult = message("t6", "tool", [result("x")]);
  const yResult = message("t7", "tool", [result("y")]);
  assert.deepEqual(
    omitUnansweredToolCalls([user, three, xResult], { followedBy: [yResult] }),
    [
      user,
      { ...three, content: [three.content[0], call("x"), call("y")] },
      xResult,
    ],
  );
  assert.equal(three.content.length, 4);
  // Reasoning that the removal leaves at the end of the copy goes with the
  // call it was issued with; reasoning before or between the calls that
  // stay is kept as it was.
  const thinking: ContentBlock = { type: "reasoning", text: "hm" };
  const reasoned = message("a7", "assistant", [
    thinking,
    call("x"),
    thinking,
    call("y"),
    thinking,
    call("z"),
    thinking,
  ]);
  assert.deepEqual(
    omitUnansweredToolCalls([user, reasoned, xResult], {
      followedBy: [yResult],
    }),
    [
      user,
      { ...reasoned, content: [thinking, call("x"), thinking, call("y")] },
      xResult,
    ],
  );
  assert.deepEqual(
    omitUnansweredToolCalls([user, reasoned, yResult], {
      followedBy: [message("t10", "tool", [result("z")])],
    }),
    [
      user,
      {
        ...reasoned,
        content: [thinking, thinking, call("y"), thinking, call("z")],
      },
      yResult,
    ],
  );
  assert.equal(reasoned.content.length, 7);
  // A call the following messages issue themselves is theirs, and so is
  // its result: the id says nothing about the earlier call.
  const reissued = message("a5", "assistant", [call("y")]);
  assert.deepEqual(
    omitUnansweredToolCalls([user, three, xResult], {
      followedBy: [reissued, yResult],
    }),
    [user],
  );

  // startedPlaceholderIds: a placeholder stands for a result until its
  // call has started.
  const heldCall = message("a6", "assistant", [call("held")]);
  const placeholder: CanonicalMessage = {
    ...message("t8", "tool", [result("held")]),
    metadata: { status: "awaiting_authorization" },
  };
  assert.deepEqual(omitUnansweredToolCalls([user, heldCall, placeholder]), [
    user,
    heldCall,
    placeholder,
  ]);
  assert.deepEqual(
    omitUnansweredToolCalls([user, heldCall, placeholder], {
      startedPlaceholderIds: ["t8"],
    }),
    [user],
  );
  // Started and then answered by what follows: kept, placeholder and all.
  assert.deepEqual(
    omitUnansweredToolCalls([user, heldCall, placeholder], {
      startedPlaceholderIds: new Set(["t8"]),
      followedBy: [message("t9", "tool", [result("held")])],
    }),
    [user, heldCall, placeholder],
  );
  // The id of a message that is not a placeholder changes nothing.
  assert.deepEqual(
    omitUnansweredToolCalls(whole, { startedPlaceholderIds: ["t1"] }),
    whole,
  );
});
