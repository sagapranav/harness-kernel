/**
 * The stable semantic layer shared by provider adapters, journals, loops, and
 * projections. Provider payloads belong behind adapters; unknown semantics can
 * be retained in `provider` content blocks or content-addressed artifacts.
 */

export type Metadata = Record<string, unknown>;

export interface ArtifactRef {
  /** Lowercase SHA-256 hex digest. */
  sha256: string;
  /** Portable content-addressed identifier, normally `sha256:<digest>`. */
  uri: string;
  bytes: number;
  mediaType: string;
  name?: string;
}

export interface TextBlock {
  type: "text";
  text: string;
  providerMetadata?: Metadata;
}

export interface ImageBlock {
  type: "image";
  artifact: ArtifactRef;
  alt?: string;
  providerMetadata?: Metadata;
}

export interface FileBlock {
  type: "file";
  artifact: ArtifactRef;
  providerMetadata?: Metadata;
}

export interface ToolCallBlock {
  type: "tool_call";
  id: string;
  name: string;
  input: unknown;
  inputParseError?: string;
  providerMetadata?: Metadata;
}

export interface ToolResultBlock {
  type: "tool_result";
  toolCallId: string;
  name?: string;
  isError: boolean;
  content: ContentBlock[];
  providerMetadata?: Metadata;
}

/**
 * One provider-native reasoning fragment, preserved verbatim. Providers that
 * expose reasoning through an OpenAI-compatible API (OpenRouter and others)
 * return these as `reasoning_details`, and several require them returned
 * unchanged on the next turn — an Anthropic thinking `signature` or an OpenAI
 * `data`/encrypted payload — or tool use across turns breaks. Treat this as
 * opaque: keep every field, do not synthesize or edit it.
 */
export interface ReasoningDetail {
  /** e.g. `reasoning.text`, `reasoning.encrypted`, `reasoning.summary`. */
  type: string;
  /** Provider format tag, e.g. `anthropic-claude-v1`, `openai-responses-v1`. */
  format?: string;
  /** Human-visible reasoning text, when the provider exposes it. */
  text?: string;
  /** Opaque signature that must be returned verbatim (Anthropic-style). */
  signature?: string;
  /** Opaque encrypted payload that must be returned verbatim (OpenAI-style). */
  data?: string;
  /** Provider item identifier, when present. */
  id?: string;
  /** Ordering index within the turn. */
  index?: number;
  [key: string]: unknown;
}

export interface ReasoningBlock {
  type: "reasoning";
  /** Human-visible reasoning text, for display and plaintext round-trip. */
  text?: string;
  redacted?: boolean;
  /** Opaque signature (Anthropic direct API). Also carried in `details`. */
  signature?: string;
  /**
   * Provider-native reasoning fragments preserved verbatim for lossless
   * round-trip, including the opaque signatures/encrypted content a provider
   * requires returned. First-class so it survives even when
   * `providerMetadata` is stripped.
   */
  details?: ReasoningDetail[];
  providerMetadata?: Metadata;
}

export interface ProviderBlock {
  type: "provider";
  provider: string;
  providerType: string;
  placement?: "content" | "item";
  raw?: unknown;
  rawArtifact?: ArtifactRef;
}

export type ContentBlock =
  | TextBlock
  | ImageBlock
  | FileBlock
  | ToolCallBlock
  | ToolResultBlock
  | ReasoningBlock
  | ProviderBlock;

export type MessageRole = "system" | "user" | "assistant" | "tool";

export interface CanonicalMessage {
  id: string;
  role: MessageRole;
  content: ContentBlock[];
  createdAt: string;
  provider?: string;
  metadata?: Metadata;
}

export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface ProviderRef {
  /** Extensible identifier: `openai`, `anthropic`, or an adapter-defined name. */
  provider: string;
  model: string;
  endpoint?: string;
}

export interface ImmutableRunConfig {
  id: string;
  version: number;
  createdAt: string;
  provider: ProviderRef;
  systemPrompt?: string;
  tools: ToolDefinition[];
  maxOutputTokens?: number;
  temperature?: number;
  metadata?: Metadata;
}

