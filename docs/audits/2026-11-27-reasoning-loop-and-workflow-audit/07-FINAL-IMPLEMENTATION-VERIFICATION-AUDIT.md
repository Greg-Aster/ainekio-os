# Independent Final Implementation Verification Audit (`IMPL-AUDIT` & `IMPL-AUDIT-R2`)

- **Audit Date:** 2026-11-27
- **Auditors:**
  - **Round 1 (`IMPL-AUDIT`):** Independent Final Implementation Verification Auditor (Gemini 4 Carbon High, `--effort high`) — audited `IMPL-W1A` through `IMPL-W3`, verified core architecture & live `:8080` execution, and issued `FAIL` on two post-cutover cleanup defects (`DEFECT-1`, `DEFECT-2`).
  - **Round 2 (`IMPL-AUDIT-R2`):** Independent Final Implementation Verification Auditor (Gemini 4 Carbon High, `--effort high`) — independently re-verified 100% resolution of `DEFECT-1` and `DEFECT-2` after `IMPL-W4`, re-ran live catalog/graph resolution, workspace typechecks, architecture guardrails, validators, regression suites, and remote-safety scans.
- **Scope Verified:** End-to-end verification of the Ainekio OS (`metahuman`) + Body Control (`Ainekio`) Architecture Simplification & Native Reasoning-Loop Cutover (`IMPL-W1A` through `IMPL-W4`) against Installation Owner Gate Authorizations (`00-MASTER-INTENT-STATUS-PLAN-LEDGER.md` §6), Architecture Blueprint (`05-unified-reasoning-loop-architecture-and-migration-plan.md`), Carbon High Guardrails `D1`–`D5` (`06-FINAL-CARBON-HIGH-VERIFICATION-AUDIT.md`), repository governance (`AGENTS.md`, `docs/robot/ROBOT_BIBLE.md`), automated test suites, and live `http://127.0.0.1:8080` `llama-server` execution.
- **Mode & Remote-Safety Guarantee:** Strictly read-only across all production source files, cognitive graphs, tests, profiles, and `models.ini`. Contains zero API keys, tokens, credentials, session secrets, concrete personal profile identifiers, or private user memory contents.

---

## 1. Overall Implementation Verdict & Executive Summary

### **`OVERALL IMPLEMENTATION VERDICT: PASS`** *(Round 2 Final Re-Verification After `IMPL-W4` Remediated `DEFECT-1` & `DEFECT-2`; All 6 Gates, Guardrails `D1`–`D5`, Canonical Docs, Automated Suites & Live `:8080` Tool Loop Verified Sound)*

Independent adversarial Round 2 re-verification across live TypeScript/Python source, all `23` cognitive graphs on disk, `etc/agents.json`, `etc/services.json`, canonical documentation, live Node runtime probes (`getAgentCatalogSnapshot()`, `loadGraphForMode()`, `ExecutionEngine`), workspace typechecks (`8/8`), architecture guardrails (`0` violations), workspace validators, and automated test suites confirms **100% resolution of both Round 1 defects (`DEFECT-1` and `DEFECT-2`) with zero regressions and zero unapproved Gate-3 restrictions**.

### Round 1 -> Round 2 Remediation Audit Trail

| Defect ID | Round 1 Severity & Finding (`IMPL-AUDIT`) | `IMPL-W4` Remediation Scope | Round 2 Independent Verification Evidence (`IMPL-AUDIT-R2`) | R2 Status |
| :--- | :--- | :--- | :--- | :--- |
| **`DEFECT-1`** | **HIGH (Runtime Crash on Invocation):** `robot-status-mode.json` and `robot-goal-review-mode.json` were deleted under Gate 2 Option B, but remained registered in `etc/agents.json`, `AGENT_CATALOG_DEFINITIONS`, `execution-engine.ts`, and `robot-autonomy-trigger-handler.ts`, throwing `GraphConfigurationError: Workflow not found` when invoked. | Removed `robot-status` and `robot-goal-review` from `etc/agents.json`, `etc/services.json`, `agent-catalog-definitions.ts`, `agent-monitor-descriptors.ts`, `autonomy-task-options.ts`, `activation-dispatch.node.ts`, `execution-engine.ts`, `robot-autonomy-trigger-handler.ts`, `robot-operator.ts`, `brain/agents/active-operator/core.ts`, and `ActiveOperatorDashboard.svelte`; updated 10 affected spec suites. | - Inspected all 11 source/config/UI files directly: `0` runtime/config callers or registrations remain (`git grep` hits exist only in negative regression assertions in `*.spec.ts` and synthetic historical fixture strings).<br/>- Executed live Node check over `AGENT_CATALOG_DEFINITIONS`, `getAgentCatalogSnapshot()` (`25` total, `23` runnable), `ROBOT_AUTONOMY_TASK_OPTIONS`, `ExecutionEngine.getHandlerIds()`, and `loadGraphForMode(...)`: `presentRetiredInDefs = []`, `presentRetiredInSnap = []`, `retiredHandlers = []`, `unresolvableRunnable = []`; `workflow.robot-autonomy-controller` (`6` nodes), `environment` (`13` nodes), all `17` runtime mode keys, and all `23` disk graphs resolve cleanly; `robot-autonomy-trigger-handler.ts:24-32` explicitly rejects unsupported workflow IDs (verified by `robot-autonomy-trigger-yield.spec.ts:59`). | **`PASS` (100% Resolved)** |
| **`DEFECT-2`** | **MEDIUM (Canonical Doc / Contract Drift):** `BODY_CAPABILITIES.md`, `SYSTEM_ARCHITECTURE.md`, `NODE_WORKFLOW_DESIGN.md`, and `MAINTAINED_SURFACE.md` listed draft tool names (`move`, `pose`, `sense`, `speak`, `finish_objective`) and `MAINTAINED_SURFACE.md` retained 4 stale retired-graph claims (`lines 224-226, 264, 267, 285`). | Updated all 4 canonical docs to use the exact 6 Gate-1 tool names and replaced all 4 stale retired-graph / scoring-LLM paragraphs in `MAINTAINED_SURFACE.md`. | - Inspected `docs/robot/BODY_CAPABILITIES.md:105-112`, `docs/robot/SYSTEM_ARCHITECTURE.md:476-515`, `docs/technical/NODE_WORKFLOW_DESIGN.md:144-148`, and `docs/technical/MAINTAINED_SURFACE.md:224-286` against `tool-loop.ts:19-152` and `tool-loop-contract.ts:3-147`.<br/>- Confirmed exact 6-tool parity (`sense_environment`, `move_body` [owning `walk`, `relative_turn`, `approach`, and `stop` with `release_servos`], `control_posture_or_expression` [owning `posture`, `freestyle_gesture`, `face_expression`, capability-gated `head_pan_tilt`], `speak_aloud`, `delegate_operator`, `complete_or_park_objective`), `0` draft tool names across `docs/robot`, `docs/technical`, and `etc/cognitive-graphs/README.md`, and all 4 former stale claims in `MAINTAINED_SURFACE.md` (`lines 224-227, 265, 268, 286`) cleanly replaced. | **`PASS` (100% Resolved)** |
| **Hygiene-1 & 2** | *(Non-blocking)* Residual `Ainekio/tests/__pycache__/test_yolo_backend.cpython-312.pyc`; pre-quantization `base.BF16.gguf` metadata string on `task-distilled-v35b` in local `profiles/<profile>/etc/models.json`. | Deleted `test_yolo_backend.cpython-312.pyc` and synced `llama-cpp-lora.d3ac16cf774b3e9c` metadata to `base.Q8_0.gguf` + verified SHA-256. | Confirmed `exists=False` on both `yolo_backend` `.pyc` paths and verified `baseArtifactPath` basename == `base.Q8_0.gguf` with SHA-256 present. *(Untracked local `etc/.backups/` and `agent-clean.md` remain intentionally untouched per working-tree preservation rules.)* | **Resolved** |

