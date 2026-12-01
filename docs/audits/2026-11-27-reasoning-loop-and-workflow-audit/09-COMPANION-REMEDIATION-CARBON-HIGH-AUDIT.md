# 09 — Independent Companion Remediation & Living-Architecture Verification Audit (`REM-AUDIT`, `REM-AUDIT-R2` & `REM-AUDIT-R3`)

- **Audit Date:** 2026-11-28
- **Auditor:** Independent Final Verification Auditor (Gemini 4 Carbon High, `--effort high`)
- **Scope Verified:** Companion incident remediation (`REM-W1` through `REM-W6`) and living-architecture hardening across Ainekio OS (`metahuman`), Body Control (`Ainekio`), and host `llama.cpp` router preset (`~/.config/llama.cpp/models.ini`), audited across Round 1 (`REM-AUDIT`), Round 2 (`REM-AUDIT-R2`), and Round 3 (`REM-AUDIT-R3`) directly against disk source, live `http://127.0.0.1:8080` `llama-server` endpoints, automated test suites, and `./bin/audit check`.
- **Mode & Remote-Safety Guarantee:** Strictly read-only across all production source files, cognitive graphs, tests, profiles, `qualification-lock.json`, and `models.ini`. Contains zero API keys, tokens, personal home-directory paths, SSH/Cloudflare endpoints, or private profile contents.

---

## 1. Overall Audit Verdict & Executive Summary

### **`OVERALL REMEDIATION VERDICT: PASS`** *(Round 3 Final Re-Verification After `REM-W6` Resolved `DEFECT-3` & `DEFECT-4`; All `REM` Defects `1`–`4` & `HYGIENE-1` 100% Closed, `0` Remaining `REM` Regressions)*

Round 3 final independent re-verification confirms that **`REM-W6` surgically resolved both `.spec.ts`-only Wave-2A leftovers (`DEFECT-3` in `packages/core/src/robot-status.spec.ts:964-965` and `DEFECT-4` in `packages/core/src/durable-execution/workflows.spec.ts:312-401`) without altering any production file, cognitive graph, `apps/site/dist` bundle, or locked qualification file**, closing the final items from Round 2 alongside `REM-W5`'s earlier closure of `DEFECT-1`, `DEFECT-2`, and `HYGIENE-1`.

Across Rounds 1–3, **100% of Companion Incident `08` remediation runtime paths, cognitive graphs, canonical docs, living-architecture guardrails, locked golden qualifications, workspace typechecks, compiled `apps/site/dist` bundles, and `REM`-scope test suites pass with `0` defects**: `robot-status.spec.ts` (`32/32`), `durable-execution/workflows.spec.ts` (`9/9`), all `50/50` non-baseline spec files in `pnpm test:durable-execution` (`487/487` tests passing, `0` `REM` failures; `6` pre-`REM` baseline subtest failures across `5` pre-`REM` files remain explicitly separated per `AGENTS.md` without scope expansion), `pnpm test:environment-graph` (`161/161`), `pnpm test:qualification` (`4/4` with intact SHA-256 lock `1c862efd...2fc9`), `./bin/audit check` (`0` violations), `check-architecture.ts --strict` (`0` violations), `pnpm typecheck:core` & `pnpm typecheck:tests` (`0` errors; `8/8` full workspace `typecheck` verified in Round 2 with zero production changes since), `Ainekio` `OrphanContinuousLocomotionLeaseTests` (`3/3`), live `:8080` `/health` (`{"status":"ok"}`), and `0` path/secret leaks across `00-*.md`..`09-*.md` and all canonical docs.

Direct code inspection, live `:8080` LoRA switching probes, and automated test execution confirm that **every root-cause runtime remediation from Incident `08` is genuinely implemented and working**:
1. **Autonomy Modes & Semi-Auto Boot Safety:** `brain/agents/active-operator/core.ts` and `packages/core/src/active-operator/activation.ts` no longer trigger immediate `Semi-Auto` assessments on `body_connected` / `body_reconnected` / `body_disconnected` or cold-boot buffer notifications (`lastAdmittedAt === undefined`). `etc/cognitive-graphs/robot-autonomy-controller-mode.json` is restored as a clean 14-node single-LLM activation-assessment graph resetting triggered `100%` Semi items to `0%` and selecting highest-positive operations in Full Auto (`selectActivatedOperations`).
2. **Dynamic `Qwen3.5-9B` & `0.8B` GGUF LoRAs Live on `:8080`:** Live HTTP probes against `http://127.0.0.1:8080` verified `/health` (`{"status":"ok"}`), two preloaded `qwen3.5:9b` GGUF LoRAs at `scale: 0.0`, four preloaded `environment-0.8b-base` GGUF LoRAs at `scale: 0.0`, restored `llama-cpp-lora.24c5af08d4c402b0` (`roles: ["autonomy", "persona"]`, `capabilities: ["text", "image"]`) mapped to `environment.autonomy`, `loop-context-init.modelRole` -> `reasoning-model.role` wiring, and live 1-turn `qwen3.5:9b` inference switching cleanly between `scale: 1.0` and `scale: 0.0` with zero errors and zero global scale mutation.
3. **Inner Dialogue Continuity & Two-Node `TTS Output` Chain:** Unified 16-node `etc/cognitive-graphs/environment-mode.json` enables `includeInnerDialogue: true`, injects `recent_inner_dialogue` into `messages[1]`, wires `tool-dispatch` -> `inner-dialogue-out` (`inner_dialogue_buffer`) -> `inner-dialogue-saver` (`inner_dialogue_saver`) and `inner-dialogue-out.passthrough` -> `tts-thinking-out` (`Speak Thoughts Aloud (Dev)`, `defaultMode: "inner"`) alongside `tts-out` (`Conversation TTS Output`, `defaultMode: "conversation"`) before `tool-wait` suspends, and suppresses competing `innerSpeechText` when `hasConversationSpeech` is true so outward replies are never cancelled by same-step speech supersession.
4. **Locomotion Dead-Loop Removal, IMU Throttling, `-> Reactive` Cancel & `8.0 s` Orphan Walk Lease:** `embodied-tool-dispatch.node.ts` returns `target_not_visible` immediately on absent `approach` targets (zero fabricated `kind: 'visual'` dead loops) while preserving unrestricted `walk` / `relative_turn` wandering; `active-task.node.ts` rejects bare `action` + `visual` locomotion goals; `store.ts` throttles sub-threshold 10 Hz IMU jitter; `ModeController.applyMode('reactive')` cancels active autonomous executions and leased `environment_command` work while preserving human Reactive commands; `environment-bridge` cancels active continuous walks on `SIGINT`/`SIGTERM`; and Body Control `server.py` enforces the `8.0 s` orphan continuous-locomotion lease (`3/3` pytest cases pass).
5. **Living-Architecture Guardrails, Locked Qualification & Build:** `./bin/audit check` (`0` violations), `check-architecture.ts --strict` (`0` violations), `check-architecture.spec.ts` (`4/4` pass), Locked Golden Qualification (`4/4` pass, SHA-256 lock `1c862efd...2fc9` 100% intact), `buffer-ownership.spec.ts` (pass), `tts-node-ownership.spec.ts` (pass), `pnpm test:environment-graph` (`161/161` pass), `pnpm typecheck` (`8/8` workspaces, `0` errors), and `apps/site` release build (`apps/site/dist -> build/releases/03ceb8fc-a960-40f4-8936-5ad42578cefc`, `MH_TEST_SITE_BUILD` `4/4` pass) all pass.