/**
 * How a provider relates `inputTokens` to its cache counters.
 *
 * - `cache_inclusive`: `inputTokens` already contains the tokens read from and
 *   written to the cache (OpenAI Responses, Chat Completions, OpenRouter).
 * - `cache_exclusive`: `inputTokens` counts only tokens that were neither read
 *   from nor written to the cache (Anthropic Messages).
 */
export type InputTokenAccounting = "cache_inclusive" | "cache_exclusive";

export interface CacheWriteDetail {
  /** Cache lifetime the tokens were written with, e.g. `"5m"` or `"1h"`. */
  ttl: string;
  tokens: number;
}

export interface TokenUsage {
  /**
   * Input tokens exactly as the provider reported them. Whether this figure
   * contains cached tokens differs by provider (see `InputTokenAccounting`);
   * use `cacheUsage()` for a consistent breakdown instead of adding or
   * subtracting cache counters by hand.
   */
  inputTokens: number;
  outputTokens: number;
  /** Tokens served from the prompt cache. */
  cacheReadTokens?: number;
  /** Total tokens written to the prompt cache, across every lifetime. */
  cacheWriteTokens?: number;
  reasoningTokens?: number;
  /**
   * Cache writes split by lifetime, when the provider reports the split. The
   * entries sum to `cacheWriteTokens`; absent means the split was not
   * reported, not that nothing was written.
   */
  cacheWrites?: CacheWriteDetail[];
  /**
   * Declared by adapters whose `ModelTelemetry.provider` name is not one the
   * kernel recognizes, so cache figures stay derivable from the journal. The
   * built-in normalizers leave it unset; their provider name identifies it.
   */
  inputAccounting?: InputTokenAccounting;
}

export type ModelStopReason =
  | "end"
  | "tool_use"
  | "length"
  | "content_filter"
  | "pause"
  | "error"
  | "aborted"
  | "unknown";

export interface ModelTelemetry {
  provider: string;
  model: string;
  latencyMs: number;
  usage: TokenUsage;
  stopReason: ModelStopReason;
  requestId?: string;
  retries?: number;
  costUsd?: number;
  servedModel?: string;
  /**
   * The upstream that served the call, when the response came through an
   * aggregator that names it: OpenRouter's top-level `provider`, for example
   * `"Anthropic"` or `"Google"`, recorded exactly as reported. `provider`
   * stays the adapter that normalized the response. Absent when the response
   * did not say, which is not the same as "served by `provider` itself".
   */
  upstreamProvider?: string;
  providerMetadata?: Metadata;
}

/**
 * Incremental model output for UI and broadcast projections. Streaming never
 * replaces the journal: the loop records only the complete normalized
 * response, so a consumer that missed the stream loses nothing durable.
 */
export type ModelStreamEvent =
  | { type: "text_delta"; text: string }
  | { type: "reasoning_delta"; text: string }
  | { type: "tool_call_started"; id: string; name: string }
  | { type: "tool_call_arguments_delta"; id: string; delta: string }
  | { type: "stream_completed"; finishReason?: string };

export interface NormalizedModelResponse {
  message: CanonicalMessage;
  telemetry: ModelTelemetry;
  /** Exact provider response, inline or offloaded, for lossless audit/replay. */
  providerSnapshot?: {
    provider: string;
    raw?: unknown;
    rawArtifact?: ArtifactRef;
  };
}

export type EventCategory = "context" | "trace" | "control";

/**
 * The envelope is deliberately open on `type` and `data`. Readers must retain
 * unknown events so older runtimes never destroy newer events during replay.
 */
export interface JournalEvent<TData = Record<string, unknown>> {
  id: string;
  sessionId: string;
  sequence: number;
  parentId: string | null;
  timestamp: string;
  category: EventCategory;
  type: string;
  version: number;
  turnId: string | null;
  affectsContext: boolean;
  data: TData;
}

