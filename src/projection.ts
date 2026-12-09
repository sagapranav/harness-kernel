import { validateChain } from "./journal.js";
import { assertJsonSerializable, cloneJson } from "./json.js";
import type {
  ActionStatus,
  AppendEventInput,
  ArtifactRef,
  CanonicalMessage,
  ContentBlock,
  ContextCompaction,
  ContextProjection,
  JournalEvent,
  Metadata,
} from "./protocol.js";
import { defaultRuntime, type RuntimeServices } from "./runtime.js";

export const EVENT_TYPES = {
  sessionStarted: "session.started",
  messageAppended: "message.appended",
  contextCompacted: "context.compacted",
  modelCallStarted: "model.call.started",
  modelCallCompleted: "model.call.completed",
  modelCallInterrupted: "model.call.interrupted",
  modelProtocolError: "model.protocol.error",
  actionStarted: "action.started",
  actionCompleted: "action.completed",
  authorizationDecided: "authorization.decided",
  authorizationRequested: "authorization.requested",
  budgetExceeded: "budget.exceeded",
  childStarted: "child.started",
  childCompleted: "child.completed",
  mailboxMessageReceived: "mailbox.message.received",
  runCompleted: "run.completed",
  feedbackRecorded: "feedback.recorded",
  evaluationRecorded: "evaluation.recorded",
  environmentRecorded: "environment.recorded",
  workspaceChanged: "workspace.changed",
} as const;

/**
 * `metadata.status` of the placeholder tool result the loop appends for a call
 * that is held by an unanswered `authorization.requested` event. The
 * placeholder keeps the transcript paired while the run is checkpointed; it is
 * not the call's result, so it never closes the call for compaction or crash
 * recovery. The real result (or the denial) supersedes it in the projection.
 */
export const AWAITING_AUTHORIZATION_STATUS = "awaiting_authorization";

/**
 * `metadata.status` of the error tool result the loop appends for a call the
 * authorization gate denied. The message also carries
 * `metadata.authorizationEventId`, the id of the `authorization.decided`
 * event that denied it. The action was never started.
 */
export const DENIED_STATUS = "denied";

/**
 * `metadata.status` of the error tool result the loop appends, under
 * `recoverMalformedToolCalls`, for a call whose arguments did not parse. The
 * message also carries `metadata.parseError` and, when the journal says,
 * `metadata.stopReason` of the response that issued the call. The call was
 * neither shown to the gate nor executed.
 */
export const MALFORMED_CALL_STATUS = "malformed_call";

/**
 * `metadata.status` of the user message the loop appends, under
 * `continueAfterOutputLimit`, to ask the model to go on after an answer that
 * stopped at the output limit. The message also carries
 * `metadata.continuesMessageId`, the id of the cut-off assistant message.
 */
export const OUTPUT_LIMIT_CONTINUATION_STATUS = "output_limit_continuation";

/**
 * Every `metadata.status` the loop writes on a message it appends. A tool
 * result for a call that ran carries its receipt's status (`succeeded`,
 * `failed`, `pending` or `unknown`); the four constants above mark the
 * messages the loop writes for a call that did not run, and for a
 * continuation. Other writers use the field too: `SessionManager.completeChild()`
 * and a delivered child result put the child's `completed`, `failed` or
 * `cancelled` there, and a host may put anything on its own messages, so
 * read an unrecognized value as "not one of the loop's".
 */
export type LoopMessageStatus =
  | ActionStatus
  | typeof AWAITING_AUTHORIZATION_STATUS
  | typeof DENIED_STATUS
  | typeof MALFORMED_CALL_STATUS
  | typeof OUTPUT_LIMIT_CONTINUATION_STATUS;

function dataRecord(event: JournalEvent): Record<string, unknown> {
  if (
    typeof event.data !== "object" ||
    event.data === null ||
    Array.isArray(event.data)
  )
    return {};
  return event.data as Record<string, unknown>;
}

function eventMessage(event: JournalEvent): CanonicalMessage | null {
  if (!event.affectsContext) return null;
  const message = dataRecord(event).message;
  if (typeof message !== "object" || message === null) return null;
  return message as CanonicalMessage;
}

