/**
 * Deterministic stand-ins for tests and examples: a runtime with counter ids
 * and a fixed clock, and a model that replays a script. Portable and
 * dependency-free like the rest of the core. Nothing here is used by the
 * kernel itself; it exists so an adopter's first test does not have to
 * hand-write a `NormalizedModelResponse`.
 *
 * Import it from `@sagapranav/harness-kernel/testing`. The package root does
 * not export these names: a runtime whose ids repeat must not be reachable
 * from production code by accident. `userMessage()`, which production code
 * does use, is in the root and in `@sagapranav/harness-kernel/projection`.
 */
import type { ModelInvoker, ModelRequest } from "./loop.js";
import type {
  CanonicalMessage,
  ContentBlock,
  Metadata,
  ModelStopReason,
  NormalizedModelResponse,
  TokenUsage,
} from "./protocol.js";
import { defaultRuntime, type RuntimeServices } from "./runtime.js";

/** The clock reading of `fixedRuntime()` when no `now` is given. */
export const FIXED_RUNTIME_NOW = "2026-01-01T00:00:00.000Z";

/** Options of `fixedRuntime()`. */
export interface FixedRuntimeOptions {
  /** The timestamp every `nowIso()` call returns. Default `FIXED_RUNTIME_NOW`. */
  now?: string;
}

/**
 * A `RuntimeServices` that makes journals reproducible: `createId(prefix)`
 * returns `<prefix>_<n>` (`id_<n>` without a prefix) from one counter that
 * starts at 1 and is shared by every prefix, and `nowIso()` always returns
 * the same instant. `sha256` is the real one from `defaultRuntime`, so
 * artifact digests stay correct.
 *
 * Each call returns a fresh counter. Pass the same instance to the storage,
 * `SessionManager`, `runAgentLoop({ runtime })` and `scriptedModel()` of one
 * test so the ids it produces are the same on every run. Ids repeat across
 * instances and processes, so do not use it outside tests.
 *
 * Reproducible means: the same calls in the same order give the same ids.
 * The loop starts the tool calls of one turn together and journals each
 * receipt when its executor settles, so a journal is the same on every run
 * only when the tool executors settle in a fixed order. Executors that
 * finish in a different order from run to run (real I/O, timers of varying
 * length) put their `action.completed` events in that order, with event
 * ids from the shared counter to match, and give a different journal each
 * time. Make the executors of a test settle in call order, or compare
 * journals by something that does not depend on that order.
 */
export function fixedRuntime(
  options: FixedRuntimeOptions = {},
): RuntimeServices {
  const now = options.now ?? FIXED_RUNTIME_NOW;
  if (typeof now !== "string" || Number.isNaN(Date.parse(now))) {
    throw new TypeError("fixedRuntime now must be an ISO-compatible timestamp");
  }
  let counter = 0;
  return {
    createId: (prefix) => `${prefix ?? "id"}_${(counter += 1)}`,
    nowIso: () => now,
    sha256: (value) => defaultRuntime.sha256(value),
  };
}

/** One tool call of a scripted reply. */
export interface ScriptedToolCall {
  /** Default: `runtime.createId("call")`. */
  id?: string;
  name: string;
  /** Default `{}`. */
  input?: unknown;
  /**
   * Marks the call's arguments as not having parsed, the way a normalizer
   * reports a call cut off mid-arguments. The loop rejects such a response
   * unless `recoverMalformedToolCalls` is set.
   */
  inputParseError?: string;
}

/**
 * One model reply, given tersely. Every field is optional; the helper fills
 * the message id and timestamp from the runtime and the telemetry from the
 * request's config.
 */
export interface ScriptedReply {
  /** A text block, placed before any tool call. Omitted or `""`: no text. */
  text?: string;
  /** Tool calls, in order, after the text. */
  toolCalls?: ScriptedToolCall[];
  /**
   * The exact content blocks of the message. When set, `text` and
   * `toolCalls` are ignored. The message gets a copy, so a reply used twice
   * or an array shared by two replies gives each message its own blocks.
   */
  content?: ContentBlock[];
  /**
   * Default `tool_use` when the message has a tool call, otherwise `end`.
   * Set `length` for a reply cut off at the output limit.
   */
  stopReason?: ModelStopReason;
  /**
   * Merged over the script's default usage (`{ inputTokens: 0,
   * outputTokens: 0 }` unless `ScriptedModelOptions.usage` says otherwise).
   */
  usage?: Partial<TokenUsage>;
  /** `telemetry.costUsd`. Omitted: the reply reports no cost. */
  costUsd?: number;
  /** `telemetry.latencyMs`. Default: the script's, which defaults to 0. */
  latencyMs?: number;
  /** `message.metadata`. */
  metadata?: Metadata;
  /**
   * Makes the invocation throw instead of answering. A string is thrown as
   * `new Error(string)`; any other value is thrown as it is, so a script can
   * throw a `ModelCallError` or anything a retry hook should see.
   */
  throws?: unknown;
}

