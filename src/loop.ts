import { assertArtifactRef } from "./artifacts.js";
import {
  compareFingerprints,
  fingerprintContext,
  isContextFingerprint,
  type ContextFingerprint,
} from "./fingerprint.js";
import { assertJsonSerializable, cloneJson } from "./json.js";
import type { JournalStore } from "./journal.js";
import { receiveMailbox, type MailboxStore } from "./mailbox.js";
import {
  AWAITING_AUTHORIZATION_STATUS,
  DENIED_STATUS,
  EVENT_TYPES,
  MALFORMED_CALL_STATUS,
  OUTPUT_LIMIT_CONTINUATION_STATUS,
  messageEvent,
  projectContext,
} from "./projection.js";
import { defaultRuntime, type RuntimeServices } from "./runtime.js";
import type {
  ActionAuthorization,
  ActionInvocation,
  ActionReceipt,
  AppendEventInput,
  CanonicalMessage,
  ContextProjection,
  HeldCall,
  ImmutableRunConfig,
  JournalEvent,
  LoopLimitKind,
  LoopOutcome,
  Metadata,
  ModelStreamEvent,
  ModelTelemetry,
  NormalizedModelResponse,
  TokenUsage,
  ToolCallBlock,
} from "./protocol.js";

/**
 * Opt-in recovery from a tool call whose arguments did not parse, usually
 * because the model's output was cut off part-way through the call.
 */
export interface MalformedToolCallRecovery {
  /**
   * How many cut-off turns in a row the loop answers and follows with
   * another model call. One more ends the run `limited` with
   * `kind: "malformed_tool_calls"` and `limit` set to this number. A
   * non-negative safe integer; 0 journals the turn and its error results
   * and ends the run without asking the model again.
   *
   * There is no default: unset, there is no bound. Without it and without a
   * `budget`, a model that is cut off the same way every time is asked
   * again until the host cancels. The bound and the budget are the host's
   * backstops.
   *
   * The count is shared with `continueAfterOutputLimit`: it is the number
   * of cut-off turns in a row of either kind, read from the journal. Each
   * option's bound is applied to turns of its own kind only. So when only
   * this option sets a bound, a turn with a malformed call ends the run
   * once that many cut-off turns of either kind came directly before it,
   * and an answer cut off at the output limit is always continued.
   */
  maxConsecutive?: number;
  /**
   * Words the error tool result of a malformed call, in place of the default
   * text, so a host can name its own tools or give its own advice. Either a
   * non-empty string, used as it is for every malformed call, or a function
   * that words the result of one call: the default names the tool, the
   * parse error, and the stop reason, and a fixed string cannot.
   *
   * A function is called once for each malformed call, live and in crash
   * repair, before any call of that turn is authorized or executed. It
   * receives a copy and must return a non-empty string synchronously. Only
   * the text changes, for a string as for a function: the result is still
   * an error result with `metadata.status: "malformed_call"`,
   * `metadata.parseError` and `metadata.stopReason`.
   *
   * If the function throws or returns anything else, the loop call ends
   * `failed` with the problem in the journaled outcome, and every malformed
   * call of that turn is answered with the default text below instead. A
   * malformed call is not left without its result, because a later loop
   * call that does not set this option would end `failed` on it every
   * time. No other call of the turn is authorized or run: they stay
   * never-started, and crash repair runs them at the start of the next loop
   * call, which does not ask this function about the calls already
   * answered.
   *
   * Unset, the text is: `Tool "<name>" was not run: its arguments were
   * incomplete or not valid JSON (<parse error>).`, then ` The model output
   * stopped with reason "<stop reason>".` when the journal says, then
   * ` Send the call again with complete arguments. If the output limit cut
   * it off, do the work in smaller steps.`
   */
  message?: string | ((call: MalformedToolCallDescription) => string);
}

/** What `MalformedToolCallRecovery.message` is asked to word a result for. */
export interface MalformedToolCallDescription {
  /**
   * A copy of the call as it was journaled. `call.name` is the tool, and
   * `call.input` is whatever the normalizer kept of the unparsed arguments
   * (`{ raw: "<text>" }` from the kernel's normalizers).
   */
  call: ToolCallBlock;
  /** The call's `inputParseError`. */
  parseError: string;
  /**
   * Stop reason of the model response that issued the call, for example
   * `length`. Null when the journal does not say, which crash repair can
   * meet in a journal it did not write; it is never guessed.
   */
  stopReason: string | null;
}

/** Opt-in continuation of plain text that stopped at the output limit. */
export interface OutputLimitContinuation {
  /**
   * How many cut-off turns in a row the loop follows with a continuation
   * message and another model call. One more ends the run `limited` with
   * `kind: "output_limit"` and `limit` set to this number. A non-negative
   * safe integer; with 0 a cut-off answer ends the run `limited` at once.
   *
   * There is no default: unset, there is no bound. Without it and without a
   * `budget`, a model whose answer is cut off every time is asked to
   * continue until the host cancels. The bound and the budget are the
   * host's backstops.
   *
   * The count is shared with `recoverMalformedToolCalls`: it is the number
   * of cut-off turns in a row of either kind, read from the journal. Each
   * option's bound is applied to turns of its own kind only. So when only
   * this option sets a bound, a cut-off answer ends the run once that many
   * cut-off turns of either kind came directly before it, and a turn with a
   * malformed call is always answered and followed by another model call.
   */
  maxConsecutive?: number;
  /**
   * Text of the user message that asks the model to go on, in place of the
   * default. Either a non-empty string, used as it is every time, or a
   * function that words one request, so the text can depend on the answer
   * that was cut off or on how many times in a row the model has been
   * asked.
   *
   * A function is called once for each continuation message, live and when
   * a loop call continues an answer an earlier one left cut off. It
   * receives a copy and must return a non-empty string synchronously. If it
   * throws or returns anything else, the loop call ends `failed` with the
   * problem in the journaled outcome and no continuation message is
   * appended. The answer is still the end of the context, so the next loop
   * call that sets this option asks the function again.
   *
   * Unset, the text is: `Your previous message reached the output limit and
   * was cut off. Continue exactly where it stopped.`
   */
  message?: string | ((cutOff: OutputLimitContinuationDescription) => string);
}

/** What `OutputLimitContinuation.message` is asked to word a request for. */
export interface OutputLimitContinuationDescription {
  /**
   * A copy of the assistant message that stopped at the output limit, as it
   * was journaled.
   */
  message: CanonicalMessage;
  /**
   * How many cut-off turns in a row this one makes, counting it: 1 for the
   * first. It is the count `maxConsecutive` bounds, read from the journal,
   * and it counts turns answered under `recoverMalformedToolCalls` as well
   * as continued answers.
   */
  consecutive: number;
}

export interface ModelRequest {
  sessionId: string;
  turnId: string;
  config: ImmutableRunConfig;
  context: ContextProjection;
  /**
   * Present when the host wants incremental output. A streaming-capable
   * invoker forwards deltas here and still returns the complete normalized
   * response; a non-streaming invoker may ignore it.
   */
  onStream?: (event: ModelStreamEvent) => void;
}

/**
 * Calls the model once and returns its normalized response.
 *
 * `signal` is the loop's `signal` option. The supported way to have an
 * aborted call end the loop call `cancelled` is to catch the abort and
 * return a response whose `telemetry.stopReason` is `aborted`, with whatever
 * content had arrived (none is accepted).
 *
 * Known limitation: an invoker that throws because of the abort is treated
 * as any other thrown call. The call is journaled with `error`, the retry
 * hook is not consulted because the signal is aborted, and the loop call
 * ends `failed` with the thrown message, not `cancelled`. The loop does not
 * guess that a throw was a cancellation.
 */
export interface ModelInvoker {
  invoke(
    request: ModelRequest,
    signal?: AbortSignal,
  ): Promise<NormalizedModelResponse>;
}

/**
 * Telemetry a host observed for a model call before it failed: any subset of
 * `ModelTelemetry`, with any subset of `usage`. `latencyMs` is not here; it
 * is `ModelCallError.latencyMs`.
 */
export type ModelCallFailureTelemetry = Partial<
  Omit<ModelTelemetry, "latencyMs" | "usage">
> & { usage?: Partial<TokenUsage> };

/**
 * What a `ModelCallError` can carry besides its message. Every field is
 * optional, and none is validated by the constructor.
 */
export interface ModelCallErrorOptions {
  /**
   * What the host knows about the failure, as JSON-serializable data: an
   * HTTP status, a provider error code, whether it was a network outage or
   * a stream cut, how many bytes arrived. The kernel records it and does
   * not read it; the shape is the host's own.
   *
   * An object property whose value is `undefined` is left out, at any
   * depth, as `JSON.stringify` leaves it out, so an optional field may be
   * written `{ httpStatus: response?.status }`. Anything else that is not
   * JSON still cannot be journaled: a function, a bigint, a symbol, a
   * non-finite number, `undefined` inside an array, a class instance, a
   * cycle. The whole `detail` is then left out and `failure.invalid` says
   * why.
   */
  detail?: unknown;
  /** How long the call ran before it failed, in milliseconds. */
  latencyMs?: number;
  /**
   * What the provider reported before the failure, when it reported
   * anything: a request id, the served model, usage so far, a cost.
   */
  telemetry?: ModelCallFailureTelemetry;
  /** The underlying error, kept as `Error.cause`. Not journaled. */
  cause?: unknown;
}

/**
 * What the loop journals as `failure` on the `model.call.completed` event of
 * a model call that threw a `ModelCallError`: the fields the error carried,
 * each only when it was given and valid.
 */
export interface ModelCallFailure {
  /**
   * `ModelCallError.detail`, copied without object properties whose value
   * was `undefined`. Typed `unknown` because its shape is the host's: the
   * kernel never reads it, and a reader narrows it to what its own invoker
   * writes.
   */
  detail?: unknown;
  /** `ModelCallError.latencyMs`. */
  latencyMs?: number;
  /**
   * `ModelCallError.telemetry`, copied field by field: every field that is
   * valid is here, and one that is not is left out and named in `invalid`.
   * A `latencyMs` inside it is never kept; the latency of a failed call is
   * `ModelCallError.latencyMs`.
   */
  telemetry?: ModelCallFailureTelemetry;
  /**
   * One sentence for each field the error carried that could not be
   * journaled (a `detail` that is not JSON, a negative `latencyMs`, a
   * malformed figure inside `telemetry`). That field is left out; the others
   * are kept, and the run goes on as for any thrown call. Absent when every
   * given field was valid.
   */
  invalid?: string[];
  /**
   * Present when the error said something about what the call consumed and
   * its cost cannot be read from it: a `telemetry.costUsd` that was given
   * and is not a non-negative finite number, a `telemetry` that could not
   * be read at all, or, with no `costUsd`, a usage figure that is malformed.
   * The value is the reason. The budget and the telemetry projection then
   * count the call as unpriced, never as free.
   */
  unpriced?: string;
}

/**
 * An error a `ModelInvoker` may throw to say more about a failed call than a
 * message string can. A model invocation that throws is journaled as a
 * `model.call.completed` event with `error` (the message) and placeholder
 * telemetry (`latencyMs: 0`, zero usage, `stopReason: "error"`). When, and
 * only when, the thrown value is a `ModelCallError` (`isModelCallError()`
 * is true for it), the event also carries `failure`: the `detail`,
 * `latencyMs` and `telemetry` given here.
 * `error` and the placeholder `telemetry` are journaled exactly as for any
 * other thrown value, so readers that know nothing of `failure` see what
 * they always saw. Any other thrown value journals no `failure`.
 *
 * Throwing it changes nothing else about the turn: `modelRetryDelayMs`
 * receives this same error object and decides whether to retry, and without
 * a retry the run ends `failed` with the message.
 *
 * Budget. What the error says the call consumed is counted, and a cost that
 * is not known is never counted as zero:
 *
 * - no `telemetry`, or telemetry that reports no cost and no tokens (a
 *   request id, say, or usage that is all zeros): the call is free, as any
 *   other thrown call is;
 * - a valid `telemetry.costUsd`: that cost is counted;
 * - usage above zero and no `costUsd`: the budget's `priceModelCall` is
 *   asked, with the placeholder telemetry overlaid with what the error
 *   reported; with no such hook the call is unpriced, and a cost bound
 *   cannot be enforced, exactly as for a completed call with no cost;
 * - a `costUsd` that was given and is not a non-negative finite number, a
 *   `telemetry` that cannot be read, or, with no `costUsd`, a malformed
 *   usage figure: the call is unpriced, whatever hook there is.
 *
 * `telemetry.usage` tokens are counted toward `maxTokens`.
 * `measureBudgetUsage()` and `telemetryProjection` read the same fields and
 * agree. The budget is checked before each retry of the call as well as
 * before each turn.
 *
 * The constructor does not validate. The loop reads `telemetry` field by
 * field: a field it cannot journal is left out and named in
 * `failure.invalid`, the valid ones are kept, and it never fails the run.
 * The loop recognises the class with `isModelCallError()`, not with
 * `instanceof`, so an error built by a second copy of the kernel in the
 * same process is journaled the same way.
 *
 * ```ts
 * throw new ModelCallError("stream ended after 900 s", {
 *   detail: { kind: "stream_cut", httpStatus: 200 },
 *   latencyMs: 900_000,
 *   telemetry: { requestId: "req_123", usage: { outputTokens: 4096 } },
 * });
 * ```
 */
export class ModelCallError extends Error {
  /** See `ModelCallErrorOptions.detail`. */
  readonly detail?: unknown;
  /** See `ModelCallErrorOptions.latencyMs`. */
  readonly latencyMs?: number;
  /** See `ModelCallErrorOptions.telemetry`. */
  readonly telemetry?: ModelCallFailureTelemetry;

  constructor(message: string, options: ModelCallErrorOptions = {}) {
    super(
      message,
      options.cause === undefined ? undefined : { cause: options.cause },
    );
    this.name = "ModelCallError";
    if (options.detail !== undefined) this.detail = options.detail;
    if (options.latencyMs !== undefined) this.latencyMs = options.latencyMs;
    if (options.telemetry !== undefined) this.telemetry = options.telemetry;
  }
}

const MODEL_CALL_ERROR_BRAND = Symbol.for(
  "@sagapranav/harness-kernel/ModelCallError",
);
Object.defineProperty(ModelCallError.prototype, MODEL_CALL_ERROR_BRAND, {
  value: true,
});

/**
 * Whether `value` is a `ModelCallError`, from this copy of the kernel or
 * from another one. Two copies can be installed side by side (a host and
 * a provider adapter each resolving their own), and then `instanceof` is
 * false for an error built by the other copy. The class is recognised by a
 * `Symbol.for()` mark on its prototype, which every copy shares. The loop
 * uses this check, so a `ModelCallError` from any copy journals its
 * `failure`; use it in a retry hook for the same reason. Never throws.
 *
 * Any object that carries the mark is accepted, by design: that is what
 * lets one copy recognise another's error, and it means the check is a
 * recognition of intent, not a proof of origin. A value an invoker throws
 * with the mark on it is read as a `ModelCallError`, so its `telemetry` is
 * journaled and its cost and tokens are counted, field by field under the
 * same checks as for the class itself. An invoker is the host's own code
 * and can already report any cost by returning a response.
 */
export function isModelCallError(value: unknown): value is ModelCallError {
  try {
    return (
      typeof value === "object" &&
      value !== null &&
      (value as Record<symbol, unknown>)[MODEL_CALL_ERROR_BRAND] === true
    );
  } catch {
    return false;
  }
}

export interface ActionExecutor {
  execute(
    invocation: ActionInvocation,
    signal?: AbortSignal,
  ): Promise<ActionReceipt>;
}

/**
 * Spend bounds checked before every new model call: before each turn, and
 * before each retry of a model call that threw. Usage is measured from the
 * journal, never from process memory, so it survives crashes and
 * continuations. A limit is the amount that may be used: once measured usage
 * reaches it, no further model call starts.
 *
 * The bounds stop model calls, not the work a model call already asked for.
 * A tool call the model has issued is completed: the calls of the turn under
 * way are executed, and so is a call that a crash left unstarted, even when
 * the journal already shows a bound reached (`maxActions` included). The
 * run then stops before the next model call. So usage can pass a bound by
 * what one model call and its tool calls consume.
 *
 * A stop before a turn returns `limited` with the turns completed so far; a
 * stop before a retry returns `limited` with the turn under way counted.
 * Under `maxCostUsd`, a call whose cost is unknown ends the run `failed`
 * instead (`budget.maxCostUsd cannot be enforced: ...`) at the same two
 * points.
 */
export interface LoopBudget {
  /** Total model cost in USD. Requires every call to be priceable. */
  maxCostUsd?: number;
  /** Total `usage.inputTokens + usage.outputTokens` as journaled. */
  maxTokens?: number;
  /** Total `action.started` events, i.e. side effects begun. */
  maxActions?: number;
  /**
   * Total `model.call.started` events, i.e. model calls begun: every attempt
   * of every turn, including one that threw, one whose response was
   * rejected, and one lost to a crash. Unlike `maxTurns`, which counts the
   * turns of one `runAgentLoop()` invocation in memory, this is measured
   * from the journal, so it holds across checkpoints, continuations, and
   * crashes.
   */
  maxModelCalls?: number;
  /**
   * `session` (default) counts the whole journal. `run` counts events after
   * the most recent `run.completed` whose outcome is not `checkpointed`, so a
   * checkpoint continuation keeps spending the same allowance.
   */
  scope?: "session" | "run";
  /** Host pricing for calls whose telemetry carries no `costUsd`. */
  priceModelCall?: (telemetry: ModelTelemetry) => number;
  /**
   * Host pricing for a model call that crashed between its request and its
   * journaled completion. The provider may have billed it, but no telemetry
   * exists, so the host supplies an estimate (or 0 if it knows such requests
   * are free). `started` is the call's model.call.started event when the
   * journal still identifies it. Without this hook such a call is unpriced.
   */
  priceInterruptedCall?: (call: {
    interruptionEventId: string;
    started: JournalEvent | null;
  }) => number;
}