---

## 2. Check 1 — Gate-by-Gate Authorization & Gate-3 Exclusion Audit

### 2.1 Summary Gate Matrix

| Gate | Authorization Status | Audit Result | Key Evidence & Verification Summary |
| :--- | :--- | :--- | :--- |
| **Gate 1** | **AUTHORIZED** | **`PASS`** | Immutable `messages[0]` (`buildToolLoopSystemPrompt` in `tool-loop.ts:188-197`), `"Role: embodied_tool_loop_specialist"` when `promptDistilled === true`, zero timestamps/telemetry in `messages[0]`, `13.1 KB` `locomotion.programSteps` schema dump deleted from `context-builder.node.ts`, exact 6 tools match `tool-loop-contract.ts` and gate `head_pan_tilt` out on `v2-12servo`, factual `readFactualQuietHours()` with zero silent `90s` speech suppression. |
| **Gate 2 (Option B)** | **AUTHORIZED** | **`PASS`** *(R1 `DEFECT-1` remediated in `IMPL-W4`, verified in R2)* | Disk graph count == **`23` exact** (`176` nodes / `321` edges); `environment-mode.json` (`13` nodes), Option B 0-LLM `robot-autonomy-controller-mode.json` (`6` nodes, `0` LLM), unified `dual-mode.json`, `desire` (`6 -> 3`), `dreamer-mode.json`, non-durable `organizer-agent.json` (`durable: false`), all **`16/16`** retired `.json` graphs deleted with **`0` dangling runtime callers, handlers, or catalog registrations**, and all **`17/17`** obsolete `.node.ts`/source files deleted & unregistered. |
| **Gate 3** | **STRICTLY EXCLUDED** | **`PASS` (0 Leaks)** | `environment-mode.json:9` has `maxLoopIterations: 0`; zero `maxSteps` cap in `embodied-tool-dispatch.node.ts` / `embodied-tool-wait.node.ts`; zero 3-strike circuit breaker (factual `duplicate_of_call_id` / `previous_status` / `unchanged_since_frame_id` only); zero 80% `n_ctx` silent intra-goal truncation/compaction (`telemetry` reports honest `promptTokens`, `nCtx`, `contextUtilization`); `evictCompletedGoalImages()` runs strictly on goal-replacing new user turn; `active-operator/core.ts` removed `watchDirectory(getQueueStateDir())` while preserving `inFlightAutonomyDelivery` (`lines 96-99`) and adding zero wall-clock inference timers. |
| **Gate 4** | **AUTHORIZED** | **`PASS`** | `models/llama-cpp/Qwen3.5-0.8B/base.Q8_0.gguf` (`811,843,872 B` / `811.8 MB`) exists alongside preserved `base.BF16.gguf` (`1,516,744,992 B`); `~/.config/llama.cpp/models.ini` configures `[environment-0.8b-base]` -> `base.Q8_0.gguf` (`line 32`) and `[qwen3.5:9b]` -> `ctx-size = 32768` / `fit-ctx = 32768` (`lines 8-10`); `etc/llm-backend.json:6` matches `contextWindow: 32768`. |
| **Gate 5** | **AUTHORIZED** | **`PASS`** | `embodied-enactment-cases.ts:954,965` fixed (`"look around the room and find my keys"` -> `needsGoalReview: true`, `triage.spec.ts` verifies `multi_step_loop` with `0` leakage); `triage-distilled-v36-20261127` (`25.57 MB` F16 GGUF, `99.09%` `325/328` route accuracy, `6/6` canary) and `tool-loop-distilled-0.8b-20261127` (`25.57 MB` F16 GGUF, `99.81%` `516/517` XML/grammar validity, `98.07%` primary tool+args) verified on disk, in `models.ini:35`, and in profile `etc/models.json`. |
| **Gate 6** | **AUTHORIZED** | **`PASS`** | Dead `inspect` and `visualApproach` actions deleted from `Ainekio/Master/gateway/environment_adapter/translation.py` (`-27` lines) and `metahuman` (`task-selection.ts`, `action-parser.node.ts`, `types.ts`, `visual-approach.ts`, deleted `visual-approach.spec.ts`); both `Ainekio/Master/gateway/__pycache__/yolo_backend.cpython-312.pyc` and `Ainekio/tests/__pycache__/test_yolo_backend.cpython-312.pyc` deleted; `dashboard.js:3532` and `BODY_CAPABILITIES.md:126` updated from `YOLOE` to `RT-DETRv2` / `OWLv2`; negative rejection tests verified in `test_environment_command_catalog.py:79-100`. |

