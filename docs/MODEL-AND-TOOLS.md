# The model invoker and the action executor

The loop never sends a request to a model and never runs a tool. The host
supplies two objects that do: a `ModelInvoker` and an `ActionExecutor`. This
guide says what each receives, what it must return, and what the loop does
with the answer. [LOOP.md](LOOP.md) covers the loop itself, and
[PROVIDERS.md](PROVIDERS.md) has complete invokers for two provider families.

## Writing a model invoker

```text
interface ModelInvoker {
  invoke(request: ModelRequest, signal?: AbortSignal): Promise<NormalizedModelResponse>;
}
```

The request contains:

| Field       | Contents                                                                                             |
| ----------- | ---------------------------------------------------------------------------------------------------- |
| `sessionId` | The session being run                                                                                |
| `turnId`    | The ID of this turn; every event of the turn carries it                                              |
| `config`    | The config passed to the loop: `provider`, `systemPrompt`, `tools`, `maxOutputTokens`, `temperature` |
| `context`   | `messages` (what the model should see) plus `rawThroughEventId`, `compactionEventId`, `evidenceRefs` |
| `onStream`  | Present only when the host set `onModelStream`                                                       |

An invoker does five things:

1. Encodes `request.context.messages` into the provider's message format.
2. Adds the system prompt. It is in `request.config.systemPrompt`, **not** in
   `request.context.messages`, so the invoker places it where the provider
   expects it.
3. Encodes `request.config.tools` as the provider's tool definitions.
4. Sends the request, passing `signal` so an abort cancels it.
5. Converts the provider's reply into a `NormalizedModelResponse`.

The kernel ships encoders and normalizers for the OpenAI and Anthropic
formats; [PROVIDERS.md](PROVIDERS.md) has complete invokers built on them.

