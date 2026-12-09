# Providers

The kernel stores messages in one format of its own, `CanonicalMessage`.
Converters translate each provider's JSON into that format and back. Whatever a
provider sends that the format has no field for is kept as a `provider` block,
not dropped.

A canonical message is a role (`system`, `user`, `assistant` or `tool`) and a
list of content blocks. A block is one of `text`, `image`, `file`,
`tool_call`, `tool_result`, `reasoning` or `provider`.

The kernel never sends a request to a model. You write the `ModelInvoker`
([Writing a model invoker](MODEL-AND-TOOLS.md#writing-a-model-invoker) has its contract),
and two kinds of converter do the translation on either side of your HTTP call:

- An **encoder** turns the canonical messages of the
  [context](CONCEPTS.md#glossary) into one provider's request shape.
- A **normalizer** turns one provider's response JSON into a
  `NormalizedModelResponse`: a canonical assistant message plus telemetry.

The converters are pure functions over JSON. They need no vendor SDK and make
no network calls. The HTTP call, credentials, retries and prices are the
host's ([SCOPE.md](SCOPE.md#what-stays-with-the-host)).

## What ships for each provider

|                                      | OpenAI Responses       | Chat Completions                          | Anthropic Messages       |
| ------------------------------------ | ---------------------- | ----------------------------------------- | ------------------------ |
| Normalizer                           | `fromOpenAIResponse()` | `fromOpenAIChatCompletion()`              | `fromAnthropicMessage()` |
| `telemetry.provider`                 | `openai`               | `openai-chat`                             | `anthropic`              |
| Message encoder                      | `toOpenAIInput()`      | `toOpenAIChatInput()`                     | `toAnthropicInput()`     |
| Tools encoder                        | none                   | `toOpenAIChatTools()`                     | `toAnthropicTools()`     |
| Stream accumulator                   | none                   | `createChatCompletionStreamAccumulator()` | none                     |
| Cache hints (`cache` option)         | throws `TypeError`     | yes                                       | yes                      |
| Image in a user message              | `input_image` part     | `image_url` part                          | `image` block            |
| Image in a tool result               | throws                 | throws, or `toolResultImages: "relay"`    | inside the `tool_result` |
| `imageDetail` option                 | applied                | applied                                   | ignored                  |
| Sets `telemetry.costUsd`             | no                     | from `usage.cost`                         | no                       |
| Sets `telemetry.upstreamProvider`    | no                     | from the response's top-level `provider`  | no                       |
| Marks unparsable tool-call arguments | yes                    | yes                                       | no                       |

The Chat Completions column covers OpenAI's endpoint, OpenRouter, and other
endpoints that use the same request and response JSON. Where the table says
"none", you write that part yourself.

`costUsd` is set only when the response reports a cost, which OpenRouter does.
For every other call you supply the price ([TELEMETRY.md](TELEMETRY.md#cost)).

## A model invoker for an OpenAI-compatible endpoint

The two invokers below are complete and compile as shown. They are examples
that your host owns: they have no retry logic, no timeout and no rate-limit
handling. On a response that is not 2xx they throw a `ModelCallError` whose
`detail` holds the status, the provider's request ID and the response body,
so the journal records what the provider said and a `modelRetryDelayMs` hook
can decide on the status. What the loop does when an invoker throws is in
[When the invoker throws](MODEL-AND-TOOLS.md#when-the-invoker-throws).

This one works against OpenAI Chat Completions, OpenRouter, and compatible
endpoints. It streams when the loop was given `onModelStream`, and otherwise
makes a plain request.

```ts
import {
  ModelCallError,
  createChatCompletionStreamAccumulator,
  fromOpenAIChatCompletion,
  sseJsonEvents,
  toOpenAIChatInput,
  toOpenAIChatTools,
  type ModelInvoker,
} from "@sagapranav/harness-kernel";

export function chatCompletionsInvoker(apiKey: string): ModelInvoker {
  return {
    async invoke(request, signal) {
      const { config } = request;
      const stream = request.onStream !== undefined;
      const started = Date.now();
      const response = await fetch(
        config.provider.endpoint ??
          "https://api.openai.com/v1/chat/completions",
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${apiKey}`,
            "Content-Type": "application/json",
          },
          ...(signal === undefined ? {} : { signal }),
          body: JSON.stringify({
            model: config.provider.model,
            messages: [
              // The system prompt is not in request.context.messages.
              ...(config.systemPrompt === undefined
                ? []
                : [{ role: "system", content: config.systemPrompt }]),
              ...toOpenAIChatInput(request.context.messages),
            ],
            ...(config.tools.length === 0
              ? {}
              : { tools: toOpenAIChatTools(config.tools) }),
            ...(config.maxOutputTokens === undefined
              ? {}
              : { max_tokens: config.maxOutputTokens }),
            ...(config.temperature === undefined
              ? {}
              : { temperature: config.temperature }),
            ...(stream
              ? { stream: true, stream_options: { include_usage: true } }
              : {}),
          }),
        },
      );
      if (!response.ok || response.body === null) {
        throw new ModelCallError(
          `chat completions answered ${response.status}`,
          {
            detail: {
              status: response.status,
              requestId: response.headers.get("x-request-id"),
              body: await response.text(),
            },
            latencyMs: Date.now() - started,
          },
        );
      }
      let raw: unknown;
      if (stream) {
        const accumulator = createChatCompletionStreamAccumulator();
        for await (const chunk of sseJsonEvents(response.body)) {
          for (const event of accumulator.push(chunk)) {
            request.onStream?.(event);
          }
        }
        raw = accumulator.response();
      } else {
        raw = await response.json();
      }
      return fromOpenAIChatCompletion(raw, {
        model: config.provider.model,
        latencyMs: Date.now() - started,
      });
    },
  };
}
```

Three things to notice:

- **System prompt.** It comes from `config.systemPrompt` and goes in as the
  first message, with the role `system`.
- **Tools.** `toOpenAIChatTools()` turns each `ToolDefinition` into
  `{ type: "function", function: { name, description, parameters } }`.
- **Normalization.** The streamed and the plain response end in the same JSON
  shape, so one normalizer call covers both. `model` is the model you asked
  for; the normalizer records the model the provider reports as
  `telemetry.servedModel`.

OpenAI's reasoning models take `max_completion_tokens` in place of
`max_tokens`. [`examples/openrouter-streaming.ts`](../examples/openrouter-streaming.ts)
runs this composition against the live OpenRouter API.

### Testing an invoker with a fake provider

`scriptedModel()` replaces the invoker
([Testing without a provider](MODEL-AND-TOOLS.md#testing-without-a-provider)).
To test the invoker itself, call it with a `ModelRequest` written by hand
and a `fetch` that answers with a prepared body. The wire samples below are
short illustrations of the Chat Completions format as its documentation
describes it, not captured traffic.

```ts
import type {
  ModelInvoker,
  ModelRequest,
  ModelStreamEvent,
} from "@sagapranav/harness-kernel";

