# Audit 02: All Remaining Cognitive Graphs (26), Durable/Queue/Operator Subsystems & Competing Loops

- **Audit Date:** 2026-11-27
- **Worker:** WS-2
- **Ledger:** `docs/audits/2026-11-27-reasoning-loop-and-workflow-audit/00-MASTER-INTENT-STATUS-PLAN-LEDGER.md`
- **Scope:** All 26 non-robot cognitive graphs (`etc/cognitive-graphs/*.json`), graph runtime & durable execution, robot-operator/utility nodes, Active Operator & Unified Queue, `brain/agents/*` & `brain/services/*`, and all 6 interacting loop mechanisms.
- **Privacy & Scope Guarantee:** Read-only audit. Zero production source, graph, config, or profile files modified. All queue metrics are anonymized aggregates from tracked runtime stores; zero secrets, API keys, profile names, or private memory contents appear in this report.

---

## 1. Executive Summary & Quantitative Scorecard

### 1.1 Headline Findings

1. **Zero strictly orphaned graph files, high pipeline sprawl:** All 26 audited graphs have live runtime callers, but **15 of 26 (58%)** are candidates for `MERGE`, `SIMPLIFY`, or `DELETE` (26 graphs -> ~13-15 target graphs). Six separate `desire-*.json` graphs (41 nodes, 85 edges) burn up to **8–9 serial LLM calls across 4 Coordinator jobs** for one desire lifecycle; `dual-mode.json`, `emulation-mode.json`, and `agent-mode.json` duplicate identical input/persona/buffer/memory/TTS tails; `daydreamer-mode.json`/`dreamer-mode.json` and `organizer-agent.json`/`audio-organizer.json` are near-duplicates; and `system-event.json` wraps a single buffer-append node in full LangGraph + SQLite checkpoint durability (~51 ms, 3 checkpoints, 13 write rows per event).
2. **`agent-mode.json` violates `AGENTS.md` LLM-authority contract & carries dead internal plumbing:** `operator_eligibility` (`packages/core/src/nodes/routing/operator-eligibility.node.ts:51-54`) routes turns using a substring keyword check (`create|write|update|delete|run|execute|search|find|list|show|get`), falsely triggering full unrestricted `claude_full_task` delegation on ordinary words ("forget", "running", "listening", "creative", "showed"). Its upstream `session_context`, `system_settings`, and `auth_check` inputs to `operator_eligibility` are **never read** in `execute()`.
3. **`graph.resume` causes 78.7% pure queue churn (`logs/run/queue/work-items.sqlite`):** In the current 201-item rolling queue snapshot, `graph.resume` is the single largest workload (**75 / 201 items = 37.3%**). Of those 75 items, **49 (65.3%) were cancelled** (`"Resume event already processed by its execution"`), **10 (13.3%) completed as no-ops (`alreadyCommitted: true`)**, **2 (2.7%) failed**, and only **14 (18.7%) performed real work**. Root cause: `store.ts:1150,1167,1170,1442` unconditionally enqueues a `graph_resume` outbox wake even when an active in-process writer already holds a live lease on that execution.
4. **Measured $O(N^2)$ durable checkpoint write amplification in `graph-executor.ts` + `ExecutionStore`:** Every node executes as its own synchronous LangGraph superstep (`durability: 'sync'`), appending to a cumulative `nodeEntries` array that is re-hashed and re-externalized into `execution_blobs` on every step once > 4,096 B. On an isolated synthetic 43-node chain (`environment-mode.json` size) with zero LLM/network I/O and 3.5 KB payloads, durable execution takes **603.36 ms (13.3× non-durable 45.26 ms)** and writes **45 checkpoints, 265 `writes` rows, and +3.76 MB of `execution_blobs` for one single turn**. Cold startup pays **253.73 ms** (including synchronous hashing of the entire `packages/core/src` + `packages/agent-runtime/src` tree in `executable-version.ts`).
5. **Three distinct bugs break multi-step human requests in the robot loop:**
   - **Premature auto-completion** (`packages/core/src/nodes/utility/execution-context.node.ts:254-296`): A read-only context node mutates durable task state to `objectiveComplete: true` when `continuationPolicy === 'none' && requiredCompletionBasis === 'action_result'` (the 0.8B default), clearing `hasActiveTask` before Goal Review runs.
   - **Blind `needsGoalReview` gating** (`execution-context.node.ts:307`): Human requests (`autonomy !== true`) only reach Goal Review if the blind 0.8B Intent classifier guessed `needsGoalReview: true` before seeing camera/execution results.
   - **Reactive-mode 2-step hard cap (newly discovered)** (`execution-event-wait.node.ts:84` + `goal-review-parser.node.ts:151-157`): Step 1's continuation dispatches child `environment` with `userMessage: null, userMessageEntry: null`. On Step 2, `goal-review-parser.node.ts:151` sees `hasUserInput = false`; in `reactive` mode (`effectiveMode !== 'reactive' || hasUserInput === false`), it suppresses `continuation` to `null`. Multi-step human requests in Reactive mode can **never** run past 2 steps.
6. **Active Operator file-watcher self-retrigger loop + 66.7% controller failure rate:** `brain/agents/active-operator/core.ts:217` watches `logs/run/queue/` (triggering `assess()` on every SQLite WAL write). In `work-items.sqlite`, `workflow.robot-autonomy-controller` had **16 failures vs. 5 completions (66.7% failure rate)**: 6× llama.cpp HTTP 400 errors and 10× truncated JSON outputs (20.5–34.4 KB `Unterminated string in JSON` / `Unexpected end of JSON input` from `enableThinking: true`). With no failure backoff, each failure write re-triggers another assessment. Meanwhile, `active-operator/core.ts:95-101` blocks Full-Auto assessments while selected work is in flight, directly contradicting `docs/technical/MAINTAINED_SURFACE.md:267`.

### 1.2 Quantitative Rollup of the 26 Audited Graphs

| Disposition | Count | Graphs |
| --- | ---: | --- |
| **KEEP** | 8 | `big-brother-response-mode.json`, `big-brother-tool-mode.json`, `mood-review.json`, `persona-extraction.json`, `persona-interview-question.json`, `psychoanalyzer.json`, `system-code-review-mode.json`, `train-of-thought.json` |
| **SIMPLIFY** | 8 | `curator-mode.json`, `curiosity-mode.json`, `desire-executor.json`, `dual-mode.json`, `organizer-agent.json`, `reflector-mode.json`, `response-pipeline.json`, `desire-generator.json` |
| **MERGE** | 9 | `agent-mode.json` (into unified chat + `big_brother_tool_execution`), `emulation-mode.json` (into unified chat), `audio-organizer.json` (into `organizer-agent`), `daydreamer-mode.json` + `dreamer-mode.json` (into 1 dream/daydream graph), `desire-planner.json` + `desire-reviewer.json` (into 1 plan/review graph), `desire-outcome-reviewer.json` + `desire-checkin.json` (into 1 evaluation graph) |
| **DELETE** | 1 | `system-event.json` (replace 1-node LangGraph execution with direct `buffer-admission` / `SystemBuffer` write) |
| **Total** | **26** | **217 total nodes, 334 total edges across these 26 graphs** |

### 1.3 Anonymized Live Queue Telemetry (`logs/run/queue/work-items.sqlite`, 201 rows)

| Handler | Completed | Cancelled | Failed | Leased | Total | Notes |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| `graph.resume` | 24 *(10 no-op, 14 real)* | **49** | 2 | 0 | **75** | **78.7% pure churn** (`49` already-processed + `10` `alreadyCommitted: true`) |
| `environment.command` | 47 | 0 | 2 | 0 | 49 | Physical robot commands & movement updates |
| `workflow.robot-autonomy-controller` | 5 | 2 | **16** | 1 | **24** | **66.7% failure rate**: 6× HTTP 400, 3× `Unexpected end of JSON`, 7× `Unterminated string` at 20.5–34.4 KB |
| `environment.visual-read` | 13 | 0 | 0 | 0 | 13 | Camera/depth reads |
| `environment.display-feedback` | 10 | 0 | 0 | 0 | 10 | Body Control UI/status projection |
| `environment.observation` | 6 | 0 | 1 | 0 | 7 | Autonomy observation turns |
| `vector.append-event` | 7 | 0 | 0 | 0 | 7 | Memory index appends |
| `environment.conversation` | 3 | 0 | 1 | 0 | 4 | Voice/text conversation turns |
| `tts.robot-speech` | 4 | 0 | 0 | 0 | 4 | Robot TTS delivery |
| `environment.active-task-deadline` | 0 | 2 | 0 | 0 | 2 | Active task watchdog timers |
| `environment.cancel-owned-work` | 2 | 0 | 0 | 0 | 2 | Owned-work cancellation |
| `vector.semantic-search` | 2 | 0 | 0 | 0 | 2 | Memory semantic queries |
| `workflow.boredom-movement` | 0 | 0 | 1 | 0 | 1 | Boredom locomotion |
| `agent.inner-curiosity` | 1 | 0 | 0 | 0 | 1 | Inner curiosity cycle |

---

## 2. Complete Audit of All 26 Remaining Cognitive Graphs

### 2.1 Master Matrix (All 26 Graphs)

> **Note on `enableThinking`:** Across all 56 node executors scanned under `packages/core/src/nodes/`, every LLM node defaults to `enableThinking: false` (`properties?.enableThinking === true`) unless explicitly set to `true` in graph JSON. Among these 26 graphs, **only `system-code-review-mode.json` sets `enableThinking: true`** (plus `big_brother_tool_execution` `reasoning: true`).

