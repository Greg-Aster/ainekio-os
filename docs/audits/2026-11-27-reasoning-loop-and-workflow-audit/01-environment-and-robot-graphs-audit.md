# WS-1 Audit: Environment Mode, Robot Cognitive Graphs, Context-Builder Token Sink & Environment Implementation Owners

**Date:** 2026-11-27  
**Auditor:** Worker Agent WS-1  
**Mode:** Read-only architectural & source audit (`docs/technical/AUDIT_PROTOCOL.md`, `AGENTS.md`, `docs/robot/ROBOT_BIBLE.md`, `docs/robot/SYSTEM_ARCHITECTURE.md`, `docs/technical/NODE_WORKFLOW_DESIGN.md`, `docs/technical/REFACTOR_BLUEPRINT.md`). Zero production files modified; remote-safe (no secrets, personal profile values, or private memories included).

**Scope Covered:**
1. Complete 43-node / 166-edge audit of `etc/cognitive-graphs/environment-mode.json`.
2. Complete audit of the 12 other environment and robot cognitive graphs (`etc/cognitive-graphs/*.json`), totaling **13 graphs / 138 nodes / 337 edges**.
3. Exact quantification of the context-builder token sink in `packages/core/src/nodes/environment/context-builder.node.ts` and `packages/core/src/nodes/robot-operator/context-builder.node.ts`.
4. Per-file / owner-group audit of all **30 non-test `.ts` files** in `packages/core/src/nodes/environment/`, all **14 non-test `.ts` files** in `packages/core/src/environment-interface/`, and all **34 `.spec.ts` files** across both directories.

---

## 1. Node-by-Node & Edge-by-Edge Audit of `etc/cognitive-graphs/environment-mode.json`

**Graph Metrics:** `43 nodes` · `166 edges` (`156 data`, `10 control`) · `92,060 bytes` · `scheduler: { version: 1, activation: "demand", skippedState: "explicit", sideEffectOrder: "serial-topological", maxLoopIterations: 0, eventInputNodeId: "input-events" }`.

### 1.1 Complete 43-Node Audit Table

| # | Node ID | Node Type | Current Purpose | LLM / Context Cost | Defect / Redundancy | Disposition |
|---:|---|---|---|---|---|---|
| 01 | `user-input` | `user_input` | Admits human turn (`saveToBuffer: true`, `saveToLongTermMemory: true`, `prioritizeChatInterface: true`). | 0 LLM · writes buffer & memory | `in=0, out=11`. Fans raw `message`/`entry` directly to 5 downstream nodes even though `event-request` already exists as the unified input join. | **SIMPLIFY** |
| 02 | `robot-operator-input` | `robot_operator_input` | Reads `context.robotOperatorContext` handoff (`plannerDecision`, `robotObserver`, `memories`, `selectedContext`, `responseMetadata`). | 0 LLM · in-memory read | `in=0, out=6`. Clean handoff boundary for autonomy, but duplicates input surface alongside `user-input` and `bodyEventDecision`. | **MERGE** (into unified input adapter) |
| 03 | `conversation-history` | `conversation_history` | Loads last 12 `conversation` messages (`includeInnerDialogue: true`) when `needsConversationHistory` is truthy. | 0 LLM · disk read (~3–6 KB) | `in=2, out=2`. Feeds BOTH `3` (Task) and `conversation-context` (Conversation), re-serializing the exact same 12 turns + 8 inner entries into both LLM calls. | **KEEP** (single-pass read; stop re-serializing per call) |
| 04 | `intent-orchestrator` | `orchestrator_llm` | Blind request-only router (`role: "orchestrator"`, `autonomyRole: "orchestrator"`, `outputContract: "environment-request"`, `temp: 0.1`, `enableThinking: false`). Outputs route flags + `taskContext`/`conversationContext` arrays + `taskPlanner` (`specialist` or `vision`). | **1 LLM call (`0.8B`)**: `3,015c` human / `3,188c` autonomy system prompt (`35c` if `promptDistilled`), `1,662c` JSON schema | **Blind router trap:** `orchestrator-llm.node.ts:343,417` forces `conversationHistory = []` and drops `execution`. Must guess `needsGoalReview` and `taskPlanner: "vision"` from a single message with zero knowledge of active tasks, camera state, or prior turns. Wrong `needsGoalReview: false` kills human multi-step continuation (`execution-context.node.ts:307`). | **SIMPLIFY** (or replace with native tool-loop entry / lightweight router only for trivial chat) |
| 05 | `memory-router` | `memory_router` | Async (`dispatch: true`, `topK: 3`) long-term memory search gated on `needsMemory`. | 0 LLM (embedder + vector search) | `in=4, out=4`. Feeds BOTH `3` (`memoryWork` + `memories`) and `conversation-context` (`memoryWork` + `memories`); both context builders independently await `resolveMemoryWork()`. | **KEEP** (resolve once per turn) |
| 06 | `robot-status` | `robot_status` | Loads saved `robot-status.json` (`historyLimit: 3`) + calls `readRobotStatusLive()` when `needsRobotStatus` is truthy. | 0 LLM · SQLite + disk read (~4 KB) | `in=0, out=2`. **Triple live-status read:** `robot-status` calls `readRobotStatusLive()`, then `3` calls `readRobotStatusLive()` again (`context-builder.node.ts:357`), then `conversation-context` calls `readRobotStatusLive()` a 3rd time! | **SIMPLIFY** (single live-status read per pass) |
| 07 | `2` | `environment_bridge_input` | Loads selected Bridge observation, diagnostics, body status, capabilities. Runs **unconditionally** (`activation: none`). | 0 LLM · disk/cache read | `in=0, out=18` (2nd highest fan-out). Emits 66 output ports; runs unconditionally even for pure conversational greetings that need no robot state. Numeric legacy ID `"2"`. | **KEEP** (rename ID; gate optional diagnostics) |
| 08 | `persona-loader` | `persona_loader` | Loads active persona and formats `taskFormatted` and `conversationFormatted` when `needsPersona` is truthy. | 0 LLM · disk read (~1.4–4 KB) | `in=2, out=2`. Calls `PersonaFormatterNode.execute()` **3 times per run** (`taskFormatted`, `conversationFormatted`, `formatted` at `persona-loader.node.ts:36-38`) even though `formatted` is unconnected. | **SIMPLIFY** |
| 09 | `11` | `environment_image_input` | Selects/validates JPEG frames from `2` (`visual`/`visuals`), `read-camera.work`, or `selectedContext` when `needsVision` is truthy. | 0 LLM · JPEG validation + frame recording | `in=7, out=5`. **Duplicate #1 of 2 `environment_image_input` nodes** (paired with `conversation-result-images`). Numeric legacy ID `"11"`. | **MERGE** (single frame selector owner) |
| 10 | `3` | `environment_context_builder` | Builds task envelope (`purpose: "task"`, `planningDelegation: true`), `messages` (0.8B specialist), `planningMessages` (9B vision/delegated), `jsonSchema`, `planningSchema`, `selectedContext`. | 0 LLM · **massive prompt assembly**: `4,581c` human / `4,642c` autonomy sys + `296c` specialistPrompt + `2,361c` capabilityRules + **`13,118c` raw JSON Schema injected inside user text (`locomotion.programSteps`)** + `20,770c` GBNF schema | **40 incident edges (`in=20, out=20`) — worst hub in graph.** Injects 13.1 KB of JSON schema into user prompt text (`context-builder.node.ts:668-683`), poisons KV-cache prefix with `currentTime`/`localTime` as keys #1–#2, calls `readRobotStatusLive()` redundantly, and serializes 30–34 KB cold every turn. | **SIMPLIFY / REPLACE** |
| 11 | `4` | `model_router` | Small task selector (`role: "environmentActionSelector"`, `temp: 0.1`, `format: "json"`, `enableThinking: false`). Runs when `needsAction && !useVisionPlanner`. | **1 LLM call (`0.8B`)**: `25,878c` (~6,470 tok) non-distilled (`~18.4Kc` / ~4,600 tok distilled) + `20,770c` GBNF schema | **1 of 3 task-planning nodes.** `specialistPrompt` instructs it to emit `{"delegatePlanning": true}` for any camera/visual/mixed task — burning a full 0.8B inference only to discard it and invoke a hidden 9B call in node `6`. Numeric legacy ID `"4"`. | **SIMPLIFY / MERGE** (keep 0.8B fast-path only for simple single-action commands, eliminate 3-node planning chain) |
| 12 | `vision-planner` | `model_router` | Multimodal task planner (`role: "environmentVision"`, `temp: 0.1`, `format: "json"`, `enableThinking: false`). Runs when `needsAction && useVisionPlanner`. | **1 LLM call (`9B` vision)**: `34,440c` (~8,610 tok text) + image tokens + `20,770c` GBNF schema | **2 of 3 task-planning nodes.** Already exceeds default `8,192` token window before image tokens! Wires into `save-task-decision.response` while `save-task-decision.messages` receives `3.messages` (wrong prompt!). | **MERGE** (into single unified reasoning/planning node) |
| 13 | `6` | `environment_task_planner` | Parses output from `4` or `vision-planner`; if `{"delegatePlanning": true}`, **secretly runs a 3rd LLM call** (`role: "planner"`, `temp: 0.1`, `repeatPenalty: 1.15`, `format: "json"`, `enableThinking: false`) via dynamic `import('../../graph-executor.js')`. | **0 or 1 hidden LLM call (`9B` planner)**: `34,440c` (~8,610 tok) + `20,770c` GBNF schema | **3 of 3 task-planning nodes.** **Violates `NODE_WORKFLOW_DESIGN.md`:** conceals an invisible LLM call (`id: 'planning-model'`) inside a parser node with circular dynamic import of `graph-executor.ts`. Wraps `environment_action_parser` (which has 0 direct graph uses). Numeric legacy ID `"6"`. | **DELETE** (hidden LLM call) / **SIMPLIFY** into pure validator |
| 14 | `conversation-context` | `environment_context_builder` | Builds post-task conversation prompt (`purpose: "conversation"`, `planningDelegation: false`). Runs when `selectedContext` is present. | 0 LLM · re-assembles `18,345c` (~4,586 tok) prompt (`1,449c` human / `1,499c` autonomy sys + `16,900c` user JSON) | **Highest in-degree in repo (`in=29, out=3`)!** Re-serializes `robotStatus`, `execution`, `conversationHistory`, `innerDialogue`, `observationHistory`, `activePersona`, `memories`, and images from scratch. Also hides silent behavioral suppression (`isQuietHoursNow()` & `90s` cooldown at `context-builder.node.ts:318-319`). | **SIMPLIFY / MERGE** (eliminated if native reasoning loop produces user speech directly in same KV-cached trajectory) |
| 15 | `conversation-model` | `environment_conversation` | Dispatches async `environment.conversation` Coordinator work (`role: "persona"`, `temp: 0.7`, `repeatPenalty: 1.15`, `format: "text"`, `enableThinking: false`). | **1 LLM call (`9B` persona)**: `18,345c` (~4,586 tok text) + image tokens | Separate cold-prefix 9B inference after `vision-planner`/`planner` and `robot-goal-review` already ran 9B inference on the same evidence. Zero KV-cache sharing. | **SIMPLIFY** (merge into single 9B turn or keep only for 0.8B-only turns) |
| 16 | `robot-status-out` | `robot_status_out` | Pre-execution Robot Status write & task checkpoint (`requiredInputs: ['instruction']`, `when: 6.continueHere`). | 0 LLM · SQLite + atomic JSON write | **Duplicate #1 of 2 `robot_status_out` writers** (and 3rd writer exists inside `active-task.node.ts:275,961`). Gates `active-task.control` serially AND fires `thinking-off.control`. | **MERGE** (single status projection owner) |
| 17 | `execution` | `execution_context` | Reads checkpointed execution task, events, and `activeExecutions` when `needsExecutionContext` is truthy. | 0 LLM · SQLite read (~5 KB) | **Duplicate #1 of 4 `execution_context` instances.** Gated by blind `intent-orchestrator` — if Intent fails to set `executionContext`, Task cannot see ongoing executions to steer/cancel them! | **MERGE** (into single execution-state handle) |
| 18 | `execution-input-out` | `execution_event_out` | Forwards user steering/cancellation event to another active execution when `6.executionSelection` is truthy. | 0 LLM · SQLite outbox event | `in=3, out=0`. Legitimate cross-execution handoff, but depends on blind Intent having loaded `execution` (node 17). | **KEEP** |
| 19 | `input-events` | `execution_event_wait` | Drains late `receivedInput`, `workResult` (`planningResult`), `goalContinuation`, or queued `user_steering`/`autonomy_trigger` events (`drain: true`, `activation: always`, `eventInputNodeId`). | 0 LLM · event drain | **Duplicate #1 of 2 `execution_event_wait` nodes (`in=8, out=2`).** Collects `receivedInput` from **4 separate nodes** (`3`, `active-task`, `conversation-context`, `conversation-result`) and triggers full 43-node graph re-entry via `continue-user-input`. | **MERGE** (into single loop/continuation controller) |
| 20 | `continue-user-input` | `workflow_call` | Dynamically calls `invocation.graph` (`config: { graph: "" }`, typically `'environment'`) whenever `input-events` or `await-objective-input` emits an invocation. | **Full 43-node recursive re-entry** (multiplies all LLM/token costs per step up to `MAX_GOAL_CONTINUATION_STEPS = 6`) | **Architectural root of multi-step amnesia:** Re-entering `environment-mode.json` from scratch discards working model context and replays Intent → Context → Task → Active Task → Goal Review → Conversation cold. Target of the `loop: true` edge from `await-objective-input`. | **DELETE** (replace recursive graph re-entry with native in-turn tool loop) |
| 21 | `observation-history` | `observation_history` | Loads last 5 visual observation records for this robot (`limit: 5`). Runs **unconditionally** (`activation: none`). | 0 LLM · SQLite read (~1.5 KB) | Runs unconditionally even for text-only greetings (`needsVision: false`, `needsEnvironment: false`); feeds both `3` and `conversation-context`. | **SIMPLIFY** (gate on vision/environment need) |
| 22 | `save-observation` | `save_visual_observation` | Persists `visualObservation` + source frame references when `6.visualObservation` is truthy. | 0 LLM · SQLite + **hidden** `InnerDialogueBufferNode` & `InnerDialogueSaverNode` writes | **Violates `NODE_WORKFLOW_DESIGN.md`:** silently executes `InnerDialogueBufferNode` and `InnerDialogueSaverNode` internally when autonomous (`save-visual-observation.node.ts:36-52`). | **SIMPLIFY** (remove hidden buffer/memory writes) |
| 23 | `active-task` | `environment_active_task` | Calls child graph `robot-active-task-mode.json` (`step` ↔ `wait` loop) to execute admitted `program` steps (`action`, `vision`, `behavior`). | 0 LLM direct (may dispatch async `environment.identify` 9B vision & `environment.interpret` sub-runs) | `in=5, out=12`. Sound physical execution boundary, but internally calls `projectRobotStatus()` (competing with nodes 16 & 24) and spawns `interpretationGraph()` which surgically rewrites `environment-mode.json` at runtime! | **KEEP** (decouple from `robot_status_out` duplication & graph surgery) |
| 24 | `task-result` | `robot_status_out` | Post-execution Robot Status write (`when: active-task.finished`). | 0 LLM · SQLite + atomic JSON write | **Duplicate #2 of 2 `robot_status_out` writers** (`in=2, out=0`). Redundant with `active-task.node.ts:275,961` projecting status during and at end of execution, plus `robot-goal-review-mode.json#status-out` writing it a 4th time! | **DELETE** (merge into single status projection) |
| 25 | `remaining-objective` | `execution_context` | Reads execution post-`active-task` (`activation: always`), **auto-completes** `continuationPolicy === 'none' && requiredCompletionBasis === 'action_result'` tasks, and computes `needsGoalReview`. | 0 LLM · SQLite read + **hidden write (`recordTask`)** | **Duplicate #2 of 4 `execution_context` instances.** **Critical bug & contract violation:** a "context read" node secretly mutates durable task state (`execution-context.node.ts:254-296`), causing premature auto-completion on step 1 for 0.8B Task defaults AND gating human Goal Review on blind Intent's `needsGoalReview` flag (`line 307`). | **DELETE** (move lifecycle transition to execution/loop owner) |
| 26 | `review-remaining-objective` | `workflow_call` | Invokes 19-node child graph `robot-goal-review-mode.json` when `remaining-objective.needsGoalReview` is truthy. | **Child graph: 19 nodes, 38 edges, 1× 9B `psychotherapist` (`enableThinking: true`), `21,619c` (~5,405 tok) + 4 more face-expression dispatches** | Separate cold-prefix 9B reasoning model solely to judge whether the step completed the goal — only needed because the planner had no persistent reasoning loop! | **DELETE** (eliminated by single-trajectory tool loop where the model sees tool results directly) |
| 27 | `await-objective-input` | `execution_event_wait` | Parks execution (`drain: false`) waiting for `user_or_autonomy` when `continuation-state.awaitContext` is truthy; loops back to `continue-user-input` (`loop: true`). | 0 LLM · durable wait | **Duplicate #2 of 2 `execution_event_wait` nodes.** Connects via `loop: true` edge while `scheduler.maxLoopIterations: 0` (meaning **unbounded** `Number.MAX_SAFE_INTEGER` in `graph-executor.ts:969`!). | **MERGE** (into single continuation/wait owner) |
| 28 | `workflow-guide` | `graph_note` | Static canvas documentation card (`746 chars`, `in=0, out=0`). | 0 LLM · 0 runtime cost | Purely visual note; harmless but adds to 43-node count. | **KEEP** (or update after simplification) |
| 29 | `conversation-result-images` | `environment_image_input` | Selects returned camera frames from `active-task.resultObservation` & `result` when `active-task.finished && needsResponse && 6.selection`. | 0 LLM · JPEG validation | **Duplicate #2 of 2 `environment_image_input` nodes.** Exists only because conversation is bolted on as a second post-hoc context assembly pass. | **DELETE** (merge with single frame/evidence owner) |
| 30 | `conversation-execution` | `execution_context` | Re-reads `ExecutionStore` after `review-remaining-objective` completes so `conversation-context` sees updated task/events (`when: active-task.finished && needsResponse && 6.selection`). | 0 LLM · SQLite read (~5 KB) | **Duplicate #3 of 4 `execution_context` instances.** Reads the exact same SQLite execution record a 3rd time in one pass. | **DELETE** |
| 31 | `conversation-result` | `environment_conversation_delivery` | Waits for `conversation-model.work`, then calls 6-node child graph `environment-conversation-mode.json` (`buffer`, `memory_capture`, `body-control-text-out`, `tts-out`, `stream_writer`). | 0 LLM · child graph call (6 nodes, 8 edges) | Clean delivery boundary, though hidden child invocation (`deliverEnvironmentConversation` calls `loadGraphForMode('environment-conversation')` internally instead of using a visible `workflow_call` node — violating `NODE_WORKFLOW_DESIGN.md:42-46`). | **SIMPLIFY** (make child workflow call explicit or inline delivery) |
| 32 | `thinking-on` | `environment_expression_feedback` | Prepares `"thinking"` expression feedback token at turn entry (`event-request.message -> control`). | 0 LLM · SHA-256 token prep | **1 of 6 face-expression nodes.** Pure boilerplate pairing (`feedback` node → `face_expression` node). | **DELETE** (move display lifecycle hook to graph/execution runtime or collapse 6→0/2) |
| 33 | `thinking-out` | `environment_face_expression` | Dispatches `"thinking"` face command via `environmentSendActionNode` before `intent-orchestrator`. | 0 LLM · Coordinator command + Bridge send | **2 of 6 face-expression nodes.** Serializes `event-request.message` through `thinking-on -> thinking-out -> intent-orchestrator.message`! Couples UI face animation directly onto the critical data wire! | **DELETE / SIMPLIFY** |
| 34 | `response-thinking` | `environment_expression_feedback` | Re-prepares `"thinking"` expression using `thinking-on.token` before `conversation-model`. | 0 LLM | **3 of 6 face-expression nodes.** Redundant re-assertion of the exact same `"thinking"` expression with the same token. | **DELETE** |
| 35 | `response-thinking-out` | `environment_face_expression` | Dispatches 2nd `"thinking"` face command before `conversation-model`, passing `conversation-context.messages` through its `control` port! | 0 LLM · Coordinator command | **4 of 6 face-expression nodes.** Routes the entire `18 KB` `messages` array through a face-expression side-effect node just to force topological ordering (`conversation-context.messages -> response-thinking.control -> response-thinking-out.control -> conversation-model.messages`). | **DELETE** |
| 36 | `thinking-off` | `environment_expression_feedback` | Prepares `"release"` (or `"confused"` on error) using `thinking-on.token`, `active-task.result`, `conversation-result.result` (`activation: always`). | 0 LLM | **5 of 6 face-expression nodes.** Fires `robot-status-out.persisted -> thinking-off.control` while also waiting on `active-task` and `conversation-result`, creating spaghetti control coupling. | **DELETE** |
| 37 | `thinking-off-out` | `environment_face_expression` | Dispatches expression release (`background: false`) and gates `input-events.control`. | 0 LLM · Coordinator command | **6 of 6 face-expression nodes.** Gates continuation (`input-events.control`) behind display release! Together, nodes 32–37 consume **14% of all nodes (6/43)** and **11.4% of all edges (19/166)** purely to blink a thinking face. | **DELETE** |
| 38 | `save-intent-decision` | `environment_training_output` | Records `intent-orchestrator` input messages & raw output into `memory/training/environment/` (`specialist: "intent"`, `sourceNodeId: "intent-orchestrator"`). | 0 LLM · SQLite read (`graphHash`) + disk write | Opens `ExecutionStore` solely to read `graphHash` on every single turn (`training-output.node.ts:18-21`). Useful only while Intent specialist LoRA exists. | **KEEP** (pass `graphHash` on execution context; retire if Intent specialist retired) |
| 39 | `save-task-decision` | `environment_training_output` | Records Task decision into training bank (`specialist: "task"`, `sourceNodeId: "4"`). | 0 LLM · SQLite read + disk write | **Training-data corruption bug:** Both `4.response` AND `vision-planner.response` connect to `save-task-decision.response`, while `messages` ONLY connects to `3.messages` (NOT `3.planningMessages`) and `sourceNodeId` is hardcoded `"4"`. When `vision-planner` runs, `save-task-decision` logs `vision-planner`'s output paired with `0.8B`'s specialist prompt! When `4` delegates to `6`, it saves `{"delegatePlanning": true}` instead of the plan! | **SIMPLIFY** (fix message/response pairing or move to loop trajectory recorder) |
| 40 | `tool-request` | `big_brother_tool_request` | Dispatches async independent `big-brother-tool-mode.json` escalation (`reasoning: true`, `prompt: 408c`) when `needsToolUse` is truthy. | **1 external Big Brother agent call** (async independent job) | **Broken edge defect:** Edge `conversation-result-tool-request-order` has **`targetHandle: ""` (empty string)** (`conversation-result.result -> tool-request.`). Serializes tool dispatch AFTER `conversation-result` finishes instead of running concurrently with acknowledgment! | **SIMPLIFY** (fix handle; admit as native tool call without waiting for speech delivery) |
| 41 | `read-camera` | `environment_visual_read` | Dispatches Coordinator `environment.visual-read` stream-cache read when `needsVision` is truthy (skipped if `selectedContext.sources.vision` already fresh). | 0 LLM · Bridge RPC | Clean separation from `captureImage`, but forces a 2-node chain (`read-camera` → `11`) when a single camera-evidence node or tool call suffices. | **MERGE** (into single visual-evidence tool/input) |
| 42 | `event-request` | `environment_event_request` | Joins `user-input.message`, `robot-operator-input.*`, and `context.bodyEventDecision` into unified `message`/`autonomy`/`plannerDecision`/`selectedContext`. | 0 LLM · pure router | `in=7, out=22` (**highest fan-out in graph**). Useful concept, but bypassed by `user-input` wiring directly to `3`, `conversation-context`, `robot-status-out`, `execution-input-out`, `input-events`, `remaining-objective`, and `conversation-model`! | **SIMPLIFY** (single source of truth for turn input) |
| 43 | `continuation-state` | `execution_context` | Re-reads `ExecutionStore` AFTER `input-events` and `continue-user-input` (`activation: always`) solely to compute `awaitContext` for `await-objective-input`. | 0 LLM · SQLite read (~5 KB) | **Duplicate #4 of 4 `execution_context` instances.** Exists purely as a wiring workaround for the DAG scheduler's lack of a native execution-state loop. | **DELETE** |