---

### 2.2 Detailed Verification of Gate 1 (Prompt & 6 Native Tools)

- **Immutable `messages[0]` System Prompt (`packages/core/src/environment-interface/tool-loop.ts:17, 154-163, 188-197` & `packages/core/src/nodes/environment/context-builder.node.ts:34, 332-396`):**
  - When `promptDistilled === true`, `buildToolLoopSystemPrompt()` (`tool-loop.ts:193`) returns the exact 34-char constant `TOOL_LOOP_SYSTEM_HEADER = 'Role: embodied_tool_loop_specialist'`.
  - When `promptDistilled === false`, `messages[0]` contains only `DEFAULT_TOOL_LOOP_SYSTEM_PROMPT` (or custom node `systemPrompt`) + optional static `personaSummary`. It contains **zero** timestamps, **zero** live `robot-status.json` fields, and **zero** `locomotion.programSteps` JSON schema dumps (`context-builder.node.ts` deleted the `13,118`-char schema-in-prompt block; `includeProgramSteps: false` at `lines 448, 673, 830`).
  - Timestamp is placed at the **final key** of `messages[1]` (`role: "user"`, `tool-loop.ts:357`) so `<tools>` + `messages[0]` remain 100% prefix-identical across turns and goals.
- **Exact 6 Native Tools & `v2-12servo` Capability Gating (`tool-loop.ts:19-182` vs. `brain/training/environment-action-selector/tool-loop-contract.ts:3-148`):**
  - Byte-for-byte structural match across all 6 tool definitions (`sense_environment`, `move_body`, `control_posture_or_expression`, `speak_aloud`, `delegate_operator`, `complete_or_park_objective`), `required` arrays, and `additionalProperties: false`.
  - `buildEmbodiedNativeTools()` (`tool-loop.ts:169-182`) checks `capabilities.actions.includes('look')` and strips `'head_pan_tilt'` from `control_posture_or_expression.parameters.properties.kind.enum` on `v2-12servo` (where `look` is not advertised), backed up by `embodied-tool-dispatch.node.ts:887-901` returning `{ status: 'unsupported_on_body' }` if ever called directly.
- **Factual Quiet-Hours Handling (`tool-loop.ts:210-246`, `context-builder.node.ts:311, 389, 506`):**
  - `readFactualQuietHours()` computes `{ enabled, active, start, end }` from `etc/agents.json` `globalSettings.quietHours` and passes it in `messages[1].quiet_hours` (`tool-loop.ts:354`). The former `isQuietHoursNow()` + `90s` speech-cooldown suppression in `context-builder.node.ts` is completely removed.

---

### 2.3 Detailed Verification of Gate 2 Option B (`39 -> 23` Graphs & Node Removals)

Programmatic inspection of `etc/cognitive-graphs/*.json` confirmed **exactly `23` surviving cognitive graphs totaling `176` nodes and `321` edges** (down from `39` graphs, `355` nodes, `671` edges):

| # | Surviving Cognitive Graph (`etc/cognitive-graphs/`) | Nodes | Edges | `maxLoopIterations` | Loop Back-Edges | Audit Verification Notes |
|---:|---|---:|---:|---:|---|---|
| 1 | `big-brother-tool-mode.json` | 8 | 11 | `0` | — | Kept; delegated CLI tool execution owner |
| 2 | `curator-mode.json` | 5 | 4 | `5` | — | Simplified; runtime params passed via context (`brain/agents/curator/core.ts`) |
| 3 | `curiosity-mode.json` | 16 | 33 | `5` | — | Simplified from `23n / 48e`; unified outward/inner/research modes |
| 4 | `desire-executor.json` | 11 | 15 | `10` | `e-3-desire-prepare-desire` | Absorbed `desire-outcome-reviewer` & `desire-checkin` (`6 -> 3` desire graphs) |
| 5 | `desire-generator.json` | 3 | 4 | `5` | — | Kept/simplified (`3n / 4e`) |
| 6 | `desire-planner.json` | 15 | 36 | `5` | — | Absorbed `desire-reviewer.json` |
| 7 | `dreamer-mode.json` | 8 | 11 | `5` | — | Absorbed `daydreamer-mode.json` (`brain/agents/daydreamer/core.ts` loads `dreamer-mode.json`) |
| 8 | `dual-mode.json` | 19 | 49 | `0` | — | Unified `dual` + `agent` + `emulation` + `response-pipeline` (`graph-streaming.ts:115-119`); 0 keyword routers |
| 9 | `environment-conversation-mode.json` | 6 | 9 | `0` | — | Shared outward delivery subgraph; absorbed `big-brother-response-mode.json` |
| 10 | `environment-mode.json` | 13 | 53 | **`0`** | `e-loop-messages-model`, `e-loop-state-dispatch` | Unified 13-node 2-speed fast-lane + native KV-cached tool loop; absorbed `body-event-trigger-mode` |
| 11 | `environment-training-curator-mode.json` | 3 | 5 | `0` | — | Kept (`3n / 5e`) |
| 12 | `fast-body-event-mode.json` | 8 | 16 | `0` | — | Kept (`8n / 16e` `0.8B` `lightweight` reflex graph) |
| 13 | `mood-review.json` | 4 | 4 | `5` | — | Kept (`4n / 4e`) |
| 14 | `organizer-agent.json` | 3 | 3 | `5` | — | Absorbed `audio-organizer.json`; both `organizer/core.ts:234` & `audio-organizer/core.ts:142` pass **`durable: false`** |
| 15 | `persona-extraction.json` | 2 | 1 | `5` | — | Kept (`2n / 1e`) |
| 16 | `persona-interview-question.json` | 2 | 3 | `5` | — | Kept (`2n / 3e`) |
| 17 | `psychoanalyzer.json` | 2 | 3 | `5` | — | Kept (`2n / 3e`) |
| 18 | `reflector-mode.json` | 9 | 9 | `5` | — | Simplified from `14n / 15e` via `model_router` |
| 19 | `robot-active-task-mode.json` | 2 | 2 | `0` | `local-wait-state-step-state` | Kept (`2n / 2e` physical locomotion/behavior executor) |
| 20 | `robot-autonomy-controller-mode.json` | 6 | 5 | `0` | — | Option B **0-LLM** autonomy trigger (`autonomy-input`, `active-desires`, `task-catalog`, `workflow_call(environment)`, `inner_dialogue_buffer`, `inner_dialogue_saver`) |
| 21 | `robot-wake-up-mode.json` | 12 | 19 | `0` | — | Simplified + restored explicit `memory_capture` node |
| 22 | `system-code-review-mode.json` | 8 | 13 | `0` | — | Kept (`8n / 13e`) |
| 23 | `train-of-thought.json` | 11 | 13 | `5` | `e-route-generate` | Kept (`11n / 13e`) |
| **TOTAL** | **23 Cognitive Graphs** | **176** | **321** | — | **4 cyclic graphs** | **-16 graphs (-41.0%), -179 nodes (-50.4%), -350 edges (-52.2%)** |