| # | Graph (`etc/cognitive-graphs/`) | Nodes | Edges | Loop Edges (`maxIter`) | Runtime Caller(s) | LLM Calls / Run | Model Role(s) | `enableThinking` | Disposition |
| --- | --- | ---: | ---: | --- | --- | --- | --- | --- | --- |
| 1 | `agent-mode.json` | 20 | 27 | 0 (`5`) | `api/handlers/persona-chat.ts` (`mode='agent'`) | 1 (`persona_llm` OR `claude_full_task` + `response_synthesizer`) | `persona` (+ Big Brother CLI) | `false` | **MERGE** |
| 2 | `audio-organizer.json` | 3 | 5 | 0 (`5`) | `brain/agents/audio-organizer/core.ts:221` | 1 (`llm_enricher`) | `curator` | `false` | **MERGE** |
| 3 | `big-brother-response-mode.json` | 7 | 7 | 0 (`0`) | `packages/core/src/terminal/response.ts:12` | 0 | — | — | **KEEP** |
| 4 | `big-brother-tool-mode.json` | 8 | 11 | 0 (`0`) | `nodes/utility/big-brother-tools.node.ts:10` | 1 (`model_router`) + Big Brother CLI | `persona` | `false` (BB CLI `reasoning: true`) | **KEEP** |
| 5 | `curator-mode.json` | 5 | 4 | 0 (`5`) | `brain/agents/curator/core.ts:166` | 1 (`curator_llm`) | `curator` | `false` | **SIMPLIFY** |
| 6 | `curiosity-mode.json` | 23 | 48 | 0 (`5`) | `curiosity-service/core.ts:60`, `inner-curiosity/core.ts:21`, `curiosity-researcher/core.ts:37` | 1 (outward) / 2 (inner) / 1+ (research) | `persona` | `false` | **SIMPLIFY** |
| 7 | `daydreamer-mode.json` | 8 | 9 | 0 (`5`) | `brain/agents/daydreamer/core.ts:155` | 1 (`daydreamer_generator`) | `persona` | `false` | **MERGE** |
| 8 | `desire-checkin.json` | 3 | 3 | 0 (`5`) | `packages/core/src/agency/desire-checkin.ts:107` | 1 (`desire_checkin_evaluator`) | `psychotherapist` | `false` | **MERGE** |
| 9 | `desire-executor.json` | 7 | 8 | 1 (`10`) | `packages/core/src/agency/executor.ts:48` | 0 direct (delegates to `environment-mode` via `workflow_call` or `escalate()`) | delegated | delegated | **SIMPLIFY** |
| 10 | `desire-generator.json` | 3 | 4 | 0 (`5`) | `brain/agents/desire-generator/core.ts:104` (called **2×**/cycle) | 1 (`desire_generation`, 2×/cycle) | `psychotherapist` | `false` (explicit) | **SIMPLIFY** |
| 11 | `desire-outcome-reviewer.json` | 7 | 7 | 0 (`5`) | `packages/core/src/agency/executor.ts:65` | 1 (`desire_outcome_reviewer`) | `psychotherapist` | `false` | **MERGE** |
| 12 | `desire-planner.json` | 10 | 22 | 0 (`5`) | `brain/agents/desire-planner/core.ts:151` | 1–3 (`desire_feasibility`, `desire_question_generator`, `desire_plan_generator`) | `psychotherapist`, `persona`, `planner` | `false` | **MERGE** |
| 13 | `desire-reviewer.json` | 11 | 21 | 0 (`5`) | `brain/agents/desire-planner/core.ts:151` | 2 (`desire_alignment_reviewer`, `desire_safety_reviewer`) | `psychotherapist` (×2) | `false` | **MERGE** |
| 14 | `dreamer-mode.json` | 10 | 14 | 0 (`5`) | `brain/agents/dreamer/core.ts:134` | 2 (`dreamer_dream_generator`, `dreamer_continuation_generator`) | `persona` (×2) | `false` | **MERGE** |
| 15 | `dual-mode.json` | 22 | 42 | 1 (`5`, router `3`) | `api/handlers/persona-chat.ts` (`mode='dual'`) | **2–8** (`orchestrator_llm` + `search_interpreter` + 1–3× [`response_synthesizer` + `quality_scorer`]) | `orchestrator`, `curator`, `persona`, `psychotherapist` | `false` | **SIMPLIFY** |
| 16 | `emulation-mode.json` | 16 | 20 | 0 (`5`) | `api/handlers/persona-chat.ts` (`mode='emulation'`) | 2 (`orchestrator_llm`, `persona_llm`) | `orchestrator`, `persona` | `false` | **MERGE** |
| 17 | `mood-review.json` | 4 | 4 | 0 (`5`) | `brain/agents/mood/core.ts:103` | 1 (`mood_classifier`) | `psychotherapist` | `false` | **KEEP** |
| 18 | `organizer-agent.json` | 3 | 3 | 0 (`5`) | `brain/agents/organizer/core.ts:88` (per-memory loop) | 1/memory (`llm_enricher`) | `curator` | `false` | **SIMPLIFY** |
| 19 | `persona-extraction.json` | 2 | 1 | 0 (`5`) | `packages/core/src/persona/extractor.ts:31` | 1 (`persona_profile_extractor`) | `psychotherapist` | `false` | **KEEP** |
| 20 | `persona-interview-question.json` | 2 | 3 | 0 (`5`) | `packages/core/src/persona/question-generator.ts:222` | 1 (`persona_interview_question`) | `psychotherapist` | `false` | **KEEP** |
| 21 | `psychoanalyzer.json` | 2 | 3 | 0 (`5`) | `brain/agents/psychoanalyzer/core.ts` | 1 (`psychoanalyzer_analysis`) | `psychotherapist` | `false` | **KEEP** |
| 22 | `reflector-mode.json` | 14 | 15 | 0 (`5`) | `brain/agents/reflector/core.ts:71` | 1 (`reflector_llm`) | `persona` | `false` | **SIMPLIFY** |
| 23 | `response-pipeline.json` | 7 | 27 | 0 (`5`) | `api/handlers/response-pipeline.ts:152` <- `ChatInterface.svelte:617` | 1 (`response_llm`) | `persona` | `false` | **SIMPLIFY** |
| 24 | `system-code-review-mode.json` | 8 | 13 | 0 (`0`) | `brain/agents/system-code-review/core.ts:9` | 1 (`model_router`) + Big Brother CLI | `coder` | **`true`** | **KEEP** |
| 25 | `system-event.json` | 1 | 0 | 0 (`5`) | `packages/core/src/buffer-admission.ts:37` | 0 | — | — | **DELETE** |
| 26 | `train-of-thought.json` | 11 | 13 | 1 (`5`, eval `4`) | `brain/agents/train-of-thought/core.ts:76` (+ 20% trigger from `reflector`/`inner-curiosity`) | 2–5 (1–4× `thought_generator` + 1× `thought_aggregator`) | `persona` | `false` | **KEEP** |

---

### 2.2 Detailed Per-Graph Findings by Group

#### Group A — Interactive Conversation Modes & Card Responses (`agent-mode`, `dual-mode`, `emulation-mode`, `response-pipeline`)

1. **`agent-mode.json` (20 nodes, 27 edges) — `MERGE`**
   - **Callers:** `packages/core/src/api/handlers/persona-chat.ts` via `loadGraphForMode('agent')`, selectable in Flow Editor (`FlowEditorLayout.svelte:133,643`).
   - **Critical Defect — Keyword routing violating `AGENTS.md`:** Node `[5] operator_eligibility` (`packages/core/src/nodes/routing/operator-eligibility.node.ts:51-54`) checks `['create','write','update','delete','run','execute','search','find','list','show','get'].some(w => message.toLowerCase().includes(w))`. Substring matching false-positives on "forget", "running", "listening", "creative", "showed", and routes directly into `[7] claude_full_task` (`packages/core/src/nodes/operator/claude-full-task.node.ts`), which tells the CLI backend `"FULL, UNRESTRICTED permissions - DO NOT ask for approval"`.
   - **Dead internal nodes:** Nodes `[2] session_context`, `[3] system_settings`, and `[4] auth_check` feed `[5] operator_eligibility.cognitiveMode` and `isAuthenticated`, but `operator_eligibility.execute()` **never reads either input** (only `[3].cognitiveMode` also feeds `[6] context_builder.mode`).
   - **Duplicate Big Brother execution path:** `[7] claude_full_task` calls `escalation-backend.ts` `escalate()`, duplicating `big_brother_tool_execution` (`terminal/client.ts`). Its output passes into `[9] response_synthesizer` (`response-synthesizer.node.ts:149-158`), which short-circuits when `goalInput.finalResponse` is set (returning raw CLI output) or burns a second `persona` LLM call when re-voicing.
   - **Duplicate I/O scaffolding:** Nodes `[1]`, `[input-conversation-buffer]`, `[input-memory-capture]`, `[29]`, `[30]`, `[31]`, `[32]`, `[12]`, `[13]`, `[tts-out]`, `[body-control-text-out]` are copy-pasted verbatim across `agent-mode`, `dual-mode`, and `emulation-mode`.

2. **`dual-mode.json` (22 nodes, 42 edges, 1 loop edge) — `SIMPLIFY`**
   - **Callers:** `persona-chat.ts` via `loadGraphForMode('dual')`.
   - **LLM Explosion:** Runs `[24] orchestrator_llm` (`orchestrator`, temp 0.1, maxTokens 768) -> `[25] smart_router` -> conditional `[6] memory_router` -> `[32] search_interpreter` (`curator`) -> refinement loop (`[8] context_builder` -> `[17] response_synthesizer` [`persona`] -> `[33] quality_scorer` [`psychotherapist`] -> `[34] feedback_router` `maxIterations=3` looping `34.feedbackContext -> 8.feedbackContext`). Worst-case turn = **8 serial LLM calls** (`1 + 1 + 3×2`), all serialized through local/remote LLM queues with no user visibility into why latency multiplied 4×.
   - **Legacy bloat in `response_synthesizer`:** `packages/core/src/nodes/operator/response-synthesizer.node.ts` is 1,135 lines with 5 overlapping branches (Big Brother `finalResponse`, primary context path, legacy orchestrator guidance, `scratchpad_formatter` JSON scraping, ReAct scratchpad + `applyPersonaVoice` double-LLM pass).
   - **Recommendation:** Collapse `dual-mode`, `emulation-mode`, and `agent-mode` into one configurable chat graph (optional memory lookup + optional single-pass tool delegation via `big_brother_tool_execution`, dropping the multi-iteration `quality_scorer` loop).

3. **`emulation-mode.json` (16 nodes, 20 edges) — `MERGE`**
   - **Callers:** `persona-chat.ts` via `loadGraphForMode('emulation')`.
   - **Redundancy:** Identical to `dual-mode` without `smart_router`, `search_interpreter`, `quality_scorer`, `feedback_router`, or `gateway`. Node `[2] session_context` is an unconnected sink (`sinks=[('2','session_context'), ...]`) — pure dead weight in this graph!
   - **Recommendation:** Merge into the single unified chat graph.

4. **`response-pipeline.json` (7 nodes, 27 edges) — `SIMPLIFY`**
   - **Callers (LIVE, not orphaned):** Triggered from `apps/site/src/components/ChatInterface.svelte:599-619` (`responsePipelineCardTypeForReply`) -> `POST /api/unified-queue` (`kind: 'response-pipeline'` -> `chat.response-pipeline`) -> `packages/core/src/api/handlers/response-pipeline.ts:152` (`POST /api/response-pipeline`) when the user replies specifically to 4 card types (`curiosity_response`, `desire_rejection`, `clarifying_questions`, `desire_plan`).
   - **Structure:** `[1] card_input` -> `[2] card_context_loader` -> `[3] response_llm` (`persona`, temp 0.7, maxTokens 1024, `enableThinking: false`) -> `[4] response_action_router` -> `[5] response_context_writer` ("Response Buffer") + `[6] conversation_buffer` -> `[7] memory_capture`.
   - **Debt:** Maintains a parallel "Response Buffer" (`response-buffer.ts`) alongside Conversation Buffer and routes card replies through an independent chat handler + SSE stream duplicating `persona-chat.ts`. Note also 27 edges across 7 nodes (dense fan-out of card metadata across every node). Keep active until card actions are folded into unified chat action dispatch, then simplify.

#### Group B — Big Brother & System Graphs (`big-brother-response-mode`, `big-brother-tool-mode`, `system-code-review-mode`, `system-event`)

5. **`big-brother-response-mode.json` (7 nodes, 7 edges) — `KEEP`**
   - **Callers:** `packages/core/src/terminal/response.ts:12` (`loadGraphForMode('big-brother-response')`).
   - **Assessment:** Clean 0-LLM projection graph (records terminal request + final response to `conversation_buffer` `mode=terminal`, speaks via `tts`, projects via `environment_send_text`, returns via `stream_writer`).

6. **`big-brother-tool-mode.json` (8 nodes, 11 edges) — `KEEP`**
   - **Callers:** `packages/core/src/nodes/utility/big-brother-tools.node.ts:10` (`big_brother_tool_request`) via `environment.tools`.
   - **Assessment:** Clean owner for delegated computer work (`big_brother_tool_execution` -> `environment_context_builder` -> `model_router` [`persona`, temp 0.7, maxTokens 2048, `enableThinking: false`] -> buffer/memory/TTS/send-text/stream). Should become the sole Big Brother execution path when `agent-mode`'s competing `claude_full_task` is retired.

7. **`system-code-review-mode.json` (8 nodes, 13 edges) — `KEEP`**
   - **Callers:** `brain/agents/system-code-review/core.ts:9` (disabled by default in `etc/agents.json`).
   - **Assessment:** Only graph in this 26-graph set with `enableThinking: true` (`[planner] model_router`, role `coder`, temp 0.2, `maxTokens: -1`) feeding `[terminal] big_brother_tool_execution`. Note retry smell in `brain/agents/system-code-review/core.ts:14-29`: on failure when `allowRepair !== false`, it re-executes the entire 8-node graph with `reportOnly: true` instead of branching cleanly inside the graph.

8. **`system-event.json` (1 node, 0 edges) — `DELETE`**
   - **Callers:** `packages/core/src/buffer-admission.ts:37` (`submitSystemEvent`).
   - **Assessment:** Contains a single node `[system-buffer] system_buffer`. Wrapping a single append-only buffer write in `runDurableGraph` incurs **~51 ms latency, 3 SQLite `checkpoints` rows, 13 `writes` rows, 1 `execution_transitions` row, 1 `execution_nodes` row, and synchronous `logs/graph-traces.ndjson` append** on every system event. Replace with direct validated `SystemBuffer` admission in `buffer-admission.ts` (preserving the exact `buffer-ownership.spec.ts` contract without LangGraph ceremony).

