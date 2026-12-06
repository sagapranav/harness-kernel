# Prompt caching

Providers bill a repeated prompt prefix at a fraction of the normal input
price when it is served from their prompt cache. For an agent loop, where
every turn resends the whole conversation, this is most of the input bill.

The kernel does three things for prompt caching and deliberately stops there:

1. It **records** cache usage exactly as each provider reports it, and gives
   one helper that reads those records the same way for every provider.
2. It lets the outbound encoders **place cache breakpoints** on request.
3. It **folds cache health** for a session into the telemetry projection.

It does not decide when caching is worth it, keep caches warm, compute prices,
or send any request. Those stay with the host; see
[What stays the host's job](#what-stays-the-hosts-job).

## Usage fields

`ModelTelemetry.usage` is a `TokenUsage`:

| Field              | Meaning                                                                     |
| ------------------ | --------------------------------------------------------------------------- |
| `inputTokens`      | Input tokens exactly as the provider reported them (see the next table)     |
| `outputTokens`     | Output tokens, including reasoning                                          |
| `cacheReadTokens`  | Tokens served from the prompt cache                                         |
| `cacheWriteTokens` | Total tokens written to the prompt cache, across every lifetime             |
| `reasoningTokens`  | Reasoning tokens, a subset of `outputTokens`                                |
| `cacheWrites`      | Optional. Cache writes split by lifetime: `[{ ttl: "5m", tokens: 148 }, …]` |
| `inputAccounting`  | Optional. Set by custom adapters to declare what `inputTokens` contains     |

### What `inputTokens` means after each normalizer

Providers disagree on whether the input count includes cached tokens. The
normalizers do not paper over this: each field keeps the provider's value.

| Normalizer                   | `telemetry.provider` | `inputTokens` comes from | Includes cache reads and writes? | Accounting        |
| ---------------------------- | -------------------- | ------------------------ | -------------------------------- | ----------------- |
| `fromOpenAIResponse()`       | `openai`             | `usage.input_tokens`     | Yes                              | `cache_inclusive` |
| `fromOpenAIChatCompletion()` | `openai-chat`        | `usage.prompt_tokens`    | Yes                              | `cache_inclusive` |
| `fromAnthropicMessage()`     | `anthropic`          | `usage.input_tokens`     | No                               | `cache_exclusive` |

- **OpenAI style (`cache_inclusive`).** `inputTokens` is the whole prompt.
  `cacheReadTokens` (`…_tokens_details.cached_tokens`) and `cacheWriteTokens`
  (`…_tokens_details.cache_write_tokens`) are subsets of it. OpenRouter
  documents this one usage shape for the models it routes, and describes
  `cache_write_tokens` as "prompt tokens written to the cache"; the kernel
  relies on that wording to treat writes as part of `prompt_tokens`.
- **Anthropic style (`cache_exclusive`).** `inputTokens` is only the tokens
  after the last cache breakpoint. `cacheReadTokens`
  (`cache_read_input_tokens`) and `cacheWriteTokens`
  (`cache_creation_input_tokens`) are separate, and the whole prompt is the
  sum of all three.

So the same request, a 10,000-token prompt with 7,000 tokens read from cache
and 2,000 written, is recorded as `inputTokens: 10000` through OpenRouter and
`inputTokens: 1000` through the Anthropic API. Never add or subtract cache
counters by hand; use `cacheUsage()`.

Two details of the existing normalizers that readers should know:

- The OpenAI normalizers always write `cacheReadTokens`, `cacheWriteTokens`,
  and `reasoningTokens`, using `0` when the provider sent nothing. The
  Anthropic normalizer omits a counter that is zero. An absent counter
  therefore means "zero or not reported".
- `cacheWrites` is filled only from Anthropic's `usage.cache_creation` object
  (`ephemeral_5m_input_tokens` → `"5m"`, `ephemeral_1h_input_tokens` →
  `"1h"`; any other `ephemeral_<ttl>_input_tokens` key keeps its `<ttl>`).
  Lifetimes that wrote nothing are left out. Absent `cacheWrites` means the
  provider did not report the split, not that nothing was written. Its
  entries sum to `cacheWriteTokens`. OpenRouter does not report the split.

### One reading for every provider

```ts
import { cacheUsage, telemetryCacheUsage } from "@sagapranav/harness-kernel";

cacheUsage(telemetry.usage, "cache_inclusive");
// {
//   uncachedInputTokens: 1000,  // neither read from nor written to the cache
//   cacheReadTokens: 7000,
//   cacheWriteTokens: 2000,
//   totalInputTokens: 10000,    // the whole prompt the model processed
//   hitRatio: 0.7,              // cacheReadTokens / totalInputTokens
// }
```

| Accounting        | `uncachedInputTokens`        | `totalInputTokens`           |
| ----------------- | ---------------------------- | ---------------------------- |
| `cache_inclusive` | `inputTokens − read − write` | `inputTokens`                |
| `cache_exclusive` | `inputTokens`                | `inputTokens + read + write` |

The three parts are disjoint and sum to `totalInputTokens`. `hitRatio` is
`null` when there was no input at all.

`cacheUsage()` returns `null` instead of a guess when the usage is not a set
of non-negative integers, or when `cache_inclusive` usage reports more cache
tokens than input tokens (the figures contradict the accounting). An
accounting other than the two names throws a `TypeError`.

`telemetryCacheUsage(telemetry)` picks the accounting from recorded
telemetry with `inputTokenAccounting(telemetry)`:

1. `usage.inputAccounting`, when the adapter declared it;
2. otherwise the built-in normalizer named by `telemetry.provider`
   (`openai`, `openai-chat`, `anthropic`);
3. otherwise `null`. The kernel does not infer a convention from a provider
   name it does not know.

A call that reports no cache tokens reads the same under either accounting,
so `telemetryCacheUsage()` still resolves it for an unknown provider. This
covers the zero-usage telemetry the loop journals for a thrown model call,
which carries the config's provider name.

**Writing your own adapter?** Set `usage.inputAccounting` to
`"cache_inclusive"` or `"cache_exclusive"` in the telemetry you return, or
use one of the built-in provider names. Otherwise calls that report cache
tokens are counted as unattributed.

### Where the raw figure is still used

Two readers take `inputTokens` as reported, without `cacheUsage()`:

- The loop's token budget (`budget.maxTokens`, see
  [GUARDS.md](GUARDS.md#tokens-and-prompt-caching)) sums
  `inputTokens + outputTokens`. Cached tokens count toward it under
  `cache_inclusive` telemetry and do not under `cache_exclusive` telemetry.
  It bounds reported tokens, not prompt size. Bound cost with
  `budget.maxCostUsd` when caching matters.
- The telemetry projection's top-level `inputTokens` is the same raw sum;
  see [Cache health](#cache-health) for the figure to use instead.

## Cache health

`telemetryProjection` has a `cache` section built on
`telemetryCacheUsage()`:

| Field                   | Meaning                                                                                          |
| ----------------------- | ------------------------------------------------------------------------------------------------ |
| `attributedCalls`       | Model calls included in the figures below                                                        |
| `unattributedCalls`     | Calls with cache tokens whose accounting was unknown or contradictory; excluded                  |
| `uncachedInputTokens`   | Input tokens neither read from nor written to the cache                                          |
| `cacheReadTokens`       | Tokens served from the cache                                                                     |
| `cacheWriteTokens`      | Tokens written to the cache                                                                      |
| `totalInputTokens`      | Whole-prompt tokens across attributed calls                                                      |
| `hitRatio`              | `cacheReadTokens / totalInputTokens`; `null` with no input                                       |
| `callsWithCacheRead`    | Attributed calls that read at least one cached token                                             |
| `callsWithCacheWrite`   | Attributed calls that wrote at least one token                                                   |
| `cacheWriteTokensByTtl` | Writes by lifetime, e.g. `{ "5m": 80, "1h": 900 }`, for attributed calls that reported the split |

The older top-level sums (`inputTokens`, `cacheReadTokens`,
`cacheWriteTokens`) keep their meaning: raw sums of what each provider
reported. Across providers, top-level `inputTokens` is not a prompt size; use
`cache.totalInputTokens`.

The version moved from 1 to 2 because the state gained this section, and
from 2 to 3 when its cost figures changed meaning (see
[Cost figures](#cost-figures)). Projection snapshots are keyed by version,
so a stored view of an earlier version is rebuilt from the journal rather
than extended with figures that would miss or misread earlier calls.

### Reading it

```ts
const { cache } = foldProjection(sessionId, events, telemetryProjection).state;
```

- **Healthy loop.** The first call writes (`hitRatio` near 0) and every later
  call reads most of its prompt, so over a session `hitRatio` climbs toward
  the share of each prompt that is earlier history.
- **Writes on every call, almost no reads** (`callsWithCacheWrite` close to
  `attributedCalls`, `callsWithCacheRead` near 0). The prefix changes between
  requests: a timestamp or request ID in the system prompt, reordered tools,
  a rewritten earlier message, or calls spaced further apart than the cache
  lifetime. You pay the write premium and never collect.
- **No reads and no writes.** No breakpoints were sent, or the prompt is
  below the model's minimum cacheable length.
- **A drop after a `context.compacted` event** is expected: compaction
  replaces the prefix, so the next call writes a new one.
- **`unattributedCalls > 0`.** An adapter reported cache tokens without a
  known accounting. Fix the adapter; the figures exclude those calls.

Cache health says that a prefix stopped being reused. To find out which part
of the request changed, run the loop with `fingerprintContext: true`: each
`model.call.started` event then names the first layer (tools, system, or
history) that differs from the previous call. See
[GUARDS.md](GUARDS.md#4-context-fingerprint).

## Cache hints in the encoders

Hints are opt-in. Without a `cache` option every encoder's output is
byte-for-byte what it was before hints existed.

```ts
type CacheTtl = "short" | "long";

interface CacheHints {
  tools?: CacheTtl; // breakpoint on the last tool definition
  system?: CacheTtl; // breakpoint at the end of the system prompt
  tail?: CacheTtl; // moving breakpoint on the last cacheable message block
}
```

`"short"` is the provider default lifetime (five minutes on Anthropic) and
encodes as `{ "type": "ephemeral" }`. `"long"` is the one-hour lifetime and
encodes as `{ "type": "ephemeral", "ttl": "1h" }`. `cacheControl(ttl)` returns
the same value for hosts that need it elsewhere in a request.

Pass **the same hints object** to the tool encoder and the message encoder of
one request: to both `toAnthropicTools()` and `toAnthropicInput()`, or to both
`toOpenAIChatTools()` and `toOpenAIChatInput()`. The two calls are separate
pure functions and cannot see each other. The message encoder learns that a
tools breakpoint exists, and what its lifetime is, only from `cache.tools` in
the object it receives. Give `tools` to the tool encoder alone and the message
encoder will neither count that breakpoint nor check the lifetimes after it.

A key other than `tools`, `system`, or `tail`, or a lifetime other than
`"short"` or `"long"`, throws a `TypeError`.

### Anthropic

```ts
const cache = { tools: "long", system: "long", tail: "short" } as const;

const { system, messages } = toAnthropicInput(
  [systemMessage, ...context.messages],
  { cache },
);
const body = {
  model: config.provider.model,
  max_tokens: config.maxOutputTokens,
  tools: toAnthropicTools(config.tools, { cache }),
  system,
  messages,
};
```

- **`system`.** The encoded system prompt becomes a one-element block array,
  `[{ type: "text", text, cache_control }]`, instead of a string. The text is
  unchanged. The system prompt must reach the encoder as a `system`-role
  canonical message; a host that keeps `config.systemPrompt` outside the
  message list prepends it as one, as above.
- **`tail`.** `cache_control` goes on the last block of the last message that
  may carry it. Each request therefore reads the prefix the previous request
  wrote and writes a slightly longer one.
- **`tools`.** `toAnthropicTools(tools, { cache })` emits
  `{ name, description, input_schema }` for each tool, in the order given,
  with `cache_control` on the last one. That caches every tool definition.
  Without `cache` it is a plain tool encoder.

Rules the encoders enforce, all from Anthropic's documentation:

- **Longer lifetimes come first.** The cached prefix is built in the order
  tools, system, messages, and a one-hour breakpoint may not follow a
  five-minute one. `{ system: "short", tail: "long" }` throws a `TypeError`
  from every encoder that receives it. The message encoder also checks the
  whole sequence the provider will see: the `tools` hint, the system
  breakpoint, then every marked block in order, including blocks that arrived
  with their own `cache_control` (carried in `providerMetadata.raw`). A
  one-hour tail after a block already marked for five minutes, or a
  five-minute system hint before a block already marked for one hour, throws
  `ProviderEncodingError`.
- **At most four breakpoints** (`MAX_CACHE_BREAKPOINTS`), counted over that
  same sequence. Above four it throws `ProviderEncodingError`.
- **Never on a thinking block.** `thinking` and `redacted_thinking` blocks
  cannot carry `cache_control`, and empty text blocks cannot be cached. The
  tail search walks backward past them, and past provider-native blocks the
  kernel does not know to be cacheable, to the nearest `text`, `image`,
  `document`, `tool_use`, or `tool_result` block. Signed thinking is still
  echoed verbatim.
- **A hint with nothing to mark places nothing.** No system message, an empty
  tool list, or no cacheable block means no breakpoint, the same way
  Anthropic's automatic caching skips. Cache health shows the result.
- **Existing markers.** A tail block already marked with the same
  `cache_control` is left alone; a different one throws.
- **Canonical input is never mutated**, and no encoder reorders tools. Tool
  order comes from the immutable config, so it is already stable.

With cache hints `toAnthropicInput()` is typed as returning
`AnthropicCachedInput` (`system?: string | AnthropicSystemBlock[]`); without
them it still returns `AnthropicInput` (`system?: string`).

### OpenRouter and other OpenAI-compatible endpoints

`toOpenAIChatInput(messages, { cache })` and
`toOpenAIChatTools(tools, { cache })` emit the Anthropic-style `cache_control`
that OpenRouter accepts on Chat Completions text content parts and tool
definitions:

```json
[
  {
    "role": "system",
    "content": [
      {
        "type": "text",
        "text": "You are careful.",
        "cache_control": { "type": "ephemeral", "ttl": "1h" }
      }
    ]
  },
  { "role": "user", "content": "Find the bug." },
  {
    "role": "tool",
    "tool_call_id": "call_1",
    "content": [
      {
        "type": "text",
        "text": "export const a = 1;",
        "cache_control": { "type": "ephemeral" }
      }
    ]
  }
]
```

- **`system`** marks the last message of the leading run of `system`
  messages.
- **`tail`** marks the last message that has text, walking backward past
  messages with none (an assistant turn that is only tool calls has
  `content: null`). A message whose content was a string is rewritten to the
  content-part form, because the marker lives on a text part. Other messages
  keep their string form. The marker goes on the message's last text part,
  so content parts after it are outside that breakpoint. That matters for a
  user message that ends in an image, including the one
  `toolResultImages: "relay"` builds: its last text part is the label of its
  last image, and that image is cached only from the next request on.
- **`tools`** adds `cache_control` beside `function` on the last tool.
- The same lifetime-order rule applies. When both hints land on one message,
  it keeps the system breakpoint.

OpenRouter converts these markers for the provider that serves the request.
Its documentation notes that lifetimes are not translated between provider
families, and that a provider with implicit caching (OpenAI, Gemini 2.5,
DeepSeek) needs no markers at all. Send hints only to endpoints documented to
accept `cache_control`; a strict OpenAI-compatible server may reject the
unknown field.

`toOpenAIInput()` (Responses API) throws a `TypeError` if given a `cache`
option. OpenRouter documents that per-block `cache_control` is not exposed
through the Responses API, and the kernel does not silently ignore a hint.

## What stays the host's job

- **Request-level cache fields.** The encoders return messages and tools, not
  requests. Top-level automatic caching (`cache_control` on the request body,
  for which `cacheControl()` gives the value), OpenAI's `prompt_cache_key`
  and `prompt_cache_options`, and OpenRouter's `session_id` for sticky
  provider routing all belong in the request the host builds. A stable
  `session_id` or cache key per kernel session is a good default.
- **Choosing whether and how long to cache.** A one-hour write costs more than
  a five-minute one. Whether a session will be idle longer than five minutes
  is a scheduling fact only the host knows.
- **Keep-alive and pre-warming.** A cache entry expires unless a request reads
  it within its lifetime. The kernel sends no requests, so it cannot refresh
  or pre-warm one.
- **A stable prefix.** A cache hit needs an identical prefix. Keep
  timestamps, request IDs, and other per-request text out of the system
  prompt and out of earlier messages. Changing tool definitions, thinking
  settings, or the model invalidates the cache. Compaction rewrites the
  prefix once, by design.
- **Minimum length and lookback.** A prefix shorter than the model's minimum
  is processed uncached without an error. Anthropic also looks back only 20
  blocks from a breakpoint for an earlier write; a host that appends more
  than that between two requests needs breakpoints of its own.
- **Concurrency.** A cache entry becomes readable only after the first
  response starts. Parallel children that share a prefix all pay the write
  unless the host staggers them.
- **Cost.** The kernel records token counts and the provider-reported
  `costUsd` when there is one. It holds no price table. What the telemetry
  projection can and cannot say about cost is in
  [Cost figures](#cost-figures).

## Cost figures

`telemetryProjection` (version 3) has three cost figures. They read the
journal the way the loop's budget does, so the two never disagree about
which calls have a known cost:

| Field                 | Meaning                                                                                |
| --------------------- | -------------------------------------------------------------------------------------- |
| `costUsd`             | Sum of the cost figures that were journaled                                            |
| `unpricedModelCalls`  | Model calls that may have been billed and whose cost is not in `costUsd`               |
| `thrownModelCalls`    | Model invocations that threw. No response arrived, so there is nothing to price        |
| `lastModelCallThrown` | Fold bookkeeping, not a metric: whether the latest completion is in `thrownModelCalls` |

Each journal event moves them as follows.

| Journal event                                                                                    | `costUsd` | `unpricedModelCalls` | `thrownModelCalls` |
| ------------------------------------------------------------------------------------------------ | --------- | -------------------- | ------------------ |
| `model.call.completed`, no `error`, `telemetry.costUsd` present                                  | adds it   |                      |                    |
| `model.call.completed`, no `error`, no `telemetry.costUsd`                                       |           | +1                   |                    |
| `model.call.completed` with `error` and no `responseTelemetry`: the invocation threw             |           |                      | +1                 |
| `model.protocol.error` right after such an event: a response did arrive and was rejected         |           | +1                   | -1                 |
| `model.call.completed` with `error` and `responseTelemetry` that has a `costUsd`                 | adds it   |                      |                    |
| `model.call.completed` with `error` and `responseTelemetry` that is `null` or has no `costUsd`   |           | +1                   |                    |
| `model.call.interrupted` with `phase: "invoke"`: the call was lost to a crash                    |           | +1                   |                    |
| `model.call.interrupted` with `phase: "record"`: only the message was lost; the call was counted |           |                      |                    |

A cost counts only when it is a non-negative finite number. A
`model.call.completed` event with no telemetry at all is unpriced.

What follows from the table:

- `costUsd` is every cost the journal can know when `unpricedModelCalls` is
  zero, and a lower bound when it is above zero. A `costUsd` of `0` with a
  count above zero means the cost is unknown, not that the session was free.
- A thrown invocation never makes `costUsd` a lower bound. If your provider
  bills for requests that fail in transit, `thrownModelCalls` is the number
  of calls to account for outside the kernel.
- For the whole journal and with no pricing hook,
  `unpricedModelCalls === measureBudgetUsage(events).unpriced.length` and
  `costUsd === measureBudgetUsage(events).costUsd`, at every point of the
  journal, crash windows included. `test/loop-guards.test.ts` pins this.

Where the budget can still say something different, by design:

- **Pricing hooks.** The projection has no price list. With `priceModelCall`
  or `priceInterruptedCall`, `measureBudgetUsage()` prices calls the
  projection lists as unpriced, and its `costUsd` is then higher.
- **Scope.** The projection folds the whole journal. A budget with
  `scope: "run"` counts only the current run.
- **Tokens.** For a rejected response the budget counts the tokens in
  `responseTelemetry`, while the projection's token sums read the zero
  placeholder in `telemetry`
  ([GUARDS.md](GUARDS.md#tokens-and-prompt-caching)).

`modelCalls` and `stopReasons` are unchanged: they count every
`model.call.completed` event that has telemetry, thrown attempts included.

Before version 3, `unpricedModelCalls` counted every `model.call.completed`
with no `costUsd`. That included thrown attempts, which the budget treats as
free, and left out calls lost to a crash, which it does not, and `costUsd`
left out the cost of a rejected response.

## Sources

- Anthropic, [Prompt caching](https://platform.claude.com/docs/en/build-with-claude/prompt-caching):
  `cache_control` placement on tools, system, and message blocks; the
  four-breakpoint limit; longer lifetimes first; thinking and empty text
  blocks; the `usage` fields and `cache_creation` split; the 20-block
  lookback.
- OpenRouter, [Prompt caching](https://openrouter.ai/docs/guides/best-practices/prompt-caching):
  `cache_control` on text content parts; `"ttl": "1h"`; `cached_tokens` and
  `cache_write_tokens` under `prompt_tokens_details`; sticky routing and
  `session_id`; no per-block `cache_control` on the Responses API.
- OpenRouter, [Create a chat completion](https://openrouter.ai/docs/api/api-reference/chat/create-a-chat-completion):
  the request schema allowing `cache_control` on text parts of system, user,
  assistant, and tool messages and on function tools.