/**
 * What one invocation answers with:
 *
 * - a `ScriptedReply`, which the helper completes into a response;
 * - a bare string, the same as `{ text }`;
 * - a complete `NormalizedModelResponse`, returned as a copy with nothing
 *   filled in or changed. Use it for what a `ScriptedReply` cannot say: a
 *   `servedModel`, an `upstreamProvider`, a `requestId`, a
 *   `providerSnapshot`, blocks with `providerMetadata`. A value counts as a
 *   complete response when it has both a `message` and a `telemetry`
 *   property.
 */
export type ScriptedAnswer = string | ScriptedReply | NormalizedModelResponse;

/**
 * One entry of a script: a `ScriptedAnswer`, or a function that builds one
 * from the request, for a model that has to react to what it is shown.
 * `call` is the zero-based index of the invocation. The function may be
 * async, and may send stream events before it answers by calling
 * `request.onStream?.(event)`, which is how the loop's `onModelStream` is
 * exercised.
 */
export type ScriptedReplyInput =
  | ScriptedAnswer
  | ((
      request: ModelRequest,
      call: number,
    ) => ScriptedAnswer | Promise<ScriptedAnswer>);

/** Options of `scriptedModel()`. */
export interface ScriptedModelOptions {
  /**
   * Source of message ids, timestamps and default tool call ids. Default
   * `defaultRuntime`; pass the test's `fixedRuntime()` for reproducible
   * journals.
   */
  runtime?: RuntimeServices;
  /** Usage of a reply that gives none. Default zero input and output. */
  usage?: TokenUsage;
  /** Latency of a reply that gives none. Default 0. */
  latencyMs?: number;
  /**
   * Whether `seen` records the context of each invocation. Default true.
   * `seen` keeps a copy of every context for as long as the model object
   * lives, which grows with the square of a long run; set false for a long
   * script whose contexts no assertion reads. `seen` then stays empty.
   */
  recordSeen?: boolean;
}

/** A `ModelInvoker` that replays a script and records what it was asked. */
export interface ScriptedModel extends ModelInvoker {
  /**
   * The context messages each invocation was shown, in call order, copied
   * at the time of the call. `seen.length` is the number of invocations so
   * far, including ones that threw. Arrays and plain objects are copied at
   * every depth; anything else a test put in a message (a function, a class
   * instance) is kept as the same value, so recording never throws. It
   * holds every context until the model object is dropped; with
   * `recordSeen: false` it stays empty.
   */
  readonly seen: CanonicalMessage[][];
}

function buildResponse(
  reply: ScriptedReply,
  request: ModelRequest,
  runtime: RuntimeServices,
  defaults: { usage: TokenUsage; latencyMs: number },
): NormalizedModelResponse {
  const id = runtime.createId("msg");
  const createdAt = runtime.nowIso();
  const content: ContentBlock[] =
    reply.content !== undefined
      ? deepCopy(reply.content)
      : [
          ...(reply.text === undefined || reply.text === ""
            ? []
            : [{ type: "text" as const, text: reply.text }]),
          ...(reply.toolCalls ?? []).map((call): ContentBlock => ({
            type: "tool_call",
            id: call.id ?? runtime.createId("call"),
            name: call.name,
            input: call.input === undefined ? {} : call.input,
            ...(call.inputParseError === undefined
              ? {}
              : { inputParseError: call.inputParseError }),
          })),
        ];
  const hasToolCall = content.some((block) => block.type === "tool_call");
  return {
    message: {
      id,
      role: "assistant",
      createdAt,
      content,
      ...(reply.metadata === undefined ? {} : { metadata: reply.metadata }),
    },
    telemetry: {
      provider: request.config.provider.provider,
      model: request.config.provider.model,
      latencyMs: reply.latencyMs ?? defaults.latencyMs,
      stopReason: reply.stopReason ?? (hasToolCall ? "tool_use" : "end"),
      usage: { ...defaults.usage, ...reply.usage },
      ...(reply.costUsd === undefined ? {} : { costUsd: reply.costUsd }),
    },
  };
}