#### Group C — Desire / Agency 6-Graph Sprawl (`desire-generator`, `desire-planner`, `desire-reviewer`, `desire-executor`, `desire-outcome-reviewer`, `desire-checkin`)

Together these 6 graphs comprise **41 nodes and 85 edges**, requiring **up to 8–9 serial LLM calls and 4 separate Coordinator work items** (`desire_generate` -> `agent.desire-planner` -> `agency.desire-execute` -> `agency.desire-outcome-review`, plus `agency.desire-checkin`) to advance one desire.

9. **`desire-generator.json` (3 nodes, 4 edges) — `SIMPLIFY`**
   - **Callers:** `brain/agents/desire-generator/core.ts:104`, invoked **twice per run** (`operation: 'reinforce'`, then `operation: 'generate'`).
   - **Nodes/LLM:** `desire_generation_input` + `task-brief` (`text_input`) -> `desire_generation` (`psychotherapist`, `enableThinking: false`).
   - **Issue:** 1,634 lines of orchestration live in `brain/agents/desire-generator/core.ts` outside the graph, including auto-chaining `plan`/`execute`/`review` work items (`core.ts:1515-1554`). Running 2 separate durable graph invocations per cycle doubles SQLite/LangGraph overhead for one reinforce+generate pass.

10. **`desire-planner.json` (10 nodes, 22 edges) — `MERGE` (with `desire-reviewer.json`)**
    - **Callers:** `brain/agents/desire-planner/core.ts:151` (`etc/desire-planner.json`).
    - **LLM Calls:** Up to **3 serial LLM calls** in one run: `[8] desire_feasibility` (`psychotherapist`) -> `[9] desire_question_generator` (`persona`) -> `[5] desire_plan_generator` (`planner`, temp 0.3), followed by deterministic `[6] plan_validator` and `[7] desire_updater`.
    - **Issue:** Immediately after `desire-planner.json` succeeds, `desire-planner/core.ts` invokes `desire-reviewer.json` in the same agent turn — splitting one logical plan-and-verify step across 2 separate durable graphs (21 nodes, 43 edges, up to 5 LLM calls per desire!).

11. **`desire-reviewer.json` (11 nodes, 21 edges) — `MERGE` (into `desire-planner.json`)**
    - **Callers:** Exclusively `brain/agents/desire-planner/core.ts:151` (via `etc/desire-planner.json`).
    - **LLM Calls:** **2 serial LLM calls** using the exact same model role (`psychotherapist`): `[5] desire_alignment_reviewer` (temp 0.2) and `[6] desire_safety_reviewer` (temp 0.1), plus deterministic `[7] desire_verdict`, `[8] desire_plan_review_recorder`, `[9] inner_dialogue_buffer`, `[10] inner_dialogue_saver`, `[11] desire_plan_review_transition`.
    - **Issue:** No independent caller exists. Running alignment and safety as two separate `psychotherapist` LLM calls in a second graph re-loads `desire_loader`, `policy_loader`, and `persona_loader` redundantly. Merge into a single structured `plan_and_review` workflow (1 combined alignment+safety structured pass).

12. **`desire-executor.json` (7 nodes, 8 edges, 1 loop edge `maxLoopIterations: 10`) — `SIMPLIFY`**
    - **Callers:** `packages/core/src/agency/executor.ts:48` <- `desire-execution-service.ts` <- Coordinator `agency.desire-execute`.
    - **Loop & Delegation:** `1(desire_loader)` -> `prepare(desire_step_prepare)` -> conditional `robot-step(workflow_call -> 'environment')` -> `3(desire_executor)` -> loop edge `3.desire -> prepare.desire` (`when: hasNext === true`, `maxLoopIterations: 10`), then terminal summary to `inner_dialogue_buffer` -> `inner_dialogue_saver` -> `tts`.
    - **Critical Structural Issue:** For robot steps, `desire_step_prepare` (`packages/core/src/nodes/agency/desire-executor.node.ts:283`) dispatches `environment-mode.json` as a nested durable child graph (`autonomy: true, desireStepReview: true`) — creating a **loop inside a loop** (`desire-executor` 10-step loop -> `environment-mode` -> `robot-active-task-mode` loop + `robot-goal-review-mode` 6-step loop!). For non-robot digital steps, `desire_executor` calls `escalation-backend.ts` `escalate()` directly, duplicating `big_brother_tool_execution`.

13. **`desire-outcome-reviewer.json` (7 nodes, 7 edges) — `MERGE` (with `desire-checkin.json`)**
    - **Callers:** `packages/core/src/agency/executor.ts:65` <- `desire-outcome-service.ts` <- Coordinator `agency.desire-outcome-review`.
    - **LLM Calls:** 1 (`desire_outcome_reviewer`, role `psychotherapist`, temp 0.3). Note that `desire_executor` already triggered a `robot-goal-review` inside `environment-mode` for robot steps, meaning robot desire outcomes are reviewed **twice** by two unrelated LLM reviewers (`robot-goal-review-mode` and `desire-outcome-reviewer`).

14. **`desire-checkin.json` (3 nodes, 3 edges) — `MERGE` (with `desire-outcome-reviewer.json`)**
    - **Callers:** `packages/core/src/agency/desire-checkin.ts:107` <- Coordinator `agency.desire-checkin` <- `api/handlers/agency.ts:1186`.
    - **LLM Calls:** 1 (`desire_checkin_evaluator`, role `psychotherapist`). Shares `desire_loader` + memory evidence + `psychotherapist` evaluation pattern with `desire-outcome-reviewer.json`.

#### Group D — Curiosity, Reflection, Dreaming & Thought (`curiosity-mode`, `reflector-mode`, `daydreamer-mode`, `dreamer-mode`, `train-of-thought`)

15. **`curiosity-mode.json` (23 nodes, 48 edges) — `SIMPLIFY`**
    - **Callers:** Shared by **3 separate Brain agents**: `brain/agents/curiosity-service/core.ts:60` (`outward`), `brain/agents/inner-curiosity/core.ts:21` (`inner`), and `brain/agents/curiosity-researcher/core.ts:37` (`research`).
    - **Architectural Issue:** Three nearly disjoint subgraphs were glued into one 23-node, 48-edge mega-graph gated by `inner_curiosity_state` flags (`shouldSample`, `shouldGenerateOutward`, `shouldGenerate`, `shouldResearch`). Every single run skips **14–19 nodes**, yet LangGraph still compiles all 23 nodes, evaluates skip branches, and stores skipped node entries in durable checkpoints. Outward (`1` `persona` LLM call), Inner (`2` `persona` LLM calls + 20% `agent_trigger` to `train-of-thought`), and Research (`1+` `persona` LLM calls) share only `[state]` and `[sample]`/`[6]` (`persona_loader`).

16. **`reflector-mode.json` (14 nodes, 15 edges) — `SIMPLIFY`**
    - **Callers:** `brain/agents/reflector/core.ts:71`.
    - **LLM Calls:** 1 (`reflector_llm`, role `persona`, temp 0.35, maxTokens 384, `enableThinking: false`).
    - **Duplication inside graph:** Contains **two** `inner_dialogue_buffer` nodes (`[11]` `role=reasoning`, `[2]` `role=reflection`) and **two** `inner_dialogue_saver` nodes (`[reasoning-memory]`, `[reflection-memory]`), even though `enableThinking: false` means `thinking_stripper` rarely produces a reasoning channel! Also triggers `train-of-thought` via `[train-of-thought-follow-on] agent_trigger` (20% probability).

17. **`daydreamer-mode.json` (8 nodes, 9 edges) — `MERGE` (with `dreamer-mode.json`)**
    - **Callers:** `brain/agents/daydreamer/core.ts:155`.
    - **LLM Calls:** 1 (`daydreamer_generator`, role `persona`, temp 0.9, maxTokens 200).
    - **Duplication:** Shares `dreamer_memory_curator`, `dreamer_dream_saver`, `persona_loader`, `persona_formatter`, `inner_dialogue_buffer`, and `tts` with `dreamer-mode.json`.

18. **`dreamer-mode.json` (10 nodes, 14 edges) — `MERGE` (with `daydreamer-mode.json`)**
    - **Callers:** `brain/agents/dreamer/core.ts:134` (invoked during Sleep workflow stage 6).
    - **LLM Calls:** 2 (`dreamer_dream_generator` [`persona`, temp 1.0] + `dreamer_continuation_generator` [`persona`, temp 1.0]).
    - **Recommendation:** Parameterize one dream graph (`mode: 'daydream' | 'dream'`, `continuations: 0 | N`, `maxTokens`), eliminating 1 graph and duplicate memory-curation/persistence plumbing.

19. **`train-of-thought.json` (11 nodes, 13 edges, 1 loop edge `maxLoopIterations: 5`) — `KEEP`**
    - **Callers:** `brain/agents/train-of-thought/core.ts:76`, plus 20% follow-on `agent_trigger` from `reflector-mode` and `curiosity-mode` (`inner`).
    - **LLM Calls:** 1–4× `thought_generator` (`persona`, temp 0.75, maxTokens 512) looped via `route.routedData -> generate.context` (`thought_evaluator` `maxIterations=4`) + 1× `thought_aggregator` (`persona`, maxTokens 800) = **2–5 LLM calls**. Clean, self-contained bounded loop.

#### Group E — Memory Enrichment, Curation & Persona Utilities (`organizer-agent`, `audio-organizer`, `curator-mode`, `mood-review`, `psychoanalyzer`, `persona-extraction`, `persona-interview-question`)

20. **`organizer-agent.json` (3 nodes, 3 edges) — `SIMPLIFY`**
    - **Callers:** `brain/agents/organizer/core.ts:88,321` (called inside a **per-memory `for` loop** — up to 20 memories = 20 separate `runDurableGraph` executions!).
    - **LLM Calls:** 1/memory (`llm_enricher`, role `curator`, temp 0.3, maxTokens 512).
    - **Issue:** 20 sequential durable graph runs burn ~1+ second of pure SQLite checkpoint/outbox/trace churn for a simple 3-node enrich-and-save pipeline.

21. **`audio-organizer.json` (3 nodes, 5 edges) — `MERGE` (with `organizer-agent.json`)**
    - **Callers:** `brain/agents/audio-organizer/core.ts:23,221` (per-transcript loop).
    - **LLM Calls:** 1/transcript (`llm_enricher`, role `curator`, temp 0.3, maxTokens 768).
    - **Duplication:** Exact structural twin of `organizer-agent.json` using the same `llm_enricher` node (`curator`). Only input/saver adapters differ (`audio_transcript_input`/`audio_memory_saver` vs. `memory_loader`/`memory_saver`).

22. **`curator-mode.json` (5 nodes, 4 edges) — `SIMPLIFY`**
    - **Callers:** `brain/agents/curator/core.ts:166`.
    - **LLM Calls:** 1 (`curator_llm`, role `curator`, temp 0.3).
    - **Contract Bug in Caller:** `brain/agents/curator/core.ts:244-247` mutates loaded graph nodes in memory by **hardcoded visual node IDs (`'1'`, `'4'`, `'5'`, `'8'`)** before calling `runGraph()`, directly violating the graph-runtime contract (`packages/core/src/graph-runtime.ts:173`: callers must never depend on visual node IDs or mutate cached graph objects). Pass runtime parameters via `context` instead.

23. **`mood-review.json` (4 nodes, 4 edges) — `KEEP`**
    - **Callers:** `brain/agents/mood/core.ts:103` (disabled by default in `etc/agents.json`; event-triggered every 10 user messages + 30-min Semi idle reset).
    - **LLM Calls:** 1 (`mood_classifier`, role `psychotherapist`, temp 0.2, maxTokens 500). Thin, focused, clean.

24. **`psychoanalyzer.json` (2 nodes, 3 edges) — `KEEP`**
    - **Callers:** `brain/agents/psychoanalyzer/core.ts` (invoked during Sleep workflow stage 7).
    - **LLM Calls:** 1 (`psychoanalyzer_analysis`, role `psychotherapist`). Clean 2-node graph, though its caller (`brain/agents/psychoanalyzer/core.ts`) wraps it in a custom 803-line 2-phase JSON receipt store (`state/psychoanalyzer/executions.json`) that duplicates durable execution.