// One complete response, and the same answer as three stream chunks.
const cannedResponse = {
  id: "chatcmpl-1",
  model: "gpt-test",
  choices: [
    {
      index: 0,
      finish_reason: "stop",
      message: { role: "assistant", content: "Hello." },
    },
  ],
  usage: { prompt_tokens: 9, completion_tokens: 2 },
};
const chunk = (fields: object) => ({
  id: "chatcmpl-2",
  model: "gpt-test",
  ...fields,
});
const cannedChunks = [
  chunk({
    choices: [{ index: 0, delta: { role: "assistant", content: "Hel" } }],
  }),
  chunk({
    choices: [{ index: 0, delta: { content: "lo." }, finish_reason: "stop" }],
  }),
  chunk({ choices: [], usage: { prompt_tokens: 9, completion_tokens: 2 } }),
];

/** A `fetch` that records each request body and answers from the samples. */
function fakeFetch(seen: Array<Record<string, unknown>>): typeof fetch {
  return async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    seen.push(body);
    if (body.stream !== true) return Response.json(cannedResponse);
    const lines = cannedChunks.map(
      (item) => `data: ${JSON.stringify(item)}\n\n`,
    );
    return new Response(`${lines.join("")}data: [DONE]\n\n`, {
      headers: { "Content-Type": "text/event-stream" },
    });
  };
}