**Summary of `environment-mode.json` Dispositions (43 Nodes: `14 + 8 + 14 + 7 = 43`):**
- **DELETE (14):** `6` (hidden LLM planner wrapper), `continue-user-input`, `task-result`, `remaining-objective`, `review-remaining-objective`, `conversation-result-images`, `conversation-execution`, `thinking-on`, `thinking-out`, `response-thinking`, `response-thinking-out`, `thinking-off`, `thinking-off-out`, `continuation-state`.
- **MERGE (8):** `robot-operator-input`, `11`, `vision-planner`, `robot-status-out`, `execution`, `input-events`, `await-objective-input`, `read-camera`.
- **SIMPLIFY (14):** `user-input`, `intent-orchestrator`, `robot-status`, `persona-loader`, `3`, `4`, `conversation-context`, `conversation-model`, `observation-history`, `save-observation`, `conversation-result`, `save-task-decision`, `tool-request`, `event-request`.
- **KEEP (7):** `conversation-history`, `memory-router`, `2`, `execution-input-out`, `active-task`, `workflow-guide`, `save-intent-decision`.

### 1.2 Why `environment-mode.json` Became Bloated and Brittle (Edge & Structural Root Causes)

1. **DAG Scheduling Forced Multi-Instance Workarounds:** Because `graph-executor.ts` executes nodes in a single topological pass without native stateful iteration, every post-action state check required cloning the same node type at a later topological rank:
   - **4× `execution_context`** (`execution`, `remaining-objective`, `conversation-execution`, `continuation-state`) touching **17 edges** — 4 separate reads of `executions.sqlite` in one turn, with `remaining-objective` smuggling a state mutation (`recordTask`) inside a read-only context node.
   - **2× `robot_status_out`** (`robot-status-out`, `task-result`) + 1 hidden in-code writer (`active-task.node.ts:275,961`) + 1 child-graph writer (`robot-goal-review-mode.json#status-out`) = **4 competing projection sites** per turn.
   - **2× `environment_image_input`** (`11`, `conversation-result-images`) + `read-camera`.
   - **2× `execution_event_wait`** (`input-events` drain + `await-objective-input` blocking) + `continue-user-input` (`workflow_call`) triggering **full 43-node recursive re-entry** (losing all LLM reasoning state and KV-cache on every step).
2. **Data-Wire Piggybacking for Face Expressions (6 nodes / 19 edges):** To force `thinking` display updates to execute *before* `intent-orchestrator` and `conversation-model`, the graph routes the actual `message` string and `18 KB` `messages[]` array *through* `thinking-on -> thinking-out` and `response-thinking -> response-thinking-out` via `control` pass-through ports! Any change to display feedback breaks `interpretationGraph()` in `packages/core/src/environment-interface/interpretation.ts:35-44` (which literally performs AST-like edge-rewiring surgery to strip those 6 nodes out during mid-action instruction interpretation!).
3. **3-Node Planning Split + Invisible Hidden LLM Call:** `4` (`0.8B` Task Decision) + `vision-planner` (`9B` Vision) + `6` (`environment_task_planner`, hiding a 3rd `9B` `planner` call via dynamic `import('../../graph-executor.js')`). This violates `NODE_WORKFLOW_DESIGN.md`'s visible-canvas rule and corrupts `save-task-decision` training logs whenever `vision-planner` or `6` runs.
4. **Massive Hub Fan-In / Fan-Out:** `conversation-context` has **29 incoming edges**, `3` has **20 in / 20 out (40 incident edges)**, `event-request` has **22 outgoing edges**, and `2` has **18 outgoing edges**. Editing the graph in Svelte Flow without breaking an undocumented control dependency is nearly impossible.
5. **Unbounded Loop Config & Blank Handle:** `scheduler.maxLoopIterations: 0` disables the executor's loop cap (`graph-executor.ts:912,969` sets `recursionLimit = Number.MAX_SAFE_INTEGER`), relying solely on `MAX_GOAL_CONTINUATION_STEPS = 6` hardcoded in `execution-event-wait.node.ts:5`; edge `conversation-result-tool-request-order` has `targetHandle: ""`.

---

## 2. Complete Audit of All Other 12 Environment & Robot Cognitive Graphs

### 2.1 Master Cross-Graph Summary Matrix (All 13 Graphs)

| # | Graph File | Nodes | Edges | MaxLoop | LLM Calls / Pass | Roles & `enableThinking` | Static Prompt Chars | Disposition |
|---:|---|---:|---:|---:|---|---|---:|---|
| 1 | `environment-mode.json` | 43 | 166 | 0 (∞) | **1–4** (+ child GR & BB) | `orchestrator` (`false`), `environmentActionSelector` (`false`), `environmentVision` (`false`), hidden `planner` (`false`), `persona` (`false`), BB (`reasoning: true`) | `17,676c` (all variants) | **MAJOR SIMPLIFY** (43 → ~10–12 nodes) |
| 2 | `environment-conversation-mode.json` | 6 | 8 | 0 | **0** | None (delivery-only) | `0c` | **KEEP / SIMPLIFY** (make call explicit) |
| 3 | `robot-active-task-mode.json` | 2 | 2 | 0 (∞) | **0** (+ async `environment.identify` `environmentVision` & `environment.interpret`) | Internal `callLLM` (`environmentVision`, no `enableThinking` override) | `0c` (hardcoded in `active-task.ts:417,428`) | **KEEP** (physical execution owner) |
| 4 | `robot-autonomy-controller-mode.json` | 26 | 62 | 0 | **2** (**BOTH `9B` `autonomy`!**) | Call #1 `autonomy` (`false`); Call #2 `autonomy` (`fullMode` → `true` Full / `false` Semi) | `8,265c` (`825` + `2,790` + `4,650`) | **MAJOR SIMPLIFY** (26 → ~10 nodes; **1 LLM call**) |
| 5 | `robot-goal-review-mode.json` | 19 | 38 | 5 | **1** (`9B`) | `psychotherapist` (`enableThinking: true`) | `2,114c` | **DELETE** (absorb into native reasoning loop) |
| 6 | `robot-status-mode.json` | 12 | 19 | 5 | **0 or 1** (`9B`, only if images attached) | `psychotherapist` (`enableThinking: false`) | `1,131c` | **SIMPLIFY** (keep deterministic path; drop unused model call or share vision) |
| 7 | `robot-wake-up-mode.json` | 11 | 17 | 0 | **1** (`9B`) | `persona` (`enableThinking: false`) | `347c` | **KEEP & FIX** (missing `memory_capture`, broken `actionResults` prompt ref, `uiType`) |
| 8 | `fast-body-event-mode.json` | 8 | 16 | 0 | **1** (`0.8B` / lightweight) | `lightweight` (`enableThinking: false`, `temp: 0.8`) | `1,518c` (3 prompts) | **KEEP** (cleanest reflex graph in repo) |
| 9 | `body-event-trigger-mode.json` | 4 | 3 | 5 | **1** (`9B`) + child Env | `persona` (`enableThinking: false`, **no `jsonSchema`**) | `1,457c` | **SIMPLIFY / FIX** (stale prompt, unbounded buffer read, add schema) |
| 10 | `robot-display-feedback-mode.json` | 2 | 1 | 0 | **0** | None | `0c` | **KEEP** (trivial 2-node transport wrapper) |
| 11 | `robot-speech-mode.json` | 1 | 0 | 0 | **0** | None | `0c` | **KEEP** (durable commit wrapper) |
| 12 | `robot-buffer-admission.json` | 1 | 0 | 5 | **0** | None | `0c` | **KEEP** (buffer admission wrapper) |
| 13 | `environment-training-curator-mode.json` | 3 | 5 | 0 | **1** | `curator` (`enableThinking: false`, `temp: 0.1`) | `587c` | **KEEP** (offline sleep-stage curator) |