25. **`persona-extraction.json` (2 nodes, 1 edge) — `KEEP`**
    - **Callers:** `packages/core/src/persona/extractor.ts:31`.
    - **LLM Calls:** 1 (`persona_profile_extractor`, role `psychotherapist`). Clean 2-node boundary. Zero dedicated graph-level unit tests (`tests=0`).

26. **`persona-interview-question.json` (2 nodes, 3 edges) — `KEEP`**
    - **Callers:** `packages/core/src/persona/question-generator.ts:222`.
    - **LLM Calls:** 1 (`persona_interview_question`, role `psychotherapist`). Clean 2-node boundary.

---

## 3. Subsystem Audits (`AUDIT_PROTOCOL.md` Format)

### 3.1 Graph Execution Engine (`packages/core/src/graph-executor.ts`, `graph-runtime.ts`, `graph-streaming.ts`)

#### Measured Overhead Benchmark (Isolated Read-Only Run, `METAHUMAN_ROOT=/tmp/...`)

**Real Graph Parse / Schema Validation / Executable-Hash Cost:**

| Graph | Nodes | Edges | `JSON.parse` | `validate` (1st) | `executionDefinition()` | `validate` (2nd) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `system-event.json` | 1 | 0 | 0.03 ms | 0.66 ms | **30.04 ms** *(cold `sourceExecutableHash`)* | 0.05 ms |
| `desire-generator.json` | 3 | 4 | 0.09 ms | 0.44 ms | 0.44 ms | 0.32 ms |
| `agent-mode.json` | 20 | 27 | 0.09 ms | 0.60 ms | 2.04 ms | 0.22 ms |
| `dual-mode.json` | 22 | 42 | 0.12 ms | 0.33 ms | 1.32 ms | 0.20 ms |
| `curiosity-mode.json` | 23 | 48 | 0.12 ms | 0.30 ms | 5.32 ms | 0.25 ms |
| `environment-mode.json` | 43 | 166 | 0.39 ms | 1.29 ms | 2.93 ms | 0.69 ms |

**Synthetic Serial Chain (`text_input` -> `N-1` × `thinking_stripper`, zero LLM/network I/O, warm JIT):**
*(Cold 1-node `runDurableGraph` = **253.73 ms** including `sourceExecutableHash()` + SQLite schema creation.)*

| Chain Size (`N`) | Payload | Non-Durable (`executeGraph`) | Durable (`runDurableGraph`) | Durable Overhead Ratio | `checkpoints` Rows (Sum Bytes) | `writes` Rows (Sum Bytes) | Cumulative `execution_blobs` (Bytes) |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | 200 B | 6.20 ms (6.20 ms/n) | **51.46 ms** (51.46 ms/n) | **8.3×** | 3 (2,883 B) | 13 (1,251 B) | 0 (0 B) |
| 5 | 200 B | 12.56 ms (2.51 ms/n) | **52.76 ms** (10.55 ms/n) | **4.2×** | 7 (10,772 B) | 37 (10,718 B) | 2 (9,119 B) |
| 20 | 200 B | 24.63 ms (1.23 ms/n) | **159.07 ms** (7.95 ms/n) | **6.5×** | 22 (30,137 B) | 127 (19,958 B) | 20 (225,356 B) |
| **43** | 200 B | 44.82 ms (1.04 ms/n) | **371.31 ms** (8.64 ms/n) | **8.3×** | 45 (66,017 B) | 265 (40,290 B) | **62 (1,234,575 B)** |
| 1 | 3,500 B | 3.56 ms (3.56 ms/n) | **46.81 ms** (46.81 ms/n) | **13.1×** | 3 (4,514 B) | 13 (7,851 B) | +2 (+11.7 KB) |
| 5 | 3,500 B | 26.76 ms (5.35 ms/n) | **90.60 ms** (18.12 ms/n) | **3.4×** | 7 (4,946 B) | 37 (9,803 B) | +12 (+97.4 KB) |
| 20 | 3,500 B | 32.83 ms (1.64 ms/n) | **220.53 ms** (11.03 ms/n) | **6.7×** | 22 (13,620 B) | 127 (19,043 B) | +40 (+878.3 KB) |
| **43** | 3,500 B | 45.26 ms (1.05 ms/n) | **603.36 ms** (14.03 ms/n) | **13.3×** | **45** (20,624 B) | **265** (39,375 B) | **+87 (+3,761,526 B)** |

> **Why blobs explode quadratically ($O(N^2)$):** LangGraph's `nodeEntries` channel accumulates every executed node's `{ nodeId, inputs, outputs }` in one growing array. On every superstep (`N+2` checkpoints), once the serialized array exceeds the 4,096 B blob threshold (`store.ts:1474-1552`), its SHA-256 hash changes every single node, writing a **new full cumulative snapshot** into `execution_blobs` (sum of `1..43` = ~946 node-payload copies, **+3.76 MB** in one 43-node run with only a 3.5 KB payload!).

#### `packages/core/src/graph-executor.ts` (1,123 lines)
- **Owner:** Core graph compilation and execution runtime.
- **Summary:** Validates Svelte Flow graphs, builds a fresh LangGraph `StateGraph` per invocation, schedules nodes serially in topological/demand order with `durability: 'sync'`, enforces `maxLoopIterations`, integrates `ExecutionCheckpointer`, and appends execution traces to `logs/graph-traces.ndjson`.
- **Boundary issues:**
  - Lines `1101-1109`: Generic `executeGraph()` dynamically imports `./environment-interface/display-feedback.js` (`reportGraphDisplayFailure`) on *any* graph failure — leaking robot display domain concerns into the core graph engine.
  - Lines `34-52`: `writeGraphTrace()` executes synchronous `fs.mkdirSync` + `fs.appendFileSync` on every graph completion/failure directly into `logs/graph-traces.ndjson` with no rotation/retention owner.
- **Technical debt:**
  - Compiles a brand-new LangGraph `StateGraph` (`lines 715-963`) and re-runs `validateSvelteFlowGraph()` (`line 651`) on every single invocation instead of caching compiled immutable topologies by graph hash.
  - Cumulative `nodeEntries` state causes $O(N^2)$ JS cloning, canonical JSON hashing, and SQLite `execution_blobs` write amplification (measured: **603 ms** and **+3.76 MB** for 43 no-op nodes).
  - Per-node metadata tree construction (`lines 322-346`) repeatedly runs `graph.edges.filter()` and `graph.nodes.find()` on every node execution.
  - `yieldToIO()` + `relayExecutionOutbox()` + `durability: 'sync'` executes a full SQLite `.immediate()` transaction per trivial utility node (`text_input`, `thinking_stripper`, `execution_context`).
- **Security/privacy notes:** `writeGraphTrace()` writes node names, errors, and session identifiers to global `logs/graph-traces.ndjson` outside per-profile isolation.
- **Test gap:** `packages/core/src/graph-executor.spec.ts` covers scheduling semantics and loops, but has no benchmark/regression guard against $O(N^2)$ checkpoint/blob growth or `logs/graph-traces.ndjson` unbounded growth.
- **Recommended action:** Store per-node outputs incrementally in `execution_nodes` (already present!) rather than re-checkpointing cumulative `nodeEntries` blobs; cache compiled `StateGraph` topologies by graph definition hash; remove the `environment-interface/display-feedback.js` dynamic import (project via event/caller boundary); checkpoint only at effect/wait/LLM boundaries for non-side-effecting utility nodes.

#### `packages/core/src/graph-runtime.ts` (194 lines) & `packages/core/src/graph-streaming.ts` (242 lines)
- **Owner:** Public graph-loading, execution façade, and SSE cancellation/streaming adapter.
- **Summary:** `graph-runtime.ts` exposes `loadGraphFile`, `loadGraphForMode`, and `runGraph` (always routing through `runDurableGraph`). `graph-streaming.ts` wraps `runGraph` with SSE event emission and an in-memory `activeCancellations` map.
- **Boundary issues:**
  - `graph-runtime.ts:154-194` forces **every** `runGraph()` call—even 1-node `system-event.json` and 20×/batch `organizer-agent.json`—through full durable `ExecutionStore` creation, lease acquisition, and LangGraph checkpointing with no opt-out for stateless single-step transforms.
  - `graph-streaming.ts:27-49` maintains a separate in-memory `activeCancellations: Map<string, AbortController>` alongside `AbortSignal` and `ExecutionStore.cancel()`, creating 3 cancellation authorities.
- **Technical debt:**
  - `activeCancellations` has no TTL or max-size cap if a caller crashes before calling `clearCancellation()`.
  - `graph-runtime.ts` caches parsed JSON (`graphCache`) by path+mtime, yet `brain/agents/curator/core.ts:244-247` mutates loaded node properties before execution (safe only because `structuredClone` is used, still an anti-pattern).
- **Security/privacy notes:** `graph-streaming.ts` forwards node error messages verbatim to SSE clients; ensure errors never embed stack/path secrets.
- **Test gap:** `graph-runtime.spec.ts` and `graph-loading.spec.ts` exist; no spec tests cancellation-map cleanup on abrupt stream disconnect in `graph-streaming.ts`.
- **Recommended action:** Retire `activeCancellations` in favor of `ExecutionStore` / Coordinator task cancellation; expose a lightweight non-durable executor path for stateless 1-step transforms (`system-event`, `organizer` enrichment).

---

### 3.2 Durable Execution Subsystem (`packages/core/src/durable-execution/*`)

#### `packages/core/src/durable-execution/store.ts` (1,575 lines) & `checkpointer.ts` (137 lines)
- **Owner:** Durable execution SQLite persistence (`ExecutionStore`) and LangGraph `BaseCheckpointSaver` adapter (`ExecutionCheckpointer`).
- **Summary:** Manages 18 SQLite tables (`executions`, `execution_events`, `execution_waits`, `execution_retirements`, `execution_heads`, `execution_transitions`, `execution_graphs`, `execution_entries`, `execution_task`, `execution_frames`, `execution_outbox`, `execution_blobs`, `execution_blob_refs`, `execution_observations`, `execution_observation_refs`, `checkpoints`, `writes`, `execution_nodes`), lease ownership, content-addressed blob deduplication (> 4,096 B), event/action/work-result delivery, and outbox resume scheduling.
- **Boundary issues:**
  - **Root cause of 78.7% `graph.resume` churn:** `deliverActionResult()` (`line 1150`), `deliverEvent()` (`lines 1167, 1170`), and `deliverWorkResult()` (`line 1442`) unconditionally invoke `scheduleResume()` (`lines 1272-1289`), inserting a `graph_resume` outbox row even when a live lease owner is currently executing `graph-executor.ts:983-1000` in-process and immediately consumes the event! `coalescePendingEventResumes()` (`lines 1292-1309`) only coalesces `pending`/`admitted` outbox rows, never checking whether the execution is currently running (`status === 'running' && lease_until > now`).
  - `settleFinishedDispatches()` (`lines 1311-1338`) marks the `graph_resume` outbox row `completed` once `lastProcessedSequence` advances, leaving an orphaned Coordinator `graph.resume` work item in `work-items.sqlite` to be cancelled by `recovery.ts:61-68` (49×) or executed as an `alreadyCommitted: true` no-op by `execution-engine.ts:685-687` (10×).
- **Technical debt:**
  - Monolithic 1,575-line file combining schema migrations, checkpointing, blob GC/packing, lease management, event routing, frame retention, observation retention, and outbox scheduling.
  - `packPayload()` (`lines 1474-1552`) runs `canonicalJSON()` + SHA-256 on the full LangGraph checkpoint object on every single superstep, driving the measured +3.76 MB blob blowup per 43-node run.
  - `execution_blobs` pruning depends on `execution_blob_refs` retirement; long-lived or repeatedly resumed graphs accumulate substantial SQLite WAL pressure.
