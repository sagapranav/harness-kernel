# Loop guards

Four opt-in additions to `runAgentLoop()`: an authorization gate, a budget
stop, a config change marker, and a context fingerprint. Each one is a host
hook or flag plus journaled facts. The kernel records what was decided and
measured; the host still owns the policy, the approval experience, and the
price list.

With none of these options set, the loop appends exactly the events it did
before they existed. `test/loop-guards.test.ts` pins that with a digest of a
whole journal produced by the previous release.
[`examples/guarded-agent.ts`](../examples/guarded-agent.ts) runs the gate and
a budget end to end.

| Option               | Events it can add                                  | What ends the run                                   |
| -------------------- | -------------------------------------------------- | --------------------------------------------------- |
| `authorizeAction`    | `authorization.decided`, `authorization.requested` | `checkpointed` on `ask`; `failed` if the hook fails |
| `budget`             | `budget.exceeded`                                  | `limited` with `kind`; `failed` on unknown cost     |
| `markConfigChanges`  | `config.changed`                                   | nothing                                             |
| `fingerprintContext` | none (adds fields to `model.call.started`)         | nothing                                             |

All new event types are in `EVENT_TYPES`. None of them is context-visible, so
`projectContext()` and any reader that predates them ignore them.

## 1. Authorization gate

```ts
authorizeAction?: (invocation: ActionInvocation) => Promise<ActionAuthorization>;

type ActionAuthorization =
  | { decision: "allow"; grant?: string; reason?: string }
  | { decision: "deny"; reason: string }
  | { decision: "ask"; reason?: string; request?: Metadata };
```

The hook is consulted once for every tool call, before that call's
`action.started` event. That includes calls crash recovery finds journaled
with no `action.started`: without the hook those are executed on resume, with
it they pass through the gate first.

Within one turn the calls are decided one at a time in source order, and all
of them are decided before any of them runs. A gate that blocks (for example
on an inline prompt) therefore delays the whole turn; return `ask` to defer
instead.

The invocation the hook receives has a fresh `invocationId` on every
consultation. Key your approvals on `invocation.call.id` or
`invocation.idempotencyKey` (`<sessionId>:<callId>`), which are stable.

### What each decision does

- **allow** — the call executes as usual. A `grant` is copied to
  `invocation.authorityGrant`, so it is journaled in `action.started` and
  handed to the `ActionExecutor`.
- **deny** — no `action.started`, no side effect. The loop appends a tool
  result for the call with `isError: true` and the text
  `Authorization denied for tool "<name>"; the action was not run. Reason: <reason>`,
  and the run continues, so the model can react. A denial is terminal for
  that call.
- **ask** — the loop appends `authorization.requested`, does not execute that
  call, still executes the other allowed calls of the turn, and ends the run
  `checkpointed` with reason `N action(s) await authorization`. (When an
  allowed call of the same turn also returned a `pending` or `unknown`
  receipt, the reason names both, separated by `; `.) On the next
  `runAgentLoop()` the gate is consulted again for each held call, and the
  run proceeds on `allow` or `deny`. Another `ask` checkpoints again without
  a second request.

A hook that throws, or returns anything that is not one of the three shapes
(a `deny` with no reason, an empty `grant`, a `request` that is not plain
JSON), ends the run `failed` with the message in the journaled outcome. It is
never treated as an allow, and no `authorization.decided` event is written
for that consultation. Calls of that turn that were already allowed do not
run either. The failure is not sticky: the next invocation finds the calls
still unstarted and consults the gate again. The one exception is a call the
gate had already denied before the failure: its journaled denial stands and
the gate is not asked about it again.

`authorizeAction` itself must be a function; anything else throws a
`TypeError` before anything is journaled.

### Events

`authorization.decided` — category `trace`, one per consultation:

| Field          | Meaning                                                                            |
| -------------- | ---------------------------------------------------------------------------------- |
| `callId`       | The tool call's id                                                                 |
| `toolName`     | The tool call's name                                                               |
| `invocationId` | The invocation shown to the hook; it appears in `action.started` only when allowed |
| `decision`     | `"allow"`, `"deny"` or `"ask"`                                                     |
| `reason`       | As returned; always present for `deny`                                             |
| `grant`        | `allow` only, when given                                                           |
| `request`      | `ask` only, when given                                                             |

`authorization.requested` — category `control`, once per unanswered hold:

| Field             | Meaning                                      |
| ----------------- | -------------------------------------------- |
| `callId`          | The held tool call's id                      |
| `toolName`        | The held tool call's name                    |
| `decisionEventId` | The `authorization.decided` event that asked |
| `reason`          | As returned by the hook                      |
| `request`         | Host-defined approval payload, as returned   |

A request is _open_ until a later `authorization.decided` for the same call
says `allow` or `deny`. A repeated `ask` adds another `authorization.decided`
but no second request. Resume when the answer arrives rather than on a
timer: every resume adds a decision and a `run.completed` event.

Two tool-result messages belong to the gate. They are ordinary
`message.appended` events, told apart by `message.metadata`:

| `metadata.status`        | Also carries                  | Meaning                                 |
| ------------------------ | ----------------------------- | --------------------------------------- |
| `denied`                 | `authorizationEventId`        | The model-visible denial                |
| `awaiting_authorization` | `authorizationRequestEventId` | Placeholder for a held call (see below) |

The placeholder status is exported as `AWAITING_AUTHORIZATION_STATUS`.

### The transcript while a call is held

Providers reject an assistant message whose tool calls are not all answered.
A held call has no result yet, so the loop gives it a placeholder tool result
(`isError: true`, text
`Tool "<name>" is awaiting authorization; the action has not run.`, followed
by ` Reason: <reason>` when the hook gave one). This is the same technique
the loop already uses for `pending` and `unknown` receipts. With one of two
parallel calls held, the checkpointed context is:

```text
assistant   tool_call A, tool_call B
tool        A: awaiting authorization      (placeholder)
tool        B: <real result>
```

When the hold is answered, the real result or the denial is appended as a
later message and `projectContext()` keeps only the latest result per call,
so the placeholder disappears from the model's view. The raw journal keeps
both. The loop never calls the model while a call is held, so the model does
not see the placeholder; it exists so that viewers, forks, and any other
reader of the checkpointed session see a well-formed transcript.

The placeholder is not the call's result, and two places know it:

- `inspectActionState()` does not count it as resolving the call.
- `compactionBoundaryError()` and `projectContext()` do not let a compaction
  boundary pass a held call, because the result that arrives later would be
  orphaned. Compact after the hold is answered.

Do not append other context messages to a session while a request is open.
The answer is appended after them, and a result that is not adjacent to its
call is rejected by some providers. The same caution applies to `pending`
receipts.

### Crash cases

`inspectActionState(events)` now also returns `awaitingAuthorization` (calls
held by an open request, with `requestEventId` and `hasPlaceholder`) and
`deniedWithoutResult` (denied calls whose denial message is missing). Held
and denied calls are not listed in `unstartedCalls`.

| The journal ends after                               | What the next run does                                                      |
| ---------------------------------------------------- | --------------------------------------------------------------------------- |
| the assistant message (no decision yet)              | Consults the gate, as for any unstarted call                                |
| `authorization.decided` = allow, no `action.started` | Consults the gate again; the journaled allow and its grant are not reused   |
| `authorization.decided` = deny, no denial message    | Appends the denial from the journaled decision; the gate is not consulted   |
| `authorization.decided` = ask, no request            | Consults the gate; an `ask` now records the request                         |
| `authorization.requested`, no placeholder            | Consults the gate; an `ask` adds only the missing placeholder               |
| the placeholder, no `run.completed`                  | Consults the gate; an `ask` checkpoints with nothing new but the decision   |
| `action.started` for an allowed call                 | Unchanged: `reconcileAction` or a checkpoint; the call is never re-executed |
| a failed outcome from a throwing hook                | Consults the gate for every call of that turn it had not already denied     |

The asymmetry is deliberate. An allow authorizes one start; if the start
never happened, policy is asked again and may now refuse. A deny is a
durable fact and is never reopened by a retry.

If a session with an open request is resumed with no `authorizeAction`
hook, the held call is not executed: the run checkpoints again with the same
reason. Removing the gate does not answer the question.

### What stays with the host

- The policy itself, and who or what is allowed to approve.
- Showing the request to someone and storing their answer. The kernel
  journals that a request exists; it does not deliver it. Watch the journal
  for `authorization.requested`, or use the `checkpointed` outcome.
- Calling `runAgentLoop()` again once there is an answer, with a hook that
  returns it. A queue worker should not continue an authorization checkpoint
  immediately; schedule the continuation for when the approval lands.
- The meaning and verification of `grant`. The kernel only carries it.