export interface AgentLoopOptions {
  /**
   * The session whose journal the loop reads and appends to. The loop does
   * not check that the session was created: it reads whatever
   * `journal.read(sessionId)` returns. An id with an empty journal gets a
   * model call with an empty context (plus what `project` adds), and its
   * journal then has no `session.started` event. Create the session first,
   * with `SessionManager.create()` or `fork()`, when anything reads that
   * event or the session catalog.
   */
  sessionId: string;
  config: ImmutableRunConfig;
  journal: JournalStore;
  model: ModelInvoker;
  actions: ActionExecutor;
  /** Recipient-owned delivery at turn boundaries; senders only write the mailbox. */
  mailbox?: MailboxStore;
  /** Maximum pending observations incorporated per boundary. Default 100. */
  maxMailboxMessagesPerTurn?: number;
  /**
   * Asks the loop to stop. The loop reads it before each turn and after the
   * wait before a retry of a model call, and ends `cancelled` there.
   *
   * Crash repair reads it too. A loop call whose signal is aborted when it
   * starts, or becomes aborted during crash repair, calls no host function
   * from then on: not `reconcileAction`, not a `message` function of the
   * cut-off options, not `authorizeAction`, not the executor. Repair ends
   * at the first step that would need one of them and the loop call ends
   * `cancelled` with `turns: 0`; the next loop call repairs the rest. What
   * needs no host function and comes before that step is still written: a
   * result message that was lost, the result of a call the gate had denied,
   * the result of a malformed call or a continuation request worded by a
   * fixed text or the default. Calls are settled in source order, so a
   * journaled denial or hold that stands after the first call that needs
   * the executor is written by the next loop call. Two outcomes are not
   * changed by the signal, because they need no host function: an action
   * with no receipt and no `reconcileAction` still ends the loop call
   * `checkpointed`, and a finished turn whose outcome was lost is still
   * replayed.
   *
   * The signal is also passed to the model invoker and to every executor,
   * which decide for themselves what to do with it. The loop does not
   * abandon them: the tool calls of a turn under way are completed and
   * answered before the loop call ends. See `ModelInvoker` for how an
   * aborted model call ends `cancelled`.
   */
  signal?: AbortSignal;
  /**
   * The most turns (model calls that returned a response) this loop call
   * makes. A non-negative safe integer. When the last of them leaves work to
   * do, the loop call ends `limited` with `limit` set to this number (and
   * `kind: "turns"` when a `budget` is configured). `0` repairs what an
   * earlier loop call left and ends `limited` without a model call.
   *
   * There is no default: unset, the loop call has no turn limit and runs
   * until the model finishes, a checkpoint, a failure, a cancellation, or a
   * bound the host set (`budget`, a `maxConsecutive` of the cut-off
   * options). Before 0.3.2 an unset `maxTurns` meant 100; pass
   * `maxTurns: 100` for that. It is the host's backstop against a model
   * that never finishes. The model is not told about it, and it counts in
   * memory for one loop call: `budget.maxModelCalls` is the bound that holds
   * across checkpoints and crashes.
   */
  maxTurns?: number;
  /** Host hook for renewing queue/session leases before every bounded turn. */
  beforeTurn?: () => Promise<void>;
  /**
   * Graceful host deadline hook. Return a reason before a new turn to persist a
   * checkpointed outcome that a queue worker may continue in another process.
   */
  shouldCheckpoint?: () => string | null;
  /** Host identity/time services; inject for deterministic or non-default runtimes. */
  runtime?: RuntimeServices;
  /**
   * Override context construction for retrieval, inherited child context, or
   * application-specific projections.
   */
  project?: () => Promise<ContextProjection>;
  /**
   * Host postcondition check for an action interrupted before its completion
   * event, or resolved as pending/unknown. Return a terminal receipt to record
   * the established result and let the run continue; return null to leave the
   * session checkpointed for a later reconciliation attempt.
   */
  reconcileAction?: (item: {
    invocation: ActionInvocation;
    receipt?: ActionReceipt;
  }) => Promise<ActionReceipt | null>;
  /**
   * Retry policy for thrown model invocations. Return a delay in milliseconds
   * to retry the same turn, or null to record a failed outcome. Every attempt
   * is journaled as its own model.call.started/completed pair. `error` is
   * the value the invoker threw, untouched: a `ModelCallError` arrives as
   * that object, with its `detail`, so the policy can tell an outage from a
   * rate limit without parsing the message.
   */
  modelRetryDelayMs?: (
    error: unknown,
    attempt: number,
  ) => number | null | Promise<number | null>;
  /**
   * Receives incremental model output forwarded from the invoker. Streaming
   * is a live projection for UIs; the journal still records only complete
   * responses, so nothing durable depends on having observed the stream.
   */
  onModelStream?: (event: ModelStreamEvent, turnId: string) => void;
  /**
   * Host policy gate consulted for every tool call before its action.started
   * event, including never-started calls found by crash recovery. Every
   * decision is journaled as authorization.decided. `deny` gives the model an
   * error tool result and no side effect; `ask` records
   * authorization.requested, holds that call, and checkpoints the run until a
   * later invocation's gate answers allow or deny. A hook that throws or
   * returns a malformed decision fails the run; it is never a silent allow.
   */
  authorizeAction?: (
    invocation: ActionInvocation,
  ) => Promise<ActionAuthorization>;
  /**
   * Stop before a new model call, a retry included, once journaled cost,
   * tokens, started actions, or started model calls reach a bound. Appends
   * budget.exceeded and returns a `limited` outcome naming the bound in
   * `kind`. See `LoopBudget` for when the bounds are read.
   */
  budget?: LoopBudget;
  /**
   * Record a `configChange` field on the first model.call.started event made
   * under a config id or version that differs from the journal's most recent
   * model call. The marker and the call are one event, so neither can exist
   * without the other.
   */
  markConfigChanges?: boolean;
  /**
   * Add a context fingerprint to every model.call.started event and, from
   * the session's second fingerprinted call on, how it differs from the
   * previous one. Diagnoses prompt-cache misses; never changes the request
   * and never fails the run: a context that cannot be fingerprinted is
   * journaled with `fingerprintError` instead.
   */
  fingerprintContext?: boolean;
  /**
   * Let a tool end the run. When every tool call of a turn has a `succeeded`
   * receipt and at least one of them carries `completesRun: true`, the loop
   * appends the tool results as usual and then ends the run `completed`,
   * naming those calls in `completedByCallIds`, without another model call.
   * A turn with a failed, denied, pending, unknown, or held call is not
   * completed this way: the loop goes on, or checkpoints, exactly as it
   * would without the option. Crash recovery applies the same rule to the
   * journal, so a crash after the receipt and before run.completed does not
   * cost a model call either. Unset, `completesRun` is ignored.
   */
  completeOnReceipt?: boolean;
  /**
   * Keep going when a tool call's arguments did not parse (`inputParseError`
   * on the block), which is what a response cut off inside a tool call looks
   * like. Unset, such a response is a protocol error: the run ends `failed`
   * and the assistant message is not journaled. Set, the message is
   * journaled as it arrived, the malformed call is never shown to the gate
   * and never executed, and it gets an error tool result that names the
   * parse error and the stop reason, so the model can send the call again.
   * The other calls of the turn run as usual. `message` lets the host word
   * the error result.
   *
   * `true` is the option with nothing set: the default text and no bound.
   * `maxConsecutive` bounds how many cut-off turns in a row are answered
   * this way. There is no bound unless the host sets one: without
   * `maxConsecutive` and without a `budget`, a model that is cut off the
   * same way every time is asked again until the host cancels. The bound
   * and the budget are the host's backstops.
   *
   * A loop call that ends before the turn is settled still answers the
   * malformed calls: when the gate or `message` fails (`failed`), and when
   * crash repair is stopped by the signal after their wording is settled
   * (`cancelled`). The results of that one turn can then be out of source
   * order, since the malformed calls are answered ahead of the calls left
   * for crash repair. Each result still names its call.
   *
   * A crash between the assistant message and its results is the one thing
   * that leaves a malformed call unanswered, as does a loop call that is
   * aborted before a `message` function could be asked. A loop call with
   * the option answers it. One without the option does not execute it: it
   * ends `failed` with `tool call <id> has invalid JSON arguments: <parse
   * error>`, the error the live loop gives such a response, before the gate
   * is asked and before any call of that turn runs, and it does so again
   * until a loop call with the option has answered the call. So keep the
   * option set on every later loop call of the session.
   */
  recoverMalformedToolCalls?: boolean | MalformedToolCallRecovery;
  /**
   * Keep going when a turn with no tool call stops with reason `length`.
   * Unset, that ends the run `checkpointed` with the reason "model output
   * limit reached". Set, the loop appends a user message asking the model
   * to continue and takes another turn. `message` lets the host word the
   * request, with a fixed text or a function.
   *
   * `true` is the option with nothing set: the default text and no bound.
   * `maxConsecutive` bounds how many cut-off turns in a row are continued.
   * There is no bound unless the host sets one: without `maxConsecutive`
   * and without a `budget`, a model whose answer is cut off every time is
   * asked to continue until the host cancels. The bound and the budget are
   * the host's backstops.
   */
  continueAfterOutputLimit?: boolean | OutputLimitContinuation;
}

/** Reads through a function call so control flow narrowing cannot cache it. */
function isAborted(signal?: AbortSignal): boolean {
  return signal?.aborted === true;
}

