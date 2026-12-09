# Scope: what belongs in the kernel

Harness Kernel is the durable core that every agent harness needs, and
nothing else. This page is the test for whether a change belongs here or in
a library built on top, and the single list of what the kernel leaves out.

## The test

A change belongs in the kernel only when all five hold.

1. **It is a durable contract, or the smallest mechanism that enforces one.**
   An event, a receipt, a storage or queue port, a pure derived view, a
   provider-neutral encoding.
2. **Every harness needs it, whatever the task.** Coding, research, browser,
   scheduled, and multi-agent harnesses would all use it.
3. **It carries no policy.** It takes a host hook or host data and records
   facts. It never decides what is allowed, what is good, or what to show.
4. **It needs no runtime dependency** and, in the portable core, no Node
   built-in.
5. **It can be pinned by a contract or conformance test.**

If any one fails, build it as a separate library that implements the kernel's
ports and hooks. Keeping the kernel small is what lets the libraries around
it change freely.

## Where each concern lives

| Concern             | In the kernel                                                                | Outside the kernel                                                          |
| ------------------- | ---------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| Permissions         | The authorization gate in the loop and the journaled decisions               | Rules, modes, approval screens, classifiers                                 |
| Budgets             | The budget stop and its event                                                | Price tables, currencies, per-user quotas                                   |
| Prompt caching      | Normalized cache usage, cache hints in encoders, the context fingerprint     | Request-level cache keys, keep-alive pings, lifetime strategy               |
| Providers           | Normalizing replies and encoding canonical messages per provider family      | SDK lifecycle, retry policy, model registries and prices                    |
| Prompts and context | The context computed from the journal, compaction events, the `project` hook | Prompt management, summarizing, retrieval, vector databases                 |
| Tools               | `ToolDefinition`, `ActionExecutor`, `ActionInvocation`, `ActionReceipt`      | Every actual tool: files, shell, web, browser, MCP clients                  |
| Run record          | Events for feedback, verdicts, the starting environment, and file changes    | Checks, judges, datasets, benchmarks, capturing environments, diffing files |
| Export              | The ATIF trajectory export                                                   | Importers for other tools' transcripts; exporters with a dependency         |
| Viewing             | The static transcript viewer under `/node`                                   | Interactive viewers and dashboards                                          |
| Storage             | The ports, the memory and filesystem adapters, the conformance checks        | SQLite, Postgres, object stores, browser storage                            |
| Queues and workers  | The work queue port, leases, fencing, continuations, mailboxes               | Schedulers, lock services, autoscaling, workflow engines                    |
| Sandbox, secrets    | Nothing                                                                      | Sandboxes, credential vaults, network policy                                |
| Channels and apps   | Nothing                                                                      | Chat bridges, remote control, web and mobile front ends                     |

The kernel side of these rows is specified in [GUARDS.md](GUARDS.md)
(permissions, budgets), [TELEMETRY.md](TELEMETRY.md) (cost figures, the
context fingerprint), [CACHING.md](CACHING.md), [PROVIDERS.md](PROVIDERS.md),
[CONCEPTS.md](CONCEPTS.md) (context, compaction), [LOOP.md](LOOP.md) (the
loop), [MODEL-AND-TOOLS.md](MODEL-AND-TOOLS.md) (the model call and tools),
[CUTOFF.md](CUTOFF.md), [RECORD.md](RECORD.md), [EXPORT.md](EXPORT.md),
[INSPECTING.md](INSPECTING.md) (the viewer), [STORAGE.md](STORAGE.md),
[ORCHESTRATION.md](ORCHESTRATION.md), and [MAILBOX.md](MAILBOX.md).

## What stays with the host

Each guide describes the kernel's side of a concern. This is the host's
side, in one list.

- **Calling the model.** The HTTP or SDK call, credentials, timeouts and
  rate limits, and which errors are worth a retry. The system prompt's place
  in the request, any request field the config does not hold, and encodings
  for files and for other providers.
- **Tools.** Every tool, its input validation, and making its effects safe
  to repeat. Browsers, sandboxes and other tool resources, and their cleanup
  between sessions.
- **Driving the loop.** When to call the loop again after each outcome, and
  whether to. Establishing the result of an interrupted tool call
  (`reconcileAction`). Deadlines: the loop has no clock, so use `signal`,
  `shouldCheckpoint` and the retry hook. Which tool may finish a run, and
  where the final answer is stored.
- **Limits.** Every limit and its size: turns, the budget, the output limit
  (`maxOutputTokens`), the bound on cut-off turns, and what happens after a
  `limited` outcome. Whether the model is told of them
  ([GUARDS.md](GUARDS.md#the-model-does-not-see-the-limits)). The wording of
  the continue message and of a malformed call's result.
- **Approvals.** The rules, and who or what may approve. Showing a request
  to someone, storing the answer, and calling the loop again with it. The
  meaning and verification of a `grant`.
- **Prices and totals.** Prices for calls the provider did not price,
  currency, and quotas per user or tenant. Totals across a parent session
  and its children, or across every session of a user.
- **Context.** Compaction summaries, retrieval and prompt management.
- **Prompt caching.** Request-level cache fields, cache lifetime, keep-alive
  and a stable prefix
  ([CACHING.md](CACHING.md#what-a-cache-hit-needs-from-the-host)). Acting on
  a context fingerprint.
- **Configs.** Storing and comparing them. The config-change marker records
  that the ID or version changed, not what changed or whether the change is
  allowed.
- **The run record.** Capturing the environment and enforcing what it
  describes. Detecting file changes and computing digests and diffs. Running
  checks and judges, deciding what counts as a pass, rating scales and
  evaluator naming.
- **Storage.** The choice of database, and writing and qualifying its
  adapters. Backups, retention and deletion. Access control and encryption.
- **Queues and workers.** The choice of queue and cloud. Polling,
  concurrency and scaling. Workflow order and dependencies between steps.
  How workers obtain credentials.

## Sibling libraries

None of these is published yet. They are the intended shapes: pieces that
are valuable on their own, each its own library, so a harness takes only
what it needs. Each would depend on the kernel and, where it can be avoided,
not on the others.

- browser tools and their recording;
- a tool shelf (base tools, a tool contract, an MCP client);
- a permission layer that implements the kernel's authorization gate;
- sandbox adapters;
- a model gateway (registry, retries, keep-alive) around the kernel's
  provider converters;
- an interactive viewer that reads a kernel storage bundle;
- an evaluation bench that writes `evaluation.recorded` events;
- database storage adapters that pass `checkHarnessStorage()`;
- importers that turn other tools' transcripts into kernel journals.

None of these may require a change to an existing kernel contract. If one
seems to, the missing piece is usually a new event type or a new optional
hook, which is an addition.

## How the kernel changes

- **By addition only.** New event types, new optional fields, new optional
  hooks, new modules. Existing events, fields, and default behavior stay as
  they are.
- **Opt-in behavior.** A new loop feature does nothing unless the host sets
  its option. With none of the opt-in loop options set, a loop call
  journals and returns what version 0.3.1 did
  ([CONCEPTS.md](CONCEPTS.md#invariants) has the exact rule, its
  exceptions, and the options).
- **Fail loud.** A new encoder path either encodes or throws. A new hook that
  throws ends the loop call `failed` with the error journaled.
- **Absence is representable.** A new result type can say "nothing found" or
  "could not evaluate" as a value distinct from failure. A new measurement
  reports an unknown quantity as unknown, never as zero.

[AGENTS.md](../AGENTS.md) turns these rules into steps for adding an event, a
loop option, a derived view, or an export.
