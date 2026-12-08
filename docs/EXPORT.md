# Trajectory export (ATIF)

`toAtifTrajectory()` converts one session into a document in the
[Agent Trajectory Interchange Format](https://github.com/harbor-framework/harbor/blob/main/rfcs/0001-trajectory-format.md)
(ATIF): the JSON format that Harbor and other trajectory viewers, dataset
tools, and training pipelines read. It writes `schema_version: "ATIF-v1.8"`,
exported as `ATIF_SCHEMA_VERSION`.

The export is a pure function with no I/O. It is also **lossy by design**.
ATIF describes a conversation with tool calls. A kernel journal also holds
receipts, exact provider responses, lifecycle events, and records that ATIF
has no fields for. The journal is the source of truth. An ATIF file is a
view of it for other tools, and a journal cannot be rebuilt from one.

Two rules shape every mapping below:

- **Nothing is invented.** An optional ATIF field the journal cannot support
  is omitted, never estimated or defaulted.
- **Nothing vanishes without a trace.** Content with no ATIF form becomes a
  placeholder that names it, and events that produce no step are counted in
  the output.

## Usage

```ts
import {
  toAtifTrajectory,
  type AtifTrajectory,
  type HarnessStorage,
} from "@sagapranav/harness-kernel";

export async function exportSession(
  storage: HarnessStorage,
  sessionId: string,
): Promise<AtifTrajectory> {
  const session = await storage.sessions.getSession(sessionId);
  const config =
    session && (await storage.sessions.getConfig(session.configId));
  if (!session || !config) throw new Error(`unknown session ${sessionId}`);
  return toAtifTrajectory({
    session,
    events: await storage.journal.read(sessionId),
    config,
    agent: { name: "my-harness", version: "1.2.0" },
  });
}
```

The function returns a plain object. Your host writes the file, for example
`JSON.stringify(trajectory, null, 2)` to `trajectory.json`.

| Input          | Required | Meaning                                                                                   |
| -------------- | -------- | ----------------------------------------------------------------------------------------- |
| `session`      | yes      | The `SessionDescriptor`                                                                   |
| `events`       | yes      | The session's complete journal, from sequence 1 (the chain is validated)                  |
| `config`       | yes      | The session's `ImmutableRunConfig`; its `id` must equal `session.configId`                |
| `agent`        | no       | `{ name, version }` of the agent system; see below                                        |
| `children`     | no       | Where each child session's trajectory can be found; see [Child sessions](#child-sessions) |
| `inherited`    | no       | Context a child inherited from its parent; see [Inherited context](#inherited-context)    |
| `artifactPath` | no       | Maps an image or audio `ArtifactRef` to the path the file will have beside the trajectory |
| `notes`        | no       | Copied to the ATIF `notes` field                                                          |

ATIF requires an agent name and version, and nothing in a config supplies
them. Pass `agent`, or record an
[`environment.recorded`](RECORD.md#environment) event with a
`harness`; the export uses the first one in the journal. With neither it
throws rather than make one up.

Kernel-specific data lives only inside ATIF's `extra` objects, under the
single key `harness_kernel` (`ATIF_EXTRA_KEY`). The two exceptions follow the
RFC's own conventions: provider metrics such as `reasoning_tokens` sit
directly in `metrics.extra`, where the RFC puts them, and compaction steps
carry the RFC's `context_management` object.

## Mapping

### Root and agent

| ATIF field                    | Source                                                                                                 |
| ----------------------------- | ------------------------------------------------------------------------------------------------------ |
| `schema_version`              | `"ATIF-v1.8"`                                                                                          |
| `session_id`                  | `session.id`                                                                                           |
| `trajectory_id`               | `session.id` (unique per kernel session, so it can be embedded as a child trajectory)                  |
| `agent.name`, `agent.version` | `agent` input, else the first recorded `environment.harness`                                           |
| `agent.model_name`            | `config.provider.model` (the requested model)                                                          |
| `agent.tool_definitions`      | `config.tools` in OpenAI function-calling form (`toOpenAIChatTools()`); `[]` for no tools              |
| `agent.extra.harness_kernel`  | `config_id`, `config_version`, `provider`, and when set `endpoint`, `max_output_tokens`, `temperature` |
| `steps`                       | See the next sections                                                                                  |
| `notes`                       | `notes` input                                                                                          |
| `final_metrics`               | See [Metrics](#metrics)                                                                                |
| `extra.harness_kernel`        | Session and journal identity and the export's own counts; listed below the table                       |
| `subagent_trajectories`       | Embedded child trajectories from `children`                                                            |
| `continued_trajectory_ref`    | Never written; one session is one trajectory                                                           |

`extra.harness_kernel` at the root holds `session` (ID, config ID, creation
time, parent and fork event, purpose), `journal` (event count and head event
ID), `run_outcomes`, `omitted_events`, `superseded_compactions` and
`unlinked_child_sessions`.

### Steps

Steps follow journal order and are numbered from 1. ATIF requires at least
one step, so a session with no system prompt and no context-visible message
throws instead of exporting `steps: []`.

| Journal content                                    | ATIF step                                                                     |
| -------------------------------------------------- | ----------------------------------------------------------------------------- |
| `config.systemPrompt`, when non-empty              | First step: `source: "system"`, `message` = the prompt. No timestamp          |
| Each `inherited` message                           | Steps marked `is_copied_context: true`, before the session's own              |
| Context-visible event with a `user` message        | `source: "user"`, `message` = the content                                     |
| Context-visible event with a `system` message      | `source: "system"`, `message` = the content                                   |
| Context-visible event with an `assistant` message  | `source: "agent"`; see [Agent steps](#agent-steps)                            |
| `tool_result` block, in a `tool` or `user` message | An entry in the `observation.results` of the step that made the call          |
| `child.completed`                                  | `source: "system"` with an observation; see [Child sessions](#child-sessions) |
| `context.compacted`                                | `source: "system"` with `context_management`; see [Compaction](#compaction)   |
| `mailbox.message.received`                         | A `user` step like any other context-visible message, with `event_type` set   |
| `model.call.completed`                             | Metrics on the agent step of the same turn                                    |
| `run.completed`                                    | `extra.harness_kernel.run_outcomes`                                           |
| Every other event                                  | No step; counted in `extra.harness_kernel.omitted_events`                     |

"Context-visible" is the rule `projectContext()` uses: `affectsContext` is
true and `data.message` is a canonical message. Event types your host defines
that follow the rule are exported the same way.

`timestamp` is the journal event's timestamp. Each step's
`extra.harness_kernel` carries the `event_id` it came from, the `turn_id`
when there is one, and the `event_type` when it is not `message.appended`, so
a step can be joined back to the journal, and to feedback and evaluations
that target that event or turn.

### Agent steps

| ATIF field          | Source                                                                                           |
| ------------------- | ------------------------------------------------------------------------------------------------ |
| `message`           | The message's content other than reasoning and tool calls; `""` when it has none                 |
| `reasoning_content` | Text of the `reasoning` blocks, joined by newlines; omitted when there is none                   |
| `tool_calls`        | One entry per `tool_call` block, in order: `tool_call_id`, `function_name`, `arguments`          |
| `observation`       | Results for those calls, in the order they were journaled                                        |
| `model_name`        | The served model of the turn's last model call, else its requested model                         |
| `metrics`           | From the turn's `model.call.completed` telemetry; see [Metrics](#metrics)                        |
| `llm_call_count`    | Number of `model.call.completed` events of the turn, including failed attempts that were retried |
| `reasoning_effort`  | Never written; the kernel does not record it                                                     |

Parallel tool calls stay in one step, with one observation result each,
matched by `source_call_id`. An assistant message with no recorded model
call, such as one a host appended, has no `metrics` and no `llm_call_count`.

#### Edge cases

- **Tool arguments.** ATIF requires an object. Tool input that is not a JSON
  object exports as `arguments: {}` with the real value in
  `tool_calls[].extra.harness_kernel.input`. A recorded `inputParseError`
  goes to `input_parse_error` beside it.
- **Failed tool calls.** ATIF has no error flag. Each result carries
  `extra.harness_kernel.is_error`, plus the receipt `status` and
  `invocation_id` when the tool-result message recorded them.
- **Gated tool calls.** A call the authorization gate denied exports the
  denial text as its result, with `status: "denied"` and no `invocation_id`,
  since nothing ran. A call that is held when the export is taken exports its
  placeholder, with `status: "awaiting_authorization"`. The two strings are
  the exported constants `DENIED_STATUS` and `AWAITING_AUTHORIZATION_STATUS`.
  See [GUARDS.md](GUARDS.md).
- **Reconciled actions.** When a later receipt supersedes a `pending` one,
  or a real result supersedes an awaiting-authorization placeholder, the
  journal holds two results for one call. The export keeps the latest, as
  the context does.
- **Results without a call.** A tool result whose call is not in the
  trajectory cannot use `source_call_id`, which must name a call of the same
  step. It becomes a `system` step with an observation and the ID in
  `extra.harness_kernel.tool_call_id`.
- **A child's own result for an inherited call.** When `inherited` context
  ends in an open tool call and the child's journal holds its result, the
  result is not attached to the copied step: consumers filter copied steps
  out, and the result is the child's own work. It becomes the child's own
  `system` step in the same form, marked
  `extra.harness_kernel.answers_copied_tool_call`.
- **Malformed content.** A content entry that is not a block, which
  `projectContext()` tolerates, becomes the text
  `[unencodable malformed block]`.
- **Opaque reasoning.** Redacted or signature-only reasoning has no text.
  The step records how many such blocks there were in
  `extra.harness_kernel.opaque_reasoning_blocks`.

### Content, images, and files

A message or tool result made only of text exports as a string, with blocks
joined by newlines as the provider encoders join them. Anything else exports
as an ATIF content-part array.

Image and file blocks are artifact references in the kernel, and they stay
references in ATIF, which stores media as separate files:

| Block                                                                | ATIF part                                                                       |
| -------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| `text`                                                               | `{ type: "text", text }`                                                        |
| `image` of type `image/jpeg`, `image/png`, `image/gif`, `image/webp` | `{ type: "image", source: { media_type, path } }`                               |
| `file` of an ATIF audio type (listed below)                          | `{ type: "audio", source: { media_type, path } }`                               |
| Any other `image` or `file`                                          | Text placeholder, e.g. `[unencodable file block: sha256:9f2c…]`                 |
| `provider` block                                                     | Text placeholder, e.g. `[unencodable provider block anthropic/server_tool_use]` |

The ATIF audio types are `audio/wav`, `audio/mpeg`, `audio/mp4`, `audio/aac`,
`audio/ogg`, `audio/flac`, `audio/webm` and `audio/aiff`.

`path` is `artifactPath(artifact)` when you supply the function, and otherwise
the artifact's content-addressed `uri` (`sha256:<digest>`). The export never
reads or writes bytes. A host that wants a self-contained directory copies
each artifact out of its `ArtifactStore` and passes the matching resolver:

```ts
// Fragment: assumes session, events, config and agent as in the first snippet.
toAtifTrajectory({
  session,
  events,
  config,
  agent,
  artifactPath: (artifact) => `images/${artifact.sha256}.png`,
});
```

Harbor's validator checks that referenced local images exist; with the
default `sha256:` paths, run it with `--no-validate-images` or supply a
resolver. The full `ArtifactRef` of every image and file in a step or result
(digest, byte count, media type, name) is listed in its
`extra.harness_kernel.artifacts`. Placeholders use the same wording as the
provider encoders' `unencodable: "describe"` mode.

### Metrics

Per agent step, from the turn's model calls:

| ATIF field                                  | Source                                                                         |
| ------------------------------------------- | ------------------------------------------------------------------------------ |
| `metrics.prompt_tokens`                     | Whole-prompt tokens, cached included: `telemetryCacheUsage().totalInputTokens` |
| `metrics.cached_tokens`                     | `usage.cacheReadTokens`, when reported and `prompt_tokens` is present          |
| `metrics.completion_tokens`                 | `usage.outputTokens`                                                           |
| `metrics.cost_usd`                          | `telemetry.costUsd`, when the provider reported a cost                         |
| `metrics.extra.cache_creation_input_tokens` | `usage.cacheWriteTokens`, when reported                                        |
| `metrics.extra.cache_creation_by_ttl`       | `usage.cacheWrites` as `{ "5m": n, "1h": n }`, when reported                   |
| `metrics.extra.reasoning_tokens`            | `usage.reasoningTokens`, when reported                                         |
| `metrics.extra.latency_ms`                  | `telemetry.latencyMs`                                                          |
| `metrics.extra.stop_reason`                 | `telemetry.stopReason` of the last call                                        |
| `metrics.extra.request_id`                  | `telemetry.requestId` of the last call, when recorded                          |

ATIF defines `prompt_tokens` as all input tokens with `cached_tokens` a
subset of it. Providers disagree on what their input count contains, so the
export derives it through the cross-provider helper described in
[CACHING.md](CACHING.md): Anthropic's `input + cache read + cache creation`,
OpenAI's `prompt_tokens` as it is. When a call reports cache tokens and its
accounting is unknown, `prompt_tokens` is omitted. `cached_tokens` is then
omitted too, since it is defined only as a part of `prompt_tokens`. The
reported figures are given as `metrics.extra.reported_input_tokens` and
`metrics.extra.reported_cache_read_tokens`.

When a turn took several model calls (a failed attempt and its retry), the
token, cost, and latency figures are sums, and `llm_call_count` says how many
calls they cover, as the RFC specifies for aggregated steps.

`final_metrics`:

| ATIF field                                                                | Rule                                                                                                |
| ------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `total_steps`                                                             | Always the number of steps                                                                          |
| `total_prompt_tokens`, `total_completion_tokens`                          | Sum over steps; omitted unless every step with metrics has the figure                               |
| `total_cost_usd`                                                          | Sum over steps; omitted unless every step with metrics has a cost                                   |
| `total_cached_tokens`                                                     | Sum over the steps that report it; omitted when none does, or when `total_prompt_tokens` is omitted |
| `extra.total_cache_creation_input_tokens`, `extra.total_reasoning_tokens` | Sum over the steps that report it                                                                   |

A partial sum presented as a total would be a wrong number, so totals that
cannot cover every model call are left out. The totals cover exported steps.
A model call whose response never became a message (a terminal failure or an
interrupted turn) has no step. It is counted under `omitted_events`, and its
usage is in the journal and in the telemetry summary, a derived view (a
projection, in the code) described in [TELEMETRY.md](TELEMETRY.md).

### Compaction

A valid `context.compacted` event exports as the RFC's context-management
step (section VII):

```json
{
  "step_id": 5,
  "source": "system",
  "message": "",
  "observation": { "results": [{ "content": "Summary: …" }] },
  "extra": {
    "context_management": { "type": "compaction", "boundary": "replace" },
    "harness_kernel": {
      "event_id": "evt_…",
      "event_type": "context.compacted",
      "recorded_at": "2026-03-01T10:00:28.000Z",
      "summarizes_through_event_id": "evt_…",
      "scope": "local"
    }
  }
}
```

The RFC's rule for `"replace"` is that later steps see the observation
content plus the steps after the boundary step. A kernel compaction
summarizes through an earlier event and keeps every message after that
event, including ones journaled before the compaction itself. The step is
therefore placed **directly after the step of the event it summarizes
through**, not at the compaction's own position. A consumer applying the
RFC's rule then rebuilds the context of every model call made **after the
compaction was recorded**, which is what `projectContext()` returns. When
that placement moves the step ahead of later-journaled steps, its
`timestamp` is omitted so that step timestamps read forward; the real time
is always in `recorded_at`.

Earlier steps stay in the trajectory, as the RFC requires. A compaction that
`projectContext()` ignores (a missing or unsafe boundary) never changed the
context, so it gets no step and is counted under `omitted_events`.

`projectContext()` applies the compaction journaled last. If that one
summarizes through an **earlier** event than a previous compaction did, its
step would sit before the previous one's, and a consumer reading `"replace"`
boundaries in step order would end on the wrong summary. A compaction
overridden this way therefore gets no step. It is listed under
`extra.harness_kernel.superseded_compactions` with its `event_id`,
`recorded_at`, `summarizes_through_event_id`, `scope`, `summary`, and
`superseded_by_event_id`. Compactions whose boundaries move forward, the
usual case, each keep their own step.

Three mismatches remain, because one static list of steps cannot show a
context that changed over time:

- An agent step that sits between the boundary step and the compaction's
  `recorded_at` ran **before** the compaction existed. The model saw the
  context as it stood before this compaction, not the summary the `"replace"`
  rule yields. A
  step without a `timestamp` whose `recorded_at` is later than the steps
  after it marks this case.
- While an overridden compaction was the latest, model calls saw its summary.
  The export describes the final context only.
- With `scope: "local"` in a child session, the kernel keeps the inherited
  parent context in front of the summary, while ATIF's `"replace"` rule
  discards every earlier step, copied ones included. The `scope` is exported
  so a consumer can tell.

### Child sessions

A parent journal never contains a child's transcript, only references, and
the export keeps that shape. Pass one `AtifChildReference` per child:

```ts
// Fragment: assumes journal, agent, the parent and child SessionDescriptors, and their configs.
const childTrajectory = toAtifTrajectory({
  session: child,
  events: await journal.read(child.id),
  config: childConfig,
  agent,
});

toAtifTrajectory({
  session: parent,
  events: await journal.read(parent.id),
  config,
  agent,
  children: [
    { sessionId: child.id, trajectory: childTrajectory }, // embed, or
    // { sessionId: child.id, trajectoryPath: "children/child.json" },
  ],
});
```

| Reference field  | Effect                                                                              |
| ---------------- | ----------------------------------------------------------------------------------- |
| `trajectory`     | Embedded under `subagent_trajectories`; the ref carries its `trajectory_id`         |
| `trajectoryPath` | The ref carries `trajectory_path`, for a child stored as its own file               |
| `toolCallId`     | Attaches the ref to that tool call's observation, for a child started inside a tool |

ATIF resolves a reference by `trajectory_id` or `trajectory_path`, so each
reference needs a `trajectory` or a `trajectoryPath`; both may be given. The
kernel child session ID is always included as the informational `session_id`.

Where the reference appears:

- **`child.completed`** becomes a `system` step whose observation result
  holds the child's conclusion as `content` and the
  `subagent_trajectory_ref`. Status, `none_found`, and confidence are in the
  ref's and the step's `extra.harness_kernel`.
- **`child.started`** with no completion yet becomes a `system` step whose
  result holds only the ref, so a running child is linked too. Once the
  child has completed, `child.started` is counted under `omitted_events` and
  the completion step carries the link.
- **`toolCallId`** attaches the ref to the result of that call, creating a
  content-less result if the call has no result yet.

When no reference is supplied for a child, no ref is written, because one
that cannot be resolved is invalid ATIF. The step is written all the same, for a
running child as well as a completed one, and the child's ID stays in its
`extra.harness_kernel.child_session_id`; a running child's step then has no
observation. A reference that matches nothing in the journal is listed under
`extra.harness_kernel.unlinked_child_sessions`.

### Inherited context

A child's journal does not contain the parent context it started from; that
context is computed from the parent's journal up to the fork event. By
default the child's trajectory therefore begins at its first own event, and
`extra.harness_kernel.session` names the `parent_session_id` and
`fork_event_id`.

To make a child trajectory self-contained, pass the inherited messages. They
are exported first, with `is_copied_context: true`, which the RFC defines for
steps copied from another trajectory and which training pipelines must
filter out:

```ts
// Fragment: assumes journal, agent, childConfig, and child (the child's SessionDescriptor).
const { parentSessionId, forkEventId } = child;
if (parentSessionId === undefined) throw new Error("not a child session");

// For a child of a root session: the parent's context at the fork event,
// without a message whose tool calls neither the parent (by then) nor the
// child answered.
const parentEvents = await journal.read(parentSessionId);
const fork = parentEvents.findIndex((event) => event.id === forkEventId);
if (fork < 0) throw new Error("fork event not found");
const childEvents = await journal.read(child.id);
const fromParent = projectContext(
  parentSessionId,
  parentEvents.slice(0, fork + 1),
).messages;
const own = projectContext(child.id, childEvents).messages;
const shown = new Set(
  omitUnansweredToolCalls([...fromParent, ...own]).map((message) => message.id),
);
const inherited = fromParent.filter((message) => shown.has(message.id));

toAtifTrajectory({
  session: child,
  events: childEvents,
  config: childConfig,
  agent,
  inherited,
});
```

`omitUnansweredToolCalls()` makes the list match what the child's model was
shown: a child forked inside a parent's tool call does not inherit the
assistant message that issued the call, unless the child's own journal
answers that call
([What a child inherits](LOOP.md#what-a-child-inherits)). Without it, the
export of such a child could start with a tool call that has no result.

Copied steps carry the message's `createdAt` as `timestamp` and its ID in
`extra.harness_kernel.message_id`. They have no metrics.

## What ATIF cannot carry

Everything below stays in the journal and is absent from the export unless a
row says otherwise.

| Kernel data                                                                                      | In the export                                                                       |
| ------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------- |
| Raw provider responses (`providerSnapshot`)                                                      | Lost                                                                                |
| Provider metadata on blocks (`providerMetadata`)                                                 | Lost                                                                                |
| Reasoning signatures, encrypted reasoning, `reasoning_details`                                   | Lost; only visible reasoning text is kept, opaque blocks are counted                |
| Unknown provider blocks (`provider` blocks)                                                      | A text placeholder naming provider and type; the payload is lost                    |
| Image and file bytes                                                                             | Not included; a path or content address, plus the `ArtifactRef` in `extra`          |
| Files that are not ATIF images or audio                                                          | A text placeholder with the content address                                         |
| Action receipts (`action.started`, `action.completed`)                                           | Lost, except `status` and `invocation_id` on the observation result                 |
| Authority grants, idempotency keys, expected and observed postconditions, external operation IDs | Lost                                                                                |
| Evidence references on receipts, child results, and compactions                                  | Lost                                                                                |
| Compactions overridden by a later one with an earlier boundary                                   | No step; listed with their summary under `superseded_compactions`                   |
| Superseded `pending` or `unknown` tool results, and answered authorization placeholders          | Lost; the latest result per call is kept                                            |
| Authorization decisions and requests, budget stops                                               | Lost; counted in `omitted_events`. A denial survives as its tool result             |
| Config-change markers and context fingerprints on `model.call.started`                           | Lost                                                                                |
| Tool-call input that is not a JSON object                                                        | `arguments: {}`; the value is in the tool call's `extra`                            |
| Feedback and evaluations (`feedback.recorded`, `evaluation.recorded`)                            | Lost; counted in `omitted_events`. Join on `event_id` and `turn_id` in step `extra` |
| Environment and workspace records                                                                | Lost, except the `harness` name and version when used for `agent`                   |
| `model.call.started`, `model.call.interrupted`, `model.protocol.error`                           | Lost; counted in `omitted_events`                                                   |
| Model calls with no assistant message (failed or interrupted)                                    | No step, no metrics; counted in `omitted_events`                                    |
| Per-call metrics within a retried turn                                                           | Aggregated into the step; `llm_call_count` gives the number of calls                |
| Requested versus served model, per call                                                          | The step has the served model; the root has the requested one                       |
| `session.started`, descriptor metadata, config metadata                                          | Lost, except the session fields listed under [Root and agent](#root-and-agent)      |
| Mailbox messages as sent, and their delivery receipts                                            | Lost; the delivered message is a `user` step                                        |
| Unknown event types, and event types your host defines                                           | Counted in `omitted_events`, unless context-visible with a message                  |
| Event category, version, sequence, and parent chain                                              | Lost; steps keep the `event_id`                                                     |
| A child's inherited context                                                                      | Absent unless passed as `inherited`                                                 |
| The child transcript                                                                             | A separate trajectory, referenced or embedded                                       |
| Reasoning effort, token IDs, log probabilities                                                   | Never written; the kernel does not record them                                      |

`extra.harness_kernel.omitted_events` is a map from event type to the number
of events of that type that produced no step and no metrics, for example
`{ "action.started": 2, "action.completed": 2, "feedback.recorded": 1 }`. It
is the export's own account of what it left behind.
[`examples/guarded-agent.ts`](../examples/guarded-agent.ts) prints a complete
trajectory, including a denied call and this map.

## Validating

The kernel does not ship a validator. Harbor's reference validator checks the
schema, sequential step IDs, tool-call references, timestamps, and referenced
images:

```bash
python -m harbor.utils.trajectory_validator trajectory.json
```

Harbor's models reject undeclared fields, which is why every kernel-specific
value sits under a declared `extra` object.

## Sources

- Harbor, [RFC 0001: Agent Trajectory Interchange Format](https://github.com/harbor-framework/harbor/blob/main/rfcs/0001-trajectory-format.md),
  version 1.8: every field name, required and optional status, the token
  accounting rule for `prompt_tokens` and `cached_tokens`, `metrics.extra`
  for cache-creation and reasoning tokens, how references to child
  trajectories resolve, `is_copied_context`, `llm_call_count`, and the
  context-management convention.
- Harbor, [ATIF documentation](https://docs.harborframework.com/agents/atif):
  the current version string, the `trajectory.json` convention, the
  validator, and the rule that custom data belongs in `extra`.
