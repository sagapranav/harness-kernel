import { assertArtifactRef, type ArtifactStore } from "./artifacts.js";
import { assertJsonSerializable } from "./json.js";
import { defaultRuntime, type RuntimeServices } from "./runtime.js";
import type {
  ArtifactRef,
  CacheWriteDetail,
  CanonicalMessage,
  ContentBlock,
  ImageBlock,
  Metadata,
  ModelStopReason,
  ModelStreamEvent,
  NormalizedModelResponse,
  ProviderBlock,
  ReasoningDetail,
  TokenUsage,
  ToolDefinition,
} from "./protocol.js";

type UnknownRecord = Record<string, unknown>;

export interface NormalizeProviderOptions {
  model: string;
  latencyMs?: number;
  requestId?: string;
  preserveUnknownBlocks?: boolean;
  /**
   * Keep, on each content block, the provider's own block it was made from
   * (`providerMetadata.raw`). Default true. The encoders use that copy to
   * send a block back to its own provider as it came.
   *
   * With `false`, reasoning from `fromAnthropicMessage()` and
   * `fromOpenAIResponse()` can no longer be sent back to its provider.
   * `toAnthropicInput()` and `toOpenAIInput()` rebuild a thinking block or
   * a reasoning item from this copy, or from the block's `details`, which
   * only `fromOpenAIChatCompletion()` fills; they do not rebuild one from
   * the canonical `text` and `signature`. Without the copy they leave the
   * reasoning block out, with no error and no placeholder. Anthropic
   * expects the thinking blocks of a tool-use turn back with the tool
   * results when extended thinking is on, so such a request may be refused.
   * Reasoning from Chat Completions is carried in `details` and is not
   * affected. Set `false` only for transcripts that are not sent back to a
   * model that reasons.
   */
  preserveProviderMetadata?: boolean;
  /** Prefer this over inline raw responses when an ArtifactStore is available. */
  rawArtifact?: ArtifactRef;
  /** Defaults to true when `rawArtifact` is absent. */
  preserveRawResponse?: boolean;
  /** Host identity/time services for generated canonical IDs and timestamps. */
  runtime?: RuntimeServices;
}

export interface ProviderEncodeOptions {
  /**
   * How to handle canonical content the target provider cannot express.
   * The default rejects the encode so provider input is never weakened
   * implicitly; `"describe"` replaces each such block with a deterministic
   * text placeholder naming the block type and any artifact reference it
   * carried — an explicit downgrade, never a silent omission. Structural
   * errors (malformed messages, wrong roles) always throw.
   */
  unencodable?: "throw" | "describe";
  /**
   * OpenAI image fidelity, set as the `detail` field on encoded images
   * (Chat Completions and Responses only; Anthropic has no equivalent).
   * `"low"` sends a fixed low-resolution image — far fewer input tokens,
   * useful when exact detail is not needed. Omit to use the provider default
   * (`auto`). Has no effect on models that do not accept images.
   */
  imageDetail?: "auto" | "low" | "high";
  /**
   * What to do with a tool call whose `inputParseError` is set: one whose
   * arguments did not parse, usually because the output was cut off inside
   * the call. The default, `"throw"`, rejects the encode. `"encode"` sends
   * the call with the `input` it was journaled with, which the kernel's
   * normalizers set to `{ raw: "<the unparsed text>" }`, so the provider
   * sees a well-formed call and the tool result that answers it. Use it
   * with the loop's `recoverMalformedToolCalls`, which journals such calls
   * and gives each an error result.
   *
   * `"encode"` sends the whole unparsed text, as `{ raw }`, with every
   * later request for as long as the message is in the context: a call cut
   * off after thousands of tokens of arguments costs those tokens again on
   * each turn. The encoders do not shorten it. A host that wants it smaller
   * rewrites the call's `input` in the messages it passes to the encoder
   * (a truncated `raw`, or `{}`), leaving the journal as it is.
   */
  malformedToolCalls?: "throw" | "encode";
}

type UnencodableMode = NonNullable<ProviderEncodeOptions["unencodable"]>;

/**
 * Lifetime of one cache breakpoint. `"short"` is the provider default (five
 * minutes on Anthropic); `"long"` requests the one-hour lifetime (`"1h"`).
 */
export type CacheTtl = "short" | "long";

/**
 * Where to place prompt-cache breakpoints, in the order providers build the
 * cached prefix: tools, then system, then messages. Pass the same object to
 * the tool encoder and the message encoder of one request so each can check
 * the whole plan. A longer lifetime may not follow a shorter one.
 */
export interface CacheHints {
  /** Breakpoint on the last tool definition; caches every tool. */
  tools?: CacheTtl;
  /** Breakpoint at the end of the system prompt. */
  system?: CacheTtl;
  /**
   * Moving breakpoint on the last cacheable block of the message list, so
   * each request reads the prefix the previous one wrote.
   */
  tail?: CacheTtl;
}

/** The `cache_control` wire value shared by Anthropic and OpenRouter. */
export interface CacheControl {
  type: "ephemeral";
  ttl?: "1h";
}

export interface AnthropicEncodeOptions extends ProviderEncodeOptions {
  cache?: CacheHints;
}

/**
 * What `toOpenAIChatInput()` does with an image inside a tool result. A Chat
 * Completions tool message carries text only.
 *
 * - `"reject"` (default): the image is unencodable there. The encode throws,
 *   or under `unencodable: "describe"` leaves a placeholder.
 * - `"relay"`: the tool message keeps its text, with a numbered marker where
 *   each image stood, and the images are attached to one `user` message
 *   placed after the last tool message of that turn, each under a label
 *   naming its number and tool call.
 */
export type ToolResultImageMode = "reject" | "relay";

export interface OpenAIChatEncodeOptions extends ProviderEncodeOptions {
  cache?: CacheHints;
  /** See `ToolResultImageMode`. Omitted means `"reject"`. */
  toolResultImages?: ToolResultImageMode;
}

export interface ToolEncodeOptions {
  cache?: CacheHints;
}

/** Anthropic accepts at most this many `cache_control` breakpoints a request. */
export const MAX_CACHE_BREAKPOINTS = 4;

const CACHE_POSITIONS = ["tools", "system", "tail"] as const;

/**
 * The `cache_control` value for a lifetime. Hosts can also set it at the top
 * level of a request body to ask Anthropic or OpenRouter for automatic
 * caching, which the message encoders cannot do for them.
 */
export function cacheControl(ttl: CacheTtl): CacheControl {
  if (ttl !== "short" && ttl !== "long") {
    throw new TypeError('cache ttl must be "short" or "long"');
  }
  return ttl === "long"
    ? { type: "ephemeral", ttl: "1h" }
    : { type: "ephemeral" };
}

function cacheHints(options: { cache?: CacheHints }): CacheHints | null {
  const hints = options.cache;
  if (hints === undefined) return null;
  if (typeof hints !== "object" || hints === null || Array.isArray(hints)) {
    throw new TypeError("cache must be an object of breakpoint hints");
  }
  for (const key of Object.keys(hints)) {
    if (!(CACHE_POSITIONS as readonly string[]).includes(key)) {
      throw new TypeError(`unknown cache hint: ${key}`);
    }
  }
  let short: string | undefined;
  for (const position of CACHE_POSITIONS) {
    const ttl = hints[position];
    if (ttl === undefined) continue;
    if (ttl !== "short" && ttl !== "long") {
      throw new TypeError(`cache.${position} must be "short" or "long"`);
    }
    if (ttl === "short") short ??= position;
    else if (short !== undefined) {
      throw new TypeError(
        `cache.${position} cannot be "long" after a "short" cache.${short}: longer lifetimes must come first (tools, system, tail)`,
      );
    }
  }
  return hints;
}

function sameCacheControl(existing: unknown, wanted: CacheControl): boolean {
  const current = record(existing);
  return (
    current.type === wanted.type &&
    current.ttl === wanted.ttl &&
    Object.keys(current).every((key) => key === "type" || key === "ttl")
  );
}

function imageDetail(
  options: ProviderEncodeOptions,
): "auto" | "low" | "high" | undefined {
  if (
    options.imageDetail !== undefined &&
    options.imageDetail !== "auto" &&
    options.imageDetail !== "low" &&
    options.imageDetail !== "high"
  ) {
    throw new TypeError('imageDetail must be "auto", "low", or "high"');
  }
  return options.imageDetail;
}

export class ProviderEncodingError extends Error {
  constructor(
    readonly provider: string,
    readonly blockType: string,
    message?: string,
  ) {
    super(
      message ??
        `${provider} adapter cannot encode canonical ${blockType} block`,
    );
    this.name = "ProviderEncodingError";
  }
}

function record(value: unknown): UnknownRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as UnknownRecord)
    : {};
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function string(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function tokenCount(value: unknown): number {
  return Number.isSafeInteger(value) && (value as number) >= 0
    ? (value as number)
    : 0;
}

function assertNormalizationInput(
  raw: unknown,
  options: NormalizeProviderOptions,
): void {
  assertJsonSerializable(raw, "provider response");
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new TypeError("provider response must be a JSON object");
  }
  if (typeof options.model !== "string" || options.model.length === 0) {
    throw new TypeError("normalization model must be a non-empty string");
  }
  if (
    options.latencyMs !== undefined &&
    (typeof options.latencyMs !== "number" ||
      !Number.isFinite(options.latencyMs) ||
      options.latencyMs < 0)
  ) {
    throw new TypeError(
      "normalization latencyMs must be a non-negative finite number",
    );
  }
  if (
    options.requestId !== undefined &&
    typeof options.requestId !== "string"
  ) {
    throw new TypeError("normalization requestId must be a string");
  }
  for (const key of [
    "preserveUnknownBlocks",
    "preserveProviderMetadata",
    "preserveRawResponse",
  ] as const) {
    if (options[key] !== undefined && typeof options[key] !== "boolean") {
      throw new TypeError(`${key} must be a boolean`);
    }
  }
  if (options.rawArtifact !== undefined) assertArtifactRef(options.rawArtifact);
}