function toolCalls(message: CanonicalMessage): ToolCallBlock[] {
  return (Array.isArray(message.content) ? message.content : []).filter(
    (block): block is ToolCallBlock =>
      typeof block === "object" && block !== null && block.type === "tool_call",
  );
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function eventRecord(event: JournalEvent): Record<string, unknown> {
  return typeof event.data === "object" &&
    event.data !== null &&
    !Array.isArray(event.data)
    ? (event.data as Record<string, unknown>)
    : {};
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function artifactError(value: unknown): string | null {
  try {
    assertArtifactRef(value as Parameters<typeof assertArtifactRef>[0]);
    return null;
  } catch (error) {
    return errorText(error);
  }
}

function contentProtocolError(
  value: unknown,
  path = "message.content",
): string | null {
  if (!Array.isArray(value)) return `${path} must be an array`;
  for (const [index, candidate] of value.entries()) {
    const block = record(candidate);
    if (block === null) return `${path}[${index}] must be an object`;
    switch (block.type) {
      case "text":
        if (typeof block.text !== "string")
          return `${path}[${index}].text must be a string`;
        break;
      case "image":
      case "file": {
        const issue = artifactError(block.artifact);
        if (issue !== null)
          return `${path}[${index}].artifact is invalid: ${issue}`;
        if (
          block.type === "image" &&
          block.alt !== undefined &&
          typeof block.alt !== "string"
        ) {
          return `${path}[${index}].alt must be a string`;
        }
        break;
      }
      case "tool_call":
        if (typeof block.id !== "string" || block.id.length === 0)
          return `${path}[${index}].id must be a non-empty string`;
        if (typeof block.name !== "string" || block.name.length === 0)
          return `${path}[${index}].name must be a non-empty string`;
        if (
          block.inputParseError !== undefined &&
          typeof block.inputParseError !== "string"
        ) {
          return `${path}[${index}].inputParseError must be a string`;
        }
        break;
      case "tool_result": {
        if (
          typeof block.toolCallId !== "string" ||
          block.toolCallId.length === 0
        ) {
          return `${path}[${index}].toolCallId must be a non-empty string`;
        }
        if (block.name !== undefined && typeof block.name !== "string")
          return `${path}[${index}].name must be a string`;
        if (typeof block.isError !== "boolean")
          return `${path}[${index}].isError must be a boolean`;
        const nested = contentProtocolError(
          block.content,
          `${path}[${index}].content`,
        );
        if (nested !== null) return nested;
        break;
      }
      case "reasoning":
        if (block.text !== undefined && typeof block.text !== "string")
          return `${path}[${index}].text must be a string`;
        if (block.redacted !== undefined && typeof block.redacted !== "boolean")
          return `${path}[${index}].redacted must be a boolean`;
        if (
          block.signature !== undefined &&
          typeof block.signature !== "string"
        )
          return `${path}[${index}].signature must be a string`;
        if (block.details !== undefined && !Array.isArray(block.details))
          return `${path}[${index}].details must be an array`;
        break;
      case "provider":
        if (typeof block.provider !== "string" || block.provider.length === 0)
          return `${path}[${index}].provider must be a non-empty string`;
        if (
          typeof block.providerType !== "string" ||
          block.providerType.length === 0
        ) {
          return `${path}[${index}].providerType must be a non-empty string`;
        }
        if (
          block.placement !== undefined &&
          block.placement !== "content" &&
          block.placement !== "item"
        ) {
          return `${path}[${index}].placement is invalid`;
        }
        if (block.rawArtifact !== undefined) {
          const issue = artifactError(block.rawArtifact);
          if (issue !== null)
            return `${path}[${index}].rawArtifact is invalid: ${issue}`;
        }
        if (block.raw === undefined && block.rawArtifact === undefined) {
          return `${path}[${index}] must retain raw data or an artifact`;
        }
        break;
      default:
        return `${path}[${index}] has unknown block type ${String(block.type)}`;
    }
  }
  return null;
}

function nonNegativeNumber(value: unknown): boolean {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function tokenCount(value: unknown): boolean {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

export interface ActionStateInspection {
  /**
   * Calls journaled in an assistant message before any execution trace and
   * not held or denied by the authorization gate.
   */
  unstartedCalls: Array<{ call: ToolCallBlock; turnId: string | null }>;
  unresolved: Array<{ invocation: ActionInvocation; receipt?: ActionReceipt }>;
  missingResults: Array<{
    invocation: ActionInvocation;
    receipt: ActionReceipt;
  }>;
  /**
   * Never-started calls the gate deferred: the latest decision for the call
   * is `ask`, or an authorization.requested event is still unanswered.
   * `requestEventId` is null and `hasPlaceholder` false when a crash came
   * before the request or the placeholder tool result was journaled.
   */
  awaitingAuthorization: Array<{
    call: ToolCallBlock;
    turnId: string | null;
    requestEventId: string | null;
    hasPlaceholder: boolean;
  }>;
  /**
   * Calls with a journaled deny decision whose model-visible denial was never
   * journaled. A denial is terminal; recovery repairs the missing tool result
   * from the decision instead of consulting the gate again.
   */
  deniedWithoutResult: Array<{
    call: ToolCallBlock;
    turnId: string | null;
    decisionEventId: string;
    reason: string;
  }>;
}

/** A never-started call in source order, with what the gate last said. */
interface GatePendingCall {
  call: ToolCallBlock;
  turnId: string | null;
  /** Which issuance of this call id this is; 1 unless the id was reused. */
  ordinal: number;
  /** Stop reason of the model call that issued it, when the journal says. */
  stopReason: string | null;
  denied: { decisionEventId: string; reason: string } | null;
  /** Non-null while the call is deferred; see `awaitingAuthorization`. */
  hold: CallHold | null;
  hasPlaceholder: boolean;
}

interface CallHold {
  requestEventId: string | null;
  /** The latest `ask` decision, whose reason and request a repair reuses. */
  decisionEventId: string | null;
  reason?: string;
  request?: Metadata;
}

/**
 * Finds crash-boundary states that must be reconciled before another model
 * call. The raw journal, not the compacted context, is inspected.
 */
export function inspectActionState(
  events: JournalEvent[],
): ActionStateInspection {
  const { neverStarted, unresolved, missingResults } = scanActionState(events);
  const unstartedCalls: ActionStateInspection["unstartedCalls"] = [];
  const awaitingAuthorization: ActionStateInspection["awaitingAuthorization"] =
    [];
  const deniedWithoutResult: ActionStateInspection["deniedWithoutResult"] = [];
  for (const item of neverStarted) {
    const { call, turnId } = item;
    if (item.denied !== null) {
      deniedWithoutResult.push({ call, turnId, ...item.denied });
    } else if (item.hold !== null) {
      awaitingAuthorization.push({
        call,
        turnId,
        requestEventId: item.hold.requestEventId,
        hasPlaceholder: item.hasPlaceholder,
      });
    } else {
      unstartedCalls.push({ call, turnId });
    }
  }
  return {
    unstartedCalls,
    unresolved,
    missingResults,
    awaitingAuthorization,
    deniedWithoutResult,
  };
}

/**
 * One issuance of a tool call: a `tool_call` block in one journaled message.
 * A call id identifies a call only within the message that issued it. Some
 * providers reuse ids across turns (`call_0` every turn), so every fact the
 * journal records by call id belongs to the latest issuance of that id at
 * the time the fact was journaled, and a fact that names an invocation
 * belongs to the issuance that invocation started under.
 *
 * `scanToolCalls()` fills one of these per issuance. Crash repair
 * (`scanActionState()`) and `projectToolCalls()` both read it, so the two
 * cannot attribute a fact differently.
 */
interface CallIssuance {
  callId: string;
  /** Null until the message that issues the call is seen. */
  call: ToolCallBlock | null;
  /** The `message.appended` event that issued the call, and its message. */
  messageEventId: string;
  messageSequence: number;
  messageId: string;
  sessionId: string;
  turnId: string | null;
  /** 1 for the first issuance of this id in the journal, 2 for the next. */
  ordinal: number;
  stopReason: string | null;
  started: boolean;
  hasResult: boolean;
  hasPlaceholder: boolean;
  denied: { decisionEventId: string; reason: string } | null;
  ask: Omit<CallHold, "requestEventId"> | null;
  openRequestEventId: string | null;
  openRequestSequence: number | null;
  decisions: ToolCallDecision[];
  requests: ToolCallAuthorizationRequest[];
  results: ToolCallResult[];
  /** Every invocation that started under this issuance, oldest first. */
  invocations: ScannedInvocation[];
  /** Every `action.completed` of those invocations, in journal order. */
  completions: ToolCallCompletion[];
}

/** One invocation id, as `action.started` and `action.completed` name it. */
interface ScannedInvocation {
  /** The invocation as the latest event that names it carries it. */
  invocation: ActionInvocation;
  /** Its first `action.started` event, when the journal has one. */
  started: ToolCallStart | null;
  /** The `action.completed` events journaled for it, oldest first. */
  completions: ToolCallCompletion[];
  /** The call it started under; null when its call id is not a string. */
  issuance: CallIssuance | null;
}

interface ToolCallScan {
  /** Every issued call, in source order. */
  issued: CallIssuance[];
  /** Every invocation, in the order each first appeared. */
  invocations: ScannedInvocation[];
  /** The latest receipt that names each invocation id. */
  receipts: Map<string, ActionReceipt>;
  /** `metadata.status` of the latest message naming each invocation id. */
  resultInvocationStatuses: Map<string, unknown>;
}

/**
 * The idempotency key of a call. The first issuance of an id keeps the key
 * it always had; a later issuance of the same id is a different call and
 * must not look like a retry of the first to an executor that deduplicates.
 */
function callIdempotencyKey(
  sessionId: string,
  callId: string,
  ordinal: number,
): string {
  return ordinal > 1
    ? `${sessionId}:${callId}#${ordinal}`
    : `${sessionId}:${callId}`;
}

/** Call ids already issued in a journal, with how often each was issued. */
function issuedCallCounts(events: JournalEvent[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const event of events) {
    if (event.type !== EVENT_TYPES.messageAppended) continue;
    const content = record(eventRecord(event).message)?.content;
    if (!Array.isArray(content)) continue;
    for (const candidate of content) {
      const block = record(candidate);
      if (
        block?.type === "tool_call" &&
        typeof block.id === "string" &&
        typeof block.name === "string"
      ) {
        counts.set(block.id, (counts.get(block.id) ?? 0) + 1);
      }
    }
  }
  return counts;
}

/**
 * Reads a journal once and attributes every tool-call fact to the issuance
 * it belongs to. The one implementation of the attribution rule.
 */
function scanToolCalls(events: JournalEvent[]): ToolCallScan {
  // The latest issuance per call id, and every issued call in source order.
  const latest = new Map<string, CallIssuance>();
  const issued: CallIssuance[] = [];
  const counts = new Map<string, number>();
  const issuanceOf = (callId: string): CallIssuance => {
    let issuance = latest.get(callId);
    if (issuance === undefined) {
      issuance = {
        callId,
        call: null,
        messageEventId: "",
        messageSequence: 0,
        messageId: "",
        sessionId: "",
        turnId: null,
        ordinal: 1,
        stopReason: null,
        started: false,
        hasResult: false,
        hasPlaceholder: false,
        denied: null,
        ask: null,
        openRequestEventId: null,
        openRequestSequence: null,
        decisions: [],
        requests: [],
        results: [],
        invocations: [],
        completions: [],
      };
      latest.set(callId, issuance);
    }
    return issuance;
  };
  // The latest accepted model response, until the message it produced is
  // seen: the loop appends the two back to back under one turn id.
  let completedCall: {
    turnId: string | null;
    stopReason: string | null;
  } | null = null;
  const starts = new Map<string, ScannedInvocation>();
  // Where each decision is, for a request that names the one it follows.
  const decisionSequences = new Map<string, number>();
  const receipts = new Map<string, ActionReceipt>();
  const resultInvocationStatuses = new Map<string, unknown>();
  const start = (invocation: ActionInvocation): ScannedInvocation => {
    let entry = starts.get(invocation.invocationId);
    if (entry === undefined) {
      entry = { invocation, started: null, completions: [], issuance: null };
      starts.set(invocation.invocationId, entry);
    } else {
      entry.invocation = invocation;
    }
    if (entry.issuance !== null) return entry;
    const callId = record(invocation.call)?.id;
    if (typeof callId !== "string") return entry;
    const issuance = issuanceOf(callId);
    issuance.started = true;
    issuance.invocations.push(entry);
    entry.issuance = issuance;
    return entry;
  };

  for (const event of events) {
    const data = eventRecord(event);
    if (event.type === EVENT_TYPES.authorizationDecided) {
      // Authorization facts per issuance. A deny is terminal and sticks. An
      // `ask` holds the call from the moment it is journaled, before its
      // request event exists, until a later allow or deny answers it.
      if (typeof data.callId !== "string") continue;
      if (
        data.decision !== "allow" &&
        data.decision !== "deny" &&
        data.decision !== "ask"
      ) {
        continue;
      }
      const issuance = issuanceOf(data.callId);
      const request = record(data.request);
      decisionSequences.set(event.id, event.sequence);
      issuance.decisions.push({
        eventId: event.id,
        sequence: event.sequence,
        decision: data.decision,
        ...(typeof data.reason === "string" ? { reason: data.reason } : {}),
        ...(typeof data.grant === "string" ? { grant: data.grant } : {}),
        ...(request === null ? {} : { request }),
        ...(typeof data.invocationId === "string"
          ? { invocationId: data.invocationId }
          : {}),
        ...(typeof data.idempotencyKey === "string"
          ? { idempotencyKey: data.idempotencyKey }
          : {}),
      });
      if (data.decision === "ask") {
        issuance.ask = {
          decisionEventId: event.id,
          ...(typeof data.reason === "string" ? { reason: data.reason } : {}),
          ...(request === null ? {} : { request }),
        };
      } else if (data.decision === "deny") {
        issuance.ask = null;
        issuance.openRequestEventId = null;
        issuance.openRequestSequence = null;
        issuance.denied ??= {
          decisionEventId: event.id,
          reason: typeof data.reason === "string" ? data.reason : "",
        };
      } else {
        issuance.ask = null;
        issuance.openRequestEventId = null;
        issuance.openRequestSequence = null;
      }
    } else if (event.type === EVENT_TYPES.authorizationRequested) {
      if (typeof data.callId !== "string") continue;
      const issuance = issuanceOf(data.callId);
      const request = record(data.request);
      const decisionSequence =
        typeof data.decisionEventId === "string"
          ? decisionSequences.get(data.decisionEventId)
          : undefined;
      issuance.requests.push({
        eventId: event.id,
        sequence: event.sequence,
        ...(typeof data.decisionEventId === "string"
          ? { decisionEventId: data.decisionEventId }
          : {}),
        ...(decisionSequence === undefined ? {} : { decisionSequence }),
        ...(typeof data.reason === "string" ? { reason: data.reason } : {}),
        ...(request === null ? {} : { request }),
      });
      issuance.openRequestEventId = event.id;
      issuance.openRequestSequence = event.sequence;
    } else if (event.type === EVENT_TYPES.messageAppended) {
      const message =
        typeof data.message === "object" && data.message !== null
          ? (data.message as CanonicalMessage)
          : null;
      if (message !== null && Array.isArray(message.content)) {
        // A placeholder keeps the transcript paired while a call awaits
        // authorization; it is not the call's result.
        const status = message.metadata?.status;
        const placeholder = status === AWAITING_AUTHORIZATION_STATUS;
        const invocationId = message.metadata?.invocationId;
        const messageId = typeof message.id === "string" ? message.id : "";
        const issuedStopReason =
          completedCall !== null && completedCall.turnId === event.turnId
            ? completedCall.stopReason
            : null;
        if (message.role === "assistant") completedCall = null;
        for (const candidate of message.content) {
          const block = record(candidate);
          if (
            block?.type === "tool_call" &&
            typeof block.id === "string" &&
            typeof block.name === "string"
          ) {
            const ordinal = (counts.get(block.id) ?? 0) + 1;
            counts.set(block.id, ordinal);
            // A call block is always a new call. Nothing journaled for its
            // id before it applies to it: not what an earlier call of the
            // same id got, and not a result or decision that names the id
            // before any call of this journal carried it, such as a child's
            // own answer to a call it inherited from its parent.
            latest.delete(block.id);
            const issuance = issuanceOf(block.id);
            issuance.call = block as unknown as ToolCallBlock;
            issuance.messageEventId = event.id;
            issuance.messageSequence = event.sequence;
            issuance.messageId = messageId;
            issuance.sessionId = event.sessionId;
            issuance.turnId = event.turnId;
            issuance.ordinal = ordinal;
            issuance.stopReason = issuedStopReason;
            issued.push(issuance);
          }
          if (
            block?.type === "tool_result" &&
            typeof block.toolCallId === "string"
          ) {
            // A result that names its invocation belongs to the call that
            // invocation ran, even if the id has been issued again since.
            const issuance =
              (typeof invocationId === "string"
                ? starts.get(invocationId)?.issuance
                : undefined) ?? issuanceOf(block.toolCallId);
            if (placeholder) issuance.hasPlaceholder = true;
            else issuance.hasResult = true;
            issuance.results.push({
              eventId: event.id,
              sequence: event.sequence,
              messageId,
              block: block as unknown as ToolCallBlockResult,
              status: typeof status === "string" ? status : null,
              invocationId:
                typeof invocationId === "string" ? invocationId : null,
              placeholder,
            });
          }
        }
        if (typeof invocationId === "string") {
          resultInvocationStatuses.set(invocationId, message.metadata?.status);
        }
      }
    } else if (event.type === EVENT_TYPES.modelCallCompleted) {
      const stopReason = record(data.telemetry)?.stopReason;
      completedCall =
        typeof data.error === "string"
          ? null
          : {
              turnId: event.turnId,
              stopReason: typeof stopReason === "string" ? stopReason : null,
            };
    } else if (event.type === EVENT_TYPES.actionStarted) {
      const invocation = data.invocation as ActionInvocation | undefined;
      if (invocation?.invocationId !== undefined) {
        const entry = start(invocation);
        entry.started ??= {
          eventId: event.id,
          sequence: event.sequence,
          invocation,
        };
      }
    } else if (event.type === EVENT_TYPES.actionCompleted) {
      const invocation = data.invocation as ActionInvocation | undefined;
      const receipt = data.receipt as ActionReceipt | undefined;
      const entry =
        invocation?.invocationId !== undefined ? start(invocation) : null;
      if (receipt?.invocationId !== undefined) {
        receipts.set(receipt.invocationId, receipt);
        if (entry !== null && typeof receipt.invocationId === "string") {
          const completion = {
            eventId: event.id,
            sequence: event.sequence,
            receipt,
          };
          entry.completions.push(completion);
          entry.issuance?.completions.push(completion);
        }
      }
    }
  }
  return {
    issued,
    invocations: [...starts.values()],
    receipts,
    resultInvocationStatuses,
  };
}

/** A receipt that still has to be reconciled, or none at all. */
function isUnresolvedReceipt(receipt: ActionReceipt | undefined): boolean {
  return (
    receipt === undefined ||
    receipt.status === "pending" ||
    receipt.status === "unknown"
  );
}

function scanActionState(events: JournalEvent[]): {
  neverStarted: GatePendingCall[];
  unresolved: ActionStateInspection["unresolved"];
  missingResults: ActionStateInspection["missingResults"];
} {
  const scan = scanToolCalls(events);
  const neverStarted: GatePendingCall[] = scan.issued
    .filter((issuance) => !issuance.started && !issuance.hasResult)
    .map((issuance) => ({
      call: issuance.call!,
      turnId: issuance.turnId,
      ordinal: issuance.ordinal,
      stopReason: issuance.stopReason,
      denied: issuance.denied,
      hold:
        issuance.ask === null && issuance.openRequestEventId === null
          ? null
          : {
              decisionEventId: null,
              ...issuance.ask,
              requestEventId: issuance.openRequestEventId,
            },
      hasPlaceholder: issuance.hasPlaceholder,
    }));
  const unresolved: ActionStateInspection["unresolved"] = [];
  const missingResults: ActionStateInspection["missingResults"] = [];
  for (const { invocation, issuance } of scan.invocations) {
    const receipt = scan.receipts.get(invocation.invocationId);
    if (receipt === undefined || isUnresolvedReceipt(receipt)) {
      unresolved.push({
        invocation,
        ...(receipt === undefined ? {} : { receipt }),
      });
    } else {
      const projectedStatus = scan.resultInvocationStatuses.get(
        invocation.invocationId,
      );
      const hasMatchingProjection =
        projectedStatus === receipt.status ||
        (projectedStatus === undefined && issuance?.hasResult === true);
      if (!hasMatchingProjection) missingResults.push({ invocation, receipt });
    }
  }
  return { neverStarted, unresolved, missingResults };
}

/**
 * How one tool call stands, read from the facts the journal holds for it.
 *
 * - `unstarted`: issued, and nothing else recorded. The next run executes
 *   it, after the gate if there is one (or, for a `malformed` call under
 *   `recoverMalformedToolCalls`, answers it with an error result).
 * - `awaiting_authorization`: the gate's latest answer is `ask`, or a
 *   request is unanswered. The call has not run.
 * - `denied`: the gate denied it. It never runs. `result` is null only in
 *   the crash window before its error result was journaled.
 * - `malformed`: its arguments did not parse and the loop answered it with
 *   the `malformed_call` error result. It was never run.
 * - `started`: `action.started` is journaled and no receipt is. The side
 *   effect may have happened; it must be reconciled, never run again.
 * - `succeeded`, `failed`, `pending`, `unknown`: the status of its receipt.
 *   `pending` and `unknown` still await reconciliation.
 * - `answered`: a tool result exists with no action trace and no denial:
 *   a result the host or an importer wrote.
 *
 * `started`, `pending` and `unknown` are exactly the calls with an
 * invocation that `inspectActionState()` lists as `unresolved`, the ones
 * the loop stops for. The loop runs a call under one invocation, and then
 * the status is simply that invocation's. A journal the loop did not write
 * can hold several invocations of one call (`ToolCallFacts.invocations`);
 * the status is then that of the first one still unresolved, and only when
 * none is, that of the most recent.
 */
export type ToolCallStatus =
  | "unstarted"
  | "awaiting_authorization"
  | "denied"
  | "malformed"
  | "started"
  | ActionReceipt["status"]
  | "answered";

/** One `authorization.decided` event, as `ToolCallFacts.decisions` lists it. */
export interface ToolCallDecision {
  eventId: string;
  /** The journal sequence number of that event. */
  sequence: number;
  decision: "allow" | "deny" | "ask";
  reason?: string;
  grant?: string;
  request?: Metadata;
  invocationId?: string;
  idempotencyKey?: string;
}

/** One `authorization.requested` event, as `ToolCallFacts.requests` lists it. */
export interface ToolCallAuthorizationRequest {
  eventId: string;
  /** The journal sequence number of that event. */
  sequence: number;
  /** The `authorization.decided` event the request says it follows. */
  decisionEventId?: string;
  /**
   * The sequence number of that decision, when the journal given has an
   * `authorization.decided` event with that id before the request.
   */
  decisionSequence?: number;
  reason?: string;
  request?: Metadata;
}

/** One journaled tool result for a call, as `ToolCallFacts.results` lists it. */
export interface ToolCallResult {
  /** The `message.appended` event of the tool message. */
  eventId: string;
  /** The journal sequence number of that event. */
  sequence: number;
  /** The tool message's id. */
  messageId: string;
  /** The `tool_result` block itself. */
  block: ToolCallBlockResult;
  /** The message's `metadata.status` when it is a string, else null. */
  status: string | null;
  /** The message's `metadata.invocationId` when it is a string, else null. */
  invocationId: string | null;
  /**
   * True for the awaiting-authorization placeholder, which keeps the
   * transcript paired and is not the call's result.
   */
  placeholder: boolean;
}

/** One `action.started` event, as the tool-call facts carry it. */
export interface ToolCallStart {
  eventId: string;
  /** The journal sequence number of that event. */
  sequence: number;
  invocation: ActionInvocation;
}

/** One `action.completed` event, as the tool-call facts carry it. */
export interface ToolCallCompletion {
  eventId: string;
  /** The journal sequence number of that event. */
  sequence: number;
  receipt: ActionReceipt;
}

/**
 * One invocation of a tool call, as `ToolCallFacts.invocations` lists it:
 * one invocation id, with its `action.started` and its receipts.
 */
export interface ToolCallInvocation {
  /** The id `action.started`, `action.completed` and the receipt share. */
  invocationId: string;
  /**
   * The invocation's `action.started`, or null when the journal has only
   * its `action.completed`.
   */
  started: ToolCallStart | null;
  /** Every `action.completed` journaled for the invocation, oldest first. */
  completions: ToolCallCompletion[];
  /**
   * The receipt that stands for the invocation: the latest receipt in the
   * journal that names its id, or null. It is the one crash repair reads.
   */
  receipt: ActionReceipt | null;
  /**
   * `started` with no receipt, otherwise the receipt's status. `started`,
   * `pending` and `unknown` mean `inspectActionState()` lists the
   * invocation as `unresolved`.
   */
  status: "started" | ActionReceipt["status"];
}

type ToolCallBlockResult = Extract<
  CanonicalMessage["content"][number],
  { type: "tool_result" }
>;

/**
 * Everything a journal records about one tool call: the message that issued
 * it, what the gate said, its `action.started`, its receipts, and its tool
 * result messages.
 *
 * A call is identified by the pair (`messageEventId`, `callId`), never by
 * `callId` alone: providers reuse call ids from turn to turn, and each use
 * is a different call with its own entry here. The pair is unique in any
 * journal the loop wrote, because the loop rejects a response that repeats
 * a call id within one message.
 *
 * Every event id here has the event's journal sequence number beside it,
 * so facts can be put in journal order without reading the events again:
 * an `eventId` has a `sequence` in the same object, and a `<name>EventId`
 * has a `<name>Sequence`. To list calls in the order their receipts were
 * journaled, sort by `completions.at(-1)?.sequence`.
 */
export interface ToolCallFacts {
  /** The `tool_call` block's id. Not unique within a journal. */
  callId: string;
  /** The `message.appended` event whose assistant message issued the call. */
  messageEventId: string;
  /** The journal sequence number of that event. */
  messageSequence: number;
  /** That message's id. */
  messageId: string;
  /** The turn the call was issued in. */
  turnId: string | null;
  /** Which use of `callId` in this journal this is: 1 for the first. */
  ordinal: number;
  /** The block as journaled. */
  call: ToolCallBlock;
  /** True when the block has `inputParseError`: the arguments did not parse. */
  malformed: boolean;
  /**
   * Stop reason of the model response that issued the call, when the
   * journal says (the `model.call.completed` just before the message, in
   * the same turn); otherwise null.
   */
  stopReason: string | null;
  /**
   * The `ActionInvocation.idempotencyKey` the loop gives this call:
   * `<sessionId>:<callId>`, with `#<ordinal>` appended from the second use
   * of an id on. It is the key the gate is shown and the one to file an
   * approval under.
   */
  idempotencyKey: string;
  /** Every `authorization.decided` for the call, oldest first. */
  decisions: ToolCallDecision[];
  /** Every `authorization.requested` for the call, oldest first. */
  requests: ToolCallAuthorizationRequest[];
  /**
   * The unanswered `authorization.requested` event, when the call is held
   * and its request was journaled; otherwise null.
   */
  openRequestEventId: string | null;
  /** The journal sequence number of that event; null when there is none. */
  openRequestSequence: number | null;
  /**
   * Every invocation the journal records for the call, in the order each
   * first appears. The loop runs a call under exactly one, so a journal it
   * wrote has zero or one entry here; a hand-written or imported journal
   * may have more. Empty for a call that never started.
   */
  invocations: ToolCallInvocation[];
  /**
   * The `action.started` of the invocation `status` describes, or null when
   * the journal has none for it. `invocation.idempotencyKey` is the key the
   * executor was given. With one invocation, that is the call's
   * `action.started`.
   */
  started: ToolCallStart | null;
  /**
   * Every `action.completed` for the call, oldest first, whichever of its
   * invocations it belongs to. A reconciled action has more than one.
   */
  completions: ToolCallCompletion[];
  /**
   * The receipt that stands: that of the invocation `status` describes, or
   * null. With one invocation it is the latest in `completions`.
   */
  receipt: ActionReceipt | null;
  /**
   * True when the gate denied the call. A denial is terminal: a later
   * `allow` does not undo it.
   */
  denied: boolean;
  /** Every tool result journaled for the call, oldest first. */
  results: ToolCallResult[];
  /**
   * The result that stands: the latest in `results` that is not a
   * placeholder, or null. It is the one the projected context shows.
   */
  result: ToolCallResult | null;
  /** Where the call stands; see `ToolCallStatus`. */
  status: ToolCallStatus;
}

/**
 * Pairs every tool call in a journal with the facts recorded about it. A
 * read-only projection: it writes nothing, and the loop does not use it, so
 * it cannot change what the loop does.
 *
 * Returns one entry per issued call, in the order the calls were issued:
 * by the journal position of the assistant message (`messageSequence`),
 * then by the position of the `tool_call` block in it. That is not the
 * order in which the calls ran or finished: the calls of one turn start
 * together and settle in any order. Each list inside an entry (`decisions`,
 * `requests`, `invocations`, `completions`, `results`) is in journal
 * order, oldest first. A `tool_call` block needs a string `id` and `name`
 * to count, as it does for the loop.
 *
 * Facts are attributed by the same scan the loop's own crash repair uses
 * (`inspectActionState()`), so the two always agree, and a reused call id
 * is safe:
 *
 * - a decision or a request names a call id, and belongs to the latest call
 *   issued with that id before it was journaled;
 * - `action.started` and `action.completed` belong to the call their
 *   invocation started under: the latest call with that id when the
 *   invocation first appears;
 * - a tool result that names its invocation (`metadata.invocationId`)
 *   belongs to that invocation's call, even if the id has been issued again
 *   since; a result that names none belongs to the latest call with its
 *   `toolCallId`.
 *
 * An action whose call id was never issued by a message in `events` has no
 * entry. Pass a whole journal, not a slice, or early facts are missed. The
 * objects in the result are the events' own, not copies.
 *
 * ```ts
 * for (const call of projectToolCalls(events)) {
 *   if (call.status === "awaiting_authorization") ask(call.idempotencyKey);
 * }
 * ```
 */
export function projectToolCalls(events: JournalEvent[]): ToolCallFacts[] {
  const scan = scanToolCalls(events);
  return scan.issued.map((issuance): ToolCallFacts => {
    const invocations = issuance.invocations.map(
      (entry): ToolCallInvocation => {
        const receipt =
          scan.receipts.get(entry.invocation.invocationId) ?? null;
        return {
          invocationId: entry.invocation.invocationId,
          started: entry.started,
          completions: entry.completions,
          receipt,
          status: receipt?.status ?? "started",
        };
      },
    );
    // The invocation the call's status is about: the first one crash repair
    // would stop for, and with none, the most recent.
    const standing =
      invocations.find((entry) =>
        isUnresolvedReceipt(entry.receipt ?? undefined),
      ) ??
      invocations.at(-1) ??
      null;
    const result =
      [...issuance.results].reverse().find((entry) => !entry.placeholder) ??
      null;
    const held = issuance.ask !== null || issuance.openRequestEventId !== null;
    const status: ToolCallStatus =
      standing !== null
        ? standing.status
        : issuance.denied !== null
          ? "denied"
          : result?.status === MALFORMED_CALL_STATUS
            ? "malformed"
            : result !== null
              ? "answered"
              : held
                ? "awaiting_authorization"
                : "unstarted";
    const call = issuance.call!;
    return {
      callId: issuance.callId,
      messageEventId: issuance.messageEventId,
      messageSequence: issuance.messageSequence,
      messageId: issuance.messageId,
      turnId: issuance.turnId,
      ordinal: issuance.ordinal,
      call,
      malformed:
        typeof (call as { inputParseError?: unknown }).inputParseError ===
        "string",
      stopReason: issuance.stopReason,
      idempotencyKey: callIdempotencyKey(
        issuance.sessionId,
        issuance.callId,
        issuance.ordinal,
      ),
      decisions: issuance.decisions,
      requests: issuance.requests,
      openRequestEventId: issuance.openRequestEventId,
      openRequestSequence: issuance.openRequestSequence,
      invocations,
      started: standing?.started ?? null,
      completions: issuance.completions,
      denied: issuance.denied !== null,
      results: issuance.results,
      receipt: standing?.receipt ?? null,
      result,
      status,
    };
  });
}

const MODEL_STOP_REASONS: readonly string[] = [
  "end",
  "tool_use",
  "length",
  "content_filter",
  "pause",
  "error",
  "aborted",
  "unknown",
];

function telemetryProtocolError(value: unknown): string | null {
  const telemetry = record(value);
  if (telemetry === null) return "model telemetry must be an object";
  if (typeof telemetry.provider !== "string" || telemetry.provider.length === 0)
    return "model telemetry provider must be a non-empty string";
  if (typeof telemetry.model !== "string" || telemetry.model.length === 0)
    return "model telemetry model must be a non-empty string";
  if (!nonNegativeNumber(telemetry.latencyMs))
    return "model telemetry latencyMs must be a non-negative finite number";
  if (!MODEL_STOP_REASONS.includes(String(telemetry.stopReason)))
    return "model telemetry stopReason is invalid";
  const usage = record(telemetry.usage);
  if (usage === null) return "model telemetry usage must be an object";
  for (const key of [
    "inputTokens",
    "outputTokens",
    "cacheReadTokens",
    "cacheWriteTokens",
    "reasoningTokens",
  ]) {
    const value = usage[key];
    if (
      (key === "inputTokens" ||
        key === "outputTokens" ||
        value !== undefined) &&
      !tokenCount(value)
    ) {
      return `model telemetry ${key} must be a non-negative safe integer`;
    }
  }
  if (
    telemetry.retries !== undefined &&
    (!Number.isSafeInteger(telemetry.retries) ||
      (telemetry.retries as number) < 0)
  ) {
    return "model telemetry retries must be a non-negative safe integer";
  }
  if (
    telemetry.costUsd !== undefined &&
    !nonNegativeNumber(telemetry.costUsd)
  ) {
    return "model telemetry costUsd must be a non-negative finite number";
  }
  for (const key of ["requestId", "servedModel"]) {
    if (telemetry[key] !== undefined && typeof telemetry[key] !== "string") {
      return `model telemetry ${key} must be a string`;
    }
  }
  return null;
}

const TOKEN_USAGE_COUNTS = [
  "inputTokens",
  "outputTokens",
  "cacheReadTokens",
  "cacheWriteTokens",
  "reasoningTokens",
] as const;

/** Why one field of partial telemetry cannot be journaled; null when sound. */
function failureTelemetryFieldError(
  key: string,
  field: unknown,
): string | null {
  switch (key) {
    case "provider":
    case "model":
      return typeof field === "string" && field.length > 0
        ? null
        : `telemetry ${key} must be a non-empty string`;
    case "requestId":
    case "servedModel":
    case "upstreamProvider":
      return typeof field === "string"
        ? null
        : `telemetry ${key} must be a string`;
    case "stopReason":
      return MODEL_STOP_REASONS.includes(String(field))
        ? null
        : "telemetry stopReason is invalid";
    case "retries":
      return tokenCount(field)
        ? null
        : "telemetry retries must be a non-negative safe integer";
    case "costUsd":
      return nonNegativeNumber(field)
        ? null
        : "telemetry costUsd must be a non-negative finite number";
    case "latencyMs":
      return "telemetry latencyMs is not read; give latencyMs on the error itself";
    default:
      try {
        assertJsonSerializable(withoutUndefinedProperties(field));
        return null;
      } catch (error) {
        return `telemetry ${key} is not durable JSON: ${errorText(error)}`;
      }
  }
}

/**
 * `value` as `JSON.stringify` would see its objects: a copy in which a
 * plain object's property whose value is `undefined` is absent, at any
 * depth. Nothing else is changed or forgiven. Whatever is not a plain
 * object or a plain dense array (a class instance, an accessor, a symbol
 * key, a hole) is kept as it is, and a cycle stays a cycle, for the JSON
 * check that follows to reject.
 */
function withoutUndefinedProperties(
  value: unknown,
  ancestors = new Map<object, unknown>(),
): unknown {
  if (typeof value !== "object" || value === null) return value;
  if (ancestors.has(value)) return ancestors.get(value);
  const prototype: unknown = Object.getPrototypeOf(value);
  const keys = Reflect.ownKeys(value);
  try {
    if (Array.isArray(value)) {
      if (
        prototype !== Array.prototype ||
        keys.length !== value.length + 1 ||
        !keys.every(
          (key, index) =>
            key === (index < value.length ? String(index) : "length") &&
            "value" in (Object.getOwnPropertyDescriptor(value, key) ?? {}),
        )
      ) {
        return value;
      }
      const items: unknown[] = [];
      ancestors.set(value, items);
      for (const item of value) {
        items.push(withoutUndefinedProperties(item, ancestors));
      }
      return items;
    }
    if (prototype !== Object.prototype && prototype !== null) return value;
    const descriptors = keys.map((key) =>
      Object.getOwnPropertyDescriptor(value, key),
    );
    if (
      keys.some((key) => typeof key !== "string") ||
      descriptors.some(
        (descriptor) =>
          descriptor === undefined ||
          descriptor.enumerable !== true ||
          !("value" in descriptor),
      )
    ) {
      return value;
    }
    const copy: Record<string, unknown> = {};
    ancestors.set(value, copy);
    for (const [index, key] of keys.entries()) {
      const item: unknown = descriptors[index]!.value;
      if (item === undefined) continue;
      Object.defineProperty(copy, key, {
        value: withoutUndefinedProperties(item, ancestors),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return copy;
  } finally {
    ancestors.delete(value);
  }
}

/**
 * Reads the telemetry of a thrown `ModelCallError` one field at a time, so
 * that one bad figure does not cost the rest. `telemetry` is what can be
 * journaled, `invalid` names what could not, and `unpriced` is set when the
 * cost of the call can no longer be read from what remains.
 */
function readFailureTelemetry(value: unknown): {
  telemetry?: ModelCallFailureTelemetry;
  invalid: string[];
  unpriced?: string;
} {
  const source = record(value);
  if (source === null) {
    const problem = "telemetry must be an object";
    return { invalid: [problem], unpriced: problem };
  }
  const invalid: string[] = [];
  const kept: Record<string, unknown> = {};
  let costProblem: string | undefined;
  let usageProblem: string | undefined;
  const read = (
    from: Record<string, unknown>,
    key: string,
    label: string,
  ): unknown => {
    try {
      return from[key];
    } catch (error) {
      const problem = `telemetry ${label} could not be read: ${errorText(error)}`;
      invalid.push(problem);
      if (key === "costUsd" && from === source) costProblem = problem;
      else if (label !== key || key === "usage") usageProblem ??= problem;
      return undefined;
    }
  };
  for (const key of Object.keys(source)) {
    const field = read(source, key, key);
    if (field === undefined) continue;
    if (key === "usage") {
      const usage = record(field);
      if (usage === null) {
        usageProblem = "telemetry usage must be an object";
        invalid.push(usageProblem);
        continue;
      }
      const figures: Record<string, unknown> = {};
      for (const name of Object.keys(usage)) {
        const figure = read(usage, name, `usage.${name}`);
        if (figure === undefined) continue;
        const counted = (TOKEN_USAGE_COUNTS as readonly string[]).includes(
          name,
        );
        let problem: string | null = null;
        if (counted) {
          if (!tokenCount(figure))
            problem = `telemetry ${name} must be a non-negative safe integer`;
        } else {
          try {
            assertJsonSerializable(withoutUndefinedProperties(figure));
          } catch (error) {
            problem = `telemetry usage.${name} is not durable JSON: ${errorText(error)}`;
          }
        }
        if (problem === null)
          figures[name] = cloneJson(withoutUndefinedProperties(figure));
        else {
          invalid.push(problem);
          if (counted) usageProblem ??= problem;
        }
      }
      // An object every figure of which was dropped says nothing.
      if (Object.keys(figures).length > 0 || Object.keys(usage).length === 0)
        kept.usage = figures;
      continue;
    }
    const problem = failureTelemetryFieldError(key, field);
    if (problem === null)
      kept[key] = cloneJson(withoutUndefinedProperties(field));
    else {
      invalid.push(problem);
      if (key === "costUsd") costProblem = problem;
    }
  }
  // A cost that was given and is unusable is unknown, not absent. Without
  // a cost, a usage figure that cannot be read leaves nothing to price.
  const unpriced =
    costProblem ??
    (kept.costUsd === undefined && usageProblem !== undefined
      ? `${usageProblem}, and no costUsd was given`
      : undefined);
  return {
    ...(Object.keys(kept).length > 0 || Object.keys(source).length === 0
      ? { telemetry: kept as ModelCallFailureTelemetry }
      : {}),
    invalid,
    ...(unpriced === undefined ? {} : { unpriced }),
  };
}

/**
 * The `failure` field for a thrown `ModelCallError`. Never throws: whatever
 * the error carries, the failed call still gets its completion event.
 */
function modelCallFailure(error: ModelCallError): ModelCallFailure {
  const failure: ModelCallFailure = {};
  const invalid: string[] = [];
  let unpriced: string | undefined;
  try {
    const { detail, latencyMs, telemetry } = error;
    if (detail !== undefined) {
      try {
        failure.detail = cloneJson(withoutUndefinedProperties(detail));
      } catch (problem) {
        invalid.push(`detail is not durable JSON: ${errorText(problem)}`);
      }
    }
    if (latencyMs !== undefined) {
      if (nonNegativeNumber(latencyMs)) failure.latencyMs = latencyMs;
      else invalid.push("latencyMs must be a non-negative finite number");
    }
    if (telemetry !== undefined) {
      let observed: ReturnType<typeof readFailureTelemetry>;
      try {
        observed = readFailureTelemetry(telemetry);
      } catch (problem) {
        const reason = `telemetry could not be read: ${errorText(problem)}`;
        observed = { invalid: [reason], unpriced: reason };
      }
      if (observed.telemetry !== undefined)
        failure.telemetry = observed.telemetry;
      invalid.push(...observed.invalid);
      unpriced = observed.unpriced;
    }
  } catch (problem) {
    // The error's own fields threw when read. Whether it reported a cost
    // is then unknown too.
    const reason = `the error could not be read: ${errorText(problem)}`;
    invalid.push(reason);
    unpriced = reason;
  }
  if (invalid.length > 0) failure.invalid = invalid;
  if (unpriced !== undefined) failure.unpriced = unpriced;
  return failure;
}

/**
 * The telemetry of a response the loop is about to reject, when that part of
 * it is sound. A malformed message does not make the provider's usage and
 * cost figures unreliable, and a budget must not lose them.
 */
function usableTelemetry(response: unknown): ModelTelemetry | null {
  const telemetry = record(response)?.telemetry;
  if (telemetryProtocolError(telemetry) !== null) return null;
  try {
    assertJsonSerializable(telemetry);
  } catch {
    return null;
  }
  return telemetry as ModelTelemetry;
}

function modelProtocolError(
  response: NormalizedModelResponse,
  acceptMalformedToolCalls = false,
): string | null {
  try {
    assertJsonSerializable(response);
  } catch (error) {
    return `model response is not durable JSON: ${errorText(error)}`;
  }
  const root = record(response);
  if (root === null) return "model response must be an object";
  const message = record(root.message);
  if (message === null) return "model response message must be an object";
  if (typeof message.id !== "string" || message.id.length === 0)
    return "model response message id must be a non-empty string";
  if (message.role !== "assistant")
    return "model response must use assistant role";
  if (
    typeof message.createdAt !== "string" ||
    Number.isNaN(Date.parse(message.createdAt))
  ) {
    return "model response createdAt must be an ISO-compatible timestamp";
  }
  if (message.provider !== undefined && typeof message.provider !== "string")
    return "model response provider must be a string";
  const contentError = contentProtocolError(message.content);
  if (contentError !== null) return contentError;

  const ids = new Set<string>();
  for (const call of toolCalls(response.message)) {
    if (ids.has(call.id)) return `duplicate tool call id: ${call.id}`;
    if (call.inputParseError !== undefined && !acceptMalformedToolCalls) {
      return `tool call ${call.id} has invalid JSON arguments: ${call.inputParseError}`;
    }
    ids.add(call.id);
  }

  const telemetryError = telemetryProtocolError(root.telemetry);
  if (telemetryError !== null) return telemetryError;

  if (root.providerSnapshot !== undefined) {
    const snapshot = record(root.providerSnapshot);
    if (
      snapshot === null ||
      typeof snapshot.provider !== "string" ||
      snapshot.provider.length === 0
    ) {
      return "provider snapshot must identify a provider";
    }
    if (snapshot.rawArtifact !== undefined) {
      const issue = artifactError(snapshot.rawArtifact);
      if (issue !== null)
        return `provider snapshot artifact is invalid: ${issue}`;
    }
    if (snapshot.raw === undefined && snapshot.rawArtifact === undefined) {
      return "provider snapshot must retain raw data or an artifact";
    }
  }
  return null;
}

function receiptProtocolError(
  invocation: ActionInvocation,
  receipt: ActionReceipt,
  options: Pick<AgentLoopOptions, "completeOnReceipt"> = {},
): string | null {
  // Checked only when the loop acts on the flag, so a receipt that carried
  // some other value under this name is still accepted without the option.
  if (
    options.completeOnReceipt === true &&
    record(receipt)?.completesRun !== undefined &&
    typeof receipt.completesRun !== "boolean"
  ) {
    return "action receipt completesRun must be a boolean";
  }
  if (receipt.invocationId !== invocation.invocationId) {
    return `receipt correlation mismatch: expected ${invocation.invocationId}, got ${receipt.invocationId}`;
  }
  if (!["succeeded", "failed", "pending", "unknown"].includes(receipt.status)) {
    return `invalid action status: ${String(receipt.status)}`;
  }
  if (!Array.isArray(receipt.content))
    return "action receipt content must be an array";
  try {
    assertJsonSerializable(receipt);
  } catch (error) {
    return errorText(error);
  }
  const contentError = contentProtocolError(
    receipt.content,
    "action receipt content",
  );
  if (contentError !== null) return contentError;
  if (receipt.evidenceRefs !== undefined) {
    if (!Array.isArray(receipt.evidenceRefs))
      return "action receipt evidenceRefs must be an array";
    for (const ref of receipt.evidenceRefs) {
      const issue = artifactError(ref);
      if (issue !== null)
        return `action receipt evidence ref is invalid: ${issue}`;
    }
  }
  return null;
}

/**
 * Serializes loop writes behind one tracked head so every append is an
 * expected-head compare-and-append. A concurrent foreign writer surfaces as a
 * JournalConflictError from the store instead of an interleaved transcript.
 */
class SessionAppender {
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly journal: JournalStore,
    private readonly sessionId: string,
    private headId: string | null,
  ) {}

  append<TData>(input: AppendEventInput<TData>): Promise<JournalEvent<TData>> {
    const run = this.queue.then(async () => {
      const event = await this.journal.append(this.sessionId, input, {
        expectedHeadId: this.headId,
      });
      this.headId = event.id;
      return event;
    });
    this.queue = run.catch(() => undefined);
    return run;
  }
}

async function appendOutcome(
  appender: SessionAppender,
  outcome: LoopOutcome,
): Promise<LoopOutcome> {
  await appender.append({
    category: "control",
    type: EVENT_TYPES.runCompleted,
    data: { outcome },
  });
  return outcome;
}

/** `ordinal` is which issuance of `call.id` this is in the journal. */
function createInvocation(
  options: AgentLoopOptions,
  turnId: string | null,
  call: ToolCallBlock,
  ordinal: number,
): ActionInvocation {
  return {
    invocationId: (options.runtime ?? defaultRuntime).createId("invocation"),
    sessionId: options.sessionId,
    turnId: turnId ?? "",
    call,
    idempotencyKey: callIdempotencyKey(options.sessionId, call.id, ordinal),
  };
}

function executeOne(
  options: AgentLoopOptions,
  appender: SessionAppender,
  turnId: string | null,
  call: ToolCallBlock,
  ordinal: number,
): Promise<{ invocation: ActionInvocation; receipt: ActionReceipt }> {
  return executeInvocation(
    options,
    appender,
    turnId,
    createInvocation(options, turnId, call, ordinal),
  );
}

async function executeInvocation(
  options: AgentLoopOptions,
  appender: SessionAppender,
  turnId: string | null,
  invocation: ActionInvocation,
): Promise<{ invocation: ActionInvocation; receipt: ActionReceipt }> {
  await appender.append({
    category: "trace",
    type: EVENT_TYPES.actionStarted,
    turnId,
    data: { invocation },
  });

  let receipt: ActionReceipt;
  try {
    receipt = await options.actions.execute(invocation, options.signal);
    const receiptError = receiptProtocolError(invocation, receipt, options);
    if (receiptError !== null) throw new Error(receiptError);
  } catch (error) {
    receipt = {
      invocationId: invocation.invocationId,
      status: "failed",
      content: [{ type: "text", text: errorText(error) }],
      metadata: { thrown: true },
    };
  }

  await appender.append({
    category: "trace",
    type: EVENT_TYPES.actionCompleted,
    turnId,
    data: { invocation, receipt },
  });
  return { invocation, receipt };
}

function resultMessage(
  invocation: ActionInvocation,
  receipt: ActionReceipt,
  runtime: RuntimeServices,
): CanonicalMessage {
  return {
    id: runtime.createId("msg"),
    role: "tool",
    createdAt: runtime.nowIso(),
    content: [
      {
        type: "tool_result",
        toolCallId: invocation.call.id,
        name: invocation.call.name,
        isError: receipt.status !== "succeeded",
        content: receipt.content,
      },
    ],
    metadata: {
      invocationId: receipt.invocationId,
      status: receipt.status,
      evidenceRefs: receipt.evidenceRefs ?? [],
    },
  };
}

/**
 * A guard hook threw or returned something unusable. The run ends `failed`
 * with this message journaled; a broken gate is never read as permission.
 */
class GuardFailure extends Error {}

function authorizationProtocolError(value: unknown): string | null {
  const decision = record(value);
  if (decision === null) return "the decision must be an object";
  const reasonIsOptionalString =
    decision.reason === undefined || typeof decision.reason === "string";
  switch (decision.decision) {
    case "allow":
      if (
        decision.grant !== undefined &&
        (typeof decision.grant !== "string" || decision.grant.length === 0)
      ) {
        return "an allow grant must be a non-empty string";
      }
      return reasonIsOptionalString ? null : "an allow reason must be a string";
    case "deny":
      return typeof decision.reason === "string" && decision.reason.length > 0
        ? null
        : "a deny decision requires a non-empty reason";
    case "ask":
      if (!reasonIsOptionalString) return "an ask reason must be a string";
      if (decision.request === undefined) return null;
      if (record(decision.request) === null)
        return "an ask request must be an object";
      try {
        assertJsonSerializable(decision.request);
        return null;
      } catch (error) {
        return `an ask request must be durable JSON: ${errorText(error)}`;
      }
    default:
      return `unknown decision ${JSON.stringify(decision.decision) ?? "undefined"}`;
  }
}

type GateOutcome =
  | { decision: "allow"; invocation: ActionInvocation }
  | { decision: "deny"; decisionEventId: string; reason: string }
  | {
      decision: "ask";
      requestEventId: string;
      requestCreated: boolean;
      /** The key of the held call's invocation; see `HeldCall`. */
      idempotencyKey: string;
      reason?: string;
    };

/**
 * Consults the host gate for one never-started call and journals what it
 * said. `openRequestEventId` is the unanswered authorization.requested event
 * for this call, if any, so a repeated `ask` does not request twice.
 */
async function authorizeCall(
  options: AgentLoopOptions,
  authorize: NonNullable<AgentLoopOptions["authorizeAction"]>,
  appender: SessionAppender,
  turnId: string | null,
  call: ToolCallBlock,
  ordinal: number,
  openRequestEventId: string | null,
): Promise<GateOutcome> {
  const invocation = createInvocation(options, turnId, call, ordinal);
  const label = `tool call ${call.id} (${call.name})`;
  let decision: ActionAuthorization;
  try {
    // The hook decides; it does not edit. It works on a copy so nothing it
    // does to the object can change what action.started journals.
    decision = await authorize(cloneJson(invocation));
  } catch (error) {
    throw new GuardFailure(
      `authorizeAction failed for ${label}: ${errorText(error)}`,
    );
  }
  const problem = authorizationProtocolError(decision);
  if (problem !== null) {
    throw new GuardFailure(
      `authorizeAction returned an invalid decision for ${label}: ${problem}`,
    );
  }
  const decided = await appender.append({
    category: "trace",
    type: EVENT_TYPES.authorizationDecided,
    turnId,
    data: {
      callId: call.id,
      toolName: call.name,
      invocationId: invocation.invocationId,
      // The key the gate was shown, so an approval filed under it can be
      // matched to this decision from the journal alone.
      idempotencyKey: invocation.idempotencyKey,
      decision: decision.decision,
      ...(decision.reason === undefined ? {} : { reason: decision.reason }),
      ...(decision.decision === "allow" && decision.grant !== undefined
        ? { grant: decision.grant }
        : {}),
      ...(decision.decision === "ask" && decision.request !== undefined
        ? { request: decision.request }
        : {}),
    },
  });
  if (decision.decision === "allow") {
    if (decision.grant !== undefined)
      invocation.authorityGrant = decision.grant;
    return { decision: "allow", invocation };
  }
  if (decision.decision === "deny") {
    return {
      decision: "deny",
      decisionEventId: decided.id,
      reason: decision.reason,
    };
  }
  const reason =
    decision.reason === undefined ? {} : { reason: decision.reason };
  const idempotencyKey = invocation.idempotencyKey!;
  if (openRequestEventId !== null) {
    return {
      decision: "ask",
      requestEventId: openRequestEventId,
      requestCreated: false,
      idempotencyKey,
      ...reason,
    };
  }
  const requested = await appendAuthorizationRequest(
    appender,
    turnId,
    call,
    idempotencyKey,
    {
      decisionEventId: decided.id,
      ...reason,
      ...(decision.request === undefined ? {} : { request: decision.request }),
    },
  );
  return {
    decision: "ask",
    requestEventId: requested.id,
    requestCreated: true,
    idempotencyKey,
    ...reason,
  };
}

function appendAuthorizationRequest(
  appender: SessionAppender,
  turnId: string | null,
  call: ToolCallBlock,
  idempotencyKey: string,
  ask: Omit<CallHold, "requestEventId">,
): Promise<JournalEvent> {
  return appender.append({
    category: "control",
    type: EVENT_TYPES.authorizationRequested,
    turnId,
    data: {
      callId: call.id,
      toolName: call.name,
      idempotencyKey,
      ...(ask.decisionEventId === null
        ? {}
        : { decisionEventId: ask.decisionEventId }),
      ...(ask.reason === undefined ? {} : { reason: ask.reason }),
      ...(ask.request === undefined ? {} : { request: ask.request }),
    },
  });
}

function gateMessage(
  call: ToolCallBlock,
  text: string,
  metadata: Record<string, unknown>,
  runtime: RuntimeServices,
): CanonicalMessage {
  return {
    id: runtime.createId("msg"),
    role: "tool",
    createdAt: runtime.nowIso(),
    content: [
      {
        type: "tool_result",
        toolCallId: call.id,
        name: call.name,
        isError: true,
        content: [{ type: "text", text }],
      },
    ],
    metadata,
  };
}

/** The model-visible result of a denied call: an error naming the reason. */
function denialMessage(
  call: ToolCallBlock,
  denial: { decisionEventId: string; reason: string },
  runtime: RuntimeServices,
): CanonicalMessage {
  return gateMessage(
    call,
    `Authorization denied for tool "${call.name}"; the action was not run.` +
      (denial.reason.length === 0 ? "" : ` Reason: ${denial.reason}`),
    { status: DENIED_STATUS, authorizationEventId: denial.decisionEventId },
    runtime,
  );
}

/**
 * Keeps the transcript paired while a call waits for an out-of-band answer,
 * the same way a pending receipt does. The real result or the denial is
 * appended later and supersedes this message in the projected context.
 */
function awaitingAuthorizationMessage(
  call: ToolCallBlock,
  hold: { requestEventId: string; reason?: string },
  runtime: RuntimeServices,
): CanonicalMessage {
  return gateMessage(
    call,
    `Tool "${call.name}" is awaiting authorization; the action has not run.` +
      (hold.reason === undefined || hold.reason.length === 0
        ? ""
        : ` Reason: ${hold.reason}`),
    {
      status: AWAITING_AUTHORIZATION_STATUS,
      authorizationRequestEventId: hold.requestEventId,
    },
    runtime,
  );
}

/**
 * The outcome of a turn that cannot continue yet. `awaiting`, `heldCallIds`
 * and `heldCalls` let a host route an authorization checkpoint without
 * parsing `reason`; they are absent when nothing is held.
 */
function actionCheckpoint(
  turns: number,
  pending: boolean,
  heldCalls: HeldCall[],
): LoopOutcome {
  const heldCallIds = heldCalls.map((held) => held.callId);
  return {
    status: "checkpointed",
    turns,
    reason: [
      ...(pending ? ["an action requires postcondition reconciliation"] : []),
      ...(heldCallIds.length > 0
        ? [`${heldCallIds.length} action(s) await authorization`]
        : []),
    ].join("; "),
    ...(heldCallIds.length > 0
      ? { awaiting: "authorization" as const, heldCallIds, heldCalls }
      : {}),
  };
}

const DEFAULT_CONTINUATION_TEXT =
  "Your previous message reached the output limit and was cut off. Continue exactly where it stopped.";

/** The validated form of either cut-off option; null when it is not set. */
interface CutOffRecovery {
  /** The host's bound; infinite when the host set none. */
  maxConsecutive: number;
  /**
   * The host's wording: a fixed text, or a function of what is being worded
   * (`MalformedToolCallDescription` or `OutputLimitContinuationDescription`).
   * Null for the default text.
   */
  message: string | ((subject: never) => unknown) | null;
}

function cutOffRecovery(
  name: "recoverMalformedToolCalls" | "continueAfterOutputLimit",
  value: unknown,
): CutOffRecovery | null {
  if (value === undefined || value === false) return null;
  const settings = value === true ? {} : record(value);
  const prototype = settings === null ? null : Object.getPrototypeOf(settings);
  if (
    settings === null ||
    (prototype !== Object.prototype && prototype !== null)
  ) {
    throw new TypeError(`${name} must be a boolean or a plain object`);
  }
  const known = ["maxConsecutive", "message"];
  for (const key of Object.keys(settings)) {
    if (!known.includes(key)) {
      throw new TypeError(`${name}.${key} is not an option`);
    }
  }
  if (
    settings.maxConsecutive !== undefined &&
    !tokenCount(settings.maxConsecutive)
  ) {
    throw new TypeError(
      `${name}.maxConsecutive must be a non-negative safe integer`,
    );
  }
  const message = settings.message;
  if (
    message !== undefined &&
    typeof message !== "function" &&
    (typeof message !== "string" || message.length === 0)
  ) {
    throw new TypeError(
      `${name}.message must be a non-empty string or a function`,
    );
  }
  return {
    maxConsecutive:
      (settings.maxConsecutive as number | undefined) ??
      Number.POSITIVE_INFINITY,
    message: (message as CutOffRecovery["message"] | undefined) ?? null,
  };
}

/**
 * The host's wording of one thing: its fixed text, or what its function
 * returns for `subject`. A function that throws or returns anything but a
 * non-empty string is a guard failure, never a silent default. `about` ends
 * the error's subject, for example ` for tool call call_1 (write_file)`.
 */
function hostWording(
  option: "recoverMalformedToolCalls" | "continueAfterOutputLimit",
  message: string | ((subject: never) => unknown),
  subject: unknown,
  about: string,
): string {
  if (typeof message === "string") return message;
  let text: unknown;
  try {
    text = message(subject as never);
  } catch (error) {
    throw new GuardFailure(
      `${option}.message failed${about}: ${errorText(error)}`,
    );
  }
  if (typeof text !== "string" || text.length === 0) {
    throw new GuardFailure(
      `${option}.message returned an invalid text${about}: it must be a non-empty string`,
    );
  }
  return text;
}

function isMalformedCall(call: ToolCallBlock): boolean {
  return typeof call.inputParseError === "string";
}

/** The kernel's own wording of a malformed call's error result. */
function defaultMalformedCallText(
  call: ToolCallBlock,
  stopReason: string | null,
): string {
  return (
    `Tool "${call.name}" was not run: its arguments were incomplete or not valid JSON (${call.inputParseError}).` +
    (stopReason === null
      ? ""
      : ` The model output stopped with reason "${stopReason}".`) +
    " Send the call again with complete arguments. If the output limit cut it off, do the work in smaller steps."
  );
}

/**
 * The text of a malformed call's error result: the host's wording when
 * `recoverMalformedToolCalls.message` is set, otherwise the default. A hook
 * that throws or returns anything but a non-empty string is a guard failure.
 */
function malformedCallText(
  recovery: CutOffRecovery,
  call: ToolCallBlock,
  stopReason: string | null,
): string {
  if (recovery.message === null) {
    return defaultMalformedCallText(call, stopReason);
  }
  const description: MalformedToolCallDescription = {
    call: cloneJson(call),
    parseError: call.inputParseError as string,
    stopReason,
  };
  return hostWording(
    "recoverMalformedToolCalls",
    recovery.message,
    description,
    ` for tool call ${call.id} (${call.name})`,
  );
}

/**
 * Words the result of every malformed call of one turn. A malformed call is
 * not left without its result once the loop has seen it, because a later
 * loop call without `recoverMalformedToolCalls` ends `failed` on such a
 * call every time. So when the host's wording fails, every malformed call of
 * the turn gets the default text and `failure` says what went wrong; the
 * caller writes the results and ends the loop call `failed`.
 */
function malformedCallTexts<Key>(
  recovery: CutOffRecovery,
  calls: Array<{ key: Key; call: ToolCallBlock; stopReason: string | null }>,
): { texts: Map<Key, string>; failure: string | null } {
  const texts = new Map<Key, string>();
  try {
    for (const { key, call, stopReason } of calls) {
      texts.set(key, malformedCallText(recovery, call, stopReason));
    }
    return { texts, failure: null };
  } catch (error) {
    if (!(error instanceof GuardFailure)) throw error;
    for (const { key, call, stopReason } of calls) {
      texts.set(key, defaultMalformedCallText(call, stopReason));
    }
    return { texts, failure: error.message };
  }
}

/**
 * The model-visible result of a call whose arguments did not parse: an error
 * that says the call was not run and why, so the model can send it again.
 * `stopReason` is the issuing response's, or null when the journal does not
 * say; it is never guessed. `text` comes from `malformedCallText()`.
 */
function malformedCallMessage(
  call: ToolCallBlock,
  stopReason: string | null,
  text: string,
  runtime: RuntimeServices,
): CanonicalMessage {
  return gateMessage(
    call,
    text,
    {
      status: MALFORMED_CALL_STATUS,
      parseError: call.inputParseError,
      ...(stopReason === null ? {} : { stopReason }),
    },
    runtime,
  );
}

/**
 * The user message that asks the model to go on after a cut-off answer:
 * the host's wording when `continueAfterOutputLimit.message` is set,
 * otherwise the default. `consecutive` counts this cut-off turn. Throws a
 * `GuardFailure` when the host's function fails.
 */
function continuationMessage(
  cutOff: CanonicalMessage,
  recovery: CutOffRecovery,
  consecutive: number,
  runtime: RuntimeServices,
): CanonicalMessage {
  let text = DEFAULT_CONTINUATION_TEXT;
  if (recovery.message !== null) {
    const description: OutputLimitContinuationDescription = {
      message: cloneJson(cutOff),
      consecutive,
    };
    text = hostWording(
      "continueAfterOutputLimit",
      recovery.message,
      description,
      "",
    );
  }
  return {
    id: runtime.createId("msg"),
    role: "user",
    createdAt: runtime.nowIso(),
    content: [{ type: "text", text }],
    metadata: {
      status: OUTPUT_LIMIT_CONTINUATION_STATUS,
      continuesMessageId: cutOff.id,
    },
  };
}

function cutOffLimit(
  kind: "malformed_tool_calls" | "output_limit",
  recovery: CutOffRecovery,
  turns: number,
): LoopOutcome {
  return { status: "limited", turns, limit: recovery.maxConsecutive, kind };
}

/**
 * Index of the first event of the current run: the part of the journal
 * after the most recent run.completed whose outcome is not `checkpointed`.
 */
function currentRunStart(events: JournalEvent[]): number {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]!;
    if (
      event.type === EVENT_TYPES.runCompleted &&
      record(eventRecord(event).outcome)?.status !== "checkpointed"
    ) {
      return index + 1;
    }
  }
  return 0;
}

/**
 * Index of the first event the cut-off streak counts: the one after the most
 * recent run.completed that the bound itself wrote. Invoking the loop again
 * after that stop is the host's decision to allow another round. No other
 * outcome restarts the count, so a turn limit, a failure, or a cancellation
 * between cut-off turns does not hand the model a fresh allowance.
 */
function cutOffSpanStart(events: JournalEvent[]): number {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]!;
    if (event.type !== EVENT_TYPES.runCompleted) continue;
    const outcome = record(eventRecord(event).outcome);
    if (
      outcome?.status === "limited" &&
      (outcome.kind === "malformed_tool_calls" ||
        outcome.kind === "output_limit")
    ) {
      return index + 1;
    }
  }
  return 0;
}

interface CutOffScan {
  /** Cut-off turns in a row at the end of the journal, within the span. */
  streak: number;
  /** The journal's last assistant message, when that turn was cut off. */
  last: {
    kind: "malformed_tool_calls" | "output_limit";
    message: CanonicalMessage;
    turnId: string | null;
    /** False for a turn the bound has already stopped a run on. */
    inSpan: boolean;
    /**
     * True while nothing has answered the turn. For a turn with a malformed
     * call that means it is the last thing that happened: no model call has
     * started since and nothing context-visible follows except its own tool
     * results. For a cut-off answer it means the context still ends with
     * it, whether or not a model call was attempted since.
     */
    unanswered: boolean;
  } | null;
}

/**
 * Finds the cut-off turns at the end of a journal: the turns in a row that
 * the loop answered instead of accepting. A turn with a tool call whose
 * arguments did not parse is one; only `recoverMalformedToolCalls` journals
 * such a message, and it always answers it. An answer that stopped with
 * reason `length` and no tool call is one when the loop's continuation
 * message follows it, or while it is still the end of the context and may
 * yet be continued. A cut-off answer that something else followed (the
 * default checkpoint and a host's reply, say) was not continued by the loop
 * and ends the streak like any other turn. All of this is read from the
 * journal, so the streak never depends on process memory.
 */
function scanCutOffTurns(events: JournalEvent[]): CutOffScan {
  const spanStart = cutOffSpanStart(events);
  let streak = 0;
  let last: CutOffScan["last"] = null;
  let lastCallIds = new Set<string>();
  // The last turn is a cut-off answer with nothing context-visible after it.
  let awaitingContinuation = false;
  let completedCall: {
    turnId: string | null;
    stopReason: string | null;
  } | null = null;
  for (const [index, event] of events.entries()) {
    const data = eventRecord(event);
    if (event.type === EVENT_TYPES.modelCallStarted) {
      completedCall = null;
      if (last?.kind === "malformed_tool_calls") last.unanswered = false;
      continue;
    }
    if (event.type === EVENT_TYPES.modelCallCompleted) {
      const stopReason = record(data.telemetry)?.stopReason;
      completedCall =
        typeof data.error === "string"
          ? null
          : {
              turnId: event.turnId,
              stopReason: typeof stopReason === "string" ? stopReason : null,
            };
      continue;
    }
    if (!event.affectsContext) continue;
    const message = record(data.message) as CanonicalMessage | null;
    if (awaitingContinuation) {
      awaitingContinuation = false;
      const metadata = record(message?.metadata);
      const continued =
        event.type === EVENT_TYPES.messageAppended &&
        message?.role === "user" &&
        metadata?.status === OUTPUT_LIMIT_CONTINUATION_STATUS;
      // Anything else after a cut-off answer means the loop did not
      // continue it, so it does not count as a turn the loop answered.
      if (!continued) streak = 0;
    }
    if (
      event.type !== EVENT_TYPES.messageAppended ||
      message?.role !== "assistant"
    ) {
      const ownResults =
        message?.role === "tool" &&
        Array.isArray(message.content) &&
        message.content.length > 0 &&
        message.content.every(
          (block) =>
            record(block)?.type === "tool_result" &&
            lastCallIds.has((block as { toolCallId: string }).toolCallId),
        );
      if (last !== null && !ownResults) last.unanswered = false;
      continue;
    }
    const calls = toolCalls(message);
    const stopReason =
      completedCall !== null && completedCall.turnId === event.turnId
        ? completedCall.stopReason
        : null;
    completedCall = null;
    const kind = calls.some(isMalformedCall)
      ? ("malformed_tool_calls" as const)
      : calls.length === 0 && stopReason === "length"
        ? ("output_limit" as const)
        : null;
    if (kind === null) {
      streak = 0;
      last = null;
      continue;
    }
    if (index >= spanStart) streak += 1;
    else streak = 0;
    awaitingContinuation = kind === "output_limit";
    lastCallIds = new Set(calls.map((call) => call.id));
    last = {
      kind,
      message,
      turnId: event.turnId,
      inSpan: index >= spanStart,
      unanswered: true,
    };
  }
  return { streak, last };
}

/**
 * Applies the cut-off options to a turn an earlier invocation left as the
 * last thing that happened: after a crash, a checkpoint, or a run that ended
 * before either option was set. The decision is the one the live loop makes
 * at the end of such a turn, read from the journal. Like the rest of crash
 * repair it runs before the first turn boundary.
 */
async function settleCutOffTurn(
  options: AgentLoopOptions,
  runtime: RuntimeServices,
  appender: SessionAppender,
  malformed: CutOffRecovery | null,
  continuation: CutOffRecovery | null,
): Promise<{ outcome: LoopOutcome | null; streak: number }> {
  const { streak, last } = scanCutOffTurns(
    await options.journal.read(options.sessionId),
  );
  const proceed = { outcome: null, streak };
  if (last === null || !last.unanswered) return proceed;
  // Cut-off turns in a row before this one, each already answered.
  const prior = last.inSpan ? streak - 1 : 0;
  if (last.kind === "malformed_tool_calls") {
    // Its error results are journaled; only the bound is left to apply, and
    // not to a turn the bound has already stopped a run on.
    if (
      malformed === null ||
      !last.inSpan ||
      prior < malformed.maxConsecutive
    ) {
      return proceed;
    }
    return {
      outcome: await appendOutcome(
        appender,
        cutOffLimit("malformed_tool_calls", malformed, 0),
      ),
      streak,
    };
  }
  // A cut-off answer this invocation does not continue is followed by a
  // model call or by whatever the host appends next. Either way the journal
  // will show it was not continued, and it will not count.
  const uncontinued = { outcome: null, streak: 0 };
  if (continuation === null) return uncontinued;
  if (prior >= continuation.maxConsecutive) {
    // The bound has stopped a run on this turn once; it does not do so
    // again. With a bound of 0 the model is called with no continuation.
    if (!last.inSpan) return uncontinued;
    return {
      outcome: await appendOutcome(
        appender,
        cutOffLimit("output_limit", continuation, 0),
      ),
      streak,
    };
  }
  // A host that has said stop is not asked for its wording; the request is
  // left for the next loop call.
  if (typeof continuation.message === "function" && isAborted(options.signal)) {
    return {
      outcome: await appendOutcome(appender, { status: "cancelled", turns: 0 }),
      streak,
    };
  }
  let request: CanonicalMessage;
  try {
    request = continuationMessage(
      last.message,
      continuation,
      prior + 1,
      runtime,
    );
  } catch (error) {
    if (!(error instanceof GuardFailure)) throw error;
    return {
      outcome: await appendOutcome(appender, {
        status: "failed",
        turns: 0,
        error: error.message,
      }),
      streak,
    };
  }
  await appender.append(messageEvent(request, last.turnId));
  return proceed;
}

/**
 * The calls whose receipts end the run, in source order, or null when the
 * turn does not end it. A receipt can end a run only when every call of its
 * turn succeeded: a failed or denied sibling is something the model has not
 * seen yet, and a pending, unknown, or held one is not settled.
 */
function completingCallIds(
  calls: ToolCallBlock[],
  receipts: Map<string, ActionReceipt>,
): string[] | null {
  const completing: string[] = [];
  for (const call of calls) {
    const receipt = receipts.get(call.id);
    if (receipt === undefined || receipt.status !== "succeeded") return null;
    if (receipt.completesRun === true) completing.push(call.id);
  }
  return completing.length > 0 ? completing : null;
}

/**
 * `completingCallIds` for a journal: whether the session's last tool turn
 * settled in a way that ends the run. Used by crash recovery, after action
 * repairs, so the answer never depends on process memory.
 *
 * The turn must be the last thing that happened in the current run: no model
 * call may have started after it, and nothing context-visible may follow it
 * except its own tool results. Anything else (a user message, mail, a child
 * result, a compaction) is an observation the model has not answered. The
 * current run is the part of the journal after the most recent run.completed
 * whose outcome is not `checkpointed`; a turn that an earlier run already
 * closed does not end a later one.
 */
function journaledReceiptCompletion(events: JournalEvent[]): string[] | null {
  const runStart = currentRunStart(events);
  const messageOf = (event: JournalEvent): CanonicalMessage | null => {
    const message = record(eventRecord(event).message);
    return event.type === EVENT_TYPES.messageAppended && message !== null
      ? (message as unknown as CanonicalMessage)
      : null;
  };
  let turnIndex = -1;
  let calls: ToolCallBlock[] = [];
  for (let index = events.length - 1; index >= runStart; index -= 1) {
    const message = messageOf(events[index]!);
    if (message?.role !== "assistant") continue;
    calls = toolCalls(message);
    if (calls.length > 0) turnIndex = index;
    // The last assistant message decides: if it made no calls, a model turn
    // ended the run, not a receipt.
    break;
  }
  if (turnIndex < 0) return null;

  const callIds = new Set(calls.map((call) => call.id));
  const invocations = new Map<string, string>();
  const receipts = new Map<string, ActionReceipt>();
  const shown = new Map<string, { invocationId: unknown; status: unknown }>();
  for (const event of events.slice(turnIndex + 1)) {
    if (event.type === EVENT_TYPES.modelCallStarted) return null;
    const data = eventRecord(event);
    if (
      event.type === EVENT_TYPES.actionStarted ||
      event.type === EVENT_TYPES.actionCompleted
    ) {
      const invocation = data.invocation as ActionInvocation | undefined;
      const callId = invocation?.call?.id;
      if (typeof callId !== "string" || !callIds.has(callId)) continue;
      // A call has one invocation; a second would be a second side effect
      // whose receipt this rule cannot weigh against the first.
      const known = invocations.get(callId);
      if (known !== undefined && known !== invocation!.invocationId)
        return null;
      invocations.set(callId, invocation!.invocationId);
      const receipt = data.receipt as ActionReceipt | undefined;
      // The latest receipt stands, as it does for the projected context.
      if (
        event.type === EVENT_TYPES.actionCompleted &&
        receipt?.invocationId === invocation!.invocationId
      ) {
        receipts.set(callId, receipt);
      }
      continue;
    }
    if (!event.affectsContext) continue;
    const message = messageOf(event);
    if (
      message?.role !== "tool" ||
      !Array.isArray(message.content) ||
      message.content.length === 0
    ) {
      return null;
    }
    const metadata = record(message.metadata);
    for (const candidate of message.content) {
      const block = record(candidate);
      if (
        block?.type !== "tool_result" ||
        typeof block.toolCallId !== "string" ||
        !callIds.has(block.toolCallId)
      ) {
        return null;
      }
      shown.set(block.toolCallId, {
        invocationId: metadata?.invocationId,
        status: metadata?.status,
      });
    }
  }
  // The transcript must show, for every call, the succeeded result of the
  // invocation that ran. A denial, a placeholder for a held call, or a
  // pending result the reconciled receipt has not replaced is not that.
  for (const call of calls) {
    const invocationId = invocations.get(call.id);
    const result = shown.get(call.id);
    if (
      invocationId === undefined ||
      result?.invocationId !== invocationId ||
      result.status !== "succeeded"
    ) {
      return null;
    }
  }
  return completingCallIds(calls, receipts);
}

export interface BudgetUsage {
  /**
   * Journaled cost in USD, read from the same three places as `tokens`,
   * plus what the pricing hooks return. A call that threw is free unless
   * it threw a `ModelCallError` that said what it consumed: a
   * `failure.telemetry.costUsd` is counted, usage with no cost is priced by
   * `priceModelCall`, and a cost that cannot be read puts the call in
   * `unpriced`.
   */
  costUsd: number;
  /**
   * Sum of `usage.inputTokens + usage.outputTokens` as journaled: from
   * `telemetry` of an accepted call, `responseTelemetry` of a rejected one,
   * and `failure.telemetry` of a call that threw a `ModelCallError`.
   */
  tokens: number;
  /** `action.started` events. */
  actions: number;
  /** `model.call.completed` events, including failed attempts. */
  modelCalls: number;
  /**
   * `model.call.started` events: model calls begun, which is what
   * `maxModelCalls` bounds. It exceeds `modelCalls` by the calls that have
   * no completion: those lost to a crash.
   */
  modelCallsStarted: number;
  /** Model calls whose cost could not be established; never counted as 0. */
  unpriced: Array<{ eventId: string; reason: string }>;
}

function emptyBudgetUsage(): BudgetUsage {
  return {
    costUsd: 0,
    tokens: 0,
    actions: 0,
    modelCalls: 0,
    modelCallsStarted: 0,
    unpriced: [],
  };
}

type BudgetPricing = Pick<
  LoopBudget,
  "scope" | "priceModelCall" | "priceInterruptedCall"
>;

/** Whether partial usage reports any token: one of the counts is above zero. */
function reportsUsage(usage: unknown): boolean {
  const figures = record(usage);
  return (
    figures !== null &&
    TOKEN_USAGE_COUNTS.some(
      (key) => tokenCount(figures[key]) && (figures[key] as number) > 0,
    )
  );
}

/** Folds journal events into usage, one event at a time, in journal order. */
class BudgetMeter {
  usage = emptyBudgetUsage();
  private lastStarted: JournalEvent | null = null;
  /**
   * A failed completion with no recorded provider telemetry. It is free if
   * the invocation threw, and unpriced if a model.protocol.error event
   * follows: that means a response did arrive and was billed.
   */
  private unaccountedFailureEventId: string | null = null;

  constructor(private readonly pricing: BudgetPricing) {}

  add(event: JournalEvent): void {
    const data = eventRecord(event);
    switch (event.type) {
      case EVENT_TYPES.runCompleted:
        if (
          this.pricing.scope === "run" &&
          record(data.outcome)?.status !== "checkpointed"
        ) {
          this.usage = emptyBudgetUsage();
          this.lastStarted = null;
          this.unaccountedFailureEventId = null;
        }
        return;
      case EVENT_TYPES.actionStarted:
        this.usage.actions += 1;
        return;
      case EVENT_TYPES.modelCallStarted:
        this.usage.modelCallsStarted += 1;
        this.lastStarted = event;
        this.unaccountedFailureEventId = null;
        return;
      case EVENT_TYPES.modelCallInterrupted:
        if (data.phase === "invoke") this.addInterrupted(event, data);
        return;
      case EVENT_TYPES.modelProtocolError:
        if (this.unaccountedFailureEventId !== null) {
          this.unpriced(
            this.unaccountedFailureEventId,
            "its response was rejected as a protocol error and its telemetry was not recorded",
          );
          this.unaccountedFailureEventId = null;
        }
        return;
      case EVENT_TYPES.modelCallCompleted:
        this.addCompleted(event, data);
        return;
      default:
        return;
    }
  }

  private unpriced(eventId: string, reason: string): void {
    this.usage.unpriced.push({ eventId, reason });
  }

  private addCost(eventId: string, hook: string, price: () => unknown): void {
    let value: unknown;
    try {
      value = price();
    } catch (error) {
      this.unpriced(eventId, `${hook} threw: ${errorText(error)}`);
      return;
    }
    if (nonNegativeNumber(value)) this.usage.costUsd += value as number;
    else
      this.unpriced(
        eventId,
        `${hook} did not return a non-negative finite number`,
      );
  }

  /**
   * The request may have reached the provider and been billed, but the crash
   * took the response with it. Only the host can say what that cost.
   */
  private addInterrupted(
    event: JournalEvent,
    data: Record<string, unknown>,
  ): void {
    const started =
      this.lastStarted?.id === data.interruptedEventId
        ? this.lastStarted
        : null;
    const eventId = started?.id ?? event.id;
    const hook = this.pricing.priceInterruptedCall;
    if (hook === undefined) {
      this.unpriced(
        eventId,
        "it was interrupted before its completion was journaled and no priceInterruptedCall was supplied",
      );
      return;
    }
    this.addCost(eventId, "priceInterruptedCall", () =>
      hook({ interruptionEventId: event.id, started }),
    );
  }

  private addCompleted(
    event: JournalEvent,
    data: Record<string, unknown>,
  ): void {
    this.usage.modelCalls += 1;
    this.unaccountedFailureEventId = null;
    const failed = typeof data.error === "string";
    // A rejected response journals its real telemetry here when a budget was
    // configured; `telemetry` itself stays the synthetic zeros older readers
    // expect. Null means the response's telemetry was unusable too.
    const rejected = failed && "responseTelemetry" in data;
    const telemetry = record(
      rejected ? data.responseTelemetry : data.telemetry,
    );
    // An invocation that threw has placeholder telemetry. What the host
    // observed before the failure, if it threw a ModelCallError, is under
    // `failure.telemetry` and is counted on top; with none the call adds
    // what it always did.
    const thrown = failed && !rejected;
    const observed = thrown ? record(record(data.failure)?.telemetry) : null;
    let priced = false;
    for (const source of [telemetry, observed]) {
      if (source === null) continue;
      const tokens = record(source.usage);
      for (const key of ["inputTokens", "outputTokens"]) {
        if (tokenCount(tokens?.[key]))
          this.usage.tokens += tokens![key] as number;
      }
      if (nonNegativeNumber(source.costUsd)) {
        this.usage.costUsd += source.costUsd as number;
        priced = true;
      }
    }
    if (priced) return;
    if (thrown) {
      // A ModelCallError that said the call consumed something, with no
      // cost that can be read, is not free.
      const failure = record(data.failure);
      if (typeof failure?.unpriced === "string") {
        this.unpriced(
          event.id,
          `it threw a ModelCallError whose cost cannot be read (${failure.unpriced})`,
        );
        return;
      }
      if (observed !== null && reportsUsage(observed.usage)) {
        const hook = this.pricing.priceModelCall;
        if (hook === undefined) {
          this.unpriced(
            event.id,
            "it threw a ModelCallError that reported usage and no costUsd, and no priceModelCall was supplied",
          );
          return;
        }
        const merged = {
          ...telemetry,
          ...observed,
          usage: { ...record(telemetry?.usage), ...record(observed.usage) },
          latencyMs: nonNegativeNumber(failure?.latencyMs)
            ? failure!.latencyMs
            : (telemetry?.latencyMs ?? 0),
        };
        this.addCost(event.id, "priceModelCall", () =>
          hook(merged as unknown as ModelTelemetry),
        );
        return;
      }
      this.unaccountedFailureEventId = event.id;
      return;
    }
    if (telemetry === null) {
      this.unpriced(
        event.id,
        rejected
          ? "its response was rejected as a protocol error and carried no usable telemetry"
          : "the event carries no telemetry",
      );
      return;
    }
    const hook = this.pricing.priceModelCall;
    if (hook === undefined) {
      this.unpriced(
        event.id,
        "its telemetry has no costUsd and no priceModelCall was supplied",
      );
      return;
    }
    this.addCost(event.id, "priceModelCall", () =>
      hook(telemetry as unknown as ModelTelemetry),
    );
  }
}

/**
 * Measures what a journal has spent, the way the loop's budget stop does:
 * tokens and cost from `model.call.completed` telemetry, actions from
 * `action.started`, model calls begun from `model.call.started`. With
 * `scope: "run"` only events after the most recent `run.completed` whose
 * outcome is not `checkpointed` are counted. A call
 * with no `costUsd` is priced by `priceModelCall`, and a call lost to a crash
 * by `priceInterruptedCall`; one that cannot be priced is listed in
 * `unpriced` rather than counted as free.
 */
export function measureBudgetUsage(
  events: JournalEvent[],
  options: BudgetPricing = {},
): BudgetUsage {
  const meter = new BudgetMeter(options);
  for (const event of events) meter.add(event);
  return meter.usage;
}

function assertLoopBudget(budget: unknown): asserts budget is LoopBudget {
  const candidate = record(budget);
  if (candidate === null) throw new TypeError("budget must be an object");
  if (
    candidate.maxCostUsd !== undefined &&
    !nonNegativeNumber(candidate.maxCostUsd)
  ) {
    throw new TypeError(
      "budget.maxCostUsd must be a non-negative finite number",
    );
  }
  for (const key of ["maxTokens", "maxActions", "maxModelCalls"]) {
    if (candidate[key] !== undefined && !tokenCount(candidate[key])) {
      throw new TypeError(`budget.${key} must be a non-negative safe integer`);
    }
  }
  if (
    candidate.scope !== undefined &&
    candidate.scope !== "session" &&
    candidate.scope !== "run"
  ) {
    throw new TypeError('budget.scope must be "session" or "run"');
  }
  for (const key of ["priceModelCall", "priceInterruptedCall"]) {
    if (candidate[key] !== undefined && typeof candidate[key] !== "function") {
      throw new TypeError(`budget.${key} must be a function`);
    }
  }
}

interface BudgetTracker {
  budget: LoopBudget;
  meter: BudgetMeter;
  throughSequence: number;
}

/**
 * Folds events journaled since the last boundary into the running usage and
 * ends the run when a bound is reached or the cost bound cannot be measured.
 */
async function budgetStop(
  options: AgentLoopOptions,
  tracker: BudgetTracker,
  appender: SessionAppender,
  turns: number,
): Promise<LoopOutcome | null> {
  const { budget } = tracker;
  const fresh = await options.journal.read(options.sessionId, {
    afterSequence: tracker.throughSequence,
  });
  for (const event of fresh) {
    // A store that ignores read options returns the whole journal again;
    // counting an event twice would spend the budget twice.
    if (event.sequence <= tracker.throughSequence) continue;
    tracker.meter.add(event);
    tracker.throughSequence = event.sequence;
  }
  const { usage } = tracker.meter;
  const first = usage.unpriced[0];
  if (budget.maxCostUsd !== undefined && first !== undefined) {
    const others = usage.unpriced.length - 1;
    return appendOutcome(appender, {
      status: "failed",
      turns,
      error:
        `budget.maxCostUsd cannot be enforced: the cost of model call ${first.eventId} is unknown (${first.reason})` +
        (others > 0 ? `; ${others} more call(s) are also unpriced` : ""),
    });
  }
  const bounds: Array<[LoopLimitKind, number | undefined, number]> = [
    ["cost", budget.maxCostUsd, usage.costUsd],
    ["tokens", budget.maxTokens, usage.tokens],
    ["actions", budget.maxActions, usage.actions],
    ["model_calls", budget.maxModelCalls, usage.modelCallsStarted],
  ];
  for (const [kind, limit, measured] of bounds) {
    if (limit === undefined || measured < limit) continue;
    await appender.append({
      category: "control",
      type: EVENT_TYPES.budgetExceeded,
      data: {
        kind,
        limit,
        measured,
        scope: budget.scope ?? "session",
        usage: {
          costUsd: usage.costUsd,
          tokens: usage.tokens,
          actions: usage.actions,
          modelCalls: usage.modelCalls,
          // Added only with the bound that reads it, so the event a budget
          // without `maxModelCalls` journals is what it was.
          ...(budget.maxModelCalls === undefined
            ? {}
            : { modelCallsStarted: usage.modelCallsStarted }),
        },
      },
    });
    return appendOutcome(appender, { status: "limited", turns, limit, kind });
  }
  return null;
}

/**
 * The `configChange` field for the next model.call.started, or null when the
 * journal's most recent model call used the same config or there is no
 * earlier call to compare with.
 */
function configChange(
  events: JournalEvent[],
  config: ImmutableRunConfig,
): Record<string, unknown> | null {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]!;
    if (event.type !== EVENT_TYPES.modelCallStarted) continue;
    const previous = eventRecord(event);
    if (
      typeof previous.configId !== "string" ||
      typeof previous.configVersion !== "number" ||
      (previous.configId === config.id &&
        previous.configVersion === config.version)
    ) {
      return null;
    }
    return {
      previousConfigId: previous.configId,
      previousConfigVersion: previous.configVersion,
      previousModelCallEventId: event.id,
    };
  }
  return null;
}

