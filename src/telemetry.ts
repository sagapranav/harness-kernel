import type {
  InputTokenAccounting,
  JournalEvent,
  ModelTelemetry,
  TokenUsage,
} from "./protocol.js";
import type { ProjectionDefinition } from "./projection.js";
import { EVENT_TYPES } from "./projection.js";

/**
 * One provider-independent reading of a call's input tokens. The three parts
 * are disjoint and sum to `totalInputTokens`.
 */
export interface CacheUsage {
  /** Input tokens neither read from nor written to the prompt cache. */
  uncachedInputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** The full prompt size the model processed. */
  totalInputTokens: number;
  /** `cacheReadTokens / totalInputTokens`; null when there was no input. */
  hitRatio: number | null;
}

/** Session-level cache figures folded by `telemetryProjection`. */
export interface CacheHealthSummary {
  /** Model calls included in the figures below. */
  attributedCalls: number;
  /**
   * Model calls that reported cache tokens but whose input accounting could
   * not be determined (or contradicted its provider). They are excluded from
   * every figure below instead of being guessed.
   */
  unattributedCalls: number;
  uncachedInputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalInputTokens: number;
  /** `cacheReadTokens / totalInputTokens`; null when there was no input. */
  hitRatio: number | null;
  /** Attributed calls that read at least one token from the cache. */
  callsWithCacheRead: number;
  /** Attributed calls that wrote at least one token to the cache. */
  callsWithCacheWrite: number;
  /** Cache writes by lifetime, for calls whose provider reported the split. */
  cacheWriteTokensByTtl: Record<string, number>;
}

