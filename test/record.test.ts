import assert from "node:assert/strict";
import test from "node:test";
import {
  assertEvaluationRecord,
  environmentEvent,
  evaluationEvent,
  evaluationProjection,
  EVENT_TYPES,
  feedbackEvent,
  foldProjection,
  MemoryJournalStore,
  messageEvent,
  projectContext,
  workspaceChangeEvent,
  type ArtifactRef,
  type EnvironmentRecord,
  type EvaluationRecord,
  type FeedbackRecord,
  type WorkspaceChange,
} from "../src/index.js";

const sessionId = "record-session";

function artifact(character: string, mediaType = "text/plain"): ArtifactRef {
  const sha256 = character.repeat(64);
  return { sha256, uri: `sha256:${sha256}`, bytes: 12, mediaType };
}

const rating: FeedbackRecord = {
  target: { sessionId, turnId: "turn-1" },
  author: { kind: "human", id: "reviewer-7" },
  kind: "rating",
  value: 4,
  comment: "Right fix, slow route.",
};

const testsPassed: EvaluationRecord = {
  evaluator: { kind: "code", id: "unit-tests", version: "1.4.0" },
  target: { sessionId },
  outcome: "evaluated",
  scores: { passedTests: 41, failedTests: 0, flaky: false },
  passed: true,
  evidenceRefs: [artifact("a")],
};

const judgeAbstained: EvaluationRecord = {
  evaluator: {
    kind: "model",
    id: "style-judge",
    version: "3",
    model: { provider: "anthropic", model: "claude-judge" },
    promptHash: "f".repeat(64),
  },
  target: { sessionId, eventId: "event-9" },
  outcome: "not_evaluated",
  scores: { style: null },
  explanation: "The judge response was not valid JSON.",
  evidenceRefs: [],
};

const environment: EnvironmentRecord = {
  imageDigest: `sha256:${"1".repeat(64)}`,
  repository: {
    commit: "9f2c1e7",
    url: "https://example.com/repo.git",
    ref: "main",
  },
  uncommittedDiff: artifact("b", "text/x-diff"),
  workspaceSnapshot: artifact("c", "application/x-tar"),
  resourceLimits: { cpuCores: 2, memoryBytes: 4_294_967_296, gpuCount: 0 },
  networkPolicy: { mode: "allowlist", allowedHosts: ["registry.npmjs.org"] },
  harness: { name: "example-harness", version: "0.9.0" },
  metadata: { region: "eu-west-1" },
};

const change: WorkspaceChange = {
  path: "src/a.ts",
  beforeSha256: "d".repeat(64),
  afterSha256: "e".repeat(64),
  diff: artifact("f", "text/x-diff"),
  invocationId: "invocation-3",
};

test("run-record builders produce trace events that never enter context", async () => {
  const built = [
    [feedbackEvent(rating, "turn-2"), EVENT_TYPES.feedbackRecorded],
    [evaluationEvent(testsPassed), EVENT_TYPES.evaluationRecorded],
    [environmentEvent(environment), EVENT_TYPES.environmentRecorded],
    [workspaceChangeEvent(change, "turn-1"), EVENT_TYPES.workspaceChanged],
  ] as const;
  assert.deepEqual(
    built.map(([, type]) => type),
    [
      "feedback.recorded",
      "evaluation.recorded",
      "environment.recorded",
      "workspace.changed",
    ],
  );

  const journal = new MemoryJournalStore();
  await journal.append(
    sessionId,
    messageEvent({
      id: "m1",
      role: "user",
      createdAt: "2026-01-01T00:00:00.000Z",
      content: [{ type: "text", text: "Fix the bug." }],
    }),
  );
  for (const [input, type] of built) {
    assert.equal(input.type, type);
    assert.equal(input.category, "trace");
    assert.equal(input.affectsContext, false);
    await journal.append<unknown>(sessionId, input);
  }
  assert.equal(built[0][0].turnId, "turn-2");
  assert.equal(built[1][0].turnId, null);
  assert.deepEqual(built[0][0].data, { feedback: rating });
  assert.deepEqual(built[1][0].data, { evaluation: testsPassed });
  assert.deepEqual(built[2][0].data, { environment });
  assert.deepEqual(built[3][0].data, { change });

  // Payloads survive a durable JSON round trip unchanged.
  const events = await journal.read(sessionId);
  assert.deepEqual(
    events.slice(1).map((event) => event.data),
    built.map(([input]) => input.data),
  );
  // The model-facing view is the user message and nothing else: no record
  // text, and no evaluation evidence leaking into context evidence.
  const context = projectContext(sessionId, events);
  assert.equal(context.messages.length, 1);
  assert.deepEqual(context.evidenceRefs, []);
});

