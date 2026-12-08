import { assertArtifactRef } from "./artifacts.js";
import { assertJsonSerializable, cloneJson, jsonEqual } from "./json.js";
import { JournalConflictError, type JournalStore } from "./journal.js";
import {
  EVENT_TYPES,
  omitUnansweredToolCalls,
  projectContext,
} from "./projection.js";
import { defaultRuntime, type RuntimeServices } from "./runtime.js";
import type {
  ChildResult,
  ContextProjection,
  ImmutableRunConfig,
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
      throw immutableConfigConflict(existing, config);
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
 * compared whole, so the message names the top-level fields that differ: a
 * `createdAt` taken from the clock at every start is the usual cause, and
 * the fix is a literal `createdAt`, or a new `id` when the config did change.
 * The message starts with `immutable config conflict: <id>`, as it always
 * has. Exported so that other catalog adapters report the conflict the same
 * way.
 */
export function immutableConfigConflict(
  existing: ImmutableRunConfig,
  incoming: ImmutableRunConfig,
): Error {
  const stored = existing as unknown as Record<string, unknown>;
  const given = incoming as unknown as Record<string, unknown>;
  const fields = [
    ...new Set([...Object.keys(stored), ...Object.keys(given)]),
  ].filter((key) => !jsonEqual(stored[key] ?? null, given[key] ?? null));
  return new Error(
    `immutable config conflict: ${incoming.id}: ${fields.join(", ")} ` +
      `${fields.length === 1 ? "differs" : "differ"} from the config already stored under this id. ` +
      "A config is stored once per id; keep its fields constant or give the changed config a new id.",
  );
}

export interface CreateSessionOptions {
  /**
   * The session id. Default: `runtime.createId("session")`. It must be new:
   * the catalog stores a descriptor once, and the first journal append
   * expects an empty journal, so reusing an id fails. Derive it from
   * something stable (a tool call's idempotency key, a work item id) when a
   * retried creation must find the same session.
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
   * The child then does not inherit the assistant message whose call was
   * unanswered at that point; see `SessionManager.project()`.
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
    await this.catalog.putSession(session);
    await this.journal.append(
      session.id,
      {
        category: "control",
        type: EVENT_TYPES.sessionStarted,
        data: { session },
      },
      { expectedHeadId: null },
    );
    return session;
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
    await this.catalog.putSession(child);
    await this.journal.append(
      child.id,
      {
        category: "control",
        type: EVENT_TYPES.sessionStarted,
        data: { session: child },
      },
      { expectedHeadId: null },
    );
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
   * `projectContext()` over its journal. For a child it is the parent's
   * context through the child's fork event, followed by the child's own
   * messages; a grandchild inherits through each ancestor's fork event in
   * turn. Pass it to the loop as `project: () => sessions.project(id)`.
   *
   * The inherited part is always a transcript a provider accepts. If the
   * fork event lies between a tool call and its result, as it does for a
   * child forked from inside a tool executor, the assistant message that
   * issued the unanswered call is left out of what the child inherits,
   * together with any results its other calls already had
   * (`omitUnansweredToolCalls()`). The child then starts from the context
   * the parent's model was last called with. The parent's own projection is
   * not affected, and nothing in either journal changes.
   */
  async project(sessionId: string): Promise<ContextProjection> {
    return this.projectRecursive(sessionId, new Set());
  }

  private async projectRecursive(
    sessionId: string,
    visited: Set<string>,
  ): Promise<ContextProjection> {
    if (visited.has(sessionId))
      throw new Error(`session ancestry cycle at ${sessionId}`);
    visited.add(sessionId);
    const session = await this.requireSession(sessionId);
    const events = await this.journal.read(session.id);

    if (
      session.parentSessionId === undefined ||
      session.forkEventId === undefined
    ) {
      return projectContext(session.id, events);
    }

    const parent = await this.requireSession(session.parentSessionId);
    const parentEvents = await this.journal.read(parent.id);
    const fork = parentEvents.find((event) => event.id === session.forkEventId);
    if (fork === undefined)
      throw new Error(`missing fork event ${session.forkEventId}`);
    const inherited = await this.projectAt(parent, fork.sequence, visited);
    return projectContext(session.id, events, {
      inheritedMessages: omitUnansweredToolCalls(inherited.messages),
      inheritedEvidenceRefs: inherited.evidenceRefs,
    });
  }

  private async projectAt(
    session: SessionDescriptor,
    throughSequence: number,
    visited: Set<string>,
  ): Promise<ContextProjection> {
    const events = await this.journal.read(session.id, { throughSequence });
    if (
      session.parentSessionId === undefined ||
      session.forkEventId === undefined
    ) {
      return projectContext(session.id, events);
    }
    if (visited.has(session.parentSessionId)) {
      throw new Error(`session ancestry cycle at ${session.parentSessionId}`);
    }
    visited.add(session.parentSessionId);
    const parent = await this.requireSession(session.parentSessionId);
    const parentEvents = await this.journal.read(parent.id);
    const fork = parentEvents.find((event) => event.id === session.forkEventId);
    if (fork === undefined)
      throw new Error(`missing fork event ${session.forkEventId}`);
    const inherited = await this.projectAt(parent, fork.sequence, visited);
    return projectContext(session.id, events, {
      inheritedMessages: omitUnansweredToolCalls(inherited.messages),
      inheritedEvidenceRefs: inherited.evidenceRefs,
    });
  }

  private async requireSession(sessionId: string): Promise<SessionDescriptor> {
    const session = await this.catalog.getSession(sessionId);
    if (session === null) throw new Error(`session not found: ${sessionId}`);
    return session;
  }
}
