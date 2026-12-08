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
  /**
   * Actions begun: the number of `action.started` events. An action is
   * counted once whether it has no receipt yet, one, or several (a `pending`
   * or `unknown` receipt that the host later reconciled). It equals
   * `measureBudgetUsage(events).actions` for the whole journal. Calls the
   * gate denied or held, and malformed calls answered without running, never
   * start and are not counted.
   */
  actionCalls: number;
  /**
   * `action.completed` events whose receipt is `failed`. An executor that
   * threw is one of them. A `pending` or `unknown` receipt is not a failure;
   * if it is reconciled to `failed`, that receipt counts once.
   */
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
   * Sum of the cost figures that were journaled: `telemetry.costUsd` of each
   * `model.call.completed`, or, for a response the loop rejected and
   * journaled with `responseTelemetry`, that telemetry's `costUsd`, or, for
   * an invocation that threw a `ModelCallError`, its
   * `failure.telemetry.costUsd`. A call
   * with no figure adds nothing, so this is a lower bound whenever
   * `unpricedModelCalls` is above zero, and `0` alone does not mean the
   * session was free. It equals `measureBudgetUsage(events).costUsd` for the
   * whole journal with no pricing hook.
   */
  costUsd: number;
  /**
   * Model calls that may have been billed and whose cost is not in
   * `costUsd`: the calls `measureBudgetUsage(events).unpriced` lists for the
   * whole journal with no pricing hook. That is a completed call with no
   * `costUsd`, a rejected response with no usable cost, and a call lost to a
   * crash (`model.call.interrupted`, phase `invoke`). An invocation that
   * threw is counted here only when it threw a `ModelCallError` that said
   * the call consumed something and gave no cost that can be read: usage
   * above zero with no `costUsd`, or a `failure.unpriced` reason. Such a
   * call is in `thrownModelCalls` as well. Zero means `costUsd` is every
   * cost the journal can know.
   */
  unpricedModelCalls: number;
  /**
   * `model.call.completed` events that record an invocation that threw: an
   * `error`, no `responseTelemetry`, and no `model.protocol.error` after it.
   * Every such call is counted, whatever is known of its cost. No response
   * arrived, so there is nothing to price; the loop's budget counts these
   * as free, and so does this projection, unless the host threw a
   * `ModelCallError` that said what the failed call consumed: a
   * `telemetry.costUsd` is in `costUsd`, and consumption with no readable
   * cost also counts the call in `unpricedModelCalls`. They are still in
   * `modelCalls` and in `stopReasons.error`, and the tokens and latency a
   * `ModelCallError` reported are in the token sums and `latencyMs`.
   */
  thrownModelCalls: number;
  /**
   * Fold bookkeeping, not a metric: true while the latest
   * `model.call.completed` is counted in `thrownModelCalls` with no cost
   * figure and is not already in `unpricedModelCalls`. A
   * `model.protocol.error` that follows means a response did arrive and was
   * rejected, and moves that call to `unpricedModelCalls`.
   */
  lastModelCallThrown: boolean;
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

/**
 * What one `model.call.completed` event says about cost, read the way the
 * loop's budget reads it when it has no pricing hook: a journaled figure, an
 * invocation that threw (nothing to price), or a call that may have been
 * billed with no figure recorded.
 */
function completedCallCost(data: Record<string, unknown>): {
  /**
   * The journaled figures, in the order the budget adds them; empty when
   * the event carries none.
   */
  costs: number[];
  /** The invocation threw: no response arrived. */
  thrown: boolean;
  /**
   * The invocation threw a `ModelCallError` that said the call consumed
   * something and gave no cost that can be read: `failure.unpriced`, or
   * usage above zero with no `costUsd`.
   */
  thrownUnpriced: boolean;
} {
  const failed = typeof data.error === "string";
  // A rejected response carries its real telemetry here when a budget was
  // configured; `telemetry` is then the zero placeholder.
  const rejected = failed && "responseTelemetry" in data;
  const thrown = failed && !rejected;
  const figure = (source: unknown): number | null => {
    const cost = record(source).costUsd;
    return typeof cost === "number" && Number.isFinite(cost) && cost >= 0
      ? cost
      : null;
  };
  const journaled = figure(rejected ? data.responseTelemetry : data.telemetry);
  // A thrown call's `telemetry` is a placeholder. What the host observed
  // before the failure, if it threw a ModelCallError, is `failure.telemetry`
  // and is counted on top.
  const failure = record(data.failure);
  const observed = thrown ? figure(failure.telemetry) : null;
  const costs = [journaled, observed].filter(
    (cost): cost is number => cost !== null,
  );
  const usage = record(record(failure.telemetry).usage);
  const reportsUsage = [
    "inputTokens",
    "outputTokens",
    "cacheReadTokens",
    "cacheWriteTokens",
    "reasoningTokens",
  ].some(
    (key) => Number.isSafeInteger(usage[key]) && (usage[key] as number) > 0,
  );
  return {
    costs,
    thrown,
    thrownUnpriced:
      thrown &&
      costs.length === 0 &&
      (typeof failure.unpriced === "string" || reportsUsage),
  };
}

/**
 * What a thrown call's `failure` adds to the token and latency sums: the
 * figures a `ModelCallError` carried, each only when it is a usable number.
 */