- **16 Retired Cognitive Graphs Deletion & Caller Audit (`16 / 16` Clean in Round 2):**
  - All 16 JSON files (`robot-goal-review-mode`, `robot-status-mode`, `body-event-trigger-mode`, `robot-display-feedback-mode`, `robot-buffer-admission`, `robot-speech-mode`, `big-brother-response-mode`, `agent-mode`, `emulation-mode`, `response-pipeline`, `system-event`, `desire-reviewer`, `desire-outcome-reviewer`, `desire-checkin`, `daydreamer-mode`, `audio-organizer`) are **confirmed deleted from disk (`exists=False` for `16/16`)**.
  - **All `16 of 16` have zero dangling runtime callers, handlers, or catalog registrations:** `agent`, `emulation`, and `response-pipeline` resolve to `dual-mode.json` via `MODE_GRAPH_FALLBACKS` (`graph-streaming.ts:115-119`), and following `IMPL-W4`, `robot-status` and `robot-goal-review` are completely removed from `etc/agents.json`, `etc/services.json`, `agent-catalog-definitions.ts`, `agent-monitor-descriptors.ts`, `autonomy-task-options.ts`, `activation-dispatch.node.ts`, `execution-engine.ts:491-494`, `robot-autonomy-trigger-handler.ts:24-32`, `robot-operator.ts:15-22`, `brain/agents/active-operator/core.ts:19`, and `ActiveOperatorDashboard.svelte:9-11`. Live Node execution of `getAgentCatalogSnapshot()`, `ExecutionEngine`, and `loadGraphForMode(...)` confirmed `25` catalog entries (`23` runnable), `0` retired entries/handlers, and `0` unresolvable runnable items.
- **17 Obsolete Node & Source Files Deletion & Registry Audit:**
  - Confirmed `exists=False` on disk and `0` dangling exports across `packages/core/src/nodes/**/index.ts` for all 17 files: `operator-eligibility.node.ts`, `claude-full-task.node.ts`, `persona-llm.node.ts`, `reflector-llm.node.ts`, `task-planner.node.ts`, `goal-review-parser.node.ts`, `autonomy-controller-parser.node.ts`, `action-context-input.node.ts`, `feedback.node.ts`, `map-input.node.ts`, `result-wait.node.ts`, `environment-interface/interpretation.ts`, `desire-safety-reviewer.node.ts`, `audio-memory-saver.node.ts`, `audio-transcript-input.node.ts`, `curiosity-question-generator.node.ts`, and `daydreamer-generator.node.ts`.

---

### 2.4 Adversarial Scan for Unapproved Gate 3 Restrictions (`0` Smuggled Guards Found)

| Unapproved Gate-3 Mechanism | Inspected Files & Lines | Finding |
| :--- | :--- | :--- |
| Artificial `maxSteps` (`12` human / `8` autonomy) turn cap | `etc/cognitive-graphs/environment-mode.json:9`; `embodied-tool-dispatch.node.ts:312-313, 343`; `embodied-tool-wait.node.ts:232-233, 648-679` | **CLEAN (`0` caps):** `environment-mode.json` sets `"maxLoopIterations": 0`. `stepCount` is tracked strictly for telemetry (`embodied-tool-wait.node.ts:635`); `isTerminal` (`line 649`) is `Boolean(terminal) \|\| state.oneShotMode` only. |
| 3-strike identical-failed-tool circuit breaker | `tool-loop.ts:406-425`; `embodied-tool-dispatch.node.ts:566-575`; `embodied-tool-wait.node.ts:560-581` | **CLEAN (Factual metadata only):** `callHistory[canonicalKey]` records `{ callId, status, frameId }` and attaches `{ duplicate_of_call_id, previous_status, unchanged_since_frame_id }` to `role: "tool"` JSON without aborting or forcing failure on strike 3. |
| 80% `n_ctx` intra-goal silent message truncation / rolling summarization | `embodied-tool-wait.node.ts:171-190, 602-618, 627-646`; `tool-loop.ts:367-393` | **CLEAN (Zero silent truncation):** `queryServingContextWindow()` queries `/props` on already-loaded models (never waking unloaded presets) solely to emit honest `{ promptTokens, nCtx, contextUtilization }` telemetry (`lines 634-646`). `evictCompletedGoalImages()` (`line 605`) runs **only** when `goalReplacingSteering.length > 0` starts a new user goal. |
| Active Operator `fs.watch(getQueueStateDir())` removal, `inFlightAutonomyDelivery` preservation, & zero wall-clock inference cutoffs | `brain/agents/active-operator/core.ts:95-107, 147-240` | **CLEAN:** `getQueueStateDir` import and `fs.watch` on `logs/run/queue/` are completely removed; replaced by domain `eventBus` subscription (`lines 218-228`). Existing `inFlightAutonomyDelivery` (`lines 96-99`) is preserved intact, and zero wall-clock inference/execution cutoffs exist. |