function compactionData(event: JournalEvent): ContextCompaction | null {
  if (event.type !== EVENT_TYPES.contextCompacted) return null;
  const data = dataRecord(event);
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
  return data as unknown as ContextCompaction;
}

function isCanonicalMessage(value: unknown): value is CanonicalMessage {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return false;
  const message = value as Partial<CanonicalMessage>;
  return (
    typeof message.id === "string" &&
    ["system", "user", "assistant", "tool"].includes(message.role ?? "") &&
    Array.isArray(message.content) &&
    typeof message.createdAt === "string"
  );
}

function artifactRefs(value: unknown): ArtifactRef[] {
  if (!Array.isArray(value)) return [];
  return value.filter((candidate): candidate is ArtifactRef => {
    if (typeof candidate !== "object" || candidate === null) return false;
    const ref = candidate as Partial<ArtifactRef>;
    return (
      typeof ref.sha256 === "string" &&
      typeof ref.uri === "string" &&
      typeof ref.bytes === "number" &&
      typeof ref.mediaType === "string"
    );
  });
}

function eventEvidenceRefs(event: JournalEvent): ArtifactRef[] {
  const data = dataRecord(event);
  const message =
    typeof data.message === "object" && data.message !== null
      ? (data.message as CanonicalMessage)
      : undefined;
  const result =
    typeof data.result === "object" && data.result !== null
      ? (data.result as Record<string, unknown>)
      : {};
  return [
    ...artifactRefs(data.evidenceRefs),
    ...artifactRefs(result.evidenceRefs),
    ...artifactRefs(message?.metadata?.evidenceRefs),
  ];
}

function unpairedToolCallError(
  events: JournalEvent[],
  boundaryIndex: number,
): string | null {
  const open = new Set<string>();
  for (const event of events.slice(0, boundaryIndex + 1)) {
    const message = eventMessage(event);
    if (message === null || !Array.isArray(message.content)) continue;
    // A call still awaiting authorization has only a placeholder result; a
    // boundary past it would orphan the real result that arrives later.
    const placeholder =
      message.metadata?.status === AWAITING_AUTHORIZATION_STATUS;
    for (const candidate of message.content) {
      const block =
        typeof candidate === "object" && candidate !== null
          ? (candidate as unknown as Record<string, unknown>)
          : null;
      if (block?.type === "tool_call" && typeof block.id === "string") {
        open.add(block.id);
      }
      if (
        !placeholder &&
        block?.type === "tool_result" &&
        typeof block.toolCallId === "string"
      ) {
        open.delete(block.toolCallId);
      }
    }
  }
  if (open.size === 0) return null;
  return `compaction boundary separates tool call(s) ${[...open].join(", ")} from their results`;
}

/**
 * A compaction boundary must not separate a tool call from its recorded
 * result; the projected transcript would carry unpaired blocks that provider
 * APIs reject (the kernel's encoders do not check pairing and would send
 * them). Returns null when the boundary is safe. Check
 * before appending a compaction event; projectContext() ignores compactions
 * with unsafe boundaries.
 *
 * Known limitation: the check reads this one journal, so it knows nothing of
 * a call the session inherited from its parent. In a child that answers an
 * inherited call itself (the result of the call that spawned it, written
 * into the child's journal), a boundary that lies before that result is
 * reported safe and is not: an `including_inherited` compaction then leaves
 * the result without its call, and a `local` one puts the summary between
 * the inherited call and its result. Choose a boundary at or after the
 * child's own answer; from there on both scopes are safe.
 */
export function compactionBoundaryError(
  sessionId: string,
  events: JournalEvent[],
  summarizesThroughEventId: string,
): string | null {
  validateChain(sessionId, events);
  const boundaryIndex = events.findIndex(
    (event) => event.id === summarizesThroughEventId,
  );
  if (boundaryIndex < 0) {
    return `compaction boundary event ${summarizesThroughEventId} is not in the journal`;
  }
  return unpairedToolCallError(events, boundaryIndex);
}

export interface ProjectContextOptions {
  inheritedMessages?: CanonicalMessage[];
  inheritedEvidenceRefs?: ArtifactRef[];
}