function providerMetadata(
  raw: unknown,
  options: NormalizeProviderOptions,
): Metadata | undefined {
  return options.preserveProviderMetadata === false ? undefined : { raw };
}

function withProviderMetadata<T extends object>(
  value: T,
  raw: unknown,
  options: NormalizeProviderOptions,
): T & { providerMetadata?: Metadata } {
  const metadata = providerMetadata(raw, options);
  return metadata === undefined
    ? value
    : { ...value, providerMetadata: metadata };
}

function parseArguments(value: unknown): { input: unknown; error?: string } {
  if (typeof value !== "string") return { input: value ?? {} };
  try {
    return { input: JSON.parse(value) as unknown };
  } catch (error) {
    return {
      input: { raw: value },
      error:
        error instanceof Error ? error.message : "invalid JSON tool arguments",
    };
  }
}

function stopReason(value: unknown): ModelStopReason {
  switch (value) {
    case "stop":
    case "end_turn":
    case "stop_sequence":
    case "completed":
      return "end";
    case "tool_calls":
    case "tool_use":
      return "tool_use";
    case "length":
    case "max_tokens":
    case "max_output_tokens":
    case "model_context_window_exceeded":
    case "incomplete":
      return "length";
    case "content_filter":
    case "refusal":
      return "content_filter";
    case "pause_turn":
      return "pause";
    case "cancelled":
      return "aborted";
    case "failed":
    case "error":
      return "error";
    default:
      return "unknown";
  }
}

function message(
  provider: string,
  content: ContentBlock[],
  runtime: RuntimeServices,
  id?: string,
): CanonicalMessage {
  return {
    id: id ?? runtime.createId("msg"),
    role: "assistant",
    content,
    createdAt: runtime.nowIso(),
    provider,
  };
}

function unknownBlock(
  provider: string,
  raw: unknown,
  preserve: boolean,
  placement: ProviderBlock["placement"],
): ContentBlock[] {
  if (!preserve) return [];
  return [
    {
      type: "provider",
      provider,
      providerType: string(record(raw).type) ?? "unknown",
      placement,
      raw,
    },
  ];
}

function providerSnapshot(
  provider: string,
  raw: unknown,
  options: NormalizeProviderOptions,
): NormalizedModelResponse["providerSnapshot"] {
  if (options.rawArtifact !== undefined) {
    return { provider, rawArtifact: options.rawArtifact };
  }
  if (options.preserveRawResponse === false) return undefined;
  return { provider, raw };
}

function compactProviderTelemetry(root: UnknownRecord): Metadata {
  return Object.fromEntries(
    [
      ["object", root.object],
      ["status", root.status],
      ["error", root.error],
      ["incompleteDetails", root.incomplete_details],
      ["previousResponseId", root.previous_response_id],
      ["serviceTier", root.service_tier],
      ["stopSequence", root.stop_sequence],
    ].filter((entry) => entry[1] !== undefined),
  );
}

function optionalString(key: string, value: string | undefined): UnknownRecord {
  return value === undefined ? {} : { [key]: value };
}

/** Normalizes an OpenAI Responses API response without depending on its SDK. */
export function fromOpenAIResponse(
  raw: unknown,
  options: NormalizeProviderOptions,
): NormalizedModelResponse {
  assertNormalizationInput(raw, options);
  const runtime = options.runtime ?? defaultRuntime;
  const root = record(raw);
  const content: ContentBlock[] = [];
  const preserve = options.preserveUnknownBlocks ?? true;
  let canonicalMessageId: string | undefined;
  let refused = false;

  for (const itemValue of list(root.output)) {
    const item = record(itemValue);
    switch (item.type) {
      case "message":
        canonicalMessageId ??= string(item.id);
        for (const partValue of list(item.content)) {
          const part = record(partValue);
          if (part.type === "output_text" && typeof part.text === "string") {
            content.push(
              withProviderMetadata(
                { type: "text", text: part.text },
                partValue,
                options,
              ),
            );
          } else if (
            part.type === "refusal" &&
            typeof part.refusal === "string"
          ) {
            refused = true;
            content.push(
              withProviderMetadata(
                { type: "text", text: part.refusal },
                partValue,
                options,
              ),
            );
          } else {
            content.push(
              ...unknownBlock("openai", partValue, preserve, "content"),
            );
          }
        }
        break;
      case "function_call": {
        const parsed = parseArguments(item.arguments);
        content.push(
          withProviderMetadata(
            {
              type: "tool_call",
              id:
                string(item.call_id) ??
                string(item.id) ??
                runtime.createId("call"),
              name: string(item.name) ?? "unknown_tool",
              input: parsed.input,
              ...(parsed.error === undefined
                ? {}
                : { inputParseError: parsed.error }),
            },
            itemValue,
            options,
          ),
        );
        break;
      }
      case "reasoning": {
        const summary = list(item.summary)
          .map((part) => string(record(part).text))
          .filter((part): part is string => part !== undefined)
          .join("\n");
        content.push(
          withProviderMetadata(
            {
              type: "reasoning",
              ...(summary.length === 0
                ? { redacted: true }
                : { text: summary }),
            },
            itemValue,
            options,
          ),
        );
        break;
      }
      default:
        content.push(...unknownBlock("openai", itemValue, preserve, "item"));
    }
  }

  const usage = record(root.usage);
  const inputDetails = record(usage.input_tokens_details);
  const outputDetails = record(usage.output_tokens_details);
  const incompleteReason = record(root.incomplete_details).reason;
  const normalizedStopReason: ModelStopReason = refused
    ? "content_filter"
    : content.some((block) => block.type === "tool_call")
      ? "tool_use"
      : root.status === "incomplete"
        ? stopReason(incompleteReason)
        : stopReason(root.status);
  const response: NormalizedModelResponse = {
    message: message(
      "openai",
      content,
      runtime,
      canonicalMessageId ?? string(root.id),
    ),
    telemetry: {
      provider: "openai",
      model: options.model,
      latencyMs: options.latencyMs ?? 0,
      stopReason: normalizedStopReason,
      usage: {
        inputTokens: tokenCount(usage.input_tokens),
        outputTokens: tokenCount(usage.output_tokens),
        cacheReadTokens: tokenCount(inputDetails.cached_tokens),
        cacheWriteTokens: tokenCount(inputDetails.cache_write_tokens),
        reasoningTokens: tokenCount(outputDetails.reasoning_tokens),
      },
      providerMetadata: compactProviderTelemetry(root),
      ...optionalString("servedModel", string(root.model)),
      ...optionalString("requestId", options.requestId ?? string(root.id)),
    },
  };
  const snapshot = providerSnapshot("openai", raw, options);
  return snapshot === undefined
    ? response
    : { ...response, providerSnapshot: snapshot };
}