- **Security/privacy notes:** Per-profile SQLite database under `profiles/<user>/state/`; good profile isolation, but `execution_observations` and `execution_frames` retain raw camera frames (base64 data URLs) and user messages in SQLite until retirement.
- **Test gap:** `store.spec.ts` and `recovery.spec.ts` test crash recovery and basic coalescing, but lack a test asserting **zero** `graph.resume` outbox/Coordinator items are scheduled while an execution holds an active running lease and consumes events in-process.
- **Recommended action:** Gate `scheduleResume()` on execution state: only enqueue `graph_resume` when the execution is `waiting`/`interrupted` (or lease expired), or defer resume emission until the running writer transitions to `waiting` with unconsumed events (`lastEventSequence > lastProcessedSequence`). Split `store.ts` into checkpoint store, event/outbox store, and artifact/blob store.

#### `packages/core/src/durable-execution/coordinator-outbox.ts` (103 lines), `recovery.ts` (128 lines), `runtime.ts` (167 lines), `work-results.ts` (124 lines)
- **Owner:** Durable-to-Coordinator outbox relay, startup recovery, execution runner, and work-result delivery.
- **Summary:** `coordinator-outbox.ts` relays pending `execution_outbox` rows into Coordinator work items (`graph.resume`, `coordinator_work`, `execution_event`). `recovery.ts` scans stale leases on startup/ticks and cancels obsolete `graph.resume` items (`lines 61-68`). `runtime.ts` owns `runDurableGraph()` and `resumeDurableGraph()`. `work-results.ts` delivers completed Coordinator results back into `ExecutionStore`.
- **Boundary issues:**
  - `recovery.ts:61-68` acts as a **compensating cleanup sweeper** cancelling already-processed `graph.resume` Coordinator items after `store.ts` erroneously emitted them — a direct violation of `AGENTS.md` ("repair an owner's faulty production/release lifecycle rather than adding a cleanup service").
  - `coordinator-outbox.ts` relays synchronously inside checkpoint commits (`graph-executor.ts`), coupling DB transaction completion with Coordinator queue admission.
- **Technical debt:** `runtime.ts:54` hard-requires an authenticated profile username (`if (!username?.trim()) throw`), blocking profile-free system operations (contributing to ad-hoc workarounds in background tasks).
- **Security/privacy notes:** Enforces profile scoping via `username` on every durable execution.
- **Test gap:** `recovery.spec.ts` and `work-scheduling.spec.ts` cover happy-path relay and cancellation, not high-frequency event arrival during active execution.
- **Recommended action:** Eliminate unnecessary `graph_resume` production at `store.ts` so `recovery.ts:61-68` only handles genuine crash-recovery races.

#### `packages/core/src/durable-execution/loop-detection.ts` (248 lines), `executable-version.ts` (113 lines), `graph-contract.ts` (154 lines), `storage.ts` (64 lines), `types.ts` (227 lines)
- **Owner:** Continuation loop guard, executable code fingerprinting, durable graph contract, and store path resolution.
- **Summary:** `loop-detection.ts` hashes `(objective, action, target, direction, outcome)` over recent steps (`evaluateExecutionLoopGuard`: stops at 3 identical repeats, or `MAX_GOAL_CONTINUATION_STEPS = 6`). `executable-version.ts` computes a SHA-256 hash of runtime code to invalidate incompatible checkpoints across restarts.
- **Boundary issues:**
  - `executable-version.ts` hashes **every `.ts/.js/.json` file** under `packages/core/src` and `packages/agent-runtime/src` plus `pnpm-lock.yaml` synchronously via `fs.readFileSync` on first graph execution (measured **30 ms** isolated, **253 ms** combined cold durable start). Any unrelated comment edit in any core file invalidates in-flight durable checkpoints on restart!
- **Technical debt:**
  - `loop-detection.ts` relies on coarse string normalization of `objective`/`action`; subtle phrasing changes from LLMs bypass repeat detection while legitimate multi-turn visual searches with repeated `captureImage` / `turn` actions can falsely trip the 3-repeat limit.
  - `loop-detection.ts` hardcodes `MAX_GOAL_CONTINUATION_STEPS = 6`, overlapping with `environment-mode.json`'s unbounded `await-objective-input` loop (`maxLoopIterations: 0`) and `desire-executor.json`'s `maxLoopIterations: 10`.
- **Security/privacy notes:** None.
- **Test gap:** `loop-detection.spec.ts` and `goal-continuation.spec.ts` exist; `executable-version.ts` has no test ensuring unrelated module edits don't invalidate graph compatibility.
- **Recommended action:** Scope `executable-version.ts` hashing to an explicit schema/node-contract version manifest rather than recursively reading all source files synchronously at runtime.

---

### 3.3 Robot Operator Nodes (`packages/core/src/nodes/robot-operator/*`)

All 7 production files audited: `activation-dispatch.node.ts` (131 L), `autonomy-activity-history.node.ts` (296 L), `autonomy-controller-parser.node.ts` (147 L), `context-builder.node.ts` (242 L), `goal-review-parser.node.ts` (186 L), `input.node.ts` (116 L), `task-catalog.node.ts` (326 L).

- **Owner:** Robot autonomy controller (`robot-autonomy-controller-mode.json`) and goal review (`robot-goal-review-mode.json`) graph node contracts.
- **Summary:** Assemble autonomy inputs, task catalog, recent activity history, and LLM prompts; parse controller JSON decisions (`selectedTask`, `activation`, `intent`, `action`) and goal-review JSON (`outcome`, `goalAchieved`, `continuation`); dispatch chosen tasks or autonomy trigger events via Coordinator.
- **Boundary issues:**
  - **CRITICAL BUG — Reactive-mode 2-step hard cap (`goal-review-parser.node.ts:151-157`):**
    ```ts
    const hasUserInput = Boolean((typeof context.userMessage === 'string' && context.userMessage.trim()) || context.userMessageEntry);
    const continuation = outcome === 'continue' && (effectiveMode !== 'reactive' || hasUserInput) ? { ... } : null;
    ```
    When Step 1 of a human multi-step request continues via `execution-event-wait.node.ts:84`, the child invocation explicitly nulls `userMessage: null, conversationInput: null, userMessageEntry: null`. On Step 2, `hasUserInput` is `false`, so in `reactive` mode `goal-review-parser` silently drops `continuation` to `null` — making >2-step human tasks impossible in Reactive mode.
  - **Duplicate SQLite/Queue I/O in same graph:** `task-catalog.node.ts:300-313` opens `ExecutionStore` and calls `readRobotAutonomyActivity()`, while `autonomy-activity-history.node.ts:268-277` executes the exact same SQLite + queue history scan in the same `robot-autonomy-controller-mode.json` turn.
  - **Controller JSON truncation fragility (`autonomy-controller-parser.node.ts`):** Parses raw model output via `JSON.parse()` with no recovery for truncated thinking/JSON outputs; live `work-items.sqlite` confirms **10 of 24 controller runs (41.7%)** crashed with `Unexpected end of JSON input` or `Unterminated string in JSON at position 20526..34373`.
- **Technical debt:**
  - `activation-dispatch.node.ts` handles both direct Coordinator work submission (`environment.observation`, background agents, `desire-agent`) AND `execution_event` (`autonomy_trigger`) injection into an active execution, blurring dispatch ownership with Active Operator's own queue checks.
  - `task-catalog.node.ts` (326 L) duplicates agent metadata lookup against `agent-catalog-definitions.ts` and `etc/agents.json`.
  - `context-builder.node.ts` (242 L) builds autonomy prompt context independently of `packages/core/src/agency/operational-context.ts` (used by Desire Agent) — two competing world-state serializers.
- **Security/privacy notes:** Activity history includes summarized user/robot exchanges; properly scoped by `context.username`.
- **Test gap:** 6 spec files exist (`autonomy-decision-continuity`, `autonomy-intention-output`, `autonomy-workflow`, `boredom-autonomy`, `result-contract`, `selected-session-pending`), **none** test a 3-step human continuation in `reactive` mode (`goal-review-parser` + `execution-event-wait` handoff), and none test controller prompt/output budget limits.
- **Recommended action:** Propagate an explicit `origin: 'human' | 'autonomy'` (or `rootInstructionEntry`) across continuation invocations instead of testing `Boolean(context.userMessage)` on child runs; deduplicate `readRobotAutonomyActivity()` so `task-catalog` consumes `autonomy-activity-history`'s output; unify operational-context serialization with Agency.

---

### 3.4 Utility Nodes (`packages/core/src/nodes/utility/*`)

Audited: `execution-context.node.ts` (361 L), `execution-event-wait.node.ts` (113 L), `workflow-call.node.ts` (114 L), `work-result-wait.node.ts` (72 L), `execution-event-out.node.ts` (47 L), `big-brother-tools.node.ts` (63 L), `big-brother.node.ts` (43 L), `json-parser.node.ts` (65 L), `output-viewer.node.ts` (122 L), `graph-note.node.ts` (67 L).

- **Owner:** Durable execution control-flow primitives, sub-workflow invocation, Big Brother tool/diagnostic bridges, and generic graph utilities.
- **Summary:** Provide execution state inspection (`execution_context`), event waiting/draining and recursive continuation invocation assembly (`execution_event_wait`), durable child graph execution (`workflow_call`), external work-result awaiting (`work_result_wait`), and Big Brother invocation (`big_brother_tool_request`, `big_brother`).
- **Boundary issues:**
  - **CRITICAL BUG 1 — Read node mutates durable state & causes premature completion (`execution-context.node.ts:254-296`):** `execution_context` is invoked **4 separate times** in `environment-mode.json` (`execution`, `remaining-objective`, `conversation-execution`, `continuation-state`). Lines `254-283` check `inputs.taskResult?.done === true` and if `task.decision.continuationPolicy === 'none' && task.decision.requiredCompletionBasis === 'action_result' && task.feedback?.type === 'completed'`, it **mutates** `task.decision.objectiveComplete = true` and calls `context.graphExecution.recordTask(task)`! Because the 0.8B Task model defaults to `continuationPolicy: 'none'` + `requiredCompletionBasis: 'action_result'`, single-step actions prematurely mark multi-step goals complete before Goal Review can inspect the result.
  - **CRITICAL BUG 2 — `needsGoalReview` blocks human multi-step requests (`execution-context.node.ts:307`):**
    ```ts
    const needsGoalReview = (routingAnalysis?.needsGoalReview === true || context.autonomy === true || Boolean(context.robotOperatorContext?.plannerDecision))
      && hasReviewableGoal && !awaitingInput && (!inputs.taskResult || inputs.taskResult.done === true);
    ```
    Human requests have `autonomy !== true` and no `plannerDecision`, so they bypass Goal Review completely unless the blind 0.8B `intent-orchestrator` set `routingAnalysis.needsGoalReview === true` prior to seeing vision/action results.
  - **CRITICAL BUG 3 — Reactive continuation strips user-input proof (`execution-event-wait.node.ts:53, 79-86`):** Line `84` constructs the child `environment` invocation with `userMessage: null, conversationInput: null, userMessageEntry: null`, directly breaking `goal-review-parser.node.ts:151` AND its own line `53` check (`effectiveMode !== 'reactive' || hasUserInput`) on Step 2+.
  - **Compensating debris filter (`execution-context.node.ts:111-140`):** `filterExecutionLoopChurn()` exists solely to strip `resume_result` / `alreadyCommitted` noise written into `execution_events` by the broken `graph.resume` scheduler so prompts aren't flooded.
- **Technical debt:**
  - `execution-context.node.ts` (361 L) conflates 4 distinct responsibilities (event-churn filtering, active-execution listing, task-completion mutation, and Goal-Review/await gating) inside one "utility" node invoked 4× per turn.
  - `workflow-call.node.ts` runs child graphs via durable `ExecutionStore` child rows (`environment` -> `environment` recursive nesting up to 6 deep, or `desire-executor` -> `environment` -> `robot-goal-review`), multiplying checkpoints and SQLite rows across nested execution trees.
  - `big-brother.node.ts` (`big_brother` diagnostic) and `big-brother-tools.node.ts` (`big_brother_tool_request` -> `big-brother-tool-mode.json`) coexist with `claude-full-task.node.ts` (`agent-mode.json`) — three entrypoints to Big Brother.
