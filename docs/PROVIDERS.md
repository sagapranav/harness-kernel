# Provider adapters

The canonical protocol is a semantic intermediate representation. It does not
pretend OpenAI and Anthropic have the same native grammar.

## Normalization

The built-in pure adapters accept a durable JSON response object, so they do
not require vendor SDKs:

- `fromOpenAIResponse()`
- `fromOpenAIChatCompletion()`
- `fromAnthropicMessage()`

They normalize shared semantics—text, client tool calls, reasoning, stop
reason, requested/served model, token usage, caching, request identity, and
latency—while retaining:

- provider metadata on recognized blocks;
- unknown content as `provider` blocks;
- an exact response snapshot, inline by default or as `rawArtifact`.

Inputs that cannot round-trip through JSON are rejected at the adapter
boundary. Convert SDK class instances to their JSON response shape before
normalizing them.

Set `preserveRawResponse: false` only when another layer already stores the
exact provider response.

`fromOpenAIChatCompletion()` also covers OpenAI-compatible aggregators such as
OpenRouter: it reads the `reasoning` field OpenRouter uses (alongside
DeepSeek-style `reasoning_content`) and records OpenRouter's `usage.cost` as
`telemetry.costUsd`, which the built-in telemetry projection aggregates.

Two more OpenRouter response fields are kept on the telemetry, so they reach
the journal with the call instead of living only in the raw snapshot:

| Response field       | Recorded as                              | Meaning                                                              |
| -------------------- | ---------------------------------------- | -------------------------------------------------------------------- |
| top-level `provider` | `telemetry.upstreamProvider`             | The upstream that served the call, e.g. `"Anthropic"`, as reported   |
| `usage.cost_details` | `telemetry.providerMetadata.costDetails` | The cost breakdown object, verbatim (`upstream_inference_cost`, ...) |

