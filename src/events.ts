/**
 * The data of every event type the kernel writes, as types, and one helper
 * to read a known event safely. Types and pure functions only: nothing here
 * writes an event or changes what one means.
 *
 * `JournalEvent.data` is deliberately open (`Record<string, unknown>`),
 * because a journal may hold events from a newer kernel or from the host.
 * A reader that knows which event it is looking at can use
 * `eventData(event, EVENT_TYPES.runCompleted)` instead of a cast.
 */
import type {
  ContextFingerprint,
  FingerprintComparison,
} from "./fingerprint.js";
import type { ModelCallFailure } from "./loop.js";
import type { MailboxMessage } from "./mailbox.js";
import { EVENT_TYPES } from "./projection.js";
import type {
  ActionInvocation,
  ActionReceipt,
  ArtifactRef,
  CanonicalMessage,
  ChildResult,
  ContextCompaction,
  EnvironmentRecord,
  EvaluationRecord,
  FeedbackRecord,
  JournalEvent,
  LoopOutcome,
  Metadata,
  ModelTelemetry,
  ProviderRef,
  SessionDescriptor,
  WorkspaceChange,
} from "./protocol.js";

/** `session.started`: written once, first, by `SessionManager`. */
export interface SessionStartedData {
  session: SessionDescriptor;
}

/** `message.appended`: one message of the transcript. Context-visible. */
export interface MessageAppendedData {
  message: CanonicalMessage;
}

/** `context.compacted`: the compaction record itself is the data. */
export type ContextCompactedData = ContextCompaction;

/** `configChange` on a `model.call.started` event (`markConfigChanges`). */
export interface ModelCallConfigChange {
  previousConfigId: string;
  previousConfigVersion: number;
  /** The most recent earlier `model.call.started`, made under that config. */
  previousModelCallEventId: string;
}

/** `fingerprintChange` on a `model.call.started` event (`fingerprintContext`). */
export interface ModelCallFingerprintChange extends FingerprintComparison {
  /** The `model.call.started` event this call was compared with. */
  previousEventId: string;
  /** Set when the history was rewritten by a compaction adopted since. */
  expectedRebuild?: { cause: "compaction"; compactionEventId: string };
}

/**
 * `model.call.started`: one attempt of one turn. The first four fields are
 * always present; the rest appear only with the loop option that writes
 * them.
 */
export interface ModelCallStartedData {
  configId: string;
  configVersion: number;
  provider: ProviderRef;
  /** Head of the journal the context was projected from; null when empty. */
  contextThroughEventId: string | null;
  /** With `markConfigChanges`, on the first call under a different config. */
  configChange?: ModelCallConfigChange;
  /** With `fingerprintContext`. */
  fingerprint?: ContextFingerprint;
  /** With `fingerprintContext`: the compaction the context was built on. */
  contextCompactionEventId?: string | null;
  /** With `fingerprintContext`, from the second fingerprinted call on. */
  fingerprintChange?: ModelCallFingerprintChange;
  /** With `fingerprintContext`, when the fingerprint could not be computed. */
  fingerprintError?: string;
}

/**
 * `model.call.completed`: how one attempt ended. Three shapes share it:
 *
 * - an accepted response: `telemetry` is the provider's, `providerSnapshot`
 *   is present when the invoker returned one, and there is no `error`;
 * - an invocation that threw: `error` is the message and `telemetry` is a
 *   placeholder (`latencyMs: 0`, zero usage, `stopReason: "error"`);
 *   `failure` is present when the thrown value was a `ModelCallError`;
 * - a response rejected as a protocol error: `error` is the problem,
 *   `telemetry` is the same placeholder, and a `model.protocol.error` event
 *   follows. `responseTelemetry` is present when a `budget` was configured:
 *   the response's real telemetry, or `null` when that was unusable too.
 */
export interface ModelCallCompletedData {
  telemetry: ModelTelemetry;
  providerSnapshot?: {
    provider: string;
    raw?: unknown;
    rawArtifact?: ArtifactRef;
  };
  error?: string;
  responseTelemetry?: ModelTelemetry | null;
  failure?: ModelCallFailure;
}