interface JournaledFingerprint {
  eventId: string;
  fingerprint: ContextFingerprint;
  compactionEventId: string | null;
}

/** The fingerprint of the most recent model call, if that call recorded one. */
function latestFingerprint(
  events: JournalEvent[],
): JournaledFingerprint | null {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]!;
    if (event.type !== EVENT_TYPES.modelCallStarted) continue;
    const data = eventRecord(event);
    if (!isContextFingerprint(data.fingerprint)) return null;
    return {
      eventId: event.id,
      fingerprint: data.fingerprint,
      compactionEventId:
        typeof data.contextCompactionEventId === "string"
          ? data.contextCompactionEventId
          : null,
    };
  }
  return null;
}

function contextCompactionEventId(context: ContextProjection): string | null {
  return typeof context.compactionEventId === "string"
    ? context.compactionEventId
    : null;
}

/**
 * The fingerprint fields for one model.call.started event. Fingerprinting is
 * a diagnostic and must never cost a run: when the comparison cannot be
 * computed the fingerprint is still recorded and the reason is journaled.
 */
async function fingerprintFields(
  previous: JournaledFingerprint | null,
  fingerprint: ContextFingerprint,
  context: ContextProjection,
  runtime: RuntimeServices,
): Promise<Record<string, unknown>> {
  const compactionEventId = contextCompactionEventId(context);
  const fields = {
    fingerprint,
    contextCompactionEventId: compactionEventId,
  };
  if (previous === null) return fields;
  try {
    const comparison = await compareFingerprints(
      previous.fingerprint,
      fingerprint,
      context.messages,
      runtime,
    );
    // A compaction adopted since the previous call replaces covered messages
    // by design; that rewrite is a planned cache rebuild, not drift.
    const rebuilt =
      comparison.history === "rewritten" &&
      compactionEventId !== null &&
      compactionEventId !== previous.compactionEventId;
    return {
      ...fields,
      fingerprintChange: {
        ...comparison,
        previousEventId: previous.eventId,
        ...(rebuilt
          ? { expectedRebuild: { cause: "compaction", compactionEventId } }
          : {}),
      },
    };
  } catch (error) {
    return { ...fields, fingerprintError: errorText(error) };
  }
}