function failureFigures(data: Record<string, unknown>): {
  latencyMs: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
} {
  const failure = record(data.failure);
  const usage = record(record(failure.telemetry).usage);
  const tokens = (value: unknown): number =>
    Number.isSafeInteger(value) && (value as number) >= 0
      ? (value as number)
      : 0;
  const latency = failure.latencyMs;
  return {
    latencyMs:
      typeof latency === "number" && Number.isFinite(latency) && latency >= 0
        ? latency
        : 0,
    inputTokens: tokens(usage.inputTokens),
    outputTokens: tokens(usage.outputTokens),
    cacheReadTokens: tokens(usage.cacheReadTokens),
    cacheWriteTokens: tokens(usage.cacheWriteTokens),
    reasoningTokens: tokens(usage.reasoningTokens),
  };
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
  const usage = telemetryCacheUsage(telemetry);
  if (usage === null) {
    return { ...state, unattributedCalls: state.unattributedCalls + 1 };
  }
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
 * Version 2 added the `cache` section and `unpricedModelCalls`. Version 3
 * makes the cost figures agree with the loop's budget: `unpricedModelCalls`
 * no longer counts an invocation that threw (those are `thrownModelCalls`)
 * and now counts a call lost to a crash, and `costUsd` includes the cost a
 * rejected response reported. Snapshots are keyed by version, so a stored
 * view of an earlier version is rebuilt from the journal instead of being
 * extended with figures that would miss or misread its earlier calls.
 * Version 4 reads the `failure` a thrown `ModelCallError` leaves on its
 * `model.call.completed` event: `failure.telemetry.costUsd` is added to
 * `costUsd`, `failure.telemetry.usage` to the token sums, and
 * `failure.latencyMs` to `latencyMs`, and a thrown call whose `failure`
 * reports consumption with no readable cost is counted in
 * `unpricedModelCalls`. `thrownModelCalls` now counts every invocation
 * that threw; version 3 left out one whose own placeholder `telemetry`
 * carried a `costUsd`, a shape the loop never writes. A journal the loop
 * wrote before `failure` existed folds to the same model-call figures under
 * versions 3 and 4. Version 4 also counts `actionCalls`
 * from `action.started` instead of `action.completed`, so an action with two
 * receipts (reconciled after `pending` or `unknown`) is one action, as it is
 * for the budget, and an action with no receipt yet is counted.
 */
export const telemetryProjection: ProjectionDefinition<TelemetrySummary> = {
  name: "telemetry",
  version: 4,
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
    thrownModelCalls: 0,
    lastModelCallThrown: false,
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
    if (event.type === EVENT_TYPES.modelCallStarted) {
      return state.lastModelCallThrown
        ? { ...state, lastModelCallThrown: false }
        : state;
    }
    if (event.type === EVENT_TYPES.modelCallInterrupted) {
      // The request may have reached the provider and been billed; the crash
      // took the response, and with it any figure.
      return record(event.data).phase === "invoke"
        ? { ...state, unpricedModelCalls: state.unpricedModelCalls + 1 }
        : state;
    }
    if (event.type === EVENT_TYPES.modelProtocolError) {
      // The failure before this event was a response that arrived and was
      // rejected, not an invocation that threw.
      return state.lastModelCallThrown
        ? {
            ...state,
            thrownModelCalls: state.thrownModelCalls - 1,
            unpricedModelCalls: state.unpricedModelCalls + 1,
            lastModelCallThrown: false,
          }
        : state;
    }
    if (event.type === EVENT_TYPES.modelCallCompleted) {
      const data = record(event.data);
      const cost = completedCallCost(data);
      // A thrown call is free unless the host said what it consumed: a
      // cost is added, and consumption with no readable cost is unpriced.
      // Any other call with no figure may have been billed.
      const priced = cost.costs.length > 0;
      const counted: TelemetrySummary = {
        ...state,
        costUsd: cost.costs.reduce(
          (sum, figure) => sum + figure,
          state.costUsd,
        ),
        unpricedModelCalls:
          state.unpricedModelCalls +
          ((!priced && !cost.thrown) || cost.thrownUnpriced ? 1 : 0),
        thrownModelCalls: state.thrownModelCalls + (cost.thrown ? 1 : 0),
        lastModelCallThrown: cost.thrown && !priced && !cost.thrownUnpriced,
      };
      const telemetry = modelTelemetry(event);
      // An event with no telemetry has no usage to add, but it is still a
      // call whose cost is unknown.
      if (telemetry === null) return counted;
      // The placeholder telemetry of a thrown call is all zeros; what the
      // host observed before the failure is added on top of it.
      const observed = cost.thrown ? failureFigures(data) : null;
      return {
        ...counted,
        modelCalls: state.modelCalls + 1,
        inputTokens:
          state.inputTokens +
          telemetry.usage.inputTokens +
          (observed?.inputTokens ?? 0),
        outputTokens:
          state.outputTokens +
          telemetry.usage.outputTokens +
          (observed?.outputTokens ?? 0),
        cacheReadTokens:
          state.cacheReadTokens +
          (telemetry.usage.cacheReadTokens ?? 0) +
          (observed?.cacheReadTokens ?? 0),
        cacheWriteTokens:
          state.cacheWriteTokens +
          (telemetry.usage.cacheWriteTokens ?? 0) +
          (observed?.cacheWriteTokens ?? 0),
        reasoningTokens:
          state.reasoningTokens +
          (telemetry.usage.reasoningTokens ?? 0) +
          (observed?.reasoningTokens ?? 0),
        latencyMs:
          state.latencyMs + telemetry.latencyMs + (observed?.latencyMs ?? 0),
        stopReasons: {
          ...state.stopReasons,
          [telemetry.stopReason]:
            (state.stopReasons[telemetry.stopReason] ?? 0) + 1,
        },
        cache: foldCache(state.cache, telemetry),
      };
    }
    if (event.type === EVENT_TYPES.actionStarted) {
      return { ...state, actionCalls: state.actionCalls + 1 };
    }
    if (event.type === EVENT_TYPES.actionCompleted) {
      const receipt = record(record(event.data).receipt);
      return receipt.status === "failed"
        ? { ...state, actionFailures: state.actionFailures + 1 }
        : state;
    }
    return state;
  },
};
