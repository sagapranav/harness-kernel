# Output that was cut off

A model's output can stop before it is finished, because it reached
`maxOutputTokens` or because the provider ended the stream. By default
`runAgentLoop()` stops and leaves the decision to the host. Two loop options
([LOOP.md](LOOP.md#options)) let the loop respond instead. This guide covers
both, the bound a host can put on them, and what the host's `ModelInvoker`
must do for the first one. The output limit, the bound and the wording are
the host's choices ([SCOPE.md](SCOPE.md#what-stays-with-the-host)).

|                      | Cut-off tool call                                                 | Cut-off answer                                      |
| -------------------- | ----------------------------------------------------------------- | --------------------------------------------------- |
| What arrived         | A tool call whose arguments are not valid JSON                    | A reply with no tool call and stop reason `length`  |
| Default              | Protocol error: `failed`, and the message is not journaled        | `checkpointed`, reason `model output limit reached` |
| Option               | `recoverMalformedToolCalls`                                       | `continueAfterOutputLimit`                          |
| With the option      | The call is not run and gets an error result; the other calls run | The loop appends a user message asking for the rest |
| Added to the journal | The message as it arrived, and a tool result per malformed call   | One user message, the continue message              |
| At `maxConsecutive`  | `limited`, `kind: "malformed_tool_calls"`                         | `limited`, `kind: "output_limit"`                   |

```ts
// Fragment: assumes `options` (the five required options). `model` must encode
// with `malformedToolCalls: "encode"`, shown below.
const outcome = await runAgentLoop({
  ...options,
  recoverMalformedToolCalls: { maxConsecutive: 3 },
  continueAfterOutputLimit: {
    maxConsecutive: 2,
    message: "You were cut off. Continue from the exact point you stopped.",
  },
});
if (outcome.status === "limited" && outcome.kind === "output_limit") {
  // The model was cut off three times in a row. Raise maxOutputTokens or stop.
}
```

## Cut-off tool calls

The kernel's normalizers keep what arrived of a cut-off call: the block's
`input` is `{ raw: "<the unparsed text>" }` and its `inputParseError` is the
parser's message. With `recoverMalformedToolCalls`:

- `model.call.completed` is an ordinary completion with the reply's real
  telemetry, and the assistant message is journaled as it arrived.
- The malformed call is not shown to the gate and is not run. It has no
  `action.started` and does not count toward `budget.maxActions`.
- It gets this tool result, with `isError: true`, so every call of the turn
  is answered:

  ```text
  Tool "<name>" was not run: its arguments were incomplete or not valid JSON
  (<inputParseError>). The model output stopped with reason "<stopReason>".
  Send the call again with complete arguments. If the output limit cut it off,
  do the work in smaller steps.
  ```

- The other calls of the turn are authorized and run as usual. A cut-off
  falls at the end of the output, so the usual shape is complete calls
  followed by one incomplete call, and the model has to resend only that one.
- The results of the turn are appended in the order the model issued the
  calls, the malformed call's among them. The one exception is a turn that
  ends early ([below](#when-a-turn-with-a-malformed-call-ends-early)).

The result message's `metadata` is
`{ status: "malformed_call", parseError, stopReason }`
([EVENTS.md](EVENTS.md#message-metadata-the-loop-writes)).

`<stopReason>` is the reply's `telemetry.stopReason` as the normalizer
reported it: `length`, `unknown` for a stream that ended without a finish
reason, or `tool_use` from `fromOpenAIResponse()`, which reports that for any
reply containing a function call. The sentence is left out when the journal
records no stop reason. Only `inputParseError` is tolerated: duplicate tool
call IDs and other protocol errors fail the loop call as they do without the
option. A turn with a malformed call never completes a run under
`completeOnReceipt`.

### Wording the result yourself

The default text cannot name your tools or give advice that fits them.
`message` replaces it: a fixed string, or a function that writes the text of
each malformed call's result:

```ts
// Fragment: assumes `options` (the five required options).
const outcome = await runAgentLoop({
  ...options,
  recoverMalformedToolCalls: {
    maxConsecutive: 2,
    message: ({ call, parseError, stopReason }) =>
      `${call.name} was not run: its arguments were cut off (${parseError}, ` +
      `stop reason ${stopReason ?? "not recorded"}). ` +
      `Write files in parts of at most 200 lines.`,
  },
});
```

A string is used for every malformed call. A function is called once for
each malformed call, live and during repair, before any call of that turn is
shown to the gate or run. It receives `{ call, parseError, stopReason }`: a
copy of the journaled `tool_call` block, its `inputParseError`, and the
reply's stop reason (`null` when the journal records none). It returns the
text synchronously. Only the text changes; the result is an error result
with the same `metadata`.

| The `message` value                                        | What happens                                                               |
| ---------------------------------------------------------- | -------------------------------------------------------------------------- |
| Is neither a non-empty string nor a function               | `TypeError` before anything is appended                                    |
| Is a function that throws                                  | The loop call returns `failed`; `error` names the call and the thrown text |
| Is a function that returns anything but a non-empty string | The loop call returns `failed`; `error` names the call                     |

The `TypeError` reads
`recoverMalformedToolCalls.message must be a non-empty string or a function`.
The two `failed` errors read
`recoverMalformedToolCalls.message failed for tool call <id> (<name>): <error>`
and
`recoverMalformedToolCalls.message returned an invalid text for tool call <id> (<name>): it must be a non-empty string`.
In both cases no call of the turn has been shown to the gate or run. Before
the loop call returns, every malformed call of the turn gets its result in
the default text, so none is left unanswered. The function is not asked
about that turn again; the next loop call gates and runs the turn's other
calls.

### When a turn with a malformed call ends early

Three things can end a loop call after the assistant message is journaled
and before the turn's results are: an `authorizeAction` hook that throws, a
`message` function that fails, and an abort that arrives while repair is
settling a turn a crash left. In each case the loop first appends the error
result of every malformed call of the turn. Those results then come before
the results of the turn's other calls, whatever the order the model issued
them in, and the other calls are left for the next loop call. One case
writes nothing: a loop call that is already aborted when it reaches the
turn calls no host function ([LOOP.md](LOOP.md#resuming)), so when `message`
is a function the results are not worded and the malformed calls wait for
the next loop call.

A malformed call is never run, with or without the option. A loop call
without `recoverMalformedToolCalls` that finds a never-started call with
`inputParseError` and no result ends
`{ status: "failed", turns: 0, error: "tool call <id> has invalid JSON arguments: <parse error>" }`.
It does so before the gate is asked and before any call of the turn runs,
and every loop call does the same until one with the option answers the
call. So keep the option set on every later loop call of a session that
uses it. Answering the malformed calls before returning, as above, leaves
nothing for such a loop call to stop at.

### Sending the malformed call back to the provider

The next request contains the assistant message with the malformed call. The
kernel's encoders reject such a call unless told otherwise, so the invoker
passes the encoder option:

```ts
// Fragment: assumes `request` from ModelInvoker.invoke.
const messages = toOpenAIChatInput(request.context.messages, {
  malformedToolCalls: "encode",
});
```

The call is sent with the `input` it was journaled with, so the provider
receives a well-formed call and the model sees what it sent and the error
that answered it. Without the encoder option the encoder throws
`ProviderEncodingError`, the model call fails, and the loop call returns
`failed` ([PROVIDERS.md](PROVIDERS.md)).

`"encode"` sends the whole unparsed text, as `{ raw }`, on every later
request for as long as the message is in the context. A call that was cut
off after thousands of tokens of arguments costs those tokens again on each
turn, and the encoders do not shorten it. To send less, rewrite the call's
`input` in the messages you pass to the encoder and leave the journal as it
is:

```ts
// Fragment: assumes `request` from ModelInvoker.invoke.
const shortened = request.context.messages.map((message) => ({
  ...message,
  content: message.content.map((block) =>
    block.type === "tool_call" && block.inputParseError !== undefined
      ? { ...block, input: {} }
      : block,
  ),
}));
const messages = toOpenAIChatInput(shortened, { malformedToolCalls: "encode" });
```

The loop acts on `inputParseError` and nothing else.
`fromOpenAIResponse()` and `fromOpenAIChatCompletion()` set it;
`fromAnthropicMessage()` does not, because that API returns tool input as an
object. An adapter that can tell a call was truncated sets the field itself.

## Cut-off answers

With `continueAfterOutputLimit`, the continue message's text is the `message`
option, or by default
`Your previous message reached the output limit and was cut off. Continue exactly where it stopped.`
The continue message's `metadata` is
`{ status: "output_limit_continuation", continuesMessageId }`, naming the
cut-off assistant message. The model's continuation is a new assistant
message. The loop does not join the pieces; stitching them for display is
the host's.

`message` takes the same two forms here: a non-empty string, or a function
that returns one. The function receives `{ message, consecutive }`: a copy
of the cut-off assistant message, and the number of cut-off turns in a row
counting this one (1 for the first), which is the count `maxConsecutive`
bounds.

```ts
// Fragment: assumes `options` (the five required options).
const outcome = await runAgentLoop({
  ...options,
  continueAfterOutputLimit: {
    maxConsecutive: 3,
    message: ({ consecutive }) =>
      consecutive === 1
        ? "You were cut off. Continue from the exact point you stopped."
        : "Cut off again. Finish in fewer words.",
  },
});
```

A function that throws ends the loop call `failed` with
`continueAfterOutputLimit.message failed: <error>`; one that returns
anything but a non-empty string ends it with
`continueAfterOutputLimit.message returned an invalid text: it must be a non-empty string`.
Nothing is appended in either case, and the next loop call under the option
asks the function again.

Only a `length` stop with no tool call is continued. `pause`, `unknown` and
`tool_use` without a call return `checkpointed`, as in the
[stop-reason table](MODEL-AND-TOOLS.md#stop-reasons). If the cut-off
message is empty (the limit was spent before any text), the loop continues
it like any other, and the encoders leave the empty assistant message out of
the next request ([PROVIDERS.md](PROVIDERS.md#empty-assistant-messages)).

## The bound on cut-off turns

A model that is cut off once is often cut off again, and each such turn
costs a full output allowance. Neither option has a bound of its own. Set to
`true`, or to an object without `maxConsecutive`, it answers every cut-off
turn, however many come in a row. Without `maxConsecutive` and without a
`budget`, a model that is cut off the same way every time is asked again
until the host cancels. The bound and the budget are the host's backstops:

```ts
// Fragment: assumes `options` (the five required options).
const outcome = await runAgentLoop({
  ...options,
  recoverMalformedToolCalls: { maxConsecutive: 3 },
  continueAfterOutputLimit: { maxConsecutive: 3 },
  budget: { maxCostUsd: 5, scope: "run" },
});
if (outcome.status === "limited") {
  // `kind` is "malformed_tool_calls" or "output_limit" for the bound,
  // and "cost" for the budget.
}
```

- A **cut-off turn** is a turn the loop answered instead of accepting: one
  with a malformed tool call, or a cut-off answer that the loop followed with
  its continue message. A cut-off answer that returned `checkpointed`, as it
  does without `continueAfterOutputLimit`, is not one.
- The **streak** is the number of cut-off turns in a row at the end of the
  journal. Any other model turn ends it. A user message, mail, a checkpoint,
  a turn limit, or a failed or cancelled loop call between two cut-off turns
  does not.
- `maxConsecutive` is how many cut-off turns in a row the loop answers. When
  one more arrives, the loop journals it and its results and returns
  `{ status: "limited", limit: maxConsecutive, kind }`. The outcome is the
  only record of the stop.
- With `maxConsecutive: 3`, three cut-off turns each get another model call,
  and a fourth ends the loop call. `0` never retries, which suits a host
  that wants to write its own instruction to the model before calling again.
- Calling the loop again after that `limited` outcome starts a new streak
  with the full allowance. That call is the host's decision to allow another
  round, for example under a config with a larger `maxOutputTokens`.

The streak is counted from the journal, so a host that runs the loop in
slices (`maxTurns: 2` at a time, or one checkpoint after another) gets one
allowance across the slices, and a crash in the middle changes nothing.

The two options share one streak: it counts the cut-off turns of both kinds.
Each option's `maxConsecutive` applies to turns of its own kind only. A
model that alternates between a cut-off call and a cut-off answer therefore
reaches a bound too, at the next turn of a kind that has one. When only one
option sets a bound, a turn of that kind ends the loop call once that many
cut-off turns of either kind came directly before it, and a turn of the
other kind is always answered.

`maxTurns` and `budget` apply as usual when they are set: a cut-off turn is
a turn, and its model call is counted and priced like any other. The model
is told of none of these limits
([GUARDS.md](GUARDS.md#the-model-does-not-see-the-limits)).

An invalid option throws `TypeError` before anything is appended: a
`maxConsecutive` that is not a non-negative integer, a `message` that is
neither a non-empty string nor a function
(`<option>.message must be a non-empty string or a function`), or a key the
option does not have (`<option>.<key> is not an option`).