/** Normalizes the older OpenAI-compatible Chat Completions response shape. */
export function fromOpenAIChatCompletion(
  raw: unknown,
  options: NormalizeProviderOptions,
): NormalizedModelResponse {
  assertNormalizationInput(raw, options);
  const runtime = options.runtime ?? defaultRuntime;
  const root = record(raw);
  const choice = record(list(root.choices)[0]);
  const source = record(choice.message);
  const content: ContentBlock[] = [];
  const preserve = options.preserveUnknownBlocks ?? true;
  let refused = false;

  // Empty-string content carries no semantics and would re-encode as an
  // empty text block some providers reject.
  if (typeof source.content === "string" && source.content.length > 0) {
    content.push({ type: "text", text: source.content });
  } else if (Array.isArray(source.content)) {
    for (const partValue of source.content) {
      const part = record(partValue);
      if (part.type === "text" && typeof part.text === "string") {
        content.push(
          withProviderMetadata(
            { type: "text", text: part.text },
            partValue,
            options,
          ),
        );
      } else {
        content.push(
          ...unknownBlock("openai-chat", partValue, preserve, "content"),
        );
      }
    }
  }
  if (typeof source.refusal === "string") {
    refused = true;
    content.push({ type: "text", text: source.refusal });
  }
  for (const callValue of list(source.tool_calls)) {
    const call = record(callValue);
    const fn = record(call.function);
    const parsed = parseArguments(fn.arguments);
    content.push(
      withProviderMetadata(
        {
          type: "tool_call",
          id: string(call.id) ?? runtime.createId("call"),
          name: string(fn.name) ?? "unknown_tool",
          input: parsed.input,
          ...(parsed.error === undefined
            ? {}
            : { inputParseError: parsed.error }),
        },
        callValue,
        options,
      ),
    );
  }
  // OpenRouter-style endpoints return opaque, must-echo reasoning fragments in
  // `reasoning_details` (with Anthropic signatures / OpenAI encrypted data) and
  // a plaintext `reasoning` string; DeepSeek-style endpoints use
  // `reasoning_content`. Preserve the details verbatim.
  const reasoningDetails = list(source.reasoning_details)
    .map((detail) => record(detail))
    .filter((detail) => Object.keys(detail).length > 0);
  const reasoningText =
    string(source.reasoning_content) ??
    string(source.reasoning) ??
    (reasoningDetails.length > 0
      ? reasoningDetails.map((detail) => string(detail.text) ?? "").join("")
      : undefined);
  const visibleReasoning =
    reasoningText !== undefined && reasoningText.length > 0;
  if (reasoningDetails.length > 0) {
    content.push({
      type: "reasoning",
      ...(visibleReasoning ? { text: reasoningText } : { redacted: true }),
      details: reasoningDetails as ReasoningDetail[],
    });
  } else if (visibleReasoning) {
    content.push({ type: "reasoning", text: reasoningText });
  }

  const usage = record(root.usage);
  const promptDetails = record(usage.prompt_tokens_details);
  const completionDetails = record(usage.completion_tokens_details);
  const response: NormalizedModelResponse = {
    message: message(
      "openai-chat",
      content,
      runtime,
      string(source.id) ?? string(root.id),
    ),
    telemetry: {
      provider: "openai-chat",
      model: options.model,
      latencyMs: options.latencyMs ?? 0,
      stopReason: refused ? "content_filter" : stopReason(choice.finish_reason),
      usage: {
        inputTokens: tokenCount(usage.prompt_tokens),
        outputTokens: tokenCount(usage.completion_tokens),
        cacheReadTokens: tokenCount(promptDetails.cached_tokens),
        cacheWriteTokens: tokenCount(promptDetails.cache_write_tokens),
        reasoningTokens: tokenCount(completionDetails.reasoning_tokens),
      },
      providerMetadata: {
        ...compactProviderTelemetry(root),
        // OpenRouter's breakdown of the cost (upstream inference cost and
        // the like), kept exactly as reported. `costUsd` stays `usage.cost`.
        ...(typeof usage.cost_details === "object" &&
        usage.cost_details !== null
          ? { costDetails: usage.cost_details }
          : {}),
      },
      // OpenRouter reports the request cost inside usage.
      ...(typeof usage.cost === "number" &&
      Number.isFinite(usage.cost) &&
      usage.cost >= 0
        ? { costUsd: usage.cost }
        : {}),
      ...optionalString("servedModel", string(root.model)),
      // An aggregator names the upstream that served the call at the top
      // level of the response (OpenRouter: `"provider": "Anthropic"`).
      ...(typeof root.provider === "string" && root.provider.length > 0
        ? { upstreamProvider: root.provider }
        : {}),
      ...optionalString("requestId", options.requestId ?? string(root.id)),
    },
  };
  const snapshot = providerSnapshot("openai-chat", raw, options);
  return snapshot === undefined
    ? response
    : { ...response, providerSnapshot: snapshot };
}

/** Normalizes an Anthropic Messages API response without depending on its SDK. */
export function fromAnthropicMessage(
  raw: unknown,
  options: NormalizeProviderOptions,
): NormalizedModelResponse {
  assertNormalizationInput(raw, options);
  const runtime = options.runtime ?? defaultRuntime;
  const root = record(raw);
  const content: ContentBlock[] = [];
  const preserve = options.preserveUnknownBlocks ?? true;

  for (const blockValue of list(root.content)) {
    const block = record(blockValue);
    switch (block.type) {
      case "text":
        content.push(
          withProviderMetadata(
            { type: "text", text: string(block.text) ?? "" },
            blockValue,
            options,
          ),
        );
        break;
      case "tool_use":
        content.push(
          withProviderMetadata(
            {
              type: "tool_call",
              id: string(block.id) ?? runtime.createId("call"),
              name: string(block.name) ?? "unknown_tool",
              input: block.input ?? {},
            },
            blockValue,
            options,
          ),
        );
        break;
      case "thinking":
        content.push(
          withProviderMetadata(
            {
              type: "reasoning",
              ...(typeof block.thinking === "string"
                ? { text: block.thinking }
                : {}),
              ...(typeof block.signature === "string"
                ? { signature: block.signature }
                : {}),
            },
            blockValue,
            options,
          ),
        );
        break;
      case "redacted_thinking":
        content.push(
          withProviderMetadata(
            { type: "reasoning", redacted: true },
            blockValue,
            options,
          ),
        );
        break;
      default:
        content.push(
          ...unknownBlock("anthropic", blockValue, preserve, "content"),
        );
    }
  }

  const usage = record(root.usage);
  const cacheRead = tokenCount(usage.cache_read_input_tokens);
  const cacheWrite = tokenCount(usage.cache_creation_input_tokens);
  const outputDetails = record(usage.output_tokens_details);
  const reasoningTokens = tokenCount(outputDetails.thinking_tokens);
  // Anthropic splits cache writes by lifetime under `cache_creation`, as
  // `ephemeral_<ttl>_input_tokens` (`5m`, `1h`). Keep every lifetime that
  // wrote tokens; the total stays in `cacheWriteTokens`.
  const cacheWrites: CacheWriteDetail[] = [];
  for (const [key, value] of Object.entries(record(usage.cache_creation))) {
    const ttl = /^ephemeral_(.+)_input_tokens$/.exec(key)?.[1];
    const tokens = tokenCount(value);
    if (ttl !== undefined && tokens > 0) cacheWrites.push({ ttl, tokens });
  }
  const normalizedUsage: TokenUsage = {
    inputTokens: tokenCount(usage.input_tokens),
    outputTokens: tokenCount(usage.output_tokens),
    ...(cacheRead === 0 ? {} : { cacheReadTokens: cacheRead }),
    ...(cacheWrite === 0 ? {} : { cacheWriteTokens: cacheWrite }),
    ...(reasoningTokens === 0 ? {} : { reasoningTokens }),
    ...(cacheWrites.length === 0 ? {} : { cacheWrites }),
  };
  const response: NormalizedModelResponse = {
    message: message("anthropic", content, runtime, string(root.id)),
    telemetry: {
      provider: "anthropic",
      model: options.model,
      latencyMs: options.latencyMs ?? 0,
      stopReason: stopReason(root.stop_reason),
      usage: normalizedUsage,
      providerMetadata: compactProviderTelemetry(root),
      ...optionalString("servedModel", string(root.model)),
      ...optionalString("requestId", options.requestId ?? string(root.id)),
    },
  };
  const snapshot = providerSnapshot("anthropic", raw, options);
  return snapshot === undefined
    ? response
    : { ...response, providerSnapshot: snapshot };
}

function reasoningDetailsOf(block: ContentBlock): ReasoningDetail[] {
  return block.type === "reasoning" && Array.isArray(block.details)
    ? block.details
    : [];
}

/** Reconstruct Anthropic thinking blocks from preserved reasoning details. */
function anthropicThinkingFromDetails(
  details: ReasoningDetail[],
): UnknownRecord[] {
  const out: UnknownRecord[] = [];
  for (const detail of details) {
    if (
      typeof detail.signature === "string" &&
      typeof detail.text === "string"
    ) {
      out.push({
        type: "thinking",
        thinking: detail.text,
        signature: detail.signature,
      });
    } else if (typeof detail.data === "string") {
      out.push({ type: "redacted_thinking", data: detail.data });
    }
  }
  return out;
}

/** Reconstruct OpenAI Responses reasoning items from preserved details. */
function openAIReasoningFromDetails(
  details: ReasoningDetail[],
): UnknownRecord[] {
  const out: UnknownRecord[] = [];
  for (const detail of details) {
    if (
      typeof detail.format === "string" &&
      detail.format.startsWith("openai")
    ) {
      out.push({
        type: "reasoning",
        summary: [],
        ...(typeof detail.id === "string" ? { id: detail.id } : {}),
        ...(typeof detail.data === "string"
          ? { encrypted_content: detail.data }
          : {}),
      });
    }
  }
  return out;
}

function rawMetadata(block: {
  providerMetadata?: Metadata;
}): UnknownRecord | null {
  const raw = record(block.providerMetadata).raw;
  return typeof raw === "object" && raw !== null && !Array.isArray(raw)
    ? (raw as UnknownRecord)
    : null;
}

function encodeMode(options: ProviderEncodeOptions): UnencodableMode {
  if (
    options.unencodable !== undefined &&
    options.unencodable !== "throw" &&
    options.unencodable !== "describe"
  ) {
    throw new TypeError('unencodable must be "throw" or "describe"');
  }
  return options.unencodable ?? "throw";
}

function encodesMalformedToolCalls(options: ProviderEncodeOptions): boolean {
  if (
    options.malformedToolCalls !== undefined &&
    options.malformedToolCalls !== "throw" &&
    options.malformedToolCalls !== "encode"
  ) {
    throw new TypeError('malformedToolCalls must be "throw" or "encode"');
  }
  return options.malformedToolCalls === "encode";
}

function blockArtifact(block: ContentBlock): ArtifactRef | undefined {
  switch (block.type) {
    case "image":
    case "file":
      return block.artifact;
    case "provider":
      return block.rawArtifact;
    default:
      return undefined;
  }
}

