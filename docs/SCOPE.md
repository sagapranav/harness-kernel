# Scope: what belongs in the kernel

Harness Kernel is the durable core that every agent harness needs, and
nothing else. This page is the test for whether a change belongs here or in a
library built on top.

## The test

A change belongs in the kernel only when all five hold.

1. **It is a durable contract, or the smallest mechanism that enforces one.**
   An event, a receipt, a storage or execution port, a pure projection, a
   provider-neutral encoding.
2. **Every harness needs it, whatever the task.** Coding, research, browser,
   scheduled and multi-agent harnesses would all use it.
3. **It carries no policy.** It takes a host hook or host data and records
   facts. It never decides what is allowed, what is good, or what to show.
4. **It needs no runtime dependency** and, in the portable core, no Node
   built-in.
5. **It can be pinned by a contract or conformance test.**

If any one fails, build it as a separate library that implements the kernel's
ports and hooks. Keeping the kernel small is what lets the libraries around
it change freely.

## Where each concern lives

| Concern           | In the kernel                                                                                               | Outside the kernel                                                       |
| ----------------- | ----------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| Permissions       | The authorization hook in the loop and the journaled decision                                               | Rules, modes, approval screens, classifiers                              |
| Budgets           | The budget stop and its event                                                                               | Price tables, per-user quotas                                            |
| Prompt caching    | Normalized cache usage, cache hints in encoders, the context fingerprint                                    | Request-level cache keys, keep-alive pings, lifetime strategy            |
| Providers         | Normalizing responses and encoding canonical messages per provider family                                   | SDK lifecycle, retry policy, model registries and prices                 |
| Tools             | `ToolDefinition`, `ActionExecutor`, invocations and receipts                                                | Every actual tool: files, shell, web, browser, MCP clients               |
| Run record        | Events for feedback, evaluations, the starting environment and workspace changes; the evaluation projection | Checks, judges, datasets, benchmarks                                     |
| Export            | The ATIF trajectory projection                                                                              | Importers for other tools' transcripts; exporters that need a dependency |
| Viewing           | The static reference viewer under `/node`                                                                   | Interactive viewers and dashboards                                       |
| Storage           | The ports, the memory and filesystem references, the conformance suites                                     | SQLite, Postgres, object stores, browser storage                         |
| Execution         | The work queue contract, leases, fencing, continuations, mailboxes                                          | Schedulers, autoscaling, workflow engines                                |
| Sandbox, secrets  | Nothing                                                                                                     | Sandboxes, credential vaults, network policy                             |
| Channels and apps | Nothing                                                                                                     | Chat bridges, remote control, web and mobile front ends                  |

The kernel side of these rows is specified in [GUARDS.md](GUARDS.md)
(permissions, budgets, the context fingerprint), [CACHING.md](CACHING.md),
[PROVIDERS.md](PROVIDERS.md), [RECORD.md](RECORD.md), [EXPORT.md](EXPORT.md),
[STORAGE.md](STORAGE.md), and [ORCHESTRATION.md](ORCHESTRATION.md).

## Sibling libraries

Pieces that are valuable on their own are published as their own libraries,
so a harness takes only what it needs. Each depends on the kernel and, where
it can be avoided, not on the others. Typical examples:

- browser tools and their recording;
- a tool shelf (base tools, a tool contract, an MCP client);
- a permission layer that implements the kernel's authorization hook;
- sandbox adapters;
- a model gateway (registry, retries, keep-alive) around the kernel's
  adapters;
- an interactive run viewer that reads a kernel storage bundle;
- an evaluation bench that writes `evaluation.recorded` events;
- database storage adapters that pass `checkHarnessStorage()`;
- importers that turn other tools' transcripts into kernel journals.

None of these may require a change to an existing kernel contract. If one
seems to, the missing piece is usually a new event type or a new optional
hook, which is an addition.

## How the kernel changes

- **By addition only.** New event types, new optional fields, new optional
  hooks, new modules. Existing events, fields and default behavior stay as
  they are.
- **Opt-in behavior.** A new loop feature does nothing unless the host sets
  its option. With no new option set, the event sequence is unchanged.
- **Fail loud.** A new encoder path either encodes or throws. A new hook that
  throws ends the run with the error journaled.
- **Absence is representable.** A new result type can say "nothing found" or
  "could not evaluate" as a value distinct from failure. A new measurement
  reports an unknown quantity as unknown, never as zero.

[AGENTS.md](../AGENTS.md) turns these rules into steps for adding an event, a
loop hook, a projection, or an export.
