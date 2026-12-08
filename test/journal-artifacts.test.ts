import assert from "node:assert/strict";
import { appendFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createHash } from "node:crypto";
import {
  ArtifactIntegrityError,
  JournalConflictError,
  MemoryArtifactStore,
  MemoryJournalStore,
} from "../src/index.js";
import { FileArtifactStore, JsonlJournalStore } from "../src/node.js";

test("memory journal creates a linear causal chain and enforces expected heads", async () => {
  const store = new MemoryJournalStore();
  const first = await store.append(
    "session-1",
    { category: "control", type: "test.first", data: { value: 1 } },
    { expectedHeadId: null },
  );
  const second = await store.append(
    "session-1",
    { category: "trace", type: "test.second", data: { value: 2 } },
    { expectedHeadId: first.id },
  );

  assert.equal(first.sequence, 1);
  assert.equal(second.sequence, 2);
  assert.equal(second.parentId, first.id);
  await assert.rejects(
    store.append(
      "session-1",
      { category: "trace", type: "test.conflict", data: {} },
      { expectedHeadId: first.id },
    ),
    JournalConflictError,
  );
});

test("memory journal defensively clones inputs and outputs", async () => {
  const store = new MemoryJournalStore();
  const input = { nested: { value: 1 } };
  const appended = await store.append("immutable", {
    category: "trace",
    type: "immutable.event",
    data: input,
  });
  input.nested.value = 2;
  (appended.data as typeof input).nested.value = 3;
  const read = await store.read("immutable");
  (read[0]!.data as typeof input).nested.value = 4;

  assert.deepEqual((await store.head("immutable"))?.data, {
    nested: { value: 1 },
  });
});

test("journals reject values that cannot round-trip through JSON", async () => {
  const store = new MemoryJournalStore();
  await assert.rejects(
    store.append("invalid", {
      category: "trace",
      type: "invalid.undefined",
      data: { value: undefined },
    }),
    /not JSON-serializable/,
  );
  await assert.rejects(
    store.append("invalid", {
      category: "trace",
      type: "invalid.number",
      data: { value: Number.NaN },
    }),
    /non-finite/,
  );
  const sparse = new Array(1);
  await assert.rejects(
    store.append("invalid", {
      category: "trace",
      type: "invalid.sparse",
      data: { value: sparse },
    }),
    /must not contain holes/,
  );
  await assert.rejects(
    store.append("invalid", {
      category: "trace",
      type: "invalid.negative-zero",
      data: { value: -0 },
    }),
    /negative zero/,
  );
  await assert.rejects(
    store.append("invalid", {
      category: "trace",
      type: "invalid.symbol-key",
      data: { value: { [Symbol("hidden")]: true } },
    }),
    /symbol keys/,
  );
  await assert.rejects(
    store.append("invalid", {
      category: "invented" as never,
      type: "invalid.envelope",
      data: {},
    }),
    /invalid category/,
  );
});