The reply must be plain JSON and contain at least these fields. The stand-in
model in [the first snippet](LOOP.md#a-first-loop-call) returns exactly this
minimum; an invoker that returns prepared replies in order is all a test
needs.

| Field                                          | Requirement                                                           |
| ---------------------------------------------- | --------------------------------------------------------------------- |
| `message.id`                                   | Non-empty string; `createId("msg")` makes one                         |
| `message.role`                                 | `"assistant"`                                                         |
| `message.createdAt`                            | A timestamp `Date.parse` accepts; `nowIso()` makes one                |
| `message.content`                              | Array of content blocks: `text`, `tool_call`, `reasoning`, and others |
| `telemetry.provider`, `telemetry.model`        | Non-empty strings                                                     |
| `telemetry.latencyMs`                          | Non-negative number                                                   |
| `telemetry.usage.inputTokens`, `.outputTokens` | Non-negative integers                                                 |
| `telemetry.stopReason`                         | One of the eight values below                                         |

Optional: `telemetry.costUsd`, the cache and reasoning token counts,
`requestId`, `servedModel`, `upstreamProvider`, `providerMetadata`, and
`providerSnapshot` (the raw provider reply); see
[TELEMETRY.md](TELEMETRY.md). Each `tool_call` block needs a non-empty `id`
and `name`, and no two calls of one reply may share an `id`.

A reply that breaks these rules is a protocol error. The loop appends
`model.call.completed` with an `error`, then `model.protocol.error`, does not
journal the assistant message, and returns `failed`.

### Stop reasons

If the reply contains tool calls, the loop runs them whatever the stop
reason. If it contains none, the stop reason decides the outcome:

| `stopReason`     | Meaning                                       | Outcome of a reply with no tool calls                 |
| ---------------- | --------------------------------------------- | ----------------------------------------------------- |
| `end`            | The model finished                            | `completed`                                           |
| `length`         | The output limit was reached                  | `checkpointed`, or continued if you opt in            |
| `pause`          | The provider paused a long turn               | `checkpointed`                                        |
| `tool_use`       | The provider reported a tool call             | `checkpointed`: no call arrived to run                |
| `unknown`        | The provider gave no reason the adapter knows | `checkpointed`                                        |
| `content_filter` | The provider refused or filtered the reply    | `failed`: `provider refused or filtered the response` |
| `error`          | The provider reported an error as its ending  | `failed`: `provider returned an error termination`    |
| `aborted`        | The request was cancelled                     | `cancelled`                                           |

After a reply with `end` and no tool calls, the loop checks the mailbox once
more. If mail arrived during the model call, the loop takes another turn so
the model sees it.

### Streaming

When the host sets `onModelStream`, the request carries `onStream`. A
streaming invoker calls it with `ModelStreamEvent` values as output arrives
(`text_delta`, `reasoning_delta`, `tool_call_started`,
`tool_call_arguments_delta`, `stream_completed`) and then returns the
complete reply as usual. The loop passes each event to
`onModelStream(event, turnId)`. The journal records only the complete reply,
so nothing durable depends on anyone having watched the stream.

### When the invoker throws

A thrown error means no reply arrived. The loop appends
`model.call.completed` with `error` set to the error's message and zeroed
telemetry, then decides whether to try again:

- With no `modelRetryDelayMs` hook, or when `signal` is aborted, the loop
  call returns `failed` with that message.
- Otherwise the loop calls `modelRetryDelayMs(error, attempt)`. `attempt` is
  1 after the first failure of the turn and grows by one per failure.
- Return a number of milliseconds (`0` for none) to wait and retry the same
  turn. Each attempt is journaled as its own `model.call.started` and
  `model.call.completed` pair and counts toward `budget.maxModelCalls`; the
  turn counts once toward `maxTurns`.
- Return `null` to stop: the loop call returns `failed`. An abort during the
  wait returns `cancelled`.

The loop puts no bound on retries; your hook returns `null` when it has had
enough. Which errors are worth retrying, and the backoff, are the host's
decisions.

## Writing an action executor

```text
interface ActionExecutor {
  execute(invocation: ActionInvocation, signal?: AbortSignal): Promise<ActionReceipt>;
}
```

The loop calls `execute` once for each tool call that may run, and journals
the `ActionInvocation` in `action.started` before it does. The object has:

| Field                   | Contents                                                                        |
| ----------------------- | ------------------------------------------------------------------------------- |
| `invocationId`          | Unique for this execution. Copy it into the receipt                             |
| `sessionId`, `turnId`   | Where the call came from                                                        |
| `call`                  | The model's tool call: `id`, `name`, `input`                                    |
| `idempotencyKey`        | `<sessionId>:<callId>`, the same for every attempt to settle this one tool call |
| `authorityGrant`        | The `grant` the authorization gate returned for this call, if any               |
| `expectedPostcondition` | Never set by the loop; for hosts that build the object themselves               |

`idempotencyKey` is typed optional because hosts can build an
`ActionInvocation` by hand, but the loop sets it on every one it creates.
Some providers reuse tool call IDs from turn to turn, so the n-th use of an
ID in a session gets the key `<sessionId>:<callId>#<n>`. Pass the key to the
system the tool acts on, so that a repeated request does not repeat the
effect and `reconcileAction` can look the operation up later.

The executor returns an `ActionReceipt`:

| Field                   | Required | Contents                                                                     |
| ----------------------- | -------- | ---------------------------------------------------------------------------- |
| `invocationId`          | yes      | Must equal `invocation.invocationId`                                         |
| `status`                | yes      | `succeeded`, `failed`, `pending` or `unknown`                                |
| `content`               | yes      | Content blocks; the model sees them as the tool result                       |
| `externalOperationId`   | no       | The other system's ID for the operation, kept for reconciliation             |
| `observedPostcondition` | no       | What the tool observed afterwards, as text                                   |
| `evidenceRefs`          | no       | Artifact references that back the result; copied to the tool-result message  |
| `completesRun`          | no       | Marks this result as the end of the run ([below](#ending-a-run-from-a-tool)) |
| `metadata`              | no       | Anything else the host wants journaled with the receipt                      |

### Receipt statuses

| Status      | Use it when                                                  | What the loop does                                        |
| ----------- | ------------------------------------------------------------ | --------------------------------------------------------- |
| `succeeded` | The tool did its work                                        | Appends the result and goes on                            |
| `failed`    | The tool did not do its work, and you know it                | Appends the result as an error; the model can react       |
| `pending`   | The work was accepted and will finish later                  | Appends a provisional result, then returns `checkpointed` |
| `unknown`   | You cannot tell whether the effect happened (a timeout, say) | The same as `pending`                                     |

Return `unknown` instead of guessing. A `failed` receipt tells the model the
effect did not happen, and the model may ask for it again. After `pending` or
`unknown`, the next loop call hands the `ActionInvocation` and the receipt to
`reconcileAction` ([Resuming](LOOP.md#resuming)).

Four rules shape an executor:

- **The loop does not check tool calls against `config.tools`.** Those
  definitions tell the model what exists. A call to an undeclared tool, or
  with input that does not match the schema, reaches the executor as it is.
  Check the name and validate the input, and return a `failed` receipt whose
  text tells the model what was wrong.
- **Tool calls of one turn run in parallel.** All of them start together,
  `action.completed` events are appended as each finishes, and the
  tool-result messages follow in the model's order once all have finished.
  If two tools must not overlap, serialize them inside the executor. Calls
  that repair runs on entry run one at a time.
- **A thrown error becomes a `failed` receipt.** So does a receipt the loop
  cannot accept (wrong `invocationId`, unknown status, content that is not
  valid blocks). The receipt's text is the error message and its `metadata`
  is `{ thrown: true }`. Because `failed` is final, catch errors that leave
  the effect in doubt and return `unknown` yourself.
- **Honor `signal`.** It is the loop's `signal` option, passed through.

```ts
import {
  type ActionExecutor,
  type ActionReceipt,
} from "@sagapranav/harness-kernel";

export const actions: ActionExecutor = {
  async execute(invocation, signal) {
    const receipt = (
      status: ActionReceipt["status"],
      text: string,
    ): ActionReceipt => ({
      invocationId: invocation.invocationId,
      status,
      content: [{ type: "text", text }],
    });
    const { name, input } = invocation.call;
    if (name !== "create_ticket")
      return receipt("failed", `there is no tool named "${name}"`);
    const { title } = input as { title?: unknown };
    if (typeof title !== "string" || title.length === 0)
      return receipt("failed", "create_ticket needs a non-empty title");

    // The loop always sets the key; the fallback satisfies the optional type.
    const key = invocation.idempotencyKey ?? invocation.invocationId;
    try {
      const response = await fetch("https://tickets.example/api/tickets", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": key },
        body: JSON.stringify({ title }),
        signal,
      });
      return response.ok
        ? receipt("succeeded", await response.text())
        : receipt("failed", `the ticket service answered ${response.status}`);
    } catch {
      // The request may have arrived. Do not report a failure you cannot prove.
      return receipt("unknown", "no answer from the ticket service");
    }
  },
};
```

## Ending a run from a tool

By default only the model ends a run, with a reply that has no tool calls. A
host whose model signals "done" by calling a tool (`finish`,
`submit_answer`) then pays for one more model call that says nothing new.
With `completeOnReceipt: true`, the tool's result ends the run.

After the tool results of a turn are appended, the loop call returns
`completed`, with no further model call, when all of these hold:

1. `completeOnReceipt` is `true` on this loop call.
2. Every tool call of the turn has a receipt with status `succeeded`.
3. At least one of those receipts has `completesRun: true`.

```ts
// Fragment: assumes `options` (the five required options) and `runOtherTool`.
const actions: ActionExecutor = {
  async execute(invocation) {
    if (invocation.call.name !== "finish") return runOtherTool(invocation);
    return {
      invocationId: invocation.invocationId,
      status: "succeeded",
      content: [{ type: "text", text: "Answer recorded." }],
      completesRun: true,
    };
  },
};

const outcome = await runAgentLoop({
  ...options,
  actions,
  completeOnReceipt: true,
});
// { status: "completed", turns: 3, completedByCallIds: ["call_9"] }
```

The journal holds the usual events of a tool turn, then `run.completed`. The
outcome's `completedByCallIds` lists the marked calls in the model's order;
an outcome without it was ended by the model. The loop does not look at tool
names: which tool may finish is the executor's decision, and a finishing tool
that needs approval goes through the gate like any other call.

Rule 2 keeps a run from completing past something unfinished or unseen:

| Another call of the same turn is | What happens                                                          |
| -------------------------------- | --------------------------------------------------------------------- |
| `failed`, or its tool threw      | The loop goes on; the next model call sees both results               |
| denied by the gate               | The loop goes on; the next model call sees the denial                 |
| `pending` or `unknown`           | The loop call returns `checkpointed` for reconciliation               |
| held by the gate                 | The loop call returns `checkpointed` with `awaiting: "authorization"` |

When a checkpointed turn settles on a later loop call, the same three rules
are applied to the journal: if every call has now succeeded, that loop call
returns `completed` without a model call; otherwise the model is called and
sees the failure or the denial. A crash between the receipt and
`run.completed` is handled the same way
([crash cases](internals/CRASH-CASES.md#completion-by-a-tool)).

Failure modes:

- The mark is read from the call's latest receipt. A `pending` receipt marked
  `completesRun` ends nothing; the final receipt that replaces it must carry
  the mark itself. On a receipt that is not `succeeded`, the mark is
  journaled and has no effect.
- If mail arrives for the session after the last tool result, the loop takes
  another turn so the model sees it, as it does after a final answer.
- With the option set, a `completesRun` that is not a boolean makes the
  receipt invalid: it becomes a `failed` receipt, the model sees the error,
  and the run does not complete. Without the option the field is journaled
  and ignored.
