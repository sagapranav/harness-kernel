import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  compactionBoundaryError,
  foldProjection,
  ImmutableConfigConflictError,
  ImmutableSessionConflictError,
  JournalConflictError,
  isImmutableConfigConflictError,
  isImmutableSessionConflictError,
  createMemoryStorage,
  MemoryJournalStore,
  MemorySessionCatalog,
  SessionManager,
  compactionEvent,
  createId,
  messageEvent,
  nowIso,
  projectContext,
  type CanonicalMessage,
  type ImmutableRunConfig,
  type JournalStore,
  type RuntimeServices,
  type SessionCatalog,
} from "../src/index.js";
import {
  FileProjectionStore,
  FileSessionCatalog,
  createFileStorage,
} from "../src/node.js";
import { fixedRuntime } from "../src/testing.js";

function textMessage(
  role: CanonicalMessage["role"],
  text: string,
): CanonicalMessage {
  return {
    id: createId("msg"),
    role,
    createdAt: nowIso(),
    content: [{ type: "text", text }],
  };
}

function text(message: CanonicalMessage): string {
  return message.content
    .filter((block) => block.type === "text")
    .map((block) => (block as { type: "text"; text: string }).text)
    .join("");
}

const config: ImmutableRunConfig = {
  id: "config-1",
  version: 1,
  createdAt: "2026-01-01T00:00:00.000Z",
  provider: { provider: "test", model: "test" },
  tools: [],
};

test("compaction changes the working projection but preserves every raw event", async () => {
  const journal = new MemoryJournalStore();
  const first = await journal.append(
    "s1",
    messageEvent(textMessage("user", "first")),
  );
  const second = await journal.append(
    "s1",
    messageEvent(textMessage("assistant", "second")),
  );
  await journal.append(
    "s1",
    compactionEvent({
      summarizesThroughEventId: second.id,
      summary: textMessage("user", "summary of first and second"),
      evidenceRefs: [],
      scope: "local",
      projectorVersion: 1,
    }),
  );
  await journal.append("s1", messageEvent(textMessage("assistant", "third")));

  const raw = await journal.read("s1");
  const projected = projectContext("s1", raw);
  assert.equal(raw.length, 4);
  assert.deepEqual(projected.messages.map(text), [
    "summary of first and second",
    "third",
  ]);
  assert.equal(first.sequence, 1);
});

test("an invalid newer compaction cannot hide an earlier valid projection", async () => {
  const journal = new MemoryJournalStore();
  const boundary = await journal.append(
    "fallback",
    messageEvent(textMessage("user", "old")),
  );
  await journal.append(
    "fallback",
    compactionEvent({
      summarizesThroughEventId: boundary.id,
      summary: textMessage("user", "valid summary"),
      evidenceRefs: [],
      scope: "local",
      projectorVersion: 1,
    }),
  );
  await journal.append("fallback", {
    category: "context",
    type: "context.compacted",
    affectsContext: true,
    data: {
      summarizesThroughEventId: "missing",
      summary: textMessage("user", "invalid summary"),
      evidenceRefs: [],
      scope: "local",
      projectorVersion: 1,
    },
  });

  assert.deepEqual(
    projectContext("fallback", await journal.read("fallback")).messages.map(
      text,
    ),
    ["valid summary"],
  );
});

