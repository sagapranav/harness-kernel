import assert from "node:assert/strict";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import {
  assertStorageConformance,
  checkHarnessStorage,
  checkSessionCatalog,
  compareSessionOrder,
  createMemoryStorage,
  DEFAULT_SESSION_PAGE_SIZE,
  defaultRuntime,
  fromAnthropicMessage,
  MemorySessionCatalog,
  selectSessionPage,
  SessionManager,
  type ImmutableRunConfig,
  type RuntimeServices,
  type SessionCatalog,
  type SessionDescriptor,
} from "../src/index.js";
import { createFileStorage, FileSessionCatalog } from "../src/node.js";

function deterministicRuntime(): RuntimeServices {
  let next = 0;
  return {
    createId(prefix) {
      next += 1;
      return `${prefix ?? "id"}_${next}`;
    },
    nowIso() {
      return "2026-01-01T00:00:00.000Z";
    },
    sha256(value) {
      return defaultRuntime.sha256(value);
    },
  };
}

test("memory and filesystem bundles satisfy reusable storage conformance", async () => {
  const memory = await checkHarnessStorage(
    createMemoryStorage(deterministicRuntime()),
    deterministicRuntime(),
  );
  assertStorageConformance(memory);
  assert.equal(memory.passed, true);

  const root = await mkdtemp(join(tmpdir(), "harness-storage-"));
  try {
    const files = await checkHarnessStorage(
      createFileStorage(root, deterministicRuntime()),
      deterministicRuntime(),
    );
    assertStorageConformance(files);
    assert.equal(files.passed, true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

function descriptor(id: string, createdAt: string): SessionDescriptor {
  return { id, configId: "listing-config", createdAt, metadata: { n: 1 } };
}

async function listAll(
  catalog: SessionCatalog,
  limit?: number,
): Promise<{ ids: string[]; pages: number[] }> {
  const ids: string[] = [];
  const pages: number[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = await catalog.listSessions!({
      ...(limit === undefined ? {} : { limit }),
      ...(cursor === undefined ? {} : { cursor }),
    });
    pages.push(page.sessions.length);
    ids.push(...page.sessions.map((session) => session.id));
    if (page.nextCursor === null) return { ids, pages };
    cursor = page.nextCursor;
  }
}

async function withCatalogs(
  run: (catalog: SessionCatalog, label: string) => Promise<void>,
): Promise<void> {
  await run(new MemorySessionCatalog(), "memory");
  const root = await mkdtemp(join(tmpdir(), "harness-listing-"));
  try {
    await run(new FileSessionCatalog(root), "file");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("session listing pages every session once, oldest first, then by id", async () => {
  await withCatalogs(async (catalog, label) => {
    assert.deepEqual(
      await catalog.listSessions!(),
      { sessions: [], nextCursor: null },
      label,
    );
    // Put newest first, and spell one instant three ways: the order follows
    // the instant and then the id, never insertion order or timestamp text.
    const put = [
      descriptor("late", "2026-03-01T00:00:00.000Z"),
      descriptor("tie-b", "2026-02-01T00:00:00Z"),
      descriptor("tie-c", "2026-02-01T01:00:00.000+01:00"),
      descriptor("tie-a", "2026-02-01T00:00:00.000Z"),
      // Code point order: U+FFFD sorts before the astral U+1F600, although
      // its UTF-16 code unit is the larger one.
      descriptor("tie-\u{1F600}", "2026-02-01T00:00:00.000Z"),
      descriptor("tie-\uFFFD", "2026-02-01T00:00:00.000Z"),
      descriptor("early", "2026-01-01T00:00:00.000Z"),
    ];
    for (const session of put) await catalog.putSession(session);
    const expected = [
      "early",
      "tie-a",
      "tie-b",
      "tie-c",
      "tie-\uFFFD",
      "tie-\u{1F600}",
      "late",
    ];
    assert.deepEqual(
      [...put].sort(compareSessionOrder).map((session) => session.id),
      expected,
    );

    for (const limit of [1, 2, 3, 7, 50]) {
      const { ids, pages } = await listAll(catalog, limit);
      assert.deepEqual(ids, expected, `${label} limit ${limit}`);
      // Full pages until the end, and no trailing empty page.
      assert.deepEqual(
        pages,
        [
          ...Array.from({ length: Math.floor(7 / limit) }, () => limit),
          ...(7 % limit === 0 ? [] : [7 % limit]),
        ],
        `${label} limit ${limit}`,
      );
    }
    const whole = await catalog.listSessions!();
    assert.deepEqual(
      whole.sessions,
      [...put].sort(compareSessionOrder),
      `${label} returns the descriptors that were put`,
    );
    assert.equal(whole.nextCursor, null);

    // A listing hands out copies.
    whole.sessions[0]!.metadata = { n: 9 };
    assert.deepEqual((await catalog.getSession("early"))?.metadata, { n: 1 });
    assert.deepEqual((await catalog.listSessions!()).sessions[0]!.metadata, {
      n: 1,
    });

    // A session put during a traversal is seen if it sorts after the page
    // already read, and is otherwise left for the next traversal. Nothing
    // is returned twice.
    const first = await catalog.listSessions!({ limit: 3 });
    assert.deepEqual(
      first.sessions.map((session) => session.id),
      ["early", "tie-a", "tie-b"],
    );
    await catalog.putSession(descriptor("behind", "2025-12-31T00:00:00.000Z"));
    await catalog.putSession(descriptor("ahead", "2026-02-15T00:00:00.000Z"));
    const rest = await catalog.listSessions!({
      limit: 50,
      cursor: first.nextCursor!,
    });
    assert.deepEqual(
      rest.sessions.map((session) => session.id),
      ["tie-c", "tie-\uFFFD", "tie-\u{1F600}", "ahead", "late"],
      label,
    );
    assert.equal(rest.nextCursor, null);
    assert.equal((await listAll(catalog, 4)).ids[0], "behind");

    for (const limit of [
      0,
      -1,
      1.5,
      Number.NaN,
      "2" as unknown as number,
      null as unknown as number,
    ]) {
      await assert.rejects(
        catalog.listSessions!({ limit }),
        /limit must be a positive safe integer/,
        `${label} limit ${String(limit)}`,
      );
    }
    // A cursor is the position of a session in the catalog, in one
    // spelling. Anything the catalog cannot have issued is refused: wrong
    // shape, a position that names no session, or another spelling of one
    // that does.
    const early = Date.parse("2026-01-01T00:00:00.000Z");
    for (const cursor of [
      "",
      "nonsense",
      "12",
      ":x",
      "1e3:x",
      "1:x",
      "0012:x",
      "-0:x",
      `${early}:no-such-session`,
      `${early + 1}:early`,
      `0${early}:early`,
      `+${early}:early`,
      `${early}.0:early`,
      ` ${early}:early`,
      null as unknown as string,
      early as unknown as string,
    ]) {
      await assert.rejects(
        catalog.listSessions!({ cursor }),
        /cursor is not valid/,
        `${label} cursor ${JSON.stringify(cursor)}`,
      );
    }
    // The one spelling that names a session is the cursor a page ending
    // there carries, and it reads on from there.
    const afterEarly = await catalog.listSessions!({
      limit: 1,
      cursor: `${early}:early`,
    });
    assert.deepEqual(
      afterEarly.sessions.map((session) => session.id),
      ["tie-a"],
    );
    assert.equal(
      (await catalog.listSessions!({ limit: 2 })).nextCursor,
      `${early}:early`,
    );
  });
});

test("session listing defaults to a bounded page", async () => {
  const catalog = new MemorySessionCatalog();
  const total = DEFAULT_SESSION_PAGE_SIZE + 1;
  for (let index = 0; index < total; index += 1) {
    await catalog.putSession(
      descriptor(
        `s-${String(index).padStart(4, "0")}`,
        "2026-01-01T00:00:00.000Z",
      ),
    );
  }
  const page = await catalog.listSessions();
  assert.equal(DEFAULT_SESSION_PAGE_SIZE, 100);
  assert.equal(page.sessions.length, 100);
  assert.equal(page.sessions.at(-1)!.id, "s-0099");
  const last = await catalog.listSessions({ cursor: page.nextCursor! });
  assert.deepEqual(
    last.sessions.map((session) => session.id),
    ["s-0100"],
  );
  assert.equal(last.nextCursor, null);

  // The helper pages any iterable the same way and does not copy.
  const one = descriptor("only", "2026-01-01T00:00:00.000Z");
  assert.equal(selectSessionPage(new Set([one])).sessions[0], one);
});

test("file session listing skips unfinished puts and fails on a damaged catalog", async () => {
  const root = await mkdtemp(join(tmpdir(), "harness-listing-"));
  try {
    const catalog = new FileSessionCatalog(root);
    // Nothing has been written yet: an absent directory is an empty catalog.
    assert.deepEqual(await catalog.listSessions(), {
      sessions: [],
      nextCursor: null,
    });
    await catalog.putSession(descriptor("one", "2026-01-01T00:00:00.000Z"));
    await catalog.putSession(descriptor("two", "2026-01-02T00:00:00.000Z"));
    const sessions = join(root, "sessions");
    const [someKey] = await readdir(sessions);

    // A put that created its directory but has not linked the descriptor
    // (in flight, or interrupted by a crash) is not a session yet.
    await mkdir(join(sessions, "0".repeat(64)));
    await writeFile(join(sessions, "0".repeat(64), "session.json.x.tmp"), "{");
    await writeFile(join(sessions, "stray-file"), "not a session");
    assert.deepEqual((await listAll(catalog, 1)).ids, ["one", "two"]);

    // A descriptor filed under another session's key is corruption.
    const misplaced = join(sessions, "1".repeat(64));
    await mkdir(misplaced);
    await writeFile(
      join(misplaced, "session.json"),
      await readFile(join(sessions, someKey!, "session.json")),
    );
    await assert.rejects(
      catalog.listSessions(),
      /stored under another session's key/,
    );
    await rm(misplaced, { recursive: true });

    // So is one that cannot be parsed. Neither is skipped.
    const torn = join(sessions, "2".repeat(64));
    await mkdir(torn);
    await writeFile(join(torn, "session.json"), '{"id":');
    await assert.rejects(catalog.listSessions(), SyntaxError);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("conformance checks listing when present and reports a skip when absent", async () => {
  const names = [
    "listing is paged in creation order",
    "listings are isolated copies",
    "listing rejects a bad limit",
  ];
  const full = await checkSessionCatalog(
    new MemorySessionCatalog(),
    deterministicRuntime(),
  );
  for (const name of names) {
    const found = full.find((item) => item.name === name);
    assert.deepEqual(found, { scope: "sessions", name, passed: true });
  }

  // An adapter without the optional capability still conforms; the report
  // says what it did not check instead of passing silently.
  const inner = new MemorySessionCatalog();
  const withoutListing: SessionCatalog = {
    putSession: (session) => inner.putSession(session),
    getSession: (id) => inner.getSession(id),
    putConfig: (config) => inner.putConfig(config),
    getConfig: (id) => inner.getConfig(id),
  };
  const partial = await checkSessionCatalog(
    withoutListing,
    deterministicRuntime(),
  );
  assert.equal(
    partial.every((item) => item.passed),
    true,
  );
  const skipped = partial.filter((item) => item.skipped === true);
  assert.equal(skipped.length, 1);
  assert.equal(skipped[0]!.name, names[0]);
  assert.match(skipped[0]!.note ?? "", /does not implement .*listSessions\(\)/);
  const bundle = createMemoryStorage(deterministicRuntime());
  const report = await checkHarnessStorage(
    { ...bundle, sessions: withoutListing },
    deterministicRuntime(),
  );
  assertStorageConformance(report);
  assert.equal(report.checks.filter((item) => item.skipped).length, 1);

  // A listing that breaks the contract fails the report.
  const reversed = new MemorySessionCatalog();
  const broken: SessionCatalog = {
    putSession: (session) => reversed.putSession(session),
    getSession: (id) => reversed.getSession(id),
    putConfig: (config) => reversed.putConfig(config),
    getConfig: (id) => reversed.getConfig(id),
    listSessions: async () => {
      const all = (await reversed.listSessions({ limit: 1000 })).sessions;
      return { sessions: all.reverse().slice(0, 2), nextCursor: null };
    },
  };
  const failing = await checkSessionCatalog(broken, deterministicRuntime());
  const order = failing.find((item) => item.name === names[0]);
  assert.equal(order?.passed, false);
  assert.match(order?.error ?? "", /out of order|missed a session/);
});

test("runtime services control generated provider identity and time", () => {
  const runtime = deterministicRuntime();
  const normalized = fromAnthropicMessage(
    {
      content: [{ type: "tool_use", name: "search", input: {} }],
      stop_reason: "tool_use",
      usage: { input_tokens: 1, output_tokens: 1 },
    },
    { model: "test", runtime },
  );
  const call = normalized.message.content.find(
    (block) => block.type === "tool_call",
  );
  assert.equal(normalized.message.id, "msg_2");
  assert.equal(call?.type === "tool_call" ? call.id : null, "call_1");
  assert.equal(normalized.message.createdAt, "2026-01-01T00:00:00.000Z");
});

test("runtime services control journal and session identity and time", async () => {
  const runtime = deterministicRuntime();
  const storage = createMemoryStorage(runtime);
  const manager = new SessionManager(
    storage.journal,
    storage.sessions,
    runtime,
  );
  const config: ImmutableRunConfig = {
    id: "config",
    version: 1,
    createdAt: runtime.nowIso(),
    provider: { provider: "test", model: "test" },
    tools: [],
  };
  const session = await manager.create(config);
  const started = (await storage.journal.read(session.id))[0]!;

  assert.equal(session.id, "session_1");
  assert.equal(session.createdAt, "2026-01-01T00:00:00.000Z");
  assert.equal(started.id, "evt_2");
  assert.equal(started.timestamp, "2026-01-01T00:00:00.000Z");
});

test("portable root dependency graph contains no Node built-ins", async () => {
  const root = resolve("dist/src/index.js");
  const visited = new Set<string>();

  const inspect = async (path: string): Promise<void> => {
    if (visited.has(path)) return;
    visited.add(path);
    const source = await readFile(path, "utf8");
    const specifiers = [
      ...source.matchAll(
        /(?:import|export)\s+(?:[^"'()]*?\s+from\s+)?["']([^"']+)["']/g,
      ),
    ].map((match) => match[1]!);
    for (const specifier of specifiers) {
      assert.equal(
        specifier.startsWith("node:"),
        false,
        `${path} imports ${specifier}`,
      );
      if (!specifier.startsWith(".")) continue;
      await inspect(resolve(dirname(path), specifier));
    }
  };

  await inspect(root);
  assert.ok(visited.size >= 10);
});