---

## 3. Check 2 — Carbon High Guardrails `D1`–`D5` & Phase 1 Core Engine Fixes

| Guardrail / Fix | Status | Verified Implementation (`file:line`) |
| :--- | :--- | :--- |
| **Guardrail D1 & D2:** 2-node `embodied_tool_dispatch -> [tts-out] -> embodied_tool_wait` loop body; outbox commit before `waitForEvent()` `GraphInterrupt`; single-owner visible `tts-out` obeying `assistant-speech-preference.ts` | **`PASS`** | - `environment-mode.json:205-269, 731-846`: Wires `tool-dispatch -> tts-out` (`when: hasSpeech`) and `tool-dispatch -> tool-wait`, with `tts-out -> tool-wait` (`delivery`, `queued`, `itemId`) inside the loop body before `tool-wait -> reasoning-model` (`loop: true`, `when: hasMoreSteps`). Additionally, `graph-executor.ts:628-689, 997-1029` supports `perIteration` leaf nodes (`GraphExecutor` regression test passed).<br/>- `embodied-tool-dispatch.node.ts` never calls `waitForEvent()`, returning normally so `graph-executor.ts:987-993` commits `dispatches` to `execution_outbox` before `embodied-tool-wait.node.ts:375` calls `execution.waitForEvent()`.<br/>- Zero hidden TTS calls in `embodied-tool-dispatch.node.ts:577-598`; `tts.node.ts:47-141` enforces `getSpeechOutputSettings()` (`'off' \| 'browser' \| 'body-control'` from `assistant-speech-preference.ts:23-38`); `environment-conversation` child call sets `environmentConversationSpeak: false` (`embodied-tool-wait.node.ts:775`) so replies never double-speak, and disconnecting `tts-out` silences 100% of speech. |
| **Guardrail D3:** Additive `user_steering` injected as `live_user_steering` inside `role: "tool"` JSON (`ns.last_query_index` preserved) | **`PASS`** | `embodied-tool-wait.node.ts:40-58, 551-618`: Partitions `steeringNotices` by `replaceGoal`. Additive steering (`!replaceGoal`) is embedded as `live_user_steering: [{ speaker, text, timestamp }]` inside the step's final `role: "tool"` JSON (`lines 565-573`), keeping Qwen3.5's `ns.last_query_index === 1` and preserving active `<think>` traces + KV/vision cache. Goal-replacing steering (`replaceGoal === true`) evicts prior base64 images and appends a new `role: "user"` turn (`lines 604-618`). |
| **Guardrail D4:** Non-reentrant `local-llm` Coordinator lock usage | **`PASS`** | `embodied-tool-dispatch.node.ts:692-783, 836-840, 974-978, 1020-1024, 1124-1183, 1223-1292`: Never synchronously awaits `submitCoordinatorWork({ resource: 'local-llm' })` in-process; all Coordinator work uses durable outbox `dispatch()` + `embodied_tool_wait` suspension (releasing the worker lease) or `executionScope: 'independent'`. |
| **Guardrail D5:** `admitDurableChildDispatch` in `robot-speech.ts` cleanly replacing `robot-speech-mode.json` | **`PASS`** | `packages/core/src/durable-execution/runtime.ts:46-91` implements atomic `admitDurableChildDispatch()`; `packages/core/src/tts/robot-speech.ts:157-202` (`runRobotSpeechWork`) streams Kokoro chunks directly through `admitDurableChildDispatch` + `prepareEnvironmentCommand({ type: 'speak' })` with zero `loadGraphForMode('robot-speech')` calls; `tts.node.ts:88-98` dispatches `tts.robot-speech` directly. |
| **Phase 1 — `providers/llama-cpp.ts`:** `tool_calls` empty `content`, `/lora-adapters` TTL cache, `/v1/models` case-insensitive alias cache | **`PASS`** | `packages/core/src/providers/llama-cpp.ts:16-55` (`adapterCache` & `verifiedAliasCache` with `5 min` TTL + error invalidation), `290-320` (cached `/lora-adapters`), `328-356` (`tools`, `tool_choice`, `parallel_tool_calls`, `cache_prompt`, mutual exclusion with `response_format`), `364-368` (accepts empty `content` when `toolCalls.length > 0`), `369-390` (case-insensitive cached alias check for `qwen3.5:9b` vs `qwen3.5:9B`), `395-405` (`timings`, `finishReason`, `thinking`, `toolCalls`). |
| **Phase 1 — `model-router.ts`:** `!hasToolCalls` guard & `cached` from `cacheN` | **`PASS`** | `packages/core/src/model-router.ts:132-139` (`!hasToolCalls` prevents fabricating `'[Response incomplete - thinking exceeded token limit]'` on tool-call turns) and `line 290` (`const cached = Boolean((providerResponse.timings?.cacheN ?? 0) > 0)`). |
| **Phase 1 — `durable-execution/store.ts`:** `scheduleResume` active-lease guard + chunked $O(N)$ `stageDocument` | **`PASS`** | `packages/core/src/durable-execution/store.ts:1302-1367` (`isRunningWithActiveLease()` defers `scheduleResume()` via `deferred_resume_sequence` / `flushDeferredResume()`, eliminating `78.7%` `graph.resume` churn) and `lines 1567-1661` (`stageDocument()` content-addresses elements `> 512 B` and chunks growing arrays into fixed `ARRAY_CHUNK_SIZE` SHA-256 blocks for $O(N)$ checkpoint growth). |
| **Phase 1 — `graph-executor.ts`:** `NodeEntriesDelta` + `StateGraph` topology cache + `durable: false` | **`PASS`** | `packages/core/src/graph-executor.ts:701-735, 844-851` (`NodeEntriesDelta` incremental reducer), `sharedDelegatingCheckpointer` + cached compiled `StateGraph` topologies, robot `display-feedback.js` leak removed, and `graph-runtime.ts` supports `durable: false`. |
| **Phase 1 — `queue-persister.ts`:** Indexed SQLite `handler`, `state`, `created_at` columns | **`PASS`** | `packages/core/src/queue/queue-persister.ts:56-84, 112-125`: Adds & backfills `handler`, `state`, `created_at` columns on `work_items` with `idx_work_items_handler_state`, `idx_work_items_state_created`, and `idx_work_items_created_at`. |

