# The model invoker and the action executor

`runAgentLoop()` never sends a request to a model and never runs a tool. The
host (your program) supplies two objects that do: a `ModelInvoker` and an
`ActionExecutor`. This guide says what each receives, what it must return,
and what the loop does with the answer. It also covers ending a run from a
tool result and testing a host without a provider.

[LOOP.md](LOOP.md) covers the loop itself: its options, its outcomes, and
resuming. [PROVIDERS.md](PROVIDERS.md) has complete invokers for two
provider families, and [CONCEPTS.md](CONCEPTS.md#glossary) defines the terms
used here.

## Writing a model invoker

```text
interface ModelInvoker {
  invoke(request: ModelRequest, signal?: AbortSignal): Promise<NormalizedModelResponse>;
}
```

The request, a `ModelRequest`, contains:

<!-- fields: ModelRequest -->

| Field       | Contents                                                                                             |
| ----------- | ---------------------------------------------------------------------------------------------------- |
| `sessionId` | The session being run                                                                                |
| `turnId`    | The ID of this turn; every event of the turn carries it                                              |
| `config`    | The config passed to the loop: `provider`, `systemPrompt`, `tools`, `maxOutputTokens`, `temperature` |
| `context`   | A `ContextProjection`: what the model should see (next table)                                        |
| `onStream`  | Present only when the host set `onModelStream`                                                       |

`context` is what the `project` hook returned, or the loop's default. A host
that builds one by hand, for a test or for its own `project` hook, fills in
every required field:

<!-- fields: ContextProjection -->

| Field                | Type                 | Contents                                                              |
| -------------------- | -------------------- | --------------------------------------------------------------------- |
| `sessionId`          | `string`             | The session the context was computed for                              |
| `messages`           | `CanonicalMessage[]` | What the model should see, in order                                   |
| `rawThroughEventId`  | `string \| null`     | The last journal event the context accounts for; `null` for no events |
| `rawThroughSequence` | `number`             | That event's sequence number; `0` for no events                       |
| `compactionEventId`  | `string \| null`     | The `context.compacted` event whose summary the context starts with   |
| `evidenceRefs`       | `ArtifactRef[]`      | The artifacts the context's messages and compaction refer to          |
| `omittedMessageIds`  | `string[]`, optional | Child sessions only ([LOOP.md](LOOP.md#what-a-child-inherits))        |
| `trimmedMessageIds`  | `string[]`, optional | Child sessions only ([LOOP.md](LOOP.md#what-a-child-inherits))        |

The loop hands the projection to the invoker as it is and journals
`rawThroughEventId` on `model.call.started` as `contextThroughEventId`.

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

The reply must be plain JSON and contain at least these fields.
`scriptedModel()` builds exactly this minimum around a prepared reply
([Testing without a provider](#testing-without-a-provider)).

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
and then returns the complete reply as usual. The loop passes each event to
`onModelStream(event, turnId)`. The journal records only the complete reply,
so nothing durable depends on anyone having watched the stream.

`ModelStreamEvent` is a union on `type`:

<!-- fields: ModelStreamEvent -->

| `type`                      | Other fields            | Sent when                                                    |
| --------------------------- | ----------------------- | ------------------------------------------------------------ |
| `text_delta`                | `text: string`          | A piece of answer text arrived                               |
| `reasoning_delta`           | `text: string`          | A piece of reasoning text arrived                            |
| `tool_call_started`         | `id`, `name`: strings   | A tool call began; `id` is the call's ID                     |
| `tool_call_arguments_delta` | `id`, `delta`: strings  | A piece of that call's argument JSON arrived                 |
| `stream_completed`          | `finishReason?: string` | The provider ended the stream; its finish reason as reported |

### When the invoker throws

A thrown error means no reply arrived. The loop appends
`model.call.completed` with `error` set to the error's message and
placeholder telemetry (`latencyMs: 0`, zero usage, `stopReason: "error"`),
then decides whether to try again:

- With no `modelRetryDelayMs` hook, or when `signal` is aborted, the loop
  call returns `failed` with that message.
- Otherwise the loop calls `modelRetryDelayMs(error, attempt)` with the value
  the invoker threw. `attempt` is 1 after the first failure of the turn and
  grows by one per failure.
- Return a number of milliseconds (`0` for none) to wait and retry the same
  turn. Each attempt is journaled as its own `model.call.started` and
  `model.call.completed` pair and counts toward `budget.maxModelCalls`,
  which is checked before each retry; the turn counts once toward
  `maxTurns`.
- Return `null` to stop: the loop call returns `failed`. An abort during the
  wait returns `cancelled`.

Apart from the budget
([GUARDS.md](GUARDS.md#when-the-budget-stops-a-loop-call)), the loop puts no
bound on retries; your hook returns `null` when it has had enough. Which errors are worth retrying, and the backoff, are the host's
decisions.

### Saying what failed with `ModelCallError`

A plain `Error` leaves the journal with a message and nothing else. To
record what is known about the failure, throw a `ModelCallError`:

```ts
// Fragment: assumes `response` (a fetch Response) and `started` (a Date.now() reading)
// inside ModelInvoker.invoke.
if (!response.ok) {
  throw new ModelCallError(`provider answered ${response.status}`, {
    detail: {
      status: response.status,
      requestId: response.headers.get("x-request-id"),
      body: await response.text(),
    },
    latencyMs: Date.now() - started,
  });
}
```

| Option      | Contents                                                                                               |
| ----------- | ------------------------------------------------------------------------------------------------------ |
| `detail`    | Any JSON the host knows about the failure: a status, an error code, a response body                    |
| `latencyMs` | How long the call ran before it failed                                                                 |
| `telemetry` | What the call used before it failed: any `ModelTelemetry` field, any usage. Read "What it costs" first |
| `cause`     | The underlying error, kept as `Error.cause`. Not journaled                                             |

**What is journaled.** The `model.call.completed` event of any thrown call
has `error` and the placeholder telemetry. For a `ModelCallError` it also
has `failure`, holding the `detail`, `latencyMs` and `telemetry` the error
carried ([EVENTS.md](EVENTS.md#modelcallcompleted)). An error that carried
nothing journals `failure: {}`. The constructor checks nothing: a field the
loop cannot journal (a `detail` that is not JSON, a negative `latencyMs`, a
malformed figure in `telemetry`) is left out and named in `failure.invalid`,
and the loop call goes on as for any thrown call. A property of `detail`
whose value is `undefined` is journaled as absent, at any depth, as
`JSON.stringify` would write it, so `requestId: headers.get(...) ?? undefined`
needs no cleaning first.

**What it costs.** What the budget and the telemetry summary charge for a
thrown call depends on what the error said:

| The invoker threw                                                         | The call costs                                                |
| ------------------------------------------------------------------------- | ------------------------------------------------------------- |
| A plain error, or a `ModelCallError` without `telemetry`                  | Nothing                                                       |
| A `ModelCallError` whose telemetry has no `costUsd` and no tokens above 0 | Nothing                                                       |
| A `ModelCallError` whose telemetry has a valid `costUsd`                  | That figure                                                   |
| A `ModelCallError` whose telemetry has tokens above 0 and no `costUsd`    | What `budget.priceModelCall` returns; unpriced without a hook |
| A `ModelCallError` whose cost cannot be read                              | Unknown: the call is unpriced, whatever hook there is         |

- Telemetry with a request ID, a model name or usage that is all zeros says
  nothing about cost, so the call stays free.
- The cost cannot be read when `costUsd` was given and is not a non-negative
  finite number, when `telemetry` is not an object, or when there is no
  `costUsd` and a token count is malformed. The reason is journaled in
  `failure.unpriced`. One bad figure does not discard the rest: the valid
  fields are kept and the bad one is named in `failure.invalid`.
- `priceModelCall` receives the placeholder telemetry overlaid with what the
  error reported.
- Tokens in `failure.telemetry.usage` count toward `budget.maxTokens`.

An unpriced call makes a loop call with `maxCostUsd` return `failed`
([GUARDS.md](GUARDS.md#calls-that-cannot-be-priced)), so an invoker that
reports the usage of a failed call reports its cost too, or the host
supplies `priceModelCall`. The budget is checked before each retry, so
what a failed call reports can end a run of retries
([GUARDS.md](GUARDS.md#when-the-budget-stops-a-loop-call)).

**Recognizing the error.** `isModelCallError(value)` is true for a
`ModelCallError` from any copy of the kernel. Two copies can be installed
side by side, for example when a host and a provider adapter each resolve
their own, and `instanceof` is then false for an error the other copy
built. The class carries a `Symbol.for()` mark that every copy shares, and
the loop checks that mark, so the `failure` is journaled either way. Use
`isModelCallError()` instead of `instanceof` in `modelRetryDelayMs` for the
same reason. The error the hook receives has `detail`, `latencyMs` and
`telemetry` as properties, as the invoker set them, so a retry policy can
read a status code from `error.detail` instead of parsing the message.

### Cancelling a model call

The loop passes its `signal` to `invoke`. What the loop call returns after
an abort during a model call depends on how the invoker reports it:

| The invoker                                  | The loop call returns             |
| -------------------------------------------- | --------------------------------- |
| Returns a reply with `stopReason: "aborted"` | `cancelled`                       |
| Throws (what `fetch` does when aborted)      | `failed`, with the thrown message |

An invoker that throws on abort leaves the host unable to tell a user's
cancel from a provider failure by the outcome's status. This wrapper turns
the throw into a reply:

```ts
import {
  createId,
  nowIso,
  type ModelInvoker,
} from "@sagapranav/harness-kernel";

/** Makes an aborted model call end the loop call `cancelled`. */
export function cancellable(inner: ModelInvoker): ModelInvoker {
  return {
    async invoke(request, signal) {
      try {
        return await inner.invoke(request, signal);
      } catch (error) {
        if (signal?.aborted !== true) throw error;
        // The abort ended the request: report it as a reply, not a failure.
        return {
          message: {
            id: createId("msg"),
            role: "assistant",
            createdAt: nowIso(),
            content: [],
          },
          telemetry: {
            provider: request.config.provider.provider,
            model: request.config.provider.model,
            latencyMs: 0,
            stopReason: "aborted",
            usage: { inputTokens: 0, outputTokens: 0 },
          },
        };
      }
    },
  };
}
```

The reply's message is journaled and stays in the context. A streaming
invoker that had received part of the answer returns that part as the
content. The wrapper above returns no content, which is safe to send later:
the kernel's encoders leave an empty assistant message out of the request
([PROVIDERS.md](PROVIDERS.md#empty-assistant-messages)). An invoker that
encodes by hand does the same.
[Cancelling a loop call](LOOP.md#cancelling-a-loop-call) lists what an abort
does at every other point.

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

The provisional result shows the model the receipt's `content`, marked
`isError: true` ([EVENTS.md](EVENTS.md#actioncompleted) has its shape). The
loop call that journals it returns `checkpointed` and makes no further model
call.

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

## Testing without a provider

The `/testing` subpath has two stand-ins, a scripted model and a fixed
runtime, so a test or an example needs no hand-written
`NormalizedModelResponse`. They are not exported from the package root: a
stand-in model and repeating IDs have no place in a deployed harness, so the
import says where they come from.

```ts
import {
  SessionManager,
  createMemoryStorage,
  runAgentLoop,
  userMessage,
  type ActionExecutor,
} from "@sagapranav/harness-kernel";
import {
  fixedRuntime,
  scriptedModel,
} from "@sagapranav/harness-kernel/testing";

const runtime = fixedRuntime(); // counter IDs and a clock that never moves
const storage = createMemoryStorage(runtime);
const sessions = new SessionManager(storage.journal, storage.sessions, runtime);
const config = {
  id: "test-v1",
  version: 1,
  createdAt: runtime.nowIso(),
  provider: { provider: "example", model: "scripted" },
  tools: [],
};
const model = scriptedModel(
  [{ toolCalls: [{ name: "lookup", input: { id: 7 } }] }, "Found it."],
  { runtime },
);
const actions: ActionExecutor = {
  async execute({ invocationId }) {
    const content = [{ type: "text" as const, text: "row 7" }];
    return { invocationId, status: "succeeded", content };
  },
};

const session = await sessions.create(config);
await storage.journal.append(
  session.id,
  userMessage("Find row 7.", { runtime }),
);
const outcome = await runAgentLoop({
  sessionId: session.id,
  config,
  journal: storage.journal,
  model,
  actions,
  runtime,
});
console.log(outcome, model.seen.length); // { status: "completed", turns: 2 } 2
```

| Helper                            | What it gives                                                                       |
| --------------------------------- | ----------------------------------------------------------------------------------- |
| `scriptedModel(script, options?)` | A `ModelInvoker` that returns the next reply of `script` on each call               |
| `fixedRuntime({ now? })`          | A `RuntimeServices` with IDs `<prefix>_<n>` from one counter and a fixed `nowIso()` |

`script` is a list with one entry per model call, in order, or one function
called for every model call. A script declared on its own is a
`ScriptedReplyInput[]`, a type the `/testing` subpath exports. An entry is
one of:

| Entry               | What the model call returns                                                        |
| ------------------- | ---------------------------------------------------------------------------------- |
| A string            | A text answer: the same as `{ text }`                                              |
| A scripted reply    | A response built from the fields below                                             |
| A complete response | A copy of that `NormalizedModelResponse` (it has `message` and `telemetry`), as is |
| A function          | Whatever `(request, call) => entry` returns; it may be async. `call` counts from 0 |

Every field of a scripted reply is optional:

| Field              | Meaning                                                                        |
| ------------------ | ------------------------------------------------------------------------------ |
| `text`             | A text block, placed before any tool call                                      |
| `toolCalls`        | `{ id?, name, input?, inputParseError? }` each; `id` and `input` have defaults |
| `content`          | The exact content blocks; `text` and `toolCalls` are then ignored              |
| `stopReason`       | Default `tool_use` when the reply has a tool call, otherwise `end`             |
| `usage`, `costUsd` | Reported usage, merged over zero usage; the cost, absent unless given          |
| `latencyMs`        | Default 0                                                                      |
| `metadata`         | The message's `metadata`                                                       |
| `throws`           | Makes the call throw: a string becomes an `Error`, any other value is thrown   |

- A function entry is for a model that reacts to what it is shown. It can
  send stream events before it answers by calling `request.onStream?.(event)`,
  which is how to test `onModelStream`.
- Use a complete response for what a scripted reply cannot say: a
  `servedModel`, a `requestId`, a `providerSnapshot`, blocks with
  `providerMetadata`. Nothing in it is filled in, and no ID is taken from
  the runtime for it.
- A list that is called past its end throws
  `model script exhausted: the script has <n> entries and this is invocation <n + 1>`.
  The loop journals that like any thrown model call, and without a retry
  hook the loop call returns `failed`. A function script never runs out.
- `model.seen` holds the context messages of every call, copied at call
  time, including calls that threw. It keeps every copy for as long as the
  model object lives; pass `recordSeen: false` for a long script whose
  contexts no assertion reads, and `seen` stays empty.
- The telemetry's `provider` and `model` come from the request's config. The
  abort signal is ignored.
- What a reply holds is not validated; what an entry is, is. An entry that
  is not a string, an object or a function throws `TypeError` when the
  model is made, and a function that returns none of them throws it at that
  model call, which the loop journals like any thrown model call.
- `userMessage()` is not a stand-in: it is exported from the package root.
  Pass it `{ runtime }` when a test compares whole journals
  ([EVENTS.md](EVENTS.md#messageappended)).
- `fixedRuntime()` hashes with real SHA-256. Each call returns a new counter,
  so pass one instance to the storage, the `SessionManager`, the loop and
  the helpers of a test. Journals are then the same from run to run as long
  as the tools of a turn finish in the same order. Its IDs repeat across
  instances and processes: use it in tests only. It takes `{ now }` and
  throws `TypeError` for a bare timestamp string and for a key it does not
  have. The default `now` is exported as `FIXED_RUNTIME_NOW`.