All defects uncovered across Round 1 (`REM-AUDIT`) and Round 2 (`REM-AUDIT-R2`) are **100% resolved and independently verified closed**:

| ID | Final Status | Exact Defect & Impact | Verified Resolution (`REM-W5` & `REM-W6`) |
| :--- | :--- | :--- | :--- |
| **`DEFECT-1`** | **`RESOLVED` (R2)** | In `packages/core/src/nodes/robot-operator/result-contract.spec.ts:18, 37`: hardcoded `15` nodes and `2` `tts` nodes (`AssertionError: 16 !== 15` after `inner-dialogue-saver` was added, and blocked optional `tts-thinking-out` removal). | `result-contract.spec.ts:18-41` checks `const ttsThinkingOut = graph.nodes.find((node: any) => node.id === 'tts-thinking-out')`, asserts `graph.nodes.length === (ttsThinkingOut ? 16 : 15)`, includes `'inner_dialogue_saver'`, and asserts `ttsNodes.length === (ttsThinkingOut ? 2 : 1)`. Combined `208`-test suite passes **`208/208`**. |
| **`DEFECT-2`** | **`RESOLVED` (R2)** | 1. `COMPANION_BEHAVIOR.md:244` claimed Semi levels were never reset despite `autonomy-controller-parser.node.ts` resetting triggered `100%` items to `0%`.<br/>2. `agent-catalog-definitions.ts:201, 205` and `etc/agents.json:145` retained stale `Zero-LLM` / `usesLLM: false` Option-B metadata.<br/>3. `active-operator/core.ts:213-220` triggered `20 s`-debounced Semi assessments on `conversation`/`inner` buffer writes despite `COMPANION_BEHAVIOR.md:183` stating `"conversation does not reset the timer"`. | 1. `COMPANION_BEHAVIOR.md:246` states non-triggered levels carry across assessments while operations reaching `100%` in Semi-Auto reset to `0%` for the next cycle.<br/>2. `agent-catalog-definitions.ts:201, 205`, `agent-monitor-descriptors.ts:333`, and `etc/agents.json:130, 138, 145` restore `usesLLM: true` and single-LLM assessment descriptions (recompiled into `apps/site/dist`).<br/>3. `brain/agents/active-operator/core.ts:211-214` restricts `bufferNotificationsDir` wakes strictly to `full` mode (`if (getOperatorMode() !== 'full') return`). |
| **`HYGIENE-1`** | **`RESOLVED` (R2)** | Personal workspace path prefixes appeared on 1 line of `05-unified-reasoning-loop-architecture-and-migration-plan.md:6` and 4 lines of `06-FINAL-CARBON-HIGH-VERIFICATION-AUDIT.md:141, 143-145`. | Sanitized to `<workspace>/metahuman` and `<workspace>/Ainekio`; recursive grep across `00-*.md`..`09-*.md` and all canonical docs returns **`0` leaks**. |
| **`DEFECT-3`** | **`RESOLVED` (R3)** | `packages/core/src/robot-status.spec.ts:964` hardcoded `envGraph.nodes.filter(n => n.data?.nodeType === 'tts').length === 1` (`AssertionError: 2 !== 1`). | `robot-status.spec.ts:964-965` (`REM-W6`) checks `ttsThinkingOut ? 2 : 1`; `robot-status.spec.ts` passes **`32/32`** (and simulated `tts-thinking-out` removal passes). |
| **`DEFECT-4`** | **`RESOLVED` (R3)** | `packages/core/src/durable-execution/workflows.spec.ts:312-356` tested superseded Wave-2A `Option B` zero-LLM `robot-autonomy-controller` pass-through (`NodeInputValidationError: Activation assessment is not JSON`). | `workflows.spec.ts:312-401` (`REM-W6`) exercises 1-LLM `robot-autonomy-controller` JSON activation assessment -> independent `environment.observation` Coordinator work -> `fast-triage` skip -> `sense_environment` -> cross-process restart resume -> `complete_or_park_objective`; `workflows.spec.ts` passes **`9/9`**. |

---

## 2. Detailed Checklist Verification Evidence

### Item 1 — Autonomy Modes & Boot Behavior (`Reactive` / `Semi-Auto` / `Full Auto`)

- **Cold-Boot & Body Connection Guards (`brain/agents/active-operator/core.ts` & `packages/core/src/active-operator/activation.ts`) — `PASS`:**
  - `core.ts:29, 35`: Initializes `semiAssessmentSince = Date.now()` and `lastBodyConnected = undefined`. On initial `assess()` in `Semi-Auto`, `waitForSemiAssessment()` (`core.ts:59-71, 111, 116`) schedules `assessmentTimer` for `semiAssessmentMinutes * 60_000` (default `5` min) and returns `true` without admitting work.
  - `activation.ts:148-151`: `detectEnvironmentalConditionTrigger()` explicitly returns `null` whenever `previous.connected !== current.connected` (`body_connected` / `body_reconnected` / `body_disconnected` transitions never fire an immediate Semi assessment).
  - `core.ts:184-210`: `environment-bridge-state.json` watcher ignores cold-start `lastBodyConnected === undefined -> true` (`line 190`), uses `baselineMs = lastAdmittedAt ? Date.parse(lastAdmittedAt) : semiAssessmentSince` (`lines 193-195`), and returns early in `Semi-Auto` when `!condition` (`line 206`).
  - `core.ts:211-222`: `bufferNotificationsDir` watcher uses the same `semiAssessmentSince` fallback when `lastAdmittedAt === undefined` (`lines 214-216`), preventing cold-boot buffer notifications within `SEMI_ENVIRONMENTAL_DEBOUNCE_MS` (`20,000 ms`) from bypassing `waitForSemiAssessment()` (verified by `brain/agents/active-operator/index.spec.ts:350-400`). *(See `DEFECT-2.3` regarding post-`20 s` `conversation` buffer notifications vs. `COMPANION_BEHAVIOR.md:183`.)*