/**
 * A `ModelInvoker` for tests and examples. `script` is the list of entries,
 * one per invocation in order, or a single function called for every
 * invocation. A `ScriptedReply` (or a string) becomes a complete
 * `NormalizedModelResponse`:
 *
 * - `message.id` is `runtime.createId("msg")` and `message.createdAt` is
 *   `runtime.nowIso()`, taken in that order before any default tool call id;
 * - `telemetry.provider` and `telemetry.model` are the request's
 *   `config.provider`, so the reply matches whatever config the loop runs;
 * - `stopReason`, `usage`, `latencyMs` and `costUsd` come from the reply or
 *   the defaults described on `ScriptedReply`.
 *
 * An entry that is already a complete `NormalizedModelResponse`, or a
 * function that returns one, is answered with a copy of it as it is: the
 * helper takes no id from the runtime for it and fills nothing in.
 *
 * The script must have an entry for every invocation. One past the end of
 * a list throws `Error("model script exhausted: the script has <n> entries
 * and this is invocation <n + 1>")`, which the loop journals as a failed
 * model call like any other throw and, without a retry hook, ends the loop
 * call `failed`. A function script never runs out. Nothing is validated: a
 * reply may be deliberately malformed to exercise the loop's protocol
 * checks. The abort signal is ignored.
 *
 * ```ts
 * const runtime = fixedRuntime();
 * const model = scriptedModel(
 *   [{ toolCalls: [{ name: "lookup" }] }, "The tool returned 42."],
 *   { runtime },
 * );
 * ```
 */
export function scriptedModel(
  script:
    | ScriptedReplyInput[]
    | ((
        request: ModelRequest,
        call: number,
      ) => ScriptedAnswer | Promise<ScriptedAnswer>),
  options: ScriptedModelOptions = {},
): ScriptedModel {
  const runtime = options.runtime ?? defaultRuntime;
  const defaults = {
    usage: options.usage ?? { inputTokens: 0, outputTokens: 0 },
    latencyMs: options.latencyMs ?? 0,
  };
  const recordSeen = options.recordSeen !== false;
  const seen: CanonicalMessage[][] = [];
  let invocations = 0;
  return {
    seen,
    async invoke(request) {
      const call = invocations;
      invocations += 1;
      if (recordSeen) seen.push(deepCopy(request.context.messages));
      const entry = typeof script === "function" ? script : script[call];
      if (entry === undefined) {
        throw new Error(
          `model script exhausted: the script has ${(script as unknown[]).length} entries and this is invocation ${call + 1}`,
        );
      }
      const resolved =
        typeof entry === "function" ? await entry(request, call) : entry;
      if (isCompleteResponse(resolved)) return deepCopy(resolved);
      const reply: ScriptedReply =
        typeof resolved === "string" ? { text: resolved } : resolved;
      if (reply.throws !== undefined) {
        throw typeof reply.throws === "string"
          ? new Error(reply.throws)
          : reply.throws;
      }
      return buildResponse(reply, request, runtime, defaults);
    },
  };
}

/** A script entry that is a whole response and not a terse reply. */
function isCompleteResponse(
  value: ScriptedAnswer,
): value is NormalizedModelResponse {
  return (
    typeof value === "object" &&
    value !== null &&
    "message" in value &&
    "telemetry" in value
  );
}

/**
 * A deep copy of arrays and plain objects. Every other value is kept as it
 * is: a test may put something in a message that no cloning algorithm
 * accepts (a function, say) to see what the loop does with it, and the
 * helper must not be the thing that throws. Shared and cyclic references
 * are preserved.
 */
function deepCopy<T>(value: T, copies = new Map<object, unknown>()): T {
  if (typeof value !== "object" || value === null) return value;
  const known = copies.get(value);
  if (known !== undefined) return known as T;
  if (Array.isArray(value)) {
    const copy: unknown[] = [];
    copies.set(value, copy);
    for (const item of value) copy.push(deepCopy(item, copies));
    return copy as T;
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return value;
  const copy: Record<string, unknown> = {};
  copies.set(value, copy);
  for (const [key, item] of Object.entries(value)) {
    copy[key] = deepCopy(item, copies);
  }
  return copy as T;
}
