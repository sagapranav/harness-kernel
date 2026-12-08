# Record events: environment, file changes, feedback, and evaluations

The journal is the record of what an agent did. Four more facts about a run
are known only to the [host](CONCEPTS.md#glossary): the environment it
started from, the files it changed, what a person or a program thought of the
result, and how checks or judges scored it. The kernel defines one event type
for each, a builder that validates it, and one summary of the feedback and
evaluations. These four are the record events; the module is named `record`.

| Event                  | Records                                  | Builder                  | Fields                                     |
| ---------------------- | ---------------------------------------- | ------------------------ | ------------------------------------------ |
| `environment.recorded` | The conditions a run started from        | `environmentEvent()`     | [EVENTS.md](EVENTS.md#environmentrecorded) |
| `workspace.changed`    | One file change and the action behind it | `workspaceChangeEvent()` | [EVENTS.md](EVENTS.md#workspacechanged)    |
| `feedback.recorded`    | A rating, label, comment, or correction  | `feedbackEvent()`        | [EVENTS.md](EVENTS.md#feedbackrecorded)    |
| `evaluation.recorded`  | One verdict from a check or a judge      | `evaluationEvent()`      | [EVENTS.md](EVENTS.md#evaluationrecorded)  |

The loop never writes these events and the model never sees them: all four
are `trace` events with `affectsContext: false`. Each record sits under its
own data key (`data.environment`, `data.change`, `data.feedback`,
`data.evaluation`), so its evidence references stay out of the context's
`evidenceRefs` too.

The kernel defines the events and nothing more. Capturing an environment,
diffing a workspace, running checks, and calling judges are the host's work.

## Append a record

Each builder takes the record and an optional `turnId` for the envelope
(default `null`), validates the record, and returns the input for
`journal.append()`:

```ts
import {
  KERNEL_VERSION,
  environmentEvent,
  evaluationEvent,
  feedbackEvent,
  workspaceChangeEvent,
  type ArtifactRef,
  type JournalStore,
} from "@sagapranav/harness-kernel";

/** Before the first loop call. */
export async function recordStart(journal: JournalStore, sessionId: string) {
  await journal.append(
    sessionId,
    environmentEvent({
      repository: { commit: "4f2a9c1", ref: "main" },
      networkPolicy: { mode: "none" },
      harness: { name: "my-harness", version: "1.2.0" },
      metadata: { kernelVersion: KERNEL_VERSION },
    }),
  );
}

/** After a loop call has returned. */
export async function recordResult(
  journal: JournalStore,
  sessionId: string,
  invocationId: string, // from an action.started event of this session
  testLog: ArtifactRef, // from storage.artifacts.put(...)
) {
  await journal.append(
    sessionId,
    workspaceChangeEvent({
      path: "src/parser.ts",
      invocationId,
      beforeSha256: null, // the file did not exist
      afterSha256:
        "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
    }),
  );
  await journal.append(
    sessionId,
    feedbackEvent({
      target: { sessionId },
      author: { kind: "human", id: "reviewer-7" },
      kind: "rating",
      value: true,
    }),
  );
  await journal.append(
    sessionId,
    evaluationEvent({
      evaluator: { kind: "code", id: "unit-tests", version: "1.4.0" },
      target: { sessionId },
      outcome: "evaluated",
      scores: { passedTests: 41, failedTests: 0 },
      passed: true,
      evidenceRefs: [testLog],
    }),
  );
}
```

A builder throws a `TypeError` that names the bad field. The same checks are
exported as `assertEnvironmentRecord()`, `assertWorkspaceChange()`,
`assertFeedbackRecord()`, and `assertEvaluationRecord()`. Every record must
be plain JSON. Large things (diffs, snapshots, logs, judge transcripts) go in
the artifact store, and the record holds their `ArtifactRef`.

## When to append

Append between loop calls: before the first one, or after one has returned.
While `runAgentLoop()` is running a session it is the only writer of that
journal. Every append it makes names the event it expects to be the head, so
an event appended by anyone else in the meantime makes the loop's next append
throw `JournalConflictError`.

For the same reason an `ActionExecutor` cannot append `workspace.changed` at
the moment it changes a file. Keep the change (in memory, or in the receipt's
`metadata`) and append the events when the loop call returns.

To record something about a session that is still running, append to a
different journal; see [Targets](#targets).

## Rules for each record

### Environment

Record the environment once, before the first turn, so a result can be
reproduced and two runs compared. Every field is optional. An omitted field
means "not captured", never a default, and `environmentEvent({})` is a valid
statement that nothing was captured. What is given is checked: `repository`
needs a `commit`, `harness` needs a `name` and a `version`, every resource
limit is a non-negative number, and a `networkPolicy` with
`mode: "allowlist"` needs `allowedHosts` (use `[]` for none).

`harness` names the host's own program. `KERNEL_VERSION` is the version of
this package; the example stores it in `metadata`, so a journal says which
kernel wrote it.

The record describes the policy that applied. Enforcing it is the host's
work. `toAtifTrajectory()` reads `harness` for the agent name and version
when its caller passes none ([EXPORT.md](EXPORT.md)).

### File changes

Write one `workspace.changed` event per file. `invocationId` is required: a
change is attributed to the action that made it, and the ID matches the
`invocation` in that action's `action.started` and `action.completed` events.
Each digest has three states:

| `beforeSha256` or `afterSha256`     | Meaning                                                         |
| ----------------------------------- | --------------------------------------------------------------- |
| 64 lowercase hexadecimal characters | The file had this content                                       |
| `null`                              | The file did not exist: created (`before`) or deleted (`after`) |
| omitted                             | The digest was not captured                                     |

A change with both digests `null` is rejected: a file absent before and after
did not change.

### Feedback

`value` is always present, so "no value" is stated (`null`) and not implied.
Each kind adds one requirement:

| `kind`       | Requirement                                          |
| ------------ | ---------------------------------------------------- |
| `rating`     | `value` is a number or a boolean (thumbs up or down) |
| `label`      | `value` is a non-empty string                        |
| `comment`    | `comment` is a non-empty string                      |
| `correction` | `correctedOutput` or `correctedAction` is present    |

`correctedOutput` is a non-empty array of content blocks, and each block
must carry the fields of its type (a `text` block its `text`, a `tool_call`
its `id`, `name`, and `input`). A block of an unknown type is rejected.
`correctedAction` needs a tool `name` and an `input`. The kernel sets no
rating scale; put the scale in `metadata` if readers need it.

### Evaluations

One event is one verdict from one evaluator: a test suite, a rubric judged by
a model, or a human reviewer. `evaluator.id` is its stable identity, and it
is the whole of it: `kind`, `version`, `model`, and `promptHash` describe
the evaluator, so that two verdicts can be compared knowing whether the
same judge produced them, and are not part of who it is. Keep IDs unique
across kinds, for example with the kind as a prefix (`code/outputs-exist`,
`model/outputs-exist`). [The evaluation summary](#the-evaluation-summary)
says what a shared ID does.

`evidenceRefs` is required, so a verdict without evidence says so with an
explicit `[]`. Treat such a verdict as a claim, not a verification. `passed`
may be omitted when an evaluator reports scores and leaves the verdict to
someone else.

## "Could not evaluate" is not a failure

An evaluator that crashes, times out, or gets an unreadable reply from its
judge has not found the work wanting. Recording that as `passed: false` or a
score of 0 would corrupt every total built on it. Absence therefore has its
own form, at two levels:

- `outcome: "not_evaluated"` says the evaluator reached no verdict. It must
  carry an `explanation` and must not carry `passed`.
- A `null` score says that one named score could not be computed, while the
  others stand.

```ts
import { evaluationEvent } from "@sagapranav/harness-kernel";

export const judgeTimedOut = (sessionId: string) =>
  evaluationEvent({
    evaluator: { kind: "model", id: "rubric-judge", version: "3" },
    target: { sessionId },
    outcome: "not_evaluated",
    scores: {},
    explanation: "The judge did not answer within 60 seconds.",
    evidenceRefs: [],
  });
```

An `evaluated` record must carry at least one non-null score or a `passed`
verdict. With neither it says nothing was computed, which is what
`not_evaluated` is for; `scores: { accuracy: null }` without `passed` is
rejected for that reason.

## Targets

Feedback and evaluations name what they are about with a `target`: a
`sessionId`, and optionally one `eventId` or `turnId` in that session. With
only `sessionId` the record is about the session as a whole. Because a
record names its target, it can live in either of two journals:

- the target session's own journal, between loop calls, which keeps a
  session and what was said about it together; or
- another journal, such as a reviewer's session, when the target is still
  running or the records are produced elsewhere.

The evaluation summary counts only records whose `target.sessionId` is the
journal's own session. A record about another session is counted in
`otherSessionTargets` and otherwise left alone, so a judge's session does not
inherit the verdicts it issued.

## The evaluation summary

`evaluationProjection` (name `evaluation`, version 1) folds a journal's
`feedback.recorded` and `evaluation.recorded` events into an
`EvaluationSummary`. It is a derived view (a projection, in the code) and can
be rebuilt from the journal at any time.

```ts
import {
  evaluationProjection,
  foldProjection,
  type JournalEvent,
} from "@sagapranav/harness-kernel";

/** true, false, or null when nothing has reached a pass or fail verdict. */
export function sessionPassed(
  sessionId: string,
  events: JournalEvent[],
): boolean | null {
  return foldProjection(sessionId, events, evaluationProjection).state.passed;
}
```

| Field                         | Type                                | Meaning                                                       |
| ----------------------------- | ----------------------------------- | ------------------------------------------------------------- |
| `feedback.total`              | `number`                            | Feedback records about this session                           |
| `feedback.byKind`             | `Record<string, number>`            | Count per `kind`, such as `{ rating: 3, comment: 1 }`         |
| `feedback.byAuthorKind`       | `Record<string, number>`            | Count per author kind                                         |
| `evaluations.total`           | `number`                            | Evaluation records about this session                         |
| `evaluations.evaluated`       | `number`                            | Records with `outcome: "evaluated"`                           |
| `evaluations.notEvaluated`    | `number`                            | Records with `outcome: "not_evaluated"`                       |
| `evaluations.passed`          | `number`                            | Records with `passed: true`                                   |
| `evaluations.failed`          | `number`                            | Records with `passed: false`                                  |
| `evaluations.byEvaluatorKind` | `Record<string, number>`            | Count per evaluator kind                                      |
| `latestByEvaluator`           | `Record<string, EvaluationVerdict>` | Each evaluator's latest `evaluated` record, by `evaluator.id` |
| `latestAbstentionByEvaluator` | `Record<string, EvaluationVerdict>` | Each evaluator's latest `not_evaluated` record                |
| `passed`                      | `boolean \| null`                   | The overall verdict (below)                                   |
| `otherSessionTargets`         | `number`                            | Records in this journal about another session; not counted    |
| `unreadable`                  | `number`                            | Feedback or evaluation events whose data failed validation    |

The counts cover every record about the session. An `EvaluationVerdict` is
the record plus where it came from: `eventId`, `sequence`, `timestamp`,
`evaluator`, `target`, `outcome`, `passed` (`boolean | null`), `scores`,
`explanation` when given, and `evidenceRefs`.

Four rules decide the two maps and the overall verdict:

- **An evaluator is its ID alone.** The maps are keyed by `evaluator.id`,
  whatever the record's `kind` or `version`. A new version of a check
  replaces the old version's verdict, which is the intent. A model judge
  that reuses a code check's ID replaces the code check's verdict too, and
  the overall `passed` then reads the judge's.
- **A later verdict replaces an earlier one.** In `latestByEvaluator`, a later
  `evaluated` record from the same evaluator ID replaces the earlier one,
  whatever its target. A record that reports scores and no `passed` replaces
  the entry as well, with `passed: null`: the evaluator then counts neither
  as passed nor as failed, so such a record after a failure clears the
  failure. An evaluator that scores many turns of one session separately
  should use one ID per target, or fold its own summary.
- **An abstention never replaces a verdict.** If a check fails and its
  re-run times out, the failure is still the last thing the check found, and
  it stays in `latestByEvaluator`. The abstention goes to
  `latestAbstentionByEvaluator`. When an evaluator's abstention has a higher
  `sequence` than its verdict, the verdict is the last one known and the
  most recent attempt did not confirm it.
- **`passed` is computed over `latestByEvaluator`.** It is `false` when any
  entry has `passed: false`, `true` when at least one has `passed: true` and
  none is `false`, and `null` when no entry has a verdict: nothing was
  evaluated, every evaluator only abstained, or evaluators reported scores
  only. A `not_evaluated` record never makes it `false` and never clears a
  `false`.

Events of other types leave the summary untouched. A `feedback.recorded` or
`evaluation.recorded` event whose data fails validation is counted in
`unreadable`, does not throw, and stays in the journal.

[`examples/guarded-agent.ts`](../examples/guarded-agent.ts) records an
environment, a rating, a passing check, and a judge that abstained, then
prints the summary.

## What stays with the host

- Capturing the environment, and enforcing the limits and network policy it
  describes.
- Detecting file changes and computing digests and diffs.
- Running checks and judges, and deciding what counts as a pass.
- Rating scales, evaluator naming, and totals across sessions.
- Withdrawing a verdict. Records are append-only; the way to supersede a
  verdict is a later `evaluated` record from the same evaluator ID.