---

## 4. Check 3 — Independent Automated Suites, Live `:8080` Probes & Parity Scans

### 4.1 Automated Verification Commands Executed Independently (Round 1 & Round 2 Re-Verification)

| # | Command Executed | Round | Exit Code | Pass / Fail Count | Notes |
|---:|---|:---:|---:|---|---|
| 1 | `ls -1 etc/cognitive-graphs/*.json \| wc -l` + live Node `getAgentCatalogSnapshot()` / `loadGraphForMode(...)` / `ExecutionEngine` check | **R2** | **`0`** | **`23` graphs; `25` catalog (`23` runnable, `0` unresolvable)** | `0` retired `robot-status` or `robot-goal-review` entries/handlers; all `17` runtime mode keys & all `23` disk graphs load cleanly. |
| 2 | `pnpm typecheck` (`core`, `brain`, `cli`, `agent-runtime`, `scripts`, `tests`, `mobile`, `site`) | **R1 + R2** | **`0`** | **`8 / 8` workspaces (`0` errors)** | `astro check`: `0` errors (`120` files); `svelte-check`: `0` errors (`529` CSS `@apply` warnings). |
| 3 | `./bin/audit check` | **R1 + R2** | **`0`** | **`0` violations** | Tracked maintained surface checked; `0` architecture guardrail violations. |
| 4a | `pnpm validate:agent-monitor` | **R2** | **`0`** | **`75 / 75` checks + `15 / 15` tests (`0` fail)** | Includes `agent-catalog.spec.ts`, `agent-catalog-api.spec.ts`, and `agent-catalog-ui-architecture.spec.ts`. |
| 4b | `pnpm validate:graphs` | **R1 + R2** | **`0`** | **`23 / 23` valid (`0` invalid)** | Every surviving graph in `etc/cognitive-graphs/` validated cleanly. |
| 4c | `pnpm validate:node-defaults` | **R1 + R2** | **`0`** | **PASS** | `Node defaults validation passed`. |
| 4d | `pnpm validate:tts-node-ownership` | **R1 + R2** | **`0`** | **PASS (`5` script suites + `16/16` `node:test`)** | `tts-node-ownership`, `useTTS`, `useTTS-streaming`, `useTTS-preparation`, `event-source-lifecycle` (`16/16`), `useMicrophone` all passed. |
| 4e | `pnpm validate:tts-delivery-queue` & `pnpm validate:environment-action-selector` | **R1** | **`0`** | **`9 / 9` + `84 / 84` pass (`0` fail)** | Delivery queue + `triage.spec.ts` & `tool-loop.spec.ts` (`0` split leakage, 6-tool contract). |
| 5a | `pnpm test:dual-graph` | **R1 + R2** | **`0`** | **PASS** | `Dual-mode graph contract validation passed`. |
| 5b | `pnpm test:environment-graph` | **R1 + R2** | **`0`** | **`157 / 157` pass (`0` fail)** | Covers 13-node `environment-mode.json`, 1-shot fast lane, multi-step tool loop, `live_user_steering`, TTS routing, wake-up, and fast-body-event. |
| 5c | `pnpm test:model-defaults` | **R1 + R2** | **`0`** | **`81 / 81` pass + `model-defaults.spec.ts` PASS** | Includes native `toolCalls`/`thinking`/`finishReason`/`timings` router & `llama-cpp.spec.ts` tests. |
| 6a | Focused R2 required suites (`robot-operator.spec.ts`, `autonomy-workflow.spec.ts`, `workflows.spec.ts`, `goal-continuation.spec.ts`, `brain/agents/active-operator/index.spec.ts`) | **R2** | **`0`** | **`47 / 47` pass (`0` fail)** | Verifies retired workflow rejection/absence, Option B 0-LLM autonomy ticks, durable mid-loop resume, and event-driven Active Operator. |
| 6b | Additional `IMPL-W4`-affected suites (`boredom-autonomy.spec.ts`, `active-operator/agent.spec.ts`, `active-operator/activation.spec.ts`, `trigger-manager.spec.ts`, `robot-autonomy-trigger-yield.spec.ts`, `agent-catalog.spec.ts`, `trigger-manager-catalog.spec.ts`) | **R2** | **`0`** | **`36 / 36` `node:test` + `2` standalone specs pass (`0` fail)** | Confirms `workflow.robot-status` & `workflow.robot-goal-review` rejection and `11` finite triggers. |
| 6c | Focused R1 durable-execution & Body Control suites (`store.spec.ts`, `graph-executor.spec.ts`, `queue-persister.spec.ts`, `active-task.spec.ts`, `diagnostics.spec.ts`, `locomotion-goal.spec.ts`, `Ainekio` `test_environment_command_catalog.py`) | **R1** | **`0`** | **`146 / 146` + `3 / 3` pass (`0` fail)** | 45-node $O(N)$ checkpointing, Guardrail D1, `work-items.sqlite` migration, and dead `inspect`/`visualApproach` rejection. |

