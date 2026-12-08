/**
 * The run record: what a run started from, what it changed, and what people,
 * checks, and judges said about it. These are durable facts beside the
 * transcript. They are trace events and never enter the model's context.
 */

import { assertArtifactRef } from "./artifacts.js";
import { assertJsonSerializable } from "./json.js";
import { EVENT_TYPES, type ProjectionDefinition } from "./projection.js";
import type {
  AppendEventInput,
  ArtifactRef,
  EnvironmentRecord,
  EvaluationRecord,
  EvaluationScore,
  EvaluatorRef,
  FeedbackRecord,
  JournalEvent,
  RecordTarget,
  WorkspaceChange,
} from "./protocol.js";

type UnknownRecord = Record<string, unknown>;

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmpty(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function requireRecord(value: unknown, label: string): UnknownRecord {
  if (!isRecord(value)) throw new TypeError(`${label} must be an object`);
  return value;
}

function optionalNonEmpty(value: unknown, label: string): void {
  if (value !== undefined && !nonEmpty(value)) {
    throw new TypeError(`${label} must be a non-empty string`);
  }
}

function optionalMetadata(value: unknown, label: string): void {
  if (value !== undefined && !isRecord(value)) {
    throw new TypeError(`${label} metadata must be an object`);
  }
}

function optionalArtifact(value: unknown, label: string): void {
  if (value === undefined) return;
  try {
    assertArtifactRef(requireRecord(value, label) as unknown as ArtifactRef);
  } catch (error) {
    throw new TypeError(
      `${label} is not a valid artifact reference: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}

function assertSha256(value: unknown, label: string): void {
  if (typeof value !== "string" || !/^[a-f0-9]{64}$/.test(value)) {
    throw new TypeError(
      `${label} must be 64 lowercase hexadecimal characters or null`,
    );
  }
}

/**
 * A corrected output is canonical content, so each block needs the fields
 * its type defines. A block of a type this version does not know is rejected
 * rather than stored half-understood.
 */
function assertContentBlocks(blocks: unknown[], label: string): void {
  blocks.forEach((candidate, index) => {
    const at = `${label}[${index}]`;
    const block = requireRecord(candidate, at);
    const fail = (message: string): never => {
      throw new TypeError(`${at} ${message}`);
    };
    switch (block.type) {
      case "text":
        if (typeof block.text !== "string") fail("text must be a string");
        break;
      case "image":
      case "file":
        if (block.artifact === undefined) fail("requires an artifact");
        optionalArtifact(block.artifact, `${at} artifact`);
        break;
      case "tool_call":
        if (!nonEmpty(block.id) || !nonEmpty(block.name)) {
          fail("requires a tool call id and name");
        }
        if (!Object.hasOwn(block, "input")) fail("requires an input");
        break;
      case "tool_result":
        if (!nonEmpty(block.toolCallId)) fail("requires a toolCallId");
        if (typeof block.isError !== "boolean") {
          fail("isError must be a boolean");
        }
        if (!Array.isArray(block.content)) fail("content must be an array");
        assertContentBlocks(block.content as unknown[], `${at}.content`);
        break;
      case "reasoning":
        if (block.text !== undefined && typeof block.text !== "string") {
          fail("text must be a string");
        }
        break;
      case "provider":
        if (!nonEmpty(block.provider) || !nonEmpty(block.providerType)) {
          fail("requires a provider and a providerType");
        }
        if (block.raw === undefined && block.rawArtifact === undefined) {
          fail("must retain raw data or an artifact");
        }
        optionalArtifact(block.rawArtifact, `${at} rawArtifact`);
        break;
      default:
        fail(`has unknown block type ${String(block.type)}`);
    }
  });
}

function assertRecordTarget(value: unknown, label: string): void {
  const target = requireRecord(value, `${label} target`);
  if (!nonEmpty(target.sessionId)) {
    throw new TypeError(`${label} target sessionId must not be empty`);
  }
  optionalNonEmpty(target.eventId, `${label} target eventId`);
  optionalNonEmpty(target.turnId, `${label} target turnId`);
}

export function assertFeedbackRecord(feedback: FeedbackRecord): void {
  assertJsonSerializable(feedback);
  const source = requireRecord(feedback, "feedback");
  assertRecordTarget(source.target, "feedback");
  const author = requireRecord(source.author, "feedback author");
  if (!["human", "model", "code"].includes(author.kind as string)) {
    throw new TypeError(
      'feedback author kind must be "human", "model", or "code"',
    );
  }
  optionalNonEmpty(author.id, "feedback author id");
  if (
    !["rating", "label", "comment", "correction"].includes(
      source.kind as string,
    )
  ) {
    throw new TypeError(
      'feedback kind must be "rating", "label", "comment", or "correction"',
    );
  }
  if (!Object.hasOwn(source, "value")) {
    throw new TypeError("feedback value is required; use null for no value");
  }
  const value = source.value;
  if (
    value !== null &&
    typeof value !== "number" &&
    typeof value !== "string" &&
    typeof value !== "boolean"
  ) {
    throw new TypeError(
      "feedback value must be a number, string, boolean, or null",
    );
  }
  if (source.comment !== undefined && typeof source.comment !== "string") {
    throw new TypeError("feedback comment must be a string");
  }
  if (source.correctedOutput !== undefined) {
    if (
      !Array.isArray(source.correctedOutput) ||
      source.correctedOutput.length === 0
    ) {
      throw new TypeError(
        "feedback correctedOutput must be a non-empty array of content blocks",
      );
    }
    assertContentBlocks(source.correctedOutput, "feedback correctedOutput");
  }
  if (source.correctedAction !== undefined) {
    const action = requireRecord(
      source.correctedAction,
      "feedback correctedAction",
    );
    if (!nonEmpty(action.name) || !Object.hasOwn(action, "input")) {
      throw new TypeError(
        "feedback correctedAction requires a tool name and an input",
      );
    }
  }
  optionalMetadata(source.metadata, "feedback");

  switch (source.kind) {
    case "rating":
      if (typeof value !== "number" && typeof value !== "boolean") {
        throw new TypeError("a rating value must be a number or boolean");
      }
      break;
    case "label":
      if (!nonEmpty(value)) {
        throw new TypeError("a label value must be a non-empty string");
      }
      break;
    case "comment":
      if (!nonEmpty(source.comment)) {
        throw new TypeError("comment feedback requires a non-empty comment");
      }
      break;
    case "correction":
      if (
        source.correctedOutput === undefined &&
        source.correctedAction === undefined
      ) {
        throw new TypeError(
          "correction feedback requires correctedOutput or correctedAction",
        );
      }
      break;
  }
}

function assertEvaluator(value: unknown): void {
  const evaluator = requireRecord(value, "evaluator");
  if (!["code", "model", "human"].includes(evaluator.kind as string)) {
    throw new TypeError('evaluator kind must be "code", "model", or "human"');
  }
  if (!nonEmpty(evaluator.id)) {
    throw new TypeError("evaluator id must not be empty");
  }
  if (!nonEmpty(evaluator.version)) {
    throw new TypeError("evaluator version must not be empty");
  }
  if (evaluator.model !== undefined) {
    const model = requireRecord(evaluator.model, "evaluator model");
    if (!nonEmpty(model.provider) || !nonEmpty(model.model)) {
      throw new TypeError("evaluator model requires a provider and a model");
    }
    if (model.endpoint !== undefined && typeof model.endpoint !== "string") {
      throw new TypeError("evaluator model endpoint must be a string");
    }
  }
  optionalNonEmpty(evaluator.promptHash, "evaluator promptHash");
}

export function assertEvaluationRecord(evaluation: EvaluationRecord): void {
  assertJsonSerializable(evaluation);
  const source = requireRecord(evaluation, "evaluation");
  assertEvaluator(source.evaluator);
  assertRecordTarget(source.target, "evaluation");
  if (source.outcome !== "evaluated" && source.outcome !== "not_evaluated") {
    throw new TypeError(
      'evaluation outcome must be "evaluated" or "not_evaluated"',
    );
  }
  const scores = requireRecord(source.scores, "evaluation scores");
  for (const [name, score] of Object.entries(scores)) {
    if (
      score !== null &&
      typeof score !== "number" &&
      typeof score !== "boolean" &&
      typeof score !== "string"
    ) {
      throw new TypeError(
        `evaluation score ${name} must be a number, boolean, string, or null`,
      );
    }
  }
  if (source.passed !== undefined && typeof source.passed !== "boolean") {
    throw new TypeError("evaluation passed must be a boolean");
  }
  if (
    source.explanation !== undefined &&
    typeof source.explanation !== "string"
  ) {
    throw new TypeError("evaluation explanation must be a string");
  }
  if (!Array.isArray(source.evidenceRefs)) {
    throw new TypeError(
      "evaluation evidenceRefs must be an array; use [] for none",
    );
  }
  source.evidenceRefs.forEach((ref, index) =>
    optionalArtifact(ref ?? null, `evaluation evidenceRefs[${index}]`),
  );
  optionalMetadata(source.metadata, "evaluation");

  if (source.outcome === "not_evaluated") {
    if (source.passed !== undefined) {
      throw new TypeError(
        "a not_evaluated evaluation cannot carry a passed verdict",
      );
    }
    if (!nonEmpty(source.explanation)) {
      throw new TypeError(
        "a not_evaluated evaluation must explain why no verdict was reached",
      );
    }
  } else if (
    source.passed === undefined &&
    Object.values(scores).every((score) => score === null)
  ) {
    throw new TypeError(
      "an evaluated evaluation requires a non-null score or a passed verdict; use not_evaluated when there is none",
    );
  }
}

export function assertEnvironmentRecord(environment: EnvironmentRecord): void {
  assertJsonSerializable(environment);
  const source = requireRecord(environment, "environment");
  optionalNonEmpty(source.imageDigest, "environment imageDigest");
  if (source.repository !== undefined) {
    const repository = requireRecord(
      source.repository,
      "environment repository",
    );
    if (!nonEmpty(repository.commit)) {
      throw new TypeError("environment repository commit must not be empty");
    }
    optionalNonEmpty(repository.url, "environment repository url");
    optionalNonEmpty(repository.ref, "environment repository ref");
  }
  optionalArtifact(source.uncommittedDiff, "environment uncommittedDiff");
  optionalArtifact(source.workspaceSnapshot, "environment workspaceSnapshot");
  if (source.resourceLimits !== undefined) {
    const limits = requireRecord(
      source.resourceLimits,
      "environment resourceLimits",
    );
    for (const [name, limit] of Object.entries(limits)) {
      if (typeof limit !== "number" || limit < 0) {
        throw new TypeError(
          `environment resource limit ${name} must be a non-negative number`,
        );
      }
    }
  }
  if (source.networkPolicy !== undefined) {
    const policy = requireRecord(
      source.networkPolicy,
      "environment networkPolicy",
    );
    if (!["none", "allowlist", "open"].includes(policy.mode as string)) {
      throw new TypeError(
        'environment networkPolicy mode must be "none", "allowlist", or "open"',
      );
    }
    if (
      policy.allowedHosts !== undefined &&
      (!Array.isArray(policy.allowedHosts) ||
        policy.allowedHosts.some((host) => !nonEmpty(host)))
    ) {
      throw new TypeError(
        "environment networkPolicy allowedHosts must be non-empty strings",
      );
    }
    if (policy.mode === "allowlist" && policy.allowedHosts === undefined) {
      throw new TypeError(
        "an allowlist networkPolicy requires allowedHosts; use [] for none",
      );
    }
  }
  if (source.harness !== undefined) {
    const harness = requireRecord(source.harness, "environment harness");
    if (!nonEmpty(harness.name) || !nonEmpty(harness.version)) {
      throw new TypeError("environment harness requires a name and a version");
    }
  }
  optionalMetadata(source.metadata, "environment");
}

export function assertWorkspaceChange(change: WorkspaceChange): void {
  assertJsonSerializable(change);
  const source = requireRecord(change, "workspace change");
  if (!nonEmpty(source.path)) {
    throw new TypeError("workspace change path must not be empty");
  }
  if (!nonEmpty(source.invocationId)) {
    throw new TypeError(
      "workspace change invocationId must not be empty: a change is attributed to the action that made it",
    );
  }
  for (const key of ["beforeSha256", "afterSha256"] as const) {
    if (source[key] !== undefined && source[key] !== null) {
      assertSha256(source[key], `workspace change ${key}`);
    }
  }
  if (source.beforeSha256 === null && source.afterSha256 === null) {
    throw new TypeError(
      "a workspace change cannot be absent both before and after",
    );
  }
  optionalArtifact(source.diff, "workspace change diff");
  optionalMetadata(source.metadata, "workspace change");
}

/** Feedback from a person, a model, or code about a session, turn, or event. */
export function feedbackEvent(
  feedback: FeedbackRecord,
  turnId: string | null = null,
): AppendEventInput<{ feedback: FeedbackRecord }> {
  assertFeedbackRecord(feedback);
  return {
    category: "trace",
    type: EVENT_TYPES.feedbackRecorded,
    affectsContext: false,
    turnId,
    data: { feedback },
  };
}

/** One verdict from a check or a judge, or the record that it had none. */
export function evaluationEvent(
  evaluation: EvaluationRecord,
  turnId: string | null = null,
): AppendEventInput<{ evaluation: EvaluationRecord }> {
  assertEvaluationRecord(evaluation);
  return {
    category: "trace",
    type: EVENT_TYPES.evaluationRecorded,
    affectsContext: false,
    turnId,
    data: { evaluation },
  };
}

/** The starting conditions of a run. */
export function environmentEvent(
  environment: EnvironmentRecord,
  turnId: string | null = null,
): AppendEventInput<{ environment: EnvironmentRecord }> {
  assertEnvironmentRecord(environment);
  return {
    category: "trace",
    type: EVENT_TYPES.environmentRecorded,
    affectsContext: false,
    turnId,
    data: { environment },
  };
}

/** One file change attributed to the action that made it. */
export function workspaceChangeEvent(
  change: WorkspaceChange,
  turnId: string | null = null,
): AppendEventInput<{ change: WorkspaceChange }> {
  assertWorkspaceChange(change);
  return {
    category: "trace",
    type: EVENT_TYPES.workspaceChanged,
    affectsContext: false,
    turnId,
    data: { change },
  };
}

/** The most recent verdict one evaluator recorded for the session. */
export interface EvaluationVerdict {
  eventId: string;
  sequence: number;
  timestamp: string;
  evaluator: EvaluatorRef;
  target: RecordTarget;
  outcome: "evaluated" | "not_evaluated";
  /** Null when the evaluator reached no pass/fail verdict. */
  passed: boolean | null;
  scores: Record<string, EvaluationScore>;
  explanation?: string;
  evidenceRefs: ArtifactRef[];
}

export interface EvaluationSummary {
  feedback: {
    total: number;
    byKind: Record<string, number>;
    byAuthorKind: Record<string, number>;
  };
  evaluations: {
    total: number;
    evaluated: number;
    /** Evaluations that ran but could not reach a verdict. */
    notEvaluated: number;
    passed: number;
    failed: number;
    byEvaluatorKind: Record<string, number>;
  };
  /**
   * The latest `evaluated` record of each evaluator, keyed by evaluator id.
   * A later abstention does not replace it: failing to re-run a check does
   * not withdraw what the check last found.
   *
   * The key is `evaluator.id` alone, whatever the record's `kind` or
   * `version`. Two evaluators that share an id are one evaluator here: the
   * later `evaluated` record replaces the earlier, so a model judge that
   * reuses a code check's id replaces the code check's verdict, and
   * `passed` below then reads the judge's. Keep ids unique across kinds.
   *
   * A later `evaluated` record that carries scores and no `passed` also
   * replaces the entry, with `passed: null`: that evaluator then counts
   * neither as passed nor as failed.
   */
  latestByEvaluator: Record<string, EvaluationVerdict>;
  /**
   * The latest `not_evaluated` record of each evaluator. When its sequence
   * is higher than the evaluator's entry in `latestByEvaluator`, that verdict
   * is the last one known but was not confirmed by the most recent run.
   */
  latestAbstentionByEvaluator: Record<string, EvaluationVerdict>;
  /**
   * Over `latestByEvaluator`: false when any failed, true when at least one
   * passed and none failed, null when none carries a pass/fail verdict.
   * `not_evaluated` never counts as a failure and never clears one.
   */
  passed: boolean | null;
  /** Records in this journal whose target is another session; not folded. */
  otherSessionTargets: number;
  /** Events of a known type whose data this version could not read. */
  unreadable: number;
}

function increment(
  counts: Record<string, number>,
  key: string,
): Record<string, number> {
  return {
    ...counts,
    [key]: (Object.hasOwn(counts, key) ? counts[key]! : 0) + 1,
  };
}

function readRecord<T>(
  event: JournalEvent,
  key: string,
  assert: (value: T) => void,
): T | null {
  const value = isRecord(event.data) ? event.data[key] : undefined;
  try {
    assert(value as T);
    return value as T;
  } catch {
    return null;
  }
}

function overallPassed(
  latest: Record<string, EvaluationVerdict>,
): boolean | null {
  const verdicts = Object.values(latest).map((verdict) => verdict.passed);
  if (verdicts.includes(false)) return false;
  return verdicts.includes(true) ? true : null;
}

/**
 * Folds the feedback and evaluations recorded about a session in its own
 * journal. Events of other types, including ones written by newer versions,
 * leave the state untouched.
 */
export const evaluationProjection: ProjectionDefinition<EvaluationSummary> = {
  name: "evaluation",
  version: 1,
  initial: () => ({
    feedback: { total: 0, byKind: {}, byAuthorKind: {} },
    evaluations: {
      total: 0,
      evaluated: 0,
      notEvaluated: 0,
      passed: 0,
      failed: 0,
      byEvaluatorKind: {},
    },
    latestByEvaluator: {},
    latestAbstentionByEvaluator: {},
    passed: null,
    otherSessionTargets: 0,
    unreadable: 0,
  }),
  reduce: (state, event) => {
    if (event.type === EVENT_TYPES.feedbackRecorded) {
      const feedback = readRecord(event, "feedback", assertFeedbackRecord);
      if (feedback === null) {
        return { ...state, unreadable: state.unreadable + 1 };
      }
      if (feedback.target.sessionId !== event.sessionId) {
        return {
          ...state,
          otherSessionTargets: state.otherSessionTargets + 1,
        };
      }
      return {
        ...state,
        feedback: {
          total: state.feedback.total + 1,
          byKind: increment(state.feedback.byKind, feedback.kind),
          byAuthorKind: increment(
            state.feedback.byAuthorKind,
            feedback.author.kind,
          ),
        },
      };
    }
    if (event.type === EVENT_TYPES.evaluationRecorded) {
      const evaluation = readRecord(
        event,
        "evaluation",
        assertEvaluationRecord,
      );
      if (evaluation === null) {
        return { ...state, unreadable: state.unreadable + 1 };
      }
      if (evaluation.target.sessionId !== event.sessionId) {
        return {
          ...state,
          otherSessionTargets: state.otherSessionTargets + 1,
        };
      }
      const evaluated = evaluation.outcome === "evaluated";
      const verdict: EvaluationVerdict = {
        eventId: event.id,
        sequence: event.sequence,
        timestamp: event.timestamp,
        evaluator: evaluation.evaluator,
        target: evaluation.target,
        outcome: evaluation.outcome,
        passed: evaluation.passed ?? null,
        scores: evaluation.scores,
        ...(evaluation.explanation === undefined
          ? {}
          : { explanation: evaluation.explanation }),
        evidenceRefs: evaluation.evidenceRefs,
      };
      const latestByEvaluator = evaluated
        ? { ...state.latestByEvaluator, [evaluation.evaluator.id]: verdict }
        : state.latestByEvaluator;
      return {
        ...state,
        evaluations: {
          total: state.evaluations.total + 1,
          evaluated: state.evaluations.evaluated + (evaluated ? 1 : 0),
          notEvaluated: state.evaluations.notEvaluated + (evaluated ? 0 : 1),
          passed:
            state.evaluations.passed + (evaluation.passed === true ? 1 : 0),
          failed:
            state.evaluations.failed + (evaluation.passed === false ? 1 : 0),
          byEvaluatorKind: increment(
            state.evaluations.byEvaluatorKind,
            evaluation.evaluator.kind,
          ),
        },
        latestByEvaluator,
        latestAbstentionByEvaluator: evaluated
          ? state.latestAbstentionByEvaluator
          : {
              ...state.latestAbstentionByEvaluator,
              [evaluation.evaluator.id]: verdict,
            },
        passed: overallPassed(latestByEvaluator),
      };
    }
    return state;
  },
};
