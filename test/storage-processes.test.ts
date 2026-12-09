import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  JournalConflictError,
  MemoryArtifactStore,
  validateChain,
  userMessage,
  type ArtifactRef,
  type ImmutableRunConfig,
  type JournalEvent,
  type LoopOutcome,
} from "../src/index.js";
import { fixedRuntime } from "../src/testing.js";
import {
  FileArtifactStore,
  FileMailboxStore,
  FileProjectionStore,
  FileSessionCatalog,
  JsonlJournalStore,
  createFileStorage,
} from "../src/node.js";
import { storageKey } from "../src/node/storage-key.js";

// What the file adapters promise when more than one process uses one root,
// checked with real processes. The contract these tests pin:
//
// - Different sessions may be written by different processes at once, on
//   every port of `createFileStorage()`.
// - Any process may read while another writes. A reader sees a complete
//   earlier state, never half a write.
// - One session's journal may be written by one process at a time. Taking
//   turns is safe. Appends that overlap are not prevented; they leave two
//   events with one sequence number, which every later read and append
//   rejects.

const WORKER = fileURLToPath(
  new URL("./support/storage-worker.js", import.meta.url),
);

/** The config the worker registers, as the worker spells it. */
const WORKER_CONFIG: ImmutableRunConfig = {
  id: "worker-config",
  version: 1,
  createdAt: "2026-01-01T00:00:00.000Z",
  provider: { provider: "test", model: "test-model" },
  tools: [{ name: "save", description: "s", inputSchema: { type: "object" } }],
};
const SHARED_ARTIFACT = "the same bytes from every worker";

interface Worker {
  done: Promise<{ code: number | null; stdout: string; stderr: string }>;
}

function worker(...args: string[]): Worker {
  const child = spawn(process.execPath, [WORKER, ...args], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => (stdout += String(chunk)));
  child.stderr.on("data", (chunk) => (stderr += String(chunk)));
  return {
    done: new Promise((resolve, reject) => {
      child.on("error", reject);
      child.on("close", (code) => resolve({ code, stdout, stderr }));
    }),
  };
}

async function finished<T>(started: Worker): Promise<T> {
  const { code, stdout, stderr } = await started.done;
  assert.equal(code, 0, stderr);
  return JSON.parse(stdout) as T;
}

async function until(condition: () => boolean | Promise<boolean>) {
  const deadline = Date.now() + 60_000;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error("timed out waiting");
    await new Promise((done) => setTimeout(done, 2));
  }
}

