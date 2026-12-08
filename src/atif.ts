/**
 * Exports one session as an Agent Trajectory Interchange Format (ATIF)
 * trajectory, the JSON format read by Harbor and other trajectory tools.
 * The export is a lossy projection: the journal stays the authority. See
 * docs/EXPORT.md for the field mapping and for what ATIF cannot carry.
 *
 * Specification: https://github.com/harbor-framework/harbor/blob/main/rfcs/0001-trajectory-format.md
 */

import { assertArtifactRef } from "./artifacts.js";
import { validateChain } from "./journal.js";
import { assertJsonSerializable } from "./json.js";
import { compactionBoundaryError, EVENT_TYPES } from "./projection.js";
import { toOpenAIChatTools } from "./providers.js";
import { telemetryCacheUsage } from "./telemetry.js";
import type {
  ArtifactRef,
  CanonicalMessage,
  ContentBlock,
  ImmutableRunConfig,
  JournalEvent,
  ModelTelemetry,
  SessionDescriptor,
} from "./protocol.js";

/** The ATIF version this exporter writes. */
export const ATIF_SCHEMA_VERSION = "ATIF-v1.8";

/** Namespace for kernel-specific data inside ATIF `extra` objects. */
export const ATIF_EXTRA_KEY = "harness_kernel";

type Extra = Record<string, unknown>;

export interface AtifMediaSource {
  media_type: string;
  path: string;
}

export type AtifContentPart =
  | { type: "text"; text: string }
  | { type: "image"; source: AtifMediaSource }
  | { type: "audio"; source: AtifMediaSource };

export type AtifContent = string | AtifContentPart[];

export interface AtifToolCall {
  tool_call_id: string;
  function_name: string;
  arguments: Record<string, unknown>;
  extra?: Extra;
}

export interface AtifSubagentTrajectoryRef {
  trajectory_id?: string;
  trajectory_path?: string;
  session_id?: string;
  extra?: Extra;
}

export interface AtifObservationResult {
  source_call_id?: string;
  content?: AtifContent;
  subagent_trajectory_ref?: AtifSubagentTrajectoryRef[];
  extra?: Extra;
}

export interface AtifObservation {
  results: AtifObservationResult[];
}

export interface AtifMetrics {
  prompt_tokens?: number;
  completion_tokens?: number;
  cached_tokens?: number;
  cost_usd?: number;
  extra?: Extra;
}

export interface AtifStep {
  step_id: number;
  timestamp?: string;
  source: "system" | "user" | "agent";
  model_name?: string;
  message: AtifContent;
  reasoning_content?: string;
  tool_calls?: AtifToolCall[];
  observation?: AtifObservation;
  metrics?: AtifMetrics;
  extra?: Extra;
  llm_call_count?: number;
  is_copied_context?: boolean;
}

export interface AtifAgent {
  name: string;
  version: string;
  model_name?: string;
  tool_definitions?: Array<Record<string, unknown>>;
  extra?: Extra;
}

export interface AtifFinalMetrics {
  total_prompt_tokens?: number;
  total_completion_tokens?: number;
  total_cached_tokens?: number;
  total_cost_usd?: number;
  total_steps?: number;
  extra?: Extra;
}

export interface AtifTrajectory {
  schema_version: string;
  session_id?: string;
  trajectory_id?: string;
  agent: AtifAgent;
  steps: AtifStep[];
  notes?: string;
  final_metrics?: AtifFinalMetrics;
  extra?: Extra;
  subagent_trajectories?: AtifTrajectory[];
}

/**
 * Where a child session's trajectory can be found. ATIF resolves a sub-agent
 * reference by an embedded trajectory or by a path, so at least one of
 * `trajectory` and `trajectoryPath` is required.
 */
export interface AtifChildReference {
  /** The child's kernel session ID. */
  sessionId: string;
  /** Location of the child's trajectory file, as the consumer will see it. */
  trajectoryPath?: string;
  /** The child's own export, embedded under `subagent_trajectories`. */
  trajectory?: AtifTrajectory;
  /**
   * For a child spawned by a tool: the tool call whose result carried its
   * findings. The reference is attached to that observation.
   */
  toolCallId?: string;
}