- **Restored Single-LLM `robot-autonomy-controller-mode.json` (`14` Nodes, `23` Edges) — `PASS` *(with `DEFECT-2.2` catalog metadata note)*:**
  - Inspected `etc/cognitive-graphs/robot-autonomy-controller-mode.json`: `14` nodes (`robot-input`, `observation`, `task-catalog`, `active-desires`, `conversation-history`, `inner-history`, `policy`, `context`, `llm`, `parser`, `activation-dispatch`, `autonomy-inner-output`, `autonomy-intention-memory`, `tts-thinking-out`), `0` `orchestrator_llm` nodes, `0` `workflow_call` pass-throughs, and `1` `model_router` node (`id: "llm"`, `role: "autonomy"`, `format: "json"`, `enableThinking: true`).
  - **Surviving `taskIds` (`lines 57-65` & `autonomy-task-options.ts:8-16`):** `["robot-autonomy-executor", "reflector", "dreamer", "curiosity", "train-of-thought", "desire-agent", "mood"]`. Live execution of `robotAutonomyTaskCatalogNode.execute()` confirmed zero retired IDs (`robot-status` and `robot-goal-review` absent; `mood` cleanly listed in `unavailableTaskIds` while disabled by default in `etc/agents.json`, and `sleep-workflow` remains selectable in `ROBOT_AUTONOMY_TASK_OPTIONS` and via `delegate_operator`).
  - **`[0, 100]` Semi Accumulation & Reset + Full Highest-Positive Selection:**
    - `activation.ts:36-43`: `selectActivatedOperations(updates, mode)` returns `[]` in `reactive`, `updates.filter(u => u.activation === 100)` in `semi`, and `[highest]` (`activation > 0`, returned order breaking ties) in `full`.
    - `autonomy-controller-parser.node.ts:116-124, 163-171`: Clamps `current + update.delta` to `[0, 100]` in `semi` and resets triggered operations (`state.mode === 'semi' && triggeredIds.has(update.operationId)`) to `activation: 0` in persisted `levels` for the next cycle (verified by `activation.spec.ts:452-456`).
  - **Inner Dialogue & Conditional `tts-thinking-out` (`lines 207-284, 530-576`):** Wires `activation-dispatch.innerEntries` -> `autonomy-inner-output.entries` (`inner_dialogue_buffer`) -> `autonomy-intention-memory.entries` (`inner_dialogue_saver`) and `autonomy-inner-output.text` -> `tts-thinking-out.innerDialogue` (`defaultMode: "inner"`, gated by `when: { output: "text", notEquals: "" }`).

---

### Item 2 — `Qwen3.5-9B` Dynamic Persona / Autonomy LoRA Architecture

- **Live `:8080` Endpoint & Preloaded LoRA Verification — `PASS`:**
  - `GET http://127.0.0.1:8080/health` -> `{"status":"ok"}`.
  - `GET http://127.0.0.1:8080/lora-adapters?model=qwen3.5:9b` -> `2` preloaded 9B GGUF LoRAs at `scale: 0.0`:
    - `id: 0`: `<models-dir>/llama-cpp/Qwen3.5-9B/adapters/ainekio-autonomy-20261015.gguf` (`scale: 0.0`)
    - `id: 1`: `<profile-dir>/out/adapters/2026-10-30/2026-10-30T00-27-45-935Z/adapter/adapter.gguf` (`scale: 0.0`)
  - `GET http://127.0.0.1:8080/lora-adapters?model=environment-0.8b-base` -> `4` preloaded `0.8B` GGUF LoRAs at `scale: 0.0`:
    - `id: 0`: `triage-distilled-v36-20261127/.../adapter.F16.gguf` (`scale: 0.0`)
    - `id: 1`: `task-distilled-v35b-20261127/.../adapter.F16.gguf` (`scale: 0.0`)
    - `id: 2`: `freestyle-curriculum-20261124-gait4/freestyle-curriculum-clean-adapter.F16.gguf` (`scale: 0.0`)
    - `id: 3`: `tool-loop-distilled-0.8b-20261127/.../adapter.F16.gguf` (`scale: 0.0`)
  - Matches `~/.config/llama.cpp/models.ini` (`[qwen3.5:9b]` `ctx-size = 32768`, `lora-scaled` at `:0`; `[environment-0.8b-base]` `base.Q8_0.gguf`, `lora-scaled` at `:0`).
- **Model Registry & Graph Role Wiring — `PASS`:**
  - Profile `etc/models.json:7, 401-447, 716-730`: Sets `globalSettings.includePersonaSummary: false`, restores `llama-cpp-lora.24c5af08d4c402b0` (`provider: "llama-cpp"`, `model: "qwen3.5:9b"`, `roles: ["autonomy", "persona"]`, `capabilities: ["text", "image"]`, `lora: [{ path: ".../ainekio-autonomy-20261015.gguf", scale: 1 }]`), and maps `cognitiveModeMappings.environment.autonomy` -> `"llama-cpp-lora.24c5af08d4c402b0"`.
  - `packages/core/src/nodes/environment/context-builder.node.ts:322, 502` & `etc/cognitive-graphs/environment-mode.json:643-652`: `loop-context-init` resolves `modelRole` (`"autonomy"` when `origin === "autonomy"`, `"persona"` otherwise) and wires `loop-context-init.modelRole` -> `reasoning-model.role` (and `tool-dispatch.modelRole`).
- **Live 1-Turn Dynamic `qwen3.5:9b` LoRA Switching Probe — `PASS`:**
  - `POST http://127.0.0.1:8080/v1/chat/completions` (`model: "qwen3.5:9b"`, `lora: [{"id": 0, "scale": 1.0}]`): HTTP 200, `finish_reason: "stop"`, content `"Hello, I am Ainekio."` (`prompt_ms: 253.3 ms`, `predicted_ms: 153.3 ms`).
  - `POST http://127.0.0.1:8080/v1/chat/completions` (`model: "qwen3.5:9b"`, `lora: [{"id": 0, "scale": 0.0}]`): HTTP 200, `finish_reason: "stop"`, content `"Hello, I am Ainekio!"` (`prompt_ms: 80.1 ms`, `predicted_ms: 120.1 ms`).
  - Follow-up `GET /lora-adapters?model=qwen3.5:9b` confirmed both adapters remained at `scale: 0.0` (strict per-request scaling, zero global state mutation).

---

### Item 3 — Inner Dialogue (`inner`) & Maintainable Two-Node `TTS Output` + Switch Chain

- **Inner Dialogue Continuity & Pre-Wait Graph Wiring (`etc/cognitive-graphs/environment-mode.json`) — `PASS`:**
  - `conversation-history` (`lines 50-68`) sets `"includeInnerDialogue": true`; `context-builder.node.ts:308-318, 411` projects up to `6` recent inner-dialogue entries into `buildToolLoopInitialUserMessage` (`tool-loop.ts:350-370` -> `recent_inner_dialogue` in `messages[1]`).
  - Topological execution order runs `tool-dispatch` -> `inner-dialogue-out` (`inner_dialogue_buffer`, `lines 223-252, 819-839`) -> `inner-dialogue-saver` (`inner_dialogue_saver`, `lines 254-282, 841-850`) and `inner-dialogue-out.passthrough` -> `tts-thinking-out` (`Speak Thoughts Aloud (Dev)`, `defaultMode: "inner"`, `lines 284-309, 852-861`), alongside `tool-dispatch.speechText` -> `tts-out` (`Conversation TTS Output`, `defaultMode: "conversation"`, `lines 311-336, 863-876`), **before** `tool-wait` (`embodied_tool_wait`, `lines 338-357, 900-942`) suspends on `waitForEvent()`.
