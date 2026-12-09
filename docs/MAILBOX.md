# Session mailboxes

A mailbox carries messages between sessions that run independently. A parent
can send a note to a child session. A child can send progress, a question or
its final result to the parent. Both directions use the same `MailboxStore`.

The rule that makes this safe: senders write to the mailbox, and only the
recipient's own writer appends to the recipient's journal. That writer is the
loop call running on the recipient, or between loop calls the process that
holds the session. A message that arrives while the recipient's model is
answering waits in the mailbox. It does not change the journal under the
running loop, so the loop's conditional appends keep working.

## What ships

| Component                    | What it does                                                                 |
| ---------------------------- | ---------------------------------------------------------------------------- |
| `MailboxStore`               | The port: send, look up, read in order, acknowledge, list pending recipients |
| `MemoryMailboxStore`         | Adapter that keeps mail in memory, for one instance                          |
| `FileMailboxStore` (`/node`) | Adapter that keeps mail in one file, for one writing process                 |
| `runAgentLoop({ mailbox })`  | Moves pending mail into the recipient's journal between turns                |
| `receiveMailbox()`           | Does the same between loop calls                                             |
| `waitForMailbox()`           | Waits, with a timeout, until a session has pending mail                      |
| `checkMailboxStore()`        | Conformance checks for an adapter                                            |

