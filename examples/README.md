# Examples

Runnable programs that use the package the way a host does: each imports
`@sagapranav/harness-kernel` by name and prints what it did. All but one use
a stand-in for the model, so they need no network and no key.

## Running them

```bash
npm install          # also builds
npm run examples     # builds, then runs every example that needs no network
```

`npm run examples` runs each example in its own process and fails if one
exits with an error or prints nothing. `npm run check` and CI run the same
set, so an example that stops working fails the build.

To run one, build and name its compiled file:

```bash
npm run build && node dist/examples/basic-agent.js
```

In a project that installed the package, the compiled examples are in
`node_modules/@sagapranav/harness-kernel/dist/examples/` and run the same
way.

## The examples

| Example                                                  | What it shows                                                                        | Needs a key          |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------ | -------------------- |
| [`basic-agent.ts`](basic-agent.ts)                       | One session, one tool, a hand-written model invoker and executor                     | No                   |
| [`provider-normalization.ts`](provider-normalization.ts) | OpenAI and Anthropic responses normalized, then one transcript encoded for each      | No                   |
| [`cut-off-recovery.ts`](cut-off-recovery.ts)             | A cut-off answer and a cut-off tool call, with the two recovery options off and on   | No                   |
| [`guarded-agent.ts`](guarded-agent.ts)                   | The gate allowing, denying and holding calls; a budget stop; records; an ATIF export | No                   |
| [`forked-review.ts`](forked-review.ts)                   | A child forked at an earlier point of its parent, returning "found nothing"          | No                   |
| [`manager-workers.ts`](manager-workers.ts)               | A tool that spawns a child session, a queue, a worker host, the result coming back   | No                   |
| [`mailbox-handoff.ts`](mailbox-handoff.ts)               | Two children exchanging notes and findings with a parent through a mailbox           | No                   |
| [`durable-worker.ts`](durable-worker.ts)                 | A queue delivery, a journal lease, a deadline checkpoint, and a continuation         | No                   |
| [`render-viewer.ts`](render-viewer.ts)                   | A parent and a child session rendered to `session-viewer.html`                       | No                   |
| [`openrouter-streaming.ts`](openrouter-streaming.ts)     | A streaming model invoker against OpenRouter's Chat Completions endpoint             | `OPENROUTER_API_KEY` |

Two examples write files. `render-viewer.ts` writes `session-viewer.html`
to the current folder (`npm run examples` runs it in a temporary folder).
`mailbox-handoff.ts` uses file storage under a temporary folder of its own.

`openrouter-streaming.ts` is compiled by the build and skipped by
`npm run examples`. To run it:

```bash
OPENROUTER_API_KEY=... node dist/examples/openrouter-streaming.js
```

`OPENROUTER_MODEL` picks the model; the default is `openai/gpt-4o-mini`.

`run-all.ts` is the runner behind `npm run examples`, not an example.

## A reading order

The table is in this order. Start with `basic-agent.ts`: it is the
[README quickstart](../README.md#quickstart) with the model invoker and the
executor written out. Each later example adds one layer.

1. `basic-agent.ts`, then [docs/LOOP.md](../docs/LOOP.md).
2. `provider-normalization.ts`, before writing a real model invoker
   ([docs/PROVIDERS.md](../docs/PROVIDERS.md)).
3. `cut-off-recovery.ts` and `guarded-agent.ts`, for the loop options most
   hosts turn on ([docs/CUTOFF.md](../docs/CUTOFF.md),
   [docs/GUARDS.md](../docs/GUARDS.md)).
4. `forked-review.ts` and `manager-workers.ts`, for child sessions
   ([docs/LOOP.md](../docs/LOOP.md#running-a-child-session)).
5. `mailbox-handoff.ts` and `durable-worker.ts`, for work spread over
   processes ([docs/MAILBOX.md](../docs/MAILBOX.md),
   [docs/ORCHESTRATION.md](../docs/ORCHESTRATION.md)).
6. `render-viewer.ts`, to read a finished session as a page
   ([docs/INSPECTING.md](../docs/INSPECTING.md)).
7. `openrouter-streaming.ts`, when you have a key.

Every example with a fixed config `id` writes the config's `createdAt` as a
literal timestamp. Do the same in your own code
([docs/STORAGE.md](../docs/STORAGE.md#the-session-catalog)).
