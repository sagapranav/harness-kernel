# Prompt caching

Providers bill a repeated prompt prefix at a fraction of the normal input
price when they serve it from their prompt cache. An agent loop resends the
whole conversation on every turn, so cached input is most of the input bill.

The kernel does three things for prompt caching:

1. It records cache usage exactly as each provider reports it, and gives one
   helper that reads those records the same way for every provider.
2. Its encoders place cache breakpoints when the host asks for them.
3. It adds up cache figures for a session in the telemetry summary.

The kernel sends no requests, so cache keys, keep-alive, and the choice of
lifetime are the host's; see
[What a cache hit needs from the host](#what-a-cache-hit-needs-from-the-host).

## Usage fields

Every model call's token counts are journaled as `telemetry.usage` on its
`model.call.completed` event ([EVENTS.md](EVENTS.md#modelcallcompleted)).
`usage` is a `TokenUsage`:

| Field              | Type                             | Meaning                                                              |
| ------------------ | -------------------------------- | -------------------------------------------------------------------- |
| `inputTokens`      | `number`                         | Input tokens exactly as the provider reported them (next section)    |
| `outputTokens`     | `number`                         | Output tokens, including reasoning                                   |
| `cacheReadTokens`  | `number`, optional               | Tokens served from the prompt cache                                  |
| `cacheWriteTokens` | `number`, optional               | Tokens written to the prompt cache, across every lifetime            |
| `reasoningTokens`  | `number`, optional               | Reasoning tokens, a subset of `outputTokens`                         |
| `cacheWrites`      | `{ ttl, tokens }[]`, optional    | Cache writes split by lifetime, such as `{ ttl: "5m", tokens: 148 }` |
| `inputAccounting`  | `InputTokenAccounting`, optional | Set by a custom adapter to declare what `inputTokens` contains       |

### What `inputTokens` means per provider

Providers disagree on whether the input count includes cached tokens. The
normalizers keep each provider's own value.

| Normalizer                   | `telemetry.provider` | `inputTokens` comes from | Includes cache reads and writes? | Accounting        |
| ---------------------------- | -------------------- | ------------------------ | -------------------------------- | ----------------- |
| `fromOpenAIResponse()`       | `openai`             | `usage.input_tokens`     | Yes                              | `cache_inclusive` |
| `fromOpenAIChatCompletion()` | `openai-chat`        | `usage.prompt_tokens`    | Yes                              | `cache_inclusive` |
| `fromAnthropicMessage()`     | `anthropic`          | `usage.input_tokens`     | No                               | `cache_exclusive` |

- **`cache_inclusive` (OpenAI, OpenRouter).** `inputTokens` is the whole
  prompt. `cacheReadTokens` (`cached_tokens`) and `cacheWriteTokens`
  (`cache_write_tokens`), both from the provider's `..._tokens_details`
  object, are subsets of it. OpenRouter documents this one usage shape for
  the models it routes and describes `cache_write_tokens` as "prompt tokens
  written to the cache"; the kernel relies on that wording to treat writes as
  part of `prompt_tokens`.
- **`cache_exclusive` (Anthropic).** `inputTokens` is only the tokens after
  the last cache breakpoint. `cacheReadTokens` (`cache_read_input_tokens`)
  and `cacheWriteTokens` (`cache_creation_input_tokens`) are separate, and
  the whole prompt is the sum of all three.

One request, a 10,000-token prompt with 7,000 tokens read from cache and
2,000 written, is therefore recorded as `inputTokens: 10000` through
OpenRouter and `inputTokens: 1000` through the Anthropic API. Never add or
subtract cache counters by hand; use `cacheUsage()`.

Two details of the normalizers:

- The OpenAI normalizers always write `cacheReadTokens`, `cacheWriteTokens`,
  and `reasoningTokens`, using `0` when the provider sent nothing. The
  Anthropic normalizer omits a counter that is zero. An absent counter
  therefore means "zero or not reported".
- `cacheWrites` is filled only from Anthropic's `usage.cache_creation` object
  (`ephemeral_5m_input_tokens` becomes `"5m"`, `ephemeral_1h_input_tokens`
  becomes `"1h"`, and any other `ephemeral_<ttl>_input_tokens` key keeps its
  `<ttl>`). Lifetimes that wrote nothing are left out, and the entries sum to
  `cacheWriteTokens`. An absent `cacheWrites` means the provider did not
  report the split, not that nothing was written. OpenRouter does not report
  it.

### One reading for every provider

`cacheUsage()` breaks one call's input into three parts that mean the same
thing under either accounting:

```ts
import { cacheUsage, type TokenUsage } from "@sagapranav/harness-kernel";

// The request above, as OpenRouter reports it.
const usage: TokenUsage = {
  inputTokens: 10_000,
  outputTokens: 400,
  cacheReadTokens: 7_000,
  cacheWriteTokens: 2_000,
};

console.log(cacheUsage(usage, "cache_inclusive"));
// {
//   uncachedInputTokens: 1000, // neither read from nor written to the cache
//   cacheReadTokens: 7000,
//   cacheWriteTokens: 2000,
//   totalInputTokens: 10000, // the whole prompt the model processed
//   hitRatio: 0.7, // cacheReadTokens / totalInputTokens
// }
```

| Accounting        | `uncachedInputTokens`        | `totalInputTokens`           |
| ----------------- | ---------------------------- | ---------------------------- |
| `cache_inclusive` | `inputTokens - read - write` | `inputTokens`                |
| `cache_exclusive` | `inputTokens`                | `inputTokens + read + write` |

The three parts are disjoint and sum to `totalInputTokens`. `hitRatio` is
`null` when there was no input.

`cacheUsage()` returns `null` when the usage is not a set of non-negative
integers, or when `cache_inclusive` usage reports more cache tokens than
input tokens: the figures contradict the accounting, and the kernel does not
guess. An accounting other than the two names throws a `TypeError`.

`telemetryCacheUsage(telemetry)` does the same for journaled telemetry. It
picks the accounting with `inputTokenAccounting(telemetry)`:

1. `usage.inputAccounting`, when the adapter declared it;
2. otherwise the built-in normalizer named by `telemetry.provider` (`openai`,
   `openai-chat`, `anthropic`);
3. otherwise `null`. The kernel does not infer an accounting from a provider
   name it does not know.

A call that reports no cache tokens reads the same under either accounting,
so `telemetryCacheUsage()` resolves it for any provider name. That covers the
zero-usage telemetry the loop journals for a model call that threw.

If you write your own adapter, set `usage.inputAccounting` to
`"cache_inclusive"` or `"cache_exclusive"` in the telemetry you return, or
use one of the built-in provider names. Otherwise calls that report cache
tokens are left out of the cache figures as unattributed.

### Where the reported figure is used as it is

Two readers take `inputTokens` as reported, without `cacheUsage()`.

The telemetry summary's top-level `inputTokens` is the plain sum
([TELEMETRY.md](TELEMETRY.md#summary-fields)).

The budget's token bound, `budget.maxTokens` ([GUARDS.md](GUARDS.md)), sums
`inputTokens + outputTokens` and does not read the cache counters. It bounds
reported tokens, not prompt size and not spend:

- Under `cache_inclusive` telemetry, cached tokens count toward the bound.
  Under `cache_exclusive` telemetry only the uncached remainder does, so a
  well-cached session uses its token allowance far more slowly than its
  prompts grow.
- A session that switches provider partway sums two different quantities.
- `budget.exceeded.usage.tokens` and `measureBudgetUsage().tokens` are this
  same sum. Under `scope: "session"` they equal the summary's
  `inputTokens + outputTokens`, except that the budget also counts the tokens
  of a rejected response ([TELEMETRY.md](TELEMETRY.md#the-budget-measures-the-same-way)).
- A model call lost to a crash has no telemetry and adds no tokens.

To bound what a session costs, use `budget.maxCostUsd`. A provider-reported
`costUsd` is the provider's own figure, and a `priceModelCall` hook
receives the whole telemetry, so it can price them at their own rates with
`telemetryCacheUsage(telemetry)`. To bound whole-prompt tokens across
providers, compute the telemetry summary, read `cache.totalInputTokens`, and
stop the loop through its `shouldCheckpoint` option; the kernel has no option
for that bound.

## Cache hints in the encoders

A cache hint asks an encoder to place a breakpoint: the provider caches the
prompt up to that point. Hints are opt-in. Without a `cache` option an
encoder places none.

`CacheHints` has three optional keys, each `"short"` or `"long"`:

| Hint     | Places a breakpoint on                                                       |
| -------- | ---------------------------------------------------------------------------- |
| `tools`  | The last tool definition, which caches every tool                            |
| `system` | The end of the system prompt                                                 |
| `tail`   | The last cacheable block of the message list; it moves forward every request |

`"short"` is the provider's default lifetime (five minutes on Anthropic) and
encodes as `{ "type": "ephemeral" }`. `"long"` is the one-hour lifetime and
encodes as `{ "type": "ephemeral", "ttl": "1h" }`. `cacheControl(ttl)`
returns the same value for a host that needs it elsewhere in a request.

Pass the same hints object to the tool encoder and the message encoder of one
request: to both `toAnthropicTools()` and `toAnthropicInput()`, or to both
`toOpenAIChatTools()` and `toOpenAIChatInput()`. The two are separate pure
functions. The message encoder learns that a tools breakpoint exists, and
its lifetime, only from `cache.tools` in the object it receives.

Two rules hold for every encoder, and each violation throws a `TypeError`:

- The only keys are `tools`, `system`, and `tail`, and the only lifetimes
  are `"short"` and `"long"`.
- Longer lifetimes come first. Providers build the cached prefix in the order
  tools, system, messages, and a one-hour breakpoint may not follow a
  five-minute one. `{ system: "short", tail: "long" }` is rejected.

### Anthropic

```ts
import {
  toAnthropicInput,
  toAnthropicTools,
  type CacheHints,
  type CanonicalMessage,
  type ToolDefinition,
} from "@sagapranav/harness-kernel";

const cache: CacheHints = { tools: "long", system: "long", tail: "short" };

/**
 * The cacheable parts of an Anthropic Messages request. `messages` is the
 * system prompt as a `system`-role message, then `request.context.messages`.
 */
export function anthropicParts(
  tools: ToolDefinition[],
  messages: CanonicalMessage[],
) {
  return {
    tools: toAnthropicTools(tools, { cache }),
    ...toAnthropicInput(messages, { cache }),
  };
}
```

- **`system`.** The encoded system prompt becomes a one-element block array,
  `[{ type: "text", text, cache_control }]`, in place of a string. The text
  is the same. The system prompt must reach the encoder as a `system`-role
  message. It is not in `context.messages`, so the host prepends it
  ([PROVIDERS.md](PROVIDERS.md) shows a complete `ModelInvoker`).
- **`tail`.** `cache_control` goes on the last block of the last message that
  may carry it. Each request therefore reads the prefix the previous request
  wrote and writes a slightly longer one.
- **`tools`.** `toAnthropicTools(tools, { cache })` emits
  `{ name, description, input_schema }` for each tool, in the order given,
  with `cache_control` on the last one. Without `cache` it is a plain tool
  encoder.

`toAnthropicInput()` also enforces Anthropic's documented rules on the whole
sequence the provider will see: the `tools` hint, the system breakpoint,
then every marked block in order, including a block that arrived with its
own `cache_control` (carried in `providerMetadata.raw`).

| Rule                                                     | What the encoder does                                                         |
| -------------------------------------------------------- | ----------------------------------------------------------------------------- |
| Longer lifetimes first, across the sequence              | Throws `ProviderEncodingError` when a one-hour mark follows a five-minute one |
| At most four breakpoints (`MAX_CACHE_BREAKPOINTS`)       | Throws `ProviderEncodingError` above four                                     |
| No breakpoint on a thinking block or an empty text block | Walks the tail backward to the nearest cacheable block                        |
| A hint with nothing to mark                              | Places nothing: no system message, no tools, or no cacheable block            |
| A tail block that is already marked                      | Leaves an identical mark alone; throws on a different one                     |

The cacheable block types are `text`, `image`, `document`, `tool_use`, and
`tool_result`. The tail search also walks past provider-native blocks the
kernel does not know to be cacheable. Signed thinking is echoed
unchanged. No encoder mutates its input or reorders tools; tool order comes
from the config.

With cache hints `toAnthropicInput()` returns `AnthropicCachedInput`
(`system?: string | AnthropicSystemBlock[]`); without them it returns
`AnthropicInput` (`system?: string`).

### OpenRouter and other OpenAI-compatible endpoints

`toOpenAIChatInput(messages, { cache })` and
`toOpenAIChatTools(tools, { cache })` emit the Anthropic-style
`cache_control` that OpenRouter accepts on Chat Completions text parts and
tool definitions:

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
  content-part form, because the mark sits on a text part. Other messages
  keep their string form.
- The mark goes on the message's last text part, so content parts after it
  are outside that breakpoint. This matters for a user message that ends in
  an image, including the one `toolResultImages: "relay"` builds: its last
  text part is the label of its last image, and that image is cached only
  from the next request on.
- **`tools`** adds `cache_control` beside `function` on the last tool.
- When both hints land on one message, it keeps the system breakpoint.

OpenRouter converts these marks for the provider that serves the request.
Its documentation notes that lifetimes are not translated between provider
families, and that a provider with implicit caching (OpenAI, Gemini 2.5,
DeepSeek) needs no marks. Send hints only to endpoints documented to accept
`cache_control`; a strict OpenAI-compatible server may reject the unknown
field.

`toOpenAIInput()` (Responses API) throws a `TypeError` when given a `cache`
option. OpenRouter documents that per-block `cache_control` is not available
through the Responses API, and an encoder that cannot express a hint throws
instead of dropping it.

## Cache health

The telemetry summary has a `cache` section built on `telemetryCacheUsage()`.
Its fields are listed in [TELEMETRY.md](TELEMETRY.md#summary-fields).

```ts
import {
  foldProjection,
  telemetryProjection,
  type CacheHealthSummary,
  type JournalEvent,
} from "@sagapranav/harness-kernel";

export function cacheHealth(
  sessionId: string,
  events: JournalEvent[],
): CacheHealthSummary {
  return foldProjection(sessionId, events, telemetryProjection).state.cache;
}
```

| What you see                                            | What it means                                                                |
| ------------------------------------------------------- | ---------------------------------------------------------------------------- |
| `hitRatio` near 0 on the first call, then climbing      | Healthy: the first call writes, later calls read most of the prompt          |
| `callsWithCacheWrite` near `attributedCalls`, few reads | The prefix changes between requests, or calls outlast the lifetime           |
| No reads and no writes                                  | No breakpoints were sent, or the prompt is below the cacheable minimum       |
| A drop after a `context.compacted` event                | Expected: compaction replaces the prefix, so the next call writes a new one  |
| `unattributedCalls` above 0                             | An adapter reported cache tokens without a known accounting; fix the adapter |

Common causes of a changing prefix are a timestamp or request ID in the
system prompt, reordered tools, and a rewritten earlier message. In that
state the session pays the write premium on every call and never reads.

Cache health says that a prefix stopped being reused. To find which part of
the request changed, run the loop with `fingerprintContext: true`
([TELEMETRY.md](TELEMETRY.md#context-fingerprint)).

## What a cache hit needs from the host

- **Request-level cache fields.** The encoders return messages and tools,
  not requests. Top-level automatic caching (`cache_control` on the request
  body, for which `cacheControl()` gives the value), OpenAI's
  `prompt_cache_key` and `prompt_cache_options`, and OpenRouter's
  `session_id` for sticky provider routing all belong in the request the
  host builds. A stable `session_id` or cache key per session is a good
  default.
- **Whether and how long to cache.** A one-hour write costs more than a
  five-minute one. Whether a session will be idle for more than five minutes
  is a scheduling fact only the host knows.
- **Keep-alive and pre-warming.** A cache entry expires unless a request
  reads it within its lifetime.
- **A stable prefix.** A cache hit needs an identical prefix. Keep
  timestamps, request IDs, and other per-request text out of the system
  prompt and out of earlier messages. Changing tool definitions, thinking
  settings, or the model invalidates the cache. Compaction rewrites the
  prefix once.
- **Minimum length and lookback.** A prefix shorter than the model's minimum
  is processed uncached without an error. Anthropic also looks back only 20
  blocks from a breakpoint for an earlier write; a host that appends more
  than that between two requests needs breakpoints of its own.
- **Concurrency.** A cache entry becomes readable only after the first
  response starts. Parallel child sessions that share a prefix all pay the
  write unless the host staggers them.

The kernel records token counts and the provider-reported `costUsd` when
there is one; what the summary can say about cost is in
[TELEMETRY.md](TELEMETRY.md#cost).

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