export interface AppendEventInput<TData = Record<string, unknown>> {
  category: EventCategory;
  type: string;
  version?: number;
  turnId?: string | null;
  affectsContext?: boolean;
  data: TData;
}

export interface ActionInvocation {
  invocationId: string;
  sessionId: string;
  turnId: string;
  call: ToolCallBlock;
  idempotencyKey?: string;
  authorityGrant?: string;
  expectedPostcondition?: string;
}

export type ActionStatus = "succeeded" | "failed" | "pending" | "unknown";

export interface ActionReceipt {
  invocationId: string;
  status: ActionStatus;
  content: ContentBlock[];
  externalOperationId?: string;
  observedPostcondition?: string;
  evidenceRefs?: ArtifactRef[];
  /**
   * Says that this result is the end of the run: a "finish" or "submit" tool
   * whose output is the answer. It has an effect only on a `succeeded`
   * receipt, only when the loop runs with `completeOnReceipt: true`, and only
   * when every other tool call of the same turn also succeeded. The loop
   * then appends the tool result as usual and ends the run `completed`
   * without another model call. Otherwise the flag is journaled with the
   * receipt and changes nothing. See docs/MODEL-AND-TOOLS.md.
   */
  completesRun?: boolean;
  metadata?: Metadata;
}

/**
 * A host policy decision for one tool call, returned by the loop's
 * `authorizeAction` hook before any `action.started` event. `allow` may carry
 * an authority grant that is copied onto the invocation; `deny` must say why,
 * because the model is shown the reason; `ask` defers the call to an
 * out-of-band approval and checkpoints the run. See docs/GUARDS.md.
 */
export type ActionAuthorization =
  | { decision: "allow"; grant?: string; reason?: string }
  | { decision: "deny"; reason: string }
  | { decision: "ask"; reason?: string; request?: Metadata };

export interface EvidenceClaim {
  claimId: string;
  text: string;
  status: "unverified" | "verified" | "refuted";
  evidenceRefs: ArtifactRef[];
  verifiedAt?: string;
  verifier?: string;
}

/** What a feedback or evaluation record is about. */
export interface RecordTarget {
  sessionId: string;
  /** One event in that session's journal. */
  eventId?: string;
  /** One turn in that session. */
  turnId?: string;
}

export interface FeedbackAuthor {
  kind: "human" | "model" | "code";
  id?: string;
}

export type FeedbackKind = "rating" | "label" | "comment" | "correction";

export type FeedbackValue = number | string | boolean | null;

/** Data of a `feedback.recorded` event, under `data.feedback`. */
export interface FeedbackRecord {
  target: RecordTarget;
  author: FeedbackAuthor;
  kind: FeedbackKind;
  /**
   * A number or boolean for `rating`, a non-empty string for `label`. Always
   * present; `null` states that this feedback carries no scalar value.
   */
  value: FeedbackValue;
  comment?: string;
  /** What the output should have been. */
  correctedOutput?: ContentBlock[];
  /** What the action should have been. */
  correctedAction?: { name: string; input: unknown };
  metadata?: Metadata;
}

/**
 * Who or what produced an evaluation. An evaluator is identified by `id`
 * alone: `kind`, `version`, `model` and `promptHash` describe it and are
 * not part of its identity. `evaluationProjection` keeps one latest verdict
 * per `id`, so a new version of a check replaces the old one's verdict, and
 * so would a record of another kind that reused the id. Give evaluators of
 * different kinds different ids, for example by prefixing the kind
 * (`code/outputs-exist`, `model/outputs-exist`).
 */
export interface EvaluatorRef {
  kind: "code" | "model" | "human";
  /** The evaluator's identity; see above. Unique across kinds. */
  id: string;
  version: string;
  /** The judging model, for `kind: "model"`. */
  model?: ProviderRef;
  /** Digest of the judge prompt or rubric that produced the verdict. */
  promptHash?: string;
}

export type EvaluationScore = number | boolean | string | null;