function unencodableText(
  provider: string,
  block: ContentBlock,
  mode: UnencodableMode,
  detail: string,
): string {
  if (mode === "throw") {
    throw new ProviderEncodingError(provider, block.type, detail);
  }
  const label =
    block.type === "provider"
      ? `provider block ${block.provider}/${block.providerType}`
      : `${block.type} block`;
  const ref = blockArtifact(block);
  return ref === undefined
    ? `[unencodable ${label}]`
    : `[unencodable ${label}: ${ref.uri}]`;
}

function base64FromBytes(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunk) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunk));
  }
  return btoa(binary);
}

function inlineBase64Of(block: { providerMetadata?: Metadata }): string | null {
  const value = record(block.providerMetadata).inlineBase64;
  return typeof value === "string" && value.length > 0 ? value : null;
}

function dataUrl(mediaType: string, base64: string): string {
  return `data:${mediaType};base64,${base64}`;
}

/**
 * Resolves image and file blocks that carry only an ArtifactRef into blocks
 * that also carry inline base64 bytes, so the outbound encoders can emit a
 * provider image payload. Fetches each block's bytes from the artifact store
 * (including images nested inside tool_result content) and attaches them under
 * `providerMetadata.inlineBase64`; blocks that already have inline or native
 * provider data are left untouched. Call it in a ModelInvoker before
 * toAnthropicInput()/toOpenAIInput()/toOpenAIChatInput() when a session may
 * carry tool-produced images. Anthropic accepts an image in the tool result
 * directly. A Chat Completions tool message carries text only, so there the
 * image has to follow in a user message: `toOpenAIChatInput()` does that
 * with `toolResultImages: "relay"`, and otherwise throws. `toOpenAIInput()`
 * also throws on an image inside a tool result. See docs/PROVIDERS.md.
 */
export async function inlineArtifactBytes(
  messages: CanonicalMessage[],
  artifacts: ArtifactStore,
): Promise<CanonicalMessage[]> {
  const inlineBlock = async (block: ContentBlock): Promise<ContentBlock> => {
    if (block.type === "tool_result") {
      return {
        ...block,
        content: await Promise.all(block.content.map(inlineBlock)),
      };
    }
    if (block.type !== "image" && block.type !== "file") return block;
    if (inlineBase64Of(block) !== null) return block;
    const bytes = await artifacts.get(block.artifact);
    return {
      ...block,
      providerMetadata: {
        ...(block.providerMetadata ?? {}),
        inlineBase64: base64FromBytes(bytes),
      },
    };
  };
  return Promise.all(
    messages.map(async (message) => ({
      ...message,
      content: await Promise.all(message.content.map(inlineBlock)),
    })),
  );
}

/** Flattens tool-result content into the single string OpenAI output accepts. */
function openAIResultOutput(
  blocks: ContentBlock[],
  mode: UnencodableMode,
  provider = "openai",
): string {
  return blocks
    .map((block) =>
      block.type === "text"
        ? block.text
        : unencodableText(
            provider,
            block,
            mode,
            block.type === "image"
              ? `${provider} cannot place an image in a tool result; relay tool-produced images as a user message${
                  provider === "openai-chat"
                    ? ' (toOpenAIChatInput does this with toolResultImages: "relay")'
                    : ""
                }`
              : `${provider} tool-result encoding requires text-only content or an application resolver`,
          ),
    )
    .join("\n");
}

function nativeAnthropicImage(block: {
  providerMetadata?: Metadata;
}): UnknownRecord | null {
  const raw = rawMetadata(block);
  return raw?.type === "image" &&
    typeof raw.source === "object" &&
    raw.source !== null
    ? raw
    : null;
}

/**
 * Anthropic-native image block from a canonical image: its original source if
 * retained, otherwise inline base64 bytes (from inlineArtifactBytes()).
 * Returns null when neither is available.
 */
function anthropicImageBlock(
  block: ImageBlock,
  _mode: UnencodableMode,
): UnknownRecord | null {
  const native = nativeAnthropicImage(block);
  if (native !== null) return native;
  const base64 = inlineBase64Of(block);
  if (base64 !== null) {
    return {
      type: "image",
      source: {
        type: "base64",
        media_type: block.artifact.mediaType,
        data: base64,
      },
    };
  }
  return null;
}

function anthropicResultContent(
  blocks: ContentBlock[],
  mode: UnencodableMode,
): string | UnknownRecord[] {
  if (blocks.every((block) => block.type === "text")) {
    return blocks.map((block) => block.text).join("\n");
  }
  return blocks.map((block) => {
    if (block.type === "text") return { type: "text", text: block.text };
    if (block.type === "image") {
      const image = anthropicImageBlock(block, mode);
      if (image !== null) return image;
      return {
        type: "text",
        text: unencodableText(
          "anthropic",
          block,
          mode,
          "tool-result images need inlineArtifactBytes(), a native Anthropic source in provider metadata, or an application base64 resolver",
        ),
      };
    }
    return {
      type: "text",
      text: unencodableText(
        "anthropic",
        block,
        mode,
        `anthropic tool results cannot carry ${block.type} blocks`,
      ),
    };
  });
}