/**
 * Records a host-established terminal receipt for an action that was
 * interrupted before its completion event or resolved as pending/unknown.
 * The next runAgentLoop() start appends the matching tool-result message and
 * resumes the session. Prefer the `reconcileAction` loop option when the host
 * can check the postcondition inline.
 */
export async function appendActionReconciliation(
  journal: JournalStore,
  invocation: ActionInvocation,
  receipt: ActionReceipt,
): Promise<JournalEvent> {
  if (receipt.status !== "succeeded" && receipt.status !== "failed") {
    throw new TypeError(
      "reconciled receipts must have a terminal succeeded/failed status",
    );
  }
  const receiptError = receiptProtocolError(invocation, receipt);
  if (receiptError !== null) throw new TypeError(receiptError);
  return journal.append(invocation.sessionId, {
    category: "trace",
    type: EVENT_TYPES.actionCompleted,
    turnId: invocation.turnId,
    data: { invocation, receipt },
  });
}

function outcomeForFinalStop(stopReason: string, turns: number): LoopOutcome {
  if (stopReason === "error") {
    return {
      status: "failed",
      turns,
      error: "provider returned an error termination",
    };
  }
  if (stopReason === "aborted") return { status: "cancelled", turns };
  if (stopReason === "length") {
    return {
      status: "checkpointed",
      turns,
      reason: "model output limit reached",
    };
  }
  if (
    stopReason === "pause" ||
    stopReason === "tool_use" ||
    stopReason === "unknown"
  ) {
    return {
      status: "checkpointed",
      turns,
      reason: `provider stopped with ${stopReason} and no executable tool call`,
    };
  }
  if (stopReason === "content_filter") {
    return {
      status: "failed",
      turns,
      error: "provider refused or filtered the response",
    };
  }
  return { status: "completed", turns };
}

