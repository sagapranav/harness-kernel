# Loop guards

Seven opt-in additions to `runAgentLoop()`: an authorization gate, a budget
stop, a config change marker, a context fingerprint, run completion by a
tool, recovery from a cut-off tool call, and continuation after the output
limit. Each one is a host hook or flag plus journaled facts. The kernel
records what was decided and measured; the host still owns the policy, the
approval experience, the price list, which tool is allowed to finish, and
how often a cut-off model gets another go.

With none of these options set, the loop appends exactly the events it did
before they existed. `test/loop-guards.test.ts` pins that with a digest of a
whole journal produced by the previous release.
[`examples/guarded-agent.ts`](../examples/guarded-agent.ts) runs the gate and
a budget end to end.

| Option                      | Events it can add                                    | What ends the run                                   |
| --------------------------- | ---------------------------------------------------- | --------------------------------------------------- |
| `authorizeAction`           | `authorization.decided`, `authorization.requested`   | `checkpointed` on `ask`; `failed` if the hook fails |
| `budget`                    | `budget.exceeded`                                    | `limited` with `kind`; `failed` on unknown cost     |
| `markConfigChanges`         | none (adds a field to `model.call.started`)          | nothing                                             |
| `fingerprintContext`        | none (adds fields to `model.call.started`)           | nothing                                             |
| `completeOnReceipt`         | none (adds a field to the `completed` outcome)       | `completed` when a marked receipt settles the turn  |
| `recoverMalformedToolCalls` | none (journals the message and an error tool result) | `limited` with `kind` at its `maxConsecutive`       |
| `continueAfterOutputLimit`  | none (appends a user message)                        | `limited` with `kind` at its `maxConsecutive`       |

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
consultation. Key your approvals on `invocation.idempotencyKey`, which is
stable across consultations and names one call: `<sessionId>:<callId>`, or
`<sessionId>:<callId>#<n>` for the n-th time a provider reuses that id in
the session. `invocation.call.id` is just as stable, but with a provider
that reuses ids from turn to turn an approval keyed on it would also answer
a later call ([EVENTS.md](EVENTS.md#actions)).

The hook is given a copy. It decides; it does not edit. Changing the tool
name, the input, or any other field of the object it receives has no effect
on what `action.started` journals or what the executor runs. The only way
the hook influences the invocation is the `grant` it returns.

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
  `checkpointed`. On the next `runAgentLoop()` the gate is consulted again
  for each held call, and the run proceeds on `allow` or `deny`. Another
  `ask` checkpoints again without a second request.

An authorization checkpoint is machine-readable, so a host need not parse
`reason`:

```ts
{
  status: "checkpointed",
  turns: 1,
  reason: "1 action(s) await authorization",
  awaiting: "authorization",
  heldCallIds: ["call_abc"],
}
```

`awaiting` and `heldCallIds` are present only when at least one call is
held. A turn that also has a `pending` or `unknown` receipt still sets them,
and its `reason` names both conditions, separated by `; `.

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

A call is _held_ from the moment its `ask` decision is journaled, and stays
held until a later `authorization.decided` for the same call says `allow` or
`deny`. The request event is the announcement of the hold, not the hold
itself: the two are separate appends, and a crash between them leaves a held
call whose request the next run writes. A repeated `ask` adds another
`authorization.decided` but no second request. Resume when the answer
arrives rather than on a timer: every resume with the hook adds a decision
and a `run.completed` event.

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
by ` Reason: <reason>` when the `ask` decision gave one). This is the same
technique the loop already uses for `pending` and `unknown` receipts. With
one of two parallel calls held, the checkpointed context is:

```text
assistant   tool_call A, tool_call B
tool        A: awaiting authorization      (placeholder)
tool        B: <real result>
```

When the hold is answered, the real result or the denial is appended to the
journal and `projectContext()` shows it **where the placeholder stood**, in
place of the placeholder. The raw journal keeps both, in append order. The
loop never calls the model while a call is held, so the model does not see
the placeholder; it exists so that viewers, forks, and any other reader of
the checkpointed session see a well-formed transcript.

Position matters because a checkpointed session is a legal write target. A
user may reply "yes, go ahead", a child may report back through
`SessionManager.completeChild`, mail may arrive. Those events land in the
journal before the answer does, and providers reject a tool result that does
not directly follow its call. With the answer projected at the placeholder's
position, the context after such a hold is still:

```text
assistant   tool_call A, tool_call B
tool        A: <real result or denial>     (appended last, shown here)
tool        B: <real result>
user        yes, go ahead                  (arrived during the hold)
```

This relocation applies only to results that replace a gate placeholder. A
reconciled result that supersedes a `pending` or `unknown` receipt keeps its
append position, exactly as before guards existed, so that path still
depends on nothing else being appended in between.

The placeholder is not the call's result, and two places know it:

- `inspectActionState()` does not count it as resolving the call.
- `compactionBoundaryError()` and `projectContext()` do not let a compaction
  boundary pass a held call, because the result that arrives later would be
  orphaned. Compact after the hold is answered.

### Crash cases

`inspectActionState(events)` now also returns `awaitingAuthorization` (held
calls, with `hasPlaceholder` and a `requestEventId` that is `null` when the
request was never journaled) and `deniedWithoutResult` (denied calls whose
denial message is missing). Held and denied calls are not listed in
`unstartedCalls`.

| The journal ends after                               | Next run with the hook                                              | Next run without the hook                       |
| ---------------------------------------------------- | ------------------------------------------------------------------- | ----------------------------------------------- |
| the assistant message (no decision yet)              | Consults the gate                                                   | Executes the call, as before guards existed     |
| `authorization.decided` = allow, no `action.started` | Consults the gate again; the old allow and its grant are not reused | Executes the call without a grant               |
| `authorization.decided` = deny, no denial message    | Appends the denial from the journal; the gate is not consulted      | The same                                        |
| `authorization.decided` = ask, no request            | Consults the gate; an `ask` records the request and placeholder     | Writes the request and placeholder; checkpoints |
| `authorization.requested`, no placeholder            | Consults the gate; an `ask` adds only the placeholder               | Writes the placeholder; checkpoints             |
| the placeholder, no `run.completed`                  | Consults the gate; an `ask` adds only its decision                  | Checkpoints                                     |
| `action.started` for an allowed call                 | `reconcileAction` or a checkpoint; never re-executed                | The same                                        |
| a failed outcome from a throwing hook                | Consults the gate for every call of that turn not already denied    | Executes the calls not already denied or held   |

The asymmetry is deliberate. An allow authorizes one start; if the start
never happened, policy is asked again and may now refuse. A deny is a
durable fact and is never reopened by a retry.

If a session with a held call is resumed with no `authorizeAction` hook,
the held call is not executed: the run checkpoints again with the same
outcome. Removing the gate does not answer the question. This holds from the
`ask` decision onward, whether or not the request event was written before a
crash; the hookless run finishes that write from the journaled decision,
copying its `reason` and `request`.

The two rightmost "executes" cells are the reason to keep the hook
configured for the life of a gated session: the gate only guards calls it is
asked about.

### What stays with the host

- The policy itself, and who or what is allowed to approve.
- Showing the request to someone and storing their answer. The kernel
  journals that a request exists; it does not deliver it. Watch the journal
  for `authorization.requested`, or use `awaiting` and `heldCallIds` on the
  `checkpointed` outcome.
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
// outcome: { status: "checkpointed", awaiting: "authorization", heldCallIds: [...], ... }
// Later, after approvals.set(...): call runAgentLoop() again with the same options.
```

## 2. Budget stop

```ts
budget?: {
  maxCostUsd?: number;
  maxTokens?: number;
  maxActions?: number;
  maxModelCalls?: number;
  scope?: "session" | "run";
  priceModelCall?: (telemetry: ModelTelemetry) => number;
  priceInterruptedCall?: (call: {
    interruptionEventId: string;
    started: JournalEvent | null;
  }) => number;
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
- **model calls** — the number of `model.call.started` events, that is,
  model calls begun. Every attempt counts: one that threw and was retried,
  one whose response was rejected, and one lost to a crash. See
  [`maxTurns` and `maxModelCalls`](#maxturns-and-maxmodelcalls).

`scope: "session"` (the default) counts the whole journal. `scope: "run"`
counts events after the most recent `run.completed` whose outcome is not
`checkpointed`, so a checkpoint and its continuation share one allowance,
and a run that ended any other way starts a new one.

That last clause includes `limited` and `failed`. Under `scope: "run"` a
host that simply calls `runAgentLoop()` again after a `limited` outcome gets
a fresh allowance every time, which makes the budget a per-attempt cap, not
a cap on the session. That is the right shape for "each user request may
spend this much". For a ceiling that retries cannot reset, use
`scope: "session"`, or do not re-invoke after `limited` without a decision.

A budget measures one journal. A child session created with
`SessionManager.fork()` has its own journal, so nothing a child spends
counts against its parent's budget, in either scope. Give each child's loop
its own `budget`, or have the host sum `measureBudgetUsage()` over the
parent and its children and stop dispatching when the total is spent.

The check runs at each turn boundary, before a new model call. A limit is
the amount that may be used: when measured usage **reaches** it
(`measured >= limit`), no further model call starts. The loop appends
`budget.exceeded` and returns
`{ status: "limited", turns, limit, kind }` where `kind` is `"cost"`,
`"tokens"`, `"actions"` or `"model_calls"`. If several bounds are reached at
once the first in that order is reported. `maxTurns` behaves as before; when
a `budget` is configured its `limited` outcome also carries `kind: "turns"`,
and otherwise it has no `kind`, so read a missing `kind` as turns.

The stop is a boundary check, not a meter inside a turn. The call that
crosses a bound completes, and its tool calls run, before the next boundary
sees the total. Size limits with one turn of headroom.

Crash repair runs before the first boundary of an invocation. A call that
was journaled but never started, including a held call the gate now allows,
is therefore executed on resume even when the budget is already spent; the
boundary that follows then stops the run before any further model call. If
the repair itself ends the invocation (for example with a checkpoint or a
failed gate), the budget is not measured in that invocation at all.

`budget.exceeded` — category `control`, immediately before `run.completed`:

| Field      | Meaning                                                            |
| ---------- | ------------------------------------------------------------------ |
| `kind`     | `"cost"`, `"tokens"`, `"actions"` or `"model_calls"`               |
| `limit`    | The configured bound                                               |
| `measured` | The measured value for that bound                                  |
| `scope`    | `"session"` or `"run"`                                             |
| `usage`    | `{ costUsd, tokens, actions, modelCalls }` at the time of the stop |

When `maxModelCalls` is configured, `usage` also carries `modelCallsStarted`,
the figure that bound reads. A budget without `maxModelCalls` journals the
four fields above and nothing else, as it did before the bound existed.

### `maxTurns` and `maxModelCalls`

Both stop a loop that keeps calling the model. They count different things
over different spans, and neither replaces the other.

|                                  | `maxTurns` (loop option)                                                    | `budget.maxModelCalls`                                                              |
| -------------------------------- | --------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| Counts                           | Turns: iterations of the loop that reach a model call                       | `model.call.started` events                                                         |
| Kept in                          | Process memory, starting at 0 on every `runAgentLoop()` call                | Nothing: re-measured from the journal at every turn boundary                        |
| Span                             | One invocation of `runAgentLoop()`                                          | The session, or with `scope: "run"` the current run                                 |
| After a checkpoint is continued  | A fresh allowance                                                           | The same allowance: a checkpoint does not close a run                               |
| After a crash                    | A fresh allowance                                                           | The same allowance                                                                  |
| A thrown call that is retried    | Still one turn                                                              | One per attempt                                                                     |
| A response rejected as malformed | One turn                                                                    | One                                                                                 |
| A call lost to a crash           | Not counted: the invocation that made it is gone                            | One: `model.call.started` is journaled before the request is sent                   |
| A turn recovery settles          | Not counted: outcomes recovery produces have `turns: 0`                     | Not counted: recovery writes no `model.call.started`                                |
| Default                          | 100                                                                         | None                                                                                |
| Outcome                          | `{ status: "limited", limit }`, with `kind: "turns"` only if a `budget` set | `{ status: "limited", limit, kind: "model_calls" }` after a `budget.exceeded` event |

`maxTurns` bounds one slice of work: how long a single invocation may run
before it hands control back. A host that resumes after every checkpoint
gives each slice the full `maxTurns` again, so it does not bound the run.
`maxModelCalls` with `scope: "run"` is the bound for "this run may call the
model at most N times, however many invocations and crashes that takes";
with `scope: "session"` it bounds the whole journal.

Three details follow from the definitions:

- **Retries count, and are not interrupted.** `maxModelCalls` is consulted
  at a turn boundary, like every other bound. A turn whose first call
  throws and is retried under `modelRetryDelayMs` makes all its attempts
  before the next boundary, so the count can pass the bound by the retries
  of that one turn. Bound those in the retry policy.
- **`modelCallsStarted` and `modelCalls` differ only by calls with no
  completion.** `measureBudgetUsage()` reports both. `modelCalls` counts
  `model.call.completed` events and is unchanged; `modelCallsStarted` is
  larger by the calls a crash took before they completed. The bound reads
  the larger figure, because a process that dies during every model call
  would otherwise never spend its allowance.
- **When both are reached at the same boundary, `maxTurns` is reported.**
  The loop checks its own turn count before it measures the budget, and
  appends no `budget.exceeded`.

`turns` in an outcome is always the `maxTurns` count: the turns of the
invocation that returned it. It is not a count of model calls and it does
not add up across invocations; `measureBudgetUsage()` does.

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
  same raw sum, not `cache.totalInputTokens` from the telemetry projection.
  Under `scope: "session"` they equal the projection's top-level
  `inputTokens + outputTokens`, with one exception: for a rejected response
  the budget counts the real figures in `responseTelemetry` (see
  [Unknown cost](#unknown-cost)), while the projection reads the zero
  placeholder.
- A call lost to a crash has no telemetry, so it adds no tokens.
  `priceInterruptedCall` gives it a cost, not a token count.

To bound what a session costs, use `maxCostUsd`. A provider-reported
`costUsd` is the provider's own figure, and a `priceModelCall` hook receives
the whole telemetry, so it can price cache reads and writes at their own
rates (`telemetryCacheUsage(telemetry)` gives it the breakdown). To bound
whole-prompt tokens across providers, the host folds `telemetryProjection`,
reads `cache.totalInputTokens`, and stops through `shouldCheckpoint`; the
kernel has no option for that bound.

### Unknown cost

Unknown cost is never counted as zero. If `maxCostUsd` is set and the cost
of any model call in scope cannot be established, the run ends `failed` at
the next boundary, naming the call. Without `maxCostUsd`, cost is not needed
and its absence is not an error. A call is _unpriced_ when:

- **It completed without a price.** Its telemetry has no `costUsd` and
  `priceModelCall` is absent, throws, or returns something other than a
  non-negative finite number.
- **It was lost to a crash.** The process died after the request was sent
  and before `model.call.completed` was journaled; recovery marks this with
  `model.call.interrupted` (`phase: "invoke"`). The provider may have billed
  the call, and no telemetry exists. `priceInterruptedCall` lets the host
  put a figure on it: a worst-case estimate, or `0` if it knows such
  requests are not billed. It receives the interruption's event id and the
  call's `model.call.started` event (config ids, provider, context
  boundary). Without that hook the call stays unpriced. Under
  `scope: "session"` that fails every later run of the session until the
  hook is supplied; under `scope: "run"` the failed outcome closes the run
  and the next one starts clean.
- **Its response was rejected.** A response that violates the protocol
  (duplicate tool call ids, malformed content) was still produced and
  billed. When a `budget` is configured, its `model.call.completed` event
  gains `responseTelemetry`: the response's real telemetry when that part is
  sound, otherwise `null`. Sound telemetry is counted like any other call's
  (tokens, and `costUsd` or `priceModelCall`); `null` is unpriced. The
  event's `telemetry` field keeps the zero placeholder older readers expect.
  A rejected response journaled with no budget configured has no
  `responseTelemetry`, and a budget applied later treats it as unpriced
  rather than guess.

One case is counted as free on purpose: a model invocation that _threw_. No
response was received, the loop journals zero telemetry with an `error`
field, and there is nothing to price. If your provider bills for requests
that fail in transit, account for that outside the kernel.

In the journal a thrown invocation and a rejected response both appear as a
`model.call.completed` with an `error`. They are told apart by what else is
recorded: a rejected response has `responseTelemetry` (journaled when a
budget is configured) or is followed by `model.protocol.error`; a thrown
invocation has neither.

#### The same figures in telemetry

`telemetryProjection` (version 3) uses these definitions, so a dashboard and
the budget do not disagree. For the whole journal, and with no pricing hook:

- `unpricedModelCalls` is the number of entries in
  `measureBudgetUsage(events).unpriced`: the three cases above.
- `costUsd` equals `measureBudgetUsage(events).costUsd`, including the cost
  of a rejected response taken from `responseTelemetry`.
- `thrownModelCalls` counts the invocations that threw. They are in neither
  of the other two figures.

The projection has no price list and no scope. A budget with `priceModelCall`
or `priceInterruptedCall` prices calls the projection counts as unpriced,
and a budget with `scope: "run"` counts only the current run.
[CACHING.md](CACHING.md#cost-figures) has the event-by-event table.

Nonsense options throw `TypeError` before anything is journaled: a negative
or non-finite `maxCostUsd`, a non-integer or negative `maxTokens`,
`maxActions` or `maxModelCalls`, an unknown `scope`, a `priceModelCall` or
`priceInterruptedCall` that is not a function.

### Crash cases

Nothing needs repair. The budget keeps no state of its own; every boundary
re-derives usage from the events. If the process dies after
`budget.exceeded` but before `run.completed`, the next invocation measures
again, appends a second `budget.exceeded`, and then the outcome. Readers
should treat the event as "a stop was decided here", not as a counter.

The boundary reads only events it has not yet folded
(`journal.read(sessionId, { afterSequence })`), and skips any event at or
before that sequence anyway, so a store that ignores read bounds cannot make
the budget count an event twice. `checkJournalStore()` now checks that a
store honors `afterSequence` and `throughSequence`.

### What stays with the host

Price tables, currency, per-tenant quotas, and what to do after a `limited`
outcome (raise the limit, summarize, hand off).
`measureBudgetUsage(events, { scope, priceModelCall, priceInterruptedCall })`
exposes the same measurement for dashboards and pre-flight checks: `costUsd`,
`tokens`, `actions`, `modelCalls` and `modelCallsStarted`. Calls it could not
price are listed in `unpriced`.

```ts
const outcome = await runAgentLoop({
  ...options,
  budget: {
    maxCostUsd: 2,
    maxActions: 50,
    maxModelCalls: 40,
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
different config `id` or `version` than `options.config`, the first
`model.call.started` event of this invocation gains a `configChange` field.
Its own `configId` and `configVersion` are the new config.

| `configChange` field       | Meaning                                          |
| -------------------------- | ------------------------------------------------ |
| `previousConfigId`         | Config id of the most recent earlier model call  |
| `previousConfigVersion`    | Its version                                      |
| `previousModelCallEventId` | The `model.call.started` event that was compared |

Nothing is recorded when nothing changed, when the session has no earlier
model call, or when the invocation ends without calling the model. A retry
of the same turn does not repeat the field: by then the previous call
already used the new config.

There is no separate `config.changed` event and no crash case. The marker
and the call it describes are one append, so the journal cannot say a config
changed without also containing the call that used it. An invocation that
dies before its first call leaves no trace of its config; if the next one
runs under the old config again, the journal correctly shows no change.

The marker records that the id or version changed, not what changed.
Storing configs, diffing them, and deciding whether a change is allowed
mid-session stay with the host. The flag is separate from the config so
that existing sessions gain no field they did not ask for.

```ts
await runAgentLoop({ ...options, config: configV2, markConfigChanges: true });

const switches = (await journal.read(sessionId)).filter(
  (event) =>
    event.type === EVENT_TYPES.modelCallStarted &&
    event.data.configChange !== undefined,
);
```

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
| `fingerprintError`         | Why a fingerprint or comparison could not be computed (normally absent)     |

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
  from: the whole list is re-hashed and must reproduce `next.messages.hash`,
  otherwise the call throws `TypeError` instead of reporting a list it was
  not given as a clean extension.
- `isContextFingerprint(value)` validates a stored fingerprint.

Serialisation is `canonicalJson` (object keys sorted, array order kept) and
hashing comes from `RuntimeServices`. A message is hashed as its `role` and
`content` only. `id`, `createdAt`, `provider`, and message-level `metadata`
never reach a provider, so a projector that re-mints them does not look like
a rewrite. Block-level `providerMetadata` is part of `content` and is
hashed.

Values that cannot round-trip through JSON (an explicit `undefined`
property, a `Date`) have no canonical form, so `fingerprintContext()`
throws on them. Journaled messages are always clean; a custom `project()`
or an in-memory config might not be.

The loop option never fails a run over this. If the context cannot be
fingerprinted, the model call proceeds and its `model.call.started` carries
`fingerprintError` with the reason and no `fingerprint`; the next
fingerprinted call then has nothing adjacent to compare with and carries no
`fingerprintChange`. If only the comparison fails, the event keeps its
`fingerprint` and carries `fingerprintError` in place of `fingerprintChange`.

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

## 5. Run completion by a tool

```ts
completeOnReceipt?: boolean;            // AgentLoopOptions
completesRun?: boolean;                 // ActionReceipt
completedByCallIds?: string[];          // LoopOutcome, status "completed"
```

By default only the model ends a run: a turn with no tool calls. A harness
whose model signals "done" by calling a tool (`finish`, `submit_answer`)
therefore pays for one more model call, whose only job is to say nothing
further. With `completeOnReceipt: true` the tool's own result can end the
run.

The executor marks the receipt. The loop option decides whether the mark
means anything:

```ts
const actions: ActionExecutor = {
  async execute(invocation) {
    if (invocation.call.name === "finish") {
      return {
        invocationId: invocation.invocationId,
        status: "succeeded",
        content: [{ type: "text", text: "Answer recorded." }],
        completesRun: true,
      };
    }
    return runOtherTool(invocation);
  },
};

const outcome = await runAgentLoop({
  ...options,
  actions,
  completeOnReceipt: true,
});
// { status: "completed", turns: 3, completedByCallIds: ["call_9"] }
```

### The rule

After the tool results of a turn are journaled, the run ends `completed`,
with no further model call, when all of these hold:

1. `completeOnReceipt` is `true` for this invocation of the loop.
2. **Every** tool call of the turn has a receipt with `status: "succeeded"`.
3. At least one of those receipts has `completesRun: true`.

The events are the ones the loop always writes for a tool turn, followed by
`run.completed`: the receipt is in `action.completed`, the tool result
message is appended in source order with its usual metadata, and the
transcript stays paired. The outcome names the marking calls in
`completedByCallIds`, in source order, so a reader can tell a run a tool
ended from one the model ended. Nothing else is added to the journal.

Rule 2 is what keeps a run from completing past something unfinished or
unseen:

| Another call of the same turn is       | What happens                                                                        |
| -------------------------------------- | ----------------------------------------------------------------------------------- |
| `failed` (including a tool that threw) | The run goes on. The next model call sees both results                              |
| denied by the gate                     | The run goes on. The next model call sees the denial                                |
| `pending` or `unknown`                 | The run checkpoints for reconciliation, as it does without the option               |
| held by the gate (`ask`)               | The run checkpoints with `awaiting: "authorization"`, as it does without the option |

When a checkpointed turn settles later, the same rule is applied to the
journal (see
[Crash cases for run completion](#crash-cases-for-run-completion)): if the
pending call is reconciled as `succeeded`, or the held call is allowed and
succeeds, the run ends `completed` on that invocation without a model call.
If it is reconciled as `failed`, or denied, the model is called and sees it.

The mark is read from the latest receipt of the call. A `pending` receipt
marked `completesRun` ends nothing; the terminal receipt that replaces it
(from `reconcileAction` or `appendActionReconciliation()`) must carry the
mark itself. On a receipt that is not `succeeded` the mark is journaled and
has no effect.

Mail is treated as it is for a final answer. If the session's mailbox
delivers a message after the last tool result, the model has an observation
it has not seen, so the loop takes another turn instead of completing.

Unset, the option changes nothing: `completesRun` is journaled as part of
the receipt and ignored, and the model gets its usual turn. Set, with no
receipt marked, the journal is also unchanged, event for event.

### Failure modes

- `completeOnReceipt` that is not a boolean throws `TypeError` before
  anything is journaled.
- With the option set, a receipt whose `completesRun` is present and not a
  boolean is a malformed receipt. Like any malformed receipt it becomes a
  `failed` receipt whose text names the problem, so the model sees it and
  the run does not complete. Without the option the field is not inspected.

### Crash cases for run completion

The decision is re-derived from the journal on every start, after the
action repairs that already existed, so no state has to survive the
process. Recovery completes the run only when the finishing turn is the
last thing that happened in the current run: it is the run's last assistant
message, no `model.call.started` follows it, and nothing context-visible
follows it except its own tool results. The current run is the journal after
the most recent `run.completed` whose outcome is not `checkpointed`.

| The journal ends after                                            | Next run with `completeOnReceipt`                                                                                       | Next run without it                   |
| ----------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- | ------------------------------------- |
| the assistant message, no `action.started`                        | Executes the calls (through the gate, if set), appends the results, then applies the rule                               | Executes them, then calls the model   |
| `action.started` for a call, no `action.completed`                | `reconcileAction` decides; no hook or `null` checkpoints. A terminal receipt is appended with its result, then the rule | The same, then calls the model        |
| `action.completed` for the marked call, its tool result missing   | Appends the missing result from the receipt, then applies the rule                                                      | Appends it, then calls the model      |
| every tool result, no `run.completed`                             | Applies the rule: `completed` with `turns: 0` and no model call                                                         | Calls the model                       |
| a `checkpointed` outcome for a pending or held sibling            | Reconciles or consults the gate; once every call succeeded, `completed` with no model call                              | Calls the model once the turn settles |
| `run.completed` with `status: "completed"`                        | A new run: the model is called, as for any completed session. The old turn does not end the new run                     | The same                              |
| a later `model.call.started`, or a message after the tool results | The turn is no longer last. The model is called (after `model.call.interrupted` for a dangling start)                   | The same                              |

"Applies the rule" means the three conditions above, read from the journal:
every call of the turn has exactly one invocation whose latest receipt is
`succeeded` and whose succeeded result is what the transcript shows, and at
least one of those receipts is marked. An outcome produced by recovery has
`turns: 0`, like the other outcomes recovery replays.
`test/loop-guards.test.ts` kills the loop before each of the ten appends of
a two-call finishing turn and checks that the resumed run completes, that no
action ran twice, and that the model is not called again once its assistant
message is durable.

Three consequences worth knowing:

- The option is read at the time of the decision. A turn that settled while
  the option was off, and whose run then checkpointed before another model
  call started, is completed by a later invocation that sets the option. A
  turn the loop already moved on from is not.
- If a host appends a message to a crashed session before resuming it, that
  message is answered: the finished turn no longer ends the run.
- Only a checkpoint keeps a turn open. If the run that contains the turn
  ended any other way before its calls ran (for example `failed` because
  the gate threw), the calls are still executed on the next start, as
  before, but they belong to a closed run and the model is called.

### What stays with the host

Which tool may finish a run, and when. The kernel does not look at tool
names. A finishing tool that should be approved first goes through
`authorizeAction` like any other call. The receipt's `content` is the
finishing tool's result as the transcript records it; where the final answer
lives (the call's input, the receipt, an artifact) is the host's design.

## 6. Cut-off tool calls

```ts
recoverMalformedToolCalls?: boolean | { maxConsecutive?: number }; // AgentLoopOptions
malformedToolCalls?: "throw" | "encode";                           // ProviderEncodeOptions
```

A model whose output stops inside a tool call, because it reached the output
limit or because the provider ended the stream, leaves a call whose
arguments are not valid JSON. The normalizers keep what arrived: the block's
`input` is `{ raw: "<the unparsed text>" }` and its `inputParseError` is the
parser's message ([PROVIDERS.md](PROVIDERS.md)).

By default the loop rejects such a response as a protocol error. The run
ends `failed`, the assistant message is not journaled, and the model is
never told what happened, so the host has to repair the session outside the
loop. With `recoverMalformedToolCalls` the loop accepts the response and
lets the model try again:

1. `model.call.completed` is the ordinary completion: the response's real
   telemetry, no `error`, and no `model.protocol.error` after it.
2. The assistant message is journaled as it arrived, including the malformed
   block with its `input` and `inputParseError`.
3. The malformed call is not shown to `authorizeAction` and is not executed.
   The journal has no `authorization.decided` and no `action.started` for
   it, and it does not count toward `budget.maxActions`.
4. It gets a tool result, an ordinary `message.appended` with
   `isError: true` and the text below, so every call of the turn is
   answered.
5. The other calls of the turn are authorized and executed as they always
   are. The loop appends the turn's results in source order, the malformed
   call's among them. (Crash repair appends the results it restores in its
   own order, as it always has; every call still gets exactly one.)
6. The run goes on to the next model call, subject to
   [the bound](#the-bound-on-cut-off-turns).

```text
Tool "<name>" was not run: its arguments were incomplete or not valid JSON
(<inputParseError>). The model output stopped with reason "<stopReason>".
Send the call again with complete arguments. If the output limit cut it off,
do the work in smaller steps.
```

The result's `metadata` is
`{ status: "malformed_call", parseError, stopReason }`. `stopReason` is the
`telemetry.stopReason` of the response that issued the call, exactly as the
adapter reported it: `length` from `fromOpenAIChatCompletion()` for
`finish_reason: "length"`, `unknown` for a stream that ended without a
finish reason, and `tool_use` from `fromOpenAIResponse()`, which reports
that for any response containing a function call, an incomplete one
included. The sentence and the field are left out when the journal does not
record a stop reason (a message the host appended by hand); the loop does
not guess.

Only `inputParseError` is tolerated. A response with duplicate tool call
ids, malformed content, or bad telemetry is still a protocol error under the
option.

`true` uses the default bound; `false` and unset are the default behaviour.
Anything that is not a boolean or an object with a valid `maxConsecutive`
throws `TypeError` before anything is journaled, and so does an unknown key.

### Why the valid calls of the turn still run

A cut-off always falls at the end of the output, so the usual shape is one
or more complete calls followed by one incomplete call. The loop treats each
call on its own, the way it does for a denied or held call: the complete
ones run, the incomplete one is answered with the error. The model then has
to resend only the call that was lost, which is the smaller step the error
asks for. A host that wants the whole turn held back when any call is
malformed cannot get that from this option; it can use `maxConsecutive: 0`
(below) to stop after the turn and decide for itself.

### The bound on cut-off turns

A model that is cut off once is often cut off again, and every such turn
costs a full output allowance. `maxConsecutive` bounds that.

- A **cut-off turn** is a model turn the loop answered instead of
  accepting: one whose assistant message carries a tool call whose arguments
  did not parse, or one with no tool call that stopped with reason `length`
  and that `continueAfterOutputLimit`
  ([section 7](#7-continuation-after-the-output-limit)) followed with its
  continuation message. A cut-off answer that ended the run `checkpointed`,
  as it does without that option, is not one: the host decided what
  happened next.
- The **streak** is the number of cut-off turns in a row at the end of the
  journal. Any other model turn ends it: a turn whose calls all parsed, a
  finished answer, an answer the loop did not continue. Nothing else does.
  A user message, mail, a checkpoint, a turn limit, a failed or cancelled
  run between two cut-off turns leaves the streak where it was.
- `maxConsecutive` is how many cut-off turns in a row the loop answers and
  follows with another model call. When one more arrives, the loop journals
  it and its results as usual and then ends the run with
  `{ status: "limited", turns, limit: maxConsecutive, kind: "malformed_tool_calls" }`
  in `run.completed`. No event is added for the stop; the outcome is the
  record.
- That stop is the one outcome that restarts the count. Invoking the loop
  again after it is the host's decision to allow another round, for
  example under a config with a larger output limit, and the new round has
  the full allowance.

The default is 3: three cut-off turns in a row each get another model call,
and a fourth ends the run, after four calls. One retry is enough when the
model takes the advice. The second and third cover a model that first
resends the same call, or that has to split the work more than once before
a piece fits. Past that, each further turn is another full output allowance
spent with no sign of progress. `0` never retries: the turn and its error
results are journaled and the run ends `limited`, which is the mode for a
host that wants to write its own instruction to the model before invoking
again.

The streak is read from the journal at the start of every invocation and
advanced in step with the turns that invocation appends. A host that runs
the loop in slices, `maxTurns: 2` at a time or one checkpoint after another,
therefore gets one allowance across the slices, not one per slice, and a
crash or a failed model call in the middle changes nothing. This differs
from a run-scoped budget on purpose: a `limited` outcome from `maxTurns` is
routinely continued by a queue worker
([ORCHESTRATION.md](ORCHESTRATION.md)), and a bound that such a
continuation reset would not be a bound.

`continueAfterOutputLimit` counts the same streak, so a model that
alternates between a cut-off call and a cut-off answer still reaches a
bound. Each option applies its own `maxConsecutive` to the turns it
handles.

`maxTurns` and `budget` apply as they always do. Each cut-off turn is a
turn, its model call is priced and counted like any other, and whichever
bound is reached first ends the run.

### With the other guards

| Also in use                      | What happens                                                                                                                                                                                       |
| -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `authorizeAction`                | Consulted for the valid calls only, all of them before any runs. A denied sibling gets its denial; a held sibling checkpoints the run with `heldCallIds`, and the malformed call is not among them |
| A gate that throws               | The run ends `failed` and nothing of the turn has a result yet. The next invocation gives the malformed call its result without asking, and consults the gate for the rest                         |
| `budget`                         | The cut-off turn's model call is measured from its real telemetry. The malformed call starts no action. The budget is checked at the next boundary, after the turn's results are journaled         |
| `completeOnReceipt`              | A turn with a malformed call never completes the run: that call has no succeeded receipt, and the model has not seen its error                                                                     |
| A `pending` or `unknown` sibling | The run checkpoints for reconciliation first. When the turn settles on a later invocation, the bound is applied from the journal                                                                   |
| `reconcileAction`, `maxTurns`    | Unchanged                                                                                                                                                                                          |

### Encoding the transcript

The next request contains the assistant message with the malformed call and
the tool result that answers it. The kernel's encoders reject a tool call
with `inputParseError` unless told otherwise, so an invoker that uses them
passes `malformedToolCalls: "encode"`:

```ts
toOpenAIChatInput(context.messages, { malformedToolCalls: "encode" });
```

The call is then sent with the `input` it was journaled with. For a call the
kernel's normalizers produced that is `{ raw: "<the unparsed text>" }`:
`arguments: "{\"raw\":\"…\"}"` on the two OpenAI encoders and
`input: { raw: "…" }` on `toAnthropicInput()`. The provider receives a
well-formed call, and the model sees what it sent and the error that
answered it. `inputParseError` itself is not sent. Without the encoder
option the encode throws `ProviderEncodingError` (`cannot encode malformed
tool arguments`), the invocation fails, and the run ends `failed` with that
message; nothing is sent in a weaker form.

### Crash cases for a cut-off tool call

Nothing is kept in memory. Whether a call is malformed is on the journaled
block, the stop reason is on the turn's `model.call.completed`, and the
streak is counted from the journal.

| The journal ends after                                                         | Next run with `recoverMalformedToolCalls`                                                                                          | Next run without it                                                         |
| ------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| `model.call.started` or `model.call.completed`                                 | The response was lost before its message was journaled: marked `model.call.interrupted` and requested again                        | The same                                                                    |
| the assistant message                                                          | The malformed call gets its error result; it is not shown to the gate and not run. The other calls are authorized and executed     | Every never-started call is executed, or shown to the gate, as before 0.3.2 |
| a sibling's `action.started`, no `action.completed`                            | `reconcileAction` or a checkpoint, as always; never re-executed. The malformed call gets its result on the invocation that settles | The same for the sibling; the malformed call is executed                    |
| a sibling's result, the malformed call's result missing                        | The result is appended from the journaled block and stop reason                                                                    | The malformed call is executed, or shown to the gate                        |
| every result of the turn                                                       | The bound is applied from the journal: under it, the model is called; at it, `limited` with `turns: 0` and no model call           | The model is called                                                         |
| a `checkpointed` outcome for a held or pending sibling                         | Once the turn settles, the same                                                                                                    | Once the turn settles, the model is called                                  |
| any other outcome that is not this bound's (`maxTurns`, `failed`, `cancelled`) | The same as "every result of the turn": the streak carries over                                                                    | The model is called                                                         |
| this bound's `limited` outcome                                                 | The model is called, with the full allowance                                                                                       | The model is called                                                         |

Recovery applies the bound only while the cut-off turn is the last thing
that happened: no `model.call.started` follows it, and nothing
context-visible follows it except its own tool results. If the host
appended a message to the session, that message is answered, and the next
cut-off turn is judged against the streak then.

The bound is applied together with crash repair, before the invocation's
first turn boundary. Like the rest of repair it does not wait for the
abort signal or `maxTurns` to be consulted: an invocation that starts with
an aborted signal still returns the `limited` outcome for a turn that
reached the bound, where it would otherwise return `cancelled`.

The right-hand column is why the option should stay set for the life of a
session that uses it. The option is what makes the loop treat a journaled
`inputParseError` as "do not run": without it a never-started call is
executed whatever its input, exactly as in 0.3.1, and
`inspectActionState()` lists it in `unstartedCalls` with
`call.inputParseError` set.

`test/loop-cutoff.test.ts` kills the loop before every append of a turn with
one valid and one malformed call, with and without a gate, and before every
append of a run that reaches the bound. Each resumed run must end as the
uncrashed one did, with the valid call executed at most once, the malformed
call never executed, exactly one error result, a paired transcript, and no
model call beyond the ones a lost response required.

### What stays with the host

- Whether to retry at all, and how often (`maxConsecutive`).
- What to do after `limited`: raise `maxOutputTokens` in a new config,
  reword the task, or stop.
- Telling the encoder to send the call (`malformedToolCalls: "encode"`).
- Detecting a cut-off the provider did not report as unparsable text. The
  loop acts on `inputParseError` and nothing else. `fromOpenAIResponse()`
  and `fromOpenAIChatCompletion()` set it; `fromAnthropicMessage()` does
  not, because that API returns tool input as an object. An adapter that
  can tell a call was truncated sets the field itself.

## 7. Continuation after the output limit

```ts
continueAfterOutputLimit?: boolean | { maxConsecutive?: number; message?: string };
```

A turn with no tool call whose model call stopped with reason `length` is an
answer that was cut off. By default the loop journals the message and ends
the run `checkpointed` with the reason `model output limit reached`. That
default is unchanged.

With `continueAfterOutputLimit` the loop appends a user message that asks
for the rest and takes another turn:

```ts
{
  role: "user",
  content: [{ type: "text", text: "<message>" }],
  metadata: {
    status: "output_limit_continuation",
    continuesMessageId: "<id of the cut-off assistant message>",
  },
}
```

It is an ordinary context-visible `message.appended` event in the cut-off
turn. `message` is the host's wording; the default is
`Your previous message reached the output limit and was cut off. Continue exactly where it stopped.`
The model's continuation is a new assistant message. The loop does not
join the pieces: the journal keeps what the model sent, and stitching them
for display is the host's.

The bound is the one described under
[cut-off tool calls](#the-bound-on-cut-off-turns), over the same streak:
`maxConsecutive` cut-off turns in a row are continued, and one more ends the
run with `{ status: "limited", turns, limit, kind: "output_limit" }`. The
default is 3. `0` never continues; it only changes the outcome of a cut-off
answer from `checkpointed` to `limited`. Only the turns this option
continued count: with the option unset a cut-off answer ends the run
`checkpointed` and adds nothing to the streak, whatever the host does next.

Only a `length` stop with no tool call is continued. `pause`, `unknown`
(which is what a stream that ended without a finish reason gives) and
`tool_use` without a call still end the run `checkpointed`, and a turn with
tool calls runs them whatever its stop reason, as before. A cut-off message
with no content at all (the limit was spent before any text) is continued
like any other; the continuation asks for output the model has not started,
and an encoder may refuse the empty assistant message, which fails the run
with that error.

### Crash cases for a continued answer

The decision is read from the journal at the start of every invocation:
when the option is set and the context still ends with a cut-off answer,
the loop does then what it would have done at the end of that turn.

| The journal ends after                                              | Next run with `continueAfterOutputLimit`                                                                                      | Next run without it                                             |
| ------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| the cut-off assistant message                                       | Under the bound, appends the continuation and calls the model; at it, `limited` with `turns: 0`                               | Replays `checkpointed`, `model output limit reached`, as before |
| the continuation message                                            | Calls the model. The continuation is not appended twice                                                                       | Calls the model                                                 |
| a `checkpointed` outcome from an invocation that had no such option | The same as the first row: the cut-off answer is the first turn the option answers                                            | Calls the model on a context that ends with the cut-off message |
| a failed or interrupted model call made on the cut-off context      | The same as the first row: an attempt that produced no message answered nothing                                               | Calls the model on a context that ends with the cut-off message |
| this bound's `limited` outcome                                      | With the full allowance: appends the continuation and calls the model. With a bound of 0, appends nothing and calls the model | Calls the model on a context that ends with the cut-off message |

As for a cut-off tool call, the decision is made with crash repair, before
the first turn boundary: an invocation that starts with an aborted signal
or `maxTurns: 0` still appends the continuation, or returns the `limited`
outcome, before it returns `cancelled` or its turn limit.

`test/loop-cutoff.test.ts` kills the loop before every append of a
continued answer and of a run that reaches the bound, and checks that each
resumed run ends as the uncrashed one did with exactly the continuations it
had.

## Exports added

- `protocol`: `ActionAuthorization`, `LoopLimitKind`; `LoopOutcome`'s
  `limited` variant gains optional `kind`, and its `checkpointed` variant
  optional `awaiting` and `heldCallIds`.
- `projection`: three `EVENT_TYPES` entries (`authorizationDecided`,
  `authorizationRequested`, `budgetExceeded`), `AWAITING_AUTHORIZATION_STATUS`.
- `loop`: `LoopBudget` (with `priceInterruptedCall`), `BudgetUsage`,
  `measureBudgetUsage`; four `AgentLoopOptions` fields; two
  `ActionStateInspection` fields.
- `conformance`: `checkJournalStore()` gains "reads honor sequence bounds".
- 0.3.1, run completion by a tool: `AgentLoopOptions.completeOnReceipt`,
  `ActionReceipt.completesRun`, and `completedByCallIds` on `LoopOutcome`'s
  `completed` variant.
- 0.3.2, cut-off output: `AgentLoopOptions.recoverMalformedToolCalls` and
  `continueAfterOutputLimit`, with `MalformedToolCallRecovery` and
  `OutputLimitContinuation`; `LoopLimitKind` gains `malformed_tool_calls`
  and `output_limit`; `ProviderEncodeOptions.malformedToolCalls`.
- 0.3.2, model-call bound: `LoopBudget.maxModelCalls`,
  `BudgetUsage.modelCallsStarted`, and the `model_calls` `LoopLimitKind`.
- `fingerprint` (also the `/fingerprint` subpath): `fingerprintContext`,
  `compareFingerprints`, `messageChainHash`, `isContextFingerprint`,
  `ContextFingerprint`, `FingerprintLayer`, `FingerprintComparison`.

[API.md](API.md) lists every export; [EVENTS.md](EVENTS.md) lists the event
types beside the rest of the journal vocabulary.
