# Output that was cut off

A model's output can stop before it is finished, because it reached
`maxOutputTokens` or because the provider ended the stream. Two options let
the loop respond instead of stopping:

|                      | Cut-off tool call                                                 | Cut-off answer                                      |
| -------------------- | ----------------------------------------------------------------- | --------------------------------------------------- |
| What arrived         | A tool call whose arguments are not valid JSON                    | A reply with no tool call and stop reason `length`  |
| Default              | Protocol error: `failed`, and the message is not journaled        | `checkpointed`, reason `model output limit reached` |
| Option               | `recoverMalformedToolCalls`                                       | `continueAfterOutputLimit`                          |
| With the option      | The call is not run and gets an error result; the other calls run | The loop appends a user message asking for the rest |
| Added to the journal | The message as it arrived, and a tool result per malformed call   | One user message, the continue message              |
| At the bound         | `limited`, `kind: "malformed_tool_calls"`                         | `limited`, `kind: "output_limit"`                   |

```ts
// Fragment: assumes `options` (the five required options). `model` must encode
// with `malformedToolCalls: "encode"`, shown below.
const outcome = await runAgentLoop({
  ...options,
  recoverMalformedToolCalls: true, // the same as { maxConsecutive: 3 }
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

`<stopReason>` is the reply's `telemetry.stopReason` as the normalizer
reported it: `length`, `unknown` for a stream that ended without a finish
reason, or `tool_use` from `fromOpenAIResponse()`, which reports that for any
reply containing a function call. The sentence is left out when the journal
records no stop reason. Only `inputParseError` is tolerated: duplicate tool
call IDs and other protocol errors fail the loop call as they do without the
option. A turn with a malformed call never completes a run under
`completeOnReceipt`.

The next request contains the assistant message with the malformed call. The
kernel's encoders reject such a call unless told otherwise, so the invoker
passes the encoder option:

```ts
// Fragment: inside your ModelInvoker.
const messages = toOpenAIChatInput(request.context.messages, {
  malformedToolCalls: "encode",
});
```

The call is sent with the `input` it was journaled with, so the provider
receives a well-formed call and the model sees what it sent and the error
that answered it. Without the encoder option the encoder throws
`ProviderEncodingError`, the model call fails, and the loop call returns
`failed` ([PROVIDERS.md](PROVIDERS.md)).

Keep the option set for the life of a session that uses it. The option is
what makes the loop treat a journaled `inputParseError` as "do not run": a
loop call without it runs a malformed call that has no result yet, with
`input: { raw }`. The loop acts on `inputParseError` and nothing else.
`fromOpenAIResponse()` and `fromOpenAIChatCompletion()` set it;
`fromAnthropicMessage()` does not, because that API returns tool input as an
object. An adapter that can tell a call was truncated sets the field itself.

## Cut-off answers

With `continueAfterOutputLimit`, the continue message's text is the `message`
option, or by default
`Your previous message reached the output limit and was cut off. Continue exactly where it stopped.`
Its `metadata` is `{ status: "output_limit_continuation", continuesMessageId }`,
naming the cut-off assistant message. The model's continuation is a new
assistant message. The loop does not join the pieces; stitching them for
display is the host's.

Only a `length` stop with no tool call is continued. `pause`, `unknown` and
`tool_use` without a call return `checkpointed`, as in the
[stop-reason table](MODEL-AND-TOOLS.md#stop-reasons). If the cut-off message is empty (the
limit was spent before any text), the loop continues it like any other, but
an encoder may refuse the empty assistant message, which fails the loop call.

## The bound on cut-off turns

A model that is cut off once is often cut off again, and each such turn
costs a full output allowance. `maxConsecutive` bounds that.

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
- The default is 3: three cut-off turns each get another model call, and a
  fourth ends the loop call. `0` never retries, which suits a host that
  wants to write its own instruction to the model before calling again.
- Calling the loop again after that `limited` outcome starts a new streak
  with the full allowance. That call is the host's decision to allow another
  round, for example under a config with a larger `maxOutputTokens`.

The streak is counted from the journal, so a host that runs the loop in
slices (`maxTurns: 2` at a time, or one checkpoint after another) gets one
allowance across the slices, and a crash in the middle changes nothing. Both
options count the same streak and each applies its own `maxConsecutive`, so a
model that alternates between a cut-off call and a cut-off answer reaches a
bound too. `maxTurns` and `budget` apply as usual: a cut-off turn is a turn,
and its model call is counted and priced like any other.

## What stays with the host

- The output limit itself (`maxOutputTokens` in the config) and whether to
  raise it after a `limited` outcome.
- How many cut-off turns in a row are acceptable (`maxConsecutive`).
- The wording of the continue message, when the default does not suit the
  model.