/** Data of an `evaluation.recorded` event, under `data.evaluation`. */
export interface EvaluationRecord {
  evaluator: EvaluatorRef;
  target: RecordTarget;
  /**
   * `not_evaluated` records that the evaluator ran but could not reach a
   * verdict (missing input, judge error, timeout). It is not a failing score.
   */
  outcome: "evaluated" | "not_evaluated";
  /** Named scores; `null` marks one score that could not be computed. */
  scores: Record<string, EvaluationScore>;
  /** Absent when the evaluator reports scores without a verdict. */
  passed?: boolean;
  /** Required for `not_evaluated`: why no verdict was reached. */
  explanation?: string;
  /** Explicitly empty when the verdict carries no checkable evidence. */
  evidenceRefs: ArtifactRef[];
  metadata?: Metadata;
}

export interface ResourceLimits {
  cpuCores?: number;
  memoryBytes?: number;
  diskBytes?: number;
  wallClockMs?: number;
  /** Additional named numeric limits. */
  [name: string]: number | undefined;
}

export interface NetworkPolicy {
  mode: "none" | "allowlist" | "open";
  /** Required for `allowlist`. */
  allowedHosts?: string[];
}

/**
 * Data of an `environment.recorded` event, under `data.environment`: the
 * starting conditions of a run. Every field is optional; an omitted field
 * means it was not captured, never a default.
 */
export interface EnvironmentRecord {
  /** Container or VM image digest, e.g. `sha256:…`. */
  imageDigest?: string;
  repository?: { commit: string; url?: string; ref?: string };
  /** Diff of uncommitted changes on top of `repository.commit`. */
  uncommittedDiff?: ArtifactRef;
  workspaceSnapshot?: ArtifactRef;
  resourceLimits?: ResourceLimits;
  networkPolicy?: NetworkPolicy;
  harness?: { name: string; version: string };
  metadata?: Metadata;
}

/**
 * Data of a `workspace.changed` event, under `data.change`: one file change
 * attributed to the action that made it.
 */
export interface WorkspaceChange {
  path: string;
  /**
   * SHA-256 of the file before the action. `null` means the file did not
   * exist; omitted means the digest was not captured.
   */
  beforeSha256?: string | null;
  /** SHA-256 after the action. `null` means the file was deleted. */
  afterSha256?: string | null;
  diff?: ArtifactRef;
  /** The `ActionInvocation.invocationId` that made the change. */
  invocationId: string;
  metadata?: Metadata;
}

export interface SessionDescriptor {
  id: string;
  configId: string;
  createdAt: string;
  parentSessionId?: string;
  forkEventId?: string;
  purpose?: string;
  metadata?: Metadata;
}

export interface ChildResult {
  childSessionId: string;
  status: "completed" | "failed" | "cancelled";
  conclusion?: string;
  noneFound?: boolean;
  confidence?: number;
  evidenceRefs: ArtifactRef[];
  artifactRefs: ArtifactRef[];
  metadata?: Metadata;
}

export interface ContextProjection {
  sessionId: string;
  messages: CanonicalMessage[];
  rawThroughEventId: string | null;
  rawThroughSequence: number;
  compactionEventId: string | null;
  evidenceRefs: ArtifactRef[];
  /**
   * Ids of the inherited messages that `SessionManager.project()` left out
   * of `messages` because a tool call of the parent had no result at the
   * fork point and none in this session: the message that issued the call
   * and the results its other calls had. In the order they would have
   * appeared. Counted against the whole lineage: a grandchild also names
   * the messages its parent left out. Present only when at least one message
   * was left out; a projection that shows everything it inherited has no
   * such field.
   */
  omittedMessageIds?: string[];
  /**
   * Ids of the inherited messages that are in `messages` as a copy without
   * some of their blocks, for the same reason: a message of several tool
   * calls of which this session, or a session between it and the one that
   * issued them, answered one itself is shown without the calls that have
   * no result. Present only when there is one.
   */
  trimmedMessageIds?: string[];
}