export interface AtifExportInput {
  session: SessionDescriptor;
  /** The session's complete journal, from sequence 1. */
  events: JournalEvent[];
  /** The config the session ran with (`session.configId`). */
  config: ImmutableRunConfig;
  /**
   * The agent system's name and version, which ATIF requires. Defaults to the
   * `harness` of the session's first `environment.recorded` event; the export
   * throws when neither is available.
   */
  agent?: { name: string; version: string };
  children?: AtifChildReference[];
  /**
   * The context a child session started from: the messages it inherited
   * from its ancestors, as its model was shown them. Exported first, marked
   * `is_copied_context`. Pass `await sessions.inheritedMessages(child.id)`.
   *
   * That is the parent's context at the fork event, except for a tool call
   * that had no result there: the message that issued it is inherited only
   * when the child's own journal holds the result (see
   * `SessionManager.project()`). Messages projected from the parent's
   * journal by hand include such a message either way; run them through
   * `omitUnansweredToolCalls()` with the child's messages as `followedBy`.
   */
  inherited?: CanonicalMessage[];
  /**
   * Where an image or audio artifact will be readable beside the trajectory.
   * Defaults to the artifact's content-addressed `uri` (`sha256:<digest>`).
   */
  artifactPath?: (artifact: ArtifactRef) => string;
  notes?: string;
}

const ATIF_IMAGE_TYPES = new Set([
  "image/jpeg",
  "image/png",
  "image/gif",
  "image/webp",
]);

