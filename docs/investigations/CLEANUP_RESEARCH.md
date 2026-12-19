# Potential cleanup and research

## 1. Can we simplify the path from Send to chat processing?

Open question · December 18, 2026

This walkthrough follows an ordinary signed-in message in Ainekio OS web chat. Body Control operator text enters elsewhere. The numbers count code operations and decisions, including branches that may be skipped. They do not count network requests or measure latency.

Expand any step to see its purpose and source. Line references describe the December 18, 2026 checkout.

### Browser

<details>
<summary>1. Capture the text</summary>

sendMessage() forwards the current text to submitMessage(). Enter and the Send button share this path.

[ChatInterface.svelte · line 721](../../apps/site/src/components/ChatInterface.svelte#L721)

</details>

<details>
<summary>2. Build the chat payload</summary>

submitMessage() rejects blank input, a read-only target or a send already in progress. It trims the text and adds the mode, session ID, model options and reply details. Terminal input and card replies take other routes. It also interrupts prior speech and signals activity before sending.

[ChatInterface.svelte · line 725](../../apps/site/src/components/ChatInterface.svelte#L725)

</details>

<details>
<summary>3. Submit the task</summary>

enqueueUserMessageTask() posts JSON to `/api/unified-queue` with type `user_message` and critical priority. The returned task ID lets the browser open a progress stream. The sidebar watches the queue separately and does not dispatch work.

[ChatInterface.svelte · line 569](../../apps/site/src/components/ChatInterface.svelte#L569)

</details>

### Queue and routing

<details>
<summary>4. Authenticate and enqueue</summary>

The API router requires a signed-in user. handleEnqueueTask() assigns `chat.persona`, starts the speech turn and includes user and session metadata. The queue assigns an ID and creation time so the job can be tracked.

[unified-queue.ts · line 478](../../packages/core/src/api/handlers/unified-queue.ts#L478)

</details>

<details>
<summary>5. Claim eligible work</summary>

dispatchReady() asks for the next executable task, claims it and calls execute(). Priority affects selection. A busy resource can still delay the task.

[execution-engine.ts · line 307](../../packages/core/src/queue/execution-engine.ts#L307)

</details>

<details>
<summary>6. Route by handler name</summary>

The engine runs the registered handler within the queue task’s graph work scope. The `chat.persona` registration calls executeChatWork() with the persona argument. This routes ordinary chat without choosing the cognitive mode.

[register-domain-handlers.ts · line 53](../../packages/core/src/coordinator/register-domain-handlers.ts#L53)

</details>

<details>
<summary>7. Rebuild the request</summary>

executeChatWork() calls requestFor() to look up the account, check for a username mismatch and use the current role. It carries the session, request metadata and cancellation signal into handlePersonaChat() by a local function call.

[chat-work-handler.ts · line 89](../../packages/core/src/api/chat-work-handler.ts#L89)

</details>

### Request checks

<details>
<summary>8. Check identity and readiness</summary>

handlePersonaChat() rejects unauthenticated or anonymous requests and missing usernames. It waits if node executors are still loading.

[persona-chat.ts · line 709](../../packages/core/src/api/handlers/persona-chat.ts#L709)

</details>

<details>
<summary>9. Unpack the request</summary>

Read the text, conversation or inner mode, reply information, streaming preference and other options. Generate a session ID if none was supplied.

[persona-chat.ts · line 729](../../packages/core/src/api/handlers/persona-chat.ts#L729)

</details>

<details>
<summary>10. Validate access and reply details</summary>

Reject guest access to inner dialogue and malformed desire IDs before reading goal data.

[persona-chat.ts · line 754](../../packages/core/src/api/handlers/persona-chat.ts#L754)

</details>

<details>
<summary>11. Check the profile lock</summary>

getProfileLockReason() stops a locked profile with HTTP 423 before its chat data is used.

[persona-chat.ts · line 762](../../packages/core/src/api/handlers/persona-chat.ts#L762)

</details>

<details>
<summary>12. Resolve the cognitive mode</summary>

Load the profile’s mode and set memory and operator permissions. Guests get read-only emulation. The conversation tab and cognitive mode are separate choices.

[persona-chat.ts · line 767](../../packages/core/src/api/handlers/persona-chat.ts#L767)

</details>

<details>
<summary>13. Record activity</summary>

For a non-guest, recordSystemActivity() updates the last active user and time. Scheduled sleep can use that time to avoid interrupting someone.

[persona-chat.ts · line 789](../../packages/core/src/api/handlers/persona-chat.ts#L789)

</details>

### Conversation and memory

<details>
<summary>14. Find or initialize history</summary>

getHistory() looks up an in-memory list by username, conversation mode and session ID. A new or empty session calls initializeChat() to build its system prompt. An empty initialization request can finish here.

[persona-chat.ts · line 795](../../packages/core/src/api/handlers/persona-chat.ts#L795)

</details>

<details>
<summary>15. Reject a blank message</summary>

If no usable text remains, stop with “Message is required.” This also covers callers that bypass the browser check.

[persona-chat.ts · line 807](../../packages/core/src/api/handlers/persona-chat.ts#L807)

</details>

<details>
<summary>16. Prepare memory and speech metadata</summary>

Create a memory timestamp and a key for deduplicating writes. Reuse the queued speech generation if present, otherwise begin a speech turn.

[persona-chat.ts · line 811](../../packages/core/src/api/handlers/persona-chat.ts#L811)

</details>

<details>
<summary>17. Snapshot the conversation</summary>

getConversationHistorySnapshot() copies each entry’s role, text, metadata reference and timestamp into a new list. Later additions to the live list do not enter this turn.

[persona-chat.ts · line 820](../../packages/core/src/api/handlers/persona-chat.ts#L820)

</details>

<details>
<summary>18. Check for a goal reply</summary>

Only a non-guest replying to a desire loads its details. A matching clarification answer can update the goal and scratchpad. Ordinary chat skips this work.

[persona-chat.ts · line 822](../../packages/core/src/api/handlers/persona-chat.ts#L822)

</details>

<details>
<summary>19. Check for private inner dialogue</summary>

Only inner mode submits a thought to the private buffer. Ordinary conversation skips that write and continues.

[persona-chat.ts · line 906](../../packages/core/src/api/handlers/persona-chat.ts#L906)

</details>

### Preparing the graph

<details>
<summary>20. Create the response stream</summary>

handlePersonaChat() passes the text, history snapshot, user, mode, permissions and turn metadata to streamGraphExecution(). Normal web chat streams progress. A non-streaming caller collects the same events.

[persona-chat.ts · line 939](../../packages/core/src/api/handlers/persona-chat.ts#L939)

</details>

<details>
<summary>21. Wire progress and cancellation</summary>

When the generator starts, it creates an event queue and connects the request’s cancellation signal to the graph. This lets the caller stop a turn and receive progress while it runs.

[persona-chat.ts · line 322](../../packages/core/src/api/handlers/persona-chat.ts#L322)

</details>

<details>
<summary>22. Choose the graph</summary>

loadGraphForMode() resolves the cognitive mode to a graph file, checking custom definitions first. Agent and emulation can fall back to the dual graph. A cancelled request stops before execution.

[graph-streaming.ts · line 243](../../packages/core/src/graph-streaming.ts#L243)

</details>

<details>
<summary>23. Build the graph context</summary>

Put the text into `context.userMessage` and, for conversation, `context.conversationInput`. Attach the session, identity, history, flags and reply information. The input node can now read the message without another browser request.

[persona-chat.ts · line 383](../../packages/core/src/api/handlers/persona-chat.ts#L383)

</details>

<details>
<summary>24. Connect graph progress to chat</summary>

The event handler forwards progress and errors to the stream. The graph starts under the requesting user’s context so it uses the correct profile.

[persona-chat.ts · line 417](../../packages/core/src/api/handlers/persona-chat.ts#L417)

</details>

<details>
<summary>25. Check for an older robot turn</summary>

For eligible Environment Mode conversations, ask the queue to supersede earlier environment work for this session. A new human request can interrupt previous work. Other modes skip this branch.

[persona-chat.ts · line 485](../../packages/core/src/api/handlers/persona-chat.ts#L485)

</details>

<details>
<summary>26. Reuse the queue work scope</summary>

The queued path already has a graph work scope from execute(). Only callers without one request an interactive lease. This avoids queueing the same chat turn a second time here.

[persona-chat.ts · line 497](../../packages/core/src/api/handlers/persona-chat.ts#L497)

</details>

### Starting the execution

<details>
<summary>27. Start the graph runtime</summary>

runGraph() receives the graph, context, event handler and cancellation signal. This call uses the default durable execution path so the run can recover from interruptions.

[graph-runtime.ts · line 105](../../packages/core/src/graph-runtime.ts#L105)

</details>

<details>
<summary>28. Find or create the execution record</summary>

runDurableGraph() looks up an existing run or saves the graph and starting context for a new one. It verifies ownership and the graph definition, then attaches the execution ID to the task.

[runtime.ts · line 126](../../packages/core/src/durable-execution/runtime.ts#L126)

</details>

<details>
<summary>29. Claim execution and check recovery state</summary>

For a new run, claim the execution and check for a saved checkpoint. A resumed run can continue from saved progress. An already completed run can return its saved result.

[runtime.ts · line 158](../../packages/core/src/durable-execution/runtime.ts#L158)

</details>

<details>
<summary>30. Validate and trace the graph</summary>

executeGraph() checks the graph and execution lease, initializes run state, records a start trace and connects cancellation. This establishes which graph is running for this request.

[graph-executor.ts · line 1453](../../packages/core/src/graph-executor.ts#L1453)

</details>

<details>
<summary>31. Schedule the input node</summary>

The executor uses graph dependencies and the saved execution state to select ready nodes. It builds the node context and calls executeNode(), which resolves the registered node implementation. Other nodes may also be ready.

[graph-executor.ts · line 1227](../../packages/core/src/graph-executor.ts#L1227)

</details>

### Graph input

<details>
<summary>32. Read the message at graph entry</summary>

In Environment Mode, `turn-input` (Turn Input) reads the human message from the context when no explicit input overrides it. In the dual graph, `user-input` (User Input) reads `context.userMessage` for chat. This is the stopping point. The language model has not generated a reply.

[body-event.node.ts · line 43](../../packages/core/src/nodes/environment/body-event.node.ts#L43)

</details>

Compare the [Environment graph](../../etc/cognitive-graphs/environment-mode.json) and its [Turn Input implementation](../../packages/core/src/nodes/environment/body-event.node.ts) with the [dual graph](../../etc/cognitive-graphs/dual-mode.json) and its [User Input implementation](../../packages/core/src/nodes/input/user-input.node.ts). The sidebar label and the queue handler name alone cannot identify the selected graph.

### Future research

Trace one web chat task by ID. Measure queue wait separately from routing and request preparation. Check whether steps 6 and 7 duplicate work or whether clearer names would make the handoff easier to follow. Any simplification should preserve priority, user checks, cancellation and streamed replies. The step count alone gives no evidence of a slowdown.

## 2. Do all three identity checks serve a distinct purpose?

Open question · December 18, 2026

A queued web chat message passes through three identity checks. Only the first relies directly on the incoming web session.

1. **Before queueing**, the [API router](../../packages/core/src/api/router.ts) requires an authenticated user for `POST /api/unified-queue`.
2. **When the task runs**, [requestFor()](../../packages/core/src/api/chat-work-handler.ts) looks up the current account, checks for a username mismatch and uses the current role. The account may have changed while the task waited.
3. **At chat entry**, [handlePersonaChat()](../../packages/core/src/api/handlers/persona-chat.ts) checks the prepared request’s authentication flag and rejects an anonymous role or a missing, blank or anonymous username. It does not revalidate the session.

### Future research

Trace every caller of `handlePersonaChat()` to see whether any can bypass the earlier checks. Before proposing consolidation, verify that unauthenticated and anonymous requests remain blocked, deleted accounts cannot run queued work and role changes take effect at execution time.

## 3. Can the server reject blank chat messages earlier?

Open question · December 18, 2026

At step 2, [submitMessage()](../../apps/site/src/components/ChatInterface.svelte) rejects empty and whitespace-only input before queueing. Direct API clients can skip this check. At step 15, [handlePersonaChat()](../../packages/core/src/api/handlers/persona-chat.ts) rejects blank messages after recording non-guest activity and looking up history. This can reset the idle timer for a rejected request.

### Future research

Check whether the server can reject invalid messages before updating activity or loading history. Preserve the case where an empty message initializes a new session or one with no cached history. Whitespace alone does not qualify for that success response. Test both inputs with new and existing sessions, and verify that rejected messages leave the activity timestamp unchanged.

## 4. Can memory storage reuse the queue task ID and timestamp?

Open question · December 18, 2026

The [queue manager](../../packages/core/src/queue/unified-queue-manager.ts) assigns a task ID and creation time. At step 16, [persona chat](../../packages/core/src/api/handlers/persona-chat.ts) creates a separate key to prevent duplicate memory writes and records the current time. It already reuses the speech turn from the [queue API](../../packages/core/src/api/handlers/unified-queue.ts) when available.

### Future research

Check whether deriving the memory key from the task ID would prevent duplicate writes on retry while keeping two identical messages sent separately distinct. Compare queue creation time with processing time when work is delayed. Decide which time belongs in conversation memory and preserve a fallback for requests without queue metadata.

## 5. Which parts of graph execution could existing libraries handle?

Open question · December 18, 2026

Svelte Flow edits the workflow connections. The saved [Environment Mode graph](../../etc/cognitive-graphs/environment-mode.json) has 14 nodes. MetaHuman’s [graph executor](../../packages/core/src/graph-executor.ts) registers two LangGraph nodes, `execute` and `receive_input`. Inside `execute`, MetaHuman decides which workflow node runs next. This design puts much of the scheduling logic in code we maintain.

### Future research

1. Compare [Svelte Flow’s reactive data features](https://svelteflow.dev/examples/interaction/computing-flows) with the editor’s needs. Keep robot workflows able to run with the browser closed.
2. Trace one conversation through the [Work Coordinator](../../packages/core/src/queue/execution-engine.ts), graph executor and [durable runtime](../../packages/core/src/durable-execution/runtime.ts). Separate queue priorities and resource ownership from scheduling nodes within a graph.
3. Prototype mapping saved nodes and connections directly to the [LangGraph graph API](https://docs.langchain.com/oss/javascript/langgraph/graph-api). Compare branch selection, loops, input mapping and pause/resume behavior. Check what the [SQLite checkpoint adapter](../../packages/core/src/durable-execution/checkpointer.ts) adds beyond [LangGraph persistence](https://docs.langchain.com/oss/javascript/langgraph/persistence).
4. Replay the same inputs in simulation. Verify cancellation, command ownership and recovery after interruption without repeating a robot command. Compare code maintained, execution time outside model inference and checkpoint writes before recommending changes.

Overlap alone does not establish that code is redundant or that replacement would run faster.