---

### 4.2 Live `http://127.0.0.1:8080` Non-Destructive End-to-End Probe Results

Executed directly against the live shared `llama-server` router on `http://127.0.0.1:8080` (`GET /health` -> `{"status":"ok"}`, `/lora-adapters?model=environment-0.8b-base` confirming all 4 `:0`-scaled F16 LoRAs loaded on `base.Q8_0.gguf`, and `/props?model=qwen3.5:9b` confirming `n_ctx = 32768`):

| Live Probe / Model & Adapter | Turn | Emitted Output / Tool Call | `cache_n` | `prompt_n` | KV Prefix Reuse | `prompt_ms` | `predicted_n` (`predicted_ms`) | Total Wall Latency |
| :--- | :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: |
| **Probe 1:** `environment-0.8b-base` + `triage-distilled-v36` (`id=0, scale=1.0`, `enable_thinking=false`) | 1-Shot (`"Find my keys"`) | `{"route":"multi_step_loop","needsMemory":false,"needsToolUse":false}` | `0` | `27` | — | `195.1 ms` | `19` (`108.0 ms`) | **`312.6 ms`** *(incl. cold worker wake)* |
| **Probe 2:** `environment-0.8b-base` + `tool-loop-distilled-0.8b` (`id=3, scale=1.0`, `enable_thinking=true`) | Turn 1 (`"Find my keys"`) | `<think>Begin searching for keys...</think>` -> `sense_environment({"capture_photo":true,"owlv2_queries":["keys","keypad"],"curiosity_sectors":true})` | `0` | `1,271` | `0.0%` (cold) | `182.1 ms` | `79` (`472.5 ms`) | **`712.0 ms`** |
| **Probe 2:** `environment-0.8b-base` + `tool-loop-distilled-0.8b` (`id=3, scale=1.0`, `enable_thinking=true`) | Turn 2 (+ verbatim `assistant` + `role:"tool"` 0-hit delta) | `<think>No keys in sector 0. Turn +90 degrees to check sector 1.</think>` -> `move_body({"mode":"relative_turn","degrees":90})` | **`1,267`** | **`180`** | **`99.69%` of Turn 1 prefix** (`87.56%` of `1,447` total; `1267/180` `cache_n/prompt_n`) | **`97.9 ms`** | `62` (`384.8 ms`) | **`505.5 ms`** |
| **Probe 3:** `qwen3.5:9b` (`Qwen3.5-9B-Q4_K_M.gguf`, `n_ctx = 32768`, `enable_thinking=true`) | Turn 1 (`"Find my keys"`) | `<think>The user is asking me to find their keys...</think>` -> `sense_environment({"capture_photo":true,"owlv2_queries":["keys"]})` | `0` | `1,473` | `0.0%` (cold) | `379.8 ms` | `242` (`4,137.1 ms`) | **`8,732.4 ms`** *(incl. 5.46 GiB demand-load; `4,516.9 ms` compute)* |
| **Probe 3:** `qwen3.5:9b` (`Qwen3.5-9B-Q4_K_M.gguf`, `n_ctx = 32768`, `enable_thinking=true`) | Turn 2 (+ verbatim `assistant` + `role:"tool"` 0-hit delta) | `<think>The initial photo was taken and OWLv2 search ran for "keys", but no detections were found...</think>` -> `move_body({"mode":"relative_turn","degrees":45})` | **`1,469`** | **`343`** | **`99.73%` of Turn 1 prefix** (`81.07%` of `1,812` total; `1469/343` `cache_n/prompt_n`) | **`164.1 ms`** (`2.31×` faster) | `176` (`2,867.2 ms`) | **`3,052.2 ms`** |

- **Measured Live Resident VRAM (`nvidia-smi` with both workers loaded concurrently):**
  - `environment-0.8b-base` (`base.Q8_0.gguf` + 4 `:0` F16 LoRAs @ `8K` ctx): **`1,250 MiB`** (`1.22 GiB`)
  - `qwen3.5:9B` (`Q4_K_M` @ **`32,768` ctx**): **`5,464 MiB`** (`5.34 GiB`)
  - **Combined `llama-server` Footprint:** **`6,714 MiB` (`6.56 GiB`)** on RTX 4080 (`16,376 MiB`), leaving `~4.5 GiB` free even alongside an active `3,281 MiB` Blender session.

---

### 4.3 Canonical Documentation Parity & Remote-Safety Secret Audit