export interface ContextCompaction {
  summarizesThroughEventId: string;
  summary: CanonicalMessage;
  evidenceRefs: ArtifactRef[];
  /**
   * `including_inherited` lets a child compact the parent projection it
   * inherited as well as its own local events.
   */
  scope: "local" | "including_inherited";
  projectorVersion: number;
  model?: ProviderRef;
}

/**
 * Which bound ended a `limited` run. Absent on outcomes that predate budgets.
 *
 * - `turns`: the loop's `maxTurns`, which the host set (there is no
 *   default), reported with a `kind` only when a `budget` is configured.
 * - `cost`, `tokens`, `actions`, `model_calls`: a `budget` bound.
 * - `malformed_tool_calls`, `output_limit`: the `maxConsecutive` bound of
 *   `recoverMalformedToolCalls` or `continueAfterOutputLimit`; `limit` is
 *   that bound.
 */
export type LoopLimitKind =
  | "turns"
  | "cost"
  | "tokens"
  | "actions"
  | "model_calls"
  | "malformed_tool_calls"
  | "output_limit";

/** One tool call held for authorization, as a `checkpointed` outcome names it. */
export interface HeldCall {
  /** The id of the held `tool_call` block. Ids can repeat across turns. */
  callId: string;
  /**
   * The key to store the approval under. It is the `idempotencyKey` the
   * gate was shown on the invocation for this call and will be shown again
   * when the run is resumed, and the one the action carries if it runs:
   * `<sessionId>:<callId>`, or `<sessionId>:<callId>#<n>` for the n-th use
   * of a call id the provider reused. Unlike `callId` it names one call of
   * one session.
   */
  idempotencyKey: string;
  /** The unanswered `authorization.requested` event for this call. */
  requestEventId: string;
}

export type LoopOutcome =
  | {
      status: "completed";
      turns: number;
      /**
       * Set when a tool result ended the run instead of a model turn without
       * tool calls: the ids of the calls, in source order, whose receipts
       * carried `completesRun`. Only with `completeOnReceipt`.
       */
      completedByCallIds?: string[];
    }
  | {
      status: "checkpointed";
      turns: number;
      reason: string;
      /**
       * Set when the run stopped because the authorization gate deferred one
       * or more tool calls; `heldCallIds` lists them. Resume once the host
       * has an answer for each.
       */
      awaiting?: "authorization";
      heldCallIds?: string[];
      /**
       * The same calls as `heldCallIds`, in the same order, each with the
       * key to file its approval under and its request event. Present
       * exactly when `heldCallIds` is, from 0.3.2 on; an outcome journaled
       * by an earlier version has only the ids.
       */
      heldCalls?: HeldCall[];
    }
  | {
      status: "failed";
      turns: number;
      /**
       * Why the loop call failed. The outcome does not name a model call.
       * When a model call is what failed, its `model.call.completed` is the
       * nearest one before this outcome's `run.completed` event, in one of
       * three arrangements:
       *
       * - the invocation threw and was not retried: that event comes
       *   directly before `run.completed`, and its `error` equals this one;
       * - the response was rejected: that event, then
       *   `model.protocol.error`, then `run.completed`; both events carry
       *   this `error`;
       * - the response ended with stop reason `error` or `content_filter`:
       *   that event (no `error`, the stop reason in its `telemetry`), then
       *   the assistant message, then `run.completed`. `error` is `provider
       *   returned an error termination` or `provider refused or filtered
       *   the response`.
       *
       * Any other `error` is not a model call's. A guard that failed names
       * its option first (`authorizeAction ...`,
       * `recoverMalformedToolCalls.message ...`,
       * `continueAfterOutputLimit.message ...`), and `budget.maxCostUsd
       * cannot be enforced: the cost of model call <event id> is unknown
       * (...)` names the event whose cost is missing. An outcome with
       * `turns: 0` was reached before this loop call made a model call of
       * its own: by crash repair, or by a check made before the first
       * turn.
       */
      error: string;
    }
  | { status: "cancelled"; turns: number }
  | { status: "limited"; turns: number; limit: number; kind?: LoopLimitKind };