test("jsonl journal persists unknown events without rewriting earlier bytes", async () => {
  const root = await mkdtemp(join(tmpdir(), "harness-journal-"));
  try {
    const store = new JsonlJournalStore(root);
    await store.append("session/with spaces", {
      category: "trace",
      type: "future.vendor.event",
      version: 99,
      data: { arbitrary: ["shape", 42] },
    });
    const eventPath = join(
      root,
      createHash("sha256").update("session/with spaces", "utf8").digest("hex"),
      "events.jsonl",
    );
    const before = await readFile(eventPath, "utf8");
    await store.append("session/with spaces", {
      category: "control",
      type: "another.event",
      data: {},
    });
    const after = await readFile(eventPath, "utf8");

    assert.ok(after.startsWith(before));
    const events = await store.read("session/with spaces");
    assert.equal(events[0]?.type, "future.vendor.event");
    assert.deepEqual(events[0]?.data, { arbitrary: ["shape", 42] });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("jsonl journal linearizes concurrent appends", async () => {
  const root = await mkdtemp(join(tmpdir(), "harness-concurrency-"));
  try {
    const store = new JsonlJournalStore(root);
    await Promise.all(
      Array.from({ length: 20 }, (_, index) =>
        store.append("concurrent", {
          category: "trace",
          type: "concurrent.event",
          data: { index },
        }),
      ),
    );
    const events = await store.read("concurrent");
    assert.equal(events.length, 20);
    assert.deepEqual(
      events.map((event) => event.sequence),
      Array.from({ length: 20 }, (_, index) => index + 1),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("jsonl journal ignores and heals a torn tail line", async () => {
  const root = await mkdtemp(join(tmpdir(), "harness-torn-"));
  try {
    const store = new JsonlJournalStore(root);
    await store.append("torn", {
      category: "trace",
      type: "torn.one",
      data: { index: 1 },
    });
    const second = await store.append("torn", {
      category: "trace",
      type: "torn.two",
      data: { index: 2 },
    });
    const eventPath = join(
      root,
      createHash("sha256").update("torn", "utf8").digest("hex"),
      "events.jsonl",
    );
    // A crash mid-append leaves a partial final line with no newline.
    await appendFile(eventPath, '{"id":"torn-partial","sessionId":"torn"');

    const restarted = new JsonlJournalStore(root);
    assert.equal((await restarted.read("torn")).length, 2);
    assert.equal((await restarted.head("torn"))?.type, "torn.two");

    const third = await restarted.append("torn", {
      category: "trace",
      type: "torn.three",
      data: { index: 3 },
    });
    assert.equal(third.sequence, 3);
    assert.equal(third.parentId, second.id);
    const contents = await readFile(eventPath, "utf8");
    assert.ok(contents.endsWith("\n"));
    assert.ok(!contents.includes("torn-partial"));
    assert.equal(
      contents.split("\n").filter((line) => line.length > 0).length,
      3,
    );
    // The pre-crash instance converges despite its stale append cache.
    assert.equal((await store.read("torn")).length, 3);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("jsonl journal keeps a whole last line that lost only its newline", async () => {
  const root = await mkdtemp(join(tmpdir(), "harness-unterminated-"));
  try {
    const store = new JsonlJournalStore(root);
    const first = await store.append("cut", {
      category: "trace",
      type: "cut.one",
      data: { index: 1 },
    });
    const second = await store.append("cut", {
      category: "trace",
      type: "cut.two",
      data: { index: 2 },
    });
    const eventPath = join(
      root,
      createHash("sha256").update("cut", "utf8").digest("hex"),
      "events.jsonl",
    );
    // A crash that persisted every byte of the last line but its newline.
    const whole = await readFile(eventPath, "utf8");
    assert.ok(whole.endsWith("}\n"));
    await writeFile(eventPath, whole.slice(0, -1));

    // The event is whole, so it is read; from a fresh store and from the
    // one that wrote it, whose cached tail no longer matches the file.
    for (const journal of [new JsonlJournalStore(root), store]) {
      await writeFile(eventPath, whole.slice(0, -1));
      assert.deepEqual(
        (await journal.read("cut")).map((event) => event.id),
        [first.id, second.id],
      );
      assert.equal((await journal.head("cut"))?.id, second.id);

      // The next append must not run into the unterminated line: an event
      // that was readable stays readable.
      const third = await journal.append(
        "cut",
        { category: "trace", type: "cut.three", data: { index: 3 } },
        { expectedHeadId: second.id },
      );
      assert.equal(third.sequence, 3);
      assert.equal(third.parentId, second.id);
      assert.deepEqual(
        (await journal.read("cut")).map((event) => event.id),
        [first.id, second.id, third.id],
      );
      const contents = await readFile(eventPath, "utf8");
      assert.equal(contents, `${whole}${JSON.stringify(third)}\n`);
      // The cached tail is right afterwards: one more append lands cleanly.
      const fourth = await journal.append("cut", {
        category: "trace",
        type: "cut.four",
        data: { index: 4 },
      });
      assert.equal(fourth.parentId, third.id);
      assert.equal((await new JsonlJournalStore(root).read("cut")).length, 4);
    }

    // A first line with no newline is kept the same way.
    const lonePath = join(
      root,
      createHash("sha256").update("lone", "utf8").digest("hex"),
      "events.jsonl",
    );
    const only = await store.append("lone", {
      category: "trace",
      type: "lone.one",
      data: {},
    });
    await writeFile(lonePath, JSON.stringify(only));
    const next = await new JsonlJournalStore(root).append("lone", {
      category: "trace",
      type: "lone.two",
      data: {},
    });
    assert.equal(next.parentId, only.id);
    assert.deepEqual(
      (await store.read("lone")).map((event) => event.id),
      [only.id, next.id],
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("jsonl journal still rejects interior corruption", async () => {
  const root = await mkdtemp(join(tmpdir(), "harness-corrupt-"));
  try {
    const store = new JsonlJournalStore(root);
    await store.append("corrupt", {
      category: "trace",
      type: "corrupt.one",
      data: {},
    });
    await store.append("corrupt", {
      category: "trace",
      type: "corrupt.two",
      data: {},
    });
    const eventPath = join(
      root,
      createHash("sha256").update("corrupt", "utf8").digest("hex"),
      "events.jsonl",
    );
    const lines = (await readFile(eventPath, "utf8")).split("\n");
    lines[0] = "garbage that is not a torn tail";
    await writeFile(eventPath, lines.join("\n"));

    const restarted = new JsonlJournalStore(root);
    await assert.rejects(restarted.read("corrupt"), /invalid journal JSON/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("async stores snapshot mutable inputs before yielding", async () => {
  const root = await mkdtemp(join(tmpdir(), "harness-snapshot-"));
  try {
    const journal = new JsonlJournalStore(root);
    const data = { nested: { value: 1 } };
    const append = journal.append("snapshot", {
      category: "trace",
      type: "snapshot.event",
      data,
    });
    data.nested.value = 2;
    await append;
    assert.deepEqual((await journal.read("snapshot"))[0]?.data, {
      nested: { value: 1 },
    });

    const artifacts = new FileArtifactStore(join(root, "artifacts"));
    const mutableBytes = new Uint8Array([1, 2, 3]);
    const put = artifacts.put(mutableBytes);
    mutableBytes[0] = 9;
    const ref = await put;
    assert.deepEqual([...(await artifacts.get(ref))], [1, 2, 3]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("artifact stores are content addressed and idempotent", async () => {
  const memory = new MemoryArtifactStore();
  const one = await memory.put("same bytes", { mediaType: "text/plain" });
  const two = await memory.put("same bytes", { mediaType: "text/plain" });
  assert.equal(one.sha256, two.sha256);
  assert.equal(new TextDecoder().decode(await memory.get(one)), "same bytes");
  await assert.rejects(
    memory.get({ ...one, bytes: one.bytes + 1 }),
    ArtifactIntegrityError,
  );

  const root = await mkdtemp(join(tmpdir(), "harness-artifacts-"));
  try {
    const files = new FileArtifactStore(root);
    const fileRef = await files.put("same bytes", { mediaType: "text/plain" });
    assert.equal(fileRef.sha256, one.sha256);
    assert.equal(await files.has(fileRef), true);
    assert.equal(
      new TextDecoder().decode(await files.get(fileRef)),
      "same bytes",
    );
    const path = join(root, fileRef.sha256.slice(0, 2), fileRef.sha256);
    await import("node:fs/promises").then(({ writeFile }) =>
      writeFile(path, "corrupted"),
    );
    await assert.rejects(files.get(fileRef), ArtifactIntegrityError);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("filesystem journal identifiers cannot traverse the storage root", async () => {
  const base = await mkdtemp(join(tmpdir(), "harness-paths-"));
  const root = join(base, "store");
  try {
    const store = new JsonlJournalStore(root);
    await store.append("..", {
      category: "trace",
      type: "safe.path",
      data: {},
    });
    assert.equal((await store.read("..")).length, 1);
    await assert.rejects(readFile(join(base, "events.jsonl")), {
      code: "ENOENT",
    });
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("artifact stores reject forged content-addressed paths", async () => {
  const store = new FileArtifactStore("/private/tmp/unused-artifact-store");
  await assert.rejects(
    store.get({
      sha256: "../../escape",
      uri: "sha256:../../escape",
      bytes: 1,
      mediaType: "text/plain",
    }),
    /64 lowercase hexadecimal/,
  );
});
