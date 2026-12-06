# The run record

A transcript says what an agent did. Improving an agent also needs to know
what it started from, what it changed, and what anyone thought of the result.
The kernel defines four event types for that, with typed data and validating
builders, and one projection over them.

| Event                  | Records                                  | Builder                  | Data key           |
| ---------------------- | ---------------------------------------- | ------------------------ | ------------------ |
| `environment.recorded` | The starting conditions of a run         | `environmentEvent()`     | `data.environment` |
| `workspace.changed`    | One file change, attributed to an action | `workspaceChangeEvent()` | `data.change`      |
| `feedback.recorded`    | A rating, label, comment, or correction  | `feedbackEvent()`        | `data.feedback`    |
| `evaluation.recorded`  | One verdict from a check or a judge      | `evaluationEvent()`      | `data.evaluation`  |

All four are `trace` events with `affectsContext: false`. They never reach
the model: `projectContext()` ignores them, and because each record sits
under its own data key, its evidence references do not leak into the
context's `evidenceRefs` either. The names are in `EVENT_TYPES`
(`environmentRecorded`, `workspaceChanged`, `feedbackRecorded`,
`evaluationRecorded`).

The kernel defines the vocabulary only. It does not capture environments,
diff workspaces, run checks, or call judges. A host does those and appends
the result:

```ts
import { evaluationEvent } from "@sagapranav/harness-kernel";

await journal.append(
  sessionId,
  evaluationEvent({
    evaluator: { kind: "code", id: "unit-tests", version: "1.4.0" },
    target: { sessionId },
    outcome: "evaluated",
    scores: { passedTests: 41, failedTests: 0 },
    passed: true,
    evidenceRefs: [testLogArtifact],
  }),
);
```

Each builder takes the record and an optional `turnId` for the event
envelope (default `null`), validates the record, and returns an
`AppendEventInput`. Invalid input throws a `TypeError` naming the field. The
same checks are exported as `assertEnvironmentRecord()`,
`assertWorkspaceChange()`, `assertFeedbackRecord()`, and
`assertEvaluationRecord()`. Every record must be plain JSON.