/** A request as the loop builds it, written by hand. */
function requestFor(
  text: string,
  onStream?: (event: ModelStreamEvent) => void,
): ModelRequest {
  const createdAt = "2026-01-01T00:00:00.000Z";
  return {
    sessionId: "session-test",
    turnId: "turn-1",
    config: {
      id: "test-v1",
      version: 1,
      createdAt,
      provider: { provider: "openai", model: "gpt-test" },
      systemPrompt: "Be brief.",
      tools: [],
    },
    context: {
      sessionId: "session-test",
      messages: [
        {
          id: "msg-1",
          role: "user",
          content: [{ type: "text", text }],
          createdAt,
        },
      ],
      rawThroughEventId: null,
      rawThroughSequence: 0,
      compactionEventId: null,
      evidenceRefs: [],
    },
    ...(onStream === undefined ? {} : { onStream }),
  };
}

/** Calls an invoker once plainly and once streaming, with `fetch` replaced. */
export async function checkInvoker(invoker: ModelInvoker) {
  const seen: Array<Record<string, unknown>> = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = fakeFetch(seen);
  try {
    const plain = await invoker.invoke(requestFor("Say hello."));
    const events: ModelStreamEvent[] = [];
    const streamed = await invoker.invoke(
      requestFor("Say hello.", (event) => events.push(event)),
    );
    return { seen, plain, streamed, events };
  } finally {
    globalThis.fetch = realFetch;
  }
}
```

`checkInvoker(chatCompletionsInvoker("test-key"))` returns these, which a
test asserts on:

| Field      | Value with the samples above                                                          |
| ---------- | ------------------------------------------------------------------------------------- |
| `seen`     | The two request bodies. Both start with the `system` message; the second has `stream` |
| `plain`    | Content `[{ type: "text", text: "Hello." }]`, `stopReason: "end"`, 9 and 2 tokens     |
| `streamed` | The same content, stop reason and usage, built from the three chunks                  |
| `events`   | `text_delta` "Hel", `text_delta` "lo.", then `stream_completed` with `finishReason`   |

For a tool call, give the sample message a `tool_calls` entry
(`{ id, type: "function", function: { name, arguments } }`, with `arguments`
a JSON string) and `finish_reason: "tool_calls"`. The same shape of test
fits the Anthropic invoker below, with a sample in the Messages format.

## A model invoker for Anthropic

```ts
import {
  ModelCallError,
  fromAnthropicMessage,
  toAnthropicInput,
  toAnthropicTools,
  type ModelInvoker,
} from "@sagapranav/harness-kernel";