/** Events after the most recent run.completed, i.e. the interrupted run. */
function openRunSegment(events: JournalEvent[]): JournalEvent[] {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    if (events[index]!.type === EVENT_TYPES.runCompleted) {
      return events.slice(index + 1);
    }
  }
  return events;
}

interface ModelCallState {
  /** model.call.started with no later completion or interruption marker. */
  danglingStartEventId: string | null;
  danglingTurnId: string | null;
  /** The last successful completion, if any, and what followed it. */
  lastCompleted: {
    eventId: string;
    turnId: string | null;
    error: string | null;
    stopReason: string | null;
  } | null;
  assistantAfterLastCompleted: CanonicalMessage | null;
  contextMessageAfterAssistant: boolean;
}

function inspectModelCallState(segment: JournalEvent[]): ModelCallState {
  const state: ModelCallState = {
    danglingStartEventId: null,
    danglingTurnId: null,
    lastCompleted: null,
    assistantAfterLastCompleted: null,
    contextMessageAfterAssistant: false,
  };
  for (const event of segment) {
    const data = eventRecord(event);
    if (event.type === EVENT_TYPES.modelCallStarted) {
      state.danglingStartEventId = event.id;
      state.danglingTurnId = event.turnId;
    } else if (
      event.type === EVENT_TYPES.modelCallCompleted ||
      event.type === EVENT_TYPES.modelCallInterrupted
    ) {
      state.danglingStartEventId = null;
      state.danglingTurnId = null;
      if (event.type === EVENT_TYPES.modelCallCompleted) {
        const telemetry = record(data.telemetry);
        state.lastCompleted = {
          eventId: event.id,
          turnId: event.turnId,
          error: typeof data.error === "string" ? data.error : null,
          stopReason:
            typeof telemetry?.stopReason === "string"
              ? telemetry.stopReason
              : null,
        };
        state.assistantAfterLastCompleted = null;
        state.contextMessageAfterAssistant = false;
      }
    } else if (event.affectsContext) {
      const message =
        typeof data.message === "object" && data.message !== null
          ? (data.message as CanonicalMessage)
          : null;
      if (message === null) continue;
      if (
        message.role === "assistant" &&
        state.lastCompleted !== null &&
        state.assistantAfterLastCompleted === null
      ) {
        state.assistantAfterLastCompleted = message;
      } else if (state.assistantAfterLastCompleted !== null) {
        state.contextMessageAfterAssistant = true;
      }
    }
  }
  return state;
}

