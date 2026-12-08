// Run with:
//   npm install && npm run build && node dist/examples/forked-review.js
//
// A parent session reviews an implementation over two turns. A child is then
// forked at a chosen point in the parent's history: after the first answer,
// before the second question. The child runs the loop on its own journal and
// its model is shown the parent's messages up to that point, though none of
// them is copied. Its "found nothing" result returns to the parent as one
// observation.
import {
  SessionManager,
  createMemoryStorage,
  runAgentLoop,
  userMessage,
  type ActionExecutor,
  type CanonicalMessage,
  type ImmutableRunConfig,
} from "@sagapranav/harness-kernel";
import { scriptedModel } from "@sagapranav/harness-kernel/testing";

const storage = createMemoryStorage();
const journal = storage.journal;
const sessions = new SessionManager(storage.journal, storage.sessions);

const config: ImmutableRunConfig = {
  id: "forked-review-v1",
  version: 1,
  // A literal, not the clock: a config is stored once under its id and
  // compared whole, so a new timestamp on restart would be a conflict.
  createdAt: "2026-01-01T00:00:00.000Z",
  provider: { provider: "example", model: "deterministic-demo" },
  tools: [],
};
// Neither session has tools, so nothing is ever executed.
const actions: ActionExecutor = {
  async execute() {
    throw new Error("this example has no tools");
  },
};
const lines = (messages: CanonicalMessage[]) =>
  messages.map(
    (message) =>
      `  ${message.role}: ` +
      message.content
        .map((block) => (block.type === "text" ? block.text : block.type))
        .join(" "),
  );

// ---- The parent: two questions, two answers ----

const parent = await sessions.create(config, {
  purpose: "Own the final review",
});
const parentModel = scriptedModel([
  "It handles the empty list and a single element.",
  "It is O(n log n); the merge step allocates once per level.",
]);
await journal.append(parent.id, userMessage("Is this sort correct?"));
await runAgentLoop({
  sessionId: parent.id,
  config,
  journal,
  model: parentModel,
  actions,
});
await journal.append(parent.id, userMessage("And how fast is it?"));
await runAgentLoop({
  sessionId: parent.id,
  config,
  journal,
  model: parentModel,
  actions,
});

// ---- The fork: at a chosen event, not at the end ----

// Any event of the parent's journal can be the fork point. Without
// `atEventId` it is the parent's last event, and the child would inherit the
// whole conversation. Here it is the parent's first answer.
const parentEvents = await journal.read(parent.id);
const firstAnswer = parentEvents.find(
  (event) =>
    event.type === "message.appended" &&
    (event.data as { message: CanonicalMessage }).message.role === "assistant",
)!;
const child = await sessions.fork(parent.id, config, {
  atEventId: firstAnswer.id,
  purpose: "Find evidence that the correctness claim is wrong",
});
console.log(
  `forked at event ${firstAnswer.sequence} of ${parentEvents.length}:`,
  child.forkEventId === firstAnswer.id,
);

// ---- The child: its own journal, the parent's context ----

await journal.append(
  child.id,
  userMessage("Try to break that claim. Report a counterexample or none."),
);
const childModel = scriptedModel(["I found no counterexample."]);
const outcome = await runAgentLoop({
  sessionId: child.id,
  config,
  journal,
  model: childModel,
  actions,
  // Without this the loop projects the child's journal alone. With it the
  // child's context is the parent's through the fork event, then its own.
  project: () => sessions.project(child.id),
});
console.log("child run:", outcome);

console.log("the child's model was shown:");
console.log(lines(childModel.seen[0]!).join("\n"));
console.log(
  "the parent's later question is not in it:",
  !childModel.seen[0]!.some((message) =>
    message.content.some(
      (block) => block.type === "text" && block.text === "And how fast is it?",
    ),
  ),
);
console.log(
  "events in the child's own journal:",
  (await journal.read(child.id)).map((event) => event.type),
);

// ---- The result: one observation in the parent ----

await sessions.completeChild(parent.id, {
  childSessionId: child.id,
  status: "completed",
  noneFound: true,
  confidence: 0.8,
  evidenceRefs: [],
  artifactRefs: [],
});
console.log("the parent's context now:");
console.log(lines((await sessions.project(parent.id)).messages).join("\n"));