/**
 * `model.call.interrupted`: crash repair found a model call that did not
 * finish. `invoke`: a `model.call.started` with no completion; the provider
 * may have billed it. `record`: a completion whose assistant message was
 * never journaled. `interruptedEventId` is that started or completed event.
 */
export interface ModelCallInterruptedData {
  phase: "invoke" | "record";
  interruptedEventId: string;
  reason: string;
}

/** `model.protocol.error`: follows the completion of a rejected response. */
export interface ModelProtocolErrorData {
  error: string;
}

/** `action.started`: the side effect is about to begin. */
export interface ActionStartedData {
  invocation: ActionInvocation;
}

/**
 * `action.completed`: the receipt of an invocation. A reconciled action has
 * a second one for the same `invocation.invocationId`; the latest stands.
 */
export interface ActionCompletedData {
  invocation: ActionInvocation;
  receipt: ActionReceipt;
}

/** `authorization.decided`: what the gate said about one tool call. */
export interface AuthorizationDecidedData {
  callId: string;
  toolName: string;
  /** The invocation the gate was shown; an allow starts the action under it. */
  invocationId: string;
  /**
   * The key the gate was shown, which is the key to file an approval under.
   * Absent on events journaled before 0.3.2.
   */
  idempotencyKey?: string;
  decision: "allow" | "deny" | "ask";
  /** Always present on a deny. */
  reason?: string;
  /** Only on an allow that carried one. */
  grant?: string;
  /** Only on an ask that carried one. */
  request?: Metadata;
}

/** `authorization.requested`: a call is held until a later run answers it. */
export interface AuthorizationRequestedData {
  callId: string;
  toolName: string;
  /** As on `authorization.decided`. Absent before 0.3.2. */
  idempotencyKey?: string;
  /** The `ask` decision this request belongs to. */
  decisionEventId?: string;
  reason?: string;
  request?: Metadata;
}

/** `budget.exceeded`: the bound that stopped the run, and what was measured. */
export interface BudgetExceededData {
  kind: "cost" | "tokens" | "actions" | "model_calls";
  limit: number;
  /** The measured figure that reached `limit`. */
  measured: number;
  scope: "session" | "run";
  usage: {
    costUsd: number;
    tokens: number;
    actions: number;
    /** `model.call.completed` events. */
    modelCalls: number;
    /** `model.call.started` events; only when `maxModelCalls` is set. */
    modelCallsStarted?: number;
  };
}

/** `child.started`: written to the parent's journal by `fork()`. */
export interface ChildStartedData {
  childSessionId: string;
  forkEventId: string;
  configId: string;
  purpose?: string;
}

/**
 * `child.completed`: a child's result, as a context-visible observation.
 * `mailboxMessage` is present when the result arrived through a mailbox.
 */
export interface ChildCompletedData {
  result: ChildResult;
  message: CanonicalMessage;
  mailboxMessage?: MailboxMessage;
}

/** `mailbox.message.received`: delivered mail, as a context-visible observation. */
export interface MailboxMessageReceivedData {
  mailboxMessage: MailboxMessage;
  message: CanonicalMessage;
}

/** `run.completed`: how one `runAgentLoop()` invocation ended. */
export interface RunCompletedData {
  outcome: LoopOutcome;
}

/** `feedback.recorded`. */
export interface FeedbackRecordedData {
  feedback: FeedbackRecord;
}

/** `evaluation.recorded`. */
export interface EvaluationRecordedData {
  evaluation: EvaluationRecord;
}

/** `environment.recorded`. */
export interface EnvironmentRecordedData {
  environment: EnvironmentRecord;
}

/** `workspace.changed`. */
export interface WorkspaceChangedData {
  change: WorkspaceChange;
}