- **Security/privacy notes:** `big-brother.node.ts:26-33` exposes absolute workspace/log paths inside diagnostic requests (local-only, owner-scoped).
- **Test gap:** `execution-context.node.spec.ts` and `json-parser.node.spec.ts` exist; **zero dedicated unit tests** for `execution-event-wait.node.ts`, `workflow-call.node.ts`, `work-result-wait.node.ts`, or `execution-event-out.node.ts` (only indirect coverage via `durable-execution/*.spec.ts`, which missed the Reactive Step-2 bug).
- **Recommended action:** Strip all state mutations out of `execution-context.node.ts` (make task-completion reconciliation the explicit responsibility of the reasoning/review owner); fix `needsGoalReview` and preserve `origin: 'human'` across continuations; delete `filterExecutionLoopChurn()` once `graph.resume` churn is fixed at `store.ts`.

---

### 3.5 Active Operator & Unified Queue (`packages/core/src/active-operator/*`, `packages/core/src/queue/*`, `packages/core/src/sleep-runtime.ts`)

#### `packages/core/src/active-operator/*` (`index.ts`, `activation.ts`, `state-persister.ts`, `types.ts`)
- **Owner:** Autonomy mode (`reactive | semi | full`), activation score (`0-100`), boredom/decay curve, and persisted Active Operator state (`profiles/<user>/state/active-operator.json`).
- **Summary:** Computes activation decay/boosts from idle time, user messages, and robot events; persists mode and last-assessment state.
- **Boundary issues:** None inside the pure math/persister layer; the boundary violations live in its daemon consumer `brain/agents/active-operator/core.ts` (see §3.6).
- **Technical debt:** Activation score (`0-100`) parallels Desire Agent's `desire.strength` (`0.0-1.0`) with separate decay/reinforcement formulas and separate state files.
- **Security/privacy notes:** Per-profile state file; safe.
- **Test gap:** Good unit coverage (`activation.spec.ts`, `agent.spec.ts`, `index.spec.ts`, `state-persister.spec.ts`).
- **Recommended action:** Keep `active-operator/*` as the sole mode/activation authority and retire Desire Agent's competing operational autonomy score.

#### `packages/core/src/queue/*` (`unified-queue-manager.ts`, `execution-engine.ts`, `trigger-manager.ts`, `work-submission.ts`, `queue-system.ts`, `queue-persister.ts`, `trigger-config-service.ts`, `robot-autonomy-trigger-handler.ts`, `sleep-workflow.ts`, `chat-work-handler.ts`) & `sleep-runtime.ts`
- **Owner:** Single Coordinator work queue, resource-lane scheduler, handler dispatch, cron/event/activity triggers, and Sleep orchestration.
- **Summary:**
  - `unified-queue-manager.ts` + `queue-persister.ts`: SQLite-backed (`logs/run/queue/work-items.sqlite`, rolling 200-item retention) work queue with named resource locks (`local-llm`, `remote-llm`, `robot-speech`, `environment-command:<session>`, `graph-execution:<id>`, etc.), priority preemption, and idempotency keys.
  - `execution-engine.ts`: Registers all Coordinator handlers (`chat.persona`, `chat.response-pipeline`, `graph.resume`, `workflow.robot-autonomy-controller`, `workflow.sleep`, `environment.*`, `agency.*`, `agent.*`, `vector.*`, `tts.*`).
  - `trigger-manager.ts` + `trigger-config-service.ts`: Reads `etc/agents.json`, manages `setTimeout` interval/time-of-day timers, a 30s `activityTimer`, and `eventBus` listeners (e.g., `mood` every 10 user messages + 30 min idle reset).
  - `sleep-workflow.ts` + `sleep-runtime.ts`: Note **there is no `brain/agents/sleep-service/`** — Sleep is owned here as an 8-stage sequential Coordinator workflow (`organizer` -> `curator` -> `environment-training-curator` -> `training.personalization` -> `desire-agent` -> `dreamer` -> `psychoanalyzer` -> `vector.index-build`, triggered at `02:00` or manually).
  - `robot-autonomy-trigger-handler.ts`: Injects `autonomy_trigger` events into active executions and checks whether robot autonomy should yield to user speech/commands.
- **Boundary issues:**
  - `execution-engine.ts:685-687` completes redundant `graph.resume` work items with `{ alreadyCommitted: true }`, masking the `store.ts` over-scheduling bug instead of surfacing it and writing no-op `resume_result` entries back into `execution_events`.
  - `unified-queue-manager.ts:427` (`isResourceAvailable`) serializes `graph-execution:<id>` resource locks; because `store.ts` emits `graph.resume` while the root execution holds the lock, redundant resumes queue up behind the running graph and pile into `work-items.sqlite` (contributing 37.3% of all rows and evicting genuine history from the 200-item rolling window!).
  - `trigger-config-service.ts:397,434,452` explicitly rejects `runtimeOwner: 'robot-operator'` edits ("owned by Robot Operator, not Trigger Manager"), proving split scheduling authority between `TriggerManager` (`etc/agents.json`) and `Active Operator` (`robot-autonomy-controller`).
- **Technical debt:**
  - `work-items.sqlite` uses a single `(id, document)` JSON blob column with no indexed `handler`/`state`/`createdAt` SQL columns — queries must scan and deserialize JSON blobs.
  - `trigger-manager.ts` mixes 4 trigger models (`interval`, `time-of-day`, `activity`, `event`) plus manual overrides, quiet hours, and `allowedModes` checks in memory (`setTimeout` clocks reset on restart unless `startupPolicy: 'recover-missed'`).
  - `chat-work-handler.ts` maintains two distinct chat dispatch paths (`chat.persona` vs `chat.response-pipeline`).
  - `sleep-workflow.ts` executes 8 heterogeneous stages serially via Coordinator; if stage 5 (`desire-agent`) triggers `desire-planner`/`desire-executor` asynchronously, those spawned jobs run concurrently with stage 6 (`dreamer`) and stage 7 (`psychoanalyzer`) on the same LLM lanes.
- **Security/privacy notes:** `logs/run/queue/work-items.sqlite` stores full `input`/`result` JSON documents across profiles in a single system-level SQLite file under `logs/run/queue/`. Must remain strictly local/git-ignored and never exposed cross-profile.
- **Test gap:** Strong test suite (16 specs under `packages/core/src/queue/*.spec.ts`), yet lacks an end-to-end load/churn test verifying `graph.resume` count per turn and verifying `sleep-workflow` does not collide with Desire Agent's async self-chained jobs.
- **Recommended action:** Fix `store.ts` so `graph.resume` is not enqueued during active leases; promote `handler`, `state`, and `created_at` to indexed columns in `work-items.sqlite`; unify `TriggerManager` and `Active Operator` scheduling boundaries so background agents have one clear owner per autonomy mode.

---

### 3.6 Brain Agents & Services (`brain/agents/*`, `brain/services/*`)

#### `brain/agents/active-operator/core.ts` (246 lines)
- **Owner:** Persistent service polling/watching filesystem state to trigger `workflow.robot-autonomy-controller`.
- **Summary:** Watches 7 paths via `fs.watch`, tracks activity/cooldown/in-flight state, and submits `workflow.robot-autonomy-controller` work items to Coordinator when in `semi` or `full` autonomy mode.
- **Boundary issues:**
  - **Self-retrigger file-watcher storm (`lines 181-227`):** Watches `logs/run/queue/` (`line 217`) and `logs/run/` (`line 181`, `environment-bridge-state.json`). Every SQLite WAL write to `work-items.sqlite`—including `workflow.robot-autonomy-controller`'s own completion, failure, or `graph.resume` churn—fires `fs.watch` and schedules another `assess()` pass!
  - **Contract violation vs. `MAINTAINED_SURFACE.md:267` (`lines 95-101`):** `inFlightAutonomyDelivery` blocks the next Full Auto assessment whenever any `robot-autonomy-controller` child, `environment.command`, `environment.conversation`, or `tts.robot-speech` task is queued/leased. `MAINTAINED_SURFACE.md:267` explicitly states *"No assessment waits for selected work to finish."*
- **Technical debt:**
  - **Zero failure backoff:** When `workflow.robot-autonomy-controller` fails (16/24 = **66.7%** in live queue due to HTTP 400 / 20–34 KB JSON truncation), the resulting `work-items.sqlite` write immediately triggers the next assessment loop, burning local GPU tokens continuously on failing prompts.
  - Uses raw `fs.watch` across 7 directories instead of subscribing to Coordinator/event-bus domain events.
- **Security/privacy notes:** Reads system queue directory; no cross-profile leakage if single-active-profile, but watches global `logs/run/queue/`.
- **Test gap:** `brain/agents/active-operator/index.spec.ts` does not test failure backoff, `fs.watch` re-entrancy on queue SQLite writes, or the `MAINTAINED_SURFACE.md:267` Full-Auto non-blocking contract.
- **Recommended action:** Replace `fs.watch` on `logs/run/queue/` with explicit domain event notifications (new observation, speech end, idle timer); add explicit error reporting/observability without blind retry storms; reconcile `inFlightAutonomyDelivery` with `MAINTAINED_SURFACE.md:267` (owner decision needed on whether concurrent Full-Auto assessments are desired or the doc should match the guard).

#### `brain/agents/desire-generator/core.ts` (1,634 lines) & `brain/agents/desire-planner/core.ts` (1,034 lines) + `packages/core/src/agency/*`
- **Owner:** Agency / Desire lifecycle orchestration (generation, reinforcement, planning, alignment/safety review, execution chaining, outcome review, check-in).
- **Summary:** Two massive agents (2,668 lines combined) plus `packages/core/src/agency/` driving 6 separate cognitive graphs (`desire-generator`, `desire-planner`, `desire-reviewer`, `desire-executor`, `desire-outcome-reviewer`, `desire-checkin`).
- **Boundary issues:**
  - **Direct duplication of Active Operator:** Both subsystems track competing autonomous urgency (`desire.strength` vs. `active-operator` `activation 0-100`), build competing world/robot state summaries (`agency/operational-context.ts` vs. `robot-operator/context-builder.node.ts`), maintain competing execution-evidence filters (`projectDesireExecutionEvidence` vs. `filterExecutionLoopChurn`), and both dispatch `environment-mode.json` (`desire_step_prepare` calls `environment` via `workflow_call` with `autonomy: true, desireStepReview: true`; Active Operator dispatches `environment.observation`).
  - **Self-chaining runaway queue loop:** `desire-generator/core.ts:1515-1554` submits `plan`, `execute`, and `review` Coordinator jobs; `desire-planner/core.ts:401-431` submits `execute` or revision `plan` jobs; `desire-executor.node.ts:383-387` submits `review` jobs; `desire-outcome-transition` can re-queue retries. This creates an autonomous multi-job feedback loop outside `Active Operator`'s awareness.
- **Technical debt:**
  - `desire-generator/core.ts` (1,634 L) runs `desire-generator.json` **twice** per invocation (`reinforce` + `generate`) and performs heavy filesystem scanning of desires/memories outside the graph.
  - `desire-planner/core.ts` (1,034 L) invokes `desire-planner.json` followed immediately by `desire-reviewer.json` (up to 5 LLM calls across 2 graphs per single desire).
  - Non-robot desire steps invoke `escalation-backend.ts` `escalate()` directly, bypassing `big_brother_tool_execution`.
- **Security/privacy notes:** Per-profile desire folders (`profiles/<user>/agency/`); safe, though auto-approval thresholds (`desire-verdict`) can trigger unrestricted Big Brother or robot actions if misconfigured.
- **Test gap:** Extensive unit tests (`desire-generator/core.spec.ts`, `desire-planner/core.spec.ts`, 13 specs in `packages/core/src/agency/`), **zero** integration tests checking lane contention or double-dispatch conflicts when Active Operator and Desire Agent run concurrently on a live robot.
- **Recommended action:** Collapse the 6 desire graphs to 3 (`desire-generate`, `desire-plan-review`, `desire-execute-evaluate`), share one `operational-context` builder with Robot Operator, route digital execution through `big_brother_tool_execution`, and unify autonomous robot goal admission so Desire Agent submits candidate goals to one autonomy owner rather than running a second parallel robot loop.