/**
 * Builds the model-facing view without modifying the raw events. The most
 * recent valid compaction replaces covered messages; all later messages remain
 * verbatim. Unknown events are retained in storage and ignored by this view.
 */
export function projectContext(
  sessionId: string,
  events: JournalEvent[],
  options: ProjectContextOptions = {},
): ContextProjection {
  validateChain(sessionId, events);
  let latest:
    | { event: JournalEvent; data: ContextCompaction; boundaryIndex: number }
    | undefined;
  for (
    let compactionIndex = events.length - 1;
    compactionIndex >= 0;
    compactionIndex -= 1
  ) {
    const event = events[compactionIndex]!;
    const data = compactionData(event);
    if (data === null) continue;
    const boundaryIndex = events.findIndex(
      (candidate) => candidate.id === data.summarizesThroughEventId,
    );
    if (
      boundaryIndex >= 0 &&
      boundaryIndex < compactionIndex &&
      unpairedToolCallError(events, boundaryIndex) === null
    ) {
      latest = { event, data, boundaryIndex };
      break;
    }
  }

  let localStart = 0;
  let messages = [...(options.inheritedMessages ?? [])];
  let evidenceRefs = [...(options.inheritedEvidenceRefs ?? [])];
  let compactionEventId: string | null = null;

  if (latest !== undefined) {
    localStart = latest.boundaryIndex + 1;
    if (latest.data.scope === "including_inherited") messages = [];
    messages.push(latest.data.summary);
    evidenceRefs = [
      ...(latest.data.scope === "including_inherited"
        ? []
        : (options.inheritedEvidenceRefs ?? [])),
      ...latest.data.evidenceRefs,
    ];
    compactionEventId = latest.event.id;
  }

  for (const event of events.slice(localStart)) {
    if (event.type === EVENT_TYPES.contextCompacted) continue;
    const message = eventMessage(event);
    if (message !== null) messages.push(message);
    evidenceRefs.push(...eventEvidenceRefs(event));
  }

  const head = events.at(-1);
  return {
    sessionId,
    messages: supersedeToolResults(messages),
    rawThroughEventId: head?.id ?? null,
    rawThroughSequence: head?.sequence ?? 0,
    compactionEventId,
    evidenceRefs: deduplicateArtifacts(evidenceRefs),
  };
}

/** Options of `omitUnansweredToolCalls()`. */
export interface OmitUnansweredToolCallsOptions {
  /**
   * The messages that come after `messages` in the context, for a child the
   * child's own. A call one of them answers is not unanswered. They are only
   * read: none of them is returned or changed. Default: none.
   */
  followedBy?: CanonicalMessage[];
  /**
   * Ids of awaiting-authorization placeholder messages whose call has since
   * started (an `action.started` for it follows the placeholder in the
   * journal the messages came from). Such a placeholder no longer stands for
   * the result: the call is running, and its result is still to come.
   * Messages alone cannot show this, so the caller says. Default: none.
   */
  startedPlaceholderIds?: Iterable<string>;
}

/**
 * Leaves out of a transcript the tool calls that have no result, in the list
 * or in the messages that follow it, so that what remains is a transcript a
 * provider accepts. Every message it does not have to touch is returned as
 * it was, in order.
 *
 * A provider rejects a tool call that is not followed by its result. A
 * session's own context is never in that state when a model is called, but a
 * slice of another session's context can be: a child forked while its parent
 * was inside a tool call inherits the parent's transcript up to a point where
 * the call is still running. `SessionManager.project()` applies this to the
 * messages a session inherits, at each level of its lineage, with the
 * session's own messages and those of the sessions below it as `followedBy`;
 * call it yourself on inherited messages you build by hand.
 *
 * For each message of `messages` that issued tool calls:
 *
 * - every call has a result (in `messages` or in `followedBy`): the message
 *   and its results stay as they are;
 * - some call has none, and `followedBy` answers none of its calls: the whole
 *   message is left out, together with the results its other calls did get.
 *   What would remain of it is not safe to send: reasoning that a provider
 *   issued with a call is rejected without it, and so is a message with no
 *   content. Without the message the transcript is the one the parent's
 *   model was last called with;
 * - some call has none, but `followedBy` answers another of its calls (a
 *   child that wrote the result of the call that spawned it, while that
 *   call's siblings were still running): the message is kept as a copy
 *   without the unanswered calls, so the answered call keeps its result.
 *
 * Such a copy keeps every other block of the message in order: its text,
 * the calls that have a result, and the reasoning that stands before or
 * between them, which stays as the provider sent it. The one exception is
 * reasoning that the removal leaves at the end of the copy, with no block of
 * the message after it: it is dropped, because a provider refuses an
 * assistant message that ends in reasoning. A copy therefore never ends in a
 * reasoning block, also when the message itself did.
 *
 * So the output never holds a call of `messages` without a result, and never
 * a result whose call this function removed.
 *
 * Pairing follows the loop's rule for reused call ids: a result belongs to
 * the latest call issued with its id before it. The awaiting-authorization
 * placeholder counts as a result, so a held call stays, paired with it,
 * unless its message is named in `startedPlaceholderIds`. A result whose
 * call is nowhere in the list is left alone. Pure: `messages`, `followedBy`
 * and their messages are not changed, and the returned array is a new one.
 */