async function withRoot(body: (root: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "kernel-processes-"));
  try {
    await body(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("several processes can each write their own session on one root", async () => {
  await withRoot(async (root) => {
    const ids = ["fleet-a", "fleet-b", "fleet-c", "fleet-d"];
    const turns = 6;
    const results = await Promise.all(
      ids.map((id) =>
        finished<{ outcome: LoopOutcome; refs: ArtifactRef[] }>(
          worker("fleet", root, id, String(turns)),
        ),
      ),
    );

    const storage = createFileStorage(root);
    // One shared config, registered by every worker, stored once.
    assert.deepEqual(
      await storage.sessions.getConfig("worker-config"),
      WORKER_CONFIG,
    );
    const listed = await storage.sessions.listSessions!();
    assert.deepEqual(listed.sessions.map((session) => session.id).sort(), ids);

    const shared = new Set<string>();
    for (const [index, id] of ids.entries()) {
      const { outcome, refs } = results[index]!;
      assert.deepEqual(outcome, { status: "completed", turns: turns + 1 });
      // read() validates the chain; the journal holds this session only.
      const events = await storage.journal.read(id);
      assert.ok(events.every((event) => event.sessionId === id));
      assert.equal(events[0]!.type, "session.started");
      assert.equal(events.at(-1)!.type, "run.completed");
      assert.equal(
        events.filter((event) => event.type === "action.completed").length,
        turns,
      );
      // Every artifact it stored is intact, the one all workers wrote too.
      assert.equal(refs.length, turns * 2);
      for (const ref of refs) {
        const text = new TextDecoder().decode(await storage.artifacts.get(ref));
        if (text === SHARED_ARTIFACT) shared.add(ref.sha256);
        else assert.match(text, new RegExp(`^${id} call-\\d$`));
      }
      const snapshot = await storage.projections.load<{ events: number }>(
        id,
        "summary",
        1,
      );
      assert.equal(snapshot!.state.events, events.length);
      assert.equal(snapshot!.throughEventId, events.at(-1)!.id);
    }
    assert.equal(shared.size, 1);
  });
});

test("a reader in another process sees whole states while a writer writes", async () => {
  await withRoot(async (root) => {
    const ready = join(root, "ready");
    const stop = join(root, "stop");
    const writer = worker("churn", root, ready, stop);
    await until(() => existsSync(ready));

    const storage = createFileStorage(root);
    const mailbox = new FileMailboxStore(join(root, "mail"));
    const blob = await new MemoryArtifactStore().put("blob 0");
    let events: JournalEvent[] = [];
    let sessions = 0;
    let mail = 0;
    let through = 0;
    const look = async () => {
      // Every read validates what it returns; none may throw.
      const next = await storage.journal.read("busy");
      assert.ok(next.length >= events.length);
      // What was read before is still there, unchanged, in the same place.
      if (events.length > 0) {
        assert.equal(next[events.length - 1]!.id, events.at(-1)!.id);
      }
      events = next;
      const head = await storage.journal.head("busy");
      assert.ok(head !== null && head.sequence >= events.length);

      const listed = await storage.sessions.listSessions!({ limit: 1000 });
      assert.ok(listed.sessions.length >= sessions);
      sessions = listed.sessions.length;
      assert.deepEqual(
        await storage.sessions.getConfig("worker-config"),
        WORKER_CONFIG,
      );

      const snapshot = await storage.projections.load<{ round: number }>(
        "busy",
        "summary",
        1,
      );
      assert.ok(snapshot !== null && snapshot.throughSequence >= through);
      through = snapshot.throughSequence;

      const inbox = await mailbox.read("reader");
      assert.ok(inbox.length >= mail);
      mail = inbox.length;

      assert.equal(await storage.artifacts.has(blob), true);
      assert.equal(
        new TextDecoder().decode(await storage.artifacts.get(blob)),
        "blob 0",
      );
    };

    const first = (await storage.journal.read("busy")).length;
    for (let round = 0; round < 40; round += 1) await look();
    // Keep looking until the writer has provably moved on under the reader.
    await until(async () => {
      await look();
      return events.length >= first + 5;
    });
    await writeFile(stop, "");
    const { rounds } = await finished<{ rounds: number }>(writer);

    await look();
    // session.started plus one append per round; nothing lost, nothing torn.
    assert.equal(events.length, rounds + 1);
    assert.equal(sessions, rounds + 1);
    assert.equal(mail, rounds);
    assert.equal(through, rounds + 1);
  });
});

test("two processes may take turns writing one session", async () => {
  await withRoot(async (root) => {
    // This store appends first, so it holds a cached tail when the other
    // process writes behind its back.
    const journal = new JsonlJournalStore(join(root, "journals"));
    const first = await journal.append("shared", userMessage("from here"));
    const { ids } = await finished<{ ids: string[] }>(
      worker("append", root, "shared", "3"),
    );
    // The cached tail is stale; the append notices and reloads.
    const mine = await journal.append("shared", userMessage("here again"));
    assert.equal(mine.sequence, 5);
    assert.equal(mine.parentId, ids[2]);
    const events = await journal.read("shared");
    assert.deepEqual(
      events.map((event) => event.id),
      [first.id, ...ids, mine.id],
    );
    // A writer that names the head it last saw is refused once another
    // process has moved it.
    const { ids: later } = await finished<{ ids: string[] }>(
      worker("append", root, "shared", "1"),
    );
    await assert.rejects(
      journal.append("shared", userMessage("stale"), {
        expectedHeadId: mine.id,
      }),
      (error) =>
        error instanceof JournalConflictError &&
        error.expectedHeadId === mine.id &&
        error.actualHeadId === later[0],
    );
    assert.equal((await journal.read("shared")).length, 6);
  });
});

test("overlapping appends to one session are not prevented, and the next read rejects them", async () => {
  await withRoot(async (root) => {
    const journal = new JsonlJournalStore(join(root, "journals"));
    const head = await journal.append("shared", userMessage("before"));
    // The other process reads the head, then pauses before it writes.
    const ready = join(root, "ready");
    const go = join(root, "go");
    const other = worker("held-append", root, "shared", ready, go);
    await until(() => existsSync(ready));
    // This process appends in that window, naming the head it expects. The
    // check passes: nothing on disk says another writer is mid-append.
    const mine = await journal.append("shared", userMessage("mine"), {
      expectedHeadId: head.id,
    });
    assert.equal(mine.sequence, 2);
    await writeFile(go, "");
    // The other append also reports success, with the same sequence number.
    const theirs = await finished<{ id: string; seq: number }>(other);
    assert.equal(theirs.seq, 2);

    // Both lines are on disk, whole. Nothing was overwritten or dropped.
    const file = join(root, "journals", storageKey("shared"), "events.jsonl");
    const lines = (await readFile(file, "utf8")).trimEnd().split("\n");
    assert.deepEqual(
      lines.map((line) => (JSON.parse(line) as JournalEvent).id),
      [head.id, mine.id, theirs.id],
    );
    // But the journal is no longer a chain, and every operation says so,
    // from the store that wrote and from a fresh one.
    for (const store of [
      journal,
      new JsonlJournalStore(join(root, "journals")),
    ]) {
      const broken = new RegExp(`non-contiguous sequence at ${theirs.id}`);
      await assert.rejects(store.read("shared"), broken);
      await assert.rejects(store.head("shared"), broken);
      await assert.rejects(
        store.append("shared", userMessage("after")),
        broken,
      );
    }
    assert.equal(
      (await readFile(file, "utf8")).trimEnd().split("\n").length,
      3,
    );
    // Other sessions on the root are unaffected.
    await journal.append("other", userMessage("fine"));
    assert.equal((await journal.read("other")).length, 1);
    // Removing the later of the two lines is the repair.
    await writeFile(file, `${lines.slice(0, 2).join("\n")}\n`);
    validateChain("shared", await journal.read("shared"));
    assert.equal(
      (await journal.append("shared", userMessage("ok"))).sequence,
      3,
    );
  });
});

test("a temporary file left by a crash does not block the next write", async () => {
  await withRoot(async (root) => {
    // A deterministic runtime names its temporary files the same way after
    // a restart. A leftover from the crashed run must not be in the way.
    const leftover = async (path: string) => {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, "{partial");
    };
    const key = (id: string) => storageKey(id);

    const catalogRoot = join(root, "catalog");
    const configPath = join(catalogRoot, "configs", `${key("c1")}.json`);
    await leftover(`${configPath}.${key("catalog_1")}.tmp`);
    const catalog = new FileSessionCatalog(catalogRoot, fixedRuntime());
    await catalog.putConfig({ ...WORKER_CONFIG, id: "c1" });
    assert.equal((await catalog.getConfig("c1"))!.id, "c1");

    const artifactRoot = join(root, "artifacts");
    const ref = await new MemoryArtifactStore().put("payload");
    const artifactPath = join(artifactRoot, ref.sha256.slice(0, 2), ref.sha256);
    await leftover(`${artifactPath}.${key("artifact_1")}.tmp`);
    const artifacts = new FileArtifactStore(artifactRoot, fixedRuntime());
    assert.deepEqual(await artifacts.put("payload"), ref);
    assert.equal(await artifacts.has(ref), true);

    const projectionRoot = join(root, "projections");
    const projectionPath = join(
      projectionRoot,
      key("s1"),
      `${key("summary")}-v1.json`,
    );
    await leftover(`${projectionPath}.${key("projection_1")}.tmp`);
    const projections = new FileProjectionStore(projectionRoot, fixedRuntime());
    await projections.save({
      name: "summary",
      version: 1,
      sessionId: "s1",
      throughSequence: 0,
      throughEventId: null,
      state: { ok: true },
    });
    assert.deepEqual((await projections.load("s1", "summary", 1))!.state, {
      ok: true,
    });

    const mailRoot = join(root, "mail");
    await leftover(join(mailRoot, `${key("mailbox_1")}.tmp`));
    const mailbox = new FileMailboxStore(mailRoot, fixedRuntime());
    await mailbox.send({
      id: "m1",
      senderSessionId: "a",
      recipientSessionId: "b",
      createdAt: "2026-01-01T00:00:00.000Z",
      body: { type: "message", content: [{ type: "text", text: "hi" }] },
    });
    assert.equal((await mailbox.read("b")).length, 1);
  });
});

test("stores that share a counter runtime can write the same value at once", async () => {
  await withRoot(async (root) => {
    // Two instances whose runtimes hand out the same ids, as two processes
    // started from one deterministic runtime do.
    for (let round = 0; round < 25; round += 1) {
      const config = { ...WORKER_CONFIG, id: `config-${round}` };
      const catalogs = [
        new FileSessionCatalog(join(root, "catalog"), fixedRuntime()),
        new FileSessionCatalog(join(root, "catalog"), fixedRuntime()),
      ];
      await Promise.all(catalogs.map((catalog) => catalog.putConfig(config)));
      assert.deepEqual(await catalogs[0]!.getConfig(config.id), config);

      const stores = [
        new FileArtifactStore(join(root, "artifacts"), fixedRuntime()),
        new FileArtifactStore(join(root, "artifacts"), fixedRuntime()),
      ];
      const [left, right] = await Promise.all(
        stores.map((store) => store.put(`payload ${round}`)),
      );
      assert.deepEqual(left, right);
      assert.equal(
        new TextDecoder().decode(await stores[0]!.get(left!)),
        `payload ${round}`,
      );

      const projections = [
        new FileProjectionStore(join(root, "projections"), fixedRuntime()),
        new FileProjectionStore(join(root, "projections"), fixedRuntime()),
      ];
      await Promise.all(
        projections.map((store, index) =>
          store.save({
            name: "summary",
            version: 1,
            sessionId: `s-${round}`,
            throughSequence: 0,
            throughEventId: null,
            state: { writer: index },
          }),
        ),
      );
      // Last replacement wins; either is a whole snapshot.
      const saved = await projections[0]!.load<{ writer: number }>(
        `s-${round}`,
        "summary",
        1,
      );
      assert.ok(saved!.state.writer === 0 || saved!.state.writer === 1);
    }
  });
});

test("the file storage profile keeps its values and says the rule per port", () => {
  const { profile } = createFileStorage("unused-root");
  // The declared values are what they were before the notes were rewritten.
  assert.deepEqual(
    [
      profile.journal.coordination,
      profile.artifacts.coordination,
      profile.projections.coordination,
      profile.sessions.coordination,
      new FileMailboxStore("unused-root").profile.coordination,
    ],
    [
      "single_instance",
      "multi_process",
      "multi_process",
      "multi_process",
      "single_instance",
    ],
  );
  assert.match(profile.journal.notes!, /One writer per session at a time/);
  assert.match(
    new FileMailboxStore("unused-root").profile.notes!,
    /One writing process per root/,
  );
});