#### `brain/agents/curiosity-service/core.ts` (390 L), `inner-curiosity/core.ts` (376 L), `curiosity-researcher/core.ts` (501 L)
- **Owner:** Outward user curiosity questions, private self-directed inner Q&A, and local/external curiosity research.
- **Summary:** Three separate agent directories (1,267 lines combined) that all invoke the exact same 23-node `curiosity-mode.json` graph with different mode flags.
- **Boundary issues:** Splitting 3 agents across 1 mega-graph inverts ownership—each agent activates only ~20–35% of `curiosity-mode.json` while dragging the remaining 14–19 skipped nodes through LangGraph validation/checkpointing. `inner-curiosity` also probabilistically spawns `train-of-thought` (20%) via `agent_trigger`.
- **Technical debt:** Significant duplicated boilerplate across all 3 `core.ts` files (user resolution, graph loading, lock/audit logging, retry state).
- **Security/privacy notes:** `curiosity-researcher` can query external sources when enabled; scoped to pending profile questions.
- **Test gap:** Each has a `core.spec.ts` + `inner-curiosity-workflow.spec.ts`, but no combined contract test ensuring changes to one curiosity mode don't break skip-gating in the other two.
- **Recommended action:** Consolidate the 3 thin wrappers into one parameterized `curiosity` agent runner (or split the 3 cleanly into small 5–8 node graphs without 19 skipped nodes per run).

#### `brain/agents/reflector/core.ts` (359 L), `daydreamer/core.ts` (365 L), `dreamer/core.ts` (456 L), `train-of-thought/core.ts` (385 L)
- **Owner:** Autonomous inner-monologue, daydream, sleep-dream, and associative thought-chain agents.
- **Summary:** Run `reflector-mode.json`, `daydreamer-mode.json`, `dreamer-mode.json`, and `train-of-thought.json` via `TriggerManager` (`activity`/`interval`/`sleep-workflow`) or `Active Operator` dispatch.
- **Boundary issues:** `reflector` and `inner-curiosity` both stochastically enqueue `train-of-thought` (20%) via `agent_trigger`, creating hidden secondary LLM cascades (`+2–5` LLM calls) unaccounted for by the originating trigger's resource budget.
- **Technical debt:** `daydreamer/core.ts` and `dreamer/core.ts` duplicate memory curation, graph execution, and dream persistence wrappers. `reflector-mode.json` duplicates `inner_dialogue_buffer` + `inner_dialogue_saver` for unused reasoning traces (`enableThinking: false`).
- **Security/privacy notes:** Writes to profile inner-dialogue buffers and episodic memories; properly user-scoped.
- **Test gap:** Unit/contract specs exist for all 4; no test verifies `agent_trigger` cascade suppression during active robot conversation.
- **Recommended action:** Merge `daydreamer` and `dreamer` runners + graphs; collapse duplicate reasoning/reflection saver branches in `reflector-mode.json`.

#### `brain/agents/environment-bridge/core.ts` (1,158 L + 7 companion modules)
- **Owner:** Persistent WebSocket/HTTP transport service bridging MetaHuman Core and Body Control / physical robot sessions.
- **Summary:** Manages body session connections, camera/depth perception frames, audio/speech transport, async command dispatch, feedback correlation, and writes live state snapshots (`logs/run/environment-bridge-state.json`).
- **Boundary issues:** Writing `logs/run/environment-bridge-state.json` on state changes fires `active-operator/core.ts:181`'s `fs.watch('logs/run')` listener, coupling low-level transport telemetry to high-level LLM autonomy polling.
- **Technical debt:** Large 1,158-line `core.ts` coordinating connection lifecycle, speech interruption, perception buffering, and Coordinator submission (`environment.observation`, `environment.conversation`, `environment.command`).
- **Security/privacy notes:** Transmits camera frames and audio between body and host; respects local network/auth settings.
- **Test gap:** Well-tested transport layer (7 dedicated spec files under `brain/agents/environment-bridge/`).
- **Recommended action:** Keep as sole body transport owner; emit explicit coarse domain events to Active Operator instead of triggering `fs.watch` on every state-file write.

#### Remaining Brain Agents & Services (`organizer`, `audio-organizer`, `curator`, `psychoanalyzer`, `mood`, `system-code-review`, `body-event-trigger`, `ingestor`, `profile-sync`, `environment-training-curator`, `environment-training-trainer`, `brain/services/maintenance-service.ts`, `brain/services/terminal.ts`)
- **Owner:** Memory enrichment/curation, persona learning, mood facets, ticket code review, body-event admission, ingestion/sync, LoRA training curation, maintenance, and Big Brother terminal service.
- **Summary:**
  - `organizer/core.ts` (473 L) & `audio-organizer/core.ts` (285 L): Run `organizer-agent.json` / `audio-organizer.json` in **per-item loops** (up to 20 durable LangGraph executions per batch).
  - `curator/core.ts` (396 L): Runs `curator-mode.json` during Sleep or manual trigger.
  - `psychoanalyzer/core.ts` (803 L): Runs `psychoanalyzer.json` during Sleep stage 7 with a custom 2-phase receipt store (`state/psychoanalyzer/executions.json`).
  - `mood/core.ts` (183 L): Runs `mood-review.json` on 10-message event trigger + 30-min idle reset.
  - `system-code-review/core.ts` (39 L): Runs `system-code-review-mode.json`, retrying the whole graph with `reportOnly: true` on error.
  - `body-event-trigger/core.ts` (36 L): Thin trigger bridge for body events.
  - `ingestor/core.ts` (506 L) & `profile-sync/core.ts` (529 L): Direct file/profile sync utilities (no cognitive graphs).
  - `environment-training-curator/core.ts` (43 L) & `environment-training-trainer/core.ts` (152 L): Run `environment-training-curator-mode.json` (audited by WS-1) and trigger training jobs.
  - `brain/services/maintenance-service.ts` (91 L): Periodic maintenance ticks (`setInterval`), distinct from `TriggerManager`.
  - `brain/services/terminal.ts` (3 L): Thin service launcher forwarding to `packages/core/src/terminal/`.
- **Boundary issues:**
  - `curator/core.ts:244-247` mutates graph properties via hardcoded visual node IDs (`'1'`, `'4'`, `'5'`, `'8'`).
  - `psychoanalyzer/core.ts` maintains a bespoke 2-phase execution ledger (`state/psychoanalyzer/executions.json`) duplicating `ExecutionStore`.
  - `maintenance-service.ts` runs its own independent `setInterval` loop outside `TriggerManager`.
- **Technical debt:** Per-memory durable graph loop in `organizer` and `audio-organizer`; duplicate `organizer`/`audio-organizer` graphs; full-graph rerun fallback in `system-code-review/core.ts:14-29`.
- **Security/privacy notes:** `ingestor` and `profile-sync` touch raw profile/memory files; scoped to authenticated target user.
- **Test gap:** `audio-organizer`, `system-code-review`, and `environment-training-curator` have **no `core.spec.ts`**; `maintenance-service.ts` has no unit spec.
- **Recommended action:** Merge `audio-organizer` into `organizer` and batch/bypass durable checkpointing for stateless 3-node enrichments; remove hardcoded node-ID mutation in `curator/core.ts`; retire `psychoanalyzer`'s duplicate execution ledger in favor of `ExecutionStore` / Coordinator idempotency.

---

## 4. Map of All 6 Competing Loops & Exact Root-Cause Failure Modes

### 4.1 Architecture Map of the 6 Interacting Loops

```mermaid
flowchart TD
    subgraph L1["Loop 1: Active Operator File-Watcher"]
        AO["active-operator/core.ts\nfs.watch (7 dirs incl. logs/run/queue)"] -->|"workflow.robot-autonomy-controller"| RAC["robot-autonomy-controller-mode.json\n(26 nodes, enableThinking: true)\n66.7% fail -> re-triggers fs.watch!"]
        RAC -->|"active_operator_dispatch"| COORD
    end

    subgraph L6["Loop 6: TriggerManager & Sleep Chain"]
        TM["TriggerManager\n(setTimeout + 30s activity + eventBus)"] -->|"agents / 02:00 workflow.sleep (8 stages)"| COORD
    end

    subgraph L5["Loop 5: Desire Agent 6-Graph Lifecycle"]
        DG["desire-generator.json (2x/run)"] -->|"self-chains plan/exec/review"| DP["desire-planner.json\n+ desire-reviewer.json\n(up to 5 LLM calls)"]
        DP -->|"self-chains execute"| DE["desire-executor.json\n(maxLoopIterations: 10)"]
        DE -->|"self-chains review"| DR["desire-outcome-reviewer.json\n+ desire-checkin.json"]
        DR -.->|"re-queues / reinforces"| DG
    end

    COORD["Unified Coordinator Queue\n(work-items.sqlite: 78.7% graph.resume churn)\nLanes: local-llm / remote-llm / robot"]

    subgraph L2["Loop 2: environment-mode Event/Continuation Loop"]
        ENV["environment-mode.json\n(43 nodes, 166 edges)"] -->|"execution_event_wait\nawait-objective-input (unbounded)"| WC["continue-user-input\n(workflow_call -> recursive environment!)"]
        WC -->|"child graph"| ENV
    end

    subgraph L3["Loop 3: robot-active-task-mode Step Loop"]
        ATS["environment_active_task_step"] -->|"dispatch command/vision/identify/deadline"| ATW["environment_active_task_wait"]
        ATW -->|"loop edge (when: continue, unbounded)"| ATS
    end

    subgraph L4["Loop 4: robot-goal-review Continuation Loop"]
        EC["remaining-objective\n(execution_context)\nBUG: L254-296 auto-completes\nBUG: L307 skips human multi-step"] -->|"workflow_call (needsGoalReview)"| RGR["robot-goal-review-mode.json\n(19 nodes, enableThinking: true)"]
        RGR -->|"goal-review-parser\nBUG: L151-157 caps Reactive at 2 steps"| IEW["input-events\n(execution_event_wait, max 6 steps)"]
        IEW -->|"recursive child environment"| ENV
    end

    COORD -->|"environment.observation / conversation"| ENV
    COORD -->|"desire_generate / plan / execute"| DG
    DE -->|"workflow_call('environment')\n(nested loop-in-loop!)"| ENV
    ENV -->|"active-task"| ATS
    ATS -->|"result"| EC
    STORE["ExecutionStore (store.ts)\nL1150/1167/1442 unconditional scheduleResume()"] -->|"spams graph.resume while writer active"| COORD
    ENV --> STORE
```

### 4.2 Comparison Table of the 6 Competing Loops

| # | Loop Mechanism | Entrypoint / Owner | Graph(s) Involved | Loop Bound | LLM Calls / Iteration | Primary Contention / Failure Mode |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | **Active Operator file-watcher** | `brain/agents/active-operator/core.ts` | `robot-autonomy-controller-mode.json` (26 nodes) | Cooldown only (**no failure backoff**) | 1 heavy (`enableThinking: true`) | `fs.watch('logs/run/queue')` re-triggers on every SQLite write; **66.7% failure rate** (HTTP 400 + 20–34 KB truncated JSON); `inFlightAutonomyDelivery` violates `MAINTAINED_SURFACE.md:267` |
| 2 | **`environment-mode` `await-objective-input`** | `etc/cognitive-graphs/environment-mode.json` + `execution-event-wait.node.ts` | `environment-mode.json` (43 nodes, 166 edges) | **`maxLoopIterations: 0` (unbounded)** | 1–4+ per recursive child turn | Spawns recursive durable child `environment` graphs; `nodeEntries` causes **~600 ms & +3.76 MB** SQLite blob churn per turn; `store.ts` spams redundant `graph.resume` items |
| 3 | **`robot-active-task-mode` explicit step** | `packages/core/src/nodes/environment/active-task.node.ts` | `robot-active-task-mode.json` (2 nodes) | **`maxLoopIterations: 0` (unbounded)** | 0–2 (`environment.interpret`, `environment.identify`) | Loops `step -> wait -> step` on every perception frame/receipt/2s deadline; every work result triggers `store.ts` `scheduleResume()` churn while loop is already leased |
| 4 | **`robot-goal-review` continuation** | `execution-context.node.ts` + `goal-review-parser.node.ts` | `robot-goal-review-mode.json` (19 nodes) | `MAX_GOAL_CONTINUATION_STEPS = 6` + 3 repeats (`loop-detection.ts`) | 1 heavy (`enableThinking: true`) + full recursive `environment` | Blocked by **3 stacked bugs**: premature auto-completion (`L254-296`), blind `needsGoalReview` (`L307`), and Reactive 2-step hard cap (`execution-event-wait:84` + `goal-review-parser:151-157`) |
| 5 | **`desire-agent` 6-graph lifecycle** | `desire-generator/core.ts` + `desire-planner/core.ts` + `agency/executor.ts` | 6 `desire-*.json` graphs (41 nodes, 85 edges) | `maxLoopIterations: 10` (executor) + unbounded self-chaining across jobs | **8–9** across 4 Coordinator jobs + nested `environment-mode` | Duplicates Active Operator; nests `environment-mode` (Loops 2+3+4) inside a 10-step loop; double-reviews robot outcomes; competes on `local-llm`/`remote-llm` lanes |
| 6 | **`TriggerManager` cron/activity/event + Sleep** | `packages/core/src/queue/trigger-manager.ts` + `sleep-workflow.ts` | All background agent graphs (`organizer`, `curator`, `curiosity`, `reflector`, `daydreamer`, `dreamer`, `mood`, `psychoanalyzer`, `desire-*`) | Wall-clock intervals / 30s activity / 10-msg counter | 1–20+ per agent (`organizer` 20×/batch, `train-of-thought` 2–5×) | Competes on `local-llm` with robot interactivity; 20% `agent_trigger` spawns hidden `train-of-thought` cascades; `sleep-workflow` collides with Desire Agent's async self-chained jobs |