export interface TelemetrySummary {
  modelCalls: number;
  actionCalls: number;
  actionFailures: number;
  /**
   * Sum of `TokenUsage.inputTokens` as each provider reported it. Providers
   * disagree on whether that includes cached tokens, so across providers this
   * is not a prompt size; read `cache.totalInputTokens` for that.
   */
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  /**
   * Sum of the `costUsd` figures that were journaled. A call with none adds
   * nothing, so this is a lower bound whenever `unpricedModelCalls` is above
   * zero, and `0` alone does not mean the session was free.
   */
  costUsd: number;
  /**
   * `model.call.completed` events whose telemetry carries no `costUsd`. This
   * includes failed attempts, which are journaled with placeholder telemetry.
   * Zero means every completed call contributed a cost to `costUsd`.
   */
  unpricedModelCalls: number;
  latencyMs: number;
  stopReasons: Record<string, number>;
  cache: CacheHealthSummary;
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function modelTelemetry(event: JournalEvent): ModelTelemetry | null {
  const telemetry = record(event.data).telemetry;
  return typeof telemetry === "object" && telemetry !== null
    ? (telemetry as ModelTelemetry)
    : null;
}

function count(value: unknown): number | null {
  if (value === undefined) return 0;
  return Number.isSafeInteger(value) && (value as number) >= 0
    ? (value as number)
    : null;
}

/**
 * Breaks one call's input tokens into uncached, cache-read, and cache-write
 * parts under the given accounting, so the result means the same thing for
 * every provider. Returns null when the usage is not a set of non-negative
 * integers, or when `cache_inclusive` usage reports more cache tokens than
 * input tokens: the figures contradict the accounting and are not guessed.
 */
export function cacheUsage(
  usage: TokenUsage,
  accounting: InputTokenAccounting,
): CacheUsage | null {
  if (accounting !== "cache_inclusive" && accounting !== "cache_exclusive") {
    throw new TypeError(
      'accounting must be "cache_inclusive" or "cache_exclusive"',
    );
  }
  const source = record(usage);
  const input = count(source.inputTokens);
  const read = count(source.cacheReadTokens);
  const write = count(source.cacheWriteTokens);
  if (
    source.inputTokens === undefined ||
    input === null ||
    read === null ||
    write === null
  ) {
    return null;
  }
  if (accounting === "cache_inclusive" && read + write > input) return null;
  const uncached =
    accounting === "cache_inclusive" ? input - read - write : input;
  const total = accounting === "cache_inclusive" ? input : input + read + write;
  return {
    uncachedInputTokens: uncached,
    cacheReadTokens: read,
    cacheWriteTokens: write,
    totalInputTokens: total,
    hitRatio: total === 0 ? null : read / total,
  };
}

/**
 * The input accounting of recorded telemetry: the adapter's explicit
 * `usage.inputAccounting` when present, otherwise the convention of the
 * built-in normalizer named by `telemetry.provider`. Returns null for any
 * other provider name; the kernel does not guess.
 */
export function inputTokenAccounting(
  telemetry: Pick<ModelTelemetry, "provider" | "usage">,
): InputTokenAccounting | null {
  const declared = record(telemetry.usage).inputAccounting;
  if (declared === "cache_inclusive" || declared === "cache_exclusive") {
    return declared;
  }
  switch (telemetry.provider) {
    case "openai":
    case "openai-chat":
      return "cache_inclusive";
    case "anthropic":
      return "cache_exclusive";
    default:
      return null;
  }
}

/**
 * `cacheUsage()` for recorded telemetry. A call that reports no cache tokens
 * reads the same under either accounting, so it resolves for any provider;
 * a call with cache tokens and an undeterminable accounting returns null.
 */
export function telemetryCacheUsage(
  telemetry: Pick<ModelTelemetry, "provider" | "usage">,
): CacheUsage | null {
  const accounting = inputTokenAccounting(telemetry);
  if (accounting !== null) return cacheUsage(telemetry.usage, accounting);
  const usage = record(telemetry.usage);
  if (count(usage.cacheReadTokens) !== 0 || count(usage.cacheWriteTokens) !== 0)
    return null;
  return cacheUsage(telemetry.usage, "cache_exclusive");
}

function foldCache(
  state: CacheHealthSummary,
  telemetry: ModelTelemetry,
): CacheHealthSummary {
  let byTtl = state.cacheWriteTokensByTtl;
  const writes = record(telemetry.usage).cacheWrites;
  if (Array.isArray(writes)) {
    for (const candidate of writes) {
      const detail = record(candidate);
      const tokens = count(detail.tokens);
      if (
        typeof detail.ttl !== "string" ||
        detail.tokens === undefined ||
        tokens === null
      ) {
        continue;
      }
      const prior = Object.hasOwn(byTtl, detail.ttl) ? byTtl[detail.ttl]! : 0;
      byTtl = { ...byTtl, [detail.ttl]: prior + tokens };
    }
  }
  const usage = telemetryCacheUsage(telemetry);
  if (usage === null) {
    return {
      ...state,
      unattributedCalls: state.unattributedCalls + 1,
      cacheWriteTokensByTtl: byTtl,
    };
  }
  const totalInputTokens = state.totalInputTokens + usage.totalInputTokens;
  const cacheReadTokens = state.cacheReadTokens + usage.cacheReadTokens;
  return {
    attributedCalls: state.attributedCalls + 1,
    unattributedCalls: state.unattributedCalls,
    uncachedInputTokens: state.uncachedInputTokens + usage.uncachedInputTokens,
    cacheReadTokens,
    cacheWriteTokens: state.cacheWriteTokens + usage.cacheWriteTokens,
    totalInputTokens,
    hitRatio:
      totalInputTokens === 0 ? null : cacheReadTokens / totalInputTokens,
    callsWithCacheRead:
      state.callsWithCacheRead + (usage.cacheReadTokens > 0 ? 1 : 0),
    callsWithCacheWrite:
      state.callsWithCacheWrite + (usage.cacheWriteTokens > 0 ? 1 : 0),
    cacheWriteTokensByTtl: byTtl,
  };
}

/**
 * Version 2 adds the `cache` section and `unpricedModelCalls`. Snapshots are
 * keyed by version, so a stored version 1 view is rebuilt from the journal
 * instead of being extended with figures that would miss its earlier calls.
 */
export const telemetryProjection: ProjectionDefinition<TelemetrySummary> = {
  name: "telemetry",
  version: 2,
  initial: () => ({
    modelCalls: 0,
    actionCalls: 0,
    actionFailures: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    costUsd: 0,
    unpricedModelCalls: 0,
    latencyMs: 0,
    stopReasons: {},
    cache: {
      attributedCalls: 0,
      unattributedCalls: 0,
      uncachedInputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      totalInputTokens: 0,
      hitRatio: null,
      callsWithCacheRead: 0,
      callsWithCacheWrite: 0,
      cacheWriteTokensByTtl: {},
    },
  }),
  reduce: (state, event) => {
    if (event.type === EVENT_TYPES.modelCallCompleted) {
      const telemetry = modelTelemetry(event);
      if (telemetry === null) return state;
      return {
        ...state,
        modelCalls: state.modelCalls + 1,
        inputTokens: state.inputTokens + telemetry.usage.inputTokens,
        outputTokens: state.outputTokens + telemetry.usage.outputTokens,
        cacheReadTokens:
          state.cacheReadTokens + (telemetry.usage.cacheReadTokens ?? 0),
        cacheWriteTokens:
          state.cacheWriteTokens + (telemetry.usage.cacheWriteTokens ?? 0),
        reasoningTokens:
          state.reasoningTokens + (telemetry.usage.reasoningTokens ?? 0),
        costUsd: state.costUsd + (telemetry.costUsd ?? 0),
        unpricedModelCalls:
          state.unpricedModelCalls + (telemetry.costUsd == null ? 1 : 0),
        latencyMs: state.latencyMs + telemetry.latencyMs,
        stopReasons: {
          ...state.stopReasons,
          [telemetry.stopReason]:
            (state.stopReasons[telemetry.stopReason] ?? 0) + 1,
        },
        cache: foldCache(state.cache, telemetry),
      };
    }
    if (event.type === EVENT_TYPES.actionCompleted) {
      const receipt = record(record(event.data).receipt);
      return {
        ...state,
        actionCalls: state.actionCalls + 1,
        actionFailures:
          state.actionFailures + (receipt.status === "failed" ? 1 : 0),
      };
    }
    return state;
  },
};