/**
 * Repairs crash-boundary state before the first new model call. Returns a
 * terminal outcome when the interrupted run's conclusion can be established
 * without invoking the model, or null to continue into the turn loop.
 */
async function recoverCrashBoundary(
  options: AgentLoopOptions,
  runtime: RuntimeServices,
  appender: SessionAppender,
  events: JournalEvent[],
  malformed: CutOffRecovery | null,
  continuation: CutOffRecovery | null,
): Promise<LoopOutcome | null> {
  // Under recoverMalformedToolCalls a call whose arguments did not parse is
  // never shown to the gate and never executed; it only needs its result.
  const repairsAsMalformed = (call: ToolCallBlock): boolean =>
    malformed !== null && isMalformedCall(call);
  const actionState = scanActionState(events);
  for (const missing of actionState.missingResults) {
    await appender.append(
      messageEvent(
        resultMessage(missing.invocation, missing.receipt, runtime),
        missing.invocation.turnId,
      ),
    );
  }

  // A host that has said stop is not called back: not by `reconcileAction`,
  // not by a wording function, not by the gate, not by the executor. Repair
  // ends `cancelled` at the first step that would need one of them; what it
  // wrote before that stays, and the next loop call repairs the rest.
  const stopped = (): Promise<LoopOutcome> =>
    appendOutcome(appender, { status: "cancelled", turns: 0 });
  const unreconciled: ActionStateInspection["unresolved"] = [];
  for (const item of actionState.unresolved) {
    if (options.reconcileAction !== undefined && isAborted(options.signal)) {
      return stopped();
    }
    const receipt =
      options.reconcileAction === undefined
        ? null
        : await options.reconcileAction(item);
    if (
      receipt === null ||
      (receipt.status !== "succeeded" && receipt.status !== "failed")
    ) {
      unreconciled.push(item);
      continue;
    }
    const receiptError = receiptProtocolError(
      item.invocation,
      receipt,
      options,
    );
    if (receiptError !== null) {
      throw new TypeError(`reconciled receipt is invalid: ${receiptError}`);
    }
    await appender.append({
      category: "trace",
      type: EVENT_TYPES.actionCompleted,
      turnId: item.invocation.turnId,
      data: { invocation: item.invocation, receipt },
    });
    await appender.append(
      messageEvent(
        resultMessage(item.invocation, receipt, runtime),
        item.invocation.turnId,
      ),
    );
  }
  if (unreconciled.length > 0) {
    return appendOutcome(appender, {
      status: "checkpointed",
      turns: 0,
      reason: `${unreconciled.length} action(s) require receipt reconciliation`,
    });
  }

  // Calls journaled before any execution trace never started their side
  // effect, so executing them now is safe. With a gate they are authorized
  // first, all of them before any runs: an allow that never reached
  // action.started is not carried across the crash, while a journaled denial
  // is terminal and only needs its model-visible result.
  const unansweredMalformed = actionState.neverStarted.filter(
    (unstarted) => unstarted.denied === null && isMalformedCall(unstarted.call),
  );
  // Without recoverMalformedToolCalls a call whose arguments did not parse
  // is not executed with them. The live loop rejects the response that
  // carries one; repair meets one only in a journal a loop call with the
  // option wrote and did not get to answer, and ends the same way, before
  // the gate is asked and before any call of the turn runs. A loop call
  // with the option answers it.
  if (malformed === null && unansweredMalformed.length > 0) {
    const { call } = unansweredMalformed[0]!;
    return appendOutcome(appender, {
      status: "failed",
      turns: 0,
      error: `tool call ${call.id} has invalid JSON arguments: ${call.inputParseError}`,
    });
  }
  // The wording of every malformed call's result is settled first.
  if (
    malformed !== null &&
    typeof malformed.message === "function" &&
    unansweredMalformed.length > 0 &&
    isAborted(options.signal)
  ) {
    return stopped();
  }
  const malformedTexts =
    malformed === null
      ? { texts: new Map<GatePendingCall, string>(), failure: null }
      : malformedCallTexts(
          malformed,
          unansweredMalformed.map((unstarted) => ({
            key: unstarted,
            call: unstarted.call,
            stopReason: unstarted.stopReason,
          })),
        );
  const answeredMalformed = new Set<GatePendingCall>();
  const answerMalformed = async (unstarted: GatePendingCall): Promise<void> => {
    answeredMalformed.add(unstarted);
    await appender.append(
      messageEvent(
        malformedCallMessage(
          unstarted.call,
          unstarted.stopReason,
          malformedTexts.texts.get(unstarted)!,
          runtime,
        ),
        unstarted.turnId,
      ),
    );
  };
  // Repair that stops before every call is settled (a guard that failed, a
  // host that has said stop) still answers the malformed calls: one left
  // unanswered would be executed, with its unparsed input, by a later loop
  // call that does not set recoverMalformedToolCalls.
  const stopRepair = async (outcome: LoopOutcome): Promise<LoopOutcome> => {
    for (const unstarted of actionState.neverStarted) {
      if (
        malformedTexts.texts.has(unstarted) &&
        !answeredMalformed.has(unstarted)
      ) {
        await answerMalformed(unstarted);
      }
    }
    return appendOutcome(appender, outcome);
  };
  if (malformedTexts.failure !== null) {
    return stopRepair({
      status: "failed",
      turns: 0,
      error: malformedTexts.failure,
    });
  }
  // A host that has already said stop is not asked to decide a call and gets
  // no new side effect: the call stays never-started for the next loop call.
  // The malformed calls whose wording is already settled are still answered.
  const cancelled = (): Promise<LoopOutcome> =>
    stopRepair({ status: "cancelled", turns: 0 });
  const gates = new Map<GatePendingCall, GateOutcome>();
  if (options.authorizeAction !== undefined) {
    for (const unstarted of actionState.neverStarted) {
      if (unstarted.denied !== null) continue;
      if (repairsAsMalformed(unstarted.call)) continue;
      if (isAborted(options.signal)) return cancelled();
      try {
        gates.set(
          unstarted,
          await authorizeCall(
            options,
            options.authorizeAction,
            appender,
            unstarted.turnId,
            unstarted.call,
            unstarted.ordinal,
            unstarted.hold?.requestEventId ?? null,
          ),
        );
      } catch (error) {
        if (!(error instanceof GuardFailure)) throw error;
        return stopRepair({
          status: "failed",
          turns: 0,
          error: error.message,
        });
      }
    }
  }
  let recoveredPending = 0;
  const heldCalls: HeldCall[] = [];
  for (const unstarted of actionState.neverStarted) {
    const { call, turnId } = unstarted;
    const gate = gates.get(unstarted) ?? null;
    const denial =
      unstarted.denied ?? (gate?.decision === "deny" ? gate : null);
    if (denial !== null) {
      await appender.append(
        messageEvent(denialMessage(call, denial, runtime), turnId),
      );
      continue;
    }
    if (repairsAsMalformed(call)) {
      await answerMalformed(unstarted);
      continue;
    }
    // Without a gate a deferred call cannot be answered; executing it would
    // be a silent allow, so it stays held. The hold begins with the journaled
    // `ask`, so a crash before its request event is finished here.
    const idempotencyKey = callIdempotencyKey(
      options.sessionId,
      call.id,
      unstarted.ordinal,
    );
    let hold: {
      requestEventId: string;
      requestCreated: boolean;
      reason?: string;
    } | null = gate?.decision === "ask" ? gate : null;
    if (gate === null && unstarted.hold !== null) {
      const journaled = unstarted.hold;
      const reason =
        journaled.reason === undefined ? {} : { reason: journaled.reason };
      hold =
        journaled.requestEventId !== null
          ? {
              requestEventId: journaled.requestEventId,
              requestCreated: false,
              ...reason,
            }
          : {
              requestEventId: (
                await appendAuthorizationRequest(
                  appender,
                  turnId,
                  call,
                  idempotencyKey,
                  journaled,
                )
              ).id,
              requestCreated: true,
              ...reason,
            };
    }
    if (hold !== null) {
      if (hold.requestCreated || !unstarted.hasPlaceholder) {
        await appender.append(
          messageEvent(
            awaitingAuthorizationMessage(call, hold, runtime),
            turnId,
          ),
        );
      }
      heldCalls.push({
        callId: call.id,
        idempotencyKey,
        requestEventId: hold.requestEventId,
      });
      continue;
    }
    if (isAborted(options.signal)) return cancelled();
    const { invocation, receipt } = await executeInvocation(
      options,
      appender,
      turnId,
      gate?.decision === "allow"
        ? gate.invocation
        : createInvocation(options, turnId, call, unstarted.ordinal),
    );
    await appender.append(
      messageEvent(resultMessage(invocation, receipt, runtime), turnId),
    );
    if (receipt.status === "pending" || receipt.status === "unknown") {
      recoveredPending += 1;
    }
  }
  if (recoveredPending > 0 || heldCalls.length > 0) {
    return appendOutcome(
      appender,
      actionCheckpoint(0, recoveredPending > 0, heldCalls),
    );
  }

  if (options.completeOnReceipt === true) {
    // The repairs above may have settled the turn, or it settled before the
    // crash and only run.completed was lost. Either way the journal decides.
    const completedByCallIds = journaledReceiptCompletion(
      await options.journal.read(options.sessionId),
    );
    if (completedByCallIds !== null) {
      return appendOutcome(appender, {
        status: "completed",
        turns: 0,
        completedByCallIds,
      });
    }
  }

  const modelState = inspectModelCallState(openRunSegment(events));
  if (modelState.danglingStartEventId !== null) {
    // The response was never journaled; a fresh call is the only way forward.
    await appender.append({
      category: "trace",
      type: EVENT_TYPES.modelCallInterrupted,
      turnId: modelState.danglingTurnId,
      data: {
        phase: "invoke",
        interruptedEventId: modelState.danglingStartEventId,
        reason: "model call started but no completion was journaled",
      },
    });
    return null;
  }
  if (
    modelState.lastCompleted !== null &&
    modelState.lastCompleted.error === null
  ) {
    if (modelState.assistantAfterLastCompleted === null) {
      // Telemetry was recorded but the canonical message was lost.
      await appender.append({
        category: "trace",
        type: EVENT_TYPES.modelCallInterrupted,
        turnId: modelState.lastCompleted.turnId,
        data: {
          phase: "record",
          interruptedEventId: modelState.lastCompleted.eventId,
          reason:
            "model call completed but its assistant message was not journaled",
        },
      });
      return null;
    }
    if (
      !modelState.contextMessageAfterAssistant &&
      toolCalls(modelState.assistantAfterLastCompleted).length === 0 &&
      modelState.lastCompleted.stopReason !== null
    ) {
      // Under continueAfterOutputLimit an answer cut off at the output limit
      // is not final: the caller continues it or applies the bound.
      if (
        continuation !== null &&
        modelState.lastCompleted.stopReason === "length"
      ) {
        return null;
      }
      // The turn finished; only the outcome append was lost. Replay it from
      // the recorded stop reason instead of re-invoking the model.
      return appendOutcome(
        appender,
        outcomeForFinalStop(modelState.lastCompleted.stopReason, 0),
      );
    }
  }
  return null;
}