function assertCanonicalForEncoding(
  provider: string,
  messages: CanonicalMessage[],
  options: ProviderEncodeOptions,
): void {
  const encodeMalformed = encodesMalformedToolCalls(options);
  try {
    assertJsonSerializable(messages);
  } catch (error) {
    throw new ProviderEncodingError(
      provider,
      "messages",
      `canonical messages must be durable JSON: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  if (!Array.isArray(messages)) {
    throw new ProviderEncodingError(
      provider,
      "messages",
      "canonical messages must be an array",
    );
  }

  const validateBlocks = (blocks: unknown, path: string): void => {
    if (!Array.isArray(blocks)) {
      throw new ProviderEncodingError(
        provider,
        "message",
        `${path} must be an array`,
      );
    }
    for (const [index, candidate] of blocks.entries()) {
      const block = record(candidate);
      const location = `${path}[${index}]`;
      const fail = (message: string): never => {
        throw new ProviderEncodingError(
          provider,
          string(block.type) ?? "unknown",
          `${location} ${message}`,
        );
      };
      switch (block.type) {
        case "text":
          if (typeof block.text !== "string") fail("text must be a string");
          break;
        case "image":
        case "file":
          try {
            assertArtifactRef(block.artifact as ArtifactRef);
          } catch (error) {
            fail(
              `artifact is invalid: ${
                error instanceof Error ? error.message : String(error)
              }`,
            );
          }
          if (
            block.type === "image" &&
            block.alt !== undefined &&
            typeof block.alt !== "string"
          ) {
            fail("alt must be a string");
          }
          break;
        case "tool_call":
          if (typeof block.id !== "string" || block.id.length === 0)
            fail("id must be a non-empty string");
          if (typeof block.name !== "string" || block.name.length === 0)
            fail("name must be a non-empty string");
          if (!Object.prototype.hasOwnProperty.call(block, "input"))
            fail("input is required");
          if (block.inputParseError !== undefined && !encodeMalformed)
            fail("cannot encode malformed tool arguments");
          break;
        case "tool_result":
          if (
            typeof block.toolCallId !== "string" ||
            block.toolCallId.length === 0
          ) {
            fail("toolCallId must be a non-empty string");
          }
          if (typeof block.isError !== "boolean")
            fail("isError must be a boolean");
          if (block.name !== undefined && typeof block.name !== "string")
            fail("name must be a string");
          validateBlocks(block.content, `${location}.content`);
          break;
        case "reasoning":
          if (block.text !== undefined && typeof block.text !== "string")
            fail("text must be a string");
          if (
            block.redacted !== undefined &&
            typeof block.redacted !== "boolean"
          )
            fail("redacted must be a boolean");
          if (
            block.signature !== undefined &&
            typeof block.signature !== "string"
          ) {
            fail("signature must be a string");
          }
          if (block.details !== undefined && !Array.isArray(block.details))
            fail("details must be an array");
          break;
        case "provider":
          if (typeof block.provider !== "string" || block.provider.length === 0)
            fail("provider must be a non-empty string");
          if (
            typeof block.providerType !== "string" ||
            block.providerType.length === 0
          ) {
            fail("providerType must be a non-empty string");
          }
          if (
            block.placement !== undefined &&
            block.placement !== "content" &&
            block.placement !== "item"
          ) {
            fail("placement is invalid");
          }
          if (block.rawArtifact !== undefined) {
            try {
              assertArtifactRef(block.rawArtifact as ArtifactRef);
            } catch (error) {
              fail(
                `rawArtifact is invalid: ${
                  error instanceof Error ? error.message : String(error)
                }`,
              );
            }
          }
          if (block.raw === undefined && block.rawArtifact === undefined)
            fail("must retain raw data or an artifact");
          break;
        default:
          fail(`has unknown block type ${String(block.type)}`);
      }
    }
  };

  for (const [index, candidate] of messages.entries()) {
    const source = record(candidate);
    if (
      typeof source.id !== "string" ||
      source.id.length === 0 ||
      !["system", "user", "assistant", "tool"].includes(String(source.role)) ||
      typeof source.createdAt !== "string" ||
      Number.isNaN(Date.parse(source.createdAt))
    ) {
      throw new ProviderEncodingError(
        provider,
        "message",
        `messages[${index}] has an invalid canonical envelope`,
      );
    }
    validateBlocks(source.content, `messages[${index}].content`);
  }
}

/**
 * Whether an assistant message has blocks and every one of them is a text
 * block with empty text. Providers refuse an empty text block, and such a
 * message says nothing, so the encoders leave it out like a message with no
 * blocks at all.
 */
function isEmptyTextReply(message: CanonicalMessage): boolean {
  return (
    message.role === "assistant" &&
    message.content.length > 0 &&
    message.content.every((block) => block.type === "text" && block.text === "")
  );
}

/**
 * Encodes canonical messages for OpenAI Responses API `input`. Unsupported
 * blocks fail loudly so provider input is never silently weakened, unless the
 * caller opts into explicit `unencodable: "describe"` downgrades.
 *
 * An assistant message that encodes to nothing is left out: one with no
 * content blocks (a model call that was aborted before any output, or that
 * ended with none), one whose blocks are all text blocks with empty text,
 * or one with nothing but reasoning that cannot be sent back to this
 * provider. Such a message has no tool call, so no tool result depends on
 * it. The journal and the projection keep the message; only the provider
 * input omits it. The result can therefore hold fewer items than there are
 * messages, and none at all when every message given is such a message;
 * a host that sends the result to the provider checks for that.
 */
export function toOpenAIInput(
  messages: CanonicalMessage[],
  options: ProviderEncodeOptions = {},
): UnknownRecord[] {
  const mode = encodeMode(options);
  const detail = imageDetail(options);
  if ((options as { cache?: unknown }).cache !== undefined) {
    throw new TypeError(
      "toOpenAIInput does not place cache breakpoints; use toOpenAIChatInput or toAnthropicInput",
    );
  }
  if (
    (options as { toolResultImages?: unknown }).toolResultImages !== undefined
  ) {
    throw new TypeError(
      "toOpenAIInput does not relay tool-result images; toolResultImages is an option of toOpenAIChatInput",
    );
  }
  assertCanonicalForEncoding("openai", messages, options);
  const items: UnknownRecord[] = [];

  for (const source of messages) {
    // A reply of nothing but empty text is left out; see the JSDoc.
    if (isEmptyTextReply(source)) continue;
    const textType = source.role === "assistant" ? "output_text" : "input_text";
    let messageContent: UnknownRecord[] = [];
    const flushMessage = (): void => {
      if (messageContent.length === 0) return;
      if (source.role === "tool") {
        throw new ProviderEncodingError(
          "openai",
          "text",
          "tool-role text is not a Responses message",
        );
      }
      items.push({
        type: "message",
        role: source.role,
        content: messageContent,
      });
      messageContent = [];
    };

    for (const block of source.content) {
      switch (block.type) {
        case "text": {
          const raw = rawMetadata(block);
          messageContent.push(
            raw !== null &&
              (raw.type === "output_text" || raw.type === "input_text")
              ? { ...raw, text: block.text }
              : { type: textType, text: block.text },
          );
          break;
        }
        case "tool_call": {
          if (source.role !== "assistant") {
            throw new ProviderEncodingError(
              "openai",
              block.type,
              "function calls require assistant role",
            );
          }
          flushMessage();
          const raw = rawMetadata(block);
          items.push(
            raw?.type === "function_call"
              ? {
                  ...raw,
                  call_id: block.id,
                  name: block.name,
                  arguments: JSON.stringify(block.input),
                }
              : {
                  type: "function_call",
                  call_id: block.id,
                  name: block.name,
                  arguments: JSON.stringify(block.input),
                },
          );
          break;
        }
        case "tool_result":
          flushMessage();
          items.push({
            type: "function_call_output",
            call_id: block.toolCallId,
            output: openAIResultOutput(block.content, mode),
          });
          break;
        case "reasoning": {
          // Echo the opaque, must-return reasoning: a native reasoning item if
          // present, otherwise reconstruct one from the preserved OpenAI-format
          // details (with encrypted_content). Plaintext-only or foreign-format
          // reasoning is not a valid Responses input item and is dropped; the
          // journal keeps it for audit.
          const raw = rawMetadata(block);
          if (raw?.type === "reasoning") {
            flushMessage();
            items.push(raw);
            break;
          }
          const rebuilt = openAIReasoningFromDetails(reasoningDetailsOf(block));
          if (rebuilt.length > 0) {
            flushMessage();
            for (const item of rebuilt) items.push(item);
          }
          break;
        }
        case "provider": {
          if (
            block.provider !== "openai" ||
            typeof block.raw !== "object" ||
            block.raw === null ||
            Array.isArray(block.raw)
          ) {
            messageContent.push({
              type: textType,
              text: unencodableText(
                "openai",
                block,
                mode,
                block.provider !== "openai"
                  ? "foreign provider block"
                  : "provider block has no inline raw object",
              ),
            });
            break;
          }
          if (block.placement === "content")
            messageContent.push(block.raw as UnknownRecord);
          else {
            flushMessage();
            items.push(block.raw as UnknownRecord);
          }
          break;
        }
        case "image": {
          const base64 = inlineBase64Of(block);
          if (
            base64 !== null &&
            (source.role === "user" || source.role === "system")
          ) {
            messageContent.push({
              type: "input_image",
              image_url: dataUrl(block.artifact.mediaType, base64),
              ...(detail === undefined ? {} : { detail }),
            });
            break;
          }
          messageContent.push({
            type: textType,
            text: unencodableText(
              "openai",
              block,
              mode,
              base64 !== null
                ? `OpenAI accepts an image only in a user message, not a ${source.role} message; relay tool-produced images as a following user message`
                : "image artifacts require inlineArtifactBytes() or an application URL/base64 resolver",
            ),
          });
          break;
        }
        case "file":
          messageContent.push({
            type: textType,
            text: unencodableText(
              "openai",
              block,
              mode,
              "file artifacts require an application URL/base64 resolver",
            ),
          });
          break;
      }
    }
    flushMessage();
  }
  return items;
}

export interface AnthropicInput {
  system?: string;
  messages: UnknownRecord[];
}

export interface AnthropicSystemBlock {
  type: "text";
  text: string;
  cache_control?: CacheControl;
}

/** `toAnthropicInput()` output when cache hints were passed. */
export interface AnthropicCachedInput {
  /** A block array when the system prompt carries a cache breakpoint. */
  system?: string | AnthropicSystemBlock[];
  messages: UnknownRecord[];
}

const ANTHROPIC_CACHEABLE_BLOCKS = new Set([
  "text",
  "image",
  "document",
  "tool_use",
  "tool_result",
]);

/**
 * Marks the last block that may carry `cache_control`. Thinking blocks cannot
 * be marked and empty text blocks cannot be cached, so the search walks
 * backward past them, and past provider-native blocks the kernel does not
 * know to be cacheable. Marked blocks are copied; canonical input is never
 * mutated. With no eligible block, no breakpoint is placed.
 */
function placeAnthropicTail(
  messages: Array<{ role: string; content: UnknownRecord[] }>,
  control: CacheControl,
): void {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const content = messages[index]!.content;
    for (let position = content.length - 1; position >= 0; position -= 1) {
      const block = content[position]!;
      if (
        typeof block.type !== "string" ||
        !ANTHROPIC_CACHEABLE_BLOCKS.has(block.type) ||
        (block.type === "text" &&
          (typeof block.text !== "string" || block.text.length === 0))
      ) {
        continue;
      }
      if (block.cache_control !== undefined) {
        if (sameCacheControl(block.cache_control, control)) return;
        throw new ProviderEncodingError(
          "anthropic",
          block.type,
          "the tail block already carries a different cache_control",
        );
      }
      content[position] = { ...block, cache_control: control };
      return;
    }
  }
}

/**
 * The lifetime of every breakpoint in the encoded messages, in prefix order,
 * whether a hint placed it or the block already carried it. Content nested in
 * a tool result precedes the tool result's own marker.
 */
function anthropicBreakpoints(
  messages: Array<{ role: string; content: UnknownRecord[] }>,
): CacheTtl[] {
  const lifetimes: CacheTtl[] = [];
  const read = (block: UnknownRecord): void => {
    if (block.cache_control === undefined) return;
    lifetimes.push(record(block.cache_control).ttl === "1h" ? "long" : "short");
  };
  for (const message of messages) {
    for (const block of message.content) {
      if (block.type === "tool_result" && Array.isArray(block.content)) {
        for (const nested of block.content) read(record(nested));
      }
      read(block);
    }
  }
  return lifetimes;
}

/**
 * Hints are checked against each other when they are read, but a block can
 * also arrive with its own marker. The provider sees one sequence, so the
 * limit and the longer-lifetimes-first rule are checked on all of it.
 */
function assertBreakpointPlan(provider: string, lifetimes: CacheTtl[]): void {
  if (lifetimes.length > MAX_CACHE_BREAKPOINTS) {
    throw new ProviderEncodingError(
      provider,
      "cache_control",
      `request would carry ${lifetimes.length} cache breakpoints; Anthropic accepts at most ${MAX_CACHE_BREAKPOINTS}`,
    );
  }
  const firstShort = lifetimes.indexOf("short");
  if (firstShort >= 0 && lifetimes.lastIndexOf("long") > firstShort) {
    throw new ProviderEncodingError(
      provider,
      "cache_control",
      "a one-hour cache breakpoint would follow a five-minute one; longer lifetimes must come first (tools, system, messages)",
    );
  }
}

/**
 * Encodes canonical messages for Anthropic Messages API. With `cache` hints
 * the system prompt and the tail of the message list carry `cache_control`
 * breakpoints; without them the output is unchanged.
 *
 * An assistant message that encodes to nothing is left out: one with no
 * content blocks (a model call that was aborted before any output, or that
 * ended with none), one whose blocks are all text blocks with empty text,
 * or one with nothing but reasoning that cannot be sent back to this
 * provider. Such a message has no tool call, so no tool result depends on
 * it. The journal and the projection keep the message; only the provider
 * input omits it. `messages` can therefore be shorter than the list given,
 * and empty when every message that is not a system message is such a
 * message; a host that sends the result to the provider checks for that.
 * A message of any other role that encodes to nothing is still rejected
 * (`Anthropic messages cannot be empty`).
 */
export function toAnthropicInput(
  messages: CanonicalMessage[],
  options?: ProviderEncodeOptions & { cache?: undefined },
): AnthropicInput;
export function toAnthropicInput(
  messages: CanonicalMessage[],
  options: AnthropicEncodeOptions,
): AnthropicCachedInput;
export function toAnthropicInput(
  messages: CanonicalMessage[],
  options?: AnthropicEncodeOptions,
): AnthropicCachedInput;
export function toAnthropicInput(
  messages: CanonicalMessage[],
  options: AnthropicEncodeOptions = {},
): AnthropicInput | AnthropicCachedInput {
  const mode = encodeMode(options);
  const hints = cacheHints(options);
  if (
    (options as { toolResultImages?: unknown }).toolResultImages !== undefined
  ) {
    throw new TypeError(
      "toAnthropicInput places an image inside its tool_result and has no relay; toolResultImages is an option of toOpenAIChatInput",
    );
  }
  assertCanonicalForEncoding("anthropic", messages, options);
  const systemParts: string[] = [];
  for (const source of messages.filter(
    (message) => message.role === "system",
  )) {
    for (const block of source.content) {
      systemParts.push(
        block.type === "text"
          ? block.text
          : unencodableText(
              "anthropic",
              block,
              mode,
              "system content must be text",
            ),
      );
    }
  }

  const encoded: Array<{ role: string; content: UnknownRecord[] }> = [];
  let previousRole: CanonicalMessage["role"] | undefined;
  for (const source of messages) {
    if (source.role === "system") continue;
    // A reply of nothing but empty text is left out; see the JSDoc.
    if (isEmptyTextReply(source)) continue;
    const content: UnknownRecord[] = [];
    for (const block of source.content) {
      switch (block.type) {
        case "text": {
          const raw = rawMetadata(block);
          content.push(
            raw?.type === "text"
              ? { ...raw, text: block.text }
              : { type: "text", text: block.text },
          );
          break;
        }
        case "tool_call": {
          if (source.role !== "assistant") {
            throw new ProviderEncodingError(
              "anthropic",
              block.type,
              "tool_use requires assistant role",
            );
          }
          const raw = rawMetadata(block);
          content.push(
            raw?.type === "tool_use"
              ? { ...raw, id: block.id, name: block.name, input: block.input }
              : {
                  type: "tool_use",
                  id: block.id,
                  name: block.name,
                  input: block.input,
                },
          );
          break;
        }
        case "tool_result": {
          if (source.role !== "tool" && source.role !== "user") {
            throw new ProviderEncodingError(
              "anthropic",
              block.type,
              "tool_result requires tool or user role",
            );
          }
          const result = anthropicResultContent(block.content, mode);
          content.push({
            type: "tool_result",
            tool_use_id: block.toolCallId,
            is_error: block.isError,
            ...(typeof result === "string" && result.length === 0
              ? {}
              : { content: result }),
          });
          break;
        }
        case "reasoning": {
          if (source.role !== "assistant") {
            throw new ProviderEncodingError(
              "anthropic",
              block.type,
              "thinking requires assistant role",
            );
          }
          // Echo the signed thinking verbatim: a native thinking block if
          // present, otherwise reconstruct it from the preserved details
          // (signature + text, or redacted encrypted data). Never replace a
          // signed thinking block with a placeholder — that violates the API
          // contract. Plaintext-only or foreign-format reasoning is dropped.
          const raw = rawMetadata(block);
          if (
            raw !== null &&
            (raw.type === "thinking" || raw.type === "redacted_thinking")
          ) {
            content.push(raw);
            break;
          }
          for (const item of anthropicThinkingFromDetails(
            reasoningDetailsOf(block),
          )) {
            content.push(item);
          }
          break;
        }
        case "provider":
          if (
            block.provider !== "anthropic" ||
            typeof block.raw !== "object" ||
            block.raw === null ||
            Array.isArray(block.raw)
          ) {
            content.push({
              type: "text",
              text: unencodableText(
                "anthropic",
                block,
                mode,
                block.provider !== "anthropic"
                  ? "foreign provider block"
                  : "provider block has no inline raw object",
              ),
            });
            break;
          }
          content.push(block.raw as UnknownRecord);
          break;
        case "image": {
          const image = anthropicImageBlock(block, mode);
          content.push(
            image ?? {
              type: "text",
              text: unencodableText(
                "anthropic",
                block,
                mode,
                "image artifacts need inlineArtifactBytes() or an application base64 resolver",
              ),
            },
          );
          break;
        }
        case "file":
          content.push({
            type: "text",
            text: unencodableText(
              "anthropic",
              block,
              mode,
              "file artifacts require an application base64 resolver",
            ),
          });
          break;
      }
    }
    if (content.length === 0) {
      // A reply with nothing to send back is left out; see the JSDoc.
      if (source.role === "assistant") continue;
      throw new ProviderEncodingError(
        "anthropic",
        "message",
        "Anthropic messages cannot be empty",
      );
    }
    // All tool_result blocks answering one assistant turn belong in a single
    // Anthropic user message; splitting them suppresses parallel tool use.
    const previous = encoded[encoded.length - 1];
    if (source.role === "tool" && previousRole === "tool" && previous) {
      previous.content.push(...content);
    } else {
      encoded.push({
        role: source.role === "tool" ? "user" : source.role,
        content,
      });
    }
    previousRole = source.role;
  }

  if (hints === null) {
    return {
      ...(systemParts.length === 0 ? {} : { system: systemParts.join("\n") }),
      messages: encoded,
    };
  }

  const systemText = systemParts.join("\n");
  const systemBreakpoint = hints.system !== undefined && systemText.length > 0;
  if (hints.tail !== undefined) {
    placeAnthropicTail(encoded, cacheControl(hints.tail));
  }
  assertBreakpointPlan("anthropic", [
    ...(hints.tools === undefined ? [] : [hints.tools]),
    ...(systemBreakpoint ? [hints.system!] : []),
    ...anthropicBreakpoints(encoded),
  ]);
  return {
    ...(systemParts.length === 0
      ? {}
      : {
          system: systemBreakpoint
            ? [
                {
                  type: "text" as const,
                  text: systemText,
                  cache_control: cacheControl(hints.system!),
                },
              ]
            : systemText,
        }),
    messages: encoded,
  };
}

/**
 * Encodes tool definitions for the Anthropic Messages API `tools` array, in
 * the given order. `cache.tools` places a breakpoint on the last tool, which
 * caches every definition before it as one prefix.
 */
export function toAnthropicTools(
  tools: ToolDefinition[],
  options: ToolEncodeOptions = {},
): UnknownRecord[] {
  const hints = cacheHints(options);
  return tools.map((tool, index) => ({
    name: tool.name,
    description: tool.description,
    input_schema: tool.inputSchema,
    ...(hints?.tools !== undefined && index === tools.length - 1
      ? { cache_control: cacheControl(hints.tools) }
      : {}),
  }));
}

/**
 * Encodes canonical messages for the OpenAI Chat Completions `messages`
 * shape, which OpenRouter and most OpenAI-compatible endpoints accept.
 * Unsupported blocks fail loudly unless the caller opts into explicit
 * `unencodable: "describe"` downgrades.
 *
 * An assistant message with no content blocks is left out (a model call
 * that was aborted before any output, or that ended with none), and so is
 * one whose blocks are all text blocks with empty text. Such a message has
 * no tool call, so no tool result depends on it. The journal and the
 * projection keep the message; only the provider input omits it. The
 * result can therefore hold fewer messages than were given, and none at
 * all when every message given is such a message; a host that sends the
 * result to the provider checks for that. An assistant message that has
 * other blocks and no text is still sent with `content: null`, as before,
 * including one whose only block is reasoning that is not echoed.
 */
export function toOpenAIChatInput(
  messages: CanonicalMessage[],
  options: OpenAIChatEncodeOptions = {},
): UnknownRecord[] {
  const mode = encodeMode(options);
  const detail = imageDetail(options);
  const hints = cacheHints(options);
  if (
    options.toolResultImages !== undefined &&
    options.toolResultImages !== "reject" &&
    options.toolResultImages !== "relay"
  ) {
    throw new TypeError('toolResultImages must be "reject" or "relay"');
  }
  const relay = options.toolResultImages === "relay";
  assertCanonicalForEncoding("openai-chat", messages, options);
  const wire: UnknownRecord[] = [];
  // Images taken out of the tool results of the turn being encoded. Every
  // tool message answering one assistant turn must directly follow it, so
  // the user message that carries them waits until that run of tool
  // messages has ended.
  let relayed: UnknownRecord[] = [];
  const flushRelay = (): void => {
    if (relayed.length === 0) return;
    wire.push({ role: "user", content: relayed });
    relayed = [];
  };

  for (const source of messages) {
    if (source.role === "tool") {
      // Chat Completions requires one tool message per tool_call_id.
      for (const block of source.content) {
        if (block.type !== "tool_result") {
          throw new ProviderEncodingError(
            "openai-chat",
            block.type,
            "tool messages must contain tool_result blocks",
          );
        }
        if (!relay) {
          wire.push({
            role: "tool",
            tool_call_id: block.toolCallId,
            content: openAIResultOutput(block.content, mode, "openai-chat"),
          });
          continue;
        }
        const text = block.content.map((part) => {
          if (part.type !== "image") {
            return openAIResultOutput([part], mode, "openai-chat");
          }
          const base64 = inlineBase64Of(part);
          if (base64 === null) {
            return unencodableText(
              "openai-chat",
              part,
              mode,
              "a tool-result image can be relayed only once inlineArtifactBytes() has resolved its bytes",
            );
          }
          const number = relayed.length / 2 + 1;
          relayed.push(
            {
              type: "text",
              text:
                `Image ${number} from the result of tool call ${block.toolCallId}` +
                (block.name === undefined ? "" : ` (${block.name})`) +
                (part.alt === undefined || part.alt.length === 0
                  ? ":"
                  : `, described as: ${part.alt}`),
            },
            {
              type: "image_url",
              image_url: {
                url: dataUrl(part.artifact.mediaType, base64),
                ...(detail === undefined ? {} : { detail }),
              },
            },
          );
          return `[image ${number}: attached to the following user message]`;
        });
        wire.push({
          role: "tool",
          tool_call_id: block.toolCallId,
          content: text.join("\n"),
        });
      }
      continue;
    }
    flushRelay();

    if (source.role === "assistant") {
      const text: string[] = [];
      const toolCalls: UnknownRecord[] = [];
      const reasoningDetails: ReasoningDetail[] = [];
      for (const block of source.content) {
        switch (block.type) {
          case "text":
            text.push(block.text);
            break;
          case "tool_call":
            toolCalls.push({
              id: block.id,
              type: "function",
              function: {
                name: block.name,
                arguments: JSON.stringify(block.input ?? {}),
              },
            });
            break;
          case "reasoning":
            // Echo opaque reasoning verbatim as reasoning_details (with
            // signatures/encrypted data) so reasoning models keep tool-call
            // continuity across turns; plaintext-only reasoning (no details)
            // is output-only and dropped.
            reasoningDetails.push(...reasoningDetailsOf(block));
            break;
          default:
            text.push(
              unencodableText(
                "openai-chat",
                block,
                mode,
                `chat completions assistant messages cannot carry ${block.type} blocks`,
              ),
            );
        }
      }
      // A reply with no content at all, or with nothing but empty text, is
      // left out; see the JSDoc.
      if (source.content.length === 0 || isEmptyTextReply(source)) continue;
      wire.push({
        role: "assistant",
        content: text.length === 0 ? null : text.join("\n"),
        ...(toolCalls.length === 0 ? {} : { tool_calls: toolCalls }),
        ...(reasoningDetails.length === 0
          ? {}
          : { reasoning_details: reasoningDetails }),
      });
      continue;
    }

    // A user message with an inlined image becomes a content-part array
    // (text + image_url); otherwise system/user messages flatten to a string.
    const inlinableImage =
      source.role === "user" &&
      source.content.some(
        (block) => block.type === "image" && inlineBase64Of(block) !== null,
      );
    if (inlinableImage) {
      const parts = source.content.map((block) => {
        if (block.type === "text") return { type: "text", text: block.text };
        if (block.type === "image") {
          const base64 = inlineBase64Of(block);
          if (base64 !== null) {
            return {
              type: "image_url",
              image_url: {
                url: dataUrl(block.artifact.mediaType, base64),
                ...(detail === undefined ? {} : { detail }),
              },
            };
          }
        }
        return {
          type: "text",
          text: unencodableText(
            "openai-chat",
            block,
            mode,
            `chat completions user messages cannot carry ${block.type} blocks`,
          ),
        };
      });
      wire.push({ role: "user", content: parts });
      continue;
    }

    const text = source.content.map((block) =>
      block.type === "text"
        ? block.text
        : unencodableText(
            "openai-chat",
            block,
            mode,
            block.type === "image"
              ? `chat completions cannot place an image in a ${source.role} message without inlineArtifactBytes(); relay tool-produced images as a user message`
              : `chat completions ${source.role} messages cannot carry ${block.type} blocks`,
          ),
    );
    wire.push({ role: source.role, content: text.join("\n") });
  }
  flushRelay();

  if (hints !== null) {
    if (hints.system !== undefined) {
      let last = -1;
      while (wire[last + 1]?.role === "system") last += 1;
      if (last >= 0) markChatMessage(wire, last, cacheControl(hints.system));
    }
    if (hints.tail !== undefined) {
      const control = cacheControl(hints.tail);
      for (let index = wire.length - 1; index >= 0; index -= 1) {
        if (markChatMessage(wire, index, control)) break;
      }
    }
  }
  return wire;
}

/**
 * Puts `cache_control` on the last non-empty text part of one Chat
 * Completions message, converting string content to the content-part form
 * OpenRouter documents for breakpoints. Returns false when the message has
 * no text to mark. A part that already carries a breakpoint keeps it: the
 * system breakpoint is placed first and is never the shorter lifetime.
 */
function markChatMessage(
  wire: UnknownRecord[],
  index: number,
  control: CacheControl,
): boolean {
  const message = wire[index]!;
  if (typeof message.content === "string") {
    if (message.content.length === 0) return false;
    wire[index] = {
      ...message,
      content: [
        { type: "text", text: message.content, cache_control: control },
      ],
    };
    return true;
  }
  if (!Array.isArray(message.content)) return false;
  const parts = message.content as UnknownRecord[];
  for (let position = parts.length - 1; position >= 0; position -= 1) {
    const part = parts[position]!;
    if (
      part.type !== "text" ||
      typeof part.text !== "string" ||
      part.text.length === 0
    ) {
      continue;
    }
    if (part.cache_control === undefined) {
      const marked = [...parts];
      marked[position] = { ...part, cache_control: control };
      wire[index] = { ...message, content: marked };
    }
    return true;
  }
  return false;
}

/**
 * Encodes tool definitions for Chat Completions / OpenRouter requests, in the
 * given order. `cache.tools` places an Anthropic-style `cache_control`
 * breakpoint on the last tool, for endpoints that accept one (OpenRouter).
 */
export function toOpenAIChatTools(
  tools: ToolDefinition[],
  options: ToolEncodeOptions = {},
): UnknownRecord[] {
  const hints = cacheHints(options);
  return tools.map((tool, index) => ({
    type: "function",
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.inputSchema,
    },
    ...(hints?.tools !== undefined && index === tools.length - 1
      ? { cache_control: cacheControl(hints.tools) }
      : {}),
  }));
}

/**
 * Parses a server-sent-event byte stream into its JSON `data:` payloads.
 * Comment lines and heartbeats are skipped; the OpenAI-style `[DONE]`
 * sentinel ends iteration. Works on a fetch response body or any byte
 * iterable, in any Web Streams runtime.
 */
export async function* sseJsonEvents(
  source: ReadableStream<Uint8Array> | AsyncIterable<Uint8Array>,
): AsyncGenerator<unknown, void, undefined> {
  const decoder = new TextDecoder();
  let buffer = "";

  const dataOf = (eventText: string): string =>
    eventText
      .split("\n")
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trimStart())
      .join("\n");

  async function* bytes(): AsyncGenerator<Uint8Array, void, undefined> {
    if (Symbol.asyncIterator in source) {
      yield* source as AsyncIterable<Uint8Array>;
      return;
    }
    const reader = (source as ReadableStream<Uint8Array>).getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return;
        if (value !== undefined) yield value;
      }
    } finally {
      reader.releaseLock();
    }
  }

  for await (const chunk of bytes()) {
    buffer += decoder.decode(chunk, { stream: true });
    buffer = buffer.replace(/\r\n/g, "\n");
    let boundary: number;
    while ((boundary = buffer.indexOf("\n\n")) !== -1) {
      const data = dataOf(buffer.slice(0, boundary));
      buffer = buffer.slice(boundary + 2);
      if (data.length === 0) continue;
      if (data === "[DONE]") return;
      yield JSON.parse(data) as unknown;
    }
  }
  const data = dataOf(buffer + decoder.decode());
  if (data.length > 0 && data !== "[DONE]") yield JSON.parse(data) as unknown;
}

/**
 * The `reasoning_details` fields a provider streams as text deltas, which the
 * accumulator concatenates: `text` of a `reasoning.text` detail and `summary`
 * of a `reasoning.summary` detail. Every other field is taken whole.
 */
export const REASONING_DETAIL_DELTA_FIELDS: readonly string[] = [
  "text",
  "summary",
];

export interface ChatCompletionStreamAccumulatorOptions {
  /**
   * String fields of a `reasoning_details` entry that arrive as deltas and
   * are concatenated across the fragments of one detail. Defaults to
   * `REASONING_DETAIL_DELTA_FIELDS`. Every field not named here is kept
   * whole, the latest fragment's value replacing an earlier one, so name a
   * field here when a provider streams it in pieces.
   */
  reasoningDetailDeltaFields?: readonly string[];
}

export interface ChatCompletionStreamAccumulator {
  /** Feed one parsed chunk; returns the semantic deltas it contained. */
  push(chunk: unknown): ModelStreamEvent[];
  /**
   * The accumulated response in the non-streaming Chat Completions shape,
   * ready for fromOpenAIChatCompletion(); null before the first chunk.
   */
  response(): UnknownRecord | null;
}

interface StreamToolCallState {
  id?: string;
  type?: string;
  name?: string;
  arguments: string;
  announced: boolean;
}

interface StreamChoiceState {
  finishReason: string | null;
  content: string | null;
  reasoning: string | null;
  /** Accumulated details per `index`, in the order each first arrived. */
  reasoningDetails: Map<number, UnknownRecord[]>;
  /** Per `index`, the detail the latest fragment went to. */
  openReasoningDetail: Map<number, UnknownRecord>;
  toolCalls: Map<number, StreamToolCallState>;
  completed: boolean;
}

/**
 * Sets an own data property whatever the key is. Plain assignment to
 * `__proto__` changes the object's prototype instead of storing the value,
 * which would drop a field a provider sent under that name.
 */
function setOwn(target: UnknownRecord, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function jsonTypeName(value: unknown): string {
  return value === null
    ? "null"
    : Array.isArray(value)
      ? "array"
      : typeof value;
}

/**
 * Accumulates OpenAI-style Chat Completions stream chunks (as produced by
 * OpenRouter and compatible endpoints) into the complete response shape while
 * emitting canonical stream events for live projections. The journal should
 * record only the accumulated response, never individual deltas.
 */
export function createChatCompletionStreamAccumulator(
  options: ChatCompletionStreamAccumulatorOptions = {},
): ChatCompletionStreamAccumulator {
  const deltaFields = options.reasoningDetailDeltaFields;
  if (
    deltaFields !== undefined &&
    (!Array.isArray(deltaFields) ||
      deltaFields.some((field) => typeof field !== "string"))
  ) {
    throw new TypeError(
      "reasoningDetailDeltaFields must be an array of strings",
    );
  }
  const concatenated = new Set(deltaFields ?? REASONING_DETAIL_DELTA_FIELDS);
  let envelope: UnknownRecord | null = null;
  let usage: unknown;
  const choices = new Map<number, StreamChoiceState>();

  const choiceState = (index: number): StreamChoiceState => {
    const existing = choices.get(index);
    if (existing !== undefined) return existing;
    const created: StreamChoiceState = {
      finishReason: null,
      content: null,
      reasoning: null,
      reasoningDetails: new Map(),
      openReasoningDetail: new Map(),
      toolCalls: new Map(),
      completed: false,
    };
    choices.set(index, created);
    return created;
  };

  return {
    push(chunkValue) {
      const events: ModelStreamEvent[] = [];
      const chunk = record(chunkValue);
      envelope = envelope ?? {};
      for (const key of [
        "id",
        "model",
        "created",
        "provider",
        "system_fingerprint",
        "service_tier",
      ]) {
        if (chunk[key] !== undefined && envelope[key] === undefined) {
          envelope[key] = chunk[key];
        }
      }
      if (chunk.usage !== undefined && chunk.usage !== null) {
        usage = chunk.usage;
      }

      for (const choiceValue of list(chunk.choices)) {
        const choice = record(choiceValue);
        const index = Number.isSafeInteger(choice.index)
          ? (choice.index as number)
          : 0;
        const state = choiceState(index);
        const primary = index === 0;
        const delta = record(choice.delta);

        if (typeof delta.content === "string") {
          state.content = (state.content ?? "") + delta.content;
          if (primary && delta.content.length > 0) {
            events.push({ type: "text_delta", text: delta.content });
          }
        }
        const reasoningDelta =
          string(delta.reasoning_content) ?? string(delta.reasoning);
        if (reasoningDelta !== undefined) {
          state.reasoning = (state.reasoning ?? "") + reasoningDelta;
          if (primary && reasoningDelta.length > 0) {
            events.push({ type: "reasoning_delta", text: reasoningDelta });
          }
        }
        // Accumulate opaque reasoning_details verbatim. Fragments of one
        // detail share an index and a type: the delta fields (text, summary)
        // concatenate, and every other field, known to the kernel or not, is
        // kept as it arrives (signatures and encrypted data typically come in
        // the final fragment). A fragment of another type at an index already
        // in use is a different detail and never overwrites the first.
        let detailText = "";
        for (const detailValue of list(delta.reasoning_details)) {
          const detail = record(detailValue);
          const detailIndex = Number.isSafeInteger(detail.index)
            ? (detail.index as number)
            : 0;
          const sameIndex = state.reasoningDetails.get(detailIndex) ?? [];
          // A fragment that names no type (a trailing signature, say)
          // continues the detail the previous fragment at this index went to.
          let accumulated: UnknownRecord | undefined;
          if (typeof detail.type !== "string") {
            accumulated = state.openReasoningDetail.get(detailIndex);
          } else {
            for (let at = sameIndex.length - 1; at >= 0; at -= 1) {
              const candidate = sameIndex[at]!;
              if (
                typeof candidate.type !== "string" ||
                candidate.type === detail.type
              ) {
                accumulated = candidate;
                break;
              }
            }
          }
          if (accumulated === undefined) {
            accumulated = {};
            sameIndex.push(accumulated);
            state.reasoningDetails.set(detailIndex, sameIndex);
          }
          state.openReasoningDetail.set(detailIndex, accumulated);
          for (const [field, value] of Object.entries(detail)) {
            if (field === "index" || value === undefined) continue;
            const prior = Object.hasOwn(accumulated, field)
              ? accumulated[field]
              : undefined;
            if (value === null) {
              // A null is a placeholder for a value still to come; it never
              // erases one that already arrived.
              if (prior === undefined) setOwn(accumulated, field, null);
            } else if (!concatenated.has(field)) {
              setOwn(accumulated, field, value);
            } else if (prior === undefined || prior === null) {
              setOwn(accumulated, field, value);
            } else if (typeof prior === "string" && typeof value === "string") {
              setOwn(accumulated, field, prior + value);
            } else {
              // A delta field is joined from string pieces. A piece of any
              // other type cannot be joined, and replacing what arrived
              // before it would lose that silently.
              throw new TypeError(
                `reasoning_details[${detailIndex}].${field} is a delta field: a piece of type ${jsonTypeName(value)} cannot be joined to one of type ${jsonTypeName(prior)}`,
              );
            }
          }
          if (typeof detail.text === "string") detailText += detail.text;
          accumulated.index = detailIndex;
        }
        if (reasoningDelta === undefined && primary && detailText.length > 0) {
          events.push({ type: "reasoning_delta", text: detailText });
        }
        for (const callValue of list(delta.tool_calls)) {
          const call = record(callValue);
          const callIndex = Number.isSafeInteger(call.index)
            ? (call.index as number)
            : 0;
          const accumulated = state.toolCalls.get(callIndex) ?? {
            arguments: "",
            announced: false,
          };
          const fn = record(call.function);
          if (string(call.id) !== undefined) accumulated.id = call.id as string;
          if (string(call.type) !== undefined)
            accumulated.type = call.type as string;
          if (string(fn.name) !== undefined)
            accumulated.name = fn.name as string;
          if (
            !accumulated.announced &&
            accumulated.id !== undefined &&
            accumulated.name !== undefined
          ) {
            accumulated.announced = true;
            if (primary) {
              events.push({
                type: "tool_call_started",
                id: accumulated.id,
                name: accumulated.name,
              });
            }
          }
          if (typeof fn.arguments === "string" && fn.arguments.length > 0) {
            accumulated.arguments += fn.arguments;
            if (primary && accumulated.id !== undefined) {
              events.push({
                type: "tool_call_arguments_delta",
                id: accumulated.id,
                delta: fn.arguments,
              });
            }
          }
          state.toolCalls.set(callIndex, accumulated);
        }
        const finish = string(choice.finish_reason);
        if (finish !== undefined) {
          state.finishReason = finish;
          if (primary && !state.completed) {
            state.completed = true;
            events.push({ type: "stream_completed", finishReason: finish });
          }
        }
      }
      return events;
    },

    response() {
      if (envelope === null) return null;
      const encoded = [...choices.entries()]
        .sort((left, right) => left[0] - right[0])
        .map(([index, state]) => ({
          index,
          finish_reason: state.finishReason,
          message: {
            role: "assistant",
            content: state.content === "" ? null : state.content,
            ...(state.reasoning === null || state.reasoning.length === 0
              ? {}
              : { reasoning: state.reasoning }),
            ...(state.reasoningDetails.size === 0
              ? {}
              : {
                  reasoning_details: [...state.reasoningDetails.entries()]
                    .sort((left, right) => left[0] - right[0])
                    .flatMap(([, details]) => details),
                }),
            ...(state.toolCalls.size === 0
              ? {}
              : {
                  tool_calls: [...state.toolCalls.entries()]
                    .sort((left, right) => left[0] - right[0])
                    .map(([callIndex, call]) => ({
                      index: callIndex,
                      ...(call.id === undefined ? {} : { id: call.id }),
                      type: call.type ?? "function",
                      function: {
                        ...(call.name === undefined ? {} : { name: call.name }),
                        arguments: call.arguments,
                      },
                    })),
                }),
          },
        }));
      return {
        ...envelope,
        object: "chat.completion",
        choices: encoded,
        ...(usage === undefined ? {} : { usage }),
      };
    },
  };
}