export function omitUnansweredToolCalls(
  messages: CanonicalMessage[],
  options: OmitUnansweredToolCallsOptions = {},
): CanonicalMessage[] {
  const started = new Set(options.startedPlaceholderIds ?? []);
  // For each call id, the index of the latest message that issued it; -1
  // when that message is one of `followedBy`, whose calls are not ours.
  const issuer = new Map<string, number>();
  const resultIssuer = new Map<ContentBlock, number>();
  type CallState = "open" | "answered" | "answered_after";
  const states = new Map<number, Map<string, CallState>>();
  const visit = (message: CanonicalMessage, index: number) => {
    if (!Array.isArray(message.content)) return;
    const stale =
      index >= 0 &&
      message.metadata?.status === AWAITING_AUTHORIZATION_STATUS &&
      started.has(message.id);
    for (const block of message.content as Array<ContentBlock | null>) {
      if (block?.type === "tool_call" && typeof block.id === "string") {
        issuer.set(block.id, index);
        if (index < 0) continue;
        let calls = states.get(index);
        if (calls === undefined) states.set(index, (calls = new Map()));
        calls.set(block.id, "open");
      } else if (
        block?.type === "tool_result" &&
        typeof block.toolCallId === "string"
      ) {
        const from = issuer.get(block.toolCallId);
        if (from === undefined || from < 0) continue;
        if (index >= 0) resultIssuer.set(block, from);
        if (stale) continue;
        const calls = states.get(from)!;
        if (index < 0) calls.set(block.toolCallId, "answered_after");
        else if (calls.get(block.toolCallId) === "open") {
          calls.set(block.toolCallId, "answered");
        }
      }
    }
  };
  messages.forEach(visit);
  for (const message of options.followedBy ?? []) visit(message, -1);

  // Per issuing message: the call ids to remove, or "all" for the message.
  const removed = new Map<number, Set<string> | "all">();
  for (const [index, calls] of states) {
    const open = [...calls].filter(([, state]) => state === "open");
    if (open.length === 0) continue;
    const answeredAfter = [...calls.values()].includes("answered_after");
    removed.set(
      index,
      answeredAfter ? new Set(open.map(([callId]) => callId)) : "all",
    );
  }
  if (removed.size === 0) return [...messages];

  const kept: CanonicalMessage[] = [];
  messages.forEach((message, index) => {
    const own = removed.get(index);
    if (own === "all") return;
    if (!Array.isArray(message.content)) {
      kept.push(message);
      return;
    }
    const content = message.content.filter((block) => {
      if (own !== undefined && block?.type === "tool_call") {
        return !own.has(block.id);
      }
      const from = resultIssuer.get(block);
      if (from === undefined) return true;
      const gone = removed.get(from);
      if (gone === undefined) return true;
      return (
        gone !== "all" &&
        !(block.type === "tool_result" && gone.has(block.toolCallId))
      );
    });
    if (content.length === message.content.length) {
      kept.push(message);
      return;
    }
    // Reasoning left at the end of a message that lost calls was issued
    // with a call that is gone; a provider refuses it there.
    if (own !== undefined) {
      while (content.at(-1)?.type === "reasoning") content.pop();
    }
    if (content.length > 0) kept.push({ ...message, content });
  });
  return kept;
}

