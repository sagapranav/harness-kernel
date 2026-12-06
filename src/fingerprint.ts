import { canonicalJson } from "./json.js";
import type { CanonicalMessage, ImmutableRunConfig } from "./protocol.js";
import { defaultRuntime, type RuntimeServices } from "./runtime.js";

/**
 * A compact identity for one model request, split along the layers a provider
 * prompt cache is keyed on: tool definitions, then the system prompt, then the
 * message history. Two requests with equal layers present the same cacheable
 * prefix; the first layer that differs is where a cache stops being reusable.
 */
export interface ContextFingerprint {
  /** SHA-256 of the canonical tool definitions, in their configured order. */
  tools: string;
  /** SHA-256 of the canonical system prompt (`null` when there is none). */
  system: string;
  messages: {
    count: number;
    /** Rolling chain hash through the last message; see `messageChainHash`. */
    hash: string;
  };
}

export type FingerprintLayer = "none" | "tools" | "system" | "history";

export interface FingerprintComparison {
  /** The first layer, in cache order, that differs from the previous call. */
  layer: FingerprintLayer;
  /**
   * `unchanged`: the same messages. `extended`: every previous message is
   * still present, unchanged and in place, with new ones after it — the
   * append-only shape a prompt cache rewards. `rewritten`: at least one
   * previous message changed, moved, or disappeared.
   */
  history: "unchanged" | "extended" | "rewritten";
}

const CHAIN_SEED = "harness-kernel/context-fingerprint/v1";

function digest(runtime: RuntimeServices, text: string): Promise<string> {
  return runtime.sha256(new TextEncoder().encode(text));
}

/**
 * Only what a provider encoder sends is hashed: role and content. Message id,
 * creation time, origin provider, and message-level metadata are bookkeeping
 * that never reaches the wire, so a projector that re-mints them does not look
 * like a rewrite.
 */
function canonicalMessage(message: CanonicalMessage): string {
  return canonicalJson({ role: message.role, content: message.content });
}

/**
 * Rolling hash of the first `count` messages (all of them by default):
 * `h_0 = sha256(seed)` and `h_i = sha256(h_{i-1} || canonical(message_i))`,
 * where every `h` is lowercase hex and `canonical` is key-sorted JSON of the
 * message's role and content. Because each link commits to everything before
 * it, a stored `{ count, hash }` can be checked against any longer list by
 * hashing only that list's first `count` messages.
 */
export async function messageChainHash(
  messages: CanonicalMessage[],
  runtime: RuntimeServices = defaultRuntime,
  count: number = messages.length,
): Promise<string> {
  if (!Number.isSafeInteger(count) || count < 0 || count > messages.length) {
    throw new TypeError(
      "message chain count must be an integer within the message list",
    );
  }
  let hash = await digest(runtime, CHAIN_SEED);
  for (let index = 0; index < count; index += 1) {
    hash = await digest(runtime, hash + canonicalMessage(messages[index]!));
  }
  return hash;
}

/**
 * Fingerprints the request a model call is about to make. Serialisation is
 * deterministic (object keys sorted, array order kept) and hashing comes from
 * the injected runtime, so equal inputs give equal fingerprints on any host.
 * Values that cannot round-trip through JSON throw, as they would on append.
 */
export async function fingerprintContext(
  config: Pick<ImmutableRunConfig, "tools" | "systemPrompt">,
  messages: CanonicalMessage[],
  runtime: RuntimeServices = defaultRuntime,
): Promise<ContextFingerprint> {
  return {
    tools: await digest(runtime, canonicalJson(config.tools)),
    system: await digest(runtime, canonicalJson(config.systemPrompt ?? null)),
    messages: {
      count: messages.length,
      hash: await messageChainHash(messages, runtime),
    },
  };
}

export function isContextFingerprint(
  value: unknown,
): value is ContextFingerprint {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return false;
  const candidate = value as Partial<ContextFingerprint>;
  const messages = candidate.messages as
    Partial<ContextFingerprint["messages"]> | undefined;
  return (
    typeof candidate.tools === "string" &&
    typeof candidate.system === "string" &&
    typeof messages === "object" &&
    messages !== null &&
    Number.isSafeInteger(messages.count) &&
    (messages.count as number) >= 0 &&
    typeof messages.hash === "string"
  );
}

/**
 * Compares the fingerprint of the previous model call with the next one.
 * `nextMessages` must be the list `next` was computed from. The whole list
 * is re-hashed: its prefix decides whether the previous history survives
 * intact, and its end must reproduce `next.messages.hash`, so a mismatched
 * list is rejected instead of being reported as a clean extension.
 *
 * `layer` reports the first difference in cache order (tools, system, then
 * history) and `history` is always reported, so a tool change that also
 * rewrote the transcript is visible as `{ layer: "tools", history:
 * "rewritten" }`. A healthy growing conversation reads `{ layer: "history",
 * history: "extended" }`.
 */
export async function compareFingerprints(
  previous: ContextFingerprint,
  next: ContextFingerprint,
  nextMessages: CanonicalMessage[],
  runtime: RuntimeServices = defaultRuntime,
): Promise<FingerprintComparison> {
  const mismatch = new TypeError(
    "nextMessages must be the message list the next fingerprint was computed from",
  );
  if (nextMessages.length !== next.messages.count) throw mismatch;
  // One pass over the chain, noting the link where the previous list ended.
  let hash = await digest(runtime, CHAIN_SEED);
  let prefix = previous.messages.count === 0 ? hash : null;
  for (const [index, message] of nextMessages.entries()) {
    hash = await digest(runtime, hash + canonicalMessage(message));
    if (index + 1 === previous.messages.count) prefix = hash;
  }
  if (hash !== next.messages.hash) throw mismatch;
  const history: FingerprintComparison["history"] =
    prefix !== previous.messages.hash
      ? "rewritten"
      : next.messages.count === previous.messages.count
        ? "unchanged"
        : "extended";
  const layer: FingerprintLayer =
    next.tools !== previous.tools
      ? "tools"
      : next.system !== previous.system
        ? "system"
        : history === "unchanged"
          ? "none"
          : "history";
  return { layer, history };
}