test("minimal records are valid and absence stays representable", () => {
  // Nothing captured about the environment is a valid, honest record.
  assert.deepEqual(environmentEvent({}).data, { environment: {} });
  // A created file has no digest before it; an uncaptured one omits the key.
  assert.doesNotThrow(() =>
    workspaceChangeEvent({
      path: "new.ts",
      beforeSha256: null,
      afterSha256: "a".repeat(64),
      invocationId: "invocation-1",
    }),
  );
  assert.doesNotThrow(() =>
    workspaceChangeEvent({ path: "seen.ts", invocationId: "invocation-1" }),
  );
  assert.doesNotThrow(() =>
    feedbackEvent({
      target: { sessionId },
      author: { kind: "code" },
      kind: "comment",
      value: null,
      comment: "Lint passed with warnings.",
    }),
  );
  assert.doesNotThrow(() =>
    feedbackEvent({
      target: { sessionId, eventId: "event-4" },
      author: { kind: "model", id: "reviewer-model" },
      kind: "correction",
      value: null,
      correctedAction: { name: "read", input: { path: "b.ts" } },
    }),
  );
  // Scores without a verdict, and a verdict without scores, are both fine.
  const { passed: _passed, ...scoresOnly } = testsPassed;
  assert.doesNotThrow(() => evaluationEvent(scoresOnly));
  assert.doesNotThrow(() => evaluationEvent({ ...testsPassed, scores: {} }));
});

test("feedback builder rejects malformed input", () => {
  const cases: Array<[Record<string, unknown>, RegExp]> = [
    [{ target: { sessionId: "" } }, /target sessionId must not be empty/],
    [{ target: { sessionId, eventId: "" } }, /eventId must be a non-empty/],
    [{ author: { kind: "robot" } }, /author kind must be/],
    [{ author: { kind: "human", id: 7 } }, /author id must be a non-empty/],
    [{ kind: "vote" }, /feedback kind must be/],
    [{ value: { stars: 4 } }, /value must be a number, string, boolean/],
    [{ value: "four" }, /rating value must be a number or boolean/],
    [{ kind: "label", value: "" }, /label value must be a non-empty string/],
    [{ kind: "comment", comment: undefined }, /requires a non-empty comment/],
    [{ kind: "correction" }, /requires correctedOutput or correctedAction/],
    [{ correctedOutput: [{ text: "no type" }] }, /unknown block type/],
    [{ correctedOutput: [] }, /non-empty array of content blocks/],
    [{ correctedOutput: "fixed" }, /non-empty array of content blocks/],
    [{ correctedOutput: [{ type: "text" }] }, /\[0\] text must be a string/],
    [{ correctedOutput: [{ type: "image" }] }, /\[0\] requires an artifact/],
    [
      { correctedOutput: [{ type: "tool_call", id: "c", name: "read" }] },
      /\[0\] requires an input/,
    ],
    [
      {
        correctedOutput: [
          { type: "text", text: "ok" },
          {
            type: "tool_result",
            toolCallId: "c",
            isError: false,
            content: [{ type: "text" }],
          },
        ],
      },
      /\[1\]\.content\[0\] text must be a string/,
    ],
    [{ correctedAction: { name: "read" } }, /a tool name and an input/],
    [{ metadata: [] }, /metadata must be an object/],
  ];
  for (const [patch, expected] of cases) {
    const candidate = { ...rating, ...patch };
    if (patch.comment === undefined && "comment" in patch) {
      delete (candidate as { comment?: string }).comment;
    }
    assert.throws(() => feedbackEvent(candidate as never), expected);
  }
  const { value: _value, ...withoutValue } = rating;
  assert.throws(
    () => feedbackEvent(withoutValue as never),
    /value is required; use null/,
  );
  assert.throws(
    () => feedbackEvent({ ...rating, value: Number.NaN }),
    /non-finite/,
  );
  // An empty or malformed corrected output is not a correction.
  assert.throws(
    () =>
      feedbackEvent({
        ...rating,
        kind: "correction",
        value: null,
        correctedOutput: [],
      }),
    /non-empty array of content blocks/,
  );
  assert.doesNotThrow(() =>
    feedbackEvent({
      ...rating,
      kind: "correction",
      value: null,
      correctedOutput: [
        { type: "text", text: "The constant should be 2." },
        { type: "tool_call", id: "c1", name: "read", input: { path: "a.ts" } },
      ],
    }),
  );
});