/**
 * A reconciled action appends a second tool-result message for the same call.
 * Providers reject duplicate tool results, so the projected context keeps only
 * the latest result per call; the raw journal retains every receipt.
 *
 * A call the authorization gate held is different in one way: its first
 * result is a placeholder, and the session is a legal write target while it
 * waits, so a user message or child result can land before the answer does.
 * Providers also reject a result that is not adjacent to its call, so the
 * answer is emitted where the placeholder stood rather than where it was
 * appended. Results that supersede a real receipt keep their append position.
 */
function supersedeToolResults(
  messages: CanonicalMessage[],
): CanonicalMessage[] {
  // A call id names a call only within the message that issued it: some
  // providers reuse ids from turn to turn. A result therefore belongs to the
  // latest issuance of its id before it, and "the same call" below means the
  // same issuance, so one turn's result never supersedes another turn's.
  const issuances = new Map<string, number>();
  const callKey = new Map<ContentBlock, string>();
  for (const message of messages) {
    if (!Array.isArray(message.content)) continue;
    for (const block of message.content as Array<ContentBlock | null>) {
      if (block?.type === "tool_call" && typeof block.id === "string") {
        issuances.set(block.id, (issuances.get(block.id) ?? 0) + 1);
      } else if (block?.type === "tool_result") {
        callKey.set(
          block,
          `${issuances.get(block.toolCallId) ?? 0}:${block.toolCallId}`,
        );
      }
    }
  }
  const lastResultIndex = new Map<string, number>();
  const placeholderIndex = new Map<string, number>();
  const seen = new Set<string>();
  messages.forEach((message, index) => {
    if (message.role !== "tool" || !Array.isArray(message.content)) return;
    const placeholder =
      message.metadata?.status === AWAITING_AUTHORIZATION_STATUS;
    for (const block of message.content) {
      if (block.type !== "tool_result") continue;
      const key = callKey.get(block)!;
      if (!seen.has(key)) {
        seen.add(key);
        if (placeholder) placeholderIndex.set(key, index);
      }
      lastResultIndex.set(key, index);
    }
  });
  return messages.flatMap((message, index) => {
    if (message.role !== "tool" || !Array.isArray(message.content)) {
      return [message];
    }
    const relocated: CanonicalMessage[] = [];
    const content = message.content.filter((block) => {
      if (block.type !== "tool_result") return true;
      const key = callKey.get(block)!;
      const last = lastResultIndex.get(key);
      const anchor = placeholderIndex.get(key);
      if (last === index) return anchor === undefined || anchor === index;
      if (anchor === index && last !== undefined) {
        const answer = messages[last]!;
        relocated.push({
          ...answer,
          content: answer.content.filter(
            (candidate) =>
              candidate.type === "tool_result" &&
              callKey.get(candidate) === key,
          ),
        });
      }
      return false;
    });
    if (content.length === message.content.length) return [message];
    return [
      ...(content.length === 0 ? [] : [{ ...message, content }]),
      ...relocated,
    ];
  });
}

export function messageEvent(
  message: CanonicalMessage,
  turnId: string | null = null,
): AppendEventInput<{ message: CanonicalMessage }> {
  return {
    category: "context",
    type: EVENT_TYPES.messageAppended,
    affectsContext: true,
    turnId,
    data: { message },
  };
}

/** Options of `userMessage()`. */
export interface UserMessageOptions {
  /**
   * Source of the message id and timestamp. Default `defaultRuntime`. Pass
   * the runtime the journal and the loop were given, so that a host with
   * its own ids or clock, or a test with `fixedRuntime()`, gets them here
   * too.
   */
  runtime?: RuntimeServices;
  /** `message.metadata`, journaled as given. Omitted: no metadata. */
  metadata?: Metadata;
}