The mailbox is a separate port. It is not part of the `HarnessStorage` bundle
([STORAGE.md](STORAGE.md#ports-outside-the-bundle)); you create one and pass
it where it is needed. Each mailbox declares its own
`StorageComponentProfile`. An adapter for SQLite, Postgres or a remote service
implements the same interface.

## The message contract

```ts
import {
  MemoryMailboxStore,
  type MailboxMessage,
} from "@sagapranav/harness-kernel";

const mailbox = new MemoryMailboxStore();

const note: MailboxMessage = {
  id: "research-42:note-1",
  senderSessionId: "session-parent",
  recipientSessionId: "session-child",
  createdAt: "2026-01-01T10:00:00.000Z",
  body: {
    type: "message",
    content: [{ type: "text", text: "Please investigate enterprise pricing." }],
  },
};
await mailbox.send(note);
```

- **IDs.** A message ID is unique within one mailbox store. To retry a send
  whose response you did not get, send exactly the same message again: the
  same ID, `createdAt`, body and metadata.
- **Repeated sends.** Sending an identical message returns the existing
  record, even after delivery. A different message under the same ID throws
  `MailboxConflictError`.
- **Optional fields.** `replyToMessageId` links a reply to an earlier message.
  `metadata` carries your own data. The store does not check that the sessions
  or messages you refer to exist.
- **Body types.** A `message` body holds text, image and file blocks; images
  and files are artifact references. A `child_result` body holds a
  `ChildResult`. A mailbox body cannot carry a tool call, an assistant
  message or a system instruction.
- **What the recipient's model sees.** A user-role message. Its first text
  block names the sender and the message ID, so every provider encoder
  carries them to the model; the same data is in the message metadata, and
  the whole message as sent is in the journal event. The user role does not
  mean a human wrote it and gives the message no authority.
- **Authentication.** Session IDs route mail. They do not prove who is
  sending. Your host decides who may send, read and acknowledge, and checks
  that a sender is related to the recipient in the way you allow.

The store gives each accepted message a `MailboxRecord`: a `sequence` that
increases across the whole store, an `acceptedAt` timestamp, and a status of
`pending` or `delivered`. The order of acceptance, the sender's `createdAt`
and the position in the recipient's journal are three separate things. Mail
that arrives late is appended at the end of the journal, never inserted
earlier.

## Using a mailbox with the loop

```ts
// Fragment: assumes session, config, journal, model, actions and sessions from your host.
const mailbox = new MemoryMailboxStore();

const outcome = await runAgentLoop({
  sessionId: session.id,
  config,
  journal,
  mailbox,
  maxMailboxMessagesPerTurn: 100,
  model,
  actions,
  project: () => sessions.project(session.id),
});
```

Before each turn the loop calls `beforeTurn`, then moves up to
`maxMailboxMessagesPerTurn` pending messages (default 100) into the journal
through its own writer, then computes the context. Mail that arrives during a
model call or a tool call waits for the next turn. Because each batch has a
limit, a sender that never stops cannot keep the next model call from
starting. When the loop starts, it repairs interrupted actions before it
receives any mail.

When the model gives a final answer and mail is pending, the loop journals
the answer, receives a batch, and takes another turn, within `maxTurns`. A
message can arrive just after that check, so your host needs a way to
find pending mail later (see
[Waiting, monitoring and waking](#waiting-monitoring-and-waking)). A loop call
that ends at a turn limit or a deadline leaves the remaining mail pending for
the next one.

`delivered` means the message is in the recipient's journal. It does not mean
the model has read it or acted on it. If the process stops straight after a
delivery, the next loop call finds the message in the journal. If you pass
your own `project` function, it must include delivered messages for the model
to see them; it may also summarize or filter them on purpose.

While a loop call is running on the recipient, no other process may call
`receiveMailbox()` or `completeChild()` for that session, and your
`beforeTurn` must not append mail itself: each of these writes to the journal
behind the loop's back. Pass the `mailbox` option and let the loop do it.

Between loop calls, the process that owns the session can receive mail
directly:

```ts
// Fragment: assumes sessionId, journal and mailbox from your host.
await receiveMailbox({ sessionId, journal, mailbox, maxMessages: 100 });
```

`receiveMailbox()` appends with a conditional append. Its optional `append`
callback lets a recipient that already has a writer (as the loop does) supply
it; the callback must keep the head check and the journal lease, and it does
not make a second concurrent writer safe. If a journal write fails, the
message is not acknowledged and stays pending.

Mail does not interrupt. A model response that asked for tools runs those
tools before a new note is received. A session that is checkpointed because
an action needs reconciling stays checkpointed, and receives no mail until
the action is reconciled. Urgent notes, cancellation and whether a new
message may authorize an action are decisions for your host.

## Child results and parent notes

A child's final result travels as a `child_result` body, which carries the
same `ChildResult` that `SessionManager.completeChild()` takes:

```ts
// Fragment: assumes mailbox, and the child and parent SessionDescriptors.
await mailbox.send({
  id: `${child.id}:final-result`,
  senderSessionId: child.id,
  recipientSessionId: parent.id,
  createdAt: child.createdAt, // the same on every retry
  body: {
    type: "child_result",
    result: {
      childSessionId: child.id,
      status: "completed",
      noneFound: true,
      evidenceRefs: [],
      artifactRefs: [],
    },
  },
});
```

`senderSessionId` must equal `result.childSessionId`. The mailbox and the loop
do not read the session catalog, so check in your host that the sender really
is a child of the recipient before you accept the send.

Delivery appends a `child.completed` event, with `noneFound`, the confidence,
and the evidence and artifact references intact. This is the same event that
`completeChild()` writes. When each way of returning a result is right is in
[ORCHESTRATION.md](ORCHESTRATION.md#returning-a-childs-result).

If the recipient's journal already holds an identical completion for that
child, written directly or under another message ID, delivery reuses that
event and appends nothing. A different conclusion for the same child fails,
and the message stays pending until your host intervenes. A child's
completion is final: send progress as ordinary `message` bodies.

[`examples/mailbox-handoff.ts`](../examples/mailbox-handoff.ts) runs two
children that receive notes from a parent and return findings while the
parent is in the middle of a tool call, with the mailbox saved to disk.

## Crash recovery and delivery guarantees

The receiver works with a journal and a mailbox that share no transaction. It
does four things, in this order:

1. Read a limited batch of pending messages.
2. Look for each message's ID in the recipient's whole journal, including
   events that a compaction has summarized.
3. If it is absent, append it through the recipient's writer.
4. Only after the append has committed, acknowledge the message with a
   delivery receipt: the event's ID, sequence and timestamp, and the session.

| Interruption                                            | What happens next                                                   |
| ------------------------------------------------------- | ------------------------------------------------------------------- |
| The send did not commit                                 | Send the same message again                                         |
| The send committed and its response was lost            | Sending again returns the accepted record                           |
| The worker died with mail pending                       | Reopen the store and list the pending recipients                    |
| The journal append failed or conflicted                 | The mail stays pending; regain ownership of the session, then retry |
| The append committed and the acknowledgement was lost   | The receiver finds the event and acknowledges without appending     |
| The acknowledgement committed and its response was lost | The mail is delivered; a retry changes nothing                      |
| Delivered, and the model has not seen it yet            | The next loop call on the session reads it from the journal         |
| The delivered message was later compacted               | The journal lookup finds it, so it is not appended twice            |

Delivery may be attempted more than once, but a message enters the recipient's
journal exactly once, provided the recipient has one writer at a time. The
kernel does not promise that the model reads it once or acts on it once. Keep
journals whole and keep message IDs stable for as long as a retry is possible.

A database adapter that holds both the journal and the mailbox can append and
acknowledge in one transaction. The ports do not offer that, so two store
calls made one after the other are never atomic, and the order above is what
makes them safe.

`acknowledge()` checks that the delivery receipt matches the message's
recipient, and rejects a receipt that differs from one already stored. The
mailbox cannot verify that the event exists in a journal held elsewhere, so
only the recipient's side of the handoff should call it.

## Waiting, monitoring and waking

```ts
// Fragment: assumes mailbox, the parent SessionDescriptor, and an AbortSignal named signal.
const update = await waitForMailbox(mailbox, parent.id, {
  timeoutMs: 30_000,
  pollIntervalMs: 250,
  signal,
});
// update.status: "available" (with records), "timeout" or "cancelled"
```

`waitForMailbox()` resolves as soon as the session has any pending mail,
including mail accepted before the wait began. It does not acknowledge
anything and does not touch a journal. It polls the store instead of relying
on a notification, so mail that arrives between two checks is seen on the
next one. The defaults are a 30-second timeout and a 250 ms poll. The timeout
measures elapsed time in the process; a store read that hangs is not cut
short, so give your adapter its own time limit.

The wait lives in one process. After a restart, wait again. The kernel does
not store wait conditions such as "all children", does not restart a stopped
session, and does not start a worker for each message. A scheduler that wakes
sessions when mail arrives should do the following:

1. Store, durably, which session and work item is waiting and on what.
2. At startup and at intervals, call `pendingRecipients()` to find mail whose
   notification was missed. Treat a notification only as a hint to look at
   the store.
3. Start one loop call per recipient however many messages arrived, and take
   the session's journal lease first. Pending mail does not lift a
   checkpoint that waits for an approval or a reconciliation.
4. Keep the work item recoverable until the recipient's loop call has
   finished. Once mail is delivered it no longer appears in the pending scan,
   so from then on recovery depends on the queue or on your own record.
5. Check for mail once more as the session goes idle, so that a message that
   arrived during its last turn is not left waiting.

`WorkQueue.checkpoint()` requeues a continuation and counts it against
`maxContinuations`. It is not a way to wait: checkpointing again and again to
poll an empty mailbox uses up the continuations. A completed work item is not
reopened by enqueuing its ID again, so each later wake needs its own stable
work ID ([ORCHESTRATION.md](ORCHESTRATION.md#work-items)).

To monitor, read `MailboxStore.read()` for delivery status, `WorkQueue.get()`
for the state of the work, and the journal for what the session did.
`afterSequence` is a position in acceptance order. It does not report a later
change to an older record, so call `get(messageId)` again to see whether a
message was acknowledged. A receiver must read pending mail from the
beginning, as `receiveMailbox()` does, and never skip past an unacknowledged
message.

## Storage adapters

`MemoryMailboxStore` keeps mail in memory. Its `snapshot()` method and its
constructor argument let tests and adapters save and restore its state; they
do not make it durable.

```ts
import { FileMailboxStore } from "@sagapranav/harness-kernel/node";

const mailbox = new FileMailboxStore("./harness-data/mailbox");
```

`FileMailboxStore` keeps everything in one `mailbox.json` file. Changes made
through one instance run one at a time. Each save writes a new temporary
file, syncs it, renames it over the old file, and syncs the directory and its
parent. Temporary files left by a crash are ignored. A committed file that is
corrupt, or that has an unknown version, throws when the store reads it.

Use one writing process per root. The store reads and rewrites the whole
file, so a second writing process loses updates without an error
([STORAGE.md](STORAGE.md#sharing-a-file-root-between-processes)), and its
cost grows with the amount of mail; it suits local work and
serves as a reference for the contract. It needs a persistent filesystem
with atomic rename and directory sync. It has no locks across processes, no
replication, no backups and no cleanup of old mail. Other processes may open
the committed file to read it. Several writers need a database adapter.

A SQL adapter needs a unique message ID, an index on recipient, sequence and
status, an immutable JSON payload, and a delivery receipt that is written
once. Assigning the acceptance sequence and inserting the row must be one
atomic step that also makes rows visible in sequence order; a plain sequence
generator does not guarantee commit order. `acknowledge()` must check the
recipient and compare any existing receipt in the same atomic step. Copy
every input before the first `await`, and return copies.

Run `checkMailboxStore(adapter)` in an isolated namespace, or pass `mailbox`
to `checkOrchestration()`. The checks cover the contract. Your own tests must
also cover process crashes, persistence, concurrent writers and journal
leases for your deployment.

## Integration checklist

- Keep a message's ID and `createdAt` the same on every retry.
- Check the sender's authority and its relation to the recipient before you
  accept a send.
- Report a send as accepted only after the store has saved it.
- Let only the recipient's writer move mail into its journal, with its
  conditional or fenced append.
- Append first, acknowledge second.
- Keep the work item recoverable between the acknowledgement and the model
  call that reads the message.
- Treat a pending scan as a reason to look, not as permission to resume a
  session that waits on something else.
- Keep four states apart: accepted, delivered, included in a context, acted
  on.
- Decide what your host does about urgent notes, failed children, timeouts
  and the end of a run.