/** The data type of each event type in `EVENT_TYPES`, keyed by its name. */
export interface KernelEventDataMap {
  "session.started": SessionStartedData;
  "message.appended": MessageAppendedData;
  "context.compacted": ContextCompactedData;
  "model.call.started": ModelCallStartedData;
  "model.call.completed": ModelCallCompletedData;
  "model.call.interrupted": ModelCallInterruptedData;
  "model.protocol.error": ModelProtocolErrorData;
  "action.started": ActionStartedData;
  "action.completed": ActionCompletedData;
  "authorization.decided": AuthorizationDecidedData;
  "authorization.requested": AuthorizationRequestedData;
  "budget.exceeded": BudgetExceededData;
  "child.started": ChildStartedData;
  "child.completed": ChildCompletedData;
  "mailbox.message.received": MailboxMessageReceivedData;
  "run.completed": RunCompletedData;
  "feedback.recorded": FeedbackRecordedData;
  "evaluation.recorded": EvaluationRecordedData;
  "environment.recorded": EnvironmentRecordedData;
  "workspace.changed": WorkspaceChangedData;
}

/** An event type the kernel writes: any value of `EVENT_TYPES`. */
export type KernelEventType = keyof KernelEventDataMap;

type Shape = Record<string, unknown>;

function shape(value: unknown): Shape | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Shape)
    : null;
}

function text(value: unknown): value is string {
  return typeof value === "string";
}