/**
 * The append input for a user text message:
 * `journal.append(sessionId, userMessage("Look up the answer."))`. It is
 * `messageEvent()` over a one-block user message, so the event is a
 * context-visible `message.appended` with a null turn id. The message id
 * is `runtime.createId("msg")` and its `createdAt` is `runtime.nowIso()`,
 * taken in that order from `options.runtime` (default `defaultRuntime`).
 * For any other role, several blocks, or a turn id, build the message and
 * call `messageEvent()`.
 *
 * Throws `TypeError`, before anything is taken from the runtime, for:
 *
 * - a `text` that is not a string (`userMessage text must be a string`) or
 *   is empty (`userMessage text must not be empty`): an empty text block is
 *   one a provider refuses, so it is refused here and not at the next model
 *   call;
 * - a second argument that is not a plain options object: `null`, an
 *   array, a string, or a runtime passed bare, which is refused instead of
 *   being ignored (`userMessage options must be an object such as
 *   { runtime }`);
 * - an option key other than `runtime` and `metadata`
 *   (`userMessage options.<key> is not an option`), so a misspelt key or a
 *   field of the event such as `turnId` is not silently dropped;
 * - a `runtime` without `createId` and `nowIso` functions
 *   (`userMessage options.runtime must have createId and nowIso
 *   functions`);
 * - a `metadata` that is not an object (`userMessage metadata must be an
 *   object`).
 */
export function userMessage(
  text: string,
  options: UserMessageOptions = {},
): AppendEventInput<{ message: CanonicalMessage }> {
  if (typeof text !== "string") {
    throw new TypeError("userMessage text must be a string");
  }
  if (text === "") {
    throw new TypeError("userMessage text must not be empty");
  }
  if (
    typeof options !== "object" ||
    options === null ||
    Array.isArray(options) ||
    typeof (options as Partial<RuntimeServices>).createId === "function"
  ) {
    throw new TypeError(
      "userMessage options must be an object such as { runtime }",
    );
  }
  for (const key of Object.keys(options)) {
    if (key !== "runtime" && key !== "metadata") {
      throw new TypeError(`userMessage options.${key} is not an option`);
    }
  }
  const { metadata } = options;
  if (
    metadata !== undefined &&
    (typeof metadata !== "object" ||
      metadata === null ||
      Array.isArray(metadata))
  ) {
    throw new TypeError("userMessage metadata must be an object");
  }
  const given: unknown = options.runtime;
  if (
    given !== undefined &&
    (typeof given !== "object" ||
      given === null ||
      typeof (given as Partial<RuntimeServices>).createId !== "function" ||
      typeof (given as Partial<RuntimeServices>).nowIso !== "function")
  ) {
    throw new TypeError(
      "userMessage options.runtime must have createId and nowIso functions",
    );
  }
  const runtime = options.runtime ?? defaultRuntime;
  return messageEvent({
    id: runtime.createId("msg"),
    role: "user",
    createdAt: runtime.nowIso(),
    content: [{ type: "text", text }],
    ...(metadata === undefined ? {} : { metadata }),
  });
}

export function compactionEvent(
  data: ContextCompaction,
  turnId: string | null = null,
): AppendEventInput<ContextCompaction> {
  return {
    category: "context",
    type: EVENT_TYPES.contextCompacted,
    affectsContext: true,
    turnId,
    data,
  };
}

function deduplicateArtifacts(refs: ArtifactRef[]): ArtifactRef[] {
  return [...new Map(refs.map((ref) => [ref.sha256, ref])).values()];
}

export interface ProjectionDefinition<TState> {
  name: string;
  version: number;
  initial(): TState;
  reduce(state: TState, event: JournalEvent): TState;
}

export interface ProjectionSnapshot<TState> {
  name: string;
  version: number;
  sessionId: string;
  throughSequence: number;
  throughEventId: string | null;
  state: TState;
}