- **UI Disconnection/Removal of `tts-thinking-out` & Same-Step Supersession Protection — `PARTIAL` *(Runtime & `tts-node-ownership.spec.ts` `PASS`; `result-contract.spec.ts` `FAIL` per `DEFECT-1`)*:**
  - `tts-node-ownership.spec.ts:230-288`, `buffer-ownership.spec.ts:201-215`, `tests/environment-freestyle-graph.spec.ts:49-50, 82-92, 108-110`, and `scripts/check-architecture.ts:473-492` cleanly support both disconnecting `tts-thinking-out` (`innerEdges.length === 0`) and deleting `tts-thinking-out` (`1` remaining `tts` node `tts-out`), while `tool-wait` has zero incoming edges from `tts-thinking-out`. However, `packages/core/src/nodes/robot-operator/result-contract.spec.ts:18, 37` still hardcodes `15` total nodes and `2` `tts` nodes (`DEFECT-1`).
  - **Zero same-step speech supersession (`embodied-tool-dispatch.node.ts:121-128`, `tts.node.ts:309`):** Whenever `hasConversationSpeech` is true on a step, `buildInnerThoughtOutputs` sets `innerSpeechText = ''` while still emitting all `innerEntries` to `Inner Dialogue Buffer` and `Inner Dialogue Memory Saver`. `TTSNode` skips empty `innerStr?.trim()`, preventing a second `tts.robot-speech` task from cancelling the companion's outward spoken reply on the same session.

---

### Item 4 — Locomotion Dead-Loop Elimination, IMU Wake Throttling, `Reactive` Cancel & Shutdown/Orphan Lease Safety

- **Dead-Loop Elimination (`embodied-tool-dispatch.node.ts` & `active-task.node.ts`) — `PASS`:**
  - `packages/core/src/nodes/environment/embodied-tool-dispatch.node.ts:280-303`: `move_body(mode: "approach")` looks up `matchedObj` in `getEnvironmentPerception(sessionId)` and `selectApproachVisualFrame()`. When absent, it returns `{ status: 'target_not_visible', target, visible_detections, hint }` immediately (`kind: 'immediate'`, `lines 1004-1015`) with **zero** fabricated `locomotionGoal: { kind: 'visual' }` fallback, while `mode: "walk"` (`lines 243-278`) and `mode: "relative_turn"` (`lines 206-240`) remain completely unrestricted for intentional exploration.
  - `packages/core/src/nodes/environment/active-task.node.ts:470-473`: Immediately rejects `step.kind === 'action' && goal?.kind === 'visual'` with `state.identificationError = 'Visual search locomotionGoal requires a behavior step with identification, not a bare action step'` and `state.done = true`.
- **10 Hz IMU Checkpoint Flood Throttling (`packages/core/src/environment-interface/store.ts`) — `PASS`:**
  - `store.ts:261-265, 305-342, 777-794`: `recordEnvironmentLocomotionMeasurement()` always updates `session.latestObservation.state.locomotionMeasurement` in memory (`lines 777-780`), while `shouldWakeLocomotionWaiters()` suppresses `ExecutionStore` `graph.resume` wakes for sub-threshold jitter (`< 2.5°` circular yaw delta and `< 0.03 m` displacement within `< 400 ms`) and wakes immediately on availability/reason changes, `centerMetres < 0.35 m` obstacles, yaw turns `>= 2.5°`, displacement `>= 0.03 m`, or `>= 400 ms` elapsed during active waits (verified by `perception.spec.ts`).
- **`Reactive` Mode-Downshift Execution & Motion Cancellation (`packages/core/src/active-operator/mode-controller.ts`) — `PASS`:**
  - `mode-controller.ts:33-62, 122-197`: `applyMode('reactive')` cancels queued/leased robot-autonomy tasks, scans `store.active(owner)` for `running`/`waiting` autonomous durable executions (`isAutonomousExecution`), records `user_cancelled`, invokes `reconcileTerminatedExecutionWork(store, record.executionId, manager)` (cancelling leased child `environment_command` tasks even when `task.source === 'environment'`, which stages `pendingEnvironmentCancellations` -> `environment.cancel` -> `gateway.estop`), and releases `depthDemand` via `reconcileEnvironmentDepthDemands()`—while skipping `task.source === 'user'` human Reactive commands (`lines 149, 188`).
- **Bridge Graceful Shutdown Cancel & Body Control `8.0 s` Orphan Walk Lease — `PASS`:**
  - `brain/agents/environment-bridge/core.ts:317, 327-330, 425-440, 502-512, 1076-1079, 1175`: Tracks in-flight continuous/`locomotionGoal` `move` actions in `activeContinuousMoves`. Only when process-level `shutdownSignal` (`SIGINT`/`SIGTERM`) is aborted does `abort()` invoke `cancelActiveContinuousMovesOnShutdown()`, sending `environment.cancel` before closing the WebSocket (preserving transient reconnects).
  - `Ainekio/Master/gateway/environment_adapter/server.py:60, 415-416, 450-526`: Defines `CONTINUOUS_LOCOMOTION_ORPHAN_TIMEOUT_SECONDS = 8.0`. On bridge disconnect (`line 450`), `_schedule_orphan_continuous_locomotion_check()` arms a timer only when a `state == "started"` continuous/`locomotionGoal` `move` exists. Reconnecting within `< 8.0 s` (`bridge.ready`, `line 416`) cancels the timer cleanly; staying disconnected past `8.0 s` calls `_cancel_action` (`gateway.estop`) on orphaned continuous walks while leaving finite `requestMotion` actions untouched (`3/3` `OrphanContinuousLocomotionLeaseTests` pass).

---

### Item 5 — Canonical Documentation & Living-Architecture Guardrails

- **Mechanical Guardrails in `scripts/check-architecture.ts` (`lines 21-30, 309-522, 700-745`) — `PASS`:**
  - `canonical-doc-broken-path` (`lines 309-406`): Validates markdown links and inline backtick repo/sibling `../Ainekio/` paths across all 8 canonical docs (`AGENTS.md`, `ROBOT_BIBLE.md`, `COMPANION_BEHAVIOR.md`, `BODY_CAPABILITIES.md`, `SYSTEM_ARCHITECTURE.md`, `QUALIFICATION.md`, `MAINTAINED_SURFACE.md`, `etc/cognitive-graphs/README.md`). **`0` violations.**
  - `cognitive-graph-inventory-drift` (`lines 408-457`): Enforces 1:1 parity between `etc/cognitive-graphs/*.json` (`23` graphs) and `etc/cognitive-graphs/README.md`. **`0` violations.**
  - `companion-tts-and-inner-contract` (`lines 459-522`): Verifies `environment-mode.json` contains `inner_dialogue_buffer` and visible `tts` nodes, and verifies no non-test node file outside `packages/core/src/nodes/output/tts.node.ts` references `deliverTTSOutput`. **`0` violations.**
  - `locked-qualification-tampered` (`lines 700-736`): Verifies `docs/technical/qualification-lock.json` SHA-256 (`1c862efd6c47c14e300139d561a814f55df407e5854a73923abba515158a2fc9`) against `tests/qualification/autonomy-and-architecture-gate.spec.ts`. **`0` violations (`sha256sum` verified identical).**