---

### 4.3 Exact Line-Level Pinpointing of the 6 Root-Cause Failure Modes

#### Failure Mode 1: Premature Goal Auto-Completion by a Read-Only Context Node
- **Exact Code:** `packages/core/src/nodes/utility/execution-context.node.ts:254-296`
- **Mechanism:**
  - `execution_context` is invoked 4 times across `environment-mode.json` (`execution`, `remaining-objective`, `conversation-execution`, `continuation-state`).
  - At lines `254-283`, when `inputs.taskResult?.done === true`, it checks:
    - `task.decision.continuationPolicy === 'none'`
    - `task.decision.requiredCompletionBasis === 'action_result'`
    - `task.feedback?.type === 'completed'`
  - When all three hold, `execution_context` **mutates** the durable task record (`objectiveComplete = true`, `context.graphExecution.recordTask(task)`).
  - Because the 0.8B Task Planner defaults to `continuationPolicy: 'none'` and `requiredCompletionBasis: 'action_result'` on single actions, completing Step 1 immediately marks the entire user objective complete, causing `hasActiveTask` to drop to `false` before Goal Review can evaluate whether the real-world objective was actually achieved.

#### Failure Mode 2: `needsGoalReview` Fails on Human Multi-Step Requests
- **Exact Code:** `packages/core/src/nodes/utility/execution-context.node.ts:307`
- **Mechanism:**
  ```ts
  const needsGoalReview = (
    routingAnalysis?.needsGoalReview === true
    || context.autonomy === true
    || Boolean(context.robotOperatorContext?.plannerDecision)
  ) && hasReviewableGoal && !awaitingInput && (!inputs.taskResult || inputs.taskResult.done === true);
  ```
  - Autonomous turns (`context.autonomy === true`) and Robot Operator turns (`plannerDecision`) unconditionally qualify for Goal Review.
  - **Human requests** have `autonomy !== true` and no `plannerDecision`. Therefore, they **only** enter Goal Review if the blind 0.8B `intent-orchestrator` (`routingAnalysis`) pre-flagged `needsGoalReview === true` **before** any camera frame was analyzed or any physical action ran. Any request that turns out to need follow-up after seeing the room (e.g., obstacle blocked path, target not in initial frame, partial turn) silently terminates after Step 1.

#### Failure Mode 3: Reactive Mode Hard-Caps Human Multi-Step Requests at 2 Steps (Newly Discovered)
- **Exact Code:**
  - `packages/core/src/nodes/utility/execution-event-wait.node.ts:53, 79-86`
  - `packages/core/src/nodes/robot-operator/goal-review-parser.node.ts:151-157`
- **Mechanism:**
  1. Suppose Step 1 of a human multi-step request in `reactive` mode *does* reach Goal Review (`hasUserInput === true` because `context.userMessage` is set). Goal Review returns `outcome: 'continue'`. `goal-review-parser.node.ts:157` allows `continuation` (`autonomy: false`).
  2. `execution-event-wait.node.ts:79-86` constructs the child `environment` invocation for Step 2 and explicitly clears the user input fields:
     `userMessage: null, conversationInput: null, userMessageEntry: null` (`line 84`).
  3. Step 2 executes and reaches Goal Review again with `outcome: 'continue'`.
  4. Now `goal-review-parser.node.ts:151` computes:
     `hasUserInput = Boolean((typeof context.userMessage === 'string' && context.userMessage.trim()) || context.userMessageEntry)` -> **`false`**!
  5. At line `157`, `effectiveMode !== 'reactive' || hasUserInput` evaluates to **`false`** (`'reactive' !== 'reactive' || false`), forcing `continuation = null`! (`execution-event-wait.node.ts:53` enforces the identical broken predicate.)
  6. **Result:** Even if Failure Modes 1 and 2 were fixed, a human multi-step request in Reactive mode can **never execute more than 2 steps** (Step 1 + 1 continuation).

#### Failure Mode 4: `graph.resume` 78.7% Queue Churn & Cancellation Storm
- **Exact Code:**
  - Producer bug: `packages/core/src/durable-execution/store.ts:1150` (`deliverActionResult`), `1167, 1170` (`deliverEvent`), `1442` (`deliverWorkResult`) -> unconditionally calls `scheduleResume()` (`lines 1272-1289`).
  - Incomplete coalescer: `store.ts:1292-1309` (`coalescePendingEventResumes`) only coalesces `pending`/`admitted` outbox rows, ignoring an active `running` lease owner.
  - Stale outbox settler: `store.ts:1311-1338` (`settleFinishedDispatches`) marks the outbox `completed` after the live writer advances `lastProcessedSequence`, leaving the already-submitted Coordinator work item stranded behind `isResourceAvailable` (`unified-queue-manager.ts:427`).
  - Downstream debris handlers: `recovery.ts:61-68` cancels stranded work items (`"Resume event already processed by its execution"` — **49/75 = 65.3%**); `execution-engine.ts:685-687` claims and completes others as `{ alreadyCommitted: true }` (**10/75 = 13.3%**), polluting `execution_events` with no-op `resume_result` entries; `execution-context.node.ts:111-140` (`filterExecutionLoopChurn`) then adds a compensating filter to hide those entries from prompts.

#### Failure Mode 5: Active Operator Watcher Storm, 66.7% Controller Failure Rate & Full-Auto Contract Conflict
- **Exact Code:**
  - `brain/agents/active-operator/core.ts:181, 217` (`fs.watch` on `logs/run/` and `logs/run/queue/`)
  - `brain/agents/active-operator/core.ts:95-101` (`inFlightAutonomyDelivery` blocking Full Auto vs. `docs/technical/MAINTAINED_SURFACE.md:267`)
  - `etc/cognitive-graphs/robot-autonomy-controller-mode.json` (`enableThinking: true`) + `packages/core/src/nodes/robot-operator/autonomy-controller-parser.node.ts`
- **Mechanism:**
  - Every `work-items.sqlite` WAL write re-triggers `fs.watch('logs/run/queue')` -> `assess()`.
  - Live `work-items.sqlite` proves **16 of 24 (66.7%)** `workflow.robot-autonomy-controller` runs fail: **6×** llama.cpp HTTP 400 (context/payload error) and **10×** truncated JSON (`Unexpected end of JSON input` / `Unterminated string in JSON at position 20526..34373`).
  - Without failure backoff, each failure writes back to `work-items.sqlite`, immediately firing the watcher again. Meanwhile, `inFlightAutonomyDelivery` blocks Full Auto assessments whenever selected work is active, directly contradicting `MAINTAINED_SURFACE.md:267`.

#### Failure Mode 6: `Desire Agent` Duplicates `Active Operator`
- **Exact Code:**
  - Competing urgency & state: `packages/core/src/agency/desire-strength.ts` vs. `packages/core/src/active-operator/activation.ts`
  - Competing context builders: `packages/core/src/agency/operational-context.ts` vs. `packages/core/src/nodes/robot-operator/context-builder.node.ts`
  - Competing evidence filters: `packages/core/src/agency/operational-context.ts` (`projectDesireExecutionEvidence`) vs. `packages/core/src/nodes/utility/execution-context.node.ts:111-140` (`filterExecutionLoopChurn`)
  - Competing `environment-mode` dispatch: `packages/core/src/nodes/agency/desire-executor.node.ts:283` (`workflow_call` -> `environment` with `autonomy: true, desireStepReview: true`) vs. `packages/core/src/nodes/robot-operator/activation-dispatch.node.ts` (`environment.observation`)
  - Competing Big Brother callers: `desire-executor.node.ts` + `claude-full-task.node.ts` (`escalation-backend.ts` `escalate()`) vs. `big_brother_tool_execution` (`terminal/client.ts`)
  - Self-chaining job storm: `brain/agents/desire-generator/core.ts:1515-1554`, `brain/agents/desire-planner/core.ts:401-431`, `packages/core/src/nodes/agency/desire-executor.node.ts:383-387`
- **Mechanism:** Two independent autonomous planners build separate snapshots of the same robot and user history, score urgency independently, compete on `local-llm`/`remote-llm`, and independently drive `environment-mode.json`—with Desire Agent wrapping the entire `environment-mode` + `robot-active-task-mode` + `robot-goal-review` stack inside an outer 10-iteration loop (`desire-executor.json`) and then running a *second* outcome review (`desire-outcome-reviewer.json`).

---

## 5. Consolidation Roadmap Summary (Input to Synthesis / WS-5)

No production files were changed by this audit. Prioritized structural reductions supported directly by the evidence above:

1. **Fix `store.ts` `scheduleResume()` lease awareness (Immediate — eliminates 78.7% `graph.resume` churn):** Do not enqueue `graph_resume` while a live writer holds the execution lease; delete the compensating `filterExecutionLoopChurn()` band-aid once `alreadyCommitted` no-ops stop.
2. **Fix the 3 multi-step human robot-loop bugs together (Immediate):** Remove task-completion mutation from `execution-context.node.ts:254-296`; make Goal Review eligibility evidence-driven rather than blind 0.8B pre-classification (`execution-context.node.ts:307`); propagate `origin: 'human'` through continuations (`execution-event-wait.node.ts:84` + `goal-review-parser.node.ts:151-157`).
3. **Eliminate $O(N^2)$ durable checkpoint bloat & `system-event.json` overhead:** Stop re-serializing cumulative `nodeEntries` blobs on every superstep; cache compiled `StateGraph` instances; scope `executable-version.ts` hashing; delete `system-event.json` (direct `buffer-admission` write) and offer a non-durable path for batch `organizer` enrichment.
4. **Stop Active Operator watcher self-retriggers & controller JSON truncation:** Remove `fs.watch` on `logs/run/queue/`; resolve the `robot-autonomy-controller` 20–34 KB JSON truncation / HTTP 400 failure loop (66.7% failure rate); reconcile `inFlightAutonomyDelivery` with `MAINTAINED_SURFACE.md:267`.
5. **Consolidate 26 graphs -> ~13–15 graphs & unify duplicated owners:**
   - Merge `agent-mode`, `emulation-mode`, `dual-mode` -> **1 unified chat graph** (removing `operator_eligibility` keyword routing, dead `session_context`/`auth_check` plumbing, `claude_full_task` duplicate Big Brother path, and 8-LLM `quality_scorer` loop).
   - Collapse 6 `desire-*.json` graphs -> **3 graphs** (or route robot desire steps into the single unified reasoning loop owned with Active Operator) and unify `operational-context.ts` with `robot-operator/context-builder.node.ts`.
   - Merge `daydreamer-mode` + `dreamer-mode` -> **1 graph**; merge `audio-organizer` + `organizer-agent` -> **1 graph**; simplify `curiosity-mode` (eliminate 14–19 skipped nodes/run) and `reflector-mode` (drop unused reasoning saver branch); fix `curator/core.ts` hardcoded node-ID mutation.