| Document | Parity Verdict | Findings |
| :--- | :--- | :--- |
| `docs/robot/ROBOT_BIBLE.md` | **`PASS`** | Accurately reflects single `robot-status-out` writer in 13-node `environment-mode.json`, Option B 0-LLM `robot-autonomy-controller-mode.json`, and 3-part Freestyle / 50 Hz `NeuralPose` / `jam_enabled` separation (`lines 81-87, 130-145`). |
| `docs/robot/MODELS_AND_LEARNING.md` | **`PASS`** | Accurately documents `:8080` `qwen3.5:9b` (`ctx-size = 32768`) + `environment-0.8b-base` (`base.Q8_0.gguf`, `811.8 MB`) + all 4 `:0` LoRAs (`triage-distilled-v36`, `task-distilled-v35b`, `freestyle`, `tool-loop-distilled-0.8b-v1`) (`lines 27-34`). |
| `etc/cognitive-graphs/README.md` | **`PASS`** | Accurately documents the `23` built-in graphs, unified `dual-mode.json`, 13-node `environment-mode.json`, Option B 0-LLM `robot-autonomy-controller-mode.json`, unified `curiosity-mode.json`, and `buffer-admission.ts`. |
| `docs/robot/BODY_CAPABILITIES.md` | **`PASS`** *(R1 `DEFECT-2` remediated in `IMPL-W4`, verified in R2)* | `YOLOE -> RT-DETRv2 + OWLv2` (`line 126`), `tts.robot-speech` (`line 134`), and `lines 105-112` accurately document all 6 native tools (`sense_environment`, `move_body` [including `stop` with `release_servos: true` -> `detach: true`], `control_posture_or_expression` [including `v2-12servo` capability gating of `head_pan_tilt`], `speak_aloud`, `delegate_operator`, `complete_or_park_objective`). |
| `docs/robot/SYSTEM_ARCHITECTURE.md` | **`PASS`** *(R1 `DEFECT-2` remediated in `IMPL-W4`, verified in R2)* | Diagrams, `:8080` `Q8_0` / `32K` hosting (`lines 288-305, 420-424`), and `lines 476-515` accurately trace the 6 exact Gate-1 tools, `move_body` locomotion/`stop` ownership, `control_posture_or_expression` Freestyle routing, `complete_or_park_objective` terminal commitment (replacing `robot-goal-review-mode.json`), and `robot-status-out` projection (replacing `robot-status-mode.json`). |
| `docs/technical/NODE_WORKFLOW_DESIGN.md` | **`PASS`** *(R1 `DEFECT-2` remediated in `IMPL-W4`, verified in R2)* | Orange `#fb923c` `embodied_tool_dispatch` + `embodied_tool_wait` section (`lines 126-148`) lists the exact 6-tool contract and `complete_or_park_objective` loop termination with zero hardcoded step caps or wall-clock cutoffs. |
| `docs/technical/MAINTAINED_SURFACE.md` | **`PASS`** *(R1 `DEFECT-2` remediated in `IMPL-W4`, verified in R2)* | `lines 224-227`, `265`, `268`, `273-274`, and `286` accurately reflect retired `robot-status-mode.json` / `workflow.robot-status`, retired `robot-goal-review-mode.json`, Option B zero-LLM `robot-autonomy-controller-mode.json`, retired Boredom/visual-planner branches, and the exact 6 native tool names. |
| **Remote-Safety Secret Scan (`metahuman` + `Ainekio` + `07`)** | **`PASS` (`0` leaks)** | Automated regex scan across all `380` (`metahuman`) + `3` (`Ainekio`) modified/untracked non-profile text files and `git diff --check` (`exit 0` in both repos) found **`0` real secrets, API keys, private keys, or live tokens** (sole regex matches were synthetic `mh_session` test strings in `*.spec.*` fixtures). |

---

## 5. Net LoC, File & Graph Reduction Statistics (`git diff --stat`)

| Metric / Surface | Before Cutover | After `IMPL-W4` Remediation (Verified R2) | Net Change |
| :--- | ---: | ---: | :--- |
| **Cognitive Workflow Graphs (`etc/cognitive-graphs/*.json`)** | `39` files | **`23` files** | **`-16` graphs (`-41.0%`)** |
| **Total Cognitive Graph Nodes / Edges** | `355` nodes / `671` edges | **`176` nodes / `321` edges** | **`-179` nodes (`-50.4%`) / `-350` edges (`-52.2%`)** |
| **`environment-mode.json` Size** | `43` nodes / `166` edges | **`13` nodes / `53` edges** | **`-30` nodes (`-69.8%`) / `-113` edges (`-68.1%`)** |
| **`robot-autonomy-controller-mode.json` Size** | `26` nodes / `62` edges (`2× 9B` LLM) | **`6` nodes / `5` edges (`0` LLM)** | **`-20` nodes (`-76.9%`) / `-57` edges (`-91.9%`) / `-2` `9B` calls** |
| **Obsolete `.node.ts` & Graph-Surgery Files** | `17` files present | **`0` present (`+2` new loop nodes + `tool-loop.ts`)** | **`-15` net node/module files** |
| **`etc/cognitive-graphs/` Tracked `git diff --shortstat`** | — | `29 files changed, +1,850 / -8,214` | **`-6,364` net graph JSON lines** |
| **`metahuman` Full Working-Tree Tracked `git diff --shortstat`** | — | `392 files changed, +19,442 / -22,897` *(isolated R1 cutover baseline: `310 files, +11,586 / -20,435 = -8,849`)* | **`-3,455` net tracked LoC** across entire working tree *(incl. concurrent UI/mobile work; `-6,402` net in `etc/`)* |
| **`metahuman` Untracked Gate-1/5 Code, Tests & Corpus (`14` files)** | — | `+2,619` prod `tool-loop`/nodes + `+5,461` training/eval/tests/JSONL (`+8,080` total; `+6,944` excl. JSONL) | Net tracked + prod code remains net-negative (**`-836` LoC** incl. new loop nodes, `-6,230` on isolated cutover scope) |
| **`Ainekio` Tracked `git diff --shortstat`** | — | `6 files changed, +19 / -28` | **`-9` net tracked LoC** (`-27` dead `inspect`/`visualApproach` lines in `translation.py`, `+18` rejection test lines) |

---

## 6. Round 2 Sign-Off Summary

1. **`DEFECT-1` — CLOSED (`PASS`):** Zero dangling `robot-status` or `robot-goal-review` entries, handlers, config keys, or UI labels remain in runtime code, `etc/agents.json`, `etc/services.json`, `AGENT_CATALOG_DEFINITIONS`, `ROBOT_AUTONOMY_TASK_OPTIONS`, or `ExecutionEngine`; verified via static grep, live Node catalog/graph-loader execution, and `47/47` + `36/36` focused regression tests.
2. **`DEFECT-2` — CLOSED (`PASS`):** All four canonical architecture and contract documents (`BODY_CAPABILITIES.md`, `SYSTEM_ARCHITECTURE.md`, `NODE_WORKFLOW_DESIGN.md`, `MAINTAINED_SURFACE.md`) match `tool-loop.ts` and `tool-loop-contract.ts` across all 6 Gate-1 native tool names and reflect all Gate-2 retired-graph ownership boundaries.
3. **Final Implementation Sign-Off:** **`OVERALL IMPLEMENTATION VERDICT: PASS`**.