Do not append to a session while `runAgentLoop()` is running it; the loop is
the sole writer for the duration of a run. Record between runs, or keep
records about a session in another journal (see
[Targets](#targets-and-where-to-record)).

## Shared shapes

### `RecordTarget`

What a feedback or evaluation record is about.

| Field       | Type     | Required | Meaning                             |
| ----------- | -------- | -------- | ----------------------------------- |
| `sessionId` | `string` | yes      | The session the record is about     |
| `eventId`   | `string` | no       | One event in that session's journal |
| `turnId`    | `string` | no       | One turn in that session            |

With only `sessionId`, the record is about the session as a whole.

### `ArtifactRef`

Diffs, snapshots, logs, and judge transcripts are stored in an
`ArtifactStore` and referenced by their SHA-256 `ArtifactRef`, as everywhere
else in the kernel. Builders reject a malformed reference.

## `environment.recorded`

The conditions a run started from, so a result can be reproduced or two runs
compared. Record it once, before the first turn. Every field is optional. An
omitted field means "not captured", never a default, and `environmentEvent({})`
is a valid statement that nothing was captured.

| Field               | Type                                             | Meaning                                                   |
| ------------------- | ------------------------------------------------ | --------------------------------------------------------- |
| `imageDigest`       | `string`                                         | Container or VM image digest, e.g. `sha256:…`             |
| `repository`        | `{ commit: string; url?: string; ref?: string }` | The checked-out commit, and optionally its remote and ref |
| `uncommittedDiff`   | `ArtifactRef`                                    | Diff of uncommitted changes on top of `repository.commit` |
| `workspaceSnapshot` | `ArtifactRef`                                    | An archive of the starting workspace                      |
| `resourceLimits`    | `ResourceLimits`                                 | Named numeric limits (below)                              |
| `networkPolicy`     | `NetworkPolicy`                                  | What the run could reach (below)                          |
| `harness`           | `{ name: string; version: string }`              | The agent system that ran the session                     |
| `metadata`          | `object`                                         | Anything else, as plain JSON                              |

`ResourceLimits` has the conventional keys `cpuCores`, `memoryBytes`,
`diskBytes`, and `wallClockMs`, and accepts any other name. Every value must
be a non-negative number.

`NetworkPolicy` is `{ mode: "none" | "allowlist" | "open"; allowedHosts?: string[] }`.
`allowlist` requires `allowedHosts`; use `[]` for none.

The record describes the policy that applied. Enforcing it is the host's job.

`harness` is also what `toAtifTrajectory()` uses for the required ATIF agent
name and version when the caller does not pass one (see
[EXPORT.md](EXPORT.md)).

## `workspace.changed`

One file change, tied to the action that made it. One event per file.

| Field          | Type             | Required | Meaning                                                  |
| -------------- | ---------------- | -------- | -------------------------------------------------------- |
| `path`         | `string`         | yes      | The file, in whatever path convention the host uses      |
| `invocationId` | `string`         | yes      | The `ActionInvocation.invocationId` that made the change |
| `beforeSha256` | `string \| null` | no       | SHA-256 of the content before the action                 |
| `afterSha256`  | `string \| null` | no       | SHA-256 of the content after the action                  |
| `diff`         | `ArtifactRef`    | no       | The change itself                                        |
| `metadata`     | `object`         | no       | Anything else, as plain JSON                             |

A digest has three states, and they mean different things:

- a 64-character lowercase hex string: the file had this content;
- `null`: the file did not exist (so `beforeSha256: null` is a creation and
  `afterSha256: null` is a deletion);
- omitted: the digest was not captured.

Both digests `null` is rejected, since a file absent before and after did not
change. `invocationId` is required because an unattributed change cannot be
traced to a cause; it matches the `invocation` in the `action.started` and
`action.completed` events of the same journal.

## `feedback.recorded`

An opinion about a session, turn, or event, from a person, a model, or code.

| Field             | Type                                                  | Required | Meaning                                     |
| ----------------- | ----------------------------------------------------- | -------- | ------------------------------------------- |
| `target`          | `RecordTarget`                                        | yes      | What the feedback is about                  |
| `author`          | `{ kind: "human" \| "model" \| "code"; id?: string }` | yes      | Who gave it                                 |
| `kind`            | `"rating" \| "label" \| "comment" \| "correction"`    | yes      | What sort of feedback                       |
| `value`           | `number \| string \| boolean \| null`                 | yes      | The scalar value; `null` when there is none |
| `comment`         | `string`                                              | no       | Free text                                   |
| `correctedOutput` | `ContentBlock[]`                                      | no       | What the output should have been            |
| `correctedAction` | `{ name: string; input: unknown }`                    | no       | What the tool call should have been         |
| `metadata`        | `object`                                              | no       | Anything else, as plain JSON                |

`value` is always present so that "no value" is stated rather than implied.
Each kind adds one requirement:

| `kind`       | Requirement                                          |
| ------------ | ---------------------------------------------------- |
| `rating`     | `value` is a number or a boolean (thumbs up or down) |
| `label`      | `value` is a non-empty string                        |
| `comment`    | `comment` is a non-empty string                      |
| `correction` | `correctedOutput` or `correctedAction` is present    |

`correctedOutput`, when given, is a non-empty array of canonical content
blocks, and each block must carry the fields of its type: a `text` block its
`text`, an `image` or `file` block a valid `artifact`, a `tool_call` its
`id`, `name`, and `input`, and so on. An empty array, a block with fields
missing, or a block of an unknown type is rejected. `correctedAction` needs a
tool `name` and an `input`.

The kernel sets no rating scale. Put the scale in `metadata` if readers need
it.

## `evaluation.recorded`

One verdict from one evaluator: a test suite, a rubric judged by a model, or
a human reviewer.

| Field          | Type                                                  | Required | Meaning                                      |
| -------------- | ----------------------------------------------------- | -------- | -------------------------------------------- |
| `evaluator`    | `EvaluatorRef`                                        | yes      | Who or what judged (below)                   |
| `target`       | `RecordTarget`                                        | yes      | What was judged                              |
| `outcome`      | `"evaluated" \| "not_evaluated"`                      | yes      | Whether a verdict was reached                |
| `scores`       | `Record<string, number \| boolean \| string \| null>` | yes      | Named scores; `{}` when there are none       |
| `passed`       | `boolean`                                             | no       | The pass/fail verdict                        |
| `explanation`  | `string`                                              | no       | The reasoning, or why no verdict was reached |
| `evidenceRefs` | `ArtifactRef[]`                                       | yes      | Checkable evidence; `[]` when there is none  |
| `metadata`     | `object`                                              | no       | Anything else, as plain JSON                 |

`EvaluatorRef`:

| Field        | Type                           | Required | Meaning                                              |
| ------------ | ------------------------------ | -------- | ---------------------------------------------------- |
| `kind`       | `"code" \| "model" \| "human"` | yes      | The sort of evaluator                                |
| `id`         | `string`                       | yes      | Stable identity; the projection keys on it           |
| `version`    | `string`                       | yes      | Version of the check, rubric, or guideline           |
| `model`      | `ProviderRef`                  | no       | The judging model                                    |
| `promptHash` | `string`                       | no       | Digest of the judge prompt that produced the verdict |

`version`, `model`, and `promptHash` exist so two verdicts can be compared
knowing whether the same judge produced them.

### "Could not evaluate" is not a failing score

An evaluator that crashes, times out, or gets an unparseable judge response
has not found the work wanting. Recording that as `passed: false` or a score
of `0` would corrupt every aggregate built on it. So absence has its own
representation, at two levels:

- `outcome: "not_evaluated"` says the evaluator reached no verdict. It must
  carry an `explanation` and must not carry `passed`.
- a `null` score says that one named score could not be computed, while the
  others stand.

An `evaluated` record must carry at least one non-null score or a `passed`
verdict. With neither it says nothing was computed, which is a
`not_evaluated` record; `scores: { accuracy: null }` without `passed` is
rejected for that reason. `passed` may be omitted when an evaluator reports
scores and leaves the verdict to someone else.

`evidenceRefs` is required so that a verdict without evidence says so with
an explicit `[]`. Treat such a verdict as a claim, not a verification.

## Targets and where to record

A record names its target, so it can live in any journal:

- in the target session's own journal, between runs, which keeps a session
  and what was said about it together; or
- in another journal, such as a reviewer's or an evaluation run's session,
  when the target is still running or records are produced elsewhere.

`evaluationProjection` folds only records whose `target.sessionId` is the
journal's own session. Records about another session are counted in
`otherSessionTargets` and otherwise left alone, so a judge's session does not
inherit the verdicts it issued.

## `evaluationProjection`

A `ProjectionDefinition` (name `evaluation`, version 1), used like
`telemetryProjection`:

```ts
import {
  evaluationProjection,
  foldProjection,
} from "@sagapranav/harness-kernel";

const { state } = foldProjection(sessionId, events, evaluationProjection);
if (state.passed === null) {
  // nothing has reached a pass/fail verdict yet
}
```

State (`EvaluationSummary`):

| Field                         | Meaning                                                                  |
| ----------------------------- | ------------------------------------------------------------------------ |
| `feedback.total`              | Feedback records about this session                                      |
| `feedback.byKind`             | Count per `kind`, e.g. `{ rating: 3, comment: 1 }`                       |
| `feedback.byAuthorKind`       | Count per author kind                                                    |
| `evaluations.total`           | Evaluation records about this session                                    |
| `evaluations.evaluated`       | Records with `outcome: "evaluated"`                                      |
| `evaluations.notEvaluated`    | Records with `outcome: "not_evaluated"`                                  |
| `evaluations.passed`          | Records with `passed: true`                                              |
| `evaluations.failed`          | Records with `passed: false`                                             |
| `evaluations.byEvaluatorKind` | Count per evaluator kind                                                 |
| `latestByEvaluator`           | The latest `evaluated` record of each evaluator, keyed by `evaluator.id` |
| `latestAbstentionByEvaluator` | The latest `not_evaluated` record of each evaluator, keyed the same way  |
| `passed`                      | The overall flag (below)                                                 |
| `otherSessionTargets`         | Records in this journal about a different session; not folded            |
| `unreadable`                  | Feedback or evaluation events whose data this version could not validate |

The counts cover every record. Both maps hold one `EvaluationVerdict` per
evaluator: `eventId`, `sequence`, `timestamp`, `evaluator`, `target`,
`outcome`, `passed` (`boolean | null`), `scores`, `explanation` when given,
and `evidenceRefs`.

In `latestByEvaluator`, a later `evaluated` record from the same evaluator ID
replaces the earlier one, whatever its target, so a re-run that reaches a
result supersedes the run before it. That includes a re-run that reports
scores without a `passed` verdict: it is that evaluator's current evaluation.
An evaluator that scores many turns of one session separately should fold its
own projection or use one ID per target.

A `not_evaluated` record never replaces an evaluated one. If a check fails
and its re-run times out, the failure is still the last thing the check
found, and it stays in `latestByEvaluator`. The abstention goes to
`latestAbstentionByEvaluator`. When an evaluator's abstention has a higher
`sequence` than its verdict, the verdict is the last one known but the most
recent run did not confirm it.

`passed` is computed over `latestByEvaluator`:

- `false` when any of them has `passed: false`;
- `true` when at least one has `passed: true` and none is `false`;
- `null` when none has a pass/fail verdict: nothing was evaluated, every
  evaluator has only abstained, or evaluators reported scores only.

`not_evaluated` never makes the flag `false` and never clears a `false`. Read
`evaluations.notEvaluated` and `latestAbstentionByEvaluator` to see which
evaluators abstained.

[`examples/guarded-agent.ts`](../examples/guarded-agent.ts) records an
environment, a rating, a passing check, and a judge that abstained, then
prints this state.

Like every projection, this is a pure fold. It is derived, never
authoritative, and can be rebuilt from the journal at any time. Events of
other types, including types written by a newer version of the kernel or by
the application, leave the state untouched. A `feedback.recorded` or
`evaluation.recorded` event with data this version cannot validate is
counted in `unreadable` instead of throwing, and stays in the journal.