- **Cross-Document Consistency Check — `FAIL` *(see `DEFECT-2`)*:**
  - The 5 owner-confirmed contracts (Companion agency, 9B Persona LoRA, Inner Dialogue, Two-Node Dev/Prod TTS + Two-Stage Switch Chain, and 3 Autonomy Modes + Exploratory vs. Approach walking) are synchronized across `ROBOT_BIBLE.md`, `BODY_CAPABILITIES.md`, `SYSTEM_ARCHITECTURE.md`, `QUALIFICATION.md`, `MAINTAINED_SURFACE.md`, and `etc/cognitive-graphs/README.md`, **except** for the leftover Semi no-reset claim in `COMPANION_BEHAVIOR.md:244` and the `conversation does not reset the timer` vs. `core.ts:213-220` `activity_update` discrepancy (`DEFECT-2`).

---

## 3. Independent Verification Command Matrix

| # | Command Executed | Exit Code | Result & Measured Counts |
|---:|---|---:|---|
| 1 | `./bin/audit check` | `0` | **`PASS`** — `0` architecture violations (`1463/1592` maintained tracked files) |
| 2 | `node --import tsx scripts/check-architecture.ts --strict` | `0` | **`PASS`** — `0` violations |
| 3 | `node --import tsx --test scripts/check-architecture.spec.ts` | `0` | **`PASS`** — `4/4` tests passed |
| 4 | `node --experimental-test-module-mocks --import tsx --test tests/qualification/autonomy-and-architecture-gate.spec.ts` | `0` | **`PASS`** — `4/4` locked golden gates passed (`SHA-256` lock intact) |
| 5 | `node --import tsx packages/core/src/buffer-ownership.spec.ts` | `0` | **`PASS`** — all buffer & `inner_dialogue_saver` invariants passed |
| 6 | `node --import tsx packages/core/src/tts-node-ownership.spec.ts` | `0` | **`PASS`** — single-owner `TTS Output` & removable `tts-thinking-out` verified |
| 7 | `pnpm test:environment-graph` | `0` | **`PASS`** — `161/161` tests passed |
| 8 | `node --experimental-test-module-mocks --import tsx --test packages/core/src/active-operator/*.spec.ts packages/core/src/nodes/robot-operator/*.spec.ts brain/agents/active-operator/index.spec.ts brain/agents/environment-bridge/core-lifecycle.spec.ts packages/core/src/environment-interface/perception.spec.ts packages/core/src/environment-interface/active-task-state.spec.ts` | **`1`** | **`FAIL` (`DEFECT-1`)** — `207/208` passed; `1` failed at `packages/core/src/nodes/robot-operator/result-contract.spec.ts:18` (`AssertionError: 16 !== 15`) |
| 9 | `PYTHONPATH=... pytest -vv tests/test_environment_adapter.py -k Orphan` (`Ainekio`) | `0` | **`PASS`** — `3/3` `OrphanContinuousLocomotionLeaseTests` passed (`0.93 s`) |
| 10 | `pnpm validate:graphs && pnpm validate:agent-monitor && pnpm validate:node-defaults` | `0` | **`PASS`** — `23/23` cognitive graphs valid; catalog/monitor/node-default suites passed |
| 11 | `pnpm typecheck` (`core`, `brain`, `cli`, `agent-runtime`, `scripts`, `tests`, `mobile`, `site`) | `0` | **`PASS`** — `8/8` workspaces, `0` errors (`astro check` `0` errors, `svelte-check` `0` errors) |
| 12 | `apps/site` production build freshness & remote-safety grep | `0` | **`PASS`** — `apps/site/dist -> build/releases/1ecff11b-2ba1-43b3-8483-b8d4f9db6840` (`entry.mjs` built `2026-11-28 11:51:33 PST`); `0` API keys anywhere; `0` personal paths in canonical docs, `AGENTS.md`, `etc/cognitive-graphs/README.md`, `scripts/check-architecture*`, or `09` (`HYGIENE-1` notes 5 lines in `05`/`06`) |

---

## 4. Round 2 Independent Re-Verification (`REM-AUDIT-R2`, `2026-11-28`)

### 4.1 Verification of `REM-W5` Fixes (`DEFECT-1`, `DEFECT-2`, `HYGIENE-1`)

1. **`DEFECT-1` Closure (`packages/core/src/nodes/robot-operator/result-contract.spec.ts`) — `PASS`:**
   - Inspected `result-contract.spec.ts:18-41`: resolves `const ttsThinkingOut = graph.nodes.find((node: any) => node.id === 'tts-thinking-out')`, asserts `graph.nodes.length === (ttsThinkingOut ? 16 : 15)`, verifies `'inner_dialogue_saver'` in the expected `nodeType` set (`line 31`), and asserts `ttsNodes.length === (ttsThinkingOut ? 2 : 1)` (`lines 39-40`).
   - Verified both against live `etc/cognitive-graphs/environment-mode.json` (`16` nodes, `2` `tts` nodes) and a simulated production removal of `tts-thinking-out` (`15` nodes, `1` `tts` node).
   - Re-ran the full `208`-test combined suite (`packages/core/src/active-operator/*.spec.ts`, `packages/core/src/nodes/robot-operator/*.spec.ts`, `brain/agents/active-operator/index.spec.ts`, `brain/agents/environment-bridge/core-lifecycle.spec.ts`, `packages/core/src/environment-interface/perception.spec.ts`, `packages/core/src/environment-interface/active-task-state.spec.ts`): **`208/208` passed (`0` failures)**.