test("evaluation builder rejects malformed input and keeps not-evaluated distinct", () => {
  const cases: Array<[Record<string, unknown>, RegExp]> = [
    [{ evaluator: { kind: "code", id: "", version: "1" } }, /id must not be/],
    [{ evaluator: { kind: "code", id: "x" } }, /version must not be empty/],
    [{ evaluator: { kind: "llm", id: "x", version: "1" } }, /kind must be/],
    [
      {
        evaluator: {
          kind: "model",
          id: "x",
          version: "1",
          model: { model: "m" },
        },
      },
      /model requires a provider and a model/,
    ],
    [{ target: {} }, /target sessionId must not be empty/],
    [{ outcome: "skipped" }, /outcome must be/],
    [{ scores: { nested: { a: 1 } } }, /score nested must be/],
    [{ scores: [1, 2] }, /scores must be an object/],
    [{ passed: "yes" }, /passed must be a boolean/],
    [{ evidenceRefs: undefined }, /evidenceRefs must be an array/],
    [
      { evidenceRefs: [{ sha256: "short", uri: "x", bytes: 1 }] },
      /evidenceRefs\[0\] is not a valid artifact reference/,
    ],
    // "Could not evaluate" is its own outcome, never a disguised failure.
    [
      { outcome: "not_evaluated", explanation: "timeout" },
      /cannot carry a passed verdict/,
    ],
    [
      { outcome: "not_evaluated", passed: undefined, explanation: "" },
      /must explain why no verdict was reached/,
    ],
    [
      { outcome: "evaluated", passed: undefined, scores: {} },
      /requires a non-null score or a passed verdict; use not_evaluated/,
    ],
    // Scores that are all null say nothing was computed.
    [
      { outcome: "evaluated", passed: undefined, scores: { a: null, b: null } },
      /requires a non-null score or a passed verdict; use not_evaluated/,
    ],
  ];
  for (const [patch, expected] of cases) {
    const candidate: Record<string, unknown> = { ...testsPassed, ...patch };
    for (const key of Object.keys(patch)) {
      if (patch[key] === undefined) delete candidate[key];
    }
    assert.throws(() => evaluationEvent(candidate as never), expected);
  }
  // One real score, or a verdict, is enough beside null scores.
  assert.doesNotThrow(() =>
    evaluationEvent({ ...testsPassed, scores: { a: null }, passed: false }),
  );
  const { passed: _verdict, ...partialScores } = {
    ...testsPassed,
    scores: { a: null, b: 0 },
  };
  assert.doesNotThrow(() => evaluationEvent(partialScores));
  assert.doesNotThrow(() => assertEvaluationRecord(judgeAbstained));
  const event = evaluationEvent(judgeAbstained);
  assert.equal("passed" in event.data.evaluation, false);
  assert.deepEqual(event.data.evaluation.scores, { style: null });
});