export function anthropicInvoker(apiKey: string): ModelInvoker {
  return {
    async invoke(request, signal) {
      const { config } = request;
      // The API requires max_tokens. It is the host's choice: no default here.
      const maxTokens = config.maxOutputTokens;
      if (maxTokens === undefined) {
        throw new Error(
          `config ${config.id} has no maxOutputTokens, which the Anthropic API requires`,
        );
      }
      const input = toAnthropicInput(request.context.messages);
      // The system prompt is a top-level field, never a message.
      const system = [config.systemPrompt, input.system]
        .filter((part) => part !== undefined && part !== "")
        .join("\n\n");
      const started = Date.now();
      const response = await fetch(
        config.provider.endpoint ?? "https://api.anthropic.com/v1/messages",
        {
          method: "POST",
          headers: {
            "x-api-key": apiKey,
            "anthropic-version": "2026-10-21",
            "Content-Type": "application/json",
          },
          ...(signal === undefined ? {} : { signal }),
          body: JSON.stringify({
            model: config.provider.model,
            max_tokens: maxTokens,
            ...(system === "" ? {} : { system }),
            messages: input.messages,
            ...(config.tools.length === 0
              ? {}
              : { tools: toAnthropicTools(config.tools) }),
          }),
        },
      );
      if (!response.ok) {
        throw new ModelCallError(`anthropic answered ${response.status}`, {
          detail: {
            status: response.status,
            requestId: response.headers.get("request-id"),
            body: await response.text(),
          },
          latencyMs: Date.now() - started,
        });
      }
      return fromAnthropicMessage(await response.json(), {
        model: config.provider.model,
        latencyMs: Date.now() - started,
      });
    },
  };
}
```

- **System prompt.** Anthropic takes it in the top-level `system` field.
  `toAnthropicInput()` returns `{ system, messages }`, where `system` holds
  any system-role messages found in the context. The invoker joins
  `config.systemPrompt` with it.
- **Tools.** `toAnthropicTools()` turns each `ToolDefinition` into
  `{ name, description, input_schema }`.
- **Required and rejected fields.** The API requires `max_tokens`. The
  example takes it from `config.maxOutputTokens` and throws when the config
  sets none, which ends the loop call `failed` with that message. The kernel
  sets no output limit, so this value is the host's choice. A value too
  small for the model cuts answers off, and reasoning counts toward it
  ([CUTOFF.md](CUTOFF.md)). API version `2026-10-21` rejects `temperature`,
  so the example does not send `config.temperature`.
- **Streaming.** The kernel has no accumulator for Anthropic's stream. To
  stream, accumulate the final message yourself (or with the vendor SDK),
  forward deltas to `request.onStream`, and pass the final message JSON to
  `fromAnthropicMessage()`.

To place prompt-cache breakpoints, the system prompt has to reach the encoder
as a system-role message instead of being joined afterwards. That variant is
in [CACHING.md](CACHING.md#anthropic).

## Normalization

Every normalizer takes the provider's response as a plain JSON object, plus
options. It returns the canonical assistant message, a `telemetry` record
(stop reason, token usage, requested and served model, request ID, latency),
and a snapshot of the exact response.

| Option                     | Default   | Effect                                                                    |
| -------------------------- | --------- | ------------------------------------------------------------------------- |
| `model`                    | required  | The model you requested. Recorded as `telemetry.model`                    |
| `latencyMs`                | absent    | Recorded as `telemetry.latencyMs`. You measure it                         |
| `requestId`                | from `id` | Overrides the response's own `id` as `telemetry.requestId`                |
| `preserveUnknownBlocks`    | `true`    | Keep content the format has no field for as `provider` blocks             |
| `preserveProviderMetadata` | `true`    | Keep each recognized block's original JSON in `providerMetadata.raw`      |
| `rawArtifact`              | absent    | An `ArtifactRef` to the response you stored; replaces the inline snapshot |
| `preserveRawResponse`      | `true`    | `false` keeps no snapshot, for when another layer stores the response     |

`preserveProviderMetadata: false` drops each block's `providerMetadata.raw`
and nothing else: the canonical fields stay, a `provider` block keeps its
raw JSON, and `telemetry.providerMetadata` and the snapshot are unaffected.
It has one consequence that is easy to miss: reasoning that
`fromAnthropicMessage()` or `fromOpenAIResponse()` normalized with the
option off cannot be sent back to its provider. The `reasoning_details` of
a Chat Completions reply are kept in `details` and are not affected
([Reasoning](#reasoning)).
With `rawArtifact`, the snapshot is `{ provider, rawArtifact }` with no
inline copy, whatever `preserveRawResponse` says.

The input must be plain JSON. A vendor SDK object that is a class instance, or
a value such as a `Date`, is rejected with `TypeError`: convert it to its JSON
form first.

Each provider's stop reason maps to one `ModelStopReason`. What the loop does
with each is in [Stop reasons](MODEL-AND-TOOLS.md#stop-reasons).

| Provider value                                            | `stopReason`     |
| --------------------------------------------------------- | ---------------- |
| `stop`, `end_turn`, `stop_sequence`, `completed`          | `end`            |
| `tool_calls`, `tool_use`                                  | `tool_use`       |
| `length`, `max_tokens`, `max_output_tokens`, `incomplete` | `length`         |
| `model_context_window_exceeded`                           | `length`         |
| `content_filter`, `refusal`                               | `content_filter` |
| `pause_turn`                                              | `pause`          |
| `cancelled`                                               | `aborted`        |
| `failed`, `error`                                         | `error`          |
| anything else                                             | `unknown`        |

`fromOpenAIChatCompletion()` also reads what OpenAI-compatible endpoints add
to the Chat Completions shape:

- Reasoning text in `reasoning` or `reasoning_content`, and the
  `reasoning_details` array.
- `usage.cost`, recorded as `telemetry.costUsd`. `usage.cost_details` is
  recorded unchanged as `telemetry.providerMetadata.costDetails` and is never
  added to `costUsd`.
- The top-level `provider` string, recorded as `telemetry.upstreamProvider`:
  the upstream that served the call, for example `"Anthropic"`. An absent
  field means "not reported".

`telemetry.provider` is `openai-chat` for such a call whatever the upstream,
because that name tells the kernel how the provider counts cached input
tokens ([CACHING.md](CACHING.md)). OpenRouter documents `cost` as the total
charged to your account and `cost_details.upstream_inference_cost` as what the
upstream charged
([usage accounting](https://openrouter.ai/docs/guides/guides/usage-accounting)).
Which of the two counts as your spend is your decision.

### Tool calls whose arguments did not parse

A response cut off inside a tool call carries arguments that are not valid
JSON. `fromOpenAIResponse()` and `fromOpenAIChatCompletion()` keep such a
call: its `input` is `{ raw: "<the unparsed text>" }` and its
`inputParseError` holds the parser's message. `fromAnthropicMessage()` never
sets `inputParseError`, because the Messages API returns tool input as an
object, not as a string to parse. What the loop does with a marked call is in
[Cut-off tool calls](CUTOFF.md#cut-off-tool-calls).

## Encoding

Each encoder takes the context's canonical messages and returns the provider's
message list.

| Encoder               | Output                                                                              |
| --------------------- | ----------------------------------------------------------------------------------- |
| `toOpenAIInput()`     | Responses API input items: messages, function calls, reasoning items, call outputs  |
| `toOpenAIChatInput()` | Chat Completions `messages`; each tool result is its own `role: "tool"` message     |
| `toAnthropicInput()`  | `{ system?, messages }`; tool results become `tool_result` blocks in a user message |

The loop journals one tool-role message per tool result. Anthropic expects
every result that answers one assistant turn in a single user message, so
`toAnthropicInput()` merges consecutive tool-role messages into one user
message and keeps the results in order.

### Empty assistant messages

A journal can hold an assistant message with nothing to send: a model call
that was aborted before any output, a reply that ended with none, a message
whose blocks are all empty text, or a message whose only content is
reasoning the target provider does not take back. Providers reject an empty
assistant message, so the encoders leave it out of the request. Such a
message has no tool call, so no tool result depends on it. The journal and
the context keep the message.

| Encoder               | Leaves out an assistant message that                                                             |
| --------------------- | ------------------------------------------------------------------------------------------------ |
| `toAnthropicInput()`  | Has no blocks, only empty text, or only reasoning it cannot send back                            |
| `toOpenAIInput()`     | Has no blocks, only empty text, or only reasoning it cannot send back                            |
| `toOpenAIChatInput()` | Has no blocks or only empty text. One with blocks and no text block is sent with `content: null` |

An empty text block beside other blocks does not get a message left out.
When every message is left out, the result holds no messages and nothing is
thrown: `toAnthropicInput()` returns `messages: []` beside its `system`, and
the two OpenAI encoders return an empty list.

This rule leaves out assistant messages only. A user message with no blocks
is the host's to fix: `toAnthropicInput()` throws
`Anthropic messages cannot be empty` for it, `toOpenAIChatInput()` sends it
with `content: ""`, and `toOpenAIInput()` produces no item for it.

An encoder you write yourself has to do the same: skip an assistant message
that encodes to nothing. A loop call that was cancelled during a model call
leaves one in the context, and the next request fails at the provider if it
is sent.

### The encoders fail loudly

An encoder that meets a block the target provider cannot express throws
`ProviderEncodingError`, which names the provider and the block type. The
cases are:

- an `image` block whose bytes were not resolved, or one in a place the
  provider does not take images;
- any `file` block;
- a `provider` block that came from a different provider;
- a tool call marked with `inputParseError`.

Two options, accepted by all three encoders, change this:

| Option               | Values                            | Effect of the non-default value                                   |
| -------------------- | --------------------------------- | ----------------------------------------------------------------- |
| `unencodable`        | `"throw"` (default), `"describe"` | Replaces the block with a text placeholder that names it          |
| `malformedToolCalls` | `"throw"` (default), `"encode"`   | Sends a call marked with `inputParseError`, with its stored input |

With `unencodable: "describe"` the placeholder names the block type and any
artifact it referred to:

```text
[unencodable image block: sha256:9f2c…]
```

The model reads the placeholder, so the request states what was left out. Use
it to keep encoding a journal that holds another provider's `provider`
blocks after switching providers, or when a tool result holds an image you
chose not to resolve. Errors in the structure of the
messages (an invalid canonical message, a block on a role that cannot hold it)
throw under either setting.

With `malformedToolCalls: "encode"` the OpenAI encoders send
`arguments: JSON.stringify(input)` and `toAnthropicInput()` sends `input` as
journaled. `inputParseError` is not sent. The option exists for the loop's
`recoverMalformedToolCalls`, which answers the call with an error tool result;
the encoder does not check that the result is there, the provider does. The
stored input is the whole unparsed text;
[CUTOFF.md](CUTOFF.md#sending-the-malformed-call-back-to-the-provider) says
what that costs and how to send less.

The rule has one exception, and it is a rule of its own: **an encoder
never throws for reasoning and never replaces it with a placeholder.** A
`reasoning` block the target provider can take back is sent; any other is
left out of the request, under either `unencodable` setting. Reasoning is
the model's own working, not content the next request must carry, and a
placeholder in its place would break the provider's rules for the turn. The
journal keeps the block ([Reasoning](#reasoning)).

Two more limits. The encoders do not check that every tool call has a
result: a transcript with an unanswered call encodes without error, and the
provider rejects it. The loop and `SessionManager.project()` are what keep
calls and results paired. And an option an encoder cannot honor throws
`TypeError`: `cache` on `toOpenAIInput()`, `toolResultImages` on any encoder
but `toOpenAIChatInput()`, or an unknown value of `malformedToolCalls`. The
`cache` option itself is described in
[Cache hints in the encoders](CACHING.md#cache-hints-in-the-encoders).

## Images and files

An `image` or `file` block carries an `ArtifactRef`, not bytes
([STORAGE.md](STORAGE.md#artifacts) says where the bytes live). The encoders
are synchronous and cannot read the artifact store, so resolve the bytes
first:

```ts
// Fragment: assumes request from ModelInvoker.invoke and storage from createMemoryStorage().
const messages = await inlineArtifactBytes(
  request.context.messages,
  storage.artifacts,
);
const input = toAnthropicInput(messages);
```

`inlineArtifactBytes()` reads each image and file block's bytes, including
images inside tool results, and attaches them to a copy of the message as
base64. The journal is not changed. The encoders then send each image as the
provider's own image type, never as base64 text in a text block.

Where an image may appear differs by provider:

| Provider         | User message | Tool result                                             |
| ---------------- | ------------ | ------------------------------------------------------- |
| OpenAI Responses | yes          | throws                                                  |
| Chat Completions | yes          | throws by default; `toolResultImages: "relay"` moves it |
| Anthropic        | yes          | yes, inside the `tool_result`                           |

This follows what each provider's documentation said when checked on
2026-12-05 ([Sources](#sources)). Chat Completions tool messages take text
only. The Responses API accepts an
array of image objects as a function call's output, and `toOpenAIInput()` does
not emit that form. OpenRouter uses the Chat Completions shape; the kernel
makes no claim about what an individual upstream model accepts.

### Relaying a tool result's image on Chat Completions

`toOpenAIChatInput(messages, { toolResultImages: "relay" })` splits a tool
result that holds an image. The text stays in the tool message and the image
follows in a user message:

- Each image in a tool result is replaced, in place, by a marker:
  `[image 1: attached to the following user message]`.
- The images go into one user message placed after the last tool message of
  that turn, because Chat Completions requires the tool messages that answer
  an assistant turn to follow it directly.
- Each image is preceded by a text part that names it:
  `Image 1 from the result of tool call call_7 (screenshot):`. When the block
  has `alt` text, the label ends with `, described as: <alt>` in place of the
  colon. Numbers start at 1 in each relayed message and match the markers.
- An image whose bytes were not resolved cannot be relayed. It throws, or
  becomes a placeholder under `unencodable: "describe"`.

The relayed user message exists only in the request. It is not journaled, so
the journal records one tool result per call, and the same journal encodes for
Anthropic with the image inside the `tool_result`. How a `cache.tail`
breakpoint lands on a relayed message is in [CACHING.md](CACHING.md).

### Image detail

OpenAI bills image input by tiles, so one image can cost many input tokens.
Pass `{ imageDetail: "low" }` to `toOpenAIInput()` or `toOpenAIChatInput()` to
send a fixed low-resolution image, or `"high"` to force full tiling. With no
option the provider chooses. `toAnthropicInput()` ignores the option.

### Files

No encoder emits a `file` block, with or without resolved bytes: it throws, or
becomes a placeholder under `unencodable: "describe"`. To send a file, put the
provider's own JSON in a `provider` block. `toAnthropicInput()` emits a block
with `provider: "anthropic"` unchanged (for example a `document` block), and
`toOpenAIInput()` does the same for `provider: "openai"` with
`placement: "content"` (for example an `input_file` part).
`toOpenAIChatInput()` cannot carry a `provider` block in a user message.

## Streaming

A stream is a live view of one model call. The loop journals only the complete
normalized response, so a consumer that missed the stream has lost nothing.
The loop's side (`onModelStream`, `request.onStream` and the event types) is
in [Streaming](MODEL-AND-TOOLS.md#streaming). Two helpers build the invoker's side:

- `sseJsonEvents(response.body)` parses a server-sent-events byte stream into
  JSON chunks. It skips comment lines and ends on `[DONE]`.
- `createChatCompletionStreamAccumulator()` takes Chat Completions chunks
  through `push()`, returns the stream events for each chunk, and builds the
  response JSON that a non-streaming call would have returned. Pass
  `response()` to `fromOpenAIChatCompletion()`.

## Reasoning

Providers return reasoning in two forms, and the kernel treats them
differently.

**Plain-text reasoning** is visible text and nothing else: a `reasoning` or
`reasoning_content` string. Providers do not accept it back as input. The
journal keeps it, and the encoders leave it out of the request.

**Reasoning that must be returned** comes with an opaque value the provider
requires on the next turn, or tool use across turns breaks: an Anthropic
thinking `signature`, the `encrypted_content` of an OpenAI Responses reasoning
item, or the `reasoning_details` array that OpenRouter returns for both.
Normalizers copy `reasoning_details` unchanged into `ReasoningBlock.details`.
Each detail keeps its `type`, `format`, `text`, `signature`, `data`, `id` and
`index`, and any other field the provider sent. A detail with no visible text
is marked `redacted`.

Each encoder sends such reasoning back to the provider it came from:

| Encoder               | What it sends                                                                       |
| --------------------- | ----------------------------------------------------------------------------------- |
| `toOpenAIChatInput()` | `reasoning_details` on the assistant message                                        |
| `toAnthropicInput()`  | The original thinking block, or `thinking` / `redacted_thinking` built from details |
| `toOpenAIInput()`     | The original reasoning item, or one built with `encrypted_content` from details     |

Reasoning from a different provider (a signed Anthropic thinking block sent to
OpenAI, for example) is left out of the request, by the rule in
[The encoders fail loudly](#the-encoders-fail-loudly). An assistant
message that held nothing but such reasoning is left out too
([Empty assistant messages](#empty-assistant-messages)).

The encoders find what to send back in a block's `providerMetadata.raw` or
its `details`. Reasoning normalized with `preserveProviderMetadata: false`
has neither for a signed Anthropic thinking block or an OpenAI Responses
reasoning item, so the encoder leaves it out even for its own provider. With
extended thinking and tool use, Anthropic then rejects the follow-up
request. Keep the option at its default for any model that returns
reasoning it expects back.

### Reasoning details in a stream

The stream accumulator rebuilds `reasoning_details` from
`delta.reasoning_details`, so the accumulated response carries what the
non-streaming one would:

- Fragments of one detail share an `index` and a `type`. A fragment with no
  `type`, such as a trailing signature, continues the detail the previous
  fragment at that index went to. A fragment with a different `type` at an
  index already in use starts a second detail.
- Every field is kept, whatever its name. A key named `__proto__` is stored as
  data like any other.
- `text` and `summary` arrive in pieces and are concatenated
  (`REASONING_DETAIL_DELTA_FIELDS`). Every other field is taken whole: the
  latest value replaces an earlier one, which is how a signature, an `id` or
  encrypted `data` arrives. A `null` never replaces a value.
- A concatenated field is joined from strings only. If a piece would have to
  be joined to a value of another type, `push()` throws `TypeError`, and your
  invoker fails that model call.
- If a provider streams another string field in pieces, name it with
  `createChatCompletionStreamAccumulator({ reasoningDetailDeltaFields })`,
  for example `["text", "summary", "data"]`. The accumulator cannot detect
  this from the stream; left unnamed, such a field keeps only its last piece.

## Adding a provider

Adding a provider means writing a normalizer and an encoder. It needs no
journal migration: `provider` is a free string in the config and in
telemetry.

1. Normalize the response into canonical blocks, and keep what has no field
   as `provider` blocks.
2. Keep the exact response, inline or as an artifact reference.
3. Record the requested and the served model separately. Set
   `upstreamProvider` when the response names the upstream that served it.
4. Map the stop reason to a `ModelStopReason`, keeping end, tool use, length,
   pause, refusal, cancellation and error distinct.
5. Record cache-read, cache-write and reasoning tokens separately, and set
   `usage.inputAccounting` to say whether `inputTokens` includes cached
   tokens ([CACHING.md](CACHING.md)).
6. In the encoder, throw for blocks the provider cannot express, and honor
   `unencodable: "describe"` with the same placeholder shape. Honor `cache`
   hints or throw when given them.
7. Add the provider's documented response examples as test fixtures, with
   tests that normalize a response and encode it back.

## Sources

Provider documentation, checked on 2026-12-05:

- OpenAI:
  [mapping messages to Responses items](https://developers.openai.com/api/docs/guides/migrate-to-responses#2-map-messages-to-items),
  [Responses API reference](https://developers.openai.com/api/reference/resources/responses/methods/create),
  [function calling](https://developers.openai.com/api/docs/guides/function-calling),
  [Chat Completions API reference](https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create).
- Anthropic:
  [Messages API](https://platform.claude.com/docs/en/api/messages/create),
  [handling tool calls](https://platform.claude.com/docs/en/agents-and-tools/tool-use/handle-tool-calls).
- OpenRouter:
  [API overview](https://openrouter.ai/docs/api/reference/overview),
  [usage accounting](https://openrouter.ai/docs/guides/guides/usage-accounting).
