import assert from "node:assert/strict";
import test from "node:test";
import {
  EVENT_TYPES,
  eventData,
  type JournalEvent,
  type KernelEventDataMap,
  type KernelEventType,
} from "../src/index.js";
import * as events from "../src/events.js";
import { kitchenSink } from "./support/kitchen-sink.js";

const ALL_TYPES = Object.values(EVENT_TYPES) as KernelEventType[];

test("eventData reads every event the kernel writes, and only as its own type", async () => {
  const sink = await kitchenSink();
  const all = [...sink.events, ...sink.childEvents];
  // The fixture reaches every event type and every outcome status, so the
  // check below cannot pass by not looking.
  assert.deepEqual(
    [...new Set(all.map((event) => event.type))].sort(),
    [...ALL_TYPES].sort(),
  );
  assert.deepEqual(
    [...new Set(sink.outcomes.map((outcome) => outcome.status))].sort(),
    ["cancelled", "checkpointed", "completed", "failed", "limited"],
  );

  for (const event of all) {
    const type = event.type as KernelEventType;
    const data = eventData(event, type);
    assert.notEqual(
      data,
      null,
      `${event.type} #${event.sequence}: ${JSON.stringify(event.data)}`,
    );
    // The event's own data, not a copy.
    assert.equal(data, event.data);
    // Asking for any other type is a miss, whatever the data looks like.
    for (const other of ALL_TYPES) {
      if (other !== type) assert.equal(eventData(event, other), null);
    }
  }
});

test("eventData narrows the data to the type that was asked for", async () => {
  const sink = await kitchenSink();
  // These reads compile without a cast; that is the point of the helper.
  const limits: string[] = [];
  const held: string[] = [];
  const failures: unknown[] = [];
  const tools: string[] = [];
  for (const event of sink.events) {
    const done = eventData(event, EVENT_TYPES.runCompleted);
    if (done !== null && done.outcome.status === "limited") {
      limits.push(`${done.outcome.kind ?? "turns"}:${done.outcome.limit}`);
    }
    if (done !== null && done.outcome.status === "checkpointed") {
      for (const call of done.outcome.heldCalls ?? []) {
        held.push(call.idempotencyKey);
      }
    }
    const completed = eventData(event, EVENT_TYPES.modelCallCompleted);
    if (completed?.failure !== undefined) failures.push(completed.failure);
    const started = eventData(event, EVENT_TYPES.actionStarted);
    if (started !== null) tools.push(started.invocation.call.name);
  }
  assert.deepEqual(limits, ["model_calls:1", "turns:0"]);
  assert.deepEqual(held, ["sink:call-held"]);
  assert.deepEqual(failures, [
    {
      detail: { status: 429 },
      latencyMs: 20,
      telemetry: { requestId: "req-1", costUsd: 0.001 },
    },
  ]);
  assert.equal(tools.length, 6);

  const first: KernelEventDataMap["session.started"] | null = eventData(
    sink.events[0]!,
    EVENT_TYPES.sessionStarted,
  );
  assert.equal(first?.session.id, "sink");
});