/**
 * Minimal provider-neutral loop.
 *
 * - The model and action surface are injected.
 * - Every observation is appended before it can affect the next call.
 * - Every append is an expected-head compare-and-append; a concurrent foreign
 *   writer surfaces as a JournalConflictError and stops the loop from writing.
 * - Action completion traces may be in completion order.
 * - Tool-result context messages are appended in source-call order. Two
 *   things can put one turn's results out of that order: crash repair,
 *   which writes a result as each call is settled, and a loop call that a
 *   failed guard or the signal ends early, which answers the turn's
 *   malformed calls first.
 * - Provider and action failures become events and outcomes.
 * - Crash boundaries are repaired on startup: never-started calls execute,
 *   interrupted calls go through `reconcileAction`, lost model responses
 *   are marked and re-invoked, and a finished turn's lost outcome is
 *   replayed. A loop call whose signal is aborted when it starts or becomes
 *   aborted during crash repair calls no host function from then on and
 *   leaves that repair for the next loop call (see `signal`).
 * - There is no turn limit unless the host sets `maxTurns`.
 * - Guards are opt-in. With no guard option set on any loop call of a
 *   session, the loop appends the events it appended before guards
 *   existed, byte for byte, with four exceptions that the changelog of
 *   0.3.2 states: a loop call whose signal is aborted when it starts or
 *   becomes aborted during crash repair; a loop call with `maxTurns` unset
 *   that would have reached 100 turns, which now continues; crash repair
 *   of a tool call whose id a result in the same journal named before any
 *   call of that journal carried it; and crash repair of a never-started
 *   tool call that carries `inputParseError`, which only a host can have
 *   appended to such a journal. Pinned digests in the tests hold the loop to the
 *   statement. A journal written with a guard set is outside it:
 *   its events can gain fields in a later version, as those of
 *   `authorizeAction` did in 0.3.2, and the changelog says which. The
 *   guard options are these seven:
 *   `authorizeAction` gates each call before action.started, `budget` stops
 *   before a model call, and `markConfigChanges` / `fingerprintContext`
 *   record config and prompt-prefix drift. `completeOnReceipt` lets a
 *   succeeded receipt marked `completesRun` end the run without another
 *   model call. `recoverMalformedToolCalls` answers a tool call whose
 *   arguments did not parse with an error result instead of failing the
 *   run, and `continueAfterOutputLimit` asks for the rest of an answer cut
 *   off at the output limit; each is bounded by its `maxConsecutive` when
 *   the host sets one, and by nothing otherwise.
 *
 * Guides: docs/GUARDS.md for the authorization gate and the budget;
 * docs/LOOP.md for every option and outcome; docs/MODEL-AND-TOOLS.md for
 * completion by a tool; docs/CUTOFF.md for cut-off tool calls and continued
 * answers; docs/TELEMETRY.md for the config-change marker, the context
 * fingerprint and cost figures; docs/EVENTS.md for the fields of each event;
 * docs/internals/CRASH-CASES.md for what is repaired after each crash.
 */
export async function runAgentLoop(
  options: AgentLoopOptions,
): Promise<LoopOutcome> {
  const runtime = options.runtime ?? defaultRuntime;
  if (
    options.maxTurns !== undefined &&
    (!Number.isSafeInteger(options.maxTurns) || options.maxTurns < 0)
  ) {
    throw new TypeError("maxTurns must be a non-negative safe integer");
  }
  // No turn limit unless the host sets one.
  const limit = options.maxTurns ?? Number.POSITIVE_INFINITY;
  if (
    options.maxMailboxMessagesPerTurn !== undefined &&
    (!Number.isSafeInteger(options.maxMailboxMessagesPerTurn) ||
      options.maxMailboxMessagesPerTurn < 1)
  ) {
    throw new TypeError(
      "maxMailboxMessagesPerTurn must be a positive safe integer",
    );
  }
  if (options.budget !== undefined) assertLoopBudget(options.budget);
  if (
    options.completeOnReceipt !== undefined &&
    typeof options.completeOnReceipt !== "boolean"
  ) {
    throw new TypeError("completeOnReceipt must be a boolean");
  }
  if (
    options.authorizeAction !== undefined &&
    typeof options.authorizeAction !== "function"
  ) {
    throw new TypeError("authorizeAction must be a function");
  }
  const malformedRecovery = cutOffRecovery(
    "recoverMalformedToolCalls",
    options.recoverMalformedToolCalls,
  );
  const outputContinuation = cutOffRecovery(
    "continueAfterOutputLimit",
    options.continueAfterOutputLimit,
  );
  const budget: BudgetTracker | null =
    options.budget === undefined
      ? null
      : {
          budget: options.budget,
          meter: new BudgetMeter(options.budget),
          throughSequence: 0,
        };
  let turns = 0;
  const priorEvents = await options.journal.read(options.sessionId);
  // Carried by the first model.call.started of this invocation, so a crash
  // can never leave a marker without the call it describes.
  let pendingConfigChange =
    options.markConfigChanges === true
      ? configChange(priorEvents, options.config)
      : null;
  let previousFingerprint =
    options.fingerprintContext === true ? latestFingerprint(priorEvents) : null;
  // Seeded from the journal and advanced with each assistant message this
  // invocation appends; the loop is the session's only writer while it runs.
  const issuedCalls = issuedCallCounts(priorEvents);
  const appender = new SessionAppender(
    options.journal,
    options.sessionId,
    priorEvents.at(-1)?.id ?? null,
  );
  const receive = async (): Promise<number> => {
    if (options.mailbox === undefined) return 0;
    const result = await receiveMailbox({
      sessionId: options.sessionId,
      mailbox: options.mailbox,
      journal: options.journal,
      maxMessages: options.maxMailboxMessagesPerTurn,
      append: (input) => appender.append(input),
    });
    return result.appended;
  };
  const recovered = await recoverCrashBoundary(
    options,
    runtime,
    appender,
    priorEvents,
    malformedRecovery,
    outputContinuation,
  );
  if (recovered !== null) {
    // A recovered final outcome closes the old run, but pending observations
    // can still start a new decision segment in this invocation.
    if (
      recovered.status !== "completed" ||
      options.mailbox === undefined ||
      (
        await options.mailbox.read(options.sessionId, {
          status: "pending",
          limit: 1,
        })
      ).length === 0
    ) {
      return recovered;
    }
  }
  // Cut-off turns in a row at the end of the journal. Seeded from the
  // journal and advanced with each turn of this invocation, so a checkpoint,
  // a turn limit, or a crash does not hand the model a fresh allowance.
  let cutOffStreak = 0;
  if (
    recovered === null &&
    (malformedRecovery !== null || outputContinuation !== null)
  ) {
    const settled = await settleCutOffTurn(
      options,
      runtime,
      appender,
      malformedRecovery,
      outputContinuation,
    );
    if (settled.outcome !== null) return settled.outcome;
    cutOffStreak = settled.streak;
  }

  while (turns < limit) {
    if (options.signal?.aborted === true) {
      return appendOutcome(appender, { status: "cancelled", turns });
    }
    const checkpointReason = options.shouldCheckpoint?.() ?? null;
    if (checkpointReason !== null) {
      if (checkpointReason.length === 0) {
        throw new TypeError("checkpoint reason must not be empty");
      }
      return appendOutcome(appender, {
        status: "checkpointed",
        turns,
        reason: checkpointReason,
      });
    }
    if (budget !== null) {
      const stopped = await budgetStop(options, budget, appender, turns);
      if (stopped !== null) return stopped;
    }
    await options.beforeTurn?.();
    await receive();

    turns += 1;
    const turnId = runtime.createId("turn");
    const context =
      options.project === undefined
        ? projectContext(
            options.sessionId,
            await options.journal.read(options.sessionId),
          )
        : await options.project();
    let fingerprint: ContextFingerprint | null = null;
    let fingerprintError: string | null = null;
    if (options.fingerprintContext === true) {
      try {
        fingerprint = await fingerprintContext(
          options.config,
          context.messages,
          runtime,
        );
      } catch (error) {
        // A context that cannot be fingerprinted still gets its model call.
        fingerprintError = errorText(error);
        previousFingerprint = null;
      }
    }

    let response: NormalizedModelResponse | null = null;
    let attempt = 0;
    while (response === null) {
      const started = await appender.append({
        category: "trace",
        type: EVENT_TYPES.modelCallStarted,
        turnId,
        data: {
          configId: options.config.id,
          configVersion: options.config.version,
          provider: options.config.provider,
          contextThroughEventId: context.rawThroughEventId,
          ...(pendingConfigChange === null
            ? {}
            : { configChange: pendingConfigChange }),
          ...(fingerprint !== null
            ? await fingerprintFields(
                previousFingerprint,
                fingerprint,
                context,
                runtime,
              )
            : fingerprintError !== null
              ? { fingerprintError }
              : {}),
        },
      });
      pendingConfigChange = null;
      if (fingerprint !== null) {
        previousFingerprint = {
          eventId: started.id,
          fingerprint,
          compactionEventId: contextCompactionEventId(context),
        };
      }
      try {
        const onModelStream = options.onModelStream;
        response = await options.model.invoke(
          {
            sessionId: options.sessionId,
            turnId,
            config: options.config,
            context,
            ...(onModelStream === undefined
              ? {}
              : {
                  onStream: (event: ModelStreamEvent) =>
                    onModelStream(event, turnId),
                }),
          },
          options.signal,
        );
      } catch (error) {
        attempt += 1;
        const message = errorText(error);
        await appender.append({
          category: "trace",
          type: EVENT_TYPES.modelCallCompleted,
          turnId,
          data: {
            error: message,
            telemetry: {
              provider: options.config.provider.provider,
              model: options.config.provider.model,
              latencyMs: 0,
              usage: { inputTokens: 0, outputTokens: 0 },
              stopReason: "error",
            },
            // Only a ModelCallError says more than its message. Any other
            // thrown value journals exactly the two fields above.
            ...(isModelCallError(error)
              ? { failure: modelCallFailure(error) }
              : {}),
          },
        });
        const retryDelay =
          isAborted(options.signal) || options.modelRetryDelayMs === undefined
            ? null
            : await options.modelRetryDelayMs(error, attempt);
        if (retryDelay === null) {
          return appendOutcome(appender, {
            status: "failed",
            turns,
            error: message,
          });
        }
        if (!Number.isSafeInteger(retryDelay) || retryDelay < 0) {
          throw new TypeError(
            "model retry delay must be a non-negative safe integer or null",
          );
        }
        // A retry is a new model call, so the bounds are read again: the
        // attempt that just failed counts as a call begun, and a
        // ModelCallError may have said what it cost.
        if (budget !== null) {
          const stopped = await budgetStop(options, budget, appender, turns);
          if (stopped !== null) return stopped;
        }
        if (retryDelay > 0) await delay(retryDelay, options.signal);
        if (isAborted(options.signal)) {
          return appendOutcome(appender, { status: "cancelled", turns });
        }
      }
    }

    const protocolError = modelProtocolError(
      response,
      malformedRecovery !== null,
    );
    if (protocolError !== null) {
      await appender.append({
        category: "trace",
        type: EVENT_TYPES.modelCallCompleted,
        turnId,
        data: {
          error: protocolError,
          telemetry: {
            provider: options.config.provider.provider,
            model: options.config.provider.model,
            latencyMs: 0,
            usage: { inputTokens: 0, outputTokens: 0 },
            stopReason: "error",
          },
          // The provider answered and billed even though the answer is
          // unusable; a budget needs the real figures, or to know there are
          // none (null), rather than the zeros above.
          ...(budget === null
            ? {}
            : { responseTelemetry: usableTelemetry(response) }),
        },
      });
      await appender.append({
        category: "trace",
        type: EVENT_TYPES.modelProtocolError,
        turnId,
        data: { error: protocolError },
      });
      return appendOutcome(appender, {
        status: "failed",
        turns,
        error: protocolError,
      });
    }
    await appender.append({
      category: "trace",
      type: EVENT_TYPES.modelCallCompleted,
      turnId,
      data: {
        telemetry: response.telemetry,
        ...(response.providerSnapshot === undefined
          ? {}
          : { providerSnapshot: response.providerSnapshot }),
      },
    });
    await appender.append(messageEvent(response.message, turnId));

    const calls = toolCalls(response.message);
    // Which issuance of its id each call is. A provider may reuse an id on a
    // later turn; the second use is a different call with its own key.
    const ordinals = calls.map((call) => {
      const ordinal = (issuedCalls.get(call.id) ?? 0) + 1;
      issuedCalls.set(call.id, ordinal);
      return ordinal;
    });
    if (calls.length === 0) {
      // A final answer may have raced incoming mail. Save both observations,
      // then let the next turn consider the mail within this run's turn budget.
      if (response.telemetry.stopReason === "end" && (await receive()) > 0) {
        cutOffStreak = 0;
        continue;
      }
      if (
        outputContinuation !== null &&
        response.telemetry.stopReason === "length"
      ) {
        // The answer was cut off, not finished. Ask for the rest, unless
        // that has already been done `maxConsecutive` times in a row.
        if (cutOffStreak >= outputContinuation.maxConsecutive) {
          return appendOutcome(
            appender,
            cutOffLimit("output_limit", outputContinuation, turns),
          );
        }
        let request: CanonicalMessage;
        try {
          request = continuationMessage(
            response.message,
            outputContinuation,
            cutOffStreak + 1,
            runtime,
          );
        } catch (error) {
          if (!(error instanceof GuardFailure)) throw error;
          // The answer stays the end of the context; the next loop call
          // under the option asks for its continuation again.
          return appendOutcome(appender, {
            status: "failed",
            turns,
            error: error.message,
          });
        }
        cutOffStreak += 1;
        await appender.append(messageEvent(request, turnId));
        continue;
      }
      return appendOutcome(
        appender,
        outcomeForFinalStop(response.telemetry.stopReason, turns),
      );
    }

    let executions: Array<{
      invocation: ActionInvocation;
      receipt: ActionReceipt;
    }>;
    const heldCalls: HeldCall[] = [];
    // Only under recoverMalformedToolCalls can a call whose arguments did
    // not parse get this far. It is not authorized and not executed; its
    // result, in source order with the others, says why.
    const malformedCalls = calls.filter(
      (call) => malformedRecovery !== null && isMalformedCall(call),
    );
    // Worded before any call of the turn is authorized or executed.
    const malformedTexts =
      malformedRecovery === null
        ? { texts: new Map<ToolCallBlock, string>(), failure: null }
        : malformedCallTexts(
            malformedRecovery,
            malformedCalls.map((call) => ({
              key: call,
              call,
              stopReason: response.telemetry.stopReason,
            })),
          );
    const malformedResult = (call: ToolCallBlock): CanonicalMessage | null =>
      malformedCalls.includes(call)
        ? malformedCallMessage(
            call,
            response.telemetry.stopReason,
            malformedTexts.texts.get(call)!,
            runtime,
          )
        : null;
    // A guard that fails ends the turn before any of its calls runs. The
    // malformed calls are answered all the same: one left unanswered would
    // be executed, with its unparsed input, by a later loop call that does
    // not set recoverMalformedToolCalls. The other calls stay never-started
    // for crash repair.
    const failTurn = async (error: string): Promise<LoopOutcome> => {
      for (const call of malformedCalls) {
        await appender.append(messageEvent(malformedResult(call)!, turnId));
      }
      return appendOutcome(appender, { status: "failed", turns, error });
    };
    if (malformedTexts.failure !== null) {
      return failTurn(malformedTexts.failure);
    }
    if (options.authorizeAction === undefined) {
      const settled = await Promise.all(
        calls.map((call, index) =>
          malformedCalls.includes(call)
            ? null
            : executeOne(options, appender, turnId, call, ordinals[index]!),
        ),
      );
      executions = [];
      for (const [index, call] of calls.entries()) {
        const execution = settled[index] ?? null;
        if (execution !== null) executions.push(execution);
        await appender.append(
          messageEvent(
            execution === null
              ? malformedResult(call)!
              : resultMessage(execution.invocation, execution.receipt, runtime),
            turnId,
          ),
        );
      }
    } else {
      // Every call is decided, in source order, before any side effect of
      // this turn begins, so a failing gate leaves nothing half-started.
      const gates: Array<GateOutcome | null> = [];
      for (const [index, call] of calls.entries()) {
        if (malformedCalls.includes(call)) {
          gates.push(null);
          continue;
        }
        try {
          gates.push(
            await authorizeCall(
              options,
              options.authorizeAction,
              appender,
              turnId,
              call,
              ordinals[index]!,
              null,
            ),
          );
        } catch (error) {
          if (!(error instanceof GuardFailure)) throw error;
          return failTurn(error.message);
        }
      }
      const settled = await Promise.all(
        gates.map((gate) =>
          gate?.decision === "allow"
            ? executeInvocation(options, appender, turnId, gate.invocation)
            : null,
        ),
      );
      executions = [];
      for (const [index, call] of calls.entries()) {
        const gate = gates[index] ?? null;
        const execution = settled[index] ?? null;
        let message: CanonicalMessage;
        if (gate === null) {
          message = malformedResult(call)!;
        } else if (execution !== null) {
          executions.push(execution);
          message = resultMessage(
            execution.invocation,
            execution.receipt,
            runtime,
          );
        } else if (gate.decision === "deny") {
          message = denialMessage(call, gate, runtime);
        } else {
          const held = gate as Extract<GateOutcome, { decision: "ask" }>;
          heldCalls.push({
            callId: call.id,
            idempotencyKey: held.idempotencyKey,
            requestEventId: held.requestEventId,
          });
          message = awaitingAuthorizationMessage(call, held, runtime);
        }
        await appender.append(messageEvent(message, turnId));
      }
    }

    const pending = executions.some(
      ({ receipt }) =>
        receipt.status === "pending" || receipt.status === "unknown",
    );
    if (pending || heldCalls.length > 0) {
      return appendOutcome(
        appender,
        actionCheckpoint(turns, pending, heldCalls),
      );
    }
    if (malformedRecovery !== null && malformedCalls.length > 0) {
      // Every call of the turn has its result, so the transcript is whole
      // either way; the bound decides whether the model gets another go.
      if (cutOffStreak >= malformedRecovery.maxConsecutive) {
        return appendOutcome(
          appender,
          cutOffLimit("malformed_tool_calls", malformedRecovery, turns),
        );
      }
      cutOffStreak += 1;
    } else {
      cutOffStreak = 0;
    }
    if (options.completeOnReceipt === true) {
      const completedByCallIds = completingCallIds(
        calls,
        new Map(
          executions.map(({ invocation, receipt }) => [
            invocation.call.id,
            receipt,
          ]),
        ),
      );
      if (completedByCallIds !== null) {
        // As with a final answer, mail that raced the last result is an
        // observation the model has not seen; it gets its turn first.
        if ((await receive()) > 0) continue;
        return appendOutcome(appender, {
          status: "completed",
          turns,
          completedByCallIds,
        });
      }
    }
  }

  return appendOutcome(appender, {
    status: "limited",
    turns,
    limit,
    ...(budget === null ? {} : { kind: "turns" as const }),
  });
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const settle = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", settle);
      resolve();
    };
    const timer = setTimeout(settle, ms);
    signal?.addEventListener("abort", settle, { once: true });
  });
}