test("environment and workspace builders reject malformed input", () => {
  const environmentCases: Array<[Record<string, unknown>, RegExp]> = [
    [{ imageDigest: "" }, /imageDigest must be a non-empty string/],
    [{ repository: { url: "x" } }, /repository commit must not be empty/],
    [{ uncommittedDiff: { uri: "nope" } }, /uncommittedDiff is not a valid/],
    [{ workspaceSnapshot: "sha256:abc" }, /workspaceSnapshot must be an obj/],
    [{ resourceLimits: { cpuCores: -1 } }, /cpuCores must be a non-negative/],
    [{ resourceLimits: { cpuCores: "2" } }, /cpuCores must be a non-negative/],
    [{ networkPolicy: { mode: "vpn" } }, /networkPolicy mode must be/],
    [{ networkPolicy: { mode: "allowlist" } }, /requires allowedHosts/],
    [
      { networkPolicy: { mode: "open", allowedHosts: [""] } },
      /allowedHosts must be non-empty strings/,
    ],
    [{ harness: { name: "h" } }, /harness requires a name and a version/],
  ];
  for (const [patch, expected] of environmentCases) {
    assert.throws(
      () => environmentEvent({ ...environment, ...patch } as never),
      expected,
    );
  }
  assert.throws(() => environmentEvent(null as never), /JSON|object/);

  const changeCases: Array<[Record<string, unknown>, RegExp]> = [
    [{ path: "" }, /path must not be empty/],
    [{ invocationId: "" }, /invocationId must not be empty/],
    [{ beforeSha256: "ABC" }, /beforeSha256 must be 64 lowercase/],
    [{ afterSha256: 12 }, /afterSha256 must be 64 lowercase/],
    [
      { beforeSha256: null, afterSha256: null },
      /cannot be absent both before and after/,
    ],
    [{ diff: { sha256: "x" } }, /diff is not a valid artifact reference/],
  ];
  for (const [patch, expected] of changeCases) {
    assert.throws(
      () => workspaceChangeEvent({ ...change, ...patch } as never),
      expected,
    );
  }
});

test("evaluation projection folds feedback, verdicts, and an overall pass flag", async () => {
  const journal = new MemoryJournalStore();
  const overall = async (): Promise<boolean | null> =>
    foldProjection(
      sessionId,
      await journal.read(sessionId),
      evaluationProjection,
    ).state.passed;

  // Nothing evaluated: the flag is null, not false.
  assert.equal(await overall(), null);
  await journal.append(sessionId, feedbackEvent(rating));
  await journal.append(sessionId, evaluationEvent(judgeAbstained));
  assert.equal(await overall(), null);

  const failed = await journal.append(
    sessionId,
    evaluationEvent({
      ...testsPassed,
      scores: { passedTests: 39, failedTests: 2 },
      passed: false,
    }),
  );
  assert.equal(await overall(), false);

  const passed = await journal.append(sessionId, evaluationEvent(testsPassed));
  assert.equal(await overall(), true);

  await journal.append(
    sessionId,
    feedbackEvent({
      target: { sessionId },
      author: { kind: "model", id: "critic" },
      kind: "label",
      value: "needs-tests",
    }),
  );
  await journal.append(
    sessionId,
    evaluationEvent({
      evaluator: { kind: "human", id: "lead", version: "1" },
      target: { sessionId },
      outcome: "evaluated",
      scores: { clarity: 0.5 },
      evidenceRefs: [],
    }),
  );

  const events = await journal.read(sessionId);
  const summary = foldProjection(sessionId, events, evaluationProjection);
  assert.deepEqual(summary.state.feedback, {
    total: 2,
    byKind: { rating: 1, label: 1 },
    byAuthorKind: { human: 1, model: 1 },
  });
  assert.deepEqual(summary.state.evaluations, {
    total: 4,
    evaluated: 3,
    notEvaluated: 1,
    passed: 1,
    failed: 1,
    byEvaluatorKind: { model: 1, code: 2, human: 1 },
  });
  assert.deepEqual(Object.keys(summary.state.latestByEvaluator).sort(), [
    "lead",
    "unit-tests",
  ]);
  // The abstention is tracked beside the verdicts, not among them.
  assert.deepEqual(Object.keys(summary.state.latestAbstentionByEvaluator), [
    "style-judge",
  ]);
  // The later verdict of the same evaluator replaced the failing one.
  assert.deepEqual(summary.state.latestByEvaluator["unit-tests"], {
    eventId: passed.id,
    sequence: passed.sequence,
    timestamp: passed.timestamp,
    evaluator: testsPassed.evaluator,
    target: testsPassed.target,
    outcome: "evaluated",
    passed: true,
    scores: testsPassed.scores,
    evidenceRefs: testsPassed.evidenceRefs,
  });
  assert.notEqual(failed.id, passed.id);
  assert.equal(
    summary.state.latestAbstentionByEvaluator["style-judge"]?.passed,
    null,
  );
  assert.equal(
    summary.state.latestAbstentionByEvaluator["style-judge"]?.outcome,
    "not_evaluated",
  );
  assert.equal(summary.state.latestByEvaluator.lead?.passed, null);
  assert.equal(summary.state.passed, true);
  assert.equal(summary.state.unreadable, 0);
  assert.equal(summary.state.otherSessionTargets, 0);

  // Incremental folding from a stored snapshot reaches the same state.
  const prefix = foldProjection(
    sessionId,
    events.slice(0, 3),
    evaluationProjection,
  );
  assert.deepEqual(
    foldProjection(sessionId, events, evaluationProjection, prefix).state,
    summary.state,
  );

  // A later failure from any evaluator turns the flag false again.
  await journal.append(
    sessionId,
    evaluationEvent({
      ...judgeAbstained,
      outcome: "evaluated",
      scores: { style: 0.2 },
      passed: false,
      explanation: "Inconsistent naming.",
    }),
  );
  assert.equal(await overall(), false);
});