function id(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function number(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function optional(value: unknown, check: (value: unknown) => boolean): boolean {
  return value === undefined || check(value);
}

function isShape(value: unknown): boolean {
  return shape(value) !== null;
}

/** A finite number that is not negative. */
function amount(value: unknown): value is number {
  return number(value) && value >= 0;
}

function flag(value: unknown): value is boolean {
  return typeof value === "boolean";
}

function texts(value: unknown): boolean {
  return Array.isArray(value) && value.every(text);
}

function shapes(value: unknown): boolean {
  return Array.isArray(value) && value.every(isShape);
}

function message(value: unknown): boolean {
  const candidate = shape(value);
  return (
    candidate !== null &&
    text(candidate.id) &&
    ["system", "user", "assistant", "tool"].includes(
      candidate.role as string,
    ) &&
    Array.isArray(candidate.content) &&
    text(candidate.createdAt) &&
    optional(candidate.provider, text) &&
    optional(candidate.metadata, isShape)
  );
}

function invocation(value: unknown): boolean {
  const candidate = shape(value);
  const call = shape(candidate?.call);
  return (
    candidate !== null &&
    id(candidate.invocationId) &&
    text(candidate.sessionId) &&
    text(candidate.turnId) &&
    call !== null &&
    call.type === "tool_call" &&
    text(call.id) &&
    text(call.name) &&
    optional(call.inputParseError, text) &&
    optional(candidate.idempotencyKey, text) &&
    optional(candidate.authorityGrant, text) &&
    optional(candidate.expectedPostcondition, text)
  );
}

function receipt(value: unknown): boolean {
  const candidate = shape(value);
  return (
    candidate !== null &&
    id(candidate.invocationId) &&
    ["succeeded", "failed", "pending", "unknown"].includes(
      candidate.status as string,
    ) &&
    Array.isArray(candidate.content) &&
    optional(candidate.completesRun, flag) &&
    optional(candidate.evidenceRefs, shapes) &&
    optional(candidate.externalOperationId, text) &&
    optional(candidate.observedPostcondition, text) &&
    optional(candidate.metadata, isShape)
  );
}

function telemetry(value: unknown): boolean {
  const candidate = shape(value);
  const usage = shape(candidate?.usage);
  return (
    candidate !== null &&
    text(candidate.provider) &&
    text(candidate.model) &&
    number(candidate.latencyMs) &&
    text(candidate.stopReason) &&
    usage !== null &&
    number(usage.inputTokens) &&
    number(usage.outputTokens) &&
    optional(candidate.costUsd, number) &&
    optional(candidate.retries, number) &&
    optional(candidate.requestId, text) &&
    optional(candidate.servedModel, text) &&
    optional(candidate.upstreamProvider, text) &&
    optional(candidate.providerMetadata, isShape)
  );
}

/** `ModelCallFailure`: every field is optional, and `detail` is the host's. */
function failure(value: unknown): boolean {
  const candidate = shape(value);
  return (
    candidate !== null &&
    optional(candidate.latencyMs, number) &&
    optional(candidate.telemetry, isShape) &&
    optional(candidate.invalid, texts) &&
    optional(candidate.unpriced, text)
  );
}

function heldCall(value: unknown): boolean {
  const candidate = shape(value);
  return (
    candidate !== null &&
    text(candidate.callId) &&
    text(candidate.idempotencyKey) &&
    text(candidate.requestEventId)
  );
}

function outcome(value: unknown): boolean {
  const candidate = shape(value);
  if (candidate === null || !Number.isSafeInteger(candidate.turns)) {
    return false;
  }
  if ((candidate.turns as number) < 0) return false;
  switch (candidate.status) {
    case "completed":
      return optional(candidate.completedByCallIds, texts);
    case "cancelled":
      return true;
    case "checkpointed":
      return (
        text(candidate.reason) &&
        optional(candidate.awaiting, text) &&
        optional(candidate.heldCallIds, texts) &&
        optional(
          candidate.heldCalls,
          (calls) => Array.isArray(calls) && calls.every(heldCall),
        )
      );
    case "failed":
      return text(candidate.error);
    case "limited":
      return number(candidate.limit) && optional(candidate.kind, text);
    default:
      return false;
  }
}

function descriptor(value: unknown): boolean {
  const candidate = shape(value);
  return (
    candidate !== null &&
    id(candidate.id) &&
    id(candidate.configId) &&
    text(candidate.createdAt) &&
    optional(candidate.parentSessionId, text) &&
    optional(candidate.forkEventId, text) &&
    optional(candidate.purpose, text) &&
    optional(candidate.metadata, isShape)
  );
}

function childResult(value: unknown): boolean {
  const candidate = shape(value);
  return (
    candidate !== null &&
    id(candidate.childSessionId) &&
    ["completed", "failed", "cancelled"].includes(candidate.status as string) &&
    shapes(candidate.evidenceRefs) &&
    shapes(candidate.artifactRefs) &&
    optional(candidate.conclusion, text) &&
    optional(candidate.noneFound, flag) &&
    optional(candidate.confidence, number) &&
    optional(candidate.metadata, isShape)
  );
}

function mailboxMessage(value: unknown): boolean {
  const candidate = shape(value);
  return (
    candidate !== null &&
    id(candidate.id) &&
    id(candidate.senderSessionId) &&
    id(candidate.recipientSessionId) &&
    text(candidate.createdAt) &&
    text(shape(candidate.body)?.type)
  );
}

function fingerprint(value: unknown): boolean {
  const candidate = shape(value);
  const messages = shape(candidate?.messages);
  return (
    candidate !== null &&
    text(candidate.tools) &&
    text(candidate.system) &&
    messages !== null &&
    number(messages.count) &&
    text(messages.hash)
  );
}

/**
 * One shape check per event type: the required fields are present and of
 * the right kind, and so is every optional field the kernel writes, in the
 * data and in the values it carries (a message, an invocation, a receipt, an
 * outcome, telemetry, a failure record, a session descriptor, a child
 * result). It is a guard against a mistyped read, not a validator: see
 * `eventData()` for what it leaves unchecked.
 */
const CHECKS: { [T in KernelEventType]: (data: Shape) => boolean } = {
  "session.started": (data) => descriptor(data.session),
  "message.appended": (data) => message(data.message),
  "context.compacted": (data) =>
    id(data.summarizesThroughEventId) &&
    message(data.summary) &&
    shapes(data.evidenceRefs) &&
    (data.scope === "local" || data.scope === "including_inherited") &&
    number(data.projectorVersion) &&
    optional(data.model, isShape),
  "model.call.started": (data) => {
    const change = shape(data.configChange);
    const drift = shape(data.fingerprintChange);
    return (
      id(data.configId) &&
      number(data.configVersion) &&
      text(shape(data.provider)?.provider) &&
      text(shape(data.provider)?.model) &&
      (data.contextThroughEventId === null || id(data.contextThroughEventId)) &&
      (data.configChange === undefined ||
        (change !== null &&
          text(change.previousConfigId) &&
          number(change.previousConfigVersion) &&
          text(change.previousModelCallEventId))) &&
      optional(data.fingerprint, fingerprint) &&
      optional(
        data.contextCompactionEventId,
        (value) => value === null || text(value),
      ) &&
      (data.fingerprintChange === undefined ||
        (drift !== null &&
          text(drift.layer) &&
          text(drift.history) &&
          text(drift.previousEventId) &&
          optional(drift.expectedRebuild, isShape))) &&
      optional(data.fingerprintError, text)
    );
  },
  "model.call.completed": (data) =>
    telemetry(data.telemetry) &&
    optional(data.error, text) &&
    optional(
      data.providerSnapshot,
      (value) =>
        text(shape(value)?.provider) &&
        optional(shape(value)?.rawArtifact, isShape),
    ) &&
    optional(
      data.responseTelemetry,
      (value) => value === null || telemetry(value),
    ) &&
    optional(data.failure, failure),
  "model.call.interrupted": (data) =>
    (data.phase === "invoke" || data.phase === "record") &&
    id(data.interruptedEventId) &&
    text(data.reason),
  "model.protocol.error": (data) => text(data.error),
  "action.started": (data) => invocation(data.invocation),
  "action.completed": (data) =>
    invocation(data.invocation) &&
    receipt(data.receipt) &&
    shape(data.receipt)?.invocationId === shape(data.invocation)?.invocationId,
  "authorization.decided": (data) =>
    text(data.callId) &&
    text(data.toolName) &&
    id(data.invocationId) &&
    optional(data.idempotencyKey, text) &&
    (data.decision === "allow" ||
      data.decision === "ask" ||
      (data.decision === "deny" && text(data.reason))) &&
    optional(data.reason, text) &&
    optional(data.grant, text) &&
    optional(data.request, isShape),
  "authorization.requested": (data) =>
    text(data.callId) &&
    text(data.toolName) &&
    optional(data.idempotencyKey, text) &&
    optional(data.decisionEventId, text) &&
    optional(data.reason, text) &&
    optional(data.request, isShape),
  "budget.exceeded": (data) => {
    const usage = shape(data.usage);
    return (
      ["cost", "tokens", "actions", "model_calls"].includes(
        data.kind as string,
      ) &&
      amount(data.limit) &&
      amount(data.measured) &&
      (data.scope === "session" || data.scope === "run") &&
      usage !== null &&
      amount(usage.costUsd) &&
      amount(usage.tokens) &&
      amount(usage.actions) &&
      amount(usage.modelCalls) &&
      optional(usage.modelCallsStarted, amount)
    );
  },
  "child.started": (data) =>
    id(data.childSessionId) &&
    id(data.forkEventId) &&
    id(data.configId) &&
    optional(data.purpose, text),
  "child.completed": (data) =>
    childResult(data.result) &&
    message(data.message) &&
    optional(data.mailboxMessage, mailboxMessage),
  "mailbox.message.received": (data) =>
    mailboxMessage(data.mailboxMessage) && message(data.message),
  "run.completed": (data) => outcome(data.outcome),
  "feedback.recorded": (data) => {
    const feedback = shape(data.feedback);
    return (
      feedback !== null &&
      text(shape(feedback.target)?.sessionId) &&
      text(shape(feedback.author)?.kind) &&
      text(feedback.kind) &&
      "value" in feedback
    );
  },
  "evaluation.recorded": (data) => {
    const evaluation = shape(data.evaluation);
    return (
      evaluation !== null &&
      text(shape(evaluation.evaluator)?.id) &&
      text(shape(evaluation.target)?.sessionId) &&
      (evaluation.outcome === "evaluated" ||
        evaluation.outcome === "not_evaluated") &&
      isShape(evaluation.scores) &&
      Array.isArray(evaluation.evidenceRefs)
    );
  },
  "environment.recorded": (data) => isShape(data.environment),
  "workspace.changed": (data) => {
    const change = shape(data.change);
    const digest = (value: unknown) => value === null || text(value);
    return (
      change !== null &&
      text(change.path) &&
      text(change.invocationId) &&
      optional(change.beforeSha256, digest) &&
      optional(change.afterSha256, digest) &&
      optional(change.diff, isShape) &&
      optional(change.metadata, isShape)
    );
  },
};

// Every value of EVENT_TYPES has a data type above, and nothing else does.
type EventTypeValue = (typeof EVENT_TYPES)[keyof typeof EVENT_TYPES];
const COVERS_EVERY_EVENT_TYPE: [EventTypeValue] extends [KernelEventType]
  ? [KernelEventType] extends [EventTypeValue]
    ? true
    : never
  : never = true;
void COVERS_EVERY_EVENT_TYPE;

/**
 * Reads a known event safely. Returns `event.data`, typed for `type`, when
 * the event is of that type and its data has the shape that type's events
 * have; otherwise `null`. `null` therefore means "not this event, or not one
 * this reader can trust": an event of another type, a host event that
 * reuses the name with different data, a damaged event, or data that is not
 * an object.
 *
 * What the check covers: every required field is present and of the right
 * kind (a string, a finite number, an array, an object, one of the allowed
 * values), and every optional field the kernel writes is of the right kind
 * when it is present. That holds for the data itself and for the values it
 * carries: a message, an invocation and its call, a receipt, an outcome
 * with its `heldCalls`, `heldCallIds`, `completedByCallIds` and `kind`,
 * telemetry, a `failure` record, a provider snapshot, a session descriptor,
 * a child result, a mailbox message, a workspace change. A receipt in an
 * `action.completed` event must name the event's invocation.
 *
 * What it does not check: the blocks inside a message's or a receipt's
 * `content`; the fields of an artifact reference (a list of them is checked
 * to be a list of objects); `metadata`, `providerMetadata`, `request` and
 * `failure.detail` beyond being an object where one is required; whether a
 * string is non-empty (only ids the kernel itself assigns are), a timestamp
 * parses, or a number is in range or whole (only an outcome's `turns` and
 * the figures of `budget.exceeded` are checked not to be negative); and
 * stop reasons and limit kinds beyond being strings, so that a value a
 * later version adds still reads. Each field is read once for the check; an
 * accessor that answers differently on a later read is not defended
 * against. It is a guard against a mistyped read, not a substitute for the
 * `assert…` functions.
 *
 * The returned value is the event's own `data` object, not a copy. Nothing
 * is thrown for any input: an event or data whose property read throws (a
 * getter that throws, a revoked proxy) reads as `null` too. Fields added by
 * a later kernel version are ignored, so an event from a newer writer still
 * reads.
 *
 * It takes one call per type. `JournalEvent` is open on `type` and `data`,
 * so `switch (event.type)` does not narrow `event.data` in a `case`; call
 * `eventData(event, <that type>)` inside the case, or instead of the
 * switch, to get the typed and checked data.
 *
 * ```ts
 * const done = eventData(event, EVENT_TYPES.runCompleted);
 * if (done !== null && done.outcome.status === "limited") { … }
 * ```
 */
export function eventData<T extends KernelEventType>(
  event: Pick<JournalEvent<unknown>, "type" | "data">,
  type: T,
): KernelEventDataMap[T] | null {
  // One guard around every read: a getter on `type` or `data` that throws,
  // and a revoked proxy, are damaged events like any other.
  try {
    if (event === null || typeof event !== "object" || event.type !== type) {
      return null;
    }
    const check = Object.hasOwn(CHECKS, type) ? CHECKS[type] : undefined;
    const data = shape(event.data);
    if (check === undefined || data === null) return null;
    return check(data) ? (data as unknown as KernelEventDataMap[T]) : null;
  } catch {
    return null;
  }
}