2. **`DEFECT-2` Closure (`agent-catalog-definitions.ts`, `agent-monitor-descriptors.ts`, `etc/agents.json`, `COMPANION_BEHAVIOR.md`, `active-operator/core.ts`) — `PASS`:**
   - `packages/core/src/agent-catalog-definitions.ts:198-211`: `robot-autonomy-controller` now sets `usesLLM: true` and `description: 'Single-LLM Active Operator activation assessment graph for Semi and Full modes. Semi applies signed delta updates in [0, 100] and triggers at 100%; Full selects the highest positive activation.'`.
   - `packages/core/src/agent-monitor-descriptors.ts:324-334`: `robotAutonomyControllerGraph` variable description updated to `'Editable single-LLM activation assessment graph for Semi and Full modes.'`.
   - `etc/agents.json:127-146`: `robot-autonomy-controller` sets `usesLLM: true` with aligned single-LLM `[0, 100]` Semi / Full `description` and `comment`.
   - `docs/robot/COMPANION_BEHAVIOR.md:183, 246` & `docs/technical/MAINTAINED_SURFACE.md:258`: Aligned on `"conversation does not reset the timer"` and accurate Semi reset semantics (`"non-triggered levels carry across assessments without artificial decay or automatic raises, while operations that reach 100% and trigger in Semi-Auto reset to 0% in persisted levels for the next cycle"`).
   - `brain/agents/active-operator/core.ts:211-214`: `watchDirectory(bufferNotificationsDir, () => { if (getOperatorMode() !== 'full') return; void assess(); })` ensures `conversation` and `inner` buffer notifications in `semi` mode neither bypass `waitForSemiAssessment()` nor reset `semiAssessmentSince` (nor do non-controller `graph.execution.completed` events reset `semiAssessmentSince`, since `assessmentWasActive` is only set for `workflow.robot-autonomy-controller` / `stimulusAgent === 'robot-autonomy-controller'`). Verified by `brain/agents/active-operator/index.spec.ts:388-400` (`60 s` mid-interval `conversation` + `inner` `.notify` writes neither trigger early nor push back the `300 s` `semiAssessmentMinutes` deadline).
   - `pnpm validate:agent-monitor`: **`PASS` (`0` failures)**.