test("unknown, older, and unreadable events fold harmlessly", async () => {
  const journal = new MemoryJournalStore();
  await journal.append(sessionId, {
    category: "control",
    type: "session.started",
    data: { session: { id: sessionId } },
  });
  await journal.append(sessionId, {
    category: "trace",
    type: "action.completed",
    data: { receipt: { status: "failed" } },
  });
  // A type this version has never heard of, shaped like an evaluation.
  await journal.append(sessionId, {
    category: "trace",
    type: "evaluation.calibrated",
    version: 7,
    data: { evaluation: testsPassed },
  });
  await journal.append(sessionId, {
    category: "trace",
    type: "future.namespace.happened",
    data: { anything: [1, 2, 3] },
  });
  const before = foldProjection(
    sessionId,
    await journal.read(sessionId),
    evaluationProjection,
  );
  assert.deepEqual(before.state, evaluationProjection.initial());

  // Known types with data this version cannot read are counted, not thrown.
  await journal.append(sessionId, {
    category: "trace",
    type: "evaluation.recorded",
    data: { verdict: "pass" },
  });
  await journal.append(sessionId, {
    category: "trace",
    type: "feedback.recorded",
    version: 2,
    data: { feedback: { stars: 5 } },
  });
  await journal.append(sessionId, {
    category: "trace",
    type: "evaluation.recorded",
    data: null as never,
  });
  // A record kept in this journal about a different session is not folded.
  await journal.append(
    sessionId,
    evaluationEvent({
      ...testsPassed,
      target: { sessionId: "another-session" },
      passed: false,
    }),
  );
  await journal.append(sessionId, evaluationEvent(testsPassed));

  const events = await journal.read(sessionId);
  const after = foldProjection(sessionId, events, evaluationProjection);
  assert.equal(after.state.unreadable, 3);
  assert.equal(after.state.otherSessionTargets, 1);
  assert.equal(after.state.evaluations.total, 1);
  assert.equal(after.state.passed, true);
  // Every raw event is still there, unknown types included.
  assert.equal(events.length, 9);
  assert.equal(events[2]?.type, "evaluation.calibrated");
  assert.equal(events[2]?.version, 7);
});