export function foldProjection<TState>(
  sessionId: string,
  events: JournalEvent[],
  definition: ProjectionDefinition<TState>,
  prior?: ProjectionSnapshot<TState>,
): ProjectionSnapshot<TState> {
  if (
    prior !== undefined &&
    (prior.name !== definition.name ||
      prior.version !== definition.version ||
      prior.sessionId !== sessionId)
  ) {
    throw new Error(
      "projection snapshot does not match its definition or session",
    );
  }
  if (prior !== undefined) {
    if (
      !Number.isSafeInteger(prior.throughSequence) ||
      prior.throughSequence < 0 ||
      (prior.throughSequence === 0
        ? prior.throughEventId !== null
        : typeof prior.throughEventId !== "string" ||
          prior.throughEventId.length === 0)
    ) {
      throw new Error("projection snapshot has an invalid journal boundary");
    }
    if (events[0]?.sequence === 1) {
      validateChain(sessionId, events);
      const boundary =
        prior.throughSequence === 0
          ? undefined
          : events[prior.throughSequence - 1];
      if (
        prior.throughSequence > 0 &&
        (boundary?.sequence !== prior.throughSequence ||
          boundary.id !== prior.throughEventId)
      ) {
        throw new Error("projection snapshot does not match the raw journal");
      }
    } else {
      validateChain(sessionId, events, {
        parentId: prior.throughEventId,
        startingSequence: prior.throughSequence + 1,
      });
    }
  } else {
    validateChain(sessionId, events);
  }

  let state = cloneJson(prior?.state ?? definition.initial());
  const remaining = events.filter(
    (event) => event.sequence > (prior?.throughSequence ?? 0),
  );
  for (const event of remaining) state = definition.reduce(state, event);
  const head = remaining.at(-1);
  return {
    name: definition.name,
    version: definition.version,
    sessionId,
    throughSequence: head?.sequence ?? prior?.throughSequence ?? 0,
    throughEventId: head?.id ?? prior?.throughEventId ?? null,
    state,
  };
}

export interface ProjectionStore {
  /** Load a disposable view; null means the caller should rebuild it. */
  load<TState>(
    sessionId: string,
    name: string,
    version: number,
  ): Promise<ProjectionSnapshot<TState> | null>;
  save<TState>(snapshot: ProjectionSnapshot<TState>): Promise<void>;
}

export function assertProjectionSnapshot<TState>(
  snapshot: ProjectionSnapshot<TState>,
  expected?: { sessionId: string; name: string; version: number },
): void {
  assertJsonSerializable(snapshot);
  if (
    typeof snapshot.sessionId !== "string" ||
    snapshot.sessionId.length === 0 ||
    typeof snapshot.name !== "string" ||
    snapshot.name.length === 0 ||
    !Number.isSafeInteger(snapshot.version) ||
    snapshot.version < 1 ||
    !Number.isSafeInteger(snapshot.throughSequence) ||
    snapshot.throughSequence < 0 ||
    (snapshot.throughSequence === 0
      ? snapshot.throughEventId !== null
      : typeof snapshot.throughEventId !== "string" ||
        snapshot.throughEventId.length === 0)
  ) {
    throw new TypeError("projection snapshot envelope is invalid");
  }
  if (
    expected !== undefined &&
    (snapshot.sessionId !== expected.sessionId ||
      snapshot.name !== expected.name ||
      snapshot.version !== expected.version)
  ) {
    throw new Error("projection snapshot identity mismatch");
  }
}

/** Ephemeral replaceable views for tests and runtime-local caches. */
export class MemoryProjectionStore implements ProjectionStore {
  private readonly snapshots = new Map<string, ProjectionSnapshot<unknown>>();

  async load<TState>(
    sessionId: string,
    name: string,
    version: number,
  ): Promise<ProjectionSnapshot<TState> | null> {
    const snapshot = this.snapshots.get(this.key(sessionId, name, version));
    if (snapshot === undefined) return null;
    assertProjectionSnapshot(snapshot, { sessionId, name, version });
    return cloneJson(snapshot) as ProjectionSnapshot<TState>;
  }

  async save<TState>(snapshot: ProjectionSnapshot<TState>): Promise<void> {
    assertProjectionSnapshot(snapshot);
    this.snapshots.set(
      this.key(snapshot.sessionId, snapshot.name, snapshot.version),
      cloneJson(snapshot) as ProjectionSnapshot<unknown>,
    );
  }

  private key(sessionId: string, name: string, version: number): string {
    if (!Number.isSafeInteger(version) || version < 1) {
      throw new TypeError("projection version must be a positive safe integer");
    }
    return JSON.stringify([sessionId, name, version]);
  }
}