---

### 2.2 Detailed Graph-by-Graph Findings

#### A. `robot-autonomy-controller-mode.json` (26 Nodes, 62 Edges) — **CRITICAL DOUBLE-9B DEFECT**

**Why it makes TWO `9B` (`role: "autonomy"`) LLM calls on every single cycle:**
1. **Call #1 (`intent-orchestrator`, `orchestrator_llm`):** Configured with **`role: "autonomy"`** (NOT `role: "orchestrator"` 0.8B!), `outputContract: "autonomy-context"`, `temperature: 0.1`, `enableThinking: false` (omitted default), `systemPrompt: 825 chars` (`~206 tok`). Its input comes from `context-selection-request` (`robot_autonomy_controller_context` with `contextPurpose: "selection"`), which serializes `4,842 chars` (`~1,211 tok`) — including **all 5 standing persona sections** (`~1,374c` synthetic, often `2.5–4.5Kc` in real profiles), all 10 operations with `activitySummary`, `systemIssues`, `bodyConnection`, `inactivity`, and `previousMemoryRequest`. Total Call #1: **`5,667 chars` (`~1,417 tok`) + `1,742c` GBNF schema on the heavy 9B model**, purely to output boolean source toggles!
2. **Call #2 (`llm`, `model_router`):** Configured with **`role: "autonomy"`**, `temperature: 0.7`, `repeatPenalty: 1.1`, `format: "json"`, `enableThinking: true` dynamically overridden by edge `context.fullMode -> llm.enableThinking` (`true` in Full Auto, `false` in Semi Auto). Its system prompt is `full-policy` (`4,650 chars` / `~1,163 tok`) in Full or `policy` (`2,790 chars` / `~698 tok`) in Semi; its user payload is **`31,940 chars` (`~7,985 tok`)** before camera images. Total Call #2: **`36,590 chars` (`~9,148 tok`) + `2,720c` GBNF schema + `<think>` output tokens + image tokens** — already exceeding the `8,192` default `contextWindow` in `etc/models.json`!
3. **Zero KV-Cache Prefix Reuse Between Call #1 and Call #2:** Call #1 (`825c` system prompt, JSON root `{trigger, mode, operations, ...}`) and Call #2 (`4,650c` system prompt, JSON root `{activeOperator, execution, robotOperatorContext, robotStimulus}`) share **zero prefix tokens** on the exact same `autonomy` 9B model slot!
4. **Structural Wiring Bugs Making Call #1 Largely Wasteful:**
   - **Persona is NEVER filtered:** `persona-loader` and `persona-formatter` run **ungated** with all 5 sections (`identity`, `background`, `personality`, `values`, `goals`). `intent-orchestrator.personaSections` is **unconnected** in the graph, AND `robot-operator/context-builder.node.ts:375` explicitly exempts `autonomy_controller` (`if (outputContract !== 'autonomy_controller' && ...) delete inputs.personaText`). Result: all 5 persona sections are ALWAYS sent to BOTH 9B calls!
   - **Double `readRobotAutonomyActivity` SQLite scan:** `task-catalog` runs **ungated** with `includeActivityHistory: true, limit: 25` (`task-catalog.node.ts:304-310`), scanning `executions.sqlite` BEFORE Call #1 even decides `needsActivityHistory`. When Call #1 sets `needsActivityHistory: true`, node `activity-history` (`limit: 10`) runs `readRobotAutonomyActivity()` a **second time** in the same cycle!
   - **Dangling `task-catalog.memoryHints`:** `task-catalog.node.ts:328` computes `memoryHints` from `previous.memoryRequest`, but **no edge connects `task-catalog.memoryHints` anywhere**; instead `previousMemoryRequest` is serialized into Call #1's prompt so the 9B model has to re-emit it!
   - **Ungated `observation` capabilities leak:** `observation` (`environment_bridge_input`) runs unconditionally, and `robot-operator/context-builder.node.ts:378-383,550` STILL passes full `observation.capabilities` into `robotStimulus` even when Call #1 leaves `environment` unselected.

**Complete 26-Node Audit Table for `robot-autonomy-controller-mode.json`:**