test("a later abstention does not erase a recorded failure", async () => {
  const journal = new MemoryJournalStore();
  const fold = async () =>
    foldProjection(
      sessionId,
      await journal.read(sessionId),
      evaluationProjection,
    ).state;
  const abstain: EvaluationRecord = {
    evaluator: testsPassed.evaluator,
    target: { sessionId },
    outcome: "not_evaluated",
    scores: {},
    explanation: "The test runner timed out.",
    evidenceRefs: [],
  };

  const failure = await journal.append(
    sessionId,
    evaluationEvent({ ...testsPassed, passed: false }),
  );
  assert.equal((await fold()).passed, false);

  // The re-run could not evaluate. The failure is still the last finding.
  const abstention = await journal.append(sessionId, evaluationEvent(abstain));
  let state = await fold();
  assert.equal(state.passed, false);
  assert.equal(state.latestByEvaluator["unit-tests"]?.eventId, failure.id);
  assert.equal(state.latestByEvaluator["unit-tests"]?.passed, false);
  assert.equal(
    state.latestAbstentionByEvaluator["unit-tests"]?.eventId,
    abstention.id,
  );
  assert.equal(
    state.latestAbstentionByEvaluator["unit-tests"]?.explanation,
    "The test runner timed out.",
  );
  assert.equal(state.evaluations.notEvaluated, 1);

  // Another evaluator passing does not turn the session green either.
  await journal.append(
    sessionId,
    evaluationEvent({
      ...testsPassed,
      evaluator: { kind: "human", id: "lead", version: "1" },
    }),
  );
  assert.equal((await fold()).passed, false);

  // Only a new evaluated verdict from the same evaluator replaces it.
  await journal.append(sessionId, evaluationEvent(testsPassed));
  state = await fold();
  assert.equal(state.passed, true);
  assert.equal(
    state.latestAbstentionByEvaluator["unit-tests"]?.eventId,
    abstention.id,
  );

  // An evaluator that has only ever abstained leaves the flag null.
  const fresh = new MemoryJournalStore();
  await fresh.append(sessionId, evaluationEvent(abstain));
  const only = foldProjection(
    sessionId,
    await fresh.read(sessionId),
    evaluationProjection,
  ).state;
  assert.equal(only.passed, null);
  assert.deepEqual(only.latestByEvaluator, {});
});

test("an evaluator is its id alone: a record of another kind with the same id replaces the verdict", async () => {
  // The documented rule, pinned so that a host's guide can rely on it. Ids
  // must be unique across kinds; when they are not, the later record wins.
  const journal = new MemoryJournalStore();
  const fold = async () =>
    foldProjection(
      sessionId,
      await journal.read(sessionId),
      evaluationProjection,
    ).state;
  const check = { kind: "code" as const, id: "outputs-exist", version: "1" };
  await journal.append(
    sessionId,
    evaluationEvent({ ...testsPassed, evaluator: check, passed: false }),
  );
  assert.equal((await fold()).passed, false);
  await journal.append(
    sessionId,
    evaluationEvent({
      ...testsPassed,
      evaluator: { ...check, kind: "model" },
      passed: true,
    }),
  );
  let state = await fold();
  assert.deepEqual(Object.keys(state.latestByEvaluator), ["outputs-exist"]);
  assert.equal(
    state.latestByEvaluator["outputs-exist"]?.evaluator.kind,
    "model",
  );
  assert.equal(state.passed, true);
  // The counts still tell the two kinds apart, and keep the failure.
  assert.deepEqual(state.evaluations.byEvaluatorKind, { code: 1, model: 1 });
  assert.equal(state.evaluations.failed, 1);

  // With ids that differ by kind the failed check keeps the flag false.
  await journal.append(
    sessionId,
    evaluationEvent({
      ...testsPassed,
      evaluator: { ...check, id: "code/outputs-exist" },
      passed: false,
    }),
  );
  state = await fold();
  assert.equal(state.passed, false);

  // An evaluated record with scores and no verdict replaces a verdict too.
  const { passed: _verdict, ...scoresOnly } = testsPassed;
  await journal.append(
    sessionId,
    evaluationEvent({
      ...scoresOnly,
      evaluator: { ...check, id: "code/outputs-exist" },
    }),
  );
  state = await fold();
  assert.equal(state.latestByEvaluator["code/outputs-exist"]?.passed, null);
  assert.equal(state.passed, true);
});