`telemetry.provider` is still the adapter name, `"openai-chat"`, because that
is what identifies the input-token accounting ([CACHING.md](CACHING.md)).
`upstreamProvider` is absent when the response has no `provider` string;
absence means "not reported", not "served by the endpoint itself". Neither
field changes `costUsd`, which is `usage.cost` and nothing else: the
breakdown is recorded, not added up. OpenRouter documents `cost` as the
total charged to the account and `cost_details.upstream_inference_cost` as
what the upstream provider charged
([usage accounting](https://openrouter.ai/docs/guides/guides/usage-accounting));
which of the two is the host's spend is the host's call.

## Encoding

`toOpenAIInput()` emits Responses API input Items. Assistant output messages,
function calls, reasoning items, and function-call outputs remain distinct
items. This follows OpenAI’s documented mapping:

- [Responses migration: map messages to Items](https://developers.openai.com/api/docs/guides/migrate-to-responses#2-map-messages-to-items)
- [Responses API reference](https://developers.openai.com/api/reference/resources/responses/methods/create)

`toAnthropicInput()` emits a top-level `system` string and alternating
user/assistant messages. Canonical tool-role messages become Anthropic user
messages containing `tool_result` blocks. The loop journals one tool-role
message per tool result, but Anthropic expects every `tool_result` answering
one assistant turn in a single user message — splitting them suppresses
parallel tool use — so consecutive tool-role messages merge into one user
message, preserving result order:

- [Anthropic Messages API](https://platform.claude.com/docs/en/api/messages/create)
- [Anthropic tool results](https://platform.claude.com/docs/en/agents-and-tools/tool-use/handle-tool-calls)

Anthropic accepts image blocks inside `tool_result` content. A canonical image
block in a tool result encodes to its native base64 source block when the block
retained that source in `providerMetadata.raw`; text-only results stay a plain
string.

### Passing images (and files) to the model

Image and file blocks carry an `ArtifactRef`, not bytes. The encoders are
synchronous and cannot read the artifact store, so resolve the bytes first with
`inlineArtifactBytes(messages, artifacts)` — it fetches each block's bytes
(including images nested inside tool results) and attaches base64 that the
encoders emit as a provider image payload. Call it in the `ModelInvoker` before
encoding.

Where an image may appear differs by API. What each API's documentation
says about an image inside a tool result, checked on 2026-12-05:

| API                     | Image inside a tool result?                                                                                                                                                                                                                                        | What the kernel's encoder does                                                           |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------- |
| Anthropic Messages      | Yes. `tool_result` content is a string or a list of `text`, `image`, `document`, or `search_result` blocks ([handle tool calls](https://platform.claude.com/docs/en/agents-and-tools/tool-use/handle-tool-calls))                                                  | `toAnthropicInput()` emits the image in the `tool_result`                                |
| OpenAI Responses        | Yes. A `function_call_output` is normally a string; a function that returns images or files may pass an array of image or file objects instead ([function calling](https://developers.openai.com/api/docs/guides/function-calling))                                | `toOpenAIInput()` does not emit that array form; an image in a tool result throws        |
| OpenAI Chat Completions | No. A tool message's `content` is a string or an array of content parts, and for tool messages only text parts are supported ([API reference](https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create))                 | `toOpenAIChatInput()` throws by default; `toolResultImages: "relay"` relays the image    |
| OpenRouter              | No, by its request schema: a tool message's `content` is typed as a string, and content parts are for the user role ([API overview](https://openrouter.ai/docs/api/reference/overview)). The kernel makes no claim about what an individual upstream model accepts | The same encoder and option as Chat Completions, which is the wire shape OpenRouter uses |

The encoders place an image in a user message for every one of them:
inlining produces an `image` block (Anthropic), an `image_url` part (Chat
Completions and OpenRouter), or an `input_image` part (Responses).

#### Relaying tool-result images on Chat Completions

Because a Chat Completions tool message carries text only, a tool that
returns an image needs its result split: the text stays in the tool message
and the image follows in a user message. `toOpenAIChatInput()` does this when
asked:

```ts
const messages = await inlineArtifactBytes(context.messages, artifacts);
const wire = toOpenAIChatInput(messages, { toolResultImages: "relay" });
```

- Each tool result still becomes its own `role: "tool"` message. Its text
  blocks are kept in order, and each image is replaced, in place, by a marker:
  `[image 1: attached to the following user message]`.
- The images are attached to one `user` message placed after the **last**
  tool message of that turn. Chat Completions requires every tool message
  answering an assistant turn to follow it directly, so nothing is inserted
  between them. Each image is preceded by a text part naming it:
  `Image 1 from the result of tool call call_7 (screenshot):`, with
  `, described as: <alt>` in place of the colon when the block has `alt`
  text.
- Numbers start at 1 for each relayed message and match the markers.
- `imageDetail` applies to relayed images, and a `cache.tail` breakpoint can
  land on the relayed message, as with any user message. The breakpoint goes
  on a text part, and the last text part of a relayed message is the label
  of its last image, so that image itself is after the breakpoint and is
  not part of the prefix that request writes. It is cached from the next
  request on, when the tail has moved to a later message.
- An image whose bytes were not resolved cannot be relayed. It throws, or
  becomes an `[unencodable image block: …]` placeholder under
  `unencodable: "describe"`. Call `inlineArtifactBytes()` first.
- With no image in any tool result, the output is the same as without the
  option.

The relayed user message exists only on the wire. It is not journaled, so
the journal still records one tool result per call and the same journal
encodes for Anthropic with the image inside the `tool_result`. The option
is `"reject"` when omitted, which is the behavior of earlier versions: the
encode throws with guidance. `toAnthropicInput()` needs no relay, because
it places the image inside the `tool_result`, and `toOpenAIInput()` has
none; both throw `TypeError` if given the option rather than ignore it. Relaying
by hand for the Responses API still works; emitting its array output form
is not implemented.

Files follow the same reference model; there is no built-in provider mapping
for file blocks yet, so they stay unencodable (or `describe` placeholders)
until an application adapter encodes them.

OpenAI bills image input by tiles, so a single image can cost a large number of
input tokens at the default `auto` fidelity. The encoders send a proper
`image_url`/`input_image` (not base64 text), whose token count responds to the
`detail` field. Pass `{ imageDetail: "low" }` to the OpenAI encoders to send a
fixed low-resolution image and reduce those tokens when exact detail is not
needed; `"high"` forces full tiling. Anthropic has no equivalent knob, so
`imageDetail` is ignored there.

`toOpenAIChatInput()` emits the Chat Completions `messages` shape used by
OpenRouter and most OpenAI-compatible endpoints: assistant tool calls become
`tool_calls` entries with JSON-string arguments, and each canonical tool
result becomes its own `role: "tool"` message keyed by `tool_call_id`.
A tool result that carries an image needs
[`toolResultImages: "relay"`](#relaying-tool-result-images-on-chat-completions).
`toOpenAIChatTools()` encodes `ToolDefinition`s for the same requests, and
`toAnthropicTools()` encodes them for the Anthropic Messages `tools` array.
Reasoning blocks have no Chat Completions input form and follow the
fail-loud/downgrade policy below.

### Prompt-cache breakpoints

`toAnthropicInput()`, `toAnthropicTools()`, `toOpenAIChatInput()`, and
`toOpenAIChatTools()` accept an optional `cache` option that places
`cache_control` breakpoints on the last tool, the system prompt, and the tail
of the message list. With it, `toAnthropicInput()` may return `system` as a
one-element block array instead of a string. Without it, every encoder's
output is unchanged. `toOpenAIInput()` throws if given one. The rules and the
usage fields are in [CACHING.md](CACHING.md).

## Streaming

Streaming is a live projection, never durable state: the loop journals only
the complete normalized response, so a consumer that missed the stream loses
nothing durable.

- `runAgentLoop({ onModelStream })` forwards `ModelStreamEvent`s (text,
  reasoning, and tool-call deltas) from the invoker to the host with the
  current turn ID; the invoker sees the sink as `request.onStream`.
- `sseJsonEvents(responseBody)` parses an SSE byte stream into JSON chunks,
  skipping comment heartbeats and ending on `[DONE]`.
- `createChatCompletionStreamAccumulator()` folds OpenAI-style chunks
  (OpenRouter included) into the complete non-streaming response shape while
  emitting stream events. Feed the accumulated `response()` to
  `fromOpenAIChatCompletion()` and return that from the invoker.

See [`examples/openrouter-streaming.ts`](../examples/openrouter-streaming.ts)
for the full composition against the live OpenRouter API. Anthropic SDK users
stream via the SDK's own accumulation and normalize the final message with
`fromAnthropicMessage()`, forwarding `request.onStream` events from the SDK's
delta callbacks.

## Reasoning

Reasoning is first-class, because providers treat it in two different ways:

- **Plaintext reasoning** (visible chain-of-thought): DeepSeek `reasoning_content`,
  and the plaintext `reasoning` string. It is output-only — the APIs do not
  accept it back as input — so encoders drop it on the wire (the journal keeps
  it).
- **Opaque, must-return reasoning**: the provider hands back a blob it requires
  returned verbatim on the next turn, or tool use across turns breaks. Examples:
  an Anthropic thinking **signature**, an OpenAI Responses reasoning item's
  **`encrypted_content`**, and the `reasoning_details` array that OpenRouter-style
  APIs return for both.

Normalization captures `reasoning_details` verbatim into
`ReasoningBlock.details` (a first-class field, so it survives even when
`providerMetadata` is stripped). Each detail keeps its `type`, `format`
(`anthropic-claude-v1`, `openai-responses-v1`, …), `text`, `signature`, `data`,
`id`, and `index`, and any other field the provider sent, such as the
`summary` of a `reasoning.summary` detail. A detail with no visible text is
marked `redacted`.

The streaming accumulator rebuilds the same array from
`delta.reasoning_details`, so the accumulated response carries what the
non-streaming one would:

- Fragments of one detail share an `index` and a `type`. A fragment with no
  `type`, such as a trailing signature, continues the detail the previous
  fragment at that index went to. A fragment of a different `type` at an
  index already in use starts a second detail; it never overwrites the first.
- Every field is kept, whether or not the kernel has a name for it, and
  whatever it is called: a key named `__proto__` is stored as data like any
  other.
- `text` and `summary` arrive as deltas and are concatenated
  (`REASONING_DETAIL_DELTA_FIELDS`). Every other field is taken whole: the
  latest fragment's value replaces an earlier one, which is how a signature,
  an `id`, or encrypted `data` arrives. A `null` never replaces a value that
  already arrived.
- A delta field is joined from strings only. If a delta field's first value
  is not a string it is kept as it is; a later piece that would have to be
  joined to a value of another type throws `TypeError` from `push()` rather
  than replace what arrived before it. The invoker then fails that call,
  which the loop journals like any other thrown invocation.
- The kernel cannot tell from a stream whether a field it does not know is a
  delta. If a provider streams another string field in pieces, name it:
  `createChatCompletionStreamAccumulator({ reasoningDetailDeltaFields:
["text", "summary", "data"] })`. Left unnamed, such a field keeps only its
  last piece.

Encoding always echoes the opaque reasoning; it never drops or placeholders it:

- `toOpenAIChatInput` re-emits `reasoning_details` on the assistant message, so
  a reasoning model keeps tool-call continuity across turns.
- `toAnthropicInput` echoes a native thinking block if present, otherwise
  reconstructs `thinking` (signature + text) or `redacted_thinking` (encrypted
  data) from the details.
- `toOpenAIInput` echoes a native reasoning item if present, otherwise
  reconstructs one with `encrypted_content` from OpenAI-format details.

Only plaintext-only reasoning (no details, no signature) is dropped, and
`unencodable: "describe"` never applies to reasoning — an opaque reasoning blob
is echoed or, if it genuinely cannot be encoded to the target, omitted, but it
is never turned into a text placeholder (which would corrupt the API contract).

## Fail-loud boundary

Artifacts contain bytes, while provider image/file inputs require a URL,
provider file ID, or base64 payload. The kernel cannot invent that mapping.
Therefore the built-in encoders throw `ProviderEncodingError` for image/file
blocks whose native payload is unavailable. Applications should resolve the
artifact, then add their own adapter.

The same rule applies to cross-provider reasoning blocks. A signed Anthropic
thinking block is not an OpenAI reasoning Item. Provider-native reasoning can
only be replayed to its originating provider unless an application deliberately
defines a lossy conversion.

No encoder silently filters unsupported content.

## Explicit downgrades

Both encoders accept an options argument with `unencodable: "throw" |
"describe"`. The default, `"throw"`, keeps the fail-loud boundary above. With
`"describe"`, a block the target provider cannot express is replaced by a
deterministic text placeholder naming the block type and any artifact
reference it carried, for example:

```
[unencodable image block: sha256:9f2c…]
```

This is an explicit, auditable downgrade — the transcript states what was
dropped — not a silent omission, so it is the supported way to keep encoding a
journal that contains provider-native reasoning after switching providers, or
tool results with unresolved image/file artifacts. Structural errors (invalid
canonical envelopes, malformed tool arguments, blocks on impossible roles)
still throw under either setting.

### Tool calls whose arguments did not parse

A normalizer that cannot parse a tool call's arguments keeps the call: its
`input` is `{ raw: "<the unparsed text>" }` and `inputParseError` holds the
parser's message. That is what a response cut off inside a tool call looks
like. All three encoders reject such a block with `ProviderEncodingError`
(`cannot encode malformed tool arguments`) by default.

`malformedToolCalls: "encode"` sends it instead, with the `input` the block
carries and nothing else changed:

| Encoder               | What is sent for the call                                                        |
| --------------------- | -------------------------------------------------------------------------------- |
| `toOpenAIInput()`     | `function_call` with `arguments: JSON.stringify(input)`, e.g. `{"raw":"{\"pa…"}` |
| `toOpenAIChatInput()` | `tool_calls[]` entry with the same `arguments` string                            |
| `toAnthropicInput()`  | `tool_use` with `input` as journaled, e.g. `{ raw: "{\"pa…" }`                   |

The arguments are valid JSON and the Anthropic input is an object, so the
request is well-formed, and the model sees the text it sent. `inputParseError`
is not sent. The option exists for the loop's `recoverMalformedToolCalls`,
which journals the call and answers it with an error tool result
([GUARDS.md](GUARDS.md#6-cut-off-tool-calls)); the encoder does not check
that the result is there, the provider does. An adapter that stores
something other than an object as the `input` of an unparsed call has it
passed to Anthropic as it is. Any other value of the option throws
`TypeError`.

## Adding another provider

1. Normalize provider output into canonical blocks.
2. Preserve the exact raw response or an artifact reference.
3. Carry requested and served model identities separately, and set
   `upstreamProvider` when the response names the upstream that served it.
4. Distinguish end, tool use, length, pause, refusal, cancellation, and error.
5. Record cache-read, cache-write, and reasoning usage separately, and say
   whether `inputTokens` contains the cached tokens: set
   `usage.inputAccounting` unless the adapter uses a built-in provider name
   (see [CACHING.md](CACHING.md)).
6. Preserve unknown blocks.
7. Make unsupported outbound blocks throw by default; honor
   `unencodable: "describe"` with the same placeholder shape. Honor `cache`
   hints or throw when given them; never ignore one.
8. Add official response fixtures and round-trip tests.
