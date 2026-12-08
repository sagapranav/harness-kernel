# Guards: the authorization gate and the budget

`runAgentLoop()` has two guards. Both are options, and both are off unless
you set them.

- The **authorization gate** (`authorizeAction`) is a hook the loop calls
  before every tool call. It answers allow, deny, or ask someone first.
- The **budget** (`budget`) is checked before each model call and stops the
  loop once the session has used a set amount of money, tokens, tool calls
  or model calls.

The kernel records what was decided and what was measured. The rules, the
approval experience and the prices are the host's
([SCOPE.md](SCOPE.md#what-stays-with-the-host)). [LOOP.md](LOOP.md)
describes the loop, its outcomes and its other options;
[`examples/guarded-agent.ts`](../examples/guarded-agent.ts) runs both guards
end to end.

## Authorization gate

```text
authorizeAction?: (invocation: ActionInvocation) => Promise<ActionAuthorization>

type ActionAuthorization =
  | { decision: "allow"; grant?: string; reason?: string }
  | { decision: "deny"; reason: string }
  | { decision: "ask"; reason?: string; request?: Metadata }
```

This gate lets ordinary tools run, and holds every `deploy` call until a
person has answered:

```ts
import {
  runAgentLoop,
  type AgentLoopOptions,
  type LoopOutcome,
} from "@sagapranav/harness-kernel";

// Your approval store, keyed on the tool call's idempotency key.
export const approvals = new Map<string, "approved" | "rejected">();

export function runWithGate(options: AgentLoopOptions): Promise<LoopOutcome> {
  return runAgentLoop({
    ...options,
    authorizeAction: async (invocation) => {
      if (invocation.call.name !== "deploy") return { decision: "allow" };
      const key = invocation.idempotencyKey;
      // The loop always sets the key. A throw here fails the loop call; it never allows.
      if (key === undefined)
        throw new Error("tool call has no idempotency key");
      const answer = approvals.get(key);
      if (answer === "approved")
        return { decision: "allow", grant: `approval:${key}` };
      if (answer === "rejected")
        return { decision: "deny", reason: "the release manager declined" };
      return { decision: "ask", reason: "deploys need a release manager" };
    },
  });
}
```

### When the gate is consulted

The loop calls the hook once for every tool call, before that call's
`action.started` event. Within one turn the calls are decided one at a time,
in the order the model issued them, and all of them are decided before any
of them runs. A gate that blocks (on an inline prompt, say) therefore delays
the whole turn; return `ask` to defer instead. The hook is also called for
tool calls that repair finds journaled but never started
([LOOP.md](LOOP.md#resuming)), except in a loop call whose signal is already
aborted, which asks nothing and starts nothing. Under
`recoverMalformedToolCalls` the gate is never asked about a malformed call,
and a gate that throws does not leave one unanswered: the loop appends the
malformed calls' error results before it returns `failed`
([CUTOFF.md](CUTOFF.md#when-a-turn-with-a-malformed-call-ends-early)).

The hook receives a copy of the `ActionInvocation`. It decides; it cannot
edit. Changing the tool name, the input, or any other field of the object has
no effect on what is journaled or run. The only thing the hook adds to the
action is the `grant` it returns.

**Key approvals on `invocation.idempotencyKey`.** It names one tool call and
stays the same each time the gate is asked about that call:
`<sessionId>:<callId>`, or `<sessionId>:<callId>#<n>` for the n-th time a
provider reuses that call ID in the session. `invocationId` is new on every
consultation, so it cannot be a key. `call.id` is stable, but with a provider
that reuses IDs from turn to turn, an approval keyed on it would also answer
a later call. The field is typed optional because hosts can build an
`ActionInvocation` by hand; the loop sets it on every one it passes to the
gate. The host does not have to carry the key anywhere itself: the loop
puts it in the outcome's `heldCalls` and on both authorization events
([After an authorization checkpoint](#after-an-authorization-checkpoint)).

### What each decision does

| Decision | Effect on the tool call                                             | Effect on the loop call                                   |
| -------- | ------------------------------------------------------------------- | --------------------------------------------------------- |
| `allow`  | Runs as usual. A `grant` is copied to `invocation.authorityGrant`   | Goes on                                                   |
| `deny`   | Never starts. The model gets an error tool result naming the reason | Goes on, so the model can react                           |
| `ask`    | Is held: it does not start until a later loop call's gate answers   | Runs the other allowed calls, then returns `checkpointed` |

- **allow.** The grant is journaled in `action.started` and handed to the
  `ActionExecutor`. The kernel only carries it; what it means and how it is
  verified are the host's.
- **deny.** The tool result has `isError: true` and the text
  `Authorization denied for tool "<name>"; the action was not run. Reason: <reason>`.
  A denial is final for that call: the gate is never asked about it again.
- **ask.** A call becomes held when its `ask` decision is written to the
  journal. It stays held until a later decision for the same call is `allow`
  or `deny`. The optional `request` is a JSON object of your own design that
  describes the approval being asked for.

A hook that throws, or returns anything that is not one of the three shapes
(a `deny` with no reason, an empty `grant`, a `request` that is not plain
JSON), makes the loop call return `failed` with the message in `error`. It is
never read as an allow. Calls of that turn that were already allowed do not
run either. The failure is not sticky: the next loop call finds the calls
unstarted and consults the gate again, except for calls already denied, whose
denial stands. An `authorizeAction` that is not a function throws `TypeError`
before anything is appended.

### After an authorization checkpoint

When at least one call is held, the outcome says so in fields, so the host
need not parse `reason`:

```text
{
  status: "checkpointed",
  turns: 1,
  reason: "1 action(s) await authorization",
  awaiting: "authorization",
  heldCallIds: ["call_abc"],
  heldCalls: [
    {
      callId: "call_abc",
      idempotencyKey: "session_1:call_abc",
      requestEventId: "evt_12",
    },
  ],
}
```

`heldCalls` lists the same calls as `heldCallIds`, in the same order. Each
entry gives the `idempotencyKey` to file the approval under, which is the
value the gate will see when it is asked about that call again, and the ID
of the call's `authorization.requested` event. An outcome journaled before
version 0.3.2 has only `heldCallIds`.

What the host does next:

1. Show the request to whoever may approve it. The journal has an
   `authorization.requested` event for each held call, carrying the
   `idempotencyKey`, and the `reason` and `request` the hook returned.
2. Store the answer under the call's `idempotencyKey`, where the hook will
   find it.
3. Call `runAgentLoop()` again with the same options. The gate is consulted
   again for each held call. On `allow` the call runs and the loop goes on;
   on `deny` the model is told and the loop goes on.

```ts
// Fragment: assumes `runWithGate` and `approvals` from the snippet above, `options`
// (the five required options), and `askReleaseManager`, your approval UI.
let outcome = await runWithGate(options);
while (
  outcome.status === "checkpointed" &&
  outcome.awaiting === "authorization"
) {
  for (const held of outcome.heldCalls ?? []) {
    approvals.set(held.idempotencyKey, await askReleaseManager(held));
  }
  outcome = await runWithGate(options);
}
```

A part of your system that never saw the outcome (an approval screen fed
from the journal, say) reads the same key from the events with
`eventData(event, EVENT_TYPES.authorizationRequested)?.idempotencyKey`
([EVENTS.md](EVENTS.md#reading-event-data)). `projectToolCalls(events)`
lists every tool call of a journal with its key and whether it is waiting
([EVENTS.md](EVENTS.md#tool-call-identity)).

Call the loop again when the answer has arrived, not on a timer. Each loop
call that gets `ask` again adds one `authorization.decided` and one
`run.completed` event, and no second request. A queue worker ends its work
item at this checkpoint and dispatches the session again when the approval
lands ([ORCHESTRATION.md](ORCHESTRATION.md#from-loop-outcome-to-queue)).

Keep the hook set for the life of a session that uses it. A loop call
without the hook does not run a held call (it returns the same checkpoint),
but it runs every other unstarted call unasked.

**What is journaled.** One `authorization.decided` event per consultation;
one `authorization.requested` event per hold; and a tool-result message for
each denied or held call, marked in its `metadata.status` as `denied` or
`awaiting_authorization` (exported as `DENIED_STATUS` and
`AWAITING_AUTHORIZATION_STATUS`). Both events carry the call's
`idempotencyKey`. [EVENTS.md](EVENTS.md#authorization-and-budget) has the
fields. The two event types are not part of
the model's context.

### The transcript while a call is held

Providers reject an assistant message whose tool calls are not all answered.
A held call has no result yet, so the loop appends a placeholder tool result
for it: `isError: true`, with the text
`Tool "<name>" is awaiting authorization; the action has not run.`, followed
by ` Reason: <reason>` when the `ask` decision gave one. With one of two
parallel calls held, the context of the checkpointed session is:

```text
assistant   tool_call A, tool_call B
tool        A: awaiting authorization      (placeholder)
tool        B: <real result>
```

The loop never calls the model while a call is held, so the model does not
see the placeholder. It exists so that viewers, forks, and other readers of
the checkpointed session see a well-formed transcript.

When the hold is answered, the real result or the denial is appended to the
journal, and `projectContext()` shows it where the placeholder stood, in
place of the placeholder. The journal keeps both, in append order. Position
matters because a checkpointed session can be written to: a user may reply
"yes, go ahead", a child session may report back, mail may arrive. Those
events land in the journal before the answer does, and providers reject a
tool result that does not directly follow its call. With the answer shown at
the placeholder's position, the context after such a hold is:

```text
assistant   tool_call A, tool_call B
tool        A: <real result or denial>     (appended last, shown here)
tool        B: <real result>
user        yes, go ahead                  (arrived during the hold)
```

Two limits apply:

- Only a result that replaces a gate placeholder is moved. A reconciled
  result that replaces a `pending` or `unknown` receipt stays where it was
  appended, so append nothing to a session between such a checkpoint and its
  reconciliation.
- The placeholder is not the call's result. `inspectActionState()` does not
  count it as settling the call, and `compactionBoundaryError()` and
  `projectContext()` do not let a compaction boundary pass a held call,
  because the result that arrives later would have no call to answer.
  Compact after the hold is answered.

### Gate crash behavior

Every decision is journaled before it takes effect, so the next loop call can
tell how far the previous one got. An allow authorizes one start: if the
start never happened, the gate is asked again and may now refuse. A deny is
a durable fact and is not reopened. A held call stays held, with or without
the hook.
[internals/CRASH-CASES.md](internals/CRASH-CASES.md#authorization-gate) has
the table of every case, including what a loop call without the hook does.

## Budget

```text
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
}
```

```ts
import {
  runAgentLoop,
  type AgentLoopOptions,
  type LoopOutcome,
} from "@sagapranav/harness-kernel";

export async function runWithBudget(
  options: AgentLoopOptions,
): Promise<LoopOutcome> {
  const outcome = await runAgentLoop({
    ...options,
    budget: {
      maxCostUsd: 2,
      maxActions: 50,
      maxModelCalls: 40,
      scope: "run",
      // Used for calls whose telemetry has no costUsd. Returns US dollars.
      priceModelCall: (t) =>
        (t.usage.inputTokens * 3 + t.usage.outputTokens * 15) / 1_000_000,
    },
  });
  if (outcome.status === "limited" && outcome.kind === "cost") {
    // The run has used its $2. Ask the user whether to keep going.
  }
  return outcome;
}
```

### What each bound measures

Usage is measured from the journal, never from process memory, so it
survives crashes and carries across loop calls.

| Bound           | `kind` in the outcome | Measures                                                                        |
| --------------- | --------------------- | ------------------------------------------------------------------------------- |
| `maxCostUsd`    | `cost`                | `telemetry.costUsd` of each completed model call, or `priceModelCall` if absent |
| `maxTokens`     | `tokens`              | `usage.inputTokens + usage.outputTokens` of each completed model call           |
| `maxActions`    | `actions`             | `action.started` events: tool calls begun. Denied and held calls do not count   |
| `maxModelCalls` | `model_calls`         | `model.call.started` events: model calls begun, every attempt                   |

- `maxTokens` adds up the two figures as each provider reported them.
  Whether `inputTokens` includes cached tokens differs by provider, so this
  is a bound on reported tokens, not on prompt size or spend
  ([CACHING.md](CACHING.md)). To bound spend, use `maxCostUsd`. To bound
  whole-prompt tokens across providers, read `cache.totalInputTokens` from
  the telemetry projection and stop through `shouldCheckpoint`.
- `maxModelCalls` counts a call that threw and was retried, a call whose
  reply was rejected, and a call lost to a crash. It is checked before each
  retry too, so retries stop at the bound.
  [LOOP.md](LOOP.md#turn-limit-and-model-call-budget) compares it with
  `maxTurns`.

### Scope

`scope: "session"` (the default) counts the whole journal. `scope: "run"`
counts the current run: the events after the most recent `run.completed`
whose outcome is not `checkpointed`. A checkpoint and the loop call that
continues it therefore share one allowance.

Any other outcome closes the run, `limited` and `failed` included. Under
`scope: "run"`, a host that calls the loop again after `limited` gets a fresh
allowance each time, which makes the budget a cap per attempt. That is the
right shape for "each user request may spend this much". For a ceiling that
calling again cannot reset, use `scope: "session"`, or do not call again
after `limited` without a decision.

A budget measures one journal. A child session has its own journal, so
nothing a child spends counts against its parent's budget, in either scope.
Give each child's loop call its own `budget`, or sum `measureBudgetUsage()`
over the parent and its children and stop dispatching when the total is
spent.

### When the budget stops a loop call

The bounds are read before each turn, and before each retry of a model call
that threw. A bound is the amount that may be used: when measured usage has
reached it (`measured >= limit`) at that point, no further model call
starts. The loop appends `budget.exceeded` and returns:

```text
{ status: "limited", turns, limit, kind }
```

`limit` is the configured bound and `kind` names it. If several bounds are
reached at once, the first in the table's order is reported. What the host
does next is its decision: raise the bound and call again, summarize, hand
off to a person, or stop.

Three consequences of checking before model calls and nowhere else:

- **A tool call the model already issued is completed.** The model call
  that crosses a bound completes, and its tool calls run, before the next
  check sees the total. The budget stops the next model call, not the turn
  in flight. Set bounds with one turn of headroom.
- **Retries are checked.** A model call that throws and is retried by
  `modelRetryDelayMs` is measured again before each retry, so
  `maxModelCalls`, and the cost and tokens a `ModelCallError` reports, stop
  a run of retries at the bound. The outcome is the same `limited` after a
  `budget.exceeded` event, with the turn under way counted in `turns`. Under
  `maxCostUsd`, a failed attempt whose cost is unknown ends the loop call
  `failed` there instead
  ([Calls that cannot be priced](#calls-that-cannot-be-priced)).
- **Repair comes first.** Repair on entry runs before the first check. A
  tool call that was journaled but never started, including a held call the
  gate now allows, runs even when the budget is spent (with `maxActions: 1`
  already used, the measurement then reads 2); the check that follows stops
  the loop before any model call. If repair itself ends
  the loop call (with a checkpoint, say), the budget is not measured in that
  loop call.

**What is journaled.** One `budget.exceeded` event directly before
`run.completed`, carrying the bound, the measurement and the usage at that
moment ([EVENTS.md](EVENTS.md)). With a `budget` set, a turn-limit outcome
carries `kind: "turns"`.

### Calls that cannot be priced

An unknown cost is never counted as zero. If `maxCostUsd` is set and the cost
of any model call in scope cannot be established, the loop call returns
`failed` at the next check, and `error` names the call and the reason:

```text
budget.maxCostUsd cannot be enforced: the cost of model call <event ID> is unknown (<reason>)
```

Without `maxCostUsd`, cost is not needed and its absence is not an error.

| The model call                                     | Is priced by                                     |
| -------------------------------------------------- | ------------------------------------------------ |
| Completed, and its telemetry has `costUsd`         | That figure                                      |
| Completed, with no `costUsd`                       | `priceModelCall(telemetry)`                      |
| Was lost to a crash before its reply was journaled | `priceInterruptedCall(call)`                     |
| Got a reply the loop rejected as a protocol error  | The reply's own telemetry, when it was journaled |
| Threw a plain error                                | Nothing: the call is free                        |
| Threw a `ModelCallError`                           | What the error says the call used; see below     |

- Supply `priceModelCall` whenever your provider's telemetry may lack
  `costUsd`. It receives the whole telemetry, so it can price cache reads
  and writes at their own rates. A hook that throws, or returns anything but
  a non-negative finite number, leaves the call unpriced.
- A call lost to a crash may have been billed, and no telemetry exists.
  `priceInterruptedCall` puts a figure on it: a worst-case estimate, or `0`
  if you know such requests are not billed. It gives the call a cost, not a
  token count. Without the hook the call stays unpriced. Under
  `scope: "session"` that fails every later loop call of the session until
  you supply the hook; under `scope: "run"` the `failed` outcome closes the
  run and the next one starts clean.
- A rejected reply was produced and billed. The loop journals its real
  telemetry only when a `budget` is set at the time, so a session that might
  later get a cost bound should run with a `budget` from the start.
- A call that threw is free when the error says nothing about what it used:
  a plain error, or a `ModelCallError` that reports no cost and no tokens.
  One that reports a `costUsd` costs that figure. One that reports tokens
  and no `costUsd` is priced like a completed call without a figure: by
  `priceModelCall`, and unpriced without the hook. One whose cost was given
  and cannot be read is unpriced whatever hook there is.
  [MODEL-AND-TOOLS.md](MODEL-AND-TOOLS.md#saying-what-failed-with-modelcallerror)
  has the full table. If your provider bills for requests that fail in
  transit, that is how to account for them.

[TELEMETRY.md](TELEMETRY.md) explains how each case appears in the journal
and in the telemetry summary, which uses the same definitions.

### Measuring usage yourself

`measureBudgetUsage(events, { scope, priceModelCall, priceInterruptedCall })`
returns what the budget would measure for a journal: `costUsd`, `tokens`,
`actions`, `modelCalls`, `modelCallsStarted`, and `unpriced`, the calls it
could not price, each with a reason. Use it for dashboards and for checks
before a loop call. `modelCalls` counts completed calls and
`modelCallsStarted` counts started ones; they differ by the calls a crash
took, and `maxModelCalls` reads the larger. The `turns` field of an outcome
is not a usage figure: it counts the turns of one loop call and does not add
up across loop calls.

### The model does not see the limits

The budget, `maxTurns` and the bound on cut-off turns
([CUTOFF.md](CUTOFF.md#the-bound-on-cut-off-turns)) stop a loop call from
outside. The kernel puts nothing about them into the context: no remaining
spend, no turn count, no warning before a stop. A model cannot plan around a
limit it is not shown, so these are backstops against a loop that does not
end, not a way to make a model pace itself. The kernel shows the model no
clock either: timestamps are in the journal, and the encoders send none of
them to the provider.

The kernel imposes no limit of its own on turns, spend, tokens, output, or
recovery attempts. Every limit is one the host set. With none set, a loop
call goes on until the model finishes, a checkpoint, a failure or a cancel.

A host that wants the model to pace itself shows it the limits. There are
two places to put that text:

| Where                                      | Suits                                        | Prompt cache                             |
| ------------------------------------------ | -------------------------------------------- | ---------------------------------------- |
| The system prompt, `config.systemPrompt`   | A limit that stays the same for the session  | Unaffected while the text stays the same |
| An appended user message, or a tool result | A running figure: what is left, time elapsed | Unaffected: it adds to the end           |

A system prompt that carries a running figure changes the start of every
request, and nothing after a changed start is read from the cache
([CACHING.md](CACHING.md)). `measureBudgetUsage()` gives the figure. This
executor wrapper adds what the run has used to every tool result:

```ts
import {
  measureBudgetUsage,
  type ActionExecutor,
  type JournalStore,
} from "@sagapranav/harness-kernel";

/** Adds what the run has used so far to every tool result. */
export function withUsageNote(
  actions: ActionExecutor,
  journal: JournalStore,
  limits: { maxCostUsd: number; maxModelCalls: number },
): ActionExecutor {
  return {
    async execute(invocation, signal) {
      const receipt = await actions.execute(invocation, signal);
      const events = await journal.read(invocation.sessionId);
      const used = measureBudgetUsage(events, { scope: "run" });
      const calls = `${used.modelCallsStarted} of ${limits.maxModelCalls} model calls`;
      const spent = `${used.costUsd.toFixed(2)} of ${limits.maxCostUsd.toFixed(2)} USD`;
      const note = `Used so far: ${calls}, ${spent}.`;
      return {
        ...receipt,
        content: [...receipt.content, { type: "text", text: note }],
      };
    },
  };
}
```

With `budget: { maxCostUsd: 2, maxModelCalls: 40, scope: "run" }` and a
first model call that cost 0.25 USD, the model's second request ends with
the tool result `row 7` followed by
`Used so far: 1 of 40 model calls, 0.25 of 2.00 USD.` Between loop calls, the
same figure can go in a user message appended with `userMessage()`.

Two decisions here are the host's, and the kernel has no rule for either:

- **The size of each limit.** Size it for the task and the model. A limit
  that is too small ends work early, and a model that is told of a small
  limit stops early.
- **The output allowance of a model call.** `config.maxOutputTokens` is
  passed to the invoker and never set by the kernel. The invoker sends it to
  the provider ([PROVIDERS.md](PROVIDERS.md#a-model-invoker-for-anthropic)),
  and [CUTOFF.md](CUTOFF.md) covers a value that is too small.

### Budget crash behavior

The budget keeps no state of its own, so nothing needs repair: the next loop
call measures the journal again at its first check. A crash between
`budget.exceeded` and `run.completed` leaves a second `budget.exceeded`, so
treat the event as "a stop was decided here", not as a counter.
[internals/CRASH-CASES.md](internals/CRASH-CASES.md#budget) has the table of
every case.

A budget with a nonsense value throws `TypeError` before anything is
appended: a negative or non-finite `maxCostUsd`; a negative or non-integer
`maxTokens`, `maxActions` or `maxModelCalls`; an unknown `scope`; a pricing
hook that is not a function.