| # | Node ID | Node Type | Activation | LLM / Cost | Defect / Redundancy | Disposition |
|---:|---|---|---|---|---|---|
| 01 | `observation` | `environment_bridge_input` | always | Disk/cache read | Always runs; capabilities leak into `robotStimulus` even when `environment` unselected. | **KEEP** |
| 02 | `robot-input` | `robot_operator_input` | always | In-memory | Clean cycle handoff. | **KEEP** |
| 03 | `image-input` | `environment_image_input` | `needsVision` | JPEG validation | Paired with `read-camera` (2 nodes for 1 read). | **MERGE** |
| 04 | `robot-status` | `robot_status` | `needsRobotStatus` | SQLite + disk (`~4 KB`) | Duplicates facts already in `observation` & `execution`. | **SIMPLIFY** |
| 05 | `conversation-history` | `conversation_history` | `needsConversationHistory` | Buffer read (`limit: 12`) | Separate node from `inner-history` & `robot-history`. | **KEEP** |
| 06 | `inner-history` | `conversation_history` | `needsInnerDialogue` | Buffer read (`limit: 12`) | Overlaps `autonomyActivityHistory` (both contain past autonomy intentions & reasons!). | **SIMPLIFY** |
| 07 | `robot-history` | `conversation_history` | `needsRobotActions` | Buffer read (`limit: 12`) | Overlaps `execution.events` & `robotStatus.lastAction`. | **SIMPLIFY** |
| 08 | `persona-loader` | `persona_loader` | **always (ungated)** | Disk read | Always loads full persona regardless of Call #1. | **MERGE** (with `persona-formatter`) |
| 09 | `persona-formatter` | `persona_formatter` | **always (ungated)** | Formats all 5 sections | `sections` input unconnected; always injects full persona into BOTH 9B calls. | **DELETE** (`persona_loader` already has `formatContext: true`) |
| 10 | `active-desires` | `active_desires` | `needsDesires` | Disk read (`limit: 5`, `includeNascent: true`) | Clean, bounded. | **KEEP** |
| 11 | `task-catalog` | `robot_autonomy_task_catalog` | **always (ungated)** | **SQLite scan (`limit: 25`)** + catalog | Runs `readRobotAutonomyActivity(limit=25)` unconditionally before Call #1; `memoryHints` output is dangling/unconnected. | **SIMPLIFY** (set `includeActivityHistory: false` or delete `activity-history`) |
| 12 | `policy` | `text_input` | always | Static `2,790c` Semi prompt | Separate `text_input` node solely to hold a string property. | **MERGE** (into context/LLM node config) |
| 13 | `context` | `robot_autonomy_controller_context` | always | Builds `36,590c` (~9.1K tok) prompt | Rebuilds everything Call #1 saw + 5 overlapping history arrays; `assessedAt`/`localTime` at top of JSON kills KV cache; outputs `selectedContext` for handoff. | **SIMPLIFY** |
| 14 | `llm` | `model_router` | always | **9B `autonomy` Call #2** (`enableThinking: fullMode`, `temp: 0.7`) | Exceeds `8,192` default context window before images/thinking. | **KEEP** (make sole LLM call) |
| 15 | `parser` | `robot_autonomy_controller_parser` | always | Pure validator | Clean mode-aware schema/delta enforcement. | **KEEP** |
| 16 | `execution` | `execution_context` | `needsExecutionContext` | SQLite read (`~5 KB`) | Clean. | **KEEP** |
| 17 | `observation-history` | `observation_history` | `needsObservationHistory` | SQLite read (`limit: 5`) | Overlaps `robotStatus.latestVisualObservation`. | **KEEP** |
| 18 | `read-camera` | `environment_visual_read` | `needsVision` | Bridge RPC | 2-node pair with `image-input`. | **MERGE** |
| 19 | `autonomy-inner-output` | `inner_dialogue_buffer` | `requiredInputs: ['entries']` | Buffer write | Clean explicit buffer admission. | **KEEP** |
| 20 | `autonomy-intention-memory` | `inner_dialogue_saver` | `requiredInputs: ['entries']` | Memory write | Clean explicit memory admission. | **KEEP** |
| 21 | `activation-dispatch` | `active_operator_dispatch` | always | Coordinator dispatches | Clean independent work dispatch; however dispatches into `environment-mode.json`, triggering a 3rd+4th+5th+6th LLM call! | **SIMPLIFY** |
| 22 | `recent-memories` | `memory_router` | `needsMemory` | Embedder + vector (`topK: 12`, `dispatch: false`) | Wired to `context-selection-request.request` (a **4.8 KB JSON blob**!) as `userMessage` when `memoryQuery` is empty! | **SIMPLIFY** |
| 23 | `full-policy` | `text_input` | always | Static `4,650c` Full prompt | Duplicates `policy` (`2,790c`) with near-identical trailing paragraphs (`7,440c` total static text in graph). | **MERGE** |
| 24 | `context-selection-request` | `robot_autonomy_controller_context` | always | Builds `4,842c` selection JSON | **2nd instance** of `robot_autonomy_controller_context` (`contextPurpose: "selection"`), solely to feed redundant 9B Call #1. | **DELETE** |
| 25 | `intent-orchestrator` | `orchestrator_llm` | always | **9B `autonomy` Call #1** (`5,667c`, `enableThinking: false`) | **Major waste:** Runs a full `9B` call before the `9B` assessment call with 0% KV-cache reuse, while persona and activity-history aren't even properly gated! | **DELETE** (use compact persistent context or native on-demand tool calls instead of pre-call 9B gating) |
| 26 | `activity-history` | `robot_autonomy_activity_history` | `needsActivityHistory` | **Duplicate SQLite scan (`limit: 10`)** | Redundantly repeats `readRobotAutonomyActivity()` already executed by `task-catalog` (`limit: 25`) in the same pass! | **DELETE** (reuse `task-catalog`'s single read or keep only one) |

---

#### B. `robot-goal-review-mode.json` (19 Nodes, 38 Edges) — **COLD-PREFIX 9B REVIEWER + 4 MORE EXPRESSION NODES**

- **LLM Call:** 1× `model_router` (`id: "llm"`, `role: "psychotherapist"`, `enableThinking: true`, `temperature: 0.1`, `repeatPenalty: 1`, `format: "json"`). System prompt `policy` = `2,114 chars` (`~529 tok`), user payload = `19,505 chars` (`~4,876 tok`) + attached camera images + `3,081c` GBNF schema = **`21,619 chars` (`~5,405 tok`) text-only**.
- **All 19 Nodes:**
  1. `observation` (`environment_bridge_input`, ungated)
  2. `robot-input` (`robot_operator_input`, ungated)
  3. `image-input` (`environment_image_input`, ungated)
  4. `robot-status` (`robot_status`, `historyLimit: 3`, ungated)
  5. `conversation-history` (`conversation_history`, `mode: "conversation"`, `limit: 8`, ungated)
  6. `inner-history` (`conversation_history`, `mode: "inner"`, `limit: 3`, ungated)
  7. `robot-history` (`conversation_history`, `mode: "robot"`, `limit: 8`, ungated)
  8. `policy` (`text_input`, `2,114c` static prompt)
  9. `context` (`robot_goal_review_context`)
  10. `llm` (`model_router`, `role: "psychotherapist"`, `enableThinking: true`)
  11. `parser` (`robot_goal_review_parser`, `isOutputNode: true`)
  12. `status-out` (`robot_status_out`)
  13. `execution` (`execution_context`)
  14. `observation-history` (`observation_history`, `limit: 5`)
  15. `save-observation` (`save_visual_observation`, gated on `parser.visualObservation`)
  16. `thinking-on` (`environment_expression_feedback`, `expression: "thinking"`)
  17. `thinking-on-out` (`environment_face_expression`)
  18. `thinking-off` (`environment_expression_feedback`, `operation: "release"`)
  19. `thinking-off-out` (`environment_face_expression`)
- **Critical Defects & Redundancies:**
  - **100% Ungated Context Re-Read:** Ignores `selectedContext` from its parent `environment-mode.json` and unconditionally reloads `observation`, `robot-status` (calling `readRobotStatusLive()` a **4th time**!), `conversation-history` (8), `inner-history` (3), `robot-history` (8), `observation-history` (5), `execution`, and `image-input`.
  - **4 More Face-Expression Nodes (`11 / 38 edges = 29%` of the graph):** Dispatches a *new* `"thinking"` expression with a *new* token while `environment-mode.json`'s own `thinking-on` token is STILL active, routing `context.messages` (`19.5 KB`) through `thinking-on -> thinking-on-out -> llm.messages` and `parser.taskDecision` through `thinking-off -> thinking-off-out -> status-out.taskDecision`!
  - **4th Robot Status Write:** `status-out` writes `robot-status.json` again right after `environment-mode.json#robot-status-out`, `active-task`, and `environment-mode.json#task-result`.
  - **Role Mismatch & Telephone Game:** Uses `role: "psychotherapist"` with `enableThinking: true` to review physical/visual completion, then passes a 1-sentence prose `nextStepInstruction` back to `environment-mode.json#input-events` to restart `intent-orchestrator` cold.
  - **Disposition:** **DELETE** once replaced by a persistent native tool-calling reasoning loop (the same KV-cached model that issued the action directly observes the tool result and decides next step or completion).

---

#### C. `environment-conversation-mode.json` (6 Nodes, 8 Edges)
- **Nodes:** `response` (`environment_conversation_result`) → `conversation-buffer` (`conversation_buffer`) → `memory-capture` (`memory_capture`) → fan-out to `body-control-text-out` (`environment_send_text`, `role: "assistant"`, `source: "environment-mode"`), `tts-out` (`tts`, `source: "environment-mode"`, `defaultMode: "conversation"`), and `12` (`stream_writer`).
- **LLM Calls:** **0**.
- **Defects:** Clean single-owner delivery graph, EXCEPT `environment-mode.json#conversation-result` (`environment_conversation_delivery`) invokes it **implicitly inside code** (`conversation.node.ts:24-29`) rather than via a visible `workflow_call` node (`NODE_WORKFLOW_DESIGN.md:42-46`). Also legacy numeric ID `"12"` on `stream_writer`.
- **Disposition:** **KEEP / SIMPLIFY** (invoke via explicit `workflow_call` or keep as the single shared outward speech delivery subgraph).

#### D. `robot-active-task-mode.json` (2 Nodes, 2 Edges)
- **Nodes:** `step` (`environment_active_task_step`) ↔ `wait` (`environment_active_task_wait`) with `loop: true` (`when: continue`). `scheduler.maxLoopIterations: 0` (intentionally unbounded for ongoing behaviors).
- **LLM Calls:** **0 direct graph LLM nodes**, but `active-task.node.ts:394-399` dispatches async `environment.identify` (`identifyActiveTaskImage` → `callLLM({ role: 'environmentVision' })` with hardcoded prompts in `active-task.ts:417,428` and NO `enableThinking` setting — inherits provider default!) and `active-task.node.ts:311-317` dispatches `environment.interpret` (`interpretInstructions` → executes a surgically mutated copy of `environment-mode.json`!).
- **Defects:**
  1. `identifyActiveTaskImage()` hardcodes a `1,091-char` `TARGET_ACQUISITION_INSTRUCTION` and a `490-char` evaluation system prompt inside `packages/core/src/environment-interface/active-task.ts` rather than editable graph config, and omits `enableThinking: false` (risking slow `<think>` generation on mid-walk camera frames!).
  2. `active-task.node.ts:275,961` directly calls `projectRobotStatus()`, duplicating `robot_status_out`.
- **Disposition:** **KEEP** as the deterministic physical-program execution loop (fix `enableThinking: false` on `identifyActiveTaskImage` and single-owner status projection).

#### E. `robot-status-mode.json` (12 Nodes, 19 Edges)
- **Nodes:** `autonomy-input` (`robot_operator_input`), `camera-evidence` (`environment_image_input`), `instructions` (`text_input`, `1,131c`), `environment-status` (`environment_bridge_status`), `conversation-history` (`limit: 10`), `robot-history` (`limit: 20`), `active-desires` (`limit: 5`), `previous-status` (`robot_status`, `historyLimit: 3`), `context-builder` (`robot_status_context_builder`), `status-model` (`model_router`, `role: "psychotherapist"`, `temp: 0.2`, `format: "json"`, `enableThinking: false`, gated on `context-builder.needsSemanticModel`), `status-writer` (`robot_status_writer`), `system-buffer` (`system_buffer`).
- **LLM Calls:** **0** when no camera images are attached (uses `deterministicSituation`, good optimization!); **1× `9B` (`psychotherapist`, `enableThinking: false`)** when images are attached (`1,131c` system prompt + `~6–10 KB` context JSON + images + `444c` schema).
- **Defects:**
  - `instructions` (`text_input`, `1,131c`) and `previous-status`, `conversation-history` (10), `robot-history` (20), `active-desires` (5) run unconditionally even on the 0-LLM deterministic path where `deterministicSituation` only looks at `body`, `lastAction`, `lastUserMsg`, and `previousSituation`.
  - Uses `role: "psychotherapist"` to caption camera frames (`environmentDescription`), overlapping `environmentVision` and `save_visual_observation`.
- **Disposition:** **SIMPLIFY** (retain zero-LLM deterministic status projection; stop running a separate `psychotherapist` LLM pass just to rewrite prose that `robot-status-live.ts` already supersedes at read time).

#### F. `robot-wake-up-mode.json` (11 Nodes, 17 Edges)
- **Nodes:** `input` (`environment_bridge_input`), `photo` (`environment_image_input`), `persona` (`persona_loader`, `formatContext: false`), `context` (`environment_context_builder`, `purpose: "conversation"`, `systemPrompt: 347c`), `greeting` (`environment_conversation`, `role: "persona"`, **`enableThinking: false`**), `status` (`robot_status`, `historyLimit: 0`), `result` (`environment_conversation_result`), `buffer` (`conversation_buffer`), `tts` (`tts`), `body-control-text` (`environment_send_text`), `feed` (`stream_writer`).
- **LLM Calls:** **1× `9B` (`persona`, `enableThinking: false`)** — clean single-call startup greeting.
- **Concrete Defects Found:**
  1. **Contract-vs-Graph Drift (Missing `memory_capture`):** Both `MAINTAINED_SURFACE.md:263` and `etc/cognitive-graphs/README.md:18-19` explicitly state that `Memory Capture` is an explicit node in `robot-wake-up-mode.json` consuming `buffer` outputs. **Actual JSON has NO `memory_capture` node!** Wake-up greetings are persisted to `conversation_buffer` but never captured into long-term memory.
  2. **Broken Prompt Field Reference:** `context.systemPrompt` says `"actionResults records what the body reported"`, but `environment_context_builder` (`purpose: "conversation"`) NEVER outputs a field named `actionResults` (it emits `event`, `currentEnvironment`, `robotStatus`).
  3. **UI Type Inconsistency:** 10 of 11 nodes use `type: "default"` while `body-control-text` uses `type: "outputNode"` (contradicting `NODE_WORKFLOW_DESIGN.md` functional colors/types).
  4. **Unnecessary `environment_context_builder` Overload:** Passing `persona.persona` raw (`formatContext: false`) into `environment_context_builder` dumps the raw unformatted JSON `activePersona` object (including nested structures) into the prompt instead of formatted persona text.
- **Disposition:** **KEEP & FIX** (reconcile `memory_capture` contract, fix `actionResults` wording with owner approval, normalize node UI types).

#### G. `fast-body-event-mode.json` (8 Nodes, 16 Edges)
- **Nodes:** `event` (`fast_body_event_context`, `recentReactionLimit: 6`, prompts: `tippedPrompt: 542c`, `rapidMovementPrompt: 546c`, `motorStallPrompt: 430c`), `tipped-face` (`environment_face_expression`, `confused`), `movement-face` (`environment_face_expression`, `surprised`), `model` (`model_router`, `role: "lightweight"`, **`enableThinking: false`**, `maxTokens: 2048`, `temp: 0.8`, `repeatPenalty: 1.2`, `format: "json"`), `reaction` (`fast_body_event_response`), `feed` (`stream_writer`, `publishToConversation: true`), `speech` (`tts`, `source: "fast-body-event"`), `release-face` (`environment_face_expression`, `operation: "release"`).
- **LLM Calls:** **1× `lightweight` (`0.8B`, `enableThinking: false`)** — total prompt **`~700–1,200 chars` (~175–300 tok)**.
- **Defects:** Very clean, fast reflex design! Only minor observations:
  - `servo_stall` has NO preset face-expression branch (only `tipped` → `confused` and `rapid_movement` → `surprised` wire into `release-face`); verify if intentional.
  - `readRecentFastBodyReactions()` (`fast-body-event.node.ts:40-62`) opens `executions.sqlite` and iterates `fast_body_event_response` rows on every reflex trigger (fast via node index, bounded to 6).
- **Disposition:** **KEEP** (model exemplar of a crisp, low-token reflex graph).

#### H. `body-event-trigger-mode.json` (4 Nodes, 3 Edges)
- **Nodes:** `event` (`body_event_context`, `systemPrompt: 1,457c`) → `analyze` (`model_router`, `role: "persona"`, `format: "json"`, `enableThinking: false`) → `decision` (`body_event_decision`) → `environment` (`workflow_call`, `graph: "environment"`).
- **LLM Calls:** **1× `9B` (`persona`) + full 43-node `environment-mode.json` child execution** if `decision === "delegate"`.
- **Concrete Defects Found:**
  1. **Stale Superseded Prompt:** `event.systemPrompt` devotes its primary rules to `"when tipped over... during rapid movement... darkly humorous self-preservation reactions"` — even though `resolveBodyEventGraph()` (`body-events.ts:4-10`) ALREADY routes `tipped`, `rapid_movement`, and `servo_stall` to `fast-body-event-mode.json`!
  2. **Unbounded Conversation Buffer Read (Token Bomb):** `body-event.node.ts:15` calls `loadBufferForUser(context.username, 'conversation').messages` with **ZERO `.slice()` limit** and `JSON.stringify`s the ENTIRE conversation buffer directly into the prompt!
  3. **Uncompacted Live Status:** `body-event.node.ts:14` injects raw `await readRobotStatusLive(...)` WITHOUT passing it through `compactLiveRobotStatusForModel()`.
  4. **Missing `jsonSchema`:** `body_event_context` does NOT emit a `jsonSchema` port and `analyze` receives no `jsonSchema`, relying purely on unconstrained `format: "json"` while `body_event_decision` strictly throws `NodeInputValidationError` on missing/wrong fields.
  5. **Node UI types:** All 4 nodes use `type: "default"`.
- **Disposition:** **SIMPLIFY / FIX** (bound conversation history, compact live status, add `jsonSchema`, update stale prompt with owner approval — or route non-reflex events directly into the simplified unified `environment-mode` loop).

#### I. `robot-display-feedback-mode.json` (2 Nodes, 1 Edge)
- **Nodes:** `feedback` (`environment_expression_feedback`) → `display` (`environment_face_expression`).
- **LLM Calls:** **0**.
- **Defects:** Exists solely so non-graph callers (`display-feedback.ts:submitDisplayFeedback`) can dispatch expression updates through a graph. Clean and minimal, though redundant if display feedback becomes a direct Coordinator action owner.
- **Disposition:** **KEEP** (or **DELETE** if non-graph callers enqueue `faceExpression` directly through `prepareEnvironmentCommand`).

#### J. `robot-speech-mode.json` (1 Node, 0 Edges)
- **Nodes:** `deliver` (`robot_speech_delivery`).
- **LLM Calls:** **0**.
- **Defects:** 1-node wrapper so prepared TTS audio commits playback via Coordinator outbox (`tts.node.ts:147-159`). Clean, minimal.
- **Disposition:** **KEEP**.

#### K. `robot-buffer-admission.json` (1 Node, 0 Edges)
- **Nodes:** `robot-buffer` (`robot_buffer`, `recordNoAction: true`). `maxLoopIterations: 5` (unused; 0 edges).
- **LLM Calls:** **0**.
- **Defects:** 1-node wrapper admitting inbound/outbound bridge records to `conversation-buffer-robot.json`. Clean, minimal.
- **Disposition:** **KEEP**.

#### L. `environment-training-curator-mode.json` (3 Nodes, 5 Edges)
- **Nodes:** `review-input` (`environment_training_review_input`, `systemPrompt: 587c`) → `curator-model` (`model_router`, `role: "curator"`, `maxTokens: 4096`, `temp: 0.1`, `repeatPenalty: 1.1`, `format: "json"`, `enableThinking: false`) → `save-proposal` (`environment_training_review_save`).
- **LLM Calls:** **1× `curator` (`9B`, `enableThinking: false`)** per reviewed training candidate during offline Sleep Workflow.
- **Defects:**
  1. Missing `jsonSchema` on `review-input` → `curator-model`, forcing `training-review.node.ts:53` to accept 3 ad-hoc field spellings (`correctedOutput ?? corrected_output ?? 'corrected output'`).
  2. When reviewing `task` decisions from `environment-mode.json#save-task-decision`, it inherits the prompt/output mismatch bug noted in Section 1.1 node #39 whenever `vision-planner` produced the response.
- **Disposition:** **KEEP** (add strict `jsonSchema` and fix upstream `save-task-decision` capture).

---

## 3. Quantified Context-Builder Token Sink Analysis

All figures below were measured directly by executing the actual TypeScript owners (`environmentContextBuilderNode`, `robotAutonomyControllerContextNode`, `robotGoalReviewContextNode`, `buildEnvironmentSelectorEnvelope`, `buildEnvironmentSelectorJsonSchema`, `buildRobotGoalReviewJsonSchema`, `buildRobotAutonomyControllerJsonSchema`) against a synthetic, remote-safe V2 scenario (*"Find my keys in the living room"*, 12 conversation turns, 8 inner-dialogue entries, 8 robot buffer entries, 5 observation-history entries, 4 execution events, 10 autonomy operations, 5 persona sections totaling `1,374 chars`, and standard V2 capabilities). Token estimates use the standard ~4 chars/token heuristic for JSON/English prose; image tokens (~256–1,024+ tok/frame) and `<think>` output tokens are **additional**.

### 3.1 Exact Static Overhead & Schema Sizes

| Component & Source Owner | Exact Chars | ~Tokens | Where Sent |
|---|---:|---:|---|
| `environment-mode.json#intent-orchestrator.systemPrompt` (Human) | `3,015` | `754` | Intent call (`35c` / `9 tok` if `promptDistilled`) |
| `environment-mode.json#intent-orchestrator.autonomySystemPrompt` | `3,188` | `797` | Intent call on autonomy/continuation |
| `environment-mode.json#3.systemPrompt` (Human Task) | `4,581` | `1,145` | Task 0.8B & Vision/Delegated 9B (`35c` if `promptDistilled`) |
| `environment-mode.json#3.autonomySystemPrompt` (Autonomy Task) | `4,642` | `1,161` | Task 0.8B & Vision/Delegated 9B on autonomy |
| `environment-mode.json#3.specialistPrompt` + `PLANNING_DELEGATION_DESCRIPTION` | `296 + 252 = 548` | `137` | Appended to 0.8B Task system prompt (non-distilled) |
| `task-selection.ts:selectorCapabilityRules()` (all V2 actions + vision ops) | `2,361` | `590` | Injected inside Task user JSON (`capabilityRules[]`; stripped only if `promptDistilled`) |
| **`context-builder.node.ts:668-683` injected `locomotion.programSteps`** | **`13,118` raw** (`~9,500` post-`$ref`) | **`3,280` raw** (`~2,375` post-`$ref`) | **COPIED AS RAW JSON SCHEMA INSIDE THE USER MESSAGE** of `planningMessages` (Vision & Delegated 9B)! |
| `task-selection.ts:buildEnvironmentSelectorJsonSchema()` (full V2 + 1 active exec) | `20,770` | `5,193` (GBNF) | Passed to `llama-server` grammar compiler on every Task / Vision / Planner call |
| `environment-mode.json#conversation-context.systemPrompt` / `autonomySystemPrompt` | `1,449` / `1,499` | `362` / `375` | Conversation 9B system prompt |
| `robot-autonomy-controller-mode.json#intent-orchestrator.systemPrompt` | `825` | `206` | Active Operator **9B Call #1** |
| `robot-autonomy-controller-mode.json#policy` (Semi) / `full-policy` (Full) | `2,790` / `4,650` | `698` / `1,163` | Active Operator **9B Call #2** |
| `robot-goal-review-mode.json#policy` | `2,114` | `529` | Goal Review 9B system prompt |
| `ENVIRONMENT_REQUEST_INTENT_JSON_SCHEMA` / `AUTONOMY_CONTEXT_JSON_SCHEMA` | `1,662` / `1,742` | `416` / `436` (GBNF) | Intent / Active Operator Call #1 grammar |
| `buildRobotAutonomyControllerJsonSchema()` (Semi / Full, 10 ops) | `2,804` / `2,720` | `701` / `680` (GBNF) | Active Operator Call #2 grammar |
| `buildRobotGoalReviewJsonSchema()` | `3,081` | `770` (GBNF) | Goal Review grammar |

### 3.2 Per-Call Prompt Size Across ONE Multi-Step Cycle (Text-Only, Excluding Image & `<think>` Tokens)

| Stage / LLM Call | Model Role (Tier) | System Chars (~Tok) | User Chars (~Tok) | **Total Chars (~Tok)** | Fits `8,192` Default Window? |
|---|---|---:|---:|---:|---|
| 1. Active Operator Call #1 (`intent-orchestrator`) | `autonomy` (**9B**) | `825` (`206`) | `4,842` (`1,211`) | **`5,667` (`~1,417`)** | Yes |
| 2. Active Operator Call #2 (`llm`, Full Auto) | `autonomy` (**9B**, `thinking: true`) | `4,650` (`1,163`) | `31,940` (`7,985`) | **`36,590` (`~9,148`)** | **NO — OVERFLOWS before images + `<think>`!** |
| 3. Environment Intent (`intent-orchestrator`, Autonomy) | `orchestrator` (`0.8B`) | `3,188` (`797`) *(or `35` distilled)* | `132` (`33`) | **`3,320` (`~830`)** *(or `167` / `~42`)* | Yes |
| 4a. Task Decision (`4`, if 0.8B runs before delegating) | `environmentActionSelector` (`0.8B`) | `5,133` (`1,283`) *(or `35` distilled)* | `20,745` (`5,186`) *(or `~18.4K` distilled)* | **`25,878` (`~6,470`)** *(or `~4,600`)* | Tight (with real persona/history, overflows 8K) |
| 4b. Vision Planner (`vision-planner`) OR Delegated Planner (`6`) | `environmentVision` / `planner` (**9B**) | `4,581` (`1,145`) | `29,859` (`7,465`) | **`34,440` (`~8,610`)** | **NO — OVERFLOWS before images!** |
| 5. Robot Goal Review (`robot-goal-review#llm`) | `psychotherapist` (**9B**, `thinking: true`) | `2,114` (`529`) | `19,505` (`4,876`) | **`21,619` (`~5,405`)** | Tight (with images + `<think>`, near/over 8K) |
| 6. Environment Conversation (`conversation-model`) | `persona` (**9B**) | `1,445` (`361`) | `16,900` (`4,225`) | **`18,345` (`~4,586`)** | Yes (with 1 image, ~5.5K) |
| **SINGLE-STEP TOTAL (Full Auto, direct `vision-planner`, 6 calls)** | **5× 9B + 1× 0.8B** | **`16,795` (`~4,199`)** | **`103,186` (`~25,797`)** | **`119,981` (`~29,995 tok`)** | **0% KV-cache reuse across all 6 calls** |
| **SINGLE-STEP TOTAL (Full Auto, 0.8B delegates to `6`, 7 calls)** | **5× 9B + 2× 0.8B** | **`21,928` (`~5,482`)** | **`123,931` (`~30,983`)** | **`145,859` (`~36,465 tok`)** | **0% KV-cache reuse across all 7 calls** |
| **SINGLE-STEP TOTAL (Human multi-step, no Active Op, 4 calls)** | **3× 9B + 1× 0.8B** | **`11,155` (`~2,789`)** | **`66,317` (`~16,579`)** | **`77,472` (`~19,368 tok`)** | **×6 continuation steps = ~116,200 prompt tokens!** |

### 3.3 Duplication Matrix: What Gets Re-Serialized Into Every Call

| Context Section | Approx Size | Active Op #1 | Active Op #2 | Intent | Task / Vision | Goal Review | Conversation | **Copies / 1 Step** |
|---|---:|:---:|:---:|:---:|:---:|:---:|:---:|:---:|
| `activePersona` (5 sections) | `1,374–4,500c` | **YES** (ungated) | **YES** (ungated) | no | **YES** | no | **YES** | **4×** |
| `robotStatus` (+ `live` status) | `3,716–4,061c` | no | **YES** | no | **YES** | **YES** | **YES** | **4×** |
| `execution` (task + diffed events) | `2,721–5,232c` | no | **YES** | no | **YES** | **YES** | **YES** | **4×** |
| `conversationHistory` (8–12 turns) | `2,002–3,132c` | no | **YES** | no | **YES** | **YES** | **YES** | **4×** |
| `innerDialogue` (3–12 entries) | `1,913–3,097c` | no | **YES** | no | **YES** | **YES** | **YES** | **4×** |
| `observationHistory` (5 records) | `1,507c` | no | **YES** | no | **YES** | **YES** | **YES** | **4×** |
| `currentEnvironment` / `robotStimulus` | `1,741–11,395c` | partial | **YES** | no | **YES** (+13K schema!) | **YES** | **YES** | **4.5×** |
| `robotHistory` (`verifiedActionHistory`) | `2,871c` | no | **YES** | no | via `execution` | **YES** | via `execution` | **2× direct + 2× exec** |
| Camera JPEG Image(s) | `~256–1024+ tok` | no | **YES** | no | **YES** | **YES** | **YES** | **4× vision encode!** |

### 3.4 Five Specific Code-Level Token & Cache Destroyers

1. **Timestamp Prefix Poisoning (0% KV-Cache Reuse Even Within the Same Node):**
   - `task-selection.ts:366-368`: `buildEnvironmentSelectorEnvelope` emits `currentTime` and `localTime` as the **very first 2 keys** of the user JSON string! Every turn differs at token #1 of the user prompt, making `llama-server` prefix caching impossible even on consecutive steps of the same task.
   - `robot-operator/context-builder.node.ts:570-571` similarly puts `activeOperator.assessedAt` and `localTime` at the top of the JSON, and `robotStatus.live.readAt` / `ageMs` / `observationAgeMs` mutate on every millisecond read.
2. **13.1 KB of Raw JSON Schema Stuffed Into User Prompt (`context-builder.node.ts:668-683`):**
   - `environment_context_builder` loops over `jsonSchema.anyOf` and copies the entire `behavior` and `move` JSON Schema subtrees into `readableContext.currentEnvironment.capabilities.locomotion.programSteps` (`13,118 chars` raw / `~9,500 chars` post-`$ref`) **inside the user message**, even though the full `20,770-char` `jsonSchema` is already passed to `llama-server` for GBNF grammar enforcement!
3. **Divergent Envelope Formats Across Two Separate Context Builders:**
   - `nodes/environment/context-builder.node.ts` wraps data in `{ currentEnvironment, capabilityRules, activePersona, robotStatus, execution, recentConversation, innerDialogue, memories }`.
   - `nodes/robot-operator/context-builder.node.ts` wraps the **same underlying facts** in `{ activeOperator, execution, robotOperatorContext: { activePersona, robotStatus, recentNarrativeContext, verifiedActionHistory, activeDesires, sampledMemories }, robotStimulus }`.
   - Switching between these two incompatible JSON shapes breaks KV-cache reuse AND forces models to parse two entirely different schemas for the same robot state.
4. **Triple `readRobotStatusLive()` & Double `readRobotAutonomyActivity()` I/O Overhead:**
   - Within one `environment-mode` pass, `readRobotStatusLive()` (which reads `environment-bridge-state.json`, queries QueueManager, AND opens `executions.sqlite`!) is called by `robot-status` (`status.node.ts:36`), again by `3` (`context-builder.node.ts:359`), again by `conversation-context` (`context-builder.node.ts:359`), and a 4th time inside `robot-goal-review#robot-status`.
   - Within one `robot-autonomy-controller` pass, `readRobotAutonomyActivity()` is called unconditionally by `task-catalog` (`limit: 25`) AND again by `activity-history` (`limit: 10`).
5. **JSON Pointer `$ref` Obfuscation (`context-serialization.ts`):**
   - `serializeContext()` replaces duplicate objects/strings with `{"$ref":"#/path/to/first"}`. While this shrinks redundant intra-message bloat slightly (e.g., `13.1K` schema copies → `~9.5K`), it forces small and medium LLMs (especially `0.8B` and `9B`) to mentally resolve JSON Pointer paths across a 30 KB flat JSON line, rather than removing the duplicate data at the producer!

---

## 4. Per-File / Owner-Group Audit (`AUDIT_PROTOCOL.md` Checklist)

All **30 non-test `.ts` files** in `packages/core/src/nodes/environment/` and all **14 non-test `.ts` files** in `packages/core/src/environment-interface/` (44 files total) are audited below, followed by an evaluation of all **34 `.spec.ts` files**.

### 4.1 `packages/core/src/nodes/environment/` (30 Implementation Files)

#### `packages/core/src/nodes/environment/action-context-input.node.ts` (89L)
- **Owner:** Environment graph nodes (Core engine, `environment_action_context_input`).
- **Summary:** Verifies that an observation's `actionId` matches `context.environmentActionContext` and exposes the matched record. **Zero runtime callers across all 39 cognitive graphs and all production TypeScript.**
- **Boundary issues:** None (pure verification), but completely orphaned by durable execution receipts (`environment_active_task`).
- **Technical debt:** Dead node registered in `nodes/environment/index.ts`; kept alive solely by two unregistered spec files (`action-context-identity.spec.ts`, `evidence-node-editor-contract.spec.ts`) and a negative assertion in `environment-conversation-memory.spec.ts:130`.
- **Security/privacy notes:** None.
- **Test gap:** Both specs testing it are unregistered in `package.json` (`pnpm test` never runs them).
- **Recommended action:** **DELETE** file, barrel export, and obsolete specs after confirming zero custom-graph consumers.

#### `packages/core/src/nodes/environment/action-parser.node.ts` (259L)
- **Owner:** Environment task admission & capability validation (`environment_action_parser`).
- **Summary:** Calls `validateEnvironmentSelectorOutput()`, checks advertised capabilities (`actions`, `expressionLibrary`, `activeView`/`visualApproach` frame freshness), and produces `{ selection, executionSelection, continueHere, program, taskDecision, visualObservation, actionAdmission }`. **Zero direct graph callers across all 39 graphs** — invoked only as a subroutine by `task-planner.node.ts`.
- **Boundary issues:** Registered as a standalone graph node despite having no graph callers, while `task-planner.node.ts` wraps it and hides an LLM call on top of it.
- **Technical debt:** Legacy `includeResponse` mode and `response`/`hasResponse` outputs remain solely for older unit specs (`compatibility.spec.ts`, `action-parser.node.spec.ts`), even though `environment-mode.json` always invokes it via `task-planner` with `{ includeResponse: false }`.
- **Security/privacy notes:** Properly rejects unadvertised capabilities and stale frames before physical dispatch.
- **Test gap:** `action-parser.node.spec.ts` is registered in `test:durable-execution` and tests real admission boundaries; however `visual-approach.spec.ts` (which tests its `inspect`/`visualApproach` branches) is **unregistered** in `package.json`.
- **Recommended action:** **MERGE** into `environment-interface/task-selection.ts` (as a pure domain validator) or keep as the sole visible parser node once `task-planner.node.ts`'s hidden LLM call is removed.

#### `packages/core/src/nodes/environment/active-task.node.ts` (1,021L)
- **Owner:** Physical task program lifecycle (`environment_active_task`, `environment_active_task_step`, `environment_active_task_wait`).
- **Summary:** Executes admitted `action`, `vision`, and `behavior` steps inside `robot-active-task-mode.json`, owning steering v1 revision tracking, `depthDemand` lifecycle, single-person loss/resume policy, `environment.identify` vision dispatch, mid-action `environment.interpret` steering, and terminal receipt settlement.
- **Boundary issues:**
  1. Directly calls `projectRobotStatus()` (`lines 275, 961`), creating a 3rd competing `robot-status.json` projection writer alongside `robot-status-out` and `task-result`.
  2. Imports and calls `environmentSendActionNode.execute` and `environmentFaceExpressionNode.execute` directly (`lines 283-288`) instead of calling a shared domain command-admission function.
  3. Embeds hardcoded visual obstacle-avoidance steering (`centerMetres < 0.30` → `forward: 25, turn: ±70` at `lines 539-551`) and target dropout coast/scan timers (`lines 618-657`) inside a Core graph node.
- **Technical debt:** 1,021-line monolithic state machine with 45+ mutable fields on `ActiveTaskState` and deep nested `if` branches; `environment_active_task` silently loads `robot-active-task-mode.json` via `loadGraphForMode('robot-active-task')` (`line 189`) instead of a visible `workflow_call`.
- **Security/privacy notes:** Properly fences body ownership (`interpretationFence`), session epochs, and `single_person_resume` operator confirmation.
- **Test gap:** Strong registered coverage in `active-task-state.spec.ts` (81 tests) and `active-task.spec.ts` (26 tests), **but `active-task-gateway.spec.ts` (paired gateway reconnect/takeover tests) and `locomotion-goal.spec.ts` (13 tests covering depth clearance & stall logic) are UNREGISTERED in `package.json`!**
- **Recommended action:** **KEEP & SIMPLIFY** — retain as the single physical-program executor, extract pure command-admission helper from `send-action.node.ts`, unify Robot Status projection, and register the missing gateway/locomotion specs.

#### `packages/core/src/nodes/environment/body-event.node.ts` (71L) & `body-event.schemas.ts` (40L)
- **Owner:** Non-reflex body event interpretation (`body_event_context`, `body_event_decision`) and Environment input join (`environment_event_request`).
- **Summary:** `body_event_context` packages a body event + Robot Status + conversation buffer for `body-event-trigger-mode.json`; `body_event_decision` parses delegate/none JSON; `environment_event_request` merges human, autonomy, and body-event inputs in `environment-mode.json`.
- **Boundary issues:**
  1. `body_event_context` reads **the entire unbounded `conversation` buffer** (`loadBufferForUser(context.username, 'conversation').messages`, `line 15`) and uncompacted `readRobotStatusLive()` (`line 14`) instead of using `conversation_history` / `robot_status` graph nodes (`NODE_WORKFLOW_DESIGN.md:37-41`).
  2. `body_event_context` emits no `jsonSchema`, leaving `body-event-trigger-mode.json#analyze` unconstrained.
  3. Mixes two unrelated responsibilities in one file (`body-event-trigger` nodes + `environment-mode`'s `environment_event_request` join).
- **Technical debt:** `body-event-trigger-mode.json` still carries stale tipped/rapid-movement prompt text already migrated to `fast-body-event-mode.json`.
- **Security/privacy notes:** Unbounded conversation buffer serialization risks leaking full profile dialogue history into a single prompt and overflowing context windows.
- **Test gap:** No direct unit test verifying bounded conversation history or malformed-JSON recovery for `body_event_context` / `body_event_decision`.
- **Recommended action:** **SIMPLIFY / SPLIT** — bound/externalize conversation & status reads to existing nodes, emit strict `jsonSchema`, and move `environment_event_request` to a unified input owner.

#### `packages/core/src/nodes/environment/bridge-input.node.ts` (323L)
- **Owner:** Read-only Environment Bridge observation source (`environment_bridge_input`).
- **Summary:** Exposes 66 output ports covering observation envelope, capabilities, body status, gateway state, and bridge diagnostics. Used in 4 graphs (`environment-mode`, `robot-autonomy-controller`, `robot-goal-review`, `robot-wake-up`).
- **Boundary issues:** Clean read-only boundary, though it couples live `diagnosticsSnapshot` telemetry into every observation read even when callers only need `observation` and `sessionId`.
- **Technical debt:** 66 output ports bloat node schema metadata and execution return objects (`lines 88-163`), yet all 4 graphs collectively connect fewer than 10 ports (`observation`, `sessionId`, `visual`, `visuals`, `isTriggeringObservation`, `bodyEvent`, `bridgeSummary`).
- **Security/privacy notes:** Strips Core-authored metadata via `sanitizeEnvironmentBridgeObservation()`; fences robot status refresh by `robotId` and `epoch`.
- **Test gap:** **`bridge-input.node.spec.ts` (384L, 5 tests) is UNREGISTERED in `package.json`!**
- **Recommended action:** **KEEP & SIMPLIFY** — prune unused diagnostic fan-out ports if no custom graphs bind them, and register `bridge-input.node.spec.ts`.

#### `packages/core/src/nodes/environment/context-builder.node.ts` (761L) & `context-routing.ts` (53L)
- **Owner:** Task & conversation prompt construction (`environment_context_builder`) and context-source routing helpers (`context-routing.ts`).
- **Summary:** Assembles JSON envelopes, schemas, and multimodal message arrays for Task Decision (`purpose: "task"`), Conversation (`purpose: "conversation"`), and Combined modes. Used in 3 graphs (`environment-mode` ×2, `robot-wake-up`, `big-brother-tool`).
- **Boundary issues:**
  1. **Silent behavioral gating inside a context builder (`lines 318-319`):** `isQuietHoursNow()` and `isAutonomousSpeechOnCooldown()` (`90,000 ms`) silently return `{}` to suppress autonomous speech — embedding policy/throttling in a context serializer.
  2. **Hidden live-status I/O (`lines 357-359`):** Calls `readRobotStatusLive()` directly (redundant with upstream `robot_status` node).
  3. **Model-registry lookup coupling (`lines 641-652`):** Inspects `resolveModelForCognitiveMode('environmentActionSelector')` inside a context node to detect `promptDistilled`.
  4. **Duplicate compaction logic:** Re-implements `compactEnvironmentPayload()` and `compactExecution()` inline alongside `execution-context.node.ts` and `task-selection.ts`.
- **Technical debt:** Primary token sink in the system — injects **`13,118 chars` of `locomotion.programSteps` JSON Schema inside the user prompt** (`lines 668-683`), does 6+ redundant `JSON.parse(JSON.stringify(...))` round-trips per call (`lines 447, 451, 457, 464, 475, 621, 627, 637, 666, 682, 702`), and supports 33 input ports and 18 output ports.
- **Security/privacy notes:** Uses `getTriggerConfigService()` safely; strips image pixels from JSON text via `projectEnvironmentVisualFrame`.
- **Test gap:** Heavily tested (`context-builder.node.spec.ts` 1,129L / 31 tests, `context-source-routing.spec.ts` 133L / 6 tests, both registered), but tests lock in the bloated envelope structure and never assert token/byte budgets or KV-cache prefix stability.
- **Recommended action:** **SIMPLIFY / REPLACE** — remove `locomotion.programSteps` schema-in-prompt injection, move quiet-hours/cooldown out of context assembly, move timestamps to the end of user messages for KV-cache prefix stability, and converge with `robot-operator/context-builder.node.ts` into one shared context projection owner.

#### `packages/core/src/nodes/environment/conversation.node.ts` (95L)
- **Owner:** Asynchronous Persona conversation inference & delivery (`environment_conversation`, `environment_conversation_delivery`, `environment_conversation_result`).
- **Summary:** Dispatches `environment.conversation` Coordinator work so inference releases the parent execution lease; `environment_conversation_delivery` awaits work and invokes `environment-conversation-mode.json`; `environment_conversation_result` feeds `environment-conversation-mode`, `robot-wake-up`, and `big-brother-response`.
- **Boundary issues:** `deliverEnvironmentConversation()` (`lines 18-36`) silently invokes `environment-conversation-mode.json` via `loadGraphForMode()` instead of using an explicit `workflow_call` node (`NODE_WORKFLOW_DESIGN.md:42-46`).
- **Technical debt:** `normalizeAutonomousSilence()` (`lines 7-15`) regex-strips `[silent]` only for autonomous turns; three node wrappers exist for one inference-and-deliver lifecycle.
- **Security/privacy notes:** Preserves `inReplyTo` provenance and authenticated `username`.
- **Test gap:** `conversation-delivery.spec.ts` is registered, **but `conversation-linkage.spec.ts` (81L, 4 tests covering delayed reply pairing) is UNREGISTERED in `package.json`!**
- **Recommended action:** **KEEP & SIMPLIFY** — replace hidden child graph call with visible `workflow_call` (or fold into unified loop delivery) and register `conversation-linkage.spec.ts`.

#### `packages/core/src/nodes/environment/expression.node.ts` (66L) & `expression.schemas.ts` (54L)
- **Owner:** Robot display expression dispatch & feedback token preparation (`environment_face_expression`, `environment_expression_feedback`).
- **Summary:** Generates deterministic display tokens, optionally waits for robot speech delivery completion before releasing an expression (`lines 21-29`), and delegates dispatch to `environmentSendActionNode`. Used 15 times across 4 graphs (`environment-mode` ×6, `robot-goal-review` ×4, `fast-body-event` ×3, `robot-display-feedback` ×2).
- **Boundary issues:** `environment_expression_feedback` exists solely as a pass-through relay to pair with `environment_face_expression`, multiplying graph node count by 2× for every expression change and forcing data wires (`message`, `messages[]`, `taskDecision`) to pass through display nodes.
- **Technical debt:** Hardcodes `['tipped', 'rapid_movement']` token prefix `be_` (`lines 14-18`), omitting `servo_stall`; calls `environmentSendActionNode.execute()` directly instead of a shared domain function.
- **Security/privacy notes:** None; validates token presence on `release`.
- **Test gap:** Good registered coverage in `expressions.spec.ts` (8 tests).
- **Recommended action:** **SIMPLIFY** — merge `environment_expression_feedback` into `environment_face_expression` (or handle thinking-state display feedback at the execution-lifecycle layer, eliminating 10 nodes and 30 edges across `environment-mode` and `robot-goal-review`).

#### `packages/core/src/nodes/environment/fast-body-event.node.ts` (118L) & `fast-body-event.schemas.ts` (33L)
- **Owner:** Fast reflex body-event prompt builder & speech parser (`fast_body_event_context`, `fast_body_event_response`).
- **Summary:** Selects editable prompt by `eventKind` (`tipped`, `rapid_movement`, `servo_stall`), reads up to `recentReactionLimit` (default 6) prior remarks from `ExecutionStore`, emits strict `{ speech }` schema, and validates model output. Used only in `fast-body-event-mode.json`.
- **Boundary issues:** Opens `ExecutionStore` directly (`line 42`) to scan prior node executions (`iterateNodeExecutions`); acceptable since `ExecutionStore` is the canonical owner of execution history.
- **Technical debt:** Minimal; well-scoped and crisp.
- **Security/privacy notes:** Scopes `ExecutionStore` query to authenticated `username` and omits raw IMU/telemetry from the lightweight prompt while keeping full event on execution record.
- **Test gap:** Well covered by registered `fast-body-event.spec.ts` (6 tests).
- **Recommended action:** **KEEP**.

#### `packages/core/src/nodes/environment/feedback.node.ts` (77L)
- **Owner:** Environment terminal feedback lookup (`environment_feedback`).
- **Summary:** Searches an observation's `feedback[]` array for the newest terminal entry matching `actionId`. **Zero runtime callers across all 39 cognitive graphs and all production TypeScript.**
- **Boundary issues:** Completely superseded by `environment_active_task_wait` and `ExecutionStore` physical result delivery.
- **Technical debt:** Orphaned dead code kept alive only by unregistered `evidence-node-editor-contract.spec.ts` and a negative check in `environment-conversation-memory.spec.ts:130`.
- **Security/privacy notes:** None.
- **Test gap:** Only tested by unregistered, bit-rotted spec.
- **Recommended action:** **DELETE** file, barrel export, and obsolete spec references.

#### `packages/core/src/nodes/environment/image-input.node.ts` (153L)
- **Owner:** Camera stream-cache read dispatch (`environment_visual_read`) and JPEG frame selection/validation (`environment_image_input`).
- **Summary:** `environment_visual_read` dispatches `environment.visual-read` Coordinator work (skipping if `selectedContext.sources.vision` already has fresh frames for the session); `environment_image_input` awaits that work or inspects supplied frames, validates JPEG magic bytes, records frames in `ExecutionStore`, and emits OpenAI-style `image_url` parts. Used across 5 graphs.
- **Boundary issues:** Clean separation of stream-cache read vs physical `captureImage`, though splitting into 2 chained nodes forces every vision-capable graph to wire both (`read-camera` → `image-input`).
- **Technical debt:** Legacy `terminalFeedback` / `baselineFrame` correlation path (`lines 114-136`) is dead in all current graphs (no graph connects `terminalFeedback`, `actionId`, or `correlationId` to `environment_image_input`).
- **Security/privacy notes:** Strictly validates JPEG headers and 256 KB cap via `validEnvironmentJpegDataUrl()`; prevents invalid/non-JPEG data URLs from entering model requests.
- **Test gap:** Covered by registered `visual-read.spec.ts` (10 tests). Note: unregistered `evidence-node-editor-contract.spec.ts` has bit-rotted assertions for this node's old name and input list.
- **Recommended action:** **SIMPLIFY / MERGE** — combine `environment_visual_read` + `environment_image_input` (with an optional `readLiveCache: boolean` property) and delete unused `terminalFeedback`/`baselineFrame` legacy ports.

#### `packages/core/src/nodes/environment/index.ts` (21L)
- **Owner:** Environment node barrel exports.
- **Summary:** Re-exports all 28 environment node definitions.
- **Boundary issues:** Exports 4 orphaned nodes (`action-context-input`, `feedback`, `map-input`, `result-wait`) and 2 internal-only nodes (`action-parser`, `send-action`), cluttering the editor node palette.
- **Technical debt:** Barrel bloat tracks orphaned files.
- **Security/privacy notes:** None.
- **Test gap:** Indirectly covered by `validate:graphs` / `validate:node-defaults`.
- **Recommended action:** **SIMPLIFY** — remove exports of deleted/internalized nodes.

#### `packages/core/src/nodes/environment/map-input.node.ts` (102L)
- **Owner:** Static graph-authored map/location JSON parser (`environment_map_input`).
- **Summary:** Parses `mapJson` / `locationJson` node properties. **Zero runtime callers across all 39 cognitive graphs and all production TypeScript** (referenced only in a stale bundled mobile graph and a Sept-2026 local backup).
- **Boundary issues:** Speculative unused scaffolding (`AGENTS.md`: do not leave unused/speculative nodes).
- **Technical debt:** 102 lines of dead code with zero tests.
- **Security/privacy notes:** None.
- **Test gap:** **0 tests.**
- **Recommended action:** **DELETE** file and barrel export.

#### `packages/core/src/nodes/environment/observation-history.node.ts` (17L), `save-visual-observation.node.ts` (55L), `observation.schemas.ts` (37L) & `visual-observation-output.ts` (10L)
- **Owner:** Durable visual observation history & persistence (`observation_history`, `save_visual_observation`).
- **Summary:** `observation_history` reads recent image-linked interpretations from `ExecutionStore`; `save_visual_observation` validates and checkpoints a model's `visualObservation`; `visual-observation-output.ts` is a 10-line validation wrapper shared with `goal-review-parser.node.ts`.
- **Boundary issues:** **`save-visual-observation.node.ts:36-52` violates `NODE_WORKFLOW_DESIGN.md:37-41`** by secretly invoking `InnerDialogueBufferNode.execute()` and `InnerDialogueSaverNode.execute()` inside an output node whenever `isAutonomous` is true, concealing buffer writes and memory saves from the graph canvas!
- **Technical debt:** 10-line `visual-observation-output.ts` helper can live directly in `visual-observation.ts`.
- **Security/privacy notes:** Scopes observation queries by robot/adapter identity via `visualObservationSource`.
- **Test gap:** Indirectly tested through `active-task-state.spec.ts` and `context-builder.node.spec.ts`; hidden inner-dialogue side effect in `save_visual_observation` lacks isolated contract tests.
- **Recommended action:** **SIMPLIFY** — remove hidden `InnerDialogueBufferNode`/`InnerDialogueSaverNode` calls from `save_visual_observation` (or wire explicitly where needed) and inline `visual-observation-output.ts`.

#### `packages/core/src/nodes/environment/result-wait.node.ts` (53L)
- **Owner:** Legacy durable robot-result wait node (`environment_result_wait`).
- **Summary:** Waits for `physical_result` and `observation_received` for a list of command IDs. **Zero runtime callers across all 39 cognitive graphs and all production TypeScript** (referenced only in `nodes/types.ts` color map, `graph-executor.spec.ts` synthetic test graphs, and a negative check in `wake-up.graph.spec.ts`).
- **Boundary issues:** Completely superseded by `environment_active_task_wait` in `robot-active-task-mode.json`.
- **Technical debt:** Dead node definition polluting palette and color registry.
- **Security/privacy notes:** None.
- **Test gap:** Only used as a mock fixture in `graph-executor.spec.ts`.
- **Recommended action:** **DELETE** file, barrel export, and `nodes/types.ts` entry (update `graph-executor.spec.ts` to use an inline test node or `environment_active_task_wait`).

#### `packages/core/src/nodes/environment/send-action.node.ts` (279L)
- **Owner:** Environment Bridge action admission & Coordinator enqueueing (`environment_send_action`).
- **Summary:** Checks bridge readiness, body authentication, and advertised actions, calls `prepareEnvironmentCommand()`, and dispatches `coordinator_work` via `context.graphExecution.dispatch()`. **Zero direct graph callers across all 39 graphs** — called only as an internal helper by `active-task.node.ts:285` and `expression.node.ts:30`.
- **Boundary issues:**
  1. Still checked defensively by stale code in `packages/core/src/queue/execution-engine.ts:93` and `packages/core/src/api/handlers/persona-chat.ts:435` looking for completed `environment_send_action` graph nodes (which never exist in current graphs!).
  2. Emits unconditional `console.log`/`console.warn` (`lines 218-237`).
- **Technical debt:** Exposes 16 output ports and editor property schemas (`maxDurationMs`, `defaultDurationMs`, `allowedActions`) for a node that is never placed on a canvas.
- **Security/privacy notes:** Enforces `context.activeProgram` requirement for locomotion goals (`line 177`) and rejects unauthenticated physical body actions (`line 159`).
- **Test gap:** Covered indirectly via `expressions.spec.ts` and `compatibility.spec.ts` (note: `expressions.spec.ts:34` mocks `environmentSendActionNode.execute` rather than testing the real boundary in its first test).
- **Recommended action:** **SIMPLIFY / INTERNALIZE** — convert into a plain domain helper in `environment-interface/` (removing dead graph-node registration and stale checks in `execution-engine.ts` / `persona-chat.ts`), unless owner explicitly wants a canvas-usable raw-action node.

#### `packages/core/src/nodes/environment/send-text.node.ts` (154L)
- **Owner:** Outbound text streaming to Body Control Cockpit (`environment_send_text`).
- **Summary:** Extracts text from string/entry/entries inputs and dispatches `environment_text_stream` via durable outbox (or `queueEnvironmentBridgeText` fallback) for connected bridge sessions. Actively used in **7 graphs** (`environment-conversation`, `robot-wake-up`, `dual`, `agent`, `emulation`, `big-brother-response`, `big-brother-tool`).
- **Boundary issues:** Clean, well-bounded output node; note fallback to direct `queueEnvironmentBridgeText()` when `context.graphExecution` is absent (`line 143`).
- **Technical debt:** Low.
- **Security/privacy notes:** Delivers only to active connected session; preserves role/source/timestamp provenance.
- **Test gap:** Covered by registered `tests/send-text.node.spec.mts`.
- **Recommended action:** **KEEP**.

#### `packages/core/src/nodes/environment/status.node.ts` (41L)
- **Owner:** Read-only bridge summary & telemetry snapshot (`environment_bridge_status`).
- **Summary:** Returns `summarizeEnvironmentBridgeState()` and last 8 diagnostic session telemetry records. Used only in `robot-status-mode.json#environment-status`.
- **Boundary issues:** Overlaps heavily with `environment_bridge_input` (which already exports `bridgeSummary`, `sessions`, `diagnosticsSnapshot`, `pendingCommandCount`, and `bodyStatus`).
- **Technical debt:** Second read-only bridge status node for essentially the same underlying store calls.
- **Security/privacy notes:** Read-only; no private profile leakage.
- **Test gap:** Tested indirectly via `robot-status.spec.ts`.
- **Recommended action:** **MERGE** into `environment_bridge_input` (or keep only if `robot-status-mode.json` stays separate).

#### `packages/core/src/nodes/environment/task-planner.node.ts` (39L)
- **Owner:** Task plan resolution & hidden larger-model delegation (`environment_task_planner`).
- **Summary:** Parses task output via `environmentActionParserNode`; if `{"delegatePlanning": true}`, dynamically imports `graph-executor.ts` and runs an invisible synthetic `model_router` (`id: 'planning-model'`, `role: 'planner'`), then parses its result. Used only in `environment-mode.json#6`.
- **Boundary issues:**
  1. **Direct violation of `NODE_WORKFLOW_DESIGN.md:33-41`:** Conceals a 9B LLM inference call (`role: "planner"`) inside a parser node with no visible red LLM node on the canvas!
  2. **Circular dependency:** `nodes/environment/task-planner.node.ts` dynamically imports `../../graph-executor.js` (`line 24`), which imports `nodes/index.ts` → `nodes/environment/index.ts`.
  3. **Bypasses `save-task-decision`:** The delegated 9B plan response never reaches `environment-mode.json#save-task-decision`, which instead records `{"delegatePlanning": true}`!
- **Technical debt:** Exists only as a patch over the 0.8B/9B planning split.
- **Security/privacy notes:** Properly rejects malformed delegation payloads and validates the delegated plan through `environmentActionParserNode`.
- **Test gap:** Covered in `request-routing.spec.ts` (with mocked `callLLM`).
- **Recommended action:** **DELETE** — eliminate the hidden LLM call; either make delegation an explicit visible branch or remove the 3-node planning chain in favor of the unified reasoning loop.

#### `packages/core/src/nodes/environment/training-output.node.ts` (34L) & `training-output.schema.ts` (22L)
- **Owner:** Environment decision rollout recorder (`environment_training_output`).
- **Summary:** Saves `(messages, observedOutput)` pairs into `memory/training/environment/` for `intent` and `task` specialists (`environment-mode.json#save-intent-decision` & `save-task-decision`).
- **Boundary issues:** Opens `ExecutionStore` on every turn solely to read `graphHash` (`lines 18-21`), even though `context.graphExecution` already owns execution metadata. Swallows all persistence errors to `console.error` (`lines 28-31`) — acceptable for non-blocking telemetry, though `error` output port is unconnected in `environment-mode.json`.
- **Technical debt:** Graph wiring bug in `environment-mode.json#save-task-decision` feeds `3.messages` paired with `vision-planner.response` under `sourceNodeId: "4"`, corrupting the `task` training bank whenever Vision Planner runs!
- **Security/privacy notes:** Stores into profile-scoped `memory/training/environment/` via `environment-training-bank.ts`.
- **Test gap:** Bank owner tested in `environment-training-bank.spec.ts`; no test catches the `vision-planner` prompt/response mismatch in `environment-mode.json`.
- **Recommended action:** **KEEP & FIX** — expose `graphHash` on `GraphNodeExecution` to avoid reopening SQLite per turn, and fix `save-task-decision` wiring (or replace with trajectory-level rollout capture under the new loop).

#### `packages/core/src/nodes/environment/training-review.node.ts` (67L) & `training-review.schemas.ts` (28L)
- **Owner:** Offline Sleep-stage training candidate curator nodes (`environment_training_review_input`, `environment_training_review_save`).
- **Summary:** Loads one saved decision candidate + correlated execution evidence for `environment-training-curator-mode.json`, then validates and saves the curator's verdict/correction proposal.
- **Boundary issues:** Clean offline boundary.
- **Technical debt:** `training-review.node.ts:53` hacks around the lack of a `jsonSchema` port by accepting 3 field name variants (`correctedOutput ?? corrected_output ?? 'corrected output'`).
- **Security/privacy notes:** Profile-scoped via `context.username`; throws cleanly if identity missing.
- **Test gap:** Covered by registered `training-review.graph.spec.ts` (1 test).
- **Recommended action:** **KEEP & SIMPLIFY** — emit strict `jsonSchema` from `environment_training_review_input` and remove ad-hoc key fallbacks.

---

### 4.2 `packages/core/src/environment-interface/` (14 Implementation Files)

#### `packages/core/src/environment-interface/active-task.ts` (479L)
- **Owner:** Active Task locomotion-goal normalization/evaluation, depth-clearance analysis, stall detection, single-person loss tracking, and `identifyActiveTaskImage` vision RPC.
- **Summary:** Pure domain logic for `distance`/`relativeTurn`/`approach`/`follow`/`visual` goals + `observeSinglePerson` + `identifyActiveTaskImage` (`callLLM({ role: 'environmentVision' })`).
- **Boundary issues:**
  1. **Hardcoded model prompts outside editable graphs (`lines 417, 428`):** `TARGET_ACQUISITION_INSTRUCTION` (`1,091 chars`) and the `490-char` evaluation prompt live in TypeScript rather than editable graph config, AND `callLLM` omits `enableThinking: false` (risking multi-second `<think>` latency during active movement!).
  2. **Host-side obstacle avoidance & stall cutoff (`lines 43, 160, 190-198, 238-255`):** Hardcodes `MIN_FORWARD_CLEARANCE_METRES = 0.30` and `stalledSamples >= 4 && elapsedMs >= 5_500`. Verify against `AGENTS.md` / `ROBOT_BIBLE.md` whether closed-loop obstacle avoidance and stall handling should stay in Core vs Body Control/NeuralPose.
- **Technical debt:** Mixes pure math/geometry helpers with an LLM network call (`callLLM` import at `line 4`).
- **Security/privacy notes:** Validates frame IDs, normalized coordinates `[0,1]`, and timestamp freshness.
- **Test gap:** **`locomotion-goal.spec.ts` (13 tests covering `evaluateLocomotionGoal`, `summarizeDepthSpatialClearance`, `trackLocomotionProgress`) is UNREGISTERED in `package.json`!**
- **Recommended action:** **KEEP & SIMPLIFY** — explicitly pass `enableThinking: false` in `identifyActiveTaskImage` (or move vision evaluation into an editable graph/tool), separate pure math from `callLLM`, and register `locomotion-goal.spec.ts`.

#### `packages/core/src/environment-interface/body-events.ts` (10L)
- **Owner:** Canonical typed body-event workflow router (`resolveBodyEventGraph`).
- **Summary:** Maps `wake` → `'robot-wake-up'`, `tipped | rapid_movement | servo_stall` → `'fast-body-event'`, all others → `'body-event-trigger'`.
- **Boundary issues:** None — clean single owner used by bridge admission and `brain/agents/body-event-trigger`.
- **Technical debt:** None (10 lines).
- **Security/privacy notes:** Deterministic routing on typed event kind; no text-parsing injection risk.
- **Test gap:** Covered by registered `body-events.spec.ts`.
- **Recommended action:** **KEEP**.

#### `packages/core/src/environment-interface/conversation.ts` (16L)
- **Owner:** Finite Coordinator handler for async Environment conversation inference (`runEnvironmentConversationWork`).
- **Summary:** Executes a synthetic `model_router` node via `executeNodeByType()` inside a Coordinator worker and returns `{ response }`.
- **Boundary issues:** Calls `executeNodeByType` with a fake `modelNode` wrapper (`lines 12-13`) solely to invoke `ModelRouterNode` (which itself is a thin wrapper around `callLLM`).
- **Technical debt:** Indirection wrapper (`conversation.node.ts` → Coordinator → `conversation.ts` → `executeNodeByType` → `ModelRouterNode` → `callLLM`).
- **Security/privacy notes:** Propagates `username` and `AbortSignal`.
- **Test gap:** Covered by registered `conversation.spec.ts` (8 tests).
- **Recommended action:** **KEEP** (or simplify to call `callLLM` directly / remove if conversation merges into the primary reasoning turn).

#### `packages/core/src/environment-interface/diagnostics.ts` (427L)
- **Owner:** In-memory Environment Bridge telemetry, connection availability, and bounded latest image/WAV diagnostics store.
- **Summary:** Aggregates byte/message rates, media counts, `robotStatus`, recognition metrics, and bounded `recentEvents` (max 40), `image` (max 256 KB), `audio` (max 512 KB WAV) for Agent Monitor and Bridge UI.
- **Boundary issues:** Clean read/telemetry boundary; does not admit work or own lifecycle state.
- **Technical debt:** `sessions` and `media` `Map`s (`lines 147-148`) have no max-session eviction bound if many ephemeral session IDs connect over long uptime (each entry can hold up to 768 KB of media buffers).
- **Security/privacy notes:** Validates RIFF/WAVE header and strict size caps on diagnostic audio/image buffers; subscriber errors are safely isolated (`line 191`).
- **Test gap:** **BOTH `diagnostics.spec.ts` (8 tests) and `diagnostics-api.spec.ts` (2 tests) are UNREGISTERED in `package.json`!**
- **Recommended action:** **KEEP** — add bounded session eviction (e.g. LRU cap on disconnected sessions) and register both specs in `package.json`.

#### `packages/core/src/environment-interface/display-feedback.ts` (36L)
- **Owner:** Non-graph display feedback coordinator helper (`submitDisplayFeedback`, `reportGraphDisplayFailure`).
- **Summary:** Submits `environment.display-feedback` Coordinator work (which runs `robot-display-feedback-mode.json`) and dispatches conditional error faces when a graph fails after setting a display token.
- **Boundary issues:** Clean single owner.
- **Technical debt:** Minimal.
- **Security/privacy notes:** Uses `ifToken` conditional replacement so stale failures cannot overwrite newer expressions.
- **Test gap:** Covered by registered `expressions.spec.ts`.
- **Recommended action:** **KEEP**.

#### `packages/core/src/environment-interface/index.ts` (9L)
- **Owner:** Public barrel for `environment-interface`.
- **Summary:** Re-exports `types`, `body-events`, `store`, `diagnostics`, `visual-correlation`, `timing`, `visual-approach`, `perception`, `active-task` (notably omits `task-selection`, `conversation`, `display-feedback`, `interpretation`, which are imported directly by path).
- **Boundary issues:** None.
- **Technical debt:** Inconsistent barrel coverage (4 modules excluded from `index.ts`).
- **Security/privacy notes:** None.
- **Test gap:** N/A.
- **Recommended action:** **KEEP**.

#### `packages/core/src/environment-interface/interpretation.ts` (108L)
- **Owner:** Mid-action instruction interpretation (`interpretationBody`, `interpretationGraph`, `interpretInstructions`).
- **Summary:** When user input arrives while `active-task` is executing a continuous gait, constructs a read-only `GraphNodeExecution`, surgically rewrites `environment-mode.json` to strip output/display/buffer nodes (`interpretationGraph`), and runs the mutated prefix graph to precompute Intent + Task decisions without taking the execution lease.
- **Boundary issues:** **Severe fragile coupling (`lines 31-63`):** Hardcodes runtime graph-topology surgery assuming `environment-mode.json`'s exact node types (`environment_action_parser`/`environment_task_planner`, `conversation_buffer`, `memory_capture`, `environment_expression_feedback`, `environment_face_expression`, `user_input`, `memory_router`) and assumes display nodes pass data via `targetHandle === 'control'`. Any refactor of `environment-mode.json` breaks this function!
- **Technical debt:** Exists only because `environment-mode.json` conflates read/reasoning with side effects in a 43-node monolithic graph. In a native tool-calling loop, mid-action steering simply appends a new `role: "user"` message to the live loop trajectory without cloning and rewriting a JSON DAG!
- **Security/privacy notes:** Enforces read-only `forbidden()` guards on `dispatch`, `callGraph`, `waitForEvent`, `recordTask`, `recordObservation`, and validates profile ownership (`line 74`).
- **Test gap:** Tested via `active-task-state.spec.ts` and unregistered `active-task-gateway.spec.ts`.
- **Recommended action:** **DELETE / REPLACE** during reasoning-loop migration (replace graph surgery with direct read-only loop turn or clean pure-function interpreter).

#### `packages/core/src/environment-interface/perception.ts` (194L)
- **Owner:** Local recognition schema validation, freshness/epoch fencing, and frame-to-recognition association (`normalizeEnvironmentPerception`, `retainedEnvironmentPerception`, `currentEnvironmentPerception`, `projectEnvironmentVisualFrame`, `recognitionImageAssociation`).
- **Summary:** Validates v1 perception packets from Body Control, enforces 30s max validity window and gateway/robot/epoch fencing, and matches recognition `sourceFrame` to attached JPEG frames.
- **Boundary issues:** Clean, strict domain boundary.
- **Technical debt:** Low; well-structured.
- **Security/privacy notes:** Strictly bounds string lengths, box coordinates, list sizes (32 objects, 8 uncertainties), and face match ages (`<= 3000 ms`); keeps identity estimates explicitly non-authoritative.
- **Test gap:** Registered `perception.spec.ts` (12 tests) is strong; **`perception-gateway.spec.ts` (298L) is UNREGISTERED in `package.json`.**
- **Recommended action:** **KEEP** (register `perception-gateway.spec.ts`).

#### `packages/core/src/environment-interface/store.ts` (1,465L)
- **Owner:** Canonical Environment Bridge state persistence (`logs/run/environment-bridge-state.json`), observation/perception/locomotion ingestion, command normalization & dispatch, visual-read & `depthDemand` reconciliation, and physical action result delivery into `ExecutionStore` + `UnifiedQueueManager`.
- **Summary:** The core transport/lifecycle bridge between Body Control and Ainekio OS durable execution.
- **Boundary issues:**
  1. **Direct profile-file bypass (`lines 65-77`):** `environmentObservationResource()` checks `fs.existsSync(path.join(getProfilePaths(username).etc, 'models.json'))` directly instead of using `storageClient` (can fail or bypass abstraction on encrypted/external profiles).
  2. **In-memory vs on-disk split (`lines 290-307`):** `updateEnvironmentSensorObservation()` mutates module-local `cachedBridgeState` WITHOUT persisting to `environment-bridge-state.json` (intentional for 50 Hz sensor throughput, but out-of-process workers reading `environment-bridge-state.json` from disk see stale `perception`/`locomotionMeasurement`).
  3. **Module-import side effect (`lines 1444-1465`):** Attaches a global `getQueueManager().addEventListener(...)` at module evaluation time, complicating test isolation and process boundaries.
  4. **God-file mixing 5 responsibilities:** Bridge JSON file cache, command validation (`normalizeAction` — duplicating parts of `task-selection.ts:normalizeAction`!), sensor waiter coalescing, `depthDemand` reconciliation, and action-result reconciliation (`recordEnvironmentActionResult`).
- **Technical debt:**
  - `isLegacyBridgeDeliveryFailure()` compatibility shim (`lines 1351-1356`) flagged for removal once old failures retire.
  - `normalizeAction()` (`lines 938-1029`) partially duplicates validation rules in `task-selection.ts:425-549` (for example, `move` gait/speed/stride/rate bounds are validated in `task-selection.ts` but NOT in `store.ts`!).
  - `summarizeEnvironmentBridgeState()` (`lines 334-352`) calls `getQueueManager().getAllTasks()` and filters in O(sessions × tasks) on every bridge read/node execution.
- **Security/privacy notes:** Uses atomic temp-file-plus-rename (`STATE_FILE.<pid>.<uuid>.tmp`), validates `username` regex in `environmentObservationResource`, enforces profile ownership (`parentWork.username !== options.username` at `line 743`), and restricts `speak` actions strictly to `source === 'system' && metadata.owner === 'tts-out'`.
- **Test gap:** Strong registered coverage (`stream-freshness.spec.ts`, `failed-execution-stream.spec.ts`, `visual-read.spec.ts`, `compatibility.spec.ts`, `perception.spec.ts`), **but `action-first-observation.spec.ts` (containing retired Boredom Movement tests) is UNREGISTERED.**
- **Recommended action:** **KEEP & SPLIT/SIMPLIFY** — unify `normalizeAction` contract with `task-selection.ts`, fix `environmentObservationResource` to use `storageClient`, register explicit queue-listener init instead of import side-effect, and delete `isLegacyBridgeDeliveryFailure` once retired.

#### `packages/core/src/environment-interface/task-selection.ts` (1,093L)
- **Owner:** Shared Task Selection contract (`buildEnvironmentSelectorEnvelope`, `buildEnvironmentSelectorJsonSchema`, `validateEnvironmentSelectorOutput`, `projectSelectorState`, `projectSpatialAffordances`, `projectEnvironmentHistory`).
- **Summary:** Owns the entire Environment Task prompt envelope, JSON Schema (for GBNF), and strict JSON output validator shared by `environment_context_builder`, `environment_action_parser`, and training scripts.
- **Boundary issues:** Clean domain owner per `MAINTAINED_SURFACE.md:227-232`, but carries heavy legacy/bloat baggage from the multi-stage pipeline.
- **Technical debt:**
  1. **KV-cache killer (`lines 366-368`):** Places `currentTime` and `localTime` as the first keys of the envelope JSON.
  2. **`20,770-char` monolithic `anyOf` JSON Schema (`lines 657-915`):** Combines `executionDisposition`, `taskDecision` (11 fields), `program.steps[]` (`action` with 5 variants + 4 `vision` ops + `behavior` with nested `locomotionGoal`), and optional `response` into one gigantic grammar that slows `llama-server` GBNF compilation and confuses `0.8B` models — AND gets re-stuffed into user prompts by `context-builder.node.ts`!
  3. **Duplicate `normalizeAction()` (`lines 425-549`):** Overlaps `store.ts:938-1029`.
  4. **Unnecessary prose `capabilityRules` (`2,361 chars`, `lines 295-338`):** Repeats rules already expressed in the system prompt and JSON schema descriptions.
  5. **Legacy `includeResponse = true` default (`lines 783, 972`):** Combined task+speech mode is unused in `environment-mode.json` (`purpose: "task"` always sets `includeResponse: false`), kept only for legacy tests.
- **Security/privacy notes:** Strictly enforces advertised capability constraints and rejects extra/unknown fields before action admission.
- **Test gap:** Well covered by `action-parser.node.spec.ts`, `context-builder.node.spec.ts`, and `brain/training/environment-action-selector/*.spec.ts`.
- **Recommended action:** **SIMPLIFY** — when moving to native OpenAI `tools`/`tool_calls`, split this monolithic 20.7 KB `anyOf` schema into clean, concise individual tool schemas (`move`, `request_motion`, `capture_image`, `face_expression`, `vision_op`, `behavior`, `stop`) and eliminate `capabilityRules` + prefix timestamps.

#### `packages/core/src/environment-interface/timing.ts` (147L)
- **Owner:** Monotonic action/camera stage timing normalization and duration calculation (`normalizeEnvironmentActionTiming`, `mergeEnvironmentActionTiming`, `environmentActionStageDurations`, `attachEnvironmentObservationTiming`, `withoutEnvironmentDeliveryTiming`).
- **Summary:** Merges owner-recorded timestamps across queue, bridge, adapter, and camera stages without fabricating missing stages; strips delivery timing before content-hashing immutable observations.
- **Boundary issues:** None; clean pure helper module.
- **Technical debt:** Minimal.
- **Security/privacy notes:** None.
- **Test gap:** **`timing.spec.ts` (100L, 3 tests) is UNREGISTERED in `package.json`!**
- **Recommended action:** **KEEP** (register `timing.spec.ts` in `package.json`).

#### `packages/core/src/environment-interface/types.ts` (493L)
- **Owner:** Canonical TypeScript types for Environment actions, capabilities, observations, locomotion goals/measurements, spatial curiosity, bridge state, and operator handoffs.
- **Summary:** Single source of truth for Environment Interface data contracts.
- **Boundary issues:** Clean leaf module (imports only `import('../queue/types.js').BodyLease` as a type).
- **Technical debt:** Retains legacy `EnvironmentLocationData`, `EnvironmentMapData`, `EnvironmentMapLandmark`, `EnvironmentMapRegion`, `EnvironmentMapPath` (`lines 196-259`, 64 lines) and `activeView`/`visualApproach` contracts that have minimal or zero runtime producers on V2.
- **Security/privacy notes:** None.
- **Test gap:** Typechecked via `pnpm typecheck:core`.
- **Recommended action:** **KEEP** (prune dead map/location types once `map-input.node.ts` is removed if no adapter uses them).

#### `packages/core/src/environment-interface/visual-approach.ts` (189L)
- **Owner:** Normalization and terminal-status helpers for `inspect` / `visualApproach` active-view targets and progress (`normalizeEnvironmentTargetBox`, `normalizeEnvironmentVisualTarget`, `normalizeEnvironmentVisualInspectionTarget`, `normalizeEnvironmentActiveViewProgress`).
- **Summary:** Validates normalized `[0,1]` bounding boxes (used actively by `task-selection.ts` and `active-task.ts`) plus legacy `inspect`/`visualApproach` target specs.
- **Boundary issues:** Clean pure validator module.
- **Technical debt:** `inspect` and `visualApproach` active-view progress contracts (`lines 84-189`) are largely superseded by V2's `vision` (`acquire`/`search`/`select`/`release`) + `locomotionGoal` (`approach`/`follow`) contracts in `active-task.ts`, though still advertised/tested for compatibility.
- **Security/privacy notes:** Strictly validates bounds and text lengths.
- **Test gap:** **`visual-approach.spec.ts` (438L, 5 tests) is UNREGISTERED in `package.json`!**
- **Recommended action:** **KEEP** `normalizeEnvironmentTargetBox`; **DEFER / SIMPLIFY** legacy `inspect`/`visualApproach` schemas once confirmed unused by V2 Body Control adapter; register `visual-approach.spec.ts` while retained.

#### `packages/core/src/environment-interface/visual-correlation.ts` (43L)
- **Owner:** JPEG data-URL validation (`validEnvironmentJpegDataUrl`) and cycle-correlated visual check (`hasFreshCorrelatedVisual`).
- **Summary:** Verifies base64 JPEG SOI (`FFD8`), SOS (`FFDA`), EOI (`FFD9`), and 256 KB max size; checks observation correlation to a `cycleId`.
- **Boundary issues:** Clean pure utility.
- **Technical debt:** Minor — `hasFreshCorrelatedVisual()` is a legacy Boredom/observer cycle helper; verify remaining runtime callers.
- **Security/privacy notes:** Enforces strict JPEG binary structure and 256 KB payload cap, preventing malformed data URLs or memory bombs.
- **Test gap:** Covered indirectly via `visual-read.spec.ts` and `perception.spec.ts`.
- **Recommended action:** **KEEP** `validEnvironmentJpegDataUrl`; check and prune `hasFreshCorrelatedVisual` if orphaned.

---

### 4.3 Evaluation of All 34 `.spec.ts` Suites (Contract Quality vs. Brittleness & Registration Gaps)

A critical finding of this audit is that **12 of the 34 `.spec.ts` files (35.3%)** in `packages/core/src/nodes/environment/` and `packages/core/src/environment-interface/` are **NOT registered in `package.json`** and are therefore **NEVER executed by `pnpm test` or `pnpm verify`!**

#### Unregistered `.spec.ts` Files (12 Total — Silent Bit-Rot & Blind Spots)

| File | Lines | Status & Assessment |
|---|---:|---|
| `nodes/environment/evidence-node-editor-contract.spec.ts` | 104L | **BIT-ROTTED & LOCKS IN ORPHANS:** Tests 2 orphaned nodes (`action-context-input`, `feedback`) AND asserts stale `environmentImageInputNode.name === 'Select Camera Frames for Current Action'` + 7 old inputs (actual node has 12 inputs and name `'Select Available Camera Evidence'`). **DELETE.** |
| `nodes/environment/action-context-identity.spec.ts` | 39L | Tests orphaned `action-context-input.node.ts`. **DELETE** with its node. |
| `nodes/environment/bridge-input.node.spec.ts` | 384L | **VALUABLE REAL CONTRACT TESTS** (boot telemetry refresh, session/epoch fencing) silently skipped by CI! **REGISTER.** |
| `nodes/environment/conversation-linkage.spec.ts` | 81L | **VALUABLE REAL CONTRACT TESTS** (delayed reply `inReplyTo` pairing across corrections) silently skipped! **REGISTER.** |
| `environment-interface/action-first-observation.spec.ts` | 118L | **STALE:** Test #3 references retired `"Boredom Movement stimulus capture"`. **PRUNE / UPDATE & REGISTER** remaining valid assertions. |
| `environment-interface/active-task-gateway.spec.ts` | 435L | **HIGH-VALUE PAIRED GATEWAY TESTS** (manual takeover, lost terminal receipt, reconnect settlement) silently skipped! **REGISTER** (or move to paired qualification script). |
| `environment-interface/diagnostics.spec.ts` | 229L | **VALUABLE REAL CONTRACT TESTS** (media bounds, connection diagnostics) silently skipped! **REGISTER.** |
| `environment-interface/diagnostics-api.spec.ts` | 125L | **VALUABLE REAL CONTRACT TESTS** (service-token allowlist, WAV handler) silently skipped! **REGISTER.** |
| `environment-interface/locomotion-goal.spec.ts` | 252L | **HIGH-VALUE REAL CONTRACT TESTS** (13 tests: distance, relativeTurn, Crab projection, MoGe depth clearance, stall detection) silently skipped! **REGISTER.** |
| `environment-interface/perception-gateway.spec.ts` | 298L | Paired gateway perception test silently skipped. **REGISTER** (or pair with qualification). |
| `environment-interface/timing.spec.ts` | 100L | **VALUABLE REAL CONTRACT TESTS** (stage duration math, owner precedence) silently skipped! **REGISTER.** |
| `environment-interface/visual-approach.spec.ts` | 438L | Tests legacy `inspect`/`visualApproach` contracts via `environmentActionParserNode`. **REGISTER** while retained, or delete when retired. |

#### Registered `.spec.ts` Files (22 Total) — Contract Quality Review

- **High-Value Behavioral Contract Suites (Preserve & Migrate Behavior):**
  - `environment-interface/active-task-state.spec.ts` (1,981L, 81 tests), `active-task.spec.ts` (1,245L, 26 tests), `visual-read.spec.ts` (387L, 10 tests), `perception.spec.ts` (394L, 12 tests), `stream-freshness.spec.ts` (206L, 6 tests), `failed-execution-stream.spec.ts` (163L, 2 tests), `conversation.spec.ts` (444L, 8 tests), `expressions.spec.ts` (434L, 8 tests), `nodes/environment/fast-body-event.spec.ts` (344L, 6 tests), `nodes/environment/conversation-delivery.spec.ts` (99L, 2 tests). These exercise real SQLite `ExecutionStore` + Coordinator handoffs, reconnects, and replay semantics.
- **Brittle / Implementation-Coupled Suites (Need Refactoring Alongside Graph Simplification):**
  - `nodes/environment/request-routing.spec.ts` (891L, 42 tests): Strips 6 hardcoded node IDs (`input-events`, `continue-user-input`, `remaining-objective`, `review-remaining-objective`, `await-objective-input`, `continuation-state`) out of `environment-mode.json` (`line 57`) and replaces 15+ node executors with hand-rolled fixtures (`lines 112-140`). It **locks in exact 43-node topology and old Intent routing flags while completely bypassing continuation and Goal Review!**
  - `nodes/environment/context-builder.node.spec.ts` (1,129L, 31 tests): Asserts many fine-grained JSON envelope key paths and `JSON.stringify` shapes, creating high refactoring friction when slimming the bloated context envelope; should be refactored to assert semantic evidence preservation and token/KV-prefix invariants.
  - `nodes/environment/wake-up.graph.spec.ts` (164L, 2 tests): Asserts exact color hex codes and absence of orphaned node types (`environment_result_wait`, `environment_send_action`) while **failing to catch that `robot-wake-up-mode.json` is missing its documented `memory_capture` node!**
  - `environment-interface/compatibility.spec.ts` (1,679L, only **2** `test()` blocks!): Massive legacy monolith mixing helper scaffolding with 2 giant integration checks; heavily coupled to `environmentActionParserNode` and `environmentSendActionNode` directly.

---

## 5. Concrete Deletion & Consolidation Target Ledger (Handoff to WS-5)

1. **Immediate Confirmed Dead Code Removal (4 Node Files + 2 Stale Specs, 0 Runtime Impact):**
   - `packages/core/src/nodes/environment/action-context-input.node.ts` + `action-context-identity.spec.ts`
   - `packages/core/src/nodes/environment/feedback.node.ts` + `evidence-node-editor-contract.spec.ts`
   - `packages/core/src/nodes/environment/map-input.node.ts`
   - `packages/core/src/nodes/environment/result-wait.node.ts`
2. **Immediate Graph & Token-Sink Fixes (Even Before Full Loop Migration):**
   - Delete `intent-orchestrator` (`role: "autonomy"`) + `context-selection-request` + `activity-history` + `persona-formatter` from `robot-autonomy-controller-mode.json` → cuts Active Operator from **2× 9B calls to 1× 9B call**, drops `26 → ~18` nodes immediately, and eliminates the duplicate SQLite activity scan.
   - Remove the `13,118-char` `locomotion.programSteps` schema-inside-user-message injection in `context-builder.node.ts:668-683` → instantly saves **`~2,400–3,280 tokens` per Vision/Planner call**.
   - Move `currentTime`/`localTime`/`assessedAt` out of the leading JSON keys to unblock `llama-server` KV-cache prefix reuse.
   - Fix `save-task-decision` prompt/response mismatch, `tool-request` blank `targetHandle`, `body-event.node.ts` unbounded conversation buffer read, and `robot-wake-up-mode.json` missing `memory_capture` (or reconcile docs with owner approval).
   - Register the **9 valid unregistered `.spec.ts` files** into `package.json` so `pnpm test` actually runs them.
3. **Target Architecture Consolidation (For WS-5 Native Tool-Loop Blueprint):**
   - **Collapse `environment-mode.json` (43 nodes / 166 edges) + `robot-goal-review-mode.json` (19 nodes / 38 edges) = 62 nodes / 204 edges** into a single **~10–12 node native tool-calling reasoning loop** backed by `robot-active-task-mode.json` (physical executor) and `environment-conversation-mode.json` (speech/buffer/memory delivery).
   - Eliminate: 6 + 4 = **10 face-expression graph nodes (30 edges)**, 3 of 4 `execution_context` clones, hidden `planning-model` inside `task-planner.node.ts`, `interpretation.ts` runtime DAG surgery, recursive 43-node `continue-user-input` re-entry, and the separate `robot-goal-review-mode.json` 9B cold-prefix call.
   - **Expected Prompt-Token Reduction:** Eliminating 4–5 cold-prefix context rebuilds + schema-in-prompt injection reduces a multi-step cycle from **`~30,000–36,500 prompt tokens/step` (0% KV reuse)** to **`~4,000–6,000 initial tokens + ~300–600 incremental tool-result tokens/step` (>85% KV-cache reuse)** — a **~5–10× reduction in prompt token processing per multi-step task**.