```ts
const approvals = new Map<string, "approved" | "rejected">(); // host-owned

const outcome = await runAgentLoop({
  sessionId,
  config,
  journal,
  model,
  actions,
  authorizeAction: async (invocation) => {
    if (invocation.call.name !== "deploy") return { decision: "allow" };
    const answer = approvals.get(invocation.idempotencyKey!);
    if (answer === "approved")
      return { decision: "allow", grant: `approval:${invocation.call.id}` };
    if (answer === "rejected")
      return { decision: "deny", reason: "the release manager declined" };
    return { decision: "ask", reason: "deploys need a release manager" };
  },
});
// outcome: { status: "checkpointed", reason: "1 action(s) await authorization", ... }
// Later, after approvals.set(...): call runAgentLoop() again with the same options.
```

## 2. Budget stop

```ts
budget?: {
  maxCostUsd?: number;
  maxTokens?: number;
  maxActions?: number;
  scope?: "session" | "run";
  priceModelCall?: (telemetry: ModelTelemetry) => number;
};
```

Usage is measured from the journal, not from process memory, so it survives
crashes and continuations:

- **cost** — `telemetry.costUsd` of each `model.call.completed`; when absent,
  `priceModelCall(telemetry)`.
- **tokens** — `usage.inputTokens + usage.outputTokens` of each
  `model.call.completed`, exactly as journaled. See
  [Tokens and prompt caching](#tokens-and-prompt-caching) for what that sum
  does and does not contain.
- **actions** — the number of `action.started` events, that is, side effects
  begun. Denied and held calls do not count.

`scope: "session"` (the default) counts the whole journal. `scope: "run"`
counts events after the most recent `run.completed` whose outcome is not
`checkpointed`, so a checkpoint and its continuation share one allowance,
and a run that ended any other way starts a new one.

The check runs at each turn boundary, before a new model call. A limit is
the amount that may be used: when measured usage **reaches** it
(`measured >= limit`), no further model call starts. The loop appends
`budget.exceeded` and returns
`{ status: "limited", turns, limit, kind }` where `kind` is `"cost"`,
`"tokens"` or `"actions"`. If several bounds are reached at once the first
in that order is reported. `maxTurns` behaves as before; when a `budget` is
configured its `limited` outcome also carries `kind: "turns"`, and otherwise
it has no `kind`, so read a missing `kind` as turns.

The stop is a boundary check, not a meter inside a turn. The call that
crosses a bound completes, and its tool calls run, before the next boundary
sees the total. Size limits with one turn of headroom.

Crash repair runs before the first boundary of an invocation. A call that
was journaled but never started, including a held call the gate now allows,
is therefore executed on resume even when the budget is already spent; the
boundary that follows then stops the run before any further model call. If
the repair itself ends the invocation (for example with a checkpoint or a
failed gate), the budget is not measured in that invocation at all.

### Tokens and prompt caching

`maxTokens` bounds the raw sum `usage.inputTokens + usage.outputTokens`. It
does not read `cacheReadTokens` or `cacheWriteTokens`, and it does not use
`cacheUsage()` from [CACHING.md](CACHING.md). What the sum contains therefore
follows the provider's own accounting of `inputTokens`:

| Telemetry from                                       | Accounting        | Cached tokens in the budget's count?                 |
| ---------------------------------------------------- | ----------------- | ---------------------------------------------------- |
| `fromOpenAIResponse()`, `fromOpenAIChatCompletion()` | `cache_inclusive` | Yes. Cache reads and writes are inside `inputTokens` |
| `fromAnthropicMessage()`                             | `cache_exclusive` | No. Only the uncached remainder is counted           |

The same request, a 10,000-token prompt with 7,000 tokens read from cache
and 2,000 written, adds 10,000 input tokens to the count through OpenRouter
and 1,000 through the Anthropic API. So `maxTokens` is a bound on reported
tokens, not on prompt size and not on spend:

- With `cache_exclusive` telemetry a well-cached session uses its token
  budget far more slowly than its prompts grow.
- A session that switches provider mid-way sums two different quantities.
- `budget.exceeded.usage.tokens` and `measureBudgetUsage().tokens` are this
  same raw sum. Under `scope: "session"` they equal the telemetry
  projection's top-level `inputTokens + outputTokens`. They are not
  `cache.totalInputTokens`.

To bound what a session costs, use `maxCostUsd`. A provider-reported
`costUsd` is the provider's own figure, and a `priceModelCall` hook receives
the whole telemetry, so it can price cache reads and writes at their own
rates (`telemetryCacheUsage(telemetry)` gives it the breakdown).
To bound whole-prompt tokens across providers, the host folds
`telemetryProjection`, reads `cache.totalInputTokens`, and stops through
`shouldCheckpoint`; the kernel has no option for that bound.

`budget.exceeded` — category `control`, immediately before `run.completed`:

| Field      | Meaning                                                            |
| ---------- | ------------------------------------------------------------------ |
| `kind`     | `"cost"`, `"tokens"` or `"actions"`                                |
| `limit`    | The configured bound                                               |
| `measured` | The measured value for that bound                                  |
| `scope`    | `"session"` or `"run"`                                             |
| `usage`    | `{ costUsd, tokens, actions, modelCalls }` at the time of the stop |

### Unknown cost

If `maxCostUsd` is set and a completed call has no `costUsd` and cannot be
priced — no `priceModelCall`, or it throws, or it returns something other
than a non-negative finite number — the run ends `failed` at the next
boundary, naming the `model.call.completed` event. Unknown cost is never
counted as zero. Without `maxCostUsd`, cost is not needed and its absence is
not an error.

One case is counted as free on purpose: a model call that threw, or whose
response was rejected as a protocol error. The loop journals those with
synthetic zero telemetry and an `error` field, because no provider response
was recorded and there is nothing to price. If your provider bills for
failed requests, account for that outside the kernel.

Nonsense options throw `TypeError` before anything is journaled: a negative
or non-finite `maxCostUsd`, a non-integer or negative `maxTokens` or
`maxActions`, an unknown `scope`, a `priceModelCall` that is not a function.

### Crash cases

Nothing needs repair. The budget keeps no state of its own; every boundary
re-derives usage from the events. If the process dies after
`budget.exceeded` but before `run.completed`, the next invocation measures
again, appends a second `budget.exceeded`, and then the outcome. Readers
should treat the event as "a stop was decided here", not as a counter.

### What stays with the host

Price tables, currency, per-tenant quotas, and what to do after a `limited`
outcome (raise the limit, summarize, hand off). `measureBudgetUsage(events,
{ scope, priceModelCall })` exposes the same measurement for dashboards and
pre-flight checks; calls it could not price are listed in `unpriced`.

```ts
const outcome = await runAgentLoop({
  ...options,
  budget: {
    maxCostUsd: 2,
    maxActions: 50,
    scope: "run",
    priceModelCall: (t) =>
      (t.usage.inputTokens * 3 + t.usage.outputTokens * 15) / 1_000_000,
  },
});
if (outcome.status === "limited" && outcome.kind === "cost") {
  // ask the user whether to keep going
}
```

## 3. Config change marker

```ts
markConfigChanges?: boolean;
```

When true, and the journal's most recent `model.call.started` used a
different config `id` or `version` than `options.config`, the loop appends
one `config.changed` event directly before the first model call of this
invocation. No event is written when nothing changed, when the session has
no earlier model call, or when the invocation ends without calling the
model.

`config.changed` — category `control`:

| Field                      | Meaning                                          |
| -------------------------- | ------------------------------------------------ |
| `previousConfigId`         | Config id of the most recent earlier model call  |
| `previousConfigVersion`    | Its version                                      |
| `configId`                 | Config id of this invocation                     |
| `configVersion`            | Its version                                      |
| `previousModelCallEventId` | The `model.call.started` event that was compared |

Crash case: if the process dies after the marker but before the model call,
the next invocation sees the same earlier call and would write the marker
again. It does not: an identical marker already journaled after that call
suppresses the repeat. If that next invocation uses yet another config, a
new marker is written from the same previous config, which is accurate: the
intermediate config never made a call.

The marker records that the id or version changed, not what changed.
Storing configs, diffing them, and deciding whether a change is allowed
mid-session stay with the host. The flag is separate from the config so
that existing sessions gain no event they did not ask for.

## 4. Context fingerprint

```ts
fingerprintContext?: boolean;
```

Prompt caches are keyed on a prefix: tool definitions, then the system
prompt, then the messages. A fingerprint is a small hash of each layer, so
two requests can be compared without storing either.

When true, every `model.call.started` event's data gains:

| Field                      | Meaning                                                                     |
| -------------------------- | --------------------------------------------------------------------------- |
| `fingerprint`              | `{ tools, system, messages: { count, hash } }` for this request             |
| `contextCompactionEventId` | The compaction the projected context relied on, or `null`                   |
| `fingerprintChange`        | How this request differs from the previous model call (absent on the first) |

`fingerprintChange` is `{ layer, history, previousEventId, expectedRebuild? }`:

- `layer` — the first layer, in cache order, that differs: `"tools"`,
  `"system"`, `"history"`, or `"none"` when the request is identical (a
  retry).
- `history` — `"unchanged"`, `"extended"` (every earlier message is still
  there, in place, with new ones after it) or `"rewritten"` (an earlier
  message changed, moved, or is gone). It is reported whatever `layer` says.
- `previousEventId` — the `model.call.started` event compared against.
- `expectedRebuild` — `{ cause: "compaction", compactionEventId }`, present
  when the history was rewritten and the context now relies on a compaction
  the previous call did not. That rewrite is planned, not drift.

A healthy growing conversation reads `layer: "history", history: "extended"`
on every turn. `tools` or `system` means the whole cache was invalidated. A
`rewritten` history without `expectedRebuild` means something reordered or
edited earlier context, usually a custom `project()`.

The previous call is read from the journal, so the comparison continues
across invocations and crashes. If the most recent `model.call.started` has
no fingerprint (it was made without the option), the next fingerprinted call
has nothing adjacent to compare with and carries no `fingerprintChange`.

When the option is false, `model.call.started` data is unchanged.

### The module

`src/fingerprint.ts` is portable and exported from the package root and
from the `/fingerprint` subpath:

- `fingerprintContext(config, messages, runtime?)` returns a
  `ContextFingerprint`. `tools` is the SHA-256 of the canonical tool list in
  its configured order, `system` of the canonical system prompt (`null` when
  absent).
- `messageChainHash(messages, runtime?, count?)` is the rolling hash behind
  `messages.hash`: `h_0 = sha256(seed)` and
  `h_i = sha256(h_{i-1} || canonical(message_i))`. Because each link commits
  to everything before it, a stored `{ count, hash }` can be checked against
  a longer list by hashing its first `count` messages.
- `compareFingerprints(previous, next, nextMessages, runtime?)` returns
  `{ layer, history }`. `nextMessages` must be the list `next` was computed
  from.
- `isContextFingerprint(value)` validates a stored fingerprint.

Serialisation is `canonicalJson` (object keys sorted, array order kept) and
hashing comes from `RuntimeServices`. A message is hashed as its `role` and
`content` only. `id`, `createdAt`, `provider`, and message-level `metadata`
never reach a provider, so a projector that re-mints them does not look like
a rewrite. Block-level `providerMetadata` is part of `content` and is
hashed.

Values that cannot round-trip through JSON (an explicit `undefined`
property, a `Date`) make fingerprinting throw, the same as appending them
would. Journaled messages are always clean; a custom `project()` or an
in-memory config might not be.

The fingerprint describes the canonical request, not provider bytes. An
invoker that reorders tools or injects text while encoding can still break a
cache the fingerprint calls stable. Interpreting the signal, alerting on it,
and placing provider cache breakpoints stay with the host. There is no crash
case: the fields are written with `model.call.started` in one append.

```ts
await runAgentLoop({ ...options, fingerprintContext: true });

for (const event of await journal.read(sessionId)) {
  if (event.type !== EVENT_TYPES.modelCallStarted) continue;
  const change = event.data.fingerprintChange as
    { layer: string; history: string; expectedRebuild?: unknown } | undefined;
  if (change?.history === "rewritten" && change.expectedRebuild === undefined)
    console.warn("context prefix was rewritten at", event.id);
}
```

## Exports added

- `protocol`: `ActionAuthorization`, `LoopLimitKind`; `LoopOutcome`'s
  `limited` variant gains optional `kind`.
- `projection`: four `EVENT_TYPES` entries, `AWAITING_AUTHORIZATION_STATUS`.
- `loop`: `LoopBudget`, `BudgetUsage`, `measureBudgetUsage`; four
  `AgentLoopOptions` fields; two `ActionStateInspection` fields.
- `fingerprint` (also the `/fingerprint` subpath): `fingerprintContext`,
  `compareFingerprints`, `messageChainHash`, `isContextFingerprint`,
  `ContextFingerprint`, `FingerprintLayer`, `FingerprintComparison`.

[API.md](API.md) lists every export; [EVENTS.md](EVENTS.md) lists the event
types beside the rest of the journal vocabulary.
