# API index

One line per exported symbol, grouped by subpath. The root import re-exports
every portable module below; `/node` must be imported explicitly. Full
signatures live in the shipped source and `.d.ts` files. Each section names
the guide that specifies the behavior.

## `…/protocol` — canonical types (no runtime code)

- `CanonicalMessage`, `MessageRole`, `Metadata` — provider-neutral message envelope.
- `ContentBlock` = `TextBlock` | `ImageBlock` | `FileBlock` | `ToolCallBlock` | `ToolResultBlock` | `ReasoningBlock` | `ProviderBlock` — message content.
- `ReasoningBlock` / `ReasoningDetail` — model reasoning; `details` preserves provider-native `reasoning_details` (signatures/encrypted content) verbatim for lossless, must-return round-trip.
- `ArtifactRef` — SHA-256 content address (`sha256`, `uri`, `bytes`, `mediaType`).
- `ToolDefinition`, `ProviderRef`, `ImmutableRunConfig` — versioned run configuration.
- `NormalizedModelResponse`, `ModelTelemetry`, `TokenUsage`, `ModelStopReason` — normalized model output; `ModelTelemetry.upstreamProvider` is the upstream an aggregator says served the call (docs/PROVIDERS.md).
- `InputTokenAccounting`, `CacheWriteDetail` — whether `TokenUsage.inputTokens` contains cached tokens (`cache_inclusive` | `cache_exclusive`), and one cache write by lifetime; `TokenUsage` carries them as optional `inputAccounting` and `cacheWrites` (docs/CACHING.md).
- `ModelStreamEvent` — incremental model output deltas for live projections (text, reasoning, tool-call deltas, completion).
- `JournalEvent`, `AppendEventInput`, `EventCategory` — event envelope.
- `ActionInvocation`, `ActionReceipt`, `ActionStatus` — tool-effect intent and receipt; `idempotencyKey` is `<sessionId>:<callId>`, with `#<n>` appended for the n-th reuse of a call id in a session (docs/EVENTS.md); `ActionReceipt.completesRun` marks a result that ends the run, honoured only under the loop's `completeOnReceipt` (docs/GUARDS.md).
- `ActionAuthorization` — the `authorizeAction` hook's decision: `allow` (optional `grant`), `deny` (required `reason`), or `ask` (optional `request`) (docs/GUARDS.md).
- `EvidenceClaim` — verifiable claim with evidence references.
- `SessionDescriptor`, `ChildResult` — session identity and child conclusions (`noneFound` supported).
- `ContextProjection`, `ContextCompaction` — model-facing context shapes.
- `LoopOutcome` — `completed` | `checkpointed` | `failed` | `cancelled` | `limited`; `limited` carries an optional `kind`, `checkpointed` carries `awaiting: "authorization"` and `heldCallIds` when the gate is holding calls, and `completed` carries `completedByCallIds` when a tool result ended the run.
- `LoopLimitKind` — which bound ended a `limited` run: `turns` | `cost` | `tokens` | `actions` | `model_calls` (the loop's `maxTurns` and the `budget` bounds), `malformed_tool_calls` | `output_limit` (the `maxConsecutive` bound of a cut-off option); absent `kind` means turns.
- `RecordTarget` — what a feedback or evaluation record is about: a session, optionally one event or turn (docs/RECORD.md).
- `FeedbackRecord`, `FeedbackAuthor`, `FeedbackKind`, `FeedbackValue` — data of `feedback.recorded`: a rating, label, comment, or correction from a human, model, or code.
- `EvaluationRecord`, `EvaluatorRef`, `EvaluationScore` — data of `evaluation.recorded`: one verdict with evaluator identity, named scores, and evidence; `outcome: "not_evaluated"` and `null` scores keep "could not evaluate" distinct from failing.
- `EnvironmentRecord`, `ResourceLimits`, `NetworkPolicy` — data of `environment.recorded`: the starting conditions of a run; every field optional, omitted means not captured.
- `WorkspaceChange` — data of `workspace.changed`: one file change attributed to an `invocationId`; a `null` digest means the file did not exist.

## `…/journal` — append-only session log

- `JournalStore` — `append` (atomic `expectedHeadId` compare-and-append), `read`, `head`.
- `AppendOptions`, `JournalReadOptions` (`afterSequence`/`throughSequence`) — call options.
- `JournalConflictError` — thrown on a stale `expectedHeadId`.
- `MemoryJournalStore` — linearizing in-memory reference implementation.
- `createJournalEvent`, `assertExpectedJournalHead`, `selectJournalEvents`, `validateChain`, `assertSessionId`, `ValidateChainOptions` — adapter-building helpers.

## `…/execution` — fenced single-writer session leases

- `FencedJournalStore` — `JournalStore` plus `acquireExecutionLease` / `renewExecutionLease` / `releaseExecutionLease` / `appendFenced` (token checked atomically with append).
- `ExecutionLease`, `AcquireExecutionLeaseRequest` — lease shapes with monotonic `fencingToken`.
- `ExecutionLeaseConflictError` — thrown by a stale or expired writer.
- `bindExecutionLease(journal, lease)` — presents fenced appends through the plain `JournalStore` interface the loop consumes.
- `MemoryFencedJournalStore` — single-instance reference implementation.

## `…/artifacts` — content-addressed payload offloading

- `ArtifactStore` — `put` / `get` / `has` with SHA-256 addressing and verified reads.
- `PutArtifactOptions`, `ArtifactIntegrityError` — put metadata; corruption failure.
- `artifactReference`, `artifactBytes`, `assertArtifactRef` — reference construction and validation helpers.
- `MemoryArtifactStore` — reference implementation.

## `…/conformance` — executable adapter contracts

- `checkHarnessStorage(storage, runtime?)` / `assertStorageConformance` — full storage-bundle suite.
- `checkOrchestration({adapter, queue, journal?, runtime?})` / `assertOrchestrationConformance` — queue + fenced-journal suite (pass the `FencedJournalStore` itself; the expiry check needs an advancing clock).
- `checkMailboxStore(mailbox, runtime?)` — mailbox profile, atomic/idempotent send, ordered isolated reads, immutable acknowledgements, and pending-recipient recovery; also available through `checkOrchestration({ mailbox, ... })`.
- `checkJournalStore`, `checkArtifactStore`, `checkProjectionStore`, `checkSessionCatalog`, `checkWorkQueue`, `checkFencedJournalStore`, `checkRuntimeServices` — per-port checks; the journal check includes that reads honor `afterSequence` and `throughSequence`.
- `checkSessionCatalog` also checks `listSessions()` when the adapter has it and otherwise reports one check with `skipped: true` and a `note`.
- `ConformanceCheck` (optional `skipped` and `note` mark a check that did not run because an optional capability is absent; it still has `passed: true`), `StorageConformanceReport`, `OrchestrationConformanceReport`, `StorageConformanceError`, `OrchestrationConformanceError`, `CheckOrchestrationOptions` — report shapes.

## `…/json` — durable JSON discipline

- `assertJsonSerializable` — rejects values that cannot round-trip through JSON.
- `cloneJson` — defensive deep copy.
- `canonicalJson` — stable key-ordered serialization for content hashing.
- `jsonEqual` — semantic equality via canonical form.

## `…/projection` — context and cold views

- `EVENT_TYPES` — canonical event-name constants (see docs/EVENTS.md).
- `AWAITING_AUTHORIZATION_STATUS` — `metadata.status` of the placeholder tool result for a call the authorization gate is holding; never counts as the call's result.
- `projectContext(sessionId, events, options?)` — model-facing context; honors the latest valid, boundary-safe compaction and keeps only the latest tool result per call; the answer to a call the authorization gate held is shown where its placeholder stood.
- `messageEvent`, `compactionEvent` — append-input factories.
- `compactionBoundaryError(sessionId, events, throughEventId)` — null when a compaction boundary is safe.
- `foldProjection`, `ProjectionDefinition`, `ProjectionSnapshot`, `assertProjectionSnapshot` — incremental cold projections over raw events.
- `ProjectionStore`, `MemoryProjectionStore` — replaceable snapshot storage.
- `ProjectContextOptions` — inherited parent messages/evidence for children.

## `…/providers` — OpenAI/Anthropic adapters

- `fromOpenAIResponse`, `fromOpenAIChatCompletion`, `fromAnthropicMessage` — normalize provider payloads (options: `preserveRawResponse`, `rawArtifact`, `preserveProviderMetadata`, `runtime`); the Chat Completions normalizer records OpenRouter's `provider` as `telemetry.upstreamProvider` and `usage.cost_details` as `telemetry.providerMetadata.costDetails`.
- `toOpenAIInput`, `toAnthropicInput` — encode canonical messages to wire shapes; consecutive tool messages merge into one Anthropic user message.
- `toOpenAIChatInput`, `toOpenAIChatTools` — encode messages and tool definitions for Chat Completions / OpenRouter requests.
- `ToolResultImageMode` — `"reject"` (default) | `"relay"`; `toOpenAIChatInput(messages, { toolResultImages: "relay" })` keeps a tool result as text and attaches its images to a user message after the turn's last tool message (docs/PROVIDERS.md).
- `toAnthropicTools(tools, options?)` — encode tool definitions for the Anthropic Messages `tools` array, in the given order.
- `CacheHints`, `CacheTtl` — opt-in prompt-cache breakpoints (`tools`, `system`, `tail`; `"short"` | `"long"`) accepted as `cache` by `toAnthropicInput`, `toAnthropicTools`, `toOpenAIChatInput`, and `toOpenAIChatTools`; `toOpenAIInput` throws if given one (docs/CACHING.md).
- `cacheControl(ttl)` / `CacheControl` — the `cache_control` wire value for a lifetime, for request-level fields the encoders do not build.
- `MAX_CACHE_BREAKPOINTS` — 4; the Anthropic message encoder throws `ProviderEncodingError` above it.
- `AnthropicEncodeOptions`, `OpenAIChatEncodeOptions`, `ToolEncodeOptions` — encoder options that add `cache` to `ProviderEncodeOptions` (the tool encoders take `cache` only); `OpenAIChatEncodeOptions` also has `toolResultImages`.
- `AnthropicCachedInput`, `AnthropicSystemBlock` — `toAnthropicInput()` result when cache hints were passed: `system` may be a one-element block array carrying `cache_control`.
- `inlineArtifactBytes(messages, artifacts)` — resolve image/file `ArtifactRef`s to inline base64 (including images nested in tool results) so the encoders can emit a provider image payload; call it in a `ModelInvoker` before encoding.
- `sseJsonEvents(byteStream)` — parse an SSE byte stream into JSON chunks (skips heartbeats, ends on `[DONE]`).
- `createChatCompletionStreamAccumulator(options?)` / `ChatCompletionStreamAccumulator` — fold OpenAI-style stream chunks into the complete response shape while emitting `ModelStreamEvent`s; `reasoning_details` fragments keep every field.
- `ChatCompletionStreamAccumulatorOptions`, `REASONING_DETAIL_DELTA_FIELDS` — `reasoningDetailDeltaFields` names the `reasoning_details` string fields that arrive as deltas and are concatenated; the default is `["text", "summary"]`.
- `ProviderEncodeOptions` — `unencodable: "throw" | "describe"` (explicit placeholder downgrade); `imageDetail: "auto" | "low" | "high"` sets OpenAI image fidelity (`"low"` ≈ 3× fewer image tokens; ignored by Anthropic); `malformedToolCalls: "throw" | "encode"` sends a tool call that has `inputParseError` with its journaled `input` instead of rejecting the encode (use with the loop's `recoverMalformedToolCalls`).
- `ProviderEncodingError` — thrown instead of silently dropping content.
- `NormalizeProviderOptions`, `AnthropicInput` — option and result shapes.

## `…/runtime` — injectable host services

- `RuntimeServices` — `createId`, `nowIso`, `sha256`.
- `defaultRuntime` — Web Crypto implementation; `createId`, `nowIso`, `sha256` are its bound conveniences.

## `…/loop` — the provider-neutral agent loop

- `runAgentLoop(options)` — repair crash boundaries, then model → tools → model with compare-and-append writes; throws `JournalConflictError` on a foreign write.
- Mailbox loop options: `mailbox`, `maxMailboxMessagesPerTurn` (default 100); messages enter through the loop writer at turn boundaries.
- `AgentLoopOptions` — `sessionId`, `config`, `journal`, `model`, `actions`, plus hooks: `maxTurns` (default 100), `signal`, `beforeTurn`, `shouldCheckpoint`, `project`, `runtime`, `reconcileAction`, `modelRetryDelayMs`, `onModelStream`.
- Guard loop options, all opt-in (docs/GUARDS.md): `authorizeAction` (gate each tool call before `action.started`; the hook gets a copy of the invocation), `budget`, `markConfigChanges` (a `configChange` field on `model.call.started`), `fingerprintContext` (fingerprint fields on `model.call.started`; never fails the run). With none set the event sequence is unchanged.
- `completeOnReceipt` loop option, opt-in (docs/GUARDS.md): when every tool call of a turn succeeded and a receipt is marked `completesRun`, the run ends `completed` with `completedByCallIds` and no further model call; crash recovery applies the same rule from the journal.
- `recoverMalformedToolCalls` loop option, opt-in (docs/GUARDS.md), `boolean | MalformedToolCallRecovery` (`maxConsecutive`, default 3): a response with a tool call whose arguments did not parse is journaled as it arrived; that call is not authorized or executed and gets an error tool result (`metadata.status: "malformed_call"`), the other calls run, and the run continues. More than `maxConsecutive` cut-off turns in a row end the run `limited` with `kind: "malformed_tool_calls"`. Unset, such a response fails the run as before.
- `continueAfterOutputLimit` loop option, opt-in (docs/GUARDS.md), `boolean | OutputLimitContinuation` (`maxConsecutive`, default 3; `message`): a turn with no tool call that stopped with reason `length` is followed by a user message asking the model to continue (`metadata.status: "output_limit_continuation"`) and another turn; past the bound the run ends `limited` with `kind: "output_limit"`. Unset, the run ends `checkpointed` as before.
- `LoopBudget` — `maxCostUsd`, `maxTokens`, `maxActions`, `maxModelCalls` (`model.call.started` events: every attempt, including a call lost to a crash; unlike `maxTurns` it is measured from the journal across invocations), `scope` (`"session"` default | `"run"`), `priceModelCall` (calls with no `costUsd`), `priceInterruptedCall` (calls lost to a crash); checked before each model call.
- `measureBudgetUsage(events, options?)` / `BudgetUsage` — the budget's own measurement of a journal (`costUsd`, `tokens`, `actions`, `modelCalls`, `modelCallsStarted`); calls it could not price are listed in `unpriced`, never counted as free.
- `ModelInvoker`, `ModelRequest`, `ActionExecutor` — the injected policy and action surfaces; `ModelRequest.onStream` is the sink a streaming invoker forwards deltas to.
- `inspectActionState(events)` / `ActionStateInspection` — crash-boundary inspection (`unstartedCalls`, `unresolved`, `missingResults`, plus `awaitingAuthorization` and `deniedWithoutResult` for gated calls; a held call's `requestEventId` is `null` when a crash came before its request was journaled).
- `appendActionReconciliation(journal, invocation, receipt)` — record a host-established terminal receipt outside the loop.

## `…/mailbox` — session communication and handoff

- `MailboxStore` — `send`, `get`, `read`, `acknowledge`, `pendingRecipients`; explicit per-adapter `profile`.
- `MailboxMessage`, `MailboxContentBlock` — immutable attributed observations or final `ChildResult` envelopes.
- `MailboxRecord`, `MailboxDelivery`, `MailboxReadOptions` — acceptance sequence, delivery state/receipt, and monitoring queries.
- `MemoryMailboxStore`, `MailboxSnapshot` — ephemeral reference plus versioned snapshot/restore.
- `MailboxConflictError` — changed envelope, wrong recipient, or conflicting delivery/result.
- `assertMailboxMessage`, `assertMailboxDelivery`, `assertMailboxReadOptions`, `assertMailboxSnapshot` — adapter validation.
- `mailboxEvent(message)` — raw context event; final child results use `child.completed`.
- `receiveMailbox(options)` / `ReceiveMailboxOptions`, `MailboxReceiveResult` — recipient-owned append-before-ack delivery and raw-history deduplication.
- `waitForMailbox(store, recipient, options?)` / `WaitForMailboxOptions`, `MailboxWaitResult` — bounded polling wait; `available` | `timeout` | `cancelled`; no acknowledgement or durable wait registration.

## `…/work` — queue, leases, worker host

- `WorkQueue` — `enqueue` (idempotent/immutable), `get`, `claim`, `heartbeat`, `complete`, `checkpoint`, `fail`, `cancel`.
- `WorkItem`, `WorkDeliveryPolicy`, `WorkRecord`, `WorkState`, `WorkLease`, `ActiveWorkLease` — durable work shapes.
- `ClaimWorkRequest`, `CompleteWorkInput`, `CheckpointWorkInput`, `FailWorkInput`, `WorkCompletion`, `WorkFailure`, `WorkCheckpoint`, `WorkCancellation` — transition inputs/records.
- `WorkItemConflictError`, `WorkLeaseConflictError` — conflicting enqueue; stale lease.
- `WorkerHost` / `WorkerHostOptions` — one bounded delivery per `runOne()`; outcome `idle` | `processed` | `lease_lost`.
- `WorkerRunOutcome`, `WorkResolution`, `WorkHandler`, `WorkHandlerContext` — handler contract (`heartbeat()` extends the visibility lease).
- `MemoryWorkQueue`, `assertWorkItem` — reference queue and validation.

## `…/orchestration` — session-to-queue dispatch

- `SessionWorkDispatcher` — `dispatch` / `forkAndDispatch` with deterministic work IDs and crash-recoverable forks.
- `createSessionRunWork(session, options?)` — builds the `session:<id>:run` work item.
- `DEFAULT_AGENT_WORK_POLICY` — 3 attempts per segment, 12 continuations.
- `SessionRunPayload`, `SessionRunWorkOptions`, `DispatchedSessionRun` — shapes.

## `…/sessions` — configs, sessions, forks

- `SessionManager` — `create`, `fork`, `completeChild`, `project` (inherited-context projection for children).
- `SessionCatalog`, `MemorySessionCatalog` — write-once config/descriptor storage; the optional `listSessions(options?)` pages every descriptor oldest first (docs/STORAGE.md).
- `SessionListOptions`, `SessionListPage`, `DEFAULT_SESSION_PAGE_SIZE` — `{ limit?, cursor? }` in, `{ sessions, nextCursor }` out; `nextCursor: null` ends the listing; the default page is 100.
- `compareSessionOrder(left, right)` — the listing order: the `createdAt` instant, then `id` by code point.
- `selectSessionPage(descriptors, options?)` — adapter-building helper that sorts descriptors and cuts one page with its cursor.
- `CreateSessionOptions`, `ForkSessionOptions` — creation options; `ForkSessionOptions.linkInParent: false` skips the parent `child.started` write when forking inside the parent's own running loop.
- `assertRunConfig`, `assertSessionDescriptor`, `assertChildResult` — validation helpers.

## `…/storage` — bundles and profiles

- `HarnessStorage` — the four ports plus a `StorageProfile`.
- `StorageProfile`, `StorageComponentProfile`, `StorageDurability`, `StorageCoordination` — per-port operational declarations.
- `createMemoryStorage(runtime?)` — complete in-memory bundle.

## `…/telemetry` — built-in cold projection

- `telemetryProjection` / `TelemetrySummary` — rebuildable usage/action/outcome aggregates for `foldProjection`; version 3. `costUsd` sums the costs that were journaled and is a lower bound while `unpricedModelCalls` (calls that may have been billed and have no journaled cost) is above zero; `thrownModelCalls` counts invocations that threw, which are free to the budget and to this projection (`lastModelCallThrown` is fold bookkeeping). With no pricing hook the first two equal `measureBudgetUsage()`'s `costUsd` and `unpriced.length` (docs/CACHING.md).
- `CacheHealthSummary` — the `cache` section: attributed and unattributed calls, uncached/read/write/total input tokens, `hitRatio`, writes by lifetime (docs/CACHING.md).
- `cacheUsage(usage, accounting)` / `CacheUsage` — one call's input split into uncached, cache-read, and cache-write tokens that mean the same for every provider; `null` when the figures contradict the accounting.
- `inputTokenAccounting(telemetry)` — the accounting of recorded telemetry: declared `usage.inputAccounting`, else the built-in normalizer's convention, else `null`.
- `telemetryCacheUsage(telemetry)` — `cacheUsage()` with the accounting resolved from the telemetry; `null` when a call has cache tokens and no known accounting.

## `…/fingerprint` — context fingerprint for prompt-cache drift

- `fingerprintContext(config, messages, runtime?)` / `ContextFingerprint` — SHA-256 identity of a request by cache layer: `tools`, `system`, `messages: { count, hash }` (docs/GUARDS.md).
- `compareFingerprints(previous, next, nextMessages, runtime?)` / `FingerprintComparison`, `FingerprintLayer` — the first layer that differs (`none` | `tools` | `system` | `history`) and whether history is `unchanged`, `extended`, or `rewritten`; throws `TypeError` when `nextMessages` does not reproduce `next.messages.hash`.
- `messageChainHash(messages, runtime?, count?)` — the rolling hash behind `messages.hash`; a stored `{ count, hash }` can be checked against a longer list.
- `isContextFingerprint(value)` — validates a stored fingerprint.

## `…/record` — run-record events and the evaluation projection

- `environmentEvent`, `workspaceChangeEvent`, `feedbackEvent`, `evaluationEvent` — validating append-input factories for the four run-record events; all `trace`, never context-visible (docs/RECORD.md).
- `assertEnvironmentRecord`, `assertWorkspaceChange`, `assertFeedbackRecord`, `assertEvaluationRecord` — the same validation on its own; throws `TypeError` naming the field.
- `evaluationProjection` / `EvaluationSummary`, `EvaluationVerdict` — rebuildable fold of the feedback and evaluations about a session: counts, the latest verdict per evaluator ID, and an overall `passed` that is `null` when nothing reached a verdict.

## `…/atif` — trajectory export

- `toAtifTrajectory(input)` — pure, lossy export of one session as an ATIF trajectory; omits what the journal cannot support and counts events it left out (docs/EXPORT.md).
- `AtifExportInput`, `AtifChildReference` — export input (`session`, `events`, `config`, optional `agent`, `children`, `inherited`, `artifactPath`, `notes`) and where a child session's trajectory can be found.
- `ATIF_SCHEMA_VERSION`, `ATIF_EXTRA_KEY` — `"ATIF-v1.8"`; the `harness_kernel` key that holds kernel-specific data inside ATIF `extra` objects.
- `AtifTrajectory`, `AtifAgent`, `AtifStep`, `AtifToolCall`, `AtifObservation`, `AtifObservationResult`, `AtifSubagentTrajectoryRef`, `AtifMetrics`, `AtifFinalMetrics`, `AtifContent`, `AtifContentPart`, `AtifMediaSource` — the output document's shapes.

## `…/node` — Node-only filesystem adapters

- `createFileStorage(rootDirectory, runtime?)` — durable filesystem bundle.
- `JsonlJournalStore` — one JSONL file per session; single instance per root; heals torn tails; O(1) cached appends.
- `FileMailboxStore` — standalone durable local inbox; atomic synced snapshots, one writing instance per root, O(n) snapshot I/O.
- `FileArtifactStore`, `FileProjectionStore`, `FileSessionCatalog` — filesystem ports; `FileSessionCatalog.listSessions()` reads every descriptor per page.
- `renderSessionViewer(storage, sessionId, options?)` — self-contained HTML transcript viewer (Overview / Transcript / Raw tabs, sub-agent navigation, inline images) for a session and its sub-agents.
- `collectSessionBundle(storage, sessionId, options?)` / `ViewerBundle`, `ViewerSession`, `SessionViewerOptions` — the viewer's data as a plain object (sessions, telemetry, inlined images) for custom rendering.