test("compaction boundaries cannot split a tool call from its result", async () => {
  const journal = new MemoryJournalStore();
  const sessionId = "boundary";
  await journal.append(sessionId, messageEvent(textMessage("user", "start")));
  const callEvent = await journal.append(
    sessionId,
    messageEvent(
      {
        id: createId("msg"),
        role: "assistant",
        createdAt: nowIso(),
        content: [
          { type: "tool_call", id: "call-1", name: "search", input: {} },
        ],
      },
      "turn-1",
    ),
  );
  const resultEvent = await journal.append(
    sessionId,
    messageEvent(
      {
        id: createId("msg"),
        role: "tool",
        createdAt: nowIso(),
        content: [
          {
            type: "tool_result",
            toolCallId: "call-1",
            isError: false,
            content: [{ type: "text", text: "found" }],
          },
        ],
      },
      "turn-1",
    ),
  );

  const events = await journal.read(sessionId);
  assert.match(
    compactionBoundaryError(sessionId, events, callEvent.id) ?? "",
    /separates tool call/,
  );
  assert.equal(
    compactionBoundaryError(sessionId, events, resultEvent.id),
    null,
  );
  assert.match(
    compactionBoundaryError(sessionId, events, "missing-event") ?? "",
    /not in the journal/,
  );

  // A compaction with an unsafe boundary is ignored by the projection.
  await journal.append(
    sessionId,
    compactionEvent({
      summarizesThroughEventId: callEvent.id,
      summary: textMessage("assistant", "summary hiding the call"),
      evidenceRefs: [],
      scope: "local",
      projectorVersion: 1,
    }),
  );
  const unsafe = projectContext(sessionId, await journal.read(sessionId));
  assert.equal(unsafe.compactionEventId, null);

  const safe = await journal.append(
    sessionId,
    compactionEvent({
      summarizesThroughEventId: resultEvent.id,
      summary: textMessage("assistant", "safe summary"),
      evidenceRefs: [],
      scope: "local",
      projectorVersion: 1,
    }),
  );
  const applied = projectContext(sessionId, await journal.read(sessionId));
  assert.equal(applied.compactionEventId, safe.id);
});

test("a later tool result supersedes an earlier one in the projected context", async () => {
  const journal = new MemoryJournalStore();
  const sessionId = "supersede";
  await journal.append(
    sessionId,
    messageEvent(
      {
        id: createId("msg"),
        role: "assistant",
        createdAt: nowIso(),
        content: [{ type: "tool_call", id: "call-9", name: "send", input: {} }],
      },
      "turn-1",
    ),
  );
  const result = (status: string, text: string): CanonicalMessage => ({
    id: createId("msg"),
    role: "tool",
    createdAt: nowIso(),
    content: [
      {
        type: "tool_result",
        toolCallId: "call-9",
        isError: false,
        content: [{ type: "text", text }],
      },
    ],
    metadata: { status },
  });
  await journal.append(
    sessionId,
    messageEvent(result("pending", "operation submitted"), "turn-1"),
  );
  await journal.append(
    sessionId,
    messageEvent(result("succeeded", "operation confirmed"), "turn-1"),
  );

  const projection = projectContext(sessionId, await journal.read(sessionId));
  const toolMessages = projection.messages.filter(
    (message) => message.role === "tool",
  );
  assert.equal(toolMessages.length, 1);
  const resultBlock = toolMessages[0]!.content[0]!;
  assert.equal(
    resultBlock.type === "tool_result" &&
      resultBlock.content[0]?.type === "text"
      ? resultBlock.content[0].text
      : null,
    "operation confirmed",
  );
});

test("incremental cold projections match full rebuilds without mutating prior snapshots", async () => {
  const journal = new MemoryJournalStore();
  await journal.append("projection", {
    category: "trace",
    type: "number",
    data: { value: 1 },
  });
  const definition = {
    name: "sum",
    version: 1,
    initial: () => ({ total: 0 }),
    reduce: (state: { total: number }, event: { data: unknown }) => {
      const data = event.data as { value?: number };
      state.total += data.value ?? 0;
      return state;
    },
  };
  const first = foldProjection(
    "projection",
    await journal.read("projection"),
    definition,
  );
  await journal.append("projection", {
    category: "trace",
    type: "number",
    data: { value: 2 },
  });
  const incremental = foldProjection(
    "projection",
    await journal.read("projection", {
      afterSequence: first.throughSequence,
    }),
    definition,
    first,
  );
  const journalEvents = await journal.read("projection");
  const rebuilt = foldProjection("projection", journalEvents, definition);

  assert.equal(first.state.total, 1);
  assert.equal(incremental.state.total, 3);
  assert.deepEqual(incremental, rebuilt);
  assert.throws(
    () =>
      foldProjection("projection", journalEvents, definition, {
        ...first,
        throughEventId: "forged",
      }),
    /does not match the raw journal/,
  );
});