3. **`HYGIENE-1` Closure & `apps/site/dist` Freshness — `PASS`:**
   - `05-unified-reasoning-loop-architecture-and-migration-plan.md:6` and `06-FINAL-CARBON-HIGH-VERIFICATION-AUDIT.md:141-145` now use `<workspace>/metahuman` and `<workspace>/Ainekio`.
   - Recursive remote-safety scan across `docs/audits/2026-11-27-reasoning-loop-and-workflow-audit/00-*.md` through `09-*.md`, `docs/robot/*.md`, `docs/technical/MAINTAINED_SURFACE.md`, `AGENTS.md`, `etc/cognitive-graphs/README.md`, and `scripts/check-architecture*`: **`0` personal home-directory paths and `0` secret/token leaks**.
   - `apps/site/dist` points to fresh release `build/releases/03ceb8fc-a960-40f4-8936-5ad42578cefc` (`apps/site/dist/server/entry.mjs` built `2026-11-28 12:11:34 PST`), embeds the updated `"Single-LLM Active Operator activation assessment graph..."` catalog description (`agent-executable-resolver_Dg1rx-iv.mjs:163`), contains **zero** stale `Zero-LLM` autonomy strings (only `robot_status_context_builder`'s legitimate `deterministicSituation` output-port description remains), and passes `MH_TEST_SITE_BUILD` runtime verification (`tests/site-runtime-compatibility.spec.ts` + `apps/site/compiled-agents.spec.mjs`, `4/4`).

---

### 4.2 Remaining Broader-Suite Test-Scaffolding Regressions Uncovered in `pnpm test:durable-execution` (`DEFECT-3` & `DEFECT-4`)

To verify that no obsolete Option-B or single-TTS test scaffolding remained anywhere in registered suites (`AGENTS.md` Code Review & Implementation rules), Round 2 executed `pnpm test:durable-execution` (`package.json:37`) and swept every `*.spec.*` file in the repository referencing `environment-mode.json`, `robot-autonomy-controller`, `Option B`, `zero-LLM`, or `nodeType === 'tts'`. That exhaustive sweep uncovered **two remaining `.spec.ts`-only regressions directly caused by `REM-W1` and `REM-W2`/`REM-W4`** (zero production files or `apps/site` rebuild affected):

| ID | Severity | Exact Defect & Impact | Required Surgical Fix (`.spec.ts` Only) |
| :--- | :--- | :--- | :--- |
| **`DEFECT-3`** | **MEDIUM (Registered `durable-execution` Test Regression from `REM-W2`/`REM-W4`)** | `packages/core/src/robot-status.spec.ts:964` (`Robot task programs retain the sole low-level active executor while Environment Mode runs the unified native tool loop`) still hardcodes `assert.equal(envGraph.nodes.filter((node: any) => node.data?.nodeType === 'tts').length, 1)` from Wave 2A's 13-node graph, failing with **`AssertionError: 2 !== 1`** (`31/32` pass, `1` fail) now that `tts-thinking-out` (`Speak Thoughts Aloud (Dev)`) is wired alongside `tts-out`. | Update `packages/core/src/robot-status.spec.ts:964` to match `result-contract.spec.ts:18, 40`:<br/>`const ttsThinkingOut = envGraph.nodes.find((node: any) => node.id === 'tts-thinking-out')`<br/>`assert.equal(envGraph.nodes.filter((node: any) => node.data?.nodeType === 'tts').length, ttsThinkingOut ? 2 : 1)` |
| **`DEFECT-4`** | **MEDIUM (Obsolete Wave-2A `Option B zero-LLM` Test Scaffolding Broken by `REM-W1`)** | `packages/core/src/durable-execution/workflows.spec.ts:312-356` (`Option B Controller delegates zero-LLM autonomy tick to Environment Mode and resumes across process restart`) still tests the superseded Wave-2A 0-LLM `robot-autonomy-controller` pass-through, pushing a non-JSON `toolReply` into `graph('robot-autonomy-controller')` and failing at `autonomy-controller-parser.node.ts:71` with **`NodeInputValidationError: Activation assessment is not JSON`** (`8/9` pass, `1` fail). | Update `packages/core/src/durable-execution/workflows.spec.ts:312-356` to test the restored contract: (a) `robot-autonomy-controller` consumes one JSON activation-assessment reply (`updates` selecting `robot-autonomy-executor`) and dispatches independent Coordinator work (`status === 'completed'`), and (b) the autonomous `environment` execution (`autonomy: true`, `plannerDecision`) skips `fast-triage` (`1` `reasoning-model` call) and resumes cleanly across process restart (`assertParticipatingGraphs(executionId, ['environment'])`). |

#### Separated Pre-Existing Non-`REM` Baseline Items (Recorded per `AGENTS.md` Without Scope Expansion)
- **Pre-`REM` Wave 2A / Working-Tree Baseline Failures in Broader Suites:**
  - `packages/core/src/environment-conversation-memory.spec.ts:58` (untouched in `git diff`; still queries retired pre-Wave-2 `user_input` node in `environment-mode.json` instead of `environment_event_request`).
  - `packages/core/src/robot-status-live.spec.ts:556` (`actual active behavior graph exposes its current checkpoint through Robot Status`: Wave 2A added `visual` to `stepNeedsDepth`, so step 0 awaits `depthDemand` acquisition before dispatching `move` into `unresolvedActionIds`).
  - `packages/core/src/environment-interface/compatibility.spec.ts` (2/2 subtests pass, followed by post-test async `0 !== 1` uncaught assertion), `packages/core/src/api/handlers/environment-bridge-cancellation.spec.ts` (`10/12` pass), `packages/core/src/api/handlers/reset-factory.spec.ts:216` (`14/15` pass, modified pre-`REM`), `packages/core/src/providers/multimodal.spec.ts:165`, and `brain/training/personalization/dataset-pipeline.spec.ts:57`.
  - `pnpm validate:user-agnostic`: flags only local uncommitted host transport fields in `etc/services.json` (already noted in Round 1 `HYGIENE-1`).
- **Exhaustive Repo-Wide `.spec.*` Sweep Confirmation:** Every other spec file in the repository referencing `environment-mode.json` or `robot-autonomy-controller` (`active-task.spec.ts`, `active-operator.spec.ts`, `smoke-autonomy-vision.spec.mjs`, `site-runtime-compatibility.spec.ts`, `compiled-agents.spec.mjs`, `test:dual-graph`, `test:architecture-map`, `validate:environment-action-selector`, `test:model-defaults`) **passed `100%`**.

---

### 4.3 Round 2 Independent Verification Command Matrix

| # | Command Executed | Exit Code | Round 2 Result & Measured Counts |
|---:|---|---:|---|
| 1 | `node --experimental-test-module-mocks --import tsx --test packages/core/src/active-operator/*.spec.ts packages/core/src/nodes/robot-operator/*.spec.ts brain/agents/active-operator/index.spec.ts brain/agents/environment-bridge/core-lifecycle.spec.ts packages/core/src/environment-interface/perception.spec.ts packages/core/src/environment-interface/active-task-state.spec.ts` | `0` | **`PASS` (`DEFECT-1` & `DEFECT-2.3` Closed)** — **`208/208` passed (`0` failed)** + simulated `tts-thinking-out` removal check passed |
| 2 | `pnpm validate:agent-monitor && pnpm validate:graphs && pnpm validate:node-defaults` | `0` | **`PASS` (`DEFECT-2.2` Closed)** — `23/23` graphs valid; catalog, monitor, UI architecture, and node-default suites passed |
| 3 | Remote-safety grep across `00-*.md`..`09-*.md`, `docs/robot/*.md`, `docs/technical/MAINTAINED_SURFACE.md`, `AGENTS.md`, `etc/cognitive-graphs/README.md`, `scripts/check-architecture*` | `0` | **`PASS` (`HYGIENE-1` Closed)** — **`0` personal home-directory paths and `0` API key/token leaks** |
| 4 | `./bin/audit check` | `0` | **`PASS`** — `0` architecture violations (`1463/1592` maintained tracked files) |
| 5 | `node --import tsx scripts/check-architecture.ts --strict` & `scripts/check-architecture.spec.ts` | `0` | **`PASS`** — `0` strict violations; `4/4` living-architecture guardrail unit tests passed |
| 6 | `pnpm test:qualification` + `sha256sum tests/qualification/autonomy-and-architecture-gate.spec.ts` | `0` | **`PASS`** — `4/4` locked golden gates passed; SHA-256 `1c862efd6c47c14e300139d561a814f55df407e5854a73923abba515158a2fc9` 100% untouched |
| 7 | `node --import tsx packages/core/src/buffer-ownership.spec.ts` | `0` | **`PASS`** — all buffer & `inner_dialogue_saver` invariants passed |
| 8 | `node --import tsx packages/core/src/tts-node-ownership.spec.ts` | `0` | **`PASS`** — single-owner `TTS Output` & removable `tts-thinking-out` verified |
| 9 | `pnpm test:environment-graph` | `0` | **`PASS`** — `161/161` tests passed |
| 10 | `pnpm typecheck` (`core`, `brain`, `cli`, `agent-runtime`, `scripts`, `tests`, `mobile`, `site`) | `0` | **`PASS`** — `8/8` workspaces, `0` errors (`astro check` `0` errors, `svelte-check` `0` errors) |
| 11 | `apps/site/dist` freshness, `Zero-LLM` bundle check, & `MH_TEST_SITE_BUILD` runtime compatibility (`site-runtime-compatibility.spec.ts` + `compiled-agents.spec.mjs`) | `0` | **`PASS`** — `apps/site/dist -> build/releases/03ceb8fc-a960-40f4-8936-5ad42578cefc` (`2026-11-28 12:11:34 PST`), `0` stale `Zero-LLM` autonomy strings, `4/4` compiled-runtime tests passed |
| 12 | `PYTHONPATH=Master:Slave/software pytest -vv tests/test_environment_adapter.py -k Orphan` (`Ainekio`) + `GET http://127.0.0.1:8080/health` | `0` | **`PASS`** — `3/3` `OrphanContinuousLocomotionLeaseTests` passed (`1.18 s`); `:8080` `{"status":"ok"}` |
| 13 | `pnpm test:dual-graph && pnpm test:architecture-map && pnpm validate:environment-action-selector && pnpm test:model-defaults` | `0` | **`PASS`** — `dual-mode` valid, `7/7` architecture-map, action-selector corpus/triage/tool-loop valid, `81/81` model-defaults passed |
| 14 | `node --experimental-test-module-mocks --import tsx --test packages/core/src/environment-interface/active-task.spec.ts packages/core/src/api/handlers/active-operator.spec.ts scripts/smoke-autonomy-vision.spec.mjs` | `0` | **`PASS`** — all 16-node `environment-mode` & `active-operator` handler/launcher tests passed |
| 15 | `node --experimental-test-module-mocks --import tsx --test packages/core/src/robot-status.spec.ts` | **`1`** | **`FAIL` (`DEFECT-3`)** — `31/32` passed; `1` failed at `robot-status.spec.ts:964` (`AssertionError: 2 !== 1` on `environment-mode.json` `tts` node count) |
| 16 | `node --experimental-test-module-mocks --import tsx --test packages/core/src/durable-execution/workflows.spec.ts` | **`1`** | **`FAIL` (`DEFECT-4`)** — `8/9` passed; `1` failed at `workflows.spec.ts:312` (obsolete `Option B` zero-LLM controller test hits `NodeInputValidationError: Activation assessment is not JSON`) |

---

## 5. Round 3 Independent Final Re-Verification (`REM-AUDIT-R3`, `2026-11-28`)

### 5.1 Source & Scope Verification (`REM-W6` Fixes & Locked Qualification Integrity)

1. **Workspace Modification Audit (`metahuman`, `Ainekio`, & `models.ini`) — `PASS`:**
   - Timestamp and filesystem scan across `packages`, `brain`, `apps`, `etc`, `scripts`, `tests`, and `docs` in `<workspace>/metahuman`, `Master`, `Slave`, `tests`, and `docs` in `<workspace>/Ainekio`, and `~/.config/llama.cpp/models.ini` confirmed that **`REM-W6` modified exclusively the two `.spec.ts` files** (`packages/core/src/robot-status.spec.ts` and `packages/core/src/durable-execution/workflows.spec.ts`). Zero production source files, cognitive graphs, `apps/site/dist` artifacts, or Body Control Python files were altered after Round 2.
   - **Locked Qualification Integrity:** `tests/qualification/autonomy-and-architecture-gate.spec.ts` (`2026-11-27 14:12:08 PST`) and `docs/technical/qualification-lock.json` (`2026-11-27 14:12:49 PST`) are `100%` untouched (`git status --porcelain` empty; `sha256sum` matches `1c862efd6c47c14e300139d561a814f55df407e5854a73923abba515158a2fc9` byte-for-byte).
2. **`DEFECT-3` Source Verification (`packages/core/src/robot-status.spec.ts:964-965`) — `PASS`:**
   - Inspected `robot-status.spec.ts:964-965`: resolves `const ttsThinkingOut = envGraph.nodes.find((node: any) => node.id === 'tts-thinking-out')` and asserts `assert.equal(envGraph.nodes.filter((node: any) => node.data?.nodeType === 'tts').length, ttsThinkingOut ? 2 : 1)`.
   - Verified against both live `etc/cognitive-graphs/environment-mode.json` (`2` `tts` nodes) and a simulated editor deletion of `tts-thinking-out` (`1` `tts` node `tts-out`). Full `robot-status.spec.ts` suite passes **`32/32` (`0` failures)**.
3. **`DEFECT-4` Source Verification (`packages/core/src/durable-execution/workflows.spec.ts:312-401`) — `PASS`:**
   - Inspected `workflows.spec.ts:312-401` (`Active Operator assesses activation with one LLM call, dispatches autonomous Environment Mode, and resumes across process restart`):
     - Executes real `robot-autonomy-controller-mode.json` (`graph('robot-autonomy-controller')`) against real `ExecutionStore` and `UnifiedQueueManager` (mocking only `callProvider` and TTS transport via semantic roles `'fixture'`), verifying `1` activation-assessment LLM call (`calls.length === beforeControllerCalls + 1`), `assessed.status === 'completed'`, and independent `environment.observation` Coordinator work (`durable.scope === 'independent'`, `source === 'autonomy'`, `graph === 'environment'`, `plannerDecision.instruction === 'Capture a photo to check the scene.'`).
     - Claims and runs the dispatched autonomous `environment` execution (`autonomy: true`), confirming an independent `executionId` (`started.executionId !== assessed.executionId`), `fast-triage` `skipped`, `1` `reasoning-model` tool call (`sense_environment({ capture_photo: true })`), physical `captureImage` dispatch, cross-process SQLite restart (`METAHUMAN_WORKFLOW_TEST_RESUME`) running only the next reasoning-loop turn (`complete_or_park_objective`, `resumed.calls.length === 1`, `resumed.physicalJobs === 0`), and `assertParticipatingGraphs(executionId, ['environment'])`.
   - Full `durable-execution/workflows.spec.ts` suite passes **`9/9` (`0` failures)**.

---

### 5.2 Round 3 Independent Verification Command Matrix

| # | Command Executed | Exit Code | Round 3 Result & Measured Counts |
|---:|---|---:|---|
| 1 | `node --experimental-test-module-mocks --import tsx --test packages/core/src/robot-status.spec.ts` | `0` | **`PASS` (`DEFECT-3` Closed)** — **`32/32` passed (`0` failed)** + simulated `tts-thinking-out` removal check passed |
| 2 | `node --experimental-test-module-mocks --import tsx --test packages/core/src/durable-execution/workflows.spec.ts` | `0` | **`PASS` (`DEFECT-4` Closed)** — **`9/9` passed (`0` failed)** incl. child-process SQLite restart resume |
| 3a | `durable-execution` active non-baseline suite (`50/55` spec files from `package.json:37`, excluding the `5` pre-`REM` baseline files separated in §4.2) | `0` | **`PASS` (`0` `REM` Failures)** — **`487/487` passed (`0` failed)** across all `50` `REM`-scope & untouched-baseline spec files |
| 3b | Full `pnpm test:durable-execution` (`55/55` spec files, `package.json:37`) | `1` *(pre-`REM` baseline only)* | **`536/542` passed (`0` `REM` regressions)** — remaining `6` failures occur exclusively in the exact `5` pre-`REM` baseline files documented in §4.2 (`environment-bridge-cancellation.spec.ts` [`2`], `reset-factory.spec.ts:216` [`1`], `environment-conversation-memory.spec.ts` [`1`], `compatibility.spec.ts` [`1`], `robot-status-live.spec.ts:556` [`1`]), reported separately per `AGENTS.md` |
| 4 | `pnpm test:environment-graph` | `0` | **`PASS`** — **`161/161` passed (`0` failed)** |
| 5 | `pnpm test:qualification` + `sha256sum tests/qualification/autonomy-and-architecture-gate.spec.ts` | `0` | **`PASS`** — **`4/4` locked golden gates passed (`0` failed)**; SHA-256 `1c862efd6c47c14e300139d561a814f55df407e5854a73923abba515158a2fc9` intact |
| 6 | `./bin/audit check` & `node --import tsx scripts/check-architecture.ts --strict` | `0` | **`PASS`** — **`0` architecture violations** (`1463/1592` maintained tracked files) in both standard and `--strict` modes |
| 7 | `pnpm typecheck:core && pnpm typecheck:tests` | `0` | **`PASS`** — **`0` TypeScript errors** (`8/8` full workspace `typecheck` also verified `0` errors in Round 2 with zero production edits since) |
| 8 | `GET http://127.0.0.1:8080/health` & `Ainekio` `pytest -q tests/test_environment_adapter.py -k Orphan` | `0` | **`PASS`** — `:8080` `{"status":"ok"}`; **`3/3` `OrphanContinuousLocomotionLeaseTests` passed (`0.92 s`)** |
| 9 | Remote-safety grep across `docs/audits/2026-11-27-reasoning-loop-and-workflow-audit/00-*.md`..`09-*.md` and all canonical docs (`metahuman` + `Ainekio`, `57` files total) | `0` | **`PASS`** — **`0` personal home-directory paths, `0` API keys/tokens, and `0` private tunnel endpoints** |

---

### 5.3 Round 3 Final Sign-Off Summary

1. **All Companion Remediation Defects Closed (`5 / 5`):** `DEFECT-1`, `DEFECT-2`, `HYGIENE-1` (`REM-W5`), `DEFECT-3`, and `DEFECT-4` (`REM-W6`) are `100%` resolved and independently verified in source and runtime tests, with zero production or locked-qualification churn in `REM-W6`.
2. **Zero `REM` Regressions & Intact Living-Architecture Guardrails:** Every targeted owner suite, all `50/50` non-baseline `durable-execution` spec files (`487/487`), `pnpm test:environment-graph` (`161/161`), `pnpm test:qualification` (`4/4`), `./bin/audit check` (`0` violations), `check-architecture.ts --strict` (`0` violations), `pnpm typecheck:core` & `pnpm typecheck:tests` (`0` errors), and `Ainekio` orphan-lease tests (`3/3`) pass with `0` failures.
3. **Final Remediation Sign-Off:** **`OVERALL REMEDIATION VERDICT: PASS`**.