test("eventData returns null for data that is not the type's shape", async () => {
  const sink = await kitchenSink();
  const sample = (type: KernelEventType): JournalEvent => {
    const event = [...sink.events, ...sink.childEvents].find(
      (candidate) => candidate.type === type,
    );
    assert.ok(event !== undefined, `no ${type} in the fixture`);
    return structuredClone(event);
  };
  // For each type: remove or damage one field a reader relies on.
  const damage: { [T in KernelEventType]: (data: any) => void } = {
    "session.started": (data) => delete data.session.configId,
    "message.appended": (data) => (data.message.role = "narrator"),
    "context.compacted": (data) => (data.scope = "global"),
    "model.call.started": (data) => delete data.contextThroughEventId,
    "model.call.completed": (data) => delete data.telemetry.usage,
    "model.call.interrupted": (data) => (data.phase = "later"),
    "model.protocol.error": (data) => (data.error = 500),
    "action.started": (data) => delete data.invocation.call,
    "action.completed": (data) => (data.receipt.status = "done"),
    "authorization.decided": (data) => (data.decision = "maybe"),
    "authorization.requested": (data) => delete data.callId,
    "budget.exceeded": (data) => (data.usage = null),
    "child.started": (data) => delete data.forkEventId,
    "child.completed": (data) => delete data.result.evidenceRefs,
    "mailbox.message.received": (data) => delete data.mailboxMessage,
    "run.completed": (data) => delete data.outcome.turns,
    "feedback.recorded": (data) => delete data.feedback.value,
    "evaluation.recorded": (data) => (data.evaluation.outcome = "skipped"),
    "environment.recorded": (data) => (data.environment = "linux"),
    "workspace.changed": (data) => delete data.change.path,
  };
  for (const type of ALL_TYPES) {
    const event = sample(type);
    assert.notEqual(eventData(event, type), null, type);
    damage[type](event.data);
    assert.equal(eventData(event, type), null, `damaged ${type}`);
    // Data that is not an object at all, and no data.
    for (const data of [null, undefined, "text", 7, [], [event.data]]) {
      assert.equal(eventData({ type, data }, type), null);
    }
  }

  // A deny must say why; an optional field of the wrong kind is a miss.
  const denied = sample("authorization.decided");
  denied.data.decision = "deny";
  delete denied.data.reason;
  assert.equal(eventData(denied, "authorization.decided"), null);
  const outcome = sample("run.completed");
  (outcome.data.outcome as Record<string, unknown>).status = "limited";
  assert.equal(eventData(outcome, "run.completed"), null);

  // Optional fields the kernel writes inside the values an event carries
  // are checked too: each of these is one field of the wrong kind.
  const nested: Array<[KernelEventType, (data: any) => void]> = [
    ["run.completed", (data) => (data.outcome.turns = -1.5)],
    [
      "run.completed",
      (data) =>
        (data.outcome = {
          status: "checkpointed",
          turns: 1,
          reason: "r",
          heldCalls: "call-1",
        }),
    ],
    [
      "run.completed",
      (data) =>
        (data.outcome = {
          status: "checkpointed",
          turns: 1,
          reason: "r",
          heldCalls: [{ callId: "c", idempotencyKey: 5, requestEventId: "e" }],
        }),
    ],
    [
      "run.completed",
      (data) =>
        (data.outcome = {
          status: "checkpointed",
          turns: 1,
          reason: "r",
          heldCallIds: [7],
        }),
    ],
    [
      "run.completed",
      (data) =>
        (data.outcome = {
          status: "completed",
          turns: 1,
          completedByCallIds: { a: 1 },
        }),
    ],
    [
      "run.completed",
      (data) =>
        (data.outcome = { status: "limited", turns: 1, limit: 3, kind: 42 }),
    ],
    ["model.call.completed", (data) => (data.telemetry.costUsd = "1")],
    ["model.call.completed", (data) => (data.telemetry.requestId = 5)],
    ["model.call.completed", (data) => (data.failure = { invalid: 5 })],
    ["model.call.completed", (data) => (data.failure = { invalid: [5] })],
    ["model.call.completed", (data) => (data.failure = { latencyMs: "9" })],
    ["model.call.completed", (data) => (data.failure = { telemetry: "x" })],
    ["model.call.completed", (data) => (data.failure = { unpriced: {} })],
    [
      "model.call.completed",
      (data) => (data.providerSnapshot = { provider: "p", rawArtifact: 5 }),
    ],
    ["message.appended", (data) => (data.message.metadata = "x")],
    ["action.started", (data) => (data.invocation.idempotencyKey = 5)],
    ["action.started", (data) => delete data.invocation.call.type],
    ["action.completed", (data) => (data.receipt.completesRun = "yes")],
    ["action.completed", (data) => (data.receipt.evidenceRefs = "x")],
    ["action.completed", (data) => (data.receipt.invocationId = "other")],
    ["session.started", (data) => (data.session.parentSessionId = 5)],
    ["session.started", (data) => (data.session.forkEventId = null)],
    ["context.compacted", (data) => (data.evidenceRefs = [5])],
    ["context.compacted", (data) => (data.model = 7)],
    ["budget.exceeded", (data) => (data.limit = -1)],
    ["budget.exceeded", (data) => (data.usage.costUsd = -5)],
    [
      "model.call.started",
      (data) =>
        (data.fingerprintChange = {
          layer: "x",
          history: "y",
          previousEventId: "e",
          expectedRebuild: 5,
        }),
    ],
    ["child.completed", (data) => (data.result.evidenceRefs = [1])],
    ["child.completed", (data) => (data.result.confidence = "high")],
    ["workspace.changed", (data) => (data.change.afterSha256 = 5)],
  ];
  nested.forEach(([type, harm], index) => {
    const event = sample(type);
    harm(event.data);
    assert.equal(eventData(event, type), null, `nested ${index}: ${type}`);
  });
  // Good values of the same fields read, and so do a failure's free-form
  // `detail` and a field this version does not know.
  const failed = sample("model.call.completed");
  Object.assign(failed.data as object, {
    error: "x",
    failure: {
      detail: 5,
      latencyMs: 9,
      telemetry: { requestId: "r" },
      invalid: ["one"],
      unpriced: "why",
      added: true,
    },
  });
  assert.notEqual(eventData(failed, "model.call.completed"), null);
  const held = sample("run.completed");
  Object.assign(held.data as object, {
    outcome: {
      status: "checkpointed",
      turns: 0,
      reason: "r",
      awaiting: "authorization",
      heldCallIds: ["c"],
      heldCalls: [{ callId: "c", idempotencyKey: "s:c", requestEventId: "e" }],
    },
  });
  assert.notEqual(eventData(held, "run.completed"), null);

  // An unknown type, a host event, and a non-event never throw.
  const host = { type: "browser.navigation.completed", data: { url: "x" } };
  assert.equal(eventData(host, "run.completed"), null);
  assert.equal(
    eventData(host, "browser.navigation.completed" as KernelEventType),
    null,
  );
  assert.equal(eventData(host, "constructor" as KernelEventType), null);
  assert.equal(
    eventData(null as unknown as JournalEvent, "run.completed"),
    null,
  );

  // Nor does an object whose reads throw: a getter on `type` or `data`, a
  // getter inside the data, a revoked proxy.
  const throwing = (key: string, rest: object = {}) =>
    Object.defineProperty({ ...rest }, key, {
      get() {
        throw new Error(`${key} cannot be read`);
      },
      enumerable: true,
    });
  const revoked = () => {
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    return proxy;
  };
  for (const hostile of [
    throwing("type", { data: {} }),
    throwing("data", { type: "run.completed" }),
    { type: "run.completed", data: throwing("outcome") },
    { type: "run.completed", data: { outcome: throwing("status") } },
    { type: "run.completed", data: revoked() },
    revoked(),
  ]) {
    assert.equal(
      eventData(hostile as unknown as JournalEvent, "run.completed"),
      null,
    );
  }

  // Fields from a newer writer are ignored, not rejected.
  const newer = sample("run.completed");
  (newer.data as Record<string, unknown>).addedLater = { anything: true };
  assert.notEqual(eventData(newer, "run.completed"), null);
});

test("the events subpath exports only the helper", () => {
  assert.deepEqual(Object.keys(events), ["eventData"]);
});