const ATIF_AUDIO_TYPES = new Set([
  "audio/wav",
  "audio/mpeg",
  "audio/mp4",
  "audio/aac",
  "audio/ogg",
  "audio/flac",
  "audio/webm",
  "audio/aiff",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function record(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

function nonEmpty(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function kernelExtra(fields: Extra): Extra {
  return { [ATIF_EXTRA_KEY]: fields };
}

function isCanonicalMessage(value: unknown): value is CanonicalMessage {
  if (!isRecord(value)) return false;
  return (
    typeof value.id === "string" &&
    ["system", "user", "assistant", "tool"].includes(value.role as string) &&
    Array.isArray(value.content) &&
    typeof value.createdAt === "string"
  );
}

function isArtifactRef(value: unknown): value is ArtifactRef {
  try {
    assertArtifactRef(value as ArtifactRef);
    return true;
  } catch {
    return false;
  }
}

/** Same wording as the provider encoders' `unencodable: "describe"`. */
function placeholder(block: ContentBlock): string {
  const label =
    block.type === "provider"
      ? `provider block ${block.provider}/${block.providerType}`
      : `${block.type} block`;
  const ref =
    block.type === "image" || block.type === "file"
      ? block.artifact
      : block.type === "provider"
        ? block.rawArtifact
        : undefined;
  return ref === undefined
    ? `[unencodable ${label}]`
    : `[unencodable ${label}: ${ref.uri}]`;
}

const MALFORMED_BLOCK = "[unencodable malformed block]";

/**
 * projectContext() tolerates a content entry that is not a block, so the
 * export must too. Such an entry becomes a named text placeholder.
 */
function safeBlocks(content: unknown): ContentBlock[] {
  if (!Array.isArray(content)) return [];
  return content.map((block): ContentBlock =>
    isRecord(block) && typeof block.type === "string"
      ? (block as unknown as ContentBlock)
      : { type: "text", text: MALFORMED_BLOCK },
  );
}

interface Converted {
  content: AtifContent;
  artifacts: ArtifactRef[];
}

/**
 * Text stays text. An image or audio artifact becomes a media part whose
 * `path` locates the bytes; every other block ATIF has no part for becomes a
 * text placeholder that names it, so nothing disappears without a trace.
 */
function convertContent(
  content: unknown,
  artifactPath: (artifact: ArtifactRef) => string,
): Converted {
  const parts: AtifContentPart[] = [];
  const artifacts: ArtifactRef[] = [];
  for (const block of safeBlocks(content)) {
    if (block.type === "text" && typeof block.text === "string") {
      parts.push({ type: "text", text: block.text });
      continue;
    }
    if (
      (block.type === "image" || block.type === "file") &&
      isArtifactRef(block.artifact)
    ) {
      artifacts.push(block.artifact);
      const media =
        block.type === "image" && ATIF_IMAGE_TYPES.has(block.artifact.mediaType)
          ? "image"
          : block.type === "file" &&
              ATIF_AUDIO_TYPES.has(block.artifact.mediaType)
            ? "audio"
            : null;
      if (media !== null) {
        const path = artifactPath(block.artifact);
        if (!nonEmpty(path)) {
          throw new TypeError("artifactPath must return a non-empty string");
        }
        parts.push({
          type: media,
          source: { media_type: block.artifact.mediaType, path },
        });
        continue;
      }
    }
    parts.push({ type: "text", text: placeholder(block) });
  }
  if (parts.every((part) => part.type === "text")) {
    return {
      content: parts
        .map((part) => (part as { type: "text"; text: string }).text)
        .join("\n"),
      artifacts,
    };
  }
  return { content: parts, artifacts };
}

interface StepDraft {
  step: Omit<AtifStep, "step_id">;
  /** Journal sequence of the event that produced the step; 0 before it. */
  anchor: number;
}

/** Where the current result of one tool call sits in the trajectory. */
interface ResultSlot {
  results: AtifObservationResult[];
  index: number;
  /** Whether the result came from inherited (copied) context. */
  copied: boolean;
  /** Whether it sits in the step of its call, under `source_call_id`. */
  attached: boolean;
}

interface Origin {
  timestamp?: string;
  eventId?: string;
  eventType?: string;
  turnId?: string | null;
  messageId: string;
  copied: boolean;
  sequence: number;
}

function sum(values: number[]): number {
  return values.reduce((total, value) => total + value, 0);
}

function finite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/** Per-step metrics from the model calls that produced the step. */
function stepMetrics(calls: ModelTelemetry[]): AtifMetrics {
  const usages = calls.map((call) => record(call.usage));
  const breakdowns = calls.map((call) => telemetryCacheUsage(call));
  const defined = (key: string): number[] =>
    usages.map((usage) => usage[key]).filter(finite);
  const metrics: AtifMetrics = {};
  const extra: Extra = {};

  // ATIF prompt_tokens is the whole prompt, cached tokens included. Providers
  // disagree on what their input count contains, so it is exported only when
  // the accounting of every call is known.
  if (breakdowns.every((breakdown) => breakdown !== null)) {
    metrics.prompt_tokens = sum(
      breakdowns.map((breakdown) => breakdown!.totalInputTokens),
    );
  } else {
    extra.reported_input_tokens = sum(defined("inputTokens"));
  }
  const output = defined("outputTokens");
  if (output.length === calls.length) metrics.completion_tokens = sum(output);
  // cached_tokens is defined as a subset of prompt_tokens, so it is only
  // meaningful beside one.
  const cached = defined("cacheReadTokens");
  if (cached.length > 0) {
    if (metrics.prompt_tokens === undefined) {
      extra.reported_cache_read_tokens = sum(cached);
    } else {
      metrics.cached_tokens = sum(cached);
    }
  }
  const costs = calls.map((call) => call.costUsd).filter(finite);
  if (costs.length > 0) metrics.cost_usd = sum(costs);

  const written = defined("cacheWriteTokens");
  if (written.length > 0) extra.cache_creation_input_tokens = sum(written);
  const byTtl: Record<string, number> = {};
  for (const usage of usages) {
    if (!Array.isArray(usage.cacheWrites)) continue;
    for (const candidate of usage.cacheWrites) {
      const detail = record(candidate);
      if (typeof detail.ttl !== "string" || !finite(detail.tokens)) continue;
      byTtl[detail.ttl] =
        (Object.hasOwn(byTtl, detail.ttl) ? byTtl[detail.ttl]! : 0) +
        detail.tokens;
    }
  }
  if (Object.keys(byTtl).length > 0) extra.cache_creation_by_ttl = byTtl;
  const reasoning = defined("reasoningTokens");
  if (reasoning.length > 0) extra.reasoning_tokens = sum(reasoning);
  const latencies = calls.map((call) => call.latencyMs).filter(finite);
  if (latencies.length === calls.length) extra.latency_ms = sum(latencies);
  const last = calls.at(-1)!;
  if (typeof last.stopReason === "string") extra.stop_reason = last.stopReason;
  if (typeof last.requestId === "string") extra.request_id = last.requestId;

  if (Object.keys(extra).length > 0) metrics.extra = extra;
  return metrics;
}

function validCompaction(
  sessionId: string,
  events: JournalEvent[],
  index: number,
): {
  boundarySequence: number;
  summary: CanonicalMessage;
  scope: string;
} | null {
  const data = record(events[index]!.data);
  if (
    typeof data.summarizesThroughEventId !== "string" ||
    !isCanonicalMessage(data.summary) ||
    !Array.isArray(data.evidenceRefs) ||
    (data.scope !== "local" && data.scope !== "including_inherited") ||
    !Number.isSafeInteger(data.projectorVersion) ||
    (data.projectorVersion as number) < 1
  ) {
    return null;
  }
  const boundary = events.findIndex(
    (event) => event.id === data.summarizesThroughEventId,
  );
  if (
    boundary < 0 ||
    boundary >= index ||
    compactionBoundaryError(
      sessionId,
      events,
      data.summarizesThroughEventId,
    ) !== null
  ) {
    return null;
  }
  return {
    boundarySequence: events[boundary]!.sequence,
    summary: data.summary,
    scope: data.scope,
  };
}

/**
 * Converts one session into an ATIF trajectory. Pure and deterministic: the
 * same journal, config, and references always produce the same document.
 * Optional ATIF fields the journal cannot support are omitted, never
 * estimated. Events with no ATIF form are counted under
 * `extra.harness_kernel.omitted_events` instead of vanishing.
 */
export function toAtifTrajectory(input: AtifExportInput): AtifTrajectory {
  const { session, events, config } = input;
  validateChain(session.id, events);
  if (config.id !== session.configId) {
    throw new Error(
      `config ${config.id} is not the config of session ${session.id}`,
    );
  }
  const artifactPath =
    input.artifactPath ?? ((artifact: ArtifactRef) => artifact.uri);

  const children = new Map<string, AtifChildReference>();
  const embedded: AtifTrajectory[] = [];
  const embeddedIds = new Set<string>();
  for (const child of input.children ?? []) {
    if (!nonEmpty(child.sessionId)) {
      throw new TypeError("child reference sessionId must not be empty");
    }
    if (children.has(child.sessionId)) {
      throw new TypeError(`duplicate child reference: ${child.sessionId}`);
    }
    if (child.trajectory === undefined && !nonEmpty(child.trajectoryPath)) {
      throw new TypeError(
        `child reference ${child.sessionId} needs a trajectory or a trajectoryPath`,
      );
    }
    if (child.trajectory !== undefined) {
      const id = child.trajectory.trajectory_id;
      if (!nonEmpty(id)) {
        throw new TypeError(
          `embedded trajectory for ${child.sessionId} requires a trajectory_id`,
        );
      }
      if (embeddedIds.has(id)) {
        throw new TypeError(`duplicate embedded trajectory_id: ${id}`);
      }
      embeddedIds.add(id);
      embedded.push(child.trajectory);
    }
    children.set(child.sessionId, child);
  }
  const linked = new Set<string>();
  const childRef = (
    childSessionId: string,
    extra?: Extra,
  ): AtifSubagentTrajectoryRef[] | undefined => {
    const child = children.get(childSessionId);
    if (child === undefined) return undefined;
    linked.add(childSessionId);
    return [
      {
        ...(child.trajectory === undefined
          ? {}
          : { trajectory_id: child.trajectory.trajectory_id! }),
        ...(nonEmpty(child.trajectoryPath)
          ? { trajectory_path: child.trajectoryPath }
          : {}),
        session_id: childSessionId,
        ...(extra === undefined ? {} : { extra: kernelExtra(extra) }),
      },
    ];
  };

  let agentIdentity = input.agent;
  const completedChildren = new Set<string>();
  for (const event of events) {
    const data = record(event.data);
    if (
      agentIdentity === undefined &&
      event.type === EVENT_TYPES.environmentRecorded
    ) {
      const harness = record(record(data.environment).harness);
      if (nonEmpty(harness.name) && nonEmpty(harness.version)) {
        agentIdentity = { name: harness.name, version: harness.version };
      }
    }
    if (event.type === EVENT_TYPES.childCompleted) {
      const childSessionId = record(data.result).childSessionId;
      if (nonEmpty(childSessionId)) completedChildren.add(childSessionId);
    }
  }
  if (
    agentIdentity === undefined ||
    !nonEmpty(agentIdentity.name) ||
    !nonEmpty(agentIdentity.version)
  ) {
    throw new TypeError(
      "ATIF requires an agent name and version: pass `agent`, or record an environment.recorded event with a harness",
    );
  }

  const drafts: StepDraft[] = [];
  const callSteps = new Map<string, StepDraft>();
  const resultSlots = new Map<string, ResultSlot>();
  const supersededCompactions: Extra[] = [];
  const pendingCalls = new Map<string, ModelTelemetry[]>();
  const omitted: Record<string, number> = {};
  const runOutcomes: unknown[] = [];
  const omit = (type: string): void => {
    omitted[type] = (Object.hasOwn(omitted, type) ? omitted[type]! : 0) + 1;
  };

  const origin = (fields: Origin): Extra => ({
    ...(fields.eventId === undefined
      ? { message_id: fields.messageId }
      : { event_id: fields.eventId }),
    ...(fields.eventType === undefined ||
    fields.eventType === EVENT_TYPES.messageAppended
      ? {}
      : { event_type: fields.eventType }),
    ...(nonEmpty(fields.turnId) ? { turn_id: fields.turnId } : {}),
  });

  const push = (
    step: Omit<AtifStep, "step_id">,
    from: Origin,
    extra: Extra,
  ): StepDraft => {
    const draft: StepDraft = {
      step: {
        ...(from.timestamp === undefined ? {} : { timestamp: from.timestamp }),
        ...step,
        extra: kernelExtra({ ...origin(from), ...extra }),
        ...(from.copied ? { is_copied_context: true } : {}),
      },
      anchor: from.sequence,
    };
    drafts.push(draft);
    return draft;
  };

  const attachResult = (
    block: Extract<ContentBlock, { type: "tool_result" }>,
    message: CanonicalMessage,
    from: Origin,
  ): void => {
    const converted = convertContent(block.content, artifactPath);
    const metadata = record(message.metadata);
    const fields: Extra = {
      ...origin(from),
      is_error: block.isError,
      ...(typeof metadata.status === "string"
        ? { status: metadata.status }
        : {}),
      ...(typeof metadata.invocationId === "string"
        ? { invocation_id: metadata.invocationId }
        : {}),
      ...(converted.artifacts.length === 0
        ? {}
        : { artifacts: converted.artifacts }),
    };
    const attachedResult: AtifObservationResult = {
      source_call_id: block.toolCallId,
      content: converted.content,
      extra: kernelExtra(fields),
    };
    // Without source_call_id the call is named under `extra` instead.
    const standaloneResult: AtifObservationResult = {
      content: converted.content,
      extra: kernelExtra({ ...fields, tool_call_id: block.toolCallId }),
    };

    // A reconciled action records a second result for the same call. As in
    // the projected context, the latest one stands. An inherited result is
    // never overwritten by one of this session's own.
    const prior = resultSlots.get(block.toolCallId);
    if (prior !== undefined && prior.copied === from.copied) {
      prior.results[prior.index] = prior.attached
        ? attachedResult
        : standaloneResult;
      return;
    }

    // source_call_id must name a tool call of the same step. A result can
    // join its call's step unless the call is absent from the trajectory, or
    // the call is inherited context and the result is this session's own:
    // copied steps are filtered out by consumers, and the result is new work.
    const owner = callSteps.get(block.toolCallId);
    if (
      owner !== undefined &&
      (owner.step.is_copied_context === true) === from.copied
    ) {
      const results = (owner.step.observation ??= { results: [] }).results;
      results.push(attachedResult);
      resultSlots.set(block.toolCallId, {
        results,
        index: results.length - 1,
        copied: from.copied,
        attached: true,
      });
      return;
    }
    const results = [standaloneResult];
    push(
      { source: "system", message: "", observation: { results } },
      from,
      owner === undefined ? {} : { answers_copied_tool_call: true },
    );
    resultSlots.set(block.toolCallId, {
      results,
      index: 0,
      copied: from.copied,
      attached: false,
    });
  };

  const addMessage = (message: CanonicalMessage, from: Origin): void => {
    const content = safeBlocks(message.content);
    if (message.role === "assistant") {
      const reasoning = content.filter((block) => block.type === "reasoning");
      const calls = content.filter((block) => block.type === "tool_call");
      const converted = convertContent(
        content.filter(
          (block) => block.type !== "reasoning" && block.type !== "tool_call",
        ),
        artifactPath,
      );
      const reasoningText = reasoning
        .map((block) => block.text)
        .filter(nonEmpty)
        .join("\n");
      const opaque = reasoning.filter((block) => !nonEmpty(block.text)).length;
      const telemetry = nonEmpty(from.turnId)
        ? (pendingCalls.get(from.turnId) ?? [])
        : [];
      if (nonEmpty(from.turnId)) pendingCalls.delete(from.turnId);
      const model = telemetry.at(-1);
      const modelName = model?.servedModel ?? model?.model;
      const draft = push(
        {
          source: "agent",
          ...(nonEmpty(modelName) ? { model_name: modelName } : {}),
          message: converted.content,
          ...(reasoningText.length === 0
            ? {}
            : { reasoning_content: reasoningText }),
          ...(calls.length === 0
            ? {}
            : {
                tool_calls: calls.map((call): AtifToolCall => {
                  const callExtra: Extra = {
                    ...(isRecord(call.input) ? {} : { input: call.input }),
                    ...(call.inputParseError === undefined
                      ? {}
                      : { input_parse_error: call.inputParseError }),
                  };
                  return {
                    tool_call_id: call.id,
                    function_name: call.name,
                    arguments: isRecord(call.input) ? call.input : {},
                    ...(Object.keys(callExtra).length === 0
                      ? {}
                      : { extra: kernelExtra(callExtra) }),
                  };
                }),
              }),
          ...(telemetry.length === 0
            ? {}
            : {
                metrics: stepMetrics(telemetry),
                llm_call_count: telemetry.length,
              }),
        },
        from,
        {
          ...(opaque === 0 ? {} : { opaque_reasoning_blocks: opaque }),
          ...(converted.artifacts.length === 0
            ? {}
            : { artifacts: converted.artifacts }),
        },
      );
      for (const call of calls) {
        callSteps.set(call.id, draft);
        // A call id is reused by some providers from turn to turn. A result
        // slot filled for an earlier call with this id belongs to that call;
        // the next result is this call's, not a replacement for the old one.
        resultSlots.delete(call.id);
      }
      return;
    }

    const rest: ContentBlock[] = [];
    for (const block of content) {
      if (
        block.type === "tool_result" &&
        (message.role === "tool" || message.role === "user")
      ) {
        attachResult(block, message, from);
      } else {
        rest.push(block);
      }
    }
    if (rest.length === 0) return;
    const converted = convertContent(rest, artifactPath);
    const artifacts =
      converted.artifacts.length === 0
        ? {}
        : { artifacts: converted.artifacts };
    if (message.role === "tool") {
      // Tool-role content that is not a tool result has no call to answer.
      push(
        {
          source: "system",
          message: "",
          observation: { results: [{ content: converted.content }] },
        },
        from,
        artifacts,
      );
      return;
    }
    push(
      {
        source: message.role === "system" ? "system" : "user",
        message: converted.content,
      },
      from,
      artifacts,
    );
  };

  if (nonEmpty(config.systemPrompt)) {
    drafts.push({
      step: {
        source: "system",
        message: config.systemPrompt,
        extra: kernelExtra({ config_id: config.id }),
      },
      anchor: 0,
    });
  }
  for (const message of input.inherited ?? []) {
    if (!isCanonicalMessage(message)) {
      throw new TypeError("inherited context must be canonical messages");
    }
    addMessage(message, {
      timestamp: message.createdAt,
      messageId: message.id,
      copied: true,
      sequence: 0,
    });
  }

  // projectContext() applies the compaction journaled last. When a later
  // compaction summarizes through an EARLIER event than a previous one, its
  // step lands before the previous one's, and a consumer applying "replace"
  // boundaries in step order would end on the wrong summary. Such an
  // overridden compaction gets no step.
  const compactions = new Map<
    number,
    NonNullable<ReturnType<typeof validCompaction>>
  >();
  events.forEach((event, index) => {
    if (event.type !== EVENT_TYPES.contextCompacted) return;
    const compaction = validCompaction(session.id, events, index);
    if (compaction !== null) compactions.set(index, compaction);
  });
  const overriddenBy = (index: number): JournalEvent | undefined => {
    const boundary = compactions.get(index)!.boundarySequence;
    for (const [later, compaction] of compactions) {
      if (later > index && compaction.boundarySequence < boundary) {
        return events[later]!;
      }
    }
    return undefined;
  };

  events.forEach((event, index) => {
    const data = record(event.data);
    const from = (message: CanonicalMessage): Origin => ({
      timestamp: event.timestamp,
      eventId: event.id,
      eventType: event.type,
      turnId: event.turnId,
      messageId: message.id,
      copied: false,
      sequence: event.sequence,
    });

    if (event.type === EVENT_TYPES.modelCallCompleted) {
      if (isRecord(data.telemetry) && nonEmpty(event.turnId)) {
        const calls = pendingCalls.get(event.turnId) ?? [];
        calls.push(data.telemetry as unknown as ModelTelemetry);
        pendingCalls.set(event.turnId, calls);
      } else {
        omit(event.type);
      }
      return;
    }
    if (event.type === EVENT_TYPES.runCompleted) {
      if (Object.hasOwn(data, "outcome")) runOutcomes.push(data.outcome);
      else omit(event.type);
      return;
    }
    if (event.type === EVENT_TYPES.contextCompacted) {
      const compaction = compactions.get(index);
      if (compaction === undefined) {
        // projectContext() ignores it too: it never changed the context.
        omit(event.type);
        return;
      }
      const override = overriddenBy(index);
      if (override !== undefined) {
        supersededCompactions.push({
          event_id: event.id,
          recorded_at: event.timestamp,
          summarizes_through_event_id: data.summarizesThroughEventId,
          scope: compaction.scope,
          superseded_by_event_id: override.id,
          summary: convertContent(compaction.summary.content, artifactPath)
            .content,
        });
        return;
      }
      // ATIF's "replace" boundary means: after this step, the context is the
      // summary plus later steps. The kernel summarizes through an earlier
      // event and keeps what follows it, so the step belongs directly after
      // the step of that event, not at the compaction's own position.
      let position = drafts.length;
      while (
        position > 0 &&
        drafts[position - 1]!.anchor > compaction.boundarySequence
      ) {
        position -= 1;
      }
      const displaced = position < drafts.length;
      const converted = convertContent(
        compaction.summary.content,
        artifactPath,
      );
      drafts.splice(position, 0, {
        step: {
          // Out of journal order, the step keeps its time under `extra` so
          // step timestamps still read forward.
          ...(displaced ? {} : { timestamp: event.timestamp }),
          source: "system",
          message: "",
          observation: { results: [{ content: converted.content }] },
          extra: {
            context_management: { type: "compaction", boundary: "replace" },
            ...kernelExtra({
              event_id: event.id,
              event_type: event.type,
              recorded_at: event.timestamp,
              summarizes_through_event_id: data.summarizesThroughEventId,
              scope: compaction.scope,
              ...(converted.artifacts.length === 0
                ? {}
                : { artifacts: converted.artifacts }),
            }),
          },
        },
        anchor: compaction.boundarySequence,
      });
      return;
    }
    if (event.type === EVENT_TYPES.childStarted) {
      const childSessionId = data.childSessionId;
      if (!nonEmpty(childSessionId) || completedChildren.has(childSessionId)) {
        // The completion step carries the link and the child's ID.
        omit(event.type);
        return;
      }
      // A child that has not reported back keeps its ID, and its reference
      // when the caller supplied one.
      const ref = childRef(childSessionId);
      drafts.push({
        step: {
          timestamp: event.timestamp,
          source: "system",
          message: "",
          ...(ref === undefined
            ? {}
            : { observation: { results: [{ subagent_trajectory_ref: ref }] } }),
          extra: kernelExtra({
            event_id: event.id,
            event_type: event.type,
            child_session_id: childSessionId,
            ...(nonEmpty(data.forkEventId)
              ? { fork_event_id: data.forkEventId }
              : {}),
            ...(nonEmpty(data.purpose) ? { purpose: data.purpose } : {}),
          }),
        },
        anchor: event.sequence,
      });
      return;
    }

    const message = event.affectsContext ? data.message : undefined;
    if (!isCanonicalMessage(message)) {
      omit(event.type);
      return;
    }
    if (event.type === EVENT_TYPES.childCompleted) {
      const result = record(data.result);
      const childSessionId = result.childSessionId;
      const converted = convertContent(message.content, artifactPath);
      const outcome: Extra = {
        ...(typeof result.status === "string" ? { status: result.status } : {}),
        ...(typeof result.noneFound === "boolean"
          ? { none_found: result.noneFound }
          : {}),
        ...(finite(result.confidence) ? { confidence: result.confidence } : {}),
      };
      const ref = nonEmpty(childSessionId)
        ? childRef(childSessionId, outcome)
        : undefined;
      push(
        {
          source: "system",
          message: "",
          observation: {
            results: [
              {
                content: converted.content,
                ...(ref === undefined ? {} : { subagent_trajectory_ref: ref }),
              },
            ],
          },
        },
        from(message),
        {
          ...(nonEmpty(childSessionId)
            ? { child_session_id: childSessionId }
            : {}),
          ...outcome,
        },
      );
      return;
    }
    addMessage(message, from(message));
  });

  for (const calls of pendingCalls.values()) {
    // Model calls with no journaled assistant message: failed, or interrupted.
    for (let index = 0; index < calls.length; index += 1) {
      omit(EVENT_TYPES.modelCallCompleted);
    }
  }

  const unlinked: Extra[] = [];
  for (const child of children.values()) {
    if (child.toolCallId !== undefined && !linked.has(child.sessionId)) {
      const slot = resultSlots.get(child.toolCallId);
      const owner = callSteps.get(child.toolCallId);
      if (slot !== undefined) {
        slot.results[slot.index]!.subagent_trajectory_ref = childRef(
          child.sessionId,
        )!;
      } else if (owner !== undefined && owner.step.is_copied_context !== true) {
        (owner.step.observation ??= { results: [] }).results.push({
          source_call_id: child.toolCallId,
          subagent_trajectory_ref: childRef(child.sessionId)!,
        });
      }
    }
    if (!linked.has(child.sessionId)) {
      unlinked.push({
        session_id: child.sessionId,
        ...(child.trajectory === undefined
          ? {}
          : { trajectory_id: child.trajectory.trajectory_id! }),
        ...(nonEmpty(child.trajectoryPath)
          ? { trajectory_path: child.trajectoryPath }
          : {}),
      });
    }
  }

  if (drafts.length === 0) {
    throw new Error(
      `ATIF requires at least one step: session ${session.id} has no system prompt and no context-visible message`,
    );
  }
  const steps = drafts.map((draft, index): AtifStep => ({
    step_id: index + 1,
    ...draft.step,
  }));

  const measured = steps
    .map((step) => step.metrics)
    .filter((metrics): metrics is AtifMetrics => metrics !== undefined);
  const total = (
    key: keyof AtifMetrics,
    every: boolean,
  ): number | undefined => {
    const values = measured.map((metrics) => metrics[key]).filter(finite);
    if (values.length === 0) return undefined;
    if (every && values.length !== measured.length) return undefined;
    return sum(values);
  };
  const totalExtra = (key: string): number | undefined => {
    const values = measured
      .map((metrics) => record(metrics.extra)[key])
      .filter(finite);
    return values.length === 0 ? undefined : sum(values);
  };
  const promptTokens = total("prompt_tokens", true);
  const completionTokens = total("completion_tokens", true);
  const cachedTokens =
    promptTokens === undefined ? undefined : total("cached_tokens", false);
  const costUsd = total("cost_usd", true);
  const cacheCreation = totalExtra("cache_creation_input_tokens");
  const reasoningTokens = totalExtra("reasoning_tokens");
  const finalExtra: Extra = {
    ...(cacheCreation === undefined
      ? {}
      : { total_cache_creation_input_tokens: cacheCreation }),
    ...(reasoningTokens === undefined
      ? {}
      : { total_reasoning_tokens: reasoningTokens }),
  };

  const head = events.at(-1);
  const trajectory: AtifTrajectory = {
    schema_version: ATIF_SCHEMA_VERSION,
    session_id: session.id,
    trajectory_id: session.id,
    agent: {
      name: agentIdentity.name,
      version: agentIdentity.version,
      model_name: config.provider.model,
      tool_definitions: toOpenAIChatTools(config.tools),
      extra: kernelExtra({
        config_id: config.id,
        config_version: config.version,
        provider: config.provider.provider,
        ...(config.provider.endpoint === undefined
          ? {}
          : { endpoint: config.provider.endpoint }),
        ...(config.maxOutputTokens === undefined
          ? {}
          : { max_output_tokens: config.maxOutputTokens }),
        ...(config.temperature === undefined
          ? {}
          : { temperature: config.temperature }),
      }),
    },
    steps,
    ...(input.notes === undefined ? {} : { notes: input.notes }),
    final_metrics: {
      ...(promptTokens === undefined
        ? {}
        : { total_prompt_tokens: promptTokens }),
      ...(completionTokens === undefined
        ? {}
        : { total_completion_tokens: completionTokens }),
      ...(cachedTokens === undefined
        ? {}
        : { total_cached_tokens: cachedTokens }),
      ...(costUsd === undefined ? {} : { total_cost_usd: costUsd }),
      total_steps: steps.length,
      ...(Object.keys(finalExtra).length === 0 ? {} : { extra: finalExtra }),
    },
    extra: kernelExtra({
      session: {
        id: session.id,
        config_id: session.configId,
        created_at: session.createdAt,
        ...(session.parentSessionId === undefined
          ? {}
          : { parent_session_id: session.parentSessionId }),
        ...(session.forkEventId === undefined
          ? {}
          : { fork_event_id: session.forkEventId }),
        ...(session.purpose === undefined ? {} : { purpose: session.purpose }),
      },
      journal: {
        events: events.length,
        through_event_id: head?.id ?? null,
      },
      ...(runOutcomes.length === 0 ? {} : { run_outcomes: runOutcomes }),
      ...(supersededCompactions.length === 0
        ? {}
        : { superseded_compactions: supersededCompactions }),
      ...(Object.keys(omitted).length === 0 ? {} : { omitted_events: omitted }),
      ...(unlinked.length === 0 ? {} : { unlinked_child_sessions: unlinked }),
    }),
    ...(embedded.length === 0 ? {} : { subagent_trajectories: embedded }),
  };
  assertJsonSerializable(trajectory);
  return trajectory;
}