test("a child inherits a parent projection but owns an independent compactable journal", async () => {
  const journal = new MemoryJournalStore();
  const manager = new SessionManager(journal, new MemorySessionCatalog());
  const parent = await manager.create(config, { id: "parent" });
  await journal.append(
    parent.id,
    messageEvent(textMessage("user", "parent task")),
  );

  const child = await manager.fork(parent.id, config, {
    id: "child",
    purpose: "review",
  });
  const childObservation = await journal.append(
    child.id,
    messageEvent(textMessage("assistant", "child research")),
  );

  const beforeCompaction = await manager.project(child.id);
  assert.deepEqual(beforeCompaction.messages.map(text), [
    "parent task",
    "child research",
  ]);

  await journal.append(
    child.id,
    compactionEvent({
      summarizesThroughEventId: childObservation.id,
      summary: textMessage("user", "combined child summary"),
      evidenceRefs: [],
      scope: "including_inherited",
      projectorVersion: 1,
    }),
  );
  const afterCompaction = await manager.project(child.id);
  assert.deepEqual(afterCompaction.messages.map(text), [
    "combined child summary",
  ]);
  assert.equal(
    (await journal.read(parent.id)).some(
      (event) => event.type === "context.compacted",
    ),
    false,
  );

  await manager.completeChild(parent.id, {
    childSessionId: child.id,
    status: "completed",
    conclusion: "One issue found at src/a.ts:10.",
    confidence: 0.9,
    evidenceRefs: [],
    artifactRefs: [],
  });
  const parentProjection = await manager.project(parent.id);
  assert.deepEqual(parentProjection.messages.map(text), [
    "parent task",
    "One issue found at src/a.ts:10.",
  ]);
  assert.equal((await journal.read(child.id)).length, 3);
});

test("child completion is idempotent and conflicting completion fails", async () => {
  const journal = new MemoryJournalStore();
  const manager = new SessionManager(journal, new MemorySessionCatalog());
  const parent = await manager.create(config, { id: "idempotent-parent" });
  const child = await manager.fork(parent.id, config, {
    id: "idempotent-child",
  });
  const result = {
    childSessionId: child.id,
    status: "completed" as const,
    conclusion: "checked",
    evidenceRefs: [],
    artifactRefs: [],
  };

  await manager.completeChild(parent.id, result);
  await manager.completeChild(parent.id, result);
  assert.equal(
    (await journal.read(parent.id)).filter(
      (event) => event.type === "child.completed",
    ).length,
    1,
  );
  await assert.rejects(
    manager.completeChild(parent.id, { ...result, conclusion: "different" }),
    /completion conflict/,
  );
  await assert.rejects(
    manager.completeChild(parent.id, { ...result, confidence: 1.1 }),
    /between 0 and 1/,
  );
});

