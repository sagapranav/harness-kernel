import { assertArtifactRef } from "./artifacts.js";
import { assertJsonSerializable, cloneJson, jsonEqual } from "./json.js";
import { JournalConflictError, type JournalStore } from "./journal.js";
import {
  AWAITING_AUTHORIZATION_STATUS,
  EVENT_TYPES,
  omitUnansweredToolCalls,
  projectContext,
} from "./projection.js";
import { defaultRuntime, type RuntimeServices } from "./runtime.js";
import type {
  CanonicalMessage,
  ChildResult,
  ContentBlock,
  ContextProjection,
  ImmutableRunConfig,
  JournalEvent,
  SessionDescriptor,
} from "./protocol.js";

function nonEmpty(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function timestamp(value: unknown): value is string {
  return typeof value === "string" && !Number.isNaN(Date.parse(value));
}

export function assertSessionDescriptor(session: SessionDescriptor): void {
  assertJsonSerializable(session);
  if (!nonEmpty(session.id))
    throw new TypeError("session id must not be empty");
  if (!nonEmpty(session.configId))
    throw new TypeError("session config id must not be empty");
  if (!timestamp(session.createdAt))
    throw new TypeError("session createdAt must be a timestamp");
  if (
    (session.parentSessionId === undefined) !==
    (session.forkEventId === undefined)
  ) {
    throw new TypeError(
      "child sessions require both parentSessionId and forkEventId",
    );
  }
  if (
    session.parentSessionId !== undefined &&
    !nonEmpty(session.parentSessionId)
  ) {
    throw new TypeError("parent session id must not be empty");
  }
  if (session.forkEventId !== undefined && !nonEmpty(session.forkEventId))
    throw new TypeError("fork event id must not be empty");
  if (session.purpose !== undefined && typeof session.purpose !== "string")
    throw new TypeError("session purpose must be a string");
}

export function assertRunConfig(config: ImmutableRunConfig): void {
  assertJsonSerializable(config);
  if (!nonEmpty(config.id)) throw new TypeError("config id must not be empty");
  if (!Number.isSafeInteger(config.version) || config.version < 1)
    throw new TypeError("config version must be a positive safe integer");
  if (!timestamp(config.createdAt))
    throw new TypeError("config createdAt must be a timestamp");
  if (!nonEmpty(config.provider?.provider))
    throw new TypeError("config provider must not be empty");
  if (!nonEmpty(config.provider.model))
    throw new TypeError("config model must not be empty");
  if (
    config.provider.endpoint !== undefined &&
    typeof config.provider.endpoint !== "string"
  ) {
    throw new TypeError("config provider endpoint must be a string");
  }
  if (!Array.isArray(config.tools))
    throw new TypeError("config tools must be an array");
  const names = new Set<string>();
  for (const tool of config.tools) {
    if (!nonEmpty(tool?.name))
      throw new TypeError("tool names must not be empty");
    if (names.has(tool.name))
      throw new TypeError(`duplicate tool name: ${tool.name}`);
    names.add(tool.name);
    if (typeof tool.description !== "string")
      throw new TypeError(`tool ${tool.name} description must be a string`);
    if (
      typeof tool.inputSchema !== "object" ||
      tool.inputSchema === null ||
      Array.isArray(tool.inputSchema)
    ) {
      throw new TypeError(`tool ${tool.name} input schema must be an object`);
    }
  }
  if (
    config.maxOutputTokens !== undefined &&
    (!Number.isSafeInteger(config.maxOutputTokens) ||
      config.maxOutputTokens < 1)
  ) {
    throw new TypeError("maxOutputTokens must be a positive safe integer");
  }
  if (
    config.temperature !== undefined &&
    (typeof config.temperature !== "number" ||
      !Number.isFinite(config.temperature))
  ) {
    throw new TypeError("temperature must be a finite number");
  }
}

export function assertChildResult(result: ChildResult): void {
  assertJsonSerializable(result);
  if (!nonEmpty(result.childSessionId))
    throw new TypeError("child session id must not be empty");
  if (!["completed", "failed", "cancelled"].includes(result.status))
    throw new TypeError("child status is invalid");
  if (
    result.conclusion !== undefined &&
    typeof result.conclusion !== "string"
  ) {
    throw new TypeError("child conclusion must be a string");
  }
  if (result.noneFound !== undefined && typeof result.noneFound !== "boolean")
    throw new TypeError("child noneFound must be a boolean");
  if (
    result.confidence !== undefined &&
    (!Number.isFinite(result.confidence) ||
      result.confidence < 0 ||
      result.confidence > 1)
  ) {
    throw new TypeError("child confidence must be between 0 and 1");
  }
  for (const [label, refs] of [
    ["evidenceRefs", result.evidenceRefs],
    ["artifactRefs", result.artifactRefs],
  ] as const) {
    if (!Array.isArray(refs))
      throw new TypeError(`child ${label} must be an array`);
    for (const ref of refs) assertArtifactRef(ref);
  }
}

/** Page size of `SessionCatalog.listSessions()` when `limit` is omitted. */
export const DEFAULT_SESSION_PAGE_SIZE = 100;

export interface SessionListOptions {
  /** Most sessions to return. A positive safe integer; default 100. */
  limit?: number;
  /**
   * The `nextCursor` of the previous page. Omit for the first page. A cursor
   * is opaque and belongs to the catalog that issued it; one the catalog
   * cannot have issued throws.
   */
  cursor?: string;
}

export interface SessionListPage {
  /** At most `limit` descriptors, in listing order. */
  sessions: SessionDescriptor[];
  /**
   * Pass as `cursor` to read on. `null` is the only sign that the listing is
   * complete; a short or empty page with a cursor is not the end.
   */
  nextCursor: string | null;
}

export interface SessionCatalog {
  /** Descriptors and configs are immutable: identical puts are idempotent. */
  putSession(session: SessionDescriptor): Promise<void>;
  getSession(sessionId: string): Promise<SessionDescriptor | null>;
  putConfig(config: ImmutableRunConfig): Promise<void>;
  getConfig(configId: string): Promise<ImmutableRunConfig | null>;
  /**
   * Optional capability: pages through every session descriptor. An adapter
   * that cannot enumerate leaves it undefined, so check before calling.
   *
   * The order is oldest first: ascending by the instant `createdAt` names,
   * ties broken by `id` in Unicode code point order (`compareSessionOrder`).
   * Descriptors are immutable, so that order never changes, and a session
   * that exists for the whole of a traversal is returned exactly once. A
   * session put while a traversal is under way is returned if it sorts after
   * the page already read and is otherwise missed by that traversal; nothing
   * is ever returned twice.
   */
  listSessions?(options?: SessionListOptions): Promise<SessionListPage>;
}

/** Orders two ids by Unicode code point, which is also UTF-8 byte order. */
function compareCodePoints(left: string, right: string): number {
  const length = Math.min(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    let a = left.charCodeAt(index);
    let b = right.charCodeAt(index);
    if (a === b) continue;
    // UTF-16 puts surrogates (astral characters) below U+E000..U+FFFF; move
    // them above so code units compare the way code points do.
    if (a >= 0xd800 && b >= 0xd800) {
      a += a >= 0xe000 ? -0x800 : 0x2000;
      b += b >= 0xe000 ? -0x800 : 0x2000;
    }
    return a - b;
  }
  return left.length - right.length;
}

/**
 * The listing order of `SessionCatalog.listSessions()`: negative when `left`
 * is listed before `right`. Compares the instants the two `createdAt` values
 * name, not their text, then the ids by code point.
 */
export function compareSessionOrder(
  left: Pick<SessionDescriptor, "id" | "createdAt">,
  right: Pick<SessionDescriptor, "id" | "createdAt">,
): number {
  const byTime = Date.parse(left.createdAt) - Date.parse(right.createdAt);
  return byTime !== 0 ? byTime : compareCodePoints(left.id, right.id);
}

// `<createdAt in ms, canonical decimal>:<id>`. One spelling per position, so
// a cursor that was edited or made up does not parse as some other one.
const SESSION_CURSOR = /^(0|-?[1-9]\d*):([\s\S]+)$/;

/**
 * Sorts descriptors into listing order and cuts one page: the paging half of
 * `listSessions()` for an adapter that can enumerate its descriptors. Pass
 * every descriptor of the catalog, not a subset. The cursor it issues names
 * the page's last session, so a later page is unaffected by sessions put in
 * the meantime. The returned descriptors are the ones passed in; an adapter
 * that holds them must copy.
 *
 * Throws `TypeError` for a `limit` that is not a positive safe integer
 * (`null` included; only an omitted `limit` means the default), and for a
 * cursor this function did not issue for these descriptors: one that is not
 * a string, is not in the canonical form, or names no session among them.
 * Descriptors are never deleted, so a cursor that was issued keeps working.
 */
export function selectSessionPage(
  sessions: Iterable<SessionDescriptor>,
  options: SessionListOptions = {},
): SessionListPage {
  const limit =
    options.limit === undefined ? DEFAULT_SESSION_PAGE_SIZE : options.limit;
  if (!Number.isSafeInteger(limit) || limit < 1) {
    throw new TypeError("session list limit must be a positive safe integer");
  }
  const all = [...sessions];
  let position: SessionDescriptor | null = null;
  if (options.cursor !== undefined) {
    const match =
      typeof options.cursor === "string"
        ? SESSION_CURSOR.exec(options.cursor)
        : null;
    const instant = match === null ? Number.NaN : Number(match[1]);
    position =
      all.find(
        (session) =>
          session.id === match?.[2] &&
          Date.parse(session.createdAt) === instant,
      ) ?? null;
    if (position === null) {
      throw new TypeError("session list cursor is not valid");
    }
  }
  const after = position;
  const ordered = all
    .filter(
      (session) => after === null || compareSessionOrder(session, after) > 0,
    )
    .sort(compareSessionOrder);
  const page = ordered.slice(0, limit);
  const last = page.at(-1);
  return {
    sessions: page,
    nextCursor:
      ordered.length > limit && last !== undefined
        ? `${Date.parse(last.createdAt)}:${last.id}`
        : null,
  };
}

export class MemorySessionCatalog implements SessionCatalog {
  private readonly sessions = new Map<string, SessionDescriptor>();
  private readonly configs = new Map<string, ImmutableRunConfig>();

  async putSession(session: SessionDescriptor): Promise<void> {
    assertSessionDescriptor(session);
    const existing = this.sessions.get(session.id);
    if (existing !== undefined) {
      if (!jsonEqual(existing, session)) {
        throw new Error(`immutable session conflict: ${session.id}`);
      }
      return;
    }
    this.sessions.set(session.id, cloneJson(session));
  }

  async getSession(sessionId: string): Promise<SessionDescriptor | null> {
    const session = this.sessions.get(sessionId);
    return session === undefined ? null : cloneJson(session);
  }

  async listSessions(
    options: SessionListOptions = {},
  ): Promise<SessionListPage> {
    const page = selectSessionPage(this.sessions.values(), options);
    return { ...page, sessions: page.sessions.map(cloneJson) };
  }

  async putConfig(config: ImmutableRunConfig): Promise<void> {
    assertRunConfig(config);
    const existing = this.configs.get(config.id);
    if (existing !== undefined && !jsonEqual(existing, config)) {
      throw new ImmutableConfigConflictError(existing, config);
    }
    this.configs.set(config.id, cloneJson(config));
  }

  async getConfig(configId: string): Promise<ImmutableRunConfig | null> {
    const config = this.configs.get(configId);
    return config === undefined ? null : cloneJson(config);
  }
}

/**
 * The error a `SessionCatalog` throws when a config is put under an id that
 * already holds a different one. A config is stored once under its `id` and
 * compared whole, so the error names the top-level fields that differ: a
 * `createdAt` taken from the clock at every start is the usual cause, and
 * the fix is a literal `createdAt`, or a new `id` when the config did change.
 *
 * The message starts with `immutable config conflict: <id>`, as it always
 * has. Test for it with `isImmutableConfigConflictError()`, which also
 * recognises one thrown by another copy of the kernel, and read `configId`
 * and `fields` instead of parsing the message. Exported so that other
 * catalog adapters report the conflict the same way:
 * `throw new ImmutableConfigConflictError(stored, given)`.
 *
 * The constructor throws `TypeError` instead of building an error that
 * names nothing: when either argument is not an object
 * (`ImmutableConfigConflictError takes the stored config and the given
 * config, both objects`), and when the two are equal as JSON
 * (`ImmutableConfigConflictError: the two configs are equal, so there is
 * no conflict to report`). Compare before constructing, as the shipped
 * catalogs do.
 */
export class ImmutableConfigConflictError extends Error {
  /** The id both configs share. */
  readonly configId: string;
  /**
   * The top-level fields whose values differ, the stored config's fields
   * first, each in its config's own key order. A field one config has and
   * the other lacks is named, also when the one that has it holds `null`.
   * Never empty for two configs that are not equal as JSON.
   */
  readonly fields: string[];

  constructor(existing: ImmutableRunConfig, incoming: ImmutableRunConfig) {
    const isObject = (value: unknown) =>
      typeof value === "object" && value !== null && !Array.isArray(value);
    if (!isObject(existing) || !isObject(incoming)) {
      throw new TypeError(
        "ImmutableConfigConflictError takes the stored config and the given config, both objects",
      );
    }
    const stored = existing as unknown as Record<string, unknown>;
    const given = incoming as unknown as Record<string, unknown>;
    // As JSON a key holding `undefined` is absent; one holding `null` is not.
    const has = (config: Record<string, unknown>, key: string) =>
      config[key] !== undefined;
    const fields = [
      ...new Set([...Object.keys(stored), ...Object.keys(given)]),
    ].filter((key) =>
      has(stored, key) && has(given, key)
        ? !jsonEqual(stored[key], given[key])
        : has(stored, key) !== has(given, key),
    );
    if (fields.length === 0) {
      throw new TypeError(
        "ImmutableConfigConflictError: the two configs are equal, so there is no conflict to report",
      );
    }
    super(
      `immutable config conflict: ${incoming.id}: ${fields.join(", ")} ` +
        `${fields.length === 1 ? "differs" : "differ"} from the config already stored under this id. ` +
        "A config is stored once per id; keep its fields constant or give the changed config a new id.",
    );
    this.name = "ImmutableConfigConflictError";
    this.configId = incoming.id;
    this.fields = fields;
  }
}

const IMMUTABLE_CONFIG_CONFLICT_BRAND = Symbol.for(
  "@sagapranav/harness-kernel/ImmutableConfigConflictError",
);
Object.defineProperty(
  ImmutableConfigConflictError.prototype,
  IMMUTABLE_CONFIG_CONFLICT_BRAND,
  { value: true },
);

/**
 * Whether `value` is an `ImmutableConfigConflictError`, from this copy of
 * the kernel or from another one. Two copies can be installed side by side
 * (a host and one of its dependencies each resolving their own), and then
 * `instanceof` is false for an error the other copy threw. The class is
 * recognised by a `Symbol.for()` mark on its prototype, which every copy
 * shares. Never throws.
 *
 * Any object that carries the mark is accepted, by design: that is what
 * lets one copy recognise another's error, and it means the check is a
 * recognition of intent, not a proof of origin. Code that puts the mark on
 * an object of its own gets that object treated as this error, so read
 * `configId` and `fields` defensively where the thrown value can come from
 * code the host does not trust.
 */
export function isImmutableConfigConflictError(
  value: unknown,
): value is ImmutableConfigConflictError {
  try {
    return (
      typeof value === "object" &&
      value !== null &&
      (value as Record<symbol, unknown>)[IMMUTABLE_CONFIG_CONFLICT_BRAND] ===
        true
    );
  } catch {
    return false;
  }
}

/**
 * The error `SessionManager.create()` and `SessionManager.fork()` throw
 * when the session id they were given is already taken: the catalog holds
 * another descriptor under it, or its journal is not empty. It is the one
 * error for this whichever adapter stores the session and however close
 * together the two calls were, so a host that derives the id from
 * something stable can tell "this session was already created" from every
 * other failure and go on with the session that exists:
 *
 * ```ts
 * try {
 *   child = await sessions.fork(parentId, config, { id });
 * } catch (error) {
 *   if (!isImmutableSessionConflictError(error)) throw error;
 *   child = await sessions.catalog.getSession(error.sessionId);
 * }
 * ```
 *
 * The message is `immutable session conflict: <id>`. `cause` holds what the
 * catalog or the journal threw. Test for it with
 * `isImmutableSessionConflictError()`, which also recognises one thrown by
 * another copy of the kernel, and read `sessionId` instead of parsing the
 * message. Exported so that a catalog adapter can report a taken id the
 * same way: `throw new ImmutableSessionConflictError(session.id)`.
 *
 * The constructor throws `TypeError` for a session id that is not a
 * non-empty string (`ImmutableSessionConflictError takes the session id, a
 * non-empty string`).
 */
export class ImmutableSessionConflictError extends Error {
  /** The session id that is already taken. */
  readonly sessionId: string;

  constructor(sessionId: string, options?: { cause?: unknown }) {
    if (typeof sessionId !== "string" || sessionId === "") {
      throw new TypeError(
        "ImmutableSessionConflictError takes the session id, a non-empty string",
      );
    }
    super(`immutable session conflict: ${sessionId}`, options);
    this.name = "ImmutableSessionConflictError";
    this.sessionId = sessionId;
  }
}

const IMMUTABLE_SESSION_CONFLICT_BRAND = Symbol.for(
  "@sagapranav/harness-kernel/ImmutableSessionConflictError",
);
Object.defineProperty(
  ImmutableSessionConflictError.prototype,
  IMMUTABLE_SESSION_CONFLICT_BRAND,
  { value: true },
);

/**
 * Whether `value` is an `ImmutableSessionConflictError`, from this copy of
 * the kernel or from another one, where `instanceof` is false. The class is
 * recognised by a `Symbol.for()` mark on its prototype, which every copy
 * shares. Never throws.
 *
 * Any object that carries the mark is accepted, by design, as for
 * `isImmutableConfigConflictError()`.
 */
export function isImmutableSessionConflictError(
  value: unknown,
): value is ImmutableSessionConflictError {
  try {
    return (
      typeof value === "object" &&
      value !== null &&
      (value as Record<symbol, unknown>)[IMMUTABLE_SESSION_CONFLICT_BRAND] ===
        true
    );
  } catch {
    return false;
  }
}

interface LineageLevel {
  session: SessionDescriptor;
  events: JournalEvent[];
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/** The message a context-visible event carries, as `projectContext()` reads it. */
function contextMessage(event: JournalEvent): CanonicalMessage | null {
  if (!event.affectsContext) return null;
  const message = record(event.data).message;
  return typeof message === "object" && message !== null
    ? (message as CanonicalMessage)
    : null;
}

/** Projects a lineage, root first, each level inheriting the one above. */
function projectLevels(levels: LineageLevel[]): ContextProjection {
  let projection: ContextProjection | undefined;
  for (const level of levels) {
    projection = projectContext(
      level.session.id,
      level.events,
      projection === undefined
        ? {}
        : {
            inheritedMessages: projection.messages,
            inheritedEvidenceRefs: projection.evidenceRefs,
          },
    );
  }
  return projection!;
}

/**
 * Ids of the awaiting-authorization placeholder messages of one journal
 * whose call has since started: an `action.started` for the call follows
 * the placeholder. From then on the placeholder no longer stands for the
 * call's result.
 */
function startedPlaceholderIds(events: JournalEvent[]): string[] {
  const started: string[] = [];
  // Per call id, the placeholders written since the call was last issued.
  const waiting = new Map<string, string[]>();
  for (const event of events) {
    const message = contextMessage(event);
    if (message !== null && Array.isArray(message.content)) {
      const placeholder =
        message.metadata?.status === AWAITING_AUTHORIZATION_STATUS;
      for (const block of message.content as Array<ContentBlock | null>) {
        if (block?.type === "tool_call" && typeof block.id === "string") {
          waiting.delete(block.id);
        } else if (
          placeholder &&
          block?.type === "tool_result" &&
          typeof block.toolCallId === "string"
        ) {
          const ids = waiting.get(block.toolCallId) ?? [];
          ids.push(message.id);
          waiting.set(block.toolCallId, ids);
        }
      }
    }
    if (event.type !== EVENT_TYPES.actionStarted) continue;
    const callId = record(record(record(event.data).invocation).call).id;
    if (typeof callId !== "string") continue;
    started.push(...(waiting.get(callId) ?? []));
    waiting.delete(callId);
  }
  return started;
}

/**
 * What `omitUnansweredToolCalls()` did to `before`: the messages it left
 * out, and the ones it returned as a copy with fewer blocks.
 */
function difference(
  before: CanonicalMessage[],
  after: CanonicalMessage[],
): { omitted: CanonicalMessage[]; trimmed: CanonicalMessage[] } {
  const kept = new Set(after);
  const original = new Set(before);
  const copies = new Set(
    after.filter((message) => !original.has(message)).map(({ id }) => id),
  );
  const omitted: CanonicalMessage[] = [];
  const trimmed: CanonicalMessage[] = [];
  for (const message of before) {
    if (kept.has(message)) continue;
    (copies.has(message.id) ? trimmed : omitted).push(message);
  }
  return { omitted, trimmed };
}

/**
 * The same question as `difference()` for two lists that were projected
 * separately, so that an unchanged message need not be the same object: the
 * messages of `before` that `after` does not hold, and the ones it holds as
 * a copy with other content. Messages are matched by id and compared as
 * JSON.
 */
function differenceByValue(
  before: CanonicalMessage[],
  after: CanonicalMessage[],
): { omitted: CanonicalMessage[]; trimmed: CanonicalMessage[] } {
  const texts = (messages: CanonicalMessage[]) => {
    const byId = new Map<string, Set<string>>();
    for (const message of messages) {
      const seen = byId.get(message.id) ?? new Set<string>();
      seen.add(JSON.stringify(message));
      byId.set(message.id, seen);
    }
    return byId;
  };
  const had = texts(before);
  const has = texts(after);
  const omitted: CanonicalMessage[] = [];
  const trimmed: CanonicalMessage[] = [];
  for (const message of before) {
    const now = has.get(message.id);
    if (now?.has(JSON.stringify(message)) === true) continue;
    const copied =
      now !== undefined &&
      [...now].some((text) => had.get(message.id)?.has(text) !== true);
    (copied ? trimmed : omitted).push(message);
  }
  return { omitted, trimmed };
}

/**
 * The lineage with the evidence refs of the given messages removed from the
 * events that carry them. The messages themselves stay, so every level
 * projects exactly as before apart from its evidence refs.
 */
function withoutEvidenceOf(
  levels: LineageLevel[],
  messages: CanonicalMessage[],
): LineageLevel[] {
  const objects = new Set<unknown>(messages);
  // A projection can hold a copy of a journaled message (a tool message
  // that lost a superseded result); such a copy is matched by its id.
  const journaled = new Set<unknown>(
    levels.flatMap((level) => level.events.map(contextMessage)),
  );
  const ids = new Set(
    messages.filter((message) => !journaled.has(message)).map(({ id }) => id),
  );
  return levels.map((level) => ({
    session: level.session,
    events: level.events.map((event) => {
      const message = contextMessage(event);
      if (message === null) return event;
      if (!objects.has(message) && !ids.has(message.id)) return event;
      const data = { ...record(event.data) };
      delete data.evidenceRefs;
      if (typeof data.result === "object" && data.result !== null) {
        const result = { ...record(data.result) };
        delete result.evidenceRefs;
        data.result = result;
      }
      const metadata = { ...record(message.metadata) };
      delete metadata.evidenceRefs;
      data.message = { ...message, metadata };
      return { ...event, data };
    }),
  }));
}

/** A session's context, resolved through its lineage one level at a time. */
interface ResolvedContext {
  /** The context `SessionManager.project()` returns, without the id lists. */
  projection: ContextProjection;
  /**
   * The inherited messages the projection was built on, after
   * `omitUnansweredToolCalls()`. Empty for a root session, and for a session
   * whose own compaction covers what it inherited.
   */
  inherited: CanonicalMessage[];
  /** Whether the session's own compaction covers what it inherited. */
  inheritedCompacted: boolean;
  /** What the last level left out of, and trimmed in, its parent's context. */
  omitted: CanonicalMessage[];
  trimmed: CanonicalMessage[];
  /** Whether a level above the last left anything out of its own parent. */
  changedAbove: boolean;
  /** Every message some level left out of what it inherited. */
  omittedAtAnyLevel: CanonicalMessage[];
}

/**
 * Resolves a lineage, root first, one level at a time. Each session inherits
 * the context resolved for its parent, whose journal stops at the fork
 * event, and leaves out of it the tool calls nothing answers
 * (`omitUnansweredToolCalls()`). What follows a level, and can answer a call
 * it inherits, is its own messages and those of every level below it, down
 * to the session being projected. So an answer an ancestor wrote in its own
 * journal stays with its call for the sessions below, and a call that only
 * the projecting session answers is kept all the way down to it.
 */
function resolveLevels(levels: LineageLevel[]): ResolvedContext {
  let resolved: ResolvedContext | undefined;
  const omittedAtAnyLevel: CanonicalMessage[] = [];
  // Each level's own messages, as its own compaction leaves them.
  const own = levels.map(
    ({ session, events }) => projectContext(session.id, events).messages,
  );
  levels.forEach(({ session, events }, index) => {
    if (resolved === undefined) {
      resolved = {
        projection: projectContext(session.id, events),
        inherited: [],
        inheritedCompacted: false,
        omitted: [],
        trimmed: [],
        changedAbove: false,
        omittedAtAnyLevel,
      };
      return;
    }
    const parent = resolved.projection;
    const changedAbove =
      resolved.changedAbove ||
      resolved.omitted.length > 0 ||
      resolved.trimmed.length > 0;
    const whole = projectContext(session.id, events, {
      inheritedMessages: parent.messages,
      inheritedEvidenceRefs: parent.evidenceRefs,
    });
    // A compaction of the session's own that covers what it inherited shows
    // none of it, so there is nothing to leave out.
    const compaction = events.find(
      (event) => event.id === whole.compactionEventId,
    );
    if (record(compaction?.data).scope === "including_inherited") {
      resolved = {
        projection: whole,
        inherited: [],
        inheritedCompacted: true,
        omitted: [],
        trimmed: [],
        changedAbove: false,
        omittedAtAnyLevel,
      };
      return;
    }
    const inherited = omitUnansweredToolCalls(parent.messages, {
      followedBy: own.slice(index).flat(),
      startedPlaceholderIds: levels
        .slice(0, index)
        .flatMap((level) => startedPlaceholderIds(level.events)),
    });
    const { omitted, trimmed } = difference(parent.messages, inherited);
    omittedAtAnyLevel.push(...omitted);
    resolved = {
      projection:
        omitted.length === 0 && trimmed.length === 0
          ? whole
          : projectContext(session.id, events, {
              inheritedMessages: inherited,
              inheritedEvidenceRefs: parent.evidenceRefs,
            }),
      inherited,
      inheritedCompacted: false,
      omitted,
      trimmed,
      changedAbove,
      omittedAtAnyLevel,
    };
  });
  return resolved!;
}

/**
 * `resolveLevels()` with the evidence refs right: a message a level left out
 * takes its evidence refs with it for every session below. The messages do
 * not depend on the refs, so a second pass over the lineage without the refs
 * of what the first pass left out gives them.
 */
function resolveLineage(levels: LineageLevel[]): ResolvedContext {
  const resolved = resolveLevels(levels);
  if (resolved.omittedAtAnyLevel.length === 0) return resolved;
  const { evidenceRefs } = resolveLevels([
    ...withoutEvidenceOf(levels.slice(0, -1), resolved.omittedAtAnyLevel),
    levels.at(-1)!,
  ]).projection;
  return { ...resolved, projection: { ...resolved.projection, evidenceRefs } };
}

export interface CreateSessionOptions {
  /**
   * The session id. Default: `runtime.createId("session")`. It must be new:
   * the catalog stores a descriptor once, and the first journal append
   * expects an empty journal, so reusing an id fails with
   * `ImmutableSessionConflictError`. Derive it from something stable (a
   * tool call's idempotency key, a work item id) when a retried creation
   * must find the same session, and catch that error to go on with it.
   */
  id?: string;
  /**
   * A short statement of what the session is for, kept in the descriptor
   * and, for a fork, in the parent's `child.started` event. Not shown to the
   * model. Default: none.
   */
  purpose?: string;
  /**
   * Host data kept in the descriptor as it is given. Must be JSON. The
   * kernel never reads it. Default: none.
   */
  metadata?: Record<string, unknown>;
}

export interface ForkSessionOptions extends CreateSessionOptions {
  /**
   * The parent event the child forks at: the child's inherited context is
   * the parent's context through this event, and nothing after it.
   *
   * Default: the last event in the parent's journal when `fork()` is called,
   * whatever its type.
   *
   * Any event of the parent's journal is a legal fork point, context-visible
   * or not: the first event (the child inherits nothing), a message, a trace
   * event such as `run.completed`. An id that is not in the parent's journal
   * (unknown, or another session's event) makes `fork()` throw
   * `fork event not found in <parent id>` before anything is written.
   *
   * A point between a tool call and its result is legal too, and it is where
   * the default lands when `fork()` is called from inside a tool executor.
   * The child then inherits the assistant message that issued the call only
   * if the child's own journal holds the call's result; see
   * `SessionManager.project()`.
   */
  atEventId?: string;
  /**
   * Whether to append the `child.started` trace to the parent journal.
   * Defaults to true. Set false when forking from inside a tool executor that
   * runs during runAgentLoop() on the parent session: the loop is the sole
   * writer of its journal for the turn and already records the spawn as an
   * action receipt, so a synchronous parent write would collide with the
   * loop's expected-head compare-and-append.
   */
  linkInParent?: boolean;
}

/**
 * Session lifecycle and fork semantics. A child owns an independent raw
 * journal. Its inherited parent context is resolved as a projection at the
 * immutable fork event.
 */
export class SessionManager {
  constructor(
    readonly journal: JournalStore,
    readonly catalog: SessionCatalog,
    readonly runtime: RuntimeServices = defaultRuntime,
  ) {}

  /**
   * Creates a session. Writes, in order: the config (once per id), the
   * session descriptor, and `session.started` as the first event of the
   * session's journal. Returns the descriptor.
   *
   * Throws `ImmutableConfigConflictError` when a different config is stored
   * under the config's id, and `ImmutableSessionConflictError` (`immutable
   * session conflict: <id>`) when `options.id` is already taken. The second
   * is the one error for a taken id whichever adapter stores the session:
   *
   * - the catalog refused the descriptor and holds a different one under
   *   the id. A descriptor carries its `createdAt`, so a second `create()`
   *   with the same id at a later clock reading is this case;
   * - the catalog accepted the descriptor (an identical one is a no-op for
   *   it, which a second call within the same clock reading produces) and
   *   the journal is not empty. A session is not created twice: the second
   *   call throws and writes no second `session.started`.
   *
   * The manager does not read the adapter's error to decide this. After a
   * failed put it asks the catalog for the descriptor under the id; after a
   * failed first append it accepts a `JournalConflictError` or asks the
   * journal for the session's head. What the adapter threw is the error's
   * `cause`. When neither read shows the id taken, or the read itself
   * fails, the adapter's error is rethrown as it is.
   */
  async create(
    config: ImmutableRunConfig,
    options: CreateSessionOptions = {},
  ): Promise<SessionDescriptor> {
    await this.catalog.putConfig(config);
    const session: SessionDescriptor = {
      id: options.id ?? this.runtime.createId("session"),
      configId: config.id,
      createdAt: this.runtime.nowIso(),
      ...(options.purpose === undefined ? {} : { purpose: options.purpose }),
      ...(options.metadata === undefined ? {} : { metadata: options.metadata }),
    };
    await this.start(session);
    return session;
  }

  /**
   * Stores a new session's descriptor and appends its `session.started`.
   * An id that is already taken is reported as one error, whatever the
   * catalog or the journal threw for it; see `create()`.
   */
  private async start(session: SessionDescriptor): Promise<void> {
    try {
      await this.catalog.putSession(session);
    } catch (error) {
      let stored: SessionDescriptor | null = null;
      try {
        stored = await this.catalog.getSession(session.id);
      } catch {
        // The put's own error is the one to report.
      }
      if (stored !== null && !jsonEqual(stored, session)) {
        throw new ImmutableSessionConflictError(session.id, { cause: error });
      }
      throw error;
    }
    try {
      await this.journal.append(
        session.id,
        {
          category: "control",
          type: EVENT_TYPES.sessionStarted,
          data: { session },
        },
        { expectedHeadId: null },
      );
    } catch (error) {
      let taken = error instanceof JournalConflictError;
      if (!taken) {
        try {
          taken = (await this.journal.head(session.id)) !== null;
        } catch {
          // The append's own error is the one to report.
        }
      }
      if (taken) {
        throw new ImmutableSessionConflictError(session.id, { cause: error });
      }
      throw error;
    }
  }

  /**
   * Creates a child session whose context starts as the parent's context
   * through one parent event (`options.atEventId`, default the parent's last
   * event). No parent event is copied: the child's journal starts with its
   * own `session.started`, whose descriptor records `parentSessionId` and
   * `forkEventId`, and `project()` resolves the inherited part on each call.
   *
   * Writes, in order: the config (once per id), the child descriptor, the
   * child's `session.started`, and, unless `linkInParent` is false, a
   * `child.started` trace on the parent. Throws `session not found: <id>`
   * for an unknown parent and `fork event not found in <parent id>` for a
   * fork point the parent's journal does not have; neither writes anything.
   *
   * Throws `ImmutableSessionConflictError` (`immutable session conflict:
   * <id>`) when `options.id` is already taken, under the same rule as
   * `create()` and for every adapter; nothing is then appended to the
   * parent. A host that derives the child's id from something stable (a
   * tool call's idempotency key) catches it with
   * `isImmutableSessionConflictError()` and goes on with the child that
   * exists.
   */
  async fork(
    parentSessionId: string,
    config: ImmutableRunConfig,
    options: ForkSessionOptions = {},
  ): Promise<SessionDescriptor> {
    const parent = await this.requireSession(parentSessionId);
    const parentEvents = await this.journal.read(parent.id);
    const forkEvent =
      options.atEventId === undefined
        ? parentEvents.at(-1)
        : parentEvents.find((event) => event.id === options.atEventId);
    if (forkEvent === undefined)
      throw new Error(`fork event not found in ${parent.id}`);

    await this.catalog.putConfig(config);
    const child: SessionDescriptor = {
      id: options.id ?? this.runtime.createId("session"),
      configId: config.id,
      createdAt: this.runtime.nowIso(),
      parentSessionId: parent.id,
      forkEventId: forkEvent.id,
      ...(options.purpose === undefined ? {} : { purpose: options.purpose }),
      ...(options.metadata === undefined ? {} : { metadata: options.metadata }),
    };
    await this.start(child);
    if (options.linkInParent !== false) {
      await this.journal.append(parent.id, {
        category: "trace",
        type: EVENT_TYPES.childStarted,
        data: {
          childSessionId: child.id,
          forkEventId: forkEvent.id,
          configId: config.id,
          ...(child.purpose === undefined ? {} : { purpose: child.purpose }),
        },
      });
    }
    return child;
  }

  async completeChild(
    parentSessionId: string,
    result: ChildResult,
  ): Promise<void> {
    assertChildResult(result);
    const child = await this.requireSession(result.childSessionId);
    if (child.parentSessionId !== parentSessionId) {
      throw new Error(`${child.id} is not a child of ${parentSessionId}`);
    }
    for (;;) {
      const parentEvents = await this.journal.read(parentSessionId);
      const prior = parentEvents.find((event) => {
        if (event.type !== EVENT_TYPES.childCompleted) return false;
        const data =
          typeof event.data === "object" && event.data !== null
            ? (event.data as Record<string, unknown>)
            : {};
        const priorResult =
          typeof data.result === "object" && data.result !== null
            ? (data.result as Partial<ChildResult>)
            : {};
        return priorResult.childSessionId === result.childSessionId;
      });
      if (prior !== undefined) {
        const priorResult = (prior.data as { result: ChildResult }).result;
        if (jsonEqual(priorResult, result)) return;
        throw new Error(`child completion conflict: ${result.childSessionId}`);
      }

      const headId = parentEvents.at(-1)?.id ?? null;
      try {
        await this.journal.append(
          parentSessionId,
          {
            category: "context",
            type: EVENT_TYPES.childCompleted,
            affectsContext: true,
            data: {
              result,
              message: {
                id: this.runtime.createId("msg"),
                role: "user",
                createdAt: this.runtime.nowIso(),
                content: [
                  {
                    type: "text",
                    text:
                      result.conclusion ??
                      (result.noneFound === true
                        ? `Child ${result.childSessionId} found no relevant evidence.`
                        : `Child ${result.childSessionId} returned without a conclusion.`),
                  },
                ],
                metadata: {
                  childSessionId: result.childSessionId,
                  status: result.status,
                  ...(result.confidence === undefined
                    ? {}
                    : { confidence: result.confidence }),
                  noneFound: result.noneFound ?? false,
                  evidenceRefs: result.evidenceRefs,
                  artifactRefs: result.artifactRefs,
                },
              },
            },
          },
          { expectedHeadId: headId },
        );
        return;
      } catch (error) {
        if (error instanceof JournalConflictError) continue;
        throw error;
      }
    }
  }

  /**
   * The model-facing context of a session. For a root session this is
   * `projectContext()` over its journal. For a child it is the context its
   * parent's model would be shown at the child's fork event, followed by the
   * child's own messages. The rule is applied level by level: a grandchild
   * inherits what its parent was shown, which includes the answers the
   * parent wrote in its own journal and what the parent in turn inherited.
   * Pass it to the loop as `project: () => sessions.project(id)`.
   *
   * A tool call never appears without its result because of where a fork
   * point lies. If a fork event is between a tool call and its result, as
   * it is for a child forked from inside a tool executor, one of two things
   * holds for every session below that fork:
   *
   * - A result of the call follows it on the way down: in the journal of
   *   the forked child up to the next fork event, in that of a session
   *   between, or in the projecting session's own journal (the host wrote it
   *   there, usually to hand the child its task). The call and the result
   *   are shown, paired, exactly as before 0.3.2. If the same message issued
   *   other calls that have no result, it is shown as a copy without them,
   *   and without reasoning that would be left at the end of the copy.
   * - Nothing answers the call. The message that issued it is left out of
   *   what the session inherits, with the results its other calls already
   *   had, and with the evidence refs those messages carried. The session
   *   then starts from the context the model of the session that issued the
   *   call was last called with, followed by what the sessions below wrote.
   *
   * A placeholder left by the authorization gate stands for a call's result
   * while the call is held, but not once the call has started. What was left
   * out is named in `omittedMessageIds` and `trimmedMessageIds`, counted
   * against the whole lineage, so a grandchild also names what its parent
   * left out; both are absent when everything inherited is shown, and the
   * projection is then the one earlier versions returned. A session's own
   * messages are never left out, the parent's own projection is not
   * affected, and nothing in any journal changes. See
   * `omitUnansweredToolCalls()` for the rule.
   *
   * Known limitation, as in earlier versions: a compaction of the session's
   * own whose boundary lies before the session's own answer to an inherited
   * call separates the two. `compactionBoundaryError()` reads one journal
   * and cannot see it; see there.
   */
  async project(sessionId: string): Promise<ContextProjection> {
    const levels = await this.lineage(sessionId);
    const resolved = resolveLineage(levels);
    if (levels.length === 1 || resolved.inheritedCompacted) {
      return resolved.projection;
    }
    // What was left out is named against the whole lineage, so a level
    // above that left something out needs the lineage as it reads without
    // any omission.
    const { omitted, trimmed } = resolved.changedAbove
      ? differenceByValue(
          projectLevels(levels.slice(0, -1)).messages,
          resolved.inherited,
        )
      : resolved;
    return {
      ...resolved.projection,
      ...(omitted.length === 0
        ? {}
        : { omittedMessageIds: omitted.map((message) => message.id) }),
      ...(trimmed.length === 0
        ? {}
        : { trimmedMessageIds: trimmed.map((message) => message.id) }),
    };
  }

  /**
   * The messages a child session's context starts with: the inherited part
   * of what `project()` shows, taken before any compaction of the session's
   * own. For a session that has not compacted, these are exactly the
   * messages of `project()` that are not the session's own, in order. A
   * tool call that has no result at the fork point is in it only when the
   * session's own journal answers it (see `project()`), and an
   * awaiting-authorization placeholder is not in it when the session's own
   * answer stands in its place. Empty for a root session.
   *
   * This is the `inherited` input of `toAtifTrajectory()`: the copied steps
   * of the export are then the ones the session's model was shown.
   */
  async inheritedMessages(sessionId: string): Promise<CanonicalMessage[]> {
    const levels = await this.lineage(sessionId);
    if (levels.length === 1) return [];
    const self = levels.at(-1)!;
    // A compaction without its data is one `projectContext()` ignores.
    const events = self.events.map((event) =>
      event.type === EVENT_TYPES.contextCompacted
        ? { ...event, data: {} }
        : event,
    );
    const own = new Set(
      events.flatMap((event) => contextMessage(event)?.id ?? []),
    );
    return resolveLevels([
      ...levels.slice(0, -1),
      { session: self.session, events },
    ]).projection.messages.filter((message) => !own.has(message.id));
  }

  /**
   * The session and its ancestors, root first. Each ancestor's events stop
   * at the fork event of the session below it.
   */
  private async lineage(sessionId: string): Promise<LineageLevel[]> {
    const levels: LineageLevel[] = [];
    const visited = new Set<string>();
    let session = await this.requireSession(sessionId);
    let events = await this.journal.read(session.id);
    for (;;) {
      if (visited.has(session.id))
        throw new Error(`session ancestry cycle at ${session.id}`);
      visited.add(session.id);
      levels.unshift({ session, events });
      if (
        session.parentSessionId === undefined ||
        session.forkEventId === undefined
      ) {
        return levels;
      }
      if (visited.has(session.parentSessionId)) {
        throw new Error(`session ancestry cycle at ${session.parentSessionId}`);
      }
      const forkEventId = session.forkEventId;
      const parent = await this.requireSession(session.parentSessionId);
      const parentEvents = await this.journal.read(parent.id);
      const fork = parentEvents.findIndex((event) => event.id === forkEventId);
      if (fork < 0) throw new Error(`missing fork event ${forkEventId}`);
      session = parent;
      events = parentEvents.slice(0, fork + 1);
    }
  }

  private async requireSession(sessionId: string): Promise<SessionDescriptor> {
    const session = await this.catalog.getSession(sessionId);
    if (session === null) throw new Error(`session not found: ${sessionId}`);
    return session;
  }
}
