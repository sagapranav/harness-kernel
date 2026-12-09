// A separate process that uses the file adapters, for
// `test/storage-processes.test.ts`. Not a test itself: the test spawns it as
// `node dist/test/support/storage-worker.js <mode> <root> ...`.
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  SessionManager,
  defaultRuntime,
  runAgentLoop,
  userMessage,
  type ActionExecutor,
  type ArtifactRef,
  type ImmutableRunConfig,
  type RuntimeServices,
} from "../../src/index.js";
import { scriptedModel } from "../../src/testing.js";
import {
  FileMailboxStore,
  JsonlJournalStore,
  createFileStorage,
} from "../../src/node.js";

/** The one config every worker registers, so the catalog sees it many times. */
const WORKER_CONFIG: ImmutableRunConfig = {
  id: "worker-config",
  version: 1,
  createdAt: "2026-01-01T00:00:00.000Z",
  provider: { provider: "test", model: "test-model" },
  tools: [{ name: "save", description: "s", inputSchema: { type: "object" } }],
};

/** Content every worker stores, so one artifact is written by all of them. */
const SHARED_ARTIFACT = "the same bytes from every worker";

/** Long enough that a line is not written in one small burst. */
const PADDING = "x".repeat(4096);

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

/**
 * Runs one whole session the way a fleet worker does: registers the shared
 * config, creates its own session, runs the loop with a tool that stores
 * artifacts, and saves a projection. Prints the artifact refs it stored.
 */
async function fleet(root: string, sessionId: string, turns: number) {
  const storage = createFileStorage(root);
  const sessions = new SessionManager(storage.journal, storage.sessions);
  await sessions.create(WORKER_CONFIG, { id: sessionId });
  await storage.journal.append(sessionId, userMessage(`work for ${sessionId}`));
  const refs: ArtifactRef[] = [];
  const actions: ActionExecutor = {
    async execute(invocation) {
      const own = await storage.artifacts.put(
        `${sessionId} ${invocation.call.id}`,
      );
      const shared = await storage.artifacts.put(SHARED_ARTIFACT);
      refs.push(own, shared);
      return {
        invocationId: invocation.invocationId,
        status: "succeeded",
        content: [{ type: "text", text: PADDING }],
        evidenceRefs: [own, shared],
      };
    },
  };
  const outcome = await runAgentLoop({
    sessionId,
    config: WORKER_CONFIG,
    journal: storage.journal,
    model: scriptedModel([
      ...Array.from({ length: turns }, (_, turn) => ({
        toolCalls: [{ id: `call-${turn}`, name: "save" }],
      })),
      "done",
    ]),
    actions,
  });
  const events = await storage.journal.read(sessionId);
  await storage.projections.save({
    name: "summary",
    version: 1,
    sessionId,
    throughSequence: events.at(-1)!.sequence,
    throughEventId: events.at(-1)!.id,
    state: { events: events.length },
  });
  process.stdout.write(JSON.stringify({ outcome, refs }));
}

/**
 * Writes to every file-backed port until `<stopFile>` exists: appends to
 * one session, creates sessions, stores artifacts, replaces a projection and
 * sends mail. Touches `<readyFile>` after the first round.
 */
async function churn(root: string, readyFile: string, stopFile: string) {
  const storage = createFileStorage(root);
  const sessions = new SessionManager(storage.journal, storage.sessions);
  const mailbox = new FileMailboxStore(join(root, "mail"));
  await sessions.create(WORKER_CONFIG, { id: "busy" });
  let round = 0;
  while (!existsSync(stopFile)) {
    const event = await storage.journal.append(
      "busy",
      userMessage(`${round} ${PADDING}`),
    );
    await sessions.create(WORKER_CONFIG, { id: `made-${round}` });
    await storage.artifacts.put(`blob ${round}`);
    await storage.projections.save({
      name: "summary",
      version: 1,
      sessionId: "busy",
      throughSequence: event.sequence,
      throughEventId: event.id,
      state: { padding: PADDING, round },
    });
    await mailbox.send({
      id: `mail-${round}`,
      senderSessionId: "busy",
      recipientSessionId: "reader",
      createdAt: defaultRuntime.nowIso(),
      body: { type: "message", content: [{ type: "text", text: PADDING }] },
    });
    round += 1;
    if (round === 1) writeFileSync(readyFile, "");
    await sleep(1);
  }
  process.stdout.write(JSON.stringify({ rounds: round }));
}

/** Appends `count` events to one session and prints the ids it wrote. */
async function append(root: string, sessionId: string, count: number) {
  const journal = new JsonlJournalStore(join(root, "journals"));
  const ids: string[] = [];
  for (let index = 0; index < count; index += 1) {
    ids.push((await journal.append(sessionId, userMessage(`n${index}`))).id);
  }
  process.stdout.write(JSON.stringify({ ids }));
}

/**
 * Appends one event, but stops between reading the head and writing the
 * line until `<goFile>` exists: the window in which another writer of the
 * same session goes unnoticed. The runtime's `createId` is the only code
 * the journal runs in that window, so the pause lives there.
 */
async function heldAppend(
  root: string,
  sessionId: string,
  readyFile: string,
  goFile: string,
) {
  const runtime: RuntimeServices = {
    ...defaultRuntime,
    createId(prefix) {
      if (prefix === "evt") {
        writeFileSync(readyFile, "");
        while (!existsSync(goFile)) sleepSync(5);
      }
      return defaultRuntime.createId(prefix);
    },
  };
  const journal = new JsonlJournalStore(join(root, "journals"), runtime);
  const event = await journal.append(sessionId, {
    category: "trace",
    type: "test.held",
    turnId: null,
    data: {},
  });
  process.stdout.write(JSON.stringify({ id: event.id, seq: event.sequence }));
}

const [mode, root, ...rest] = process.argv.slice(2);
if (mode === "fleet") await fleet(root!, rest[0]!, Number(rest[1]));
else if (mode === "churn") await churn(root!, rest[0]!, rest[1]!);
else if (mode === "append") await append(root!, rest[0]!, Number(rest[1]));
else if (mode === "held-append") {
  await heldAppend(root!, rest[0]!, rest[1]!, rest[2]!);
} else {
  process.stderr.write(`unknown mode: ${String(mode)}\n`);
  process.exit(2);
}