test("file session catalog never overwrites immutable configs", async () => {
  const root = await mkdtemp(join(tmpdir(), "harness-catalog-"));
  try {
    const catalog = new FileSessionCatalog(root);
    await catalog.putConfig(config);
    await catalog.putConfig(config);
    await assert.rejects(
      catalog.putConfig({
        ...config,
        provider: { provider: "test", model: "different" },
      }),
      /immutable config conflict/,
    );
    assert.deepEqual(await catalog.getConfig(config.id), config);
    await catalog.putSession({
      id: "..",
      configId: config.id,
      createdAt: config.createdAt,
    });
    assert.equal((await catalog.getSession(".."))?.id, "..");
    await assert.rejects(
      import("node:fs/promises").then(({ readFile }) =>
        readFile(join(root, "session.json")),
      ),
      { code: "ENOENT" },
    );

    const projections = new FileProjectionStore(join(root, "projections"));
    const snapshot = {
      name: "..",
      version: 1,
      sessionId: "..",
      throughSequence: 0,
      throughEventId: null,
      state: { total: 0 },
    };
    await projections.save(snapshot);
    assert.deepEqual(await projections.load("..", "..", 1), snapshot);
    await assert.rejects(
      import("node:fs/promises").then(({ readFile }) =>
        readFile(join(root, "sum-v1.json")),
      ),
      { code: "ENOENT" },
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a config conflict names the top-level fields that differ", async () => {
  const root = await mkdtemp(join(tmpdir(), "harness-conflict-"));
  try {
    const stored: ImmutableRunConfig = {
      id: "fixed-id",
      version: 1,
      createdAt: "2026-01-01T00:00:00.000Z",
      provider: { provider: "test", model: "m" },
      systemPrompt: "be brief",
      tools: [],
    };
    for (const catalog of [
      new MemorySessionCatalog(),
      new FileSessionCatalog(root),
    ]) {
      await catalog.putConfig(stored);
      // The same value again is not a conflict.
      await catalog.putConfig({ ...stored });
      // The usual cause: a timestamp taken from the clock at every start.
      await assert.rejects(
        catalog.putConfig({ ...stored, createdAt: "2026-01-02T00:00:00.000Z" }),
        (error: Error) =>
          error.message ===
          "immutable config conflict: fixed-id: createdAt differs from the config already stored under this id. " +
            "A config is stored once per id; keep its fields constant or give the changed config a new id.",
      );
      // Several fields, one of them nested, one of them removed.
      const { systemPrompt: _removed, ...withoutPrompt } = stored;
      await assert.rejects(
        catalog.putConfig({
          ...withoutPrompt,
          version: 2,
          provider: { provider: "test", model: "other" },
        }),
        (error: unknown) => {
          // A class a host can test for, with the facts as fields.
          assert.ok(error instanceof ImmutableConfigConflictError);
          assert.ok(isImmutableConfigConflictError(error));
          assert.ok(error instanceof Error);
          assert.equal(error.name, "ImmutableConfigConflictError");
          assert.equal(error.configId, "fixed-id");
          assert.deepEqual(error.fields, [
            "version",
            "provider",
            "systemPrompt",
          ]);
          assert.match(
            error.message,
            /^immutable config conflict: fixed-id: version, provider, systemPrompt differ from the config already stored under this id\./,
          );
          return true;
        },
      );
      // A field that is null in one config and absent from the other is a
      // difference, and is named.
      await assert.rejects(
        catalog.putConfig({ ...stored, metadata: null } as never),
        (error: unknown) =>
          error instanceof ImmutableConfigConflictError &&
          error.fields.join() === "metadata" &&
          error.message.startsWith(
            "immutable config conflict: fixed-id: metadata differs from",
          ),
      );
      // The comparison is as strict as it was, and the stored value stands.
      assert.deepEqual(await catalog.getConfig("fixed-id"), stored);
    }
    // The guard recognises the error of another copy of the kernel, where
    // instanceof does not, and nothing else.
    const specifier = "../src/sessions.js?second-copy";
    const second = (await import(
      specifier
    )) as typeof import("../src/sessions.js");
    const foreign = new second.ImmutableConfigConflictError(stored, {
      ...stored,
      version: 2,
    });
    assert.equal(foreign instanceof ImmutableConfigConflictError, false);
    assert.equal(isImmutableConfigConflictError(foreign), true);
    assert.deepEqual(foreign.fields, ["version"]);
    for (const other of [
      new Error("immutable config conflict: fixed-id"),
      null,
      "ImmutableConfigConflictError",
    ]) {
      assert.equal(isImmutableConfigConflictError(other), false);
    }
    // The mark is the whole test, by design: any object that carries it is
    // accepted, which is what lets one copy recognise another's error.
    const marked = {
      [Symbol.for("@sagapranav/harness-kernel/ImmutableConfigConflictError")]:
        true,
    };
    assert.equal(isImmutableConfigConflictError(marked), true);
    // The constructor refuses to build an error that names nothing.
    assert.throws(
      () => new ImmutableConfigConflictError(stored, { ...stored }),
      /^TypeError: ImmutableConfigConflictError: the two configs are equal, so there is no conflict to report$/,
    );
    for (const bad of [null, undefined, "fixed-id", [stored]]) {
      assert.throws(
        () => new ImmutableConfigConflictError(stored, bad as never),
        /^TypeError: ImmutableConfigConflictError takes the stored config and the given config, both objects$/,
      );
      assert.throws(
        () => new ImmutableConfigConflictError(bad as never, stored),
        /^TypeError: ImmutableConfigConflictError takes the stored config and the given config, both objects$/,
      );
    }
    // A second SessionManager on the same file root, as after a restart.
    const journal = new MemoryJournalStore();
    await assert.rejects(
      new SessionManager(journal, new FileSessionCatalog(root)).create({
        ...stored,
        createdAt: "2026-03-03T00:00:00.000Z",
      }),
      /immutable config conflict: fixed-id: createdAt differs/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

const conflictConfig: ImmutableRunConfig = {
  id: "conflict-config",
  version: 1,
  createdAt: "2026-01-01T00:00:00.000Z",
  provider: { provider: "test", model: "m" },
  tools: [],
};

/** A runtime whose clock moves a second at every reading. */
function tickingRuntime(): RuntimeServices {
  const fixed = fixedRuntime();
  let reading = Date.parse("2026-01-01T00:00:00.000Z");
  return {
    ...fixed,
    nowIso: () => new Date((reading += 1000)).toISOString(),
  };
}

test("create() and fork() report a taken session id as one error, on memory and file storage, at a later and at the same clock reading", async () => {
  const root = await mkdtemp(join(tmpdir(), "harness-session-conflict-"));
  try {
    let directory = 0;
    const storages = {
      memory: (runtime: RuntimeServices) => createMemoryStorage(runtime),
      file: (runtime: RuntimeServices) =>
        createFileStorage(join(root, String((directory += 1))), runtime),
    };
    const isConflict = (id: string) => (error: unknown) => {
      assert.ok(error instanceof ImmutableSessionConflictError);
      assert.ok(isImmutableSessionConflictError(error));
      assert.equal(error.name, "ImmutableSessionConflictError");
      assert.equal(error.message, `immutable session conflict: ${id}`);
      assert.equal(error.sessionId, id);
      assert.ok(error.cause instanceof Error);
      return true;
    };
    for (const [adapter, make] of Object.entries(storages)) {
      for (const [timing, runtime] of [
        ["later", tickingRuntime()],
        ["same reading", fixedRuntime()],
      ] as const) {
        const storage = make(runtime);
        const sessions = new SessionManager(
          storage.journal,
          storage.sessions,
          runtime,
        );
        const label = `${adapter}, ${timing}`;
        const first = await sessions.create(conflictConfig, { id: "x" });
        await assert.rejects(
          sessions.create(conflictConfig, { id: "x" }),
          isConflict("x"),
          label,
        );
        // Nothing of the second call was written.
        assert.deepEqual(await storage.sessions.getSession("x"), first, label);
        assert.deepEqual(
          (await storage.journal.read("x")).map((event) => event.type),
          ["session.started"],
          label,
        );

        // fork() with the id of a child that exists, the way a retried
        // delegation finds its child.
        const child = await sessions.fork("x", conflictConfig, { id: "kid" });
        const parentEvents = (await storage.journal.read("x")).length;
        await assert.rejects(
          sessions.fork("x", conflictConfig, { id: "kid" }),
          isConflict("kid"),
          label,
        );
        assert.deepEqual(
          await storage.sessions.getSession("kid"),
          child,
          label,
        );
        assert.equal(
          (await storage.journal.read("kid")).length,
          1,
          `${label}: the child's journal`,
        );
        // The failed fork left no second child.started on the parent.
        assert.equal(
          (await storage.journal.read("x")).length,
          parentEvents,
          `${label}: the parent's journal`,
        );
        // An id taken by a session of another kind is the same error.
        await assert.rejects(
          sessions.fork("x", conflictConfig, { id: "x" }),
          isConflict("x"),
          label,
        );
        await assert.rejects(
          sessions.create(conflictConfig, { id: "kid" }),
          isConflict("kid"),
          label,
        );
      }
    }
    // At the same clock reading the two descriptors are identical, the
    // catalog accepts the second as a no-op, and it is the journal that
    // refuses: that error is the cause.
    const runtime = fixedRuntime();
    const storage = createMemoryStorage(runtime);
    const sessions = new SessionManager(
      storage.journal,
      storage.sessions,
      runtime,
    );
    await sessions.create(conflictConfig, { id: "x" });
    await assert.rejects(
      sessions.create(conflictConfig, { id: "x" }),
      (error: unknown) =>
        isImmutableSessionConflictError(error) &&
        error.cause instanceof JournalConflictError,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a taken session id is recognised by reading the adapter, not its error; an error that is not about the id is rethrown as it is", async () => {
  const runtime = tickingRuntime();
  const duplicate = new Error("23505 duplicate key value");
  const outage = new Error("connection reset");

  // A catalog of the host's own, with its own error for a taken id.
  const inner = new MemorySessionCatalog();
  let failNextPut: Error | null = null;
  const catalog: SessionCatalog = {
    putSession: async (session) => {
      if (failNextPut !== null) {
        const error = failNextPut;
        failNextPut = null;
        throw error;
      }
      if ((await inner.getSession(session.id)) !== null) throw duplicate;
      await inner.putSession(session);
    },
    getSession: (id) => inner.getSession(id),
    putConfig: (config) => inner.putConfig(config),
    getConfig: (id) => inner.getConfig(id),
  };
  const sessions = new SessionManager(
    new MemoryJournalStore(),
    catalog,
    runtime,
  );
  await sessions.create(conflictConfig, { id: "x" });
  await assert.rejects(
    sessions.create(conflictConfig, { id: "x" }),
    (error: unknown) =>
      isImmutableSessionConflictError(error) &&
      error.sessionId === "x" &&
      error.cause === duplicate,
  );
  // The catalog failed for another reason and holds nothing under the id.
  failNextPut = outage;
  await assert.rejects(
    sessions.create(conflictConfig, { id: "y" }),
    (error: unknown) => error === outage,
  );
  assert.equal(await inner.getSession("y"), null);

  // A journal of the host's own, with its own error for a journal that
  // is not empty, and one failure that has nothing to do with the id.
  const store = new MemoryJournalStore(runtime);
  let failNextAppend: Error | null = null;
  const journal: JournalStore = {
    append: async (sessionId, input, options) => {
      if (failNextAppend !== null) {
        const error = failNextAppend;
        failNextAppend = null;
        throw error;
      }
      if (
        options?.expectedHeadId === null &&
        (await store.head(sessionId)) !== null
      ) {
        throw duplicate;
      }
      return store.append(sessionId, input, options);
    },
    read: (sessionId, options) => store.read(sessionId, options),
    head: (sessionId) => store.head(sessionId),
  };
  const fixed = fixedRuntime();
  const sameReading = new SessionManager(
    journal,
    new MemorySessionCatalog(),
    fixed,
  );
  await sameReading.create(conflictConfig, { id: "x" });
  await assert.rejects(
    sameReading.create(conflictConfig, { id: "x" }),
    (error: unknown) =>
      isImmutableSessionConflictError(error) && error.cause === duplicate,
  );
  failNextAppend = outage;
  await assert.rejects(
    sameReading.create(conflictConfig, { id: "z" }),
    (error: unknown) => error === outage,
  );
  // The descriptor was stored and the journal is empty, so the same call
  // at the same clock reading completes the creation.
  assert.equal((await store.read("z")).length, 0);
  assert.equal((await sameReading.create(conflictConfig, { id: "z" })).id, "z");
  assert.equal((await store.read("z")).length, 1);
});

test("isImmutableSessionConflictError recognises another copy's error, and the constructor refuses a missing id", async () => {
  const specifier = "../src/sessions.js?second-copy-session";
  const second = (await import(
    specifier
  )) as typeof import("../src/sessions.js");
  const foreign = new second.ImmutableSessionConflictError("x");
  assert.equal(foreign instanceof ImmutableSessionConflictError, false);
  assert.equal(isImmutableSessionConflictError(foreign), true);
  assert.equal(foreign.sessionId, "x");
  assert.equal(foreign.message, "immutable session conflict: x");
  assert.equal(foreign.cause, undefined);
  for (const other of [
    new Error("immutable session conflict: x"),
    new ImmutableConfigConflictError(conflictConfig, {
      ...conflictConfig,
      version: 2,
    }),
    null,
    "x",
  ]) {
    assert.equal(isImmutableSessionConflictError(other), false);
  }
  for (const bad of [undefined, "", 5, null]) {
    assert.throws(
      () => new ImmutableSessionConflictError(bad as never),
      /^TypeError: ImmutableSessionConflictError takes the session id, a non-empty string$/,
    );
  }
});
