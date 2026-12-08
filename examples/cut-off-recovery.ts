// Run with:
//   npm install && npm run build && node dist/examples/cut-off-recovery.js
//
// What the loop does when the model's output is cut off at the output limit,
// with the two 0.3.2 options off and on.
//
// A reply can be cut off in two places. In the middle of an answer: the text
// simply stops, with stop reason `length`. Or in the middle of a tool call:
// the arguments are half a JSON document and cannot be run. By default the
// loop stops in both cases and leaves the decision to the host. With
// `continueAfterOutputLimit` it asks the model for the rest of the answer;
// with `recoverMalformedToolCalls` it answers the broken call with an error
// result so the model can send it again. Neither has a bound unless the
// host sets `maxConsecutive`; the last scenario sets one, so a model that
// is cut off every time ends the run instead of being asked for ever.
//
// The models here are scripts, so the example runs offline and prints the
// same thing every time.
import {
  MemoryJournalStore,
  runAgentLoop,
  userMessage,
  type ActionExecutor,
  type AgentLoopOptions,
  type CanonicalMessage,
  type ImmutableRunConfig,
} from "@sagapranav/harness-kernel";
import {
  fixedRuntime,
  scriptedModel,
  type ScriptedReplyInput,
} from "@sagapranav/harness-kernel/testing";

const config: ImmutableRunConfig = {
  id: "cut-off-recovery-v1",
  version: 1,
  // A literal, not the clock: a config is stored once under its id and
  // compared whole, so a new timestamp on restart would be a conflict.
  createdAt: "2026-01-01T00:00:00.000Z",
  provider: { provider: "example", model: "deterministic-demo" },
  tools: [
    {
      name: "write_file",
      description: "Write a file.",
      inputSchema: {
        type: "object",
        properties: { path: { type: "string" }, content: { type: "string" } },
        required: ["path", "content"],
      },
    },
  ],
};

/** Runs one scripted session and prints its outcome and transcript. */
async function scenario(
  title: string,
  script: ScriptedReplyInput[],
  options: Partial<AgentLoopOptions> = {},
): Promise<void> {
  const runtime = fixedRuntime();
  const journal = new MemoryJournalStore(runtime);
  const written: string[] = [];
  const actions: ActionExecutor = {
    async execute(invocation) {
      const input = invocation.call.input as { path: string };
      written.push(input.path);
      return {
        invocationId: invocation.invocationId,
        status: "succeeded",
        content: [{ type: "text", text: `wrote ${input.path}` }],
      };
    },
  };
  await journal.append("demo", userMessage("Write the report.", { runtime }));
  const outcome = await runAgentLoop({
    sessionId: "demo",
    config,
    journal,
    model: scriptedModel(script, { runtime }),
    actions,
    runtime,
    ...options,
  });

  console.log(`\n== ${title}`);
  console.log("outcome:", outcome);
  for (const event of await journal.read("demo")) {
    if (event.type !== "message.appended") continue;
    const message = (event.data as { message: CanonicalMessage }).message;
    const status = message.metadata?.status;
    const text = message.content
      .map((block) =>
        block.type === "text"
          ? block.text
          : block.type === "tool_call"
            ? `[call ${block.name}${block.inputParseError === undefined ? "" : ", arguments did not parse"}]`
            : block.type === "tool_result"
              ? `[result${block.isError ? ", error" : ""}] ${block.content
                  .map((part) => (part.type === "text" ? part.text : part.type))
                  .join(" ")}`
              : `[${block.type}]`,
      )
      .join(" ");
    console.log(
      `  ${message.role}${typeof status === "string" ? ` (${status})` : ""}: ${text}`,
    );
  }
  console.log("files written:", written);
}

// ---- 1. An answer cut off at the output limit ----

const cutOffAnswer: ScriptedReplyInput[] = [
  { text: "The report has three parts. First,", stopReason: "length" },
  " the summary. Second, the findings. Third, the next steps.",
];

// Off: the run checkpoints. The host decides what to say next; nothing was
// appended on its behalf, and the second reply is never asked for.
await scenario("answer cut off, continueAfterOutputLimit off", cutOffAnswer);

// On: the loop appends a user message asking for the rest and takes another
// turn. The two halves are separate assistant messages in the journal.
await scenario("answer cut off, continueAfterOutputLimit on", cutOffAnswer, {
  continueAfterOutputLimit: true,
});

// ---- 2. A tool call cut off inside its arguments ----

// A normalizer reports such a call with `inputParseError` and the raw text
// it received; the kernel's own normalizers do this for all three providers.
const cutOffCall: ScriptedReplyInput[] = [
  {
    toolCalls: [
      {
        id: "call-1",
        name: "write_file",
        input: { raw: '{"path":"report.md","content":"# Report\\n\\nFirst' },
        inputParseError: "Unterminated string in JSON at position 48",
      },
    ],
    stopReason: "length",
  },
  {
    toolCalls: [
      {
        id: "call-2",
        name: "write_file",
        input: { path: "report.md", content: "# Report" },
      },
    ],
  },
  "The report is written.",
];

// Off: the response is rejected as a protocol error and the run fails. The
// broken call is not journaled as a message and nothing is executed.
await scenario("tool call cut off, recoverMalformedToolCalls off", cutOffCall);

// On: the call is journaled as it arrived, is not run, and gets an error
// result that says why. The model sends a complete call on the next turn.
await scenario("tool call cut off, recoverMalformedToolCalls on", cutOffCall, {
  recoverMalformedToolCalls: true,
});

// The wording of that error result is the host's to choose.
await scenario("the same, with the host's own wording", cutOffCall, {
  recoverMalformedToolCalls: {
    message: ({ call, stopReason }) =>
      `${call.name} was not run (output stopped: ${stopReason}). Write the file in two smaller calls.`,
  },
});

// ---- 3. Cut off every time: the bound ends the run ----

// A model that never fits its answer in the output limit. The loop has no
// bound of its own: without `maxConsecutive` (or a budget) it would ask
// again until the host cancels. With the bound set, here 2, the run ends
// `limited` with kind `output_limit` after that many continuations in a
// row, which the host can tell from a finished run by the status.
const alwaysCutOff: ScriptedReplyInput[] = [
  { text: "Part one,", stopReason: "length" },
  { text: " part two,", stopReason: "length" },
  { text: " part three,", stopReason: "length" },
  { text: " part four,", stopReason: "length" },
];
await scenario("cut off every time, bound of 2", alwaysCutOff, {
  continueAfterOutputLimit: { maxConsecutive: 2 },
});
