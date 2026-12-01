# Unified Native Reasoning-Loop Architecture, Simplification Specification & Migration Plan

**Workstream:** `WS-5` (Synthesis Architecture & Migration Blueprint)  
**Date:** 2026-11-27  
**Ledger:** `docs/audits/2026-11-27-reasoning-loop-and-workflow-audit/00-MASTER-INTENT-STATUS-PLAN-LEDGER.md`  
**Inputs Synthesized:** `WS-1` (`01`), `WS-2` (`02`), `WS-3` (`03`), `WS-4` (`04`), plus direct source verification across `<workspace>/metahuman` and `<workspace>/Ainekio`.  
**Compliance & Scope:** Read-only specification per `AGENTS.md`, `docs/robot/ROBOT_BIBLE.md`, `docs/technical/NODE_WORKFLOW_DESIGN.md`, `docs/technical/REFACTOR_BLUEPRINT.md`, and `docs/technical/AUDIT_PROTOCOL.md`. Zero production source files, cognitive graphs, profiles, or tests were modified. Output is strictly remote-safe (zero credentials, API keys, personal profile values, or private memories).

> **Verified Topology & Path Notes (Grounded Against Live Checkouts):**
> - **Single Shared `llama-server` Router on `:8080`:** `~/.config/llama.cpp/models.ini` and `etc/llm-backend.json` serve **both** `qwen3.5:9b` and `environment-0.8b-base` (plus its three `:0` hot-swapped LoRAs and both CPU embedding models) behind one shared `llama-server` router at `http://127.0.0.1:8080` (`LLAMA_CUDA_DYNAMIC_KV=1`). No separate `:8082` daemon exists.
> - **Canonical Cross-Repo Paths:** The MetaHuman body-bridge boundary lives in `packages/core/src/environment-interface/` and `packages/core/src/nodes/environment/` (not `robot-gateway/`). The Ainekio Body Control server lives in `Ainekio/Master/gateway/` and `Ainekio/experiments/freestyle/` (not `services/body_control/`).
> - **V2 Hardware Fact:** V2 (`v2-12servo`) is a 12-servo quadruped (3 DOF × 4 legs) with **no dedicated head pan/tilt servos**. Body posture, looking angles, and gestures execute via `requestMotion` (`0.8B` Freestyle LoRA → 50 Hz `NeuralPose`); LCD face states execute via `faceExpression`.
> - **Canonical Speech Output Switch:** `apps/site/src/lib/client/assistant-speech-preference.ts` defines exact states `'off' | 'browser' | 'body-control'`, persisted into profile `voiceConfig` as `{ speechDisabled: boolean, outputTarget: 'local' | 'robot' }` and read by `packages/core/src/tts/robot-speech.ts:79` (`getSpeechOutputSettings`).

---

## Section 1: Executive Architecture Verdict & Quantified Before/After Scorecard

### 1.1 Why Today's Multi-Graph Relay Works for 1-Shot Commands Yet Collapses on Multi-Step Goals & `Full Auto`

Today's embodied cognitive pipeline splits one companion mind across **three overlapping cognitive graphs totaling 88 nodes and 266 edges** (`environment-mode.json`: 43 nodes / 166 edges; `robot-autonomy-controller-mode.json`: 26 nodes / 62 edges; `robot-goal-review-mode.json`: 19 nodes / 38 edges), plus a fourth LLM-capable status graph (`robot-status-mode.json`: 12 nodes / 19 edges).

1. **Why 1-shot commands (`"wave"`, `"sit"`, `"turn left"`) work fast today:** A simple human command hits `intent-orchestrator` (`0.8B` `intent-distilled-v34`, 35-char prompt) → `4` (`0.8B` `task-distilled-v35b`, 33-char prompt) → `active-task` (`requestMotion` via `0.8B` Freestyle LoRA → 50 Hz `NeuralPose`, or closed-loop IMU `relativeTurn`). Neither `vision-planner` (`9B`) nor `robot-goal-review-mode.json` (`9B`) is needed when one action completes the request.
2. **Why `"Find my keys"` collapses in Normal Reactive mode (`~0%` completion rate):** Six stacked source-verified defects kill multi-step human requests:
   - **Corpus-poisoned blind `0.8B` Intent (`needsGoalReview: false`):** `brain/training/environment-action-selector/embodied-enactment-cases.ts:936-966` trains `intent-distilled-v34` with `needsGoalReview: false` on all visual search examples (including `"look around the room and find my keys"`), and `environment-mode.json:92` omits `needsGoalReview` from `intent-orchestrator`'s prompt. Verified in `intent-distilled-v34-20261126/evaluation-predictions.jsonl`: Intent outputs `needsGoalReview: false` before any camera frame is checked.
   - **Blind `needsGoalReview` gating (`packages/core/src/nodes/utility/execution-context.node.ts:307`):** Human turns (`autonomy !== true`, no `plannerDecision`) skip Goal Review completely unless blind `0.8B` Intent pre-set `needsGoalReview: true`.
   - **Read-only node mutating premature completion (`execution-context.node.ts:254-296`):** Whenever a finite sensing/turn step finishes with `continuationPolicy === 'none' && requiredCompletionBasis === 'action_result'` (the `0.8B` default), `remaining-objective` mutates `task.decision.objectiveComplete = true` and writes it to `ExecutionStore`, marking a completed photo or turn as `"goal achieved"`.
   - **Hard 2-step Reactive continuation wipeout (`execution-event-wait.node.ts:84` + `goal-review-parser.node.ts:151-157`):** Step 1's continuation explicitly sets `userMessage: null, conversationInput: null, userMessageEntry: null`. On Step 2, `hasUserInput` evaluates to `false`; in `reactive` mode (`effectiveMode !== 'reactive' || hasUserInput`), both nodes force `continuation = null`. `MAX_GOAL_CONTINUATION_STEPS = 6` is unreachable dead code in Reactive mode.
   - **Rigid upfront static `program` + blind forward walk (`active-task.node.ts:69-72, 533-552, 705-718`):** `vision-planner` (`9B`) must emit one static program before moving. Its trained `locomotionGoal: { kind: "visual", target: "keys" }` pattern walks blindly forward at `speed: 60` without 8-sector scanning, without OWLv2 open-vocabulary search, and without activating MoGe-2 depth (`stepNeedsDepth` omits `visual`).
   - **Premature spoken reply before continuation (`environment-mode.json` edges):** `conversation-model` (`9B`) and Kokoro TTS fire *before* `input-events` processes `goalContinuation`, narrating every intermediate turn.
3. **Why `Full Auto` degrades into high-latency token burn and a `66.7%` failure rate:**
   - **Double `9B` call in `robot-autonomy-controller-mode.json`:** Both `intent-orchestrator` (`role: "autonomy"`, `5,667c` / `~1,417 tok`) and `llm` (`role: "autonomy"`, `36,590c` / `~9,148 tok` before images + `<think>`) run on `qwen3.5:9b` with 0% KV-cache overlap, overflowing `models.ini`'s live `ctx-size = 8192`.
   - **6–7 cold LLM calls per physical step (`~30,000–36,465` text tokens/step, 0% KV reuse):** `Active Operator #1 (9B)` → `Active Operator #2 (9B)` → `Intent (0.8B)` → `Task (0.8B) → Vision/Planner (9B)` → `Goal Review (9B)` → `Conversation (9B)`, each re-serializing `activePersona`, `robotStatus`, `execution`, `conversationHistory`, `innerDialogue`, `observationHistory`, and camera JPEGs 4× from scratch while stamping volatile timestamps at key #1 (`task-selection.ts:366-368`, `robot-operator/context-builder.node.ts:570-571`).
   - **13.1 KB raw JSON Schema stuffed inside the user prompt (`context-builder.node.ts:668-683`):** Copies `locomotion.programSteps` schema (`13,118c` raw / `~3,280 tok`) directly into `planningMessages` user text even though the full `20,770c` schema is already passed to GBNF.
   - **Queue/watcher failure storm:** In the live `logs/run/queue/work-items.sqlite` snapshot (201 rows), `workflow.robot-autonomy-controller` had **16 failures vs. 5 completions (`66.7%` failure rate)** — 6× HTTP 400 and 10× truncated JSON at `20.5–34.4 KB` — while `brain/agents/active-operator/core.ts:217` (`fs.watch(getQueueStateDir())`) immediately re-triggered `assess()` on every failed SQLite write, and `store.ts:1150,1167,1170,1442` generated **78.7% (`59/75`) wasted `graph.resume` queue churn**.

### 1.2 Why We Do NOT Need a Custom Prompt-Rebuilding ReAct Framework

Direct GGUF binary inspection (`WS-3` §1.1), `vendor/llama.cpp` source inspection (`WS-3` §1.2), and live non-destructive benchmarks on `http://127.0.0.1:8080` (`WS-3` §3) prove that **the native multi-step reasoning and tool-calling runtime already exists in our deployed stack**:

1. **Both local Qwen3.5 GGUFs (`0.8B` and `9B`) natively embed Qwen3.5's multi-step tool-calling Jinja2 `tokenizer.chat_template`** (`7,991` chars in `0.8B`, `7,816` chars in `9B`) supporting `<tools>`, `<tool_call><function=NAME><parameter=K>V</parameter></function></tool_call>`, consecutive `role: "tool"` `<tool_response>` coalescing, multimodal `<|image_pad|>` inside both `user` and `tool` messages, and automatic `ns.multi_step_tool` / `ns.last_query_index` reasoning management (retaining `<think>` traces across active tool iterations and stripping stale `<think>` traces automatically when a new `role: "user"` turn starts).
2. **`vendor/llama.cpp` (`common/parsers/qwen3-coder.cpp`, `COMMON_CHAT_FORMAT_PEG_NATIVE`) + live `llama-server` (`--jinja`, `--kv-unified`) already implement lazy GBNF-constrained tool parsing** (`grammar_lazy = true` on `tool_choice: "auto"`, eager constraint on `tool_choice: "required"`), OpenAI-standard `choices[0].message.{content, reasoning_content, tool_calls}`, and hybrid **75% Gated DeltaNet SSM + 25% Full Attention (`full_attention_interval = 4`)** slot prefix caching with automatic recurrent+KV checkpoints (`server-context.cpp:4252-4588`) and vision `<|image_pad|>` embedding reuse (`server-common.cpp:840-859`).
3. **Measured live `:8080` benchmarks (`qwen3.5:9b`, `WS-3` §3):**
   - **Text multi-step prefill:** `682.12 ms` (timestamp-mutated rebuild, `8.8%` cache hit) → **`102.36 ms`** (append-only `role: "tool"` delta, **`97.2%` cache hit**) = **`6.66×` faster** (`6.12×` faster on `environment-0.8b-base`: `170.93 ms → 27.91 ms`).
   - **Multimodal vision follow-up prefill:** `949.74 ms` (cold image encode) → **`99.09 ms`** (same-goal `role: "tool"` append reusing 100% of cached `<|image_pad|>` embeddings without calling `mmproj`) = **`9.58×` faster**.
4. **All that is missing is ~40 lines of OpenAI tool-calling transport plumbing** in `providers/types.ts`, `providers/llama-cpp.ts`, `providers/bridge.ts`, `model-router.ts`, and `nodes/llm/model-router.node.ts`, plus a single thin visible `embodied_tool_dispatch` graph node that executes `tool_calls` through existing canonical owners and appends compact `role: "tool"` deltas.

### 1.3 Quantified Before-vs-After Architecture Scorecard

*Baseline numbers are verified directly from checked-in graphs, isolated SQLite benchmarks (`WS-2` §3.1), live `work-items.sqlite` telemetry (`WS-2` §1.3), live `:8080` benchmarks (`WS-3` §3), `nvidia-smi`, and `Ainekio/docs/v2-12servo/RESOURCE_BUDGET.md` (`WS-4` §4.1). Target latency/accuracy values derived from those measurements are labeled **(proj.)**.*

| System Dimension | Current Baseline (Verified) | Target Unified Architecture | Delta / Impact |
| --- | --- | --- | --- |
| **Robot / Environment Cognitive Graphs** | **13 graphs** (`138 nodes / 337 edges`) | **7 graphs** (Option A: `40 nodes / 62 edges`) or **8 graphs** (Option B, thin 5-node trigger: `45 nodes / 67 edges`) | **-5 to -6 graphs (-38% to -46%)**, **-67% to -71% nodes**, **-80% to -82% edges** |
| **Total Cognitive Graphs (of 39)** | **39 graphs** (`355 nodes / 671 edges`) | **22 graphs** (Option A: `138 nodes / 189 edges`) or **23 graphs** (Option B: `143 nodes / 194 edges`) | **-16 to -17 graphs (-41% to -44%)**, **-60% to -61% nodes**, **-71% to -72% edges** |
| **`environment-mode.json` Topology** | **43 nodes / 166 edges** (4 `execution_context`, 6 face-expr, 3 planners, hidden LLM) | **12 nodes / 18 edges** (0 hidden LLM/TTS, 1 status writer, 1 visible 2-node loop) | **-72% nodes (-31)**, **-89% edges (-148)** |
| **Prompt Tokens / Multi-Step Turn (Text-Only)** | Reactive: **`~19,368 tok`** (4 cold calls)<br/>Full Auto: **`~29,995–36,465 tok`** (6–7 cold calls) | Turn 1: **`~1,100–1,400 tok`** (immutable prefix + compact tools)<br/>Steps 2–N: **`~150–300 tok`** incremental delta | **-85% to -95% tokens/step** (`10–20×` less prefill compute) |
| **KV / SSM Prefix Cache Hit Rate** | **`0%`** (leading timestamps + 4–6 incompatible prompts) | **`95–99%`** intra-goal (`cache_n = N_prev - 1`, verified live); **`~85–92%`** overall | **0% → ~97%** intra-goal prefix reuse |
| **Prefill Latency / Step (`qwen3.5:9b`, Desktop GPU)** | `682 ms` (2.5K text) / `950 ms` (image) × 4–7 calls = **`2.5–6.5 s` wasted prefill/step** | **`102 ms`** text delta (`6.7×` faster) / **`99 ms`** multimodal follow-up (`9.6×` faster) | **6.7×–9.6× faster prefill**, **~1.5–2.5 s/step** total loop turn *(proj.)* |
| **1-Shot Simple Command Latency (`"wave"`, `"sit"`)** | `~0.5–0.8 s` (`0.8B` Intent + `0.8B` Task) | **`~0.4–0.7 s`** (`0.8B` 3-way Triage `<250 ms` + `0.8B` 1-Shot Action `~450 ms`) | Preserved sub-second fast lane (`9B` never woken) |
| **`robot-status.json` Competing Writers** | **4 sites** (`robot-status-out`, `task-result`, `active-task.node.ts`, `robot-goal-review#status-out`) | **1 single owner** (`robot-status-out` backed by `ExecutionStore` projection) | **4 → 1** (-75%, eliminates status drift) |
| **SQLite Durable Checkpoint Growth / Turn** | **45 checkpoints / 265 writes / `+3.76 MB` blobs / `603.36 ms`** (43-node no-op) | **`~10–12` checkpoints / `<80 KB` incremental `execution_nodes` / `~45–75 ms`** *(proj.)* | **-98% blob amplification**, **~8–13× less executor overhead** |
| **`graph.resume` Queue Churn** | **`78.7%` pure churn** (`59/75` items cancelled or no-op; `37.3%` of entire queue) | **`~0%` steady-state** (enqueued only when execution is `waiting`/`idle` or lease expired) | **Eliminates ~30% of all Coordinator queue traffic** |
| **Desktop GPU VRAM (`RTX 4080 16,376 MiB`)** | **`~7.5–8.5 GiB`** active (`9B Q4_K_M` 5.4 GiB @ 8K ctx + `0.8B BF16` ~2.1 GiB + `9B mmproj` 0.9 GiB; `>10 GiB` with MoGe-2/OWLv2) | **`~6.6–7.5 GiB`** (`9B Q4_K_M` @ **16K–32K ctx** `~5.5–5.7 GiB` + `0.8B Q8_0` `~1.0–1.3 GiB` + on-demand `mmproj` `0.9 GiB`) | **Net -0.7 to -1.0 GiB VRAM** while **doubling/quadrupling `9B` context window** (`+109–326 MiB`) |
| **Edge CPU / Radxa Dragon Q6A (`11.288 GiB` RAM, `~7.5 GiB` Free)** | **Unusable:** 6–7 LLM calls/step × `5–15 s` = `35–90+ s/step`; `9B` OOMs alongside Kokoro (`1.5 GiB`) + Gateway | **Viable:** Single-model distilled `0.8B Q4_K_M` (`~0.9 GiB` RSS, `2.5–4.5 s/step` *(proj.)*) or `2B Q4_K_M` (`~2.1 GiB` RSS, `6–10 s/step` *(proj.)*) grounded on OWLv2 text hits | Fits comfortably inside `7.5 GiB` free RAM with identical graph & `ModelResolver` contract |

---

## Section 2: Unified Native GGUF + `llama.cpp` Reasoning & Tool-Loop Protocol

### 2.1 Wire & Message Protocol Exploiting Qwen3.5's Native `tokenizer.chat_template`

Because both `Qwen3.5-0.8B` and `Qwen3.5-9B` use the **`qwen35` hybrid architecture** (75% O(1) Gated DeltaNet SSM layers, 25% full-attention KV layers; `full_attention_interval = 4`) and stock `Qwen3.5-9B` enforces stricter Jinja guards than Unsloth-patched `0.8B` (`WS-3` §1.1), every loop execution MUST enforce five strict wire invariants:

1. **Single Immutable `messages[0]` (`role: "system"`):**
   - Emit **at most one** `role: "system"` message at index `0`. Never emit a second `system` message mid-conversation (stock `Qwen3.5-9B` Jinja raises `System message must be at the beginning.`), never emit `role: "developer"` (raises `Unexpected message role.`), and never attach `image_url` parts to `messages[0]` (raises `System message cannot contain images.`).
   - **Zero volatile fields in `messages[0]`:** No `currentTime`, `localTime`, `observationAgeMs`, `battery_v`, active task IDs, or mutable `robot-status.json` dumps. `messages[0]` contains only stable companion identity/persona summary and concise tool-use contract (`~300–450` tokens). Combined with Qwen3.5's `<tools>` preamble (which Jinja injects *before* `messages[0]`), the first `~800–1,000` tokens stay byte-identical across turns and across goals.
2. **Initial `role: "user"` Goal / Wakeup Turn (`messages[1]`):**
   - Stock `Qwen3.5-9B` Jinja raises `No user query found in messages.` if no non-`<tool_response>` `role: "user"` exists.
   - At loop entry, `loop-context-init` appends one `role: "user"` turn containing:
     - Explicit provenance header (`origin: "human" | "body_event" | "autonomy"`, speaker/source, wall-clock timestamp at the *end* of the initial envelope, never in `messages[0]`).
     - The human request (e.g., `"Find my keys"`), body event, or Full Auto curiosity wakeup.
     - One compact baseline snapshot (`~200–350` tokens): body connection/capabilities summary, `SpatialCuriosity` 8-sector summary (`yaw_deg`, `unvisited_sectors`, `blocked_sectors`), active/parked objective ID (if any), and bounded recent dialogue (`<= 6` turns) or retrieved memories (`topK: 3`, only if requested by Triage).
3. **Active Multi-Step Append-Only Loop (`assistant` → `role: "tool"` deltas):**
   - On every iteration while `res.toolCalls.length > 0`:
     - Append the assistant message **verbatim**, preserving `content`, `reasoning_content`, and `tool_calls`:
       ```json
       {
         "role": "assistant",
         "content": "",
         "reasoning_content": "<verbatim model thinking>",
         "tool_calls": [{ "id": "call_01", "type": "function", "function": { "name": "sense_environment", "arguments": "{\"capture_photo\":true,\"owlv2_queries\":[\"keys\",\"keychain\"]}" } }]
       }
       ```
       Omitting `reasoning_content` mid-goal causes `llama-server` to roll back to an earlier hybrid checkpoint and wipes working spatial hypotheses (`WS-3` Experiment C4).
     - Execute each tool call via its existing canonical owner and append **ONLY the compact incremental delta** as `role: "tool"` (`tool_call_id` matching `tc.id`).
     - When returning a camera frame on multimodal models (`capabilities.includes('image')`), attach the JPEG directly inside `role: "tool"` using typed content parts:
       ```json
       {
         "role": "tool",
         "tool_call_id": "call_01",
         "content": [
           { "type": "text", "text": "{\"frame_id\":\"f_412\",\"yaw_deg\":0,\"sector\":0,\"detections\":[],\"curiosity\":{\"unvisited\":[1,2,3,4,5,6,7],\"blocked\":[]}}" },
           { "type": "image_url", "image_url": { "url": "data:image/jpeg;base64,..." } }
         ]
       }
       ```
       Verified live in `WS-3` Experiment C1: `llama-server` runs `oaicompat_content_load_media` before Jinja, Qwen3.5's `render_content` macro accepts typed arrays on `role: "tool"`, and Step `N+1` reuses **100% of cached `<|image_pad|>` embeddings** (`949.74 ms → 99.09 ms`, `9.58×` faster prefill).
4. **Automatic Historical `<think>` Pruning & Zero-Waste Image Eviction Across User Turns:**
   - During the active goal, `ns.last_query_index` stays pinned on `messages[1]`, so `loop.index0 > ns.last_query_index` keeps all active `<think>` traces intact and achieves **`cache_n = prev_total_tokens - 1` (`~97–100%` hit rate)**.
   - When the goal finishes and a brand-new `role: "user"` turn arrives, `ns.last_query_index` advances automatically and Qwen3.5's Jinja strips all historical `<think>` blocks from earlier goals. Because that boundary already resets the KV suffix after the first assistant turn (`WS-3` Experiment C2), that exact boundary is the **zero-waste moment** to replace completed-goal raw base64 `image_url` parts in prior `role: "tool"` messages with compact text summaries (`[frame f_412: desk at +45°, silver keychain confirmed]`), keeping long sessions well inside `n_ctx`.
5. **Mid-Loop User Steering Injection (Replaces `interpretation.ts` DAG Surgery — Carbon High Guardrail D3):**
   - Because stock `Qwen3.5-9B` Jinja sets `ns.last_query_index` to the last non-`<tool_response>` `role: "user"` message (`lines 67–77, 100–104`), appending mid-goal steering as `role: "user"` would strip active-goal `<think>` spatial deductions and invalidate cached `<|image_pad|>` vision embeddings back to Step 1.
   - Therefore, **additive mid-goal steering** (`"Check the kitchen counter instead"`) is drained from `ExecutionStore` into the returning `role: "tool"` JSON payload (`"live_user_steering": [{ "speaker": "user", "text": "..." }]`), keeping `ns.last_query_index === 1` and preserving **100% of `<think>` + KV/vision cache (`~100 ms` prefill)**. **Goal-replacing interruptions** append a new `role: "user"` turn while simultaneously replacing prior raw base64 `image_url` parts with compact text summaries—eliminating `packages/core/src/environment-interface/interpretation.ts` (108 lines of fragile runtime JSON-DAG surgery).

### 2.2 Exact Compact Tool Suite (6 Tools, ~520 Tokens Total in `<tools>`)

Replacing the `13,118`-char user-prompt schema dump + `20,770`-char monolithic `anyOf` GBNF grammar, the unified loop exposes **6 flat, minimal-schema OpenAI tools** totaling **~500–580 tokens** in `<tools>`, dynamically filtered to advertised body capabilities at loop init:

| # | Tool Name | Minimal JSON Parameter Schema | Return Delta Payload (`role: "tool"`) | Authoritative Backend Mapping (`metahuman` → `Ainekio`) |
|---:|---|---|---|---|
| 1 | `sense_environment` | `{ capture_photo?: boolean, owlv2_queries?: string[], release_search?: boolean, depth?: boolean, curiosity_sectors?: boolean, mark_inspected_track_id?: string }` | `~120–220 tok` JSON `{ frame_id, yaw_deg, sector, detections:[{id,label,conf,bearing_deg,range_m,box}], curiosity:{unvisited,blocked,top_affordance}, depth_clearance_m }` + optional `image_url` JPEG (desktop VLM only) | `capture_photo` → `environment.action {type:"captureImage"}` (`server.py:1210`); cached frame → `environment.visual.read` (`server.py:1803`); `owlv2_queries` → `visual.read {operation:"search", labels}` (`detector_backend.py:363`); `release_search` → `operation:"release"`; `depth` → `depthDemand` + `groundRange` (`depth_motion_worker.py:124`); `curiosity_sectors` → `state.spatialCuriosity` (`spatial_curiosity.py:1`); `mark_inspected_track_id` → `operation:"markInspected"` (`server.py:1789`). |
| 2 | `move_body` | `{ mode: "walk"\|"relative_turn"\|"approach"\|"stop", direction?: "forward"\|"backward"\|"left"\|"right", degrees?: number, meters?: number, target_label_or_id?: string, stop_meters?: number, speed?: number, release_servos?: boolean }` | `~80–120 tok` JSON `{ status, action_id, yaw_delta_deg, distance_m, sector, clearance_m, stall_mask, battery_v, visible_hits }` | `environment-interface/store.ts` (`prepareEnvironmentCommand`) → `Ainekio/Master/gateway/environment_adapter/{server.py,translation.py,action_receipts.py}`: `relative_turn` → closed-loop IMU `locomotionGoal.relativeTurn`; `walk` → `locomotionGoal.distance` (auto `depthDemand`); `approach` → `robot-active-task-mode.json` (`locomotionGoal.approach`, metric/imageRelative with `depthDemand`); `stop` → `stop` / `release {detach}`. |
| 3 | `control_posture_or_expression` | `{ kind: "posture"\|"freestyle_gesture"\|"face_expression"\|"head_pan_tilt", description?: string, expression?: string, pan_deg?: number, tilt_deg?: number }` | `~50–80 tok` JSON `{ status, action_id, applied, worst_joint_err_deg?, stall_mask? }` *(or `{ status:"unsupported_on_body", hint }` if `head_pan_tilt` called on V2)* | `posture` / `freestyle_gesture` → `environment.action {type:"requestMotion", description}` (`server.py:1058` → `:8794/generate` → `:8080` `0.8B` Freestyle LoRA → 50 Hz `NeuralPose`). `face_expression` → `environment.action {type:"faceExpression", expression}` (`body_capabilities.py:18`, independent display lease). `head_pan_tilt` → capability-gated (omitted from tool enum on `v2-12servo` unless a body advertises dedicated head servos). |
| 4 | `speak_aloud` | `{ text: string, mode?: "conversation"\|"inner" }` | `~35–50 tok` JSON `{ queued: boolean, route: "off"\|"local"\|"robot", delivery_id, reason? }` | **Zero hidden TTS calls inside tool code.** Emits `{ text, mode }` strictly on `tool-dispatch.speechText` → visible **`TTS Output` (`tts`)** graph node (`packages/core/src/nodes/output/tts.node.ts`) → `deliverTTSOutput()` (async non-blocking `tts.robot-speech` or `local_tts`). |
| 5 | `delegate_operator` | `{ target: "big_brother_tool"\|"memory_search"\|"background_agent", request: string, agent_id?: string, read_only?: boolean }` | `~60–180 tok` JSON `{ admitted: boolean, work_item_id?, memories?: [...], summary? }` | `big_brother_tool` → async `big-brother-tool-mode.json` (`terminal/client.ts`); `memory_search` → `vector.semantic-search` (on-demand mid-loop recall); `background_agent` → Coordinator dispatch for owner-enabled background agents (`reflector`, `curiosity`, `dreamer`, `workflow.sleep`) on autonomy ticks. |
| 6 | `complete_or_park_objective` | `{ status: "completed"\|"parked"\|"failed"\|"await_user", summary: string, evidence_frame_id?: string, next_hint?: string, speak_final?: string }` | Terminal loop exit (does not invoke LLM again) | **Sole authoritative task-lifecycle terminator.** Commits final status to `ExecutionStore` (replacing `execution-context.node.ts:254-296` hidden mutation and `robot-goal-review-mode.json`), emits `speak_final` (if provided) to visible `tts-out`, and exits to `deliver-reply` + `robot-status-out`. *(If the model returns normal assistant text with no `tool_calls`, `tool-dispatch` treats that identically as `status: "completed"` with that text as the final reply.)* |

### 2.3 Speaking Aloud & Canonical UI Speech Switch Ownership

Per `NODE_WORKFLOW_DESIGN.md:37-41, 137-140` and `ROBOT_BIBLE.md`:

1. **Single Visible Speech Output Owner (`tts` node):** Neither `embodied_tool_dispatch` nor `model_router` may directly invoke `renderRobotSpeech()`, `queueTTS()`, or `prepareEnvironmentCommand({ type: 'speak' })`. Both mid-loop `speak_aloud` calls and terminal spoken replies flow exclusively out of `tool-dispatch.speechText` into the **visible Green `TTS Output` (`tts`)** node (`packages/core/src/nodes/output/tts.node.ts`).
2. **Graph-Level Kill Switch:** Disconnecting the edge into `tts-out` in the Flow Editor silences **100%** of audio output (both mid-loop narration and final answers) without breaking text chat delivery or physical motion.
3. **Canonical UI Switch (`apps/site/src/lib/client/assistant-speech-preference.ts`):** `TTS Output` calls `deliverTTSOutput()` (`tts.node.ts:49-144`), which reads `getSpeechOutputSettings(username)` (`packages/core/src/tts/robot-speech.ts:79-86`):
   - UI `'off'` (`speechDisabled: true`) → immediately returns `{ accepted: false, route, reason: 'Speech is disabled by the main chat speaker control' }` (`tts.node.ts:66-73`).
   - UI `'browser'` (`speechDisabled: false, outputTarget: 'local'`) → dispatches durable `local_tts` to client playback queue (`tts.node.ts:124-143`).
   - UI `'body-control'` (`speechDisabled: false, outputTarget: 'robot'`) → dispatches non-blocking Coordinator `tts.robot-speech` → Kokoro PCM streaming over Environment Bridge (`tts.node.ts:75-101`).
4. **Immediate Barge-In & UI-Off Interruption:** When the user speaks (barge-in) or switches the UI speaker to `'off'`, existing `getTTSQueueState(username).generation` increments (`tts.node.ts:76`), stale queued chunks drop immediately, and `context.abortSignal` aborts any in-flight `llama-server` generation cleanly via `external/llama.cpp/server-cancellation.patch` without leaving slot 0 stuck.
5. **Zero Hidden Speech Cooldowns or Expression Spaghetti:** Remove silent `isQuietHoursNow()` / `90s` autonomous speech suppression hidden inside `context-builder.node.ts:318-319` (pass quiet-hours state as factual context to the model, or gate via explicit owner-configured policy—never silently inside a context builder), and delete all 10 face-expression relay nodes (`6` in `environment-mode.json` + `4` in `robot-goal-review-mode.json`).

### 2.4 Safety, Preemption, Loop Guards & Context Compaction (`AGENTS.md`-Compliant Split)

Per `AGENTS.md` (*"Distinguish a new behavioral restriction from repairing an already requested command contract"* and *"Any new safety mechanism, runtime check, guard, verification gate, or fallback requires explicit authorization from the owner"*), we strictly separate **existing authorized contracts** from **new proposed guardrails requiring Owner approval in Section 7**:

1. **Existing Authorized Contracts (Preserve & Repair — No New Restrictions):**
   - **Human Stop / Release / Preemption:** Human `"stop"` / `"release"` or UI Stop triggers `AbortController` (`server-cancellation.patch` cancels active `llama-server` generation immediately) and dispatches `environment.action { type: "stop" | "release" }` through `environment-interface/store.ts`, cancelling owned Coordinator work while preserving `outcome_unknown` receipts honestly.
   - **Hardware Thermal Fuse / E-Stop / Faults:** Body Control & V2 P4 firmware independently own the thermal `jam_enabled` fuse and `_await_motion_with_stall_abort` (`ROBOT_BIBLE.md:81-87`). When Body Control reports `stall_mask`, thermal cut, e-stop, or body disconnect, `tool-dispatch` immediately surfaces that exact structured error in the `role: "tool"` delta (and aborts the physical step without retrying blindly).
   - **No Hardcoded Elapsed-Time Cutoffs:** Zero wall-clock inference or graph-execution timers (`AGENTS.md` Execution & Concurrency).
   - **Factual Duplicate-Call Evidence Annotation:** If the model emits an identical `(tool_name, canonical_args)` call whose prior invocation already failed or produced unchanged sensor state, `tool-dispatch` includes accurate factual metadata (`duplicate_of_call_id`, `previous_status`, `unchanged_since_frame_id`) inside the `role: "tool"` delta so the LLM sees the repetition and pivots.
2. **New Proposed Runtime Guards (Require Explicit Owner Approval — Section 7 Gate #3):**
   - **Per-Activation Tool-Step Cap (`maxSteps`, proposed default `12` for human multi-step, `8` for autonomy tick):** Replaces `MAX_GOAL_CONTINUATION_STEPS = 6` (hardcoded in `loop-detection.ts`) and `environment-mode.json`'s unbounded `maxLoopIterations: 0`. Editable as a node property on `tool-dispatch` (with `0` = owner-selected unbounded).
   - **Duplicate-Failed-Tool Circuit Breaker (proposed default: `3` consecutive identical failed calls):** After 2 factual annotations, a 3rd consecutive identical failed `(tool, args)` call forces loop termination with `status: "failed"` + explicit error report to the user rather than burning GPU tokens indefinitely.
   - **Prefix-Preserving Rolling Context Compaction at `80%` of Live `n_ctx`:** Queries real serving `n_ctx` from `llama-server` `/props?model=...` (not stale `262144` in `etc/llm-backend.json`). Before compaction ever fires, the loop relies on zero-loss levers: (a) Qwen3.5's automatic old-`<think>` stripping on new user turns, and (b) replacing completed-goal raw base64 `image_url` frames with text summaries. Only if an *intra-goal* trajectory exceeds `80%` of live `n_ctx` (e.g., `>13,107` tokens at `ctx-size = 16384`) does compaction summarize the middle `messages[2..k-2]` into one compact `[Prior Search Summary]` user/tool checkpoint while keeping `messages[0]` (`system` + `<tools>`) and the latest 2 tool turns verbatim. Until Owner approves Gate #3, the runtime reports real `prompt_tokens / n_ctx` telemetry honestly without silently dropping context.

---

## Section 3: Hierarchical Model Architecture (`0.8B` Fast Specialists + `9B` / Distilled `2B`/`0.8B` Tool Loop)

### 3.1 Two-Speed Routing Over the Shared `:8080` `llama-server` Router

All model selection strictly routes through semantic roles in `packages/core/src/model-roles.ts` and `ModelResolver` (zero hardcoded model IDs or adapter paths in runtime code). Both `qwen3.5:9b` and `environment-0.8b-base` run as distinct workers with independent slot 0 KV caches behind the shared `:8080` `llama-server` router (`~/.config/llama.cpp/models.ini`), which naturally prevents `0.8B` fast triage/reflex/Freestyle calls from evicting `9B`'s hot multi-step KV + `<|image_pad|>` cache (`WS-3` §4.2).

1. **Fast Lane (`environment-0.8b-base` on `:8080`, `:0` hot-swapped LoRAs, `enableThinking: false`):**
   - **3-Way Triage (`role: "orchestrator"`, distilled Triage LoRA, `<250 ms` GPU):** Replaces the brittle 11-flag `intent-distilled-v34` schema (which forced blind prediction of `needsGoalReview`, `taskPlanner`, `taskContext`, `conversationContext`). Outputs `<15` tokens: `{ route: "simple_chat" | "one_shot_action" | "multi_step_loop", needsMemory: boolean }`. Fixes `embodied-enactment-cases.ts:936-966` so all search/explore/multi-step prompts (`"Find my keys"`, `"Check if the door is closed"`) deterministically route to `multi_step_loop`.
   - **1-Shot Action (`role: "environmentActionSelector"`, tightened `task-distilled` LoRA, `~450 ms` GPU):** Handles unambiguous single-step physical/display commands (`"wave"`, `"sit"`, `"bow"`, `"turn left 90"`, `"stop"`, `"take a photo"`). Never runs on visual search or open-ended goals; emits one direct tool call (`move_body`, `control_posture_or_expression`, or `sense_environment`) without waking `9B` or loading `9B`'s `876 MB` `mmproj-F16.gguf`.
   - **Fast Reflex (`role: "lightweight"`, unadapted `0.8B`):** Keeps `fast-body-event-mode.json` (`tipped`, `rapid_movement`, `servo_stall`, `~175–300` tok) untouched on the resident `0.8B` slot.
   - **Freestyle Choreography (`freestyle-curriculum-20261124-gait4` `:0` LoRA, 0-byte system prompt):** Invoked by Ainekio Body Control (`:8794/generate` → `:8080`) whenever `control_posture_or_expression` calls `requestMotion`, feeding 50 Hz closed-loop `NeuralPose`.
2. **Deep Embodied Loop Lane (`role: "planner"` or `"autonomy"` via `ModelResolver` — One Unified Contract):**
   - **Desktop GPU Profile (`RTX 4080 16,376 MiB`):**
     - Maps the loop role to `qwen3.5:9b` (`Q4_K_M`, `enableThinking: true`, `mmproj-F16.gguf` on-demand).
     - Raise `models.ini` `[qwen3.5:9b]` `ctx-size` from `8192` → **`16384`** (only **`+109 MiB` VRAM**) or **`32768`** (only **`+326 MiB` VRAM**) thanks to Qwen3.5's 75% O(1) SSM layers (`WS-4` §4.1), and align `etc/llm-backend.json` `contextWindow` to match.
     - Quantize `[environment-0.8b-base]` from unquantized `base.BF16.gguf` (`1.5 GB`) → **`Q8_0`** (`~0.85 GB`), reclaiming **`~0.7 GiB` VRAM** so raising `9B` context window is **net VRAM-negative** (`~6.6–7.5 GiB` active vs. `~7.5–8.5 GiB` today, leaving `>5.5 GiB` headroom even with desktop Blender/Firefox + on-demand `mmproj` + `MoGe-2`/`OWLv2`).
   - **Weak CPU / Edge SBC Profile (`Radxa Dragon Q6A`, `11.288 GiB` RAM, `~7.5 GiB` Free):**
     - Maps the **exact same `ModelResolver` role** to a purpose-trained **`r=32, α=32` prompt-distilled `Qwen3.5-2B Q4_K_M`** (`~2.1 GiB` RSS, `6–10 s/step` *(proj.)*, `~70–85%` multi-step accuracy *(proj.)*) or **`Qwen3.5-0.8B Q4_K_M / Q8_0`** (`~0.9–1.2 GiB` RSS, `2.5–4.5 s/step` *(proj.)*, `~50–70%` bounded 2–4 step accuracy *(proj.)*) Tool-Loop LoRA trained via `brain/training/environment-action-selector/train.ts` (`train_on_responses_only: true`) on 1,500–3,000 verified `9B` multi-turn `<think>` + `<tool_call>` trajectories (`WS-4` §5.2).
     - **Critical edge perception leverage:** On CPU/SBC profiles (`capabilities: ['text']`, omitting per-step `mmproj`), `sense_environment(owlv2_queries=["keys"])` runs Body Control's **`RT-DETRv2 + OWLv2 + MoGe-2 + SpatialCuriosityTracker`** and returns structured bounding boxes, bearings, metric range, and 8-sector clearance directly as `~150` tokens of JSON text—so small models never hallucinate visual coordinates or pay multi-second CPU vision encoding on every turn!

### 3.2 Concrete End-to-End Walkthrough #1: `"Find My Keys"` (Reactive Mode, Full Auto OFF)

**Scenario:** User says `"Find my keys"` via microphone or chat. Keys are on a desk in sector 2 (`+90°` left), `1.1 m` away.

| Step | Component / Tool Call | Model & Cache State | Prompt + Delta Tokens | Est. LLM Latency (RTX 4080) | Today's Broken Flow (Comparison) |
|---:|---|---|---:|---:|---|
| **0** | `fast-triage` (`orchestrator`, `0.8B` Triage LoRA) | `0.8B`, `thinking=false` | `~65` tok (`35c` distilled sys + user text) | **`~0.22 s`** | `intent-distilled-v34` predicts `needsGoalReview: false` → **multi-step search killed before camera check!** |
| **1** | `loop-context-init` → `reasoning-model` Turn 1 → `sense_environment(capture_photo=true, owlv2_queries=["keys","keychain","metal keys"], curiosity_sectors=true)` | `9B` cold user turn (`<tools>` cached: `~257` tok) | `~1,150` prefill (`~893` eval) + `~110` decode | **`~1.9 s`** | Rebuilds `34,440c` (`~8,610` tok, overflows 8K!), runs blind `visual` walk straight forward with no OWLv2 & no depth. |
| **2** | Body Control captures XGA JPEG + runs OWLv2 `"keys"` + `SpatialCuriosity` → returns `role: "tool"` delta (`0` hits in sector 0; `unvisited: [1..7]`, `blocked: [7]`) + `image_url` → `reasoning-model` Turn 2 → `move_body(mode="relative_turn", degrees=90)` | `9B`, **`~98%` KV hit** (vision tokens encoded once) | `~180` text + `~700` image prefill + `~115` decode | **`~2.3 s`** (incl. image encode) | `execution-context.node.ts:254-283` auto-completes on receipt, OR `conversation-model` (`9B`) speaks aloud prematurely. |
| **3** | Body Control executes closed-loop IMU `+90°` turn + fresh OWLv2 frame → returns `role: "tool"` delta (`sector: 2`, OWLv2 hit: `label:"keychain", conf:0.47, bearing:+11°, range_m:1.12`) → `reasoning-model` Turn 3 → `speak_aloud("I think I spot them by the desk, heading closer to check.")` + `move_body(mode="approach", target_label_or_id="keychain", stop_meters=0.40)` | `9B`, **`~99%` KV + vision hit** (`prompt_ms ~102 ms`!) | **`~165` incremental prefill** + `~130` decode | **`~1.8 s`** (speech streams concurrently via `tts-out`!) | Even if Goal Review ran, `execution-event-wait.node.ts:84` wiped `userMessage` → **hard-aborted at Step 2 in Reactive mode!** |
| **4** | `robot-active-task-mode` completes metric `approach` (`depthDemand` active, stops at `0.38 m`) → `reasoning-model` Turn 4 → `sense_environment(capture_photo=true, release_search=true)` → confirms silver keychain visually in close-up JPEG | `9B`, **`~99%` KV hit** (`~102 ms`) → Turn 5 encodes close-up JPEG (`~950 ms`) | `~140` + `~700` close-up image + `~120` decode | **`~2.1 s`** | Unreachable in Reactive mode; in Full Auto requires 6–7 cold calls/step (`~30–36K` tok/step, `15–30 s/step`). |
| **5** | `reasoning-model` Turn 5 → `complete_or_park_objective(status="completed", evidence_frame_id="f_419", speak_final="Found your keys on the right edge of the desk!")` → `tts-out` + `deliver-reply` + `robot-status-out` | `9B`, **`~99%` KV hit** (`~99 ms`!) | **`~110` incremental prefill** + `~95` decode | **`~1.4 s`** | — |
| **Total** | **1× `0.8B` Triage + 5 KV-cached `9B` turns (1 continuous mind)** | **~96% avg intra-goal KV reuse** | **~3,500 total evaluated tokens across entire 5-step search** | **`~9.7 s` total LLM time** *(excl. physical walk)* | **Reactive: Failed (`~0%`). Full Auto: `~150,000+` tokens & `75–150 s` LLM time across 30+ cold calls!** |

### 3.3 Concrete End-to-End Walkthrough #2: `Full Auto` Exploration & Goal Continuation

Per `ROBOT_BIBLE.md:67-73` (*"Full Auto continuously chooses and carries out meaningful self-directed activity while enabled. It can muse, reason, pursue tasks, trigger agents, move, or run the Sleep workflow. Doing nothing... is not valid Full Auto behavior"*):

1. **Event-Driven Admission (No `fs.watch(logs/run/queue)` Storm):** `brain/agents/active-operator/core.ts` triggers ONLY on explicit domain events (new body connection/environment condition, user silence/idle timer, or completion of a prior autonomous goal)—never on `work-items.sqlite` WAL writes—and obeys exponential failure observability/backoff instead of spinning on HTTP 400 errors.
2. **Thin Trigger Entry (`0` Redundant `9B` Calls):** Active Operator invokes the simplified 5-node `robot-autonomy-controller-mode.json` (0 LLM calls; reads `task-catalog` once without duplicate `activity-history` scan, reads `active-desires` + `SpatialCuriosity` unvisited sectors) → calls `environment-mode.json` via visible `workflow_call` with `origin: "autonomy"` (bypassing `fast-triage` and `fast-one-shot`).
3. **One Unified KV-Cached Mind Chooses & Executes:** `reasoning-model` receives the compact autonomy baseline in `messages[1]` (unvisited `SpatialCuriosity` sectors `affordances`, parked/active objectives, enabled background agent catalog, quiet-hours/battery facts):
   - **If exploring physically:** Calls `move_body(relative_turn)` → `sense_environment(curiosity_sectors=true)` → `move_body(approach)` → `sense_environment(mark_inspected_track_id=...)` in a single KV-cached loop (`~102 ms` prefill/step), calling `speak_aloud` only if it genuinely decides to share something with the owner.
   - **If choosing musing, background agent, or Sleep:** Calls `delegate_operator(target="background_agent", agent_id="reflector" | "curiosity" | "sleep")` or `complete_or_park_objective(status="completed", summary="...")` directly in **1 LLM call (`~1,200` tokens)** instead of **6–7 cold LLM calls (`~36,465` tokens)**!
   - **If continuing a parked multi-step objective:** Resumes directly with the parked `next_hint` and `evidence_frame_id` in `messages[1]` without bouncing through `Active Operator #1 → Active Operator #2 → Intent → Vision → Goal Review → Conversation`.

---

## Section 4: Visible, Simplified Node-Workflow Graph Topologies (`NODE_WORKFLOW_DESIGN.md` Compliant)

Every graph below strictly enforces `NODE_WORKFLOW_DESIGN.md`'s left-to-right data-flow layout, visible-operations rule (zero hidden LLM/TTS/buffer calls), single-writer outputs, and canonical functional palette:
- **Blue (`#60a5fa`):** Inputs & source reads · **Purple (`#c084fc`):** Memory search · **Cyan (`#22d3ee`):** Context assembly · **Amber (`#fbbf24`):** Routing · **Red (`#ef4444`):** LLM inference · **Orange (`#fb923c`):** Tool execution · **Indigo (`#818cf8`):** Child workflow calls · **Green (`#4ade80`):** Outputs, TTS & persistence.

### 4.1 Redesigned `etc/cognitive-graphs/environment-mode.json` (`43n / 166e` → `12n / 18e`)

#### Justification for Single New Reusable Node Type (`NODE_WORKFLOW_DESIGN.md:25-29`)
- **Proposed Node Type:** `embodied_tool_dispatch` (**Category:** `skill` / **Color:** Orange `#fb923c`).
- **Missing Responsibility:** Executing OpenAI-standard `tool_calls[]` returned by `model_router` through existing canonical owners (`environment-interface/store.ts`, `robot-active-task-mode.json`, `big-brother-tool-mode.json`, `vector.semantic-search`), appending compact `role: "tool"` deltas (including multimodal `image_url` frames) to the append-only `messages[]` array, draining mid-loop `user_steering`, emitting `speechText` to the visible `TTS Output` node, and setting `hasMoreSteps` to drive the visible `loop: true` edge back to `model_router`.
- **Why Existing Nodes Cannot Express It:** Existing `environment_action_parser` / `environment_task_planner` parse the legacy 20.7 KB `anyOf` `program` JSON schema (and hide an illegal LLM call), cannot append `role: "tool"` messages to an active trajectory, and forced 4× `execution_context` + 2× `execution_event_wait` + recursive 43-node re-entry.
- **Reuse Across Workflows:** Directly reusable as the standard tool-execution counterpart to `model_router` in `environment-mode.json`, unified `dual-mode.json` (chat + operator tools), and any future tool-calling graph—while **deleting 10+ obsolete environment/operator node types** (net catalog reduction).

#### Target 12-Node / 18-Edge Topology (Mermaid)

```mermaid
flowchart LR
    %% Column 1: Inputs & Reads
    TI["1. Turn Input\n(environment_turn_input)\nBlue #60a5fa"]
    RS["2. Robot & Curiosity State\n(environment_bridge_input)\nBlue #60a5fa"]
    CH["3. Recent Dialogue\n(conversation_history)\nBlue #60a5fa"]
    MS["4. Memory Search\n(memory_router, cond.)\nPurple #c084fc"]

    %% Column 2: Fast Triage & Fast 1-Shot Lane
    FT["5. Fast 3-Way Triage\n(orchestrator_llm, 0.8B)\nRed #ef4444"]
    RB["6. Lane Switch\n(route_switch)\nAmber #fbbf24"]
    FO["7. Fast 1-Shot Action\n(model_router, 0.8B LoRA)\nRed #ef4444"]

    %% Column 3: Append-Only Context Init & Native Tool Loop
    CI["8. Loop Context Init\n(environment_context_builder)\nCyan #22d3ee"]
    RM["9. Reasoning Model\n(model_router, 9B / Distilled 2B)\nRed #ef4444"]
    TD["10. Tool Dispatch & Delta\n(embodied_tool_dispatch)\nOrange #fb923c"]

    %% Column 4: Visible Single-Owner Outputs
    TTS["11. TTS Output\n(tts, when: speechText)\nGreen #4ade80"]
    DR["12. Deliver & Persist\n(workflow_call -> env-conversation)\nIndigo #818cf8\n+ robot_status_out (Green)"]

    %% Edges (18 total, clean left-to-right + 1 explicit loop edge)
    TI -->|"message, origin"| FT
    TI -->|"message, origin"| CI
    RS -->|"observation, caps, curiosity"| FO
    RS -->|"observation, caps, curiosity"| CI
    CH -->|"recentTurns"| CI
    FT -->|"needsMemory"| MS
    MS -->|"memories"| CI
    FT -->|"route"| RB
    RB -->|"when: one_shot_action"| FO
    RB -->|"when: multi_step / chat"| CI
    FO -->|"single toolCall"| TD
    CI -->|"messages[0..1], tools"| RM
    RM -->|"content, thinking, toolCalls"| TD
    TD -->|"when: speechText\n(mid-loop & final)"| TTS
    TD -->|"dispatched intents"| TW["10b. Tool Wait & Delta\n(embodied_tool_wait)\nOrange #fb923c"]
    TTS -->|"control"| TW
    TW -->|"LOOP (when: hasMoreSteps):\nappended messages[]"| RM
    TW -->|"when: done (finalReply)"| DR
    TW -->|"when: done (taskStatus)"| RS_OUT["robot-status-out\n(robot_status_out)\nGreen #4ade80"]

    style TI fill:#1e3a5f,stroke:#60a5fa,color:#fff
    style RS fill:#1e3a5f,stroke:#60a5fa,color:#fff
    style CH fill:#1e3a5f,stroke:#60a5fa,color:#fff
    style MS fill:#3b1f54,stroke:#c084fc,color:#fff
    style FT fill:#5c1d1d,stroke:#ef4444,color:#fff
    style RB fill:#5c4514,stroke:#fbbf24,color:#fff
    style FO fill:#5c1d1d,stroke:#ef4444,color:#fff
    style CI fill:#13434d,stroke:#22d3ee,color:#fff
    style RM fill:#5c1d1d,stroke:#ef4444,color:#fff
    style TD fill:#5c2d14,stroke:#fb923c,color:#fff
    style TW fill:#5c2d14,stroke:#fb923c,color:#fff
    style TTS fill:#164728,stroke:#4ade80,color:#fff
    style DR fill:#272963,stroke:#818cf8,color:#fff
    style RS_OUT fill:#164728,stroke:#4ade80,color:#fff
```

*(Note on exact node count & Carbon High Guardrails D1 + D2: Using existing `when:` edge predicates on `FO` and `CI` [no `route_switch` needed] yields **12 nodes** with a 2-pass `embodied_tool_dispatch` + `perIteration` TTS leaf support in `graph-executor.ts`, OR **13 visible nodes / 19 edges** using the explicit 2-step `tool-dispatch -> [tts-out] -> tool-wait` loop body shown above [down from **43 nodes / 166 edges**]. Placing `tts-out` inside `[RM .. tool-wait]` ensures: (1) `graph-executor.ts`'s `scheduleLoopIteration()` executes mid-loop `speak_aloud` immediately on every step instead of deferring `tts-out` as a post-loop `outputPathNode`, and (2) `tool-dispatch` commits `nodeExecution.dispatch()` outbox rows cleanly before `tool-wait` throws `waitForEvent()` `GraphInterrupt`!)*

#### Node-by-Node Contract Table (`environment-mode.json`, 12 Nodes)

| # | Node ID | Node Type | Color | Key Ports (In → Out) | Architectural Guarantee |
|---:|---|---|---|---|---|
| 1 | `turn-input` | `environment_event_request` (simplified) | Blue `#60a5fa` | `(context: human / body_event / autonomy)` → `message, origin, sessionId` | Single unified entry; absorbs `user-input`, `robot-operator-input`, and `body-event-trigger-mode.json`. |
| 2 | `robot-state` | `environment_bridge_input` | Blue `#60a5fa` | `()` → `observation, capabilities, curiosity, liveStatus` | Single live status + bridge read per pass (replaces triple `readRobotStatusLive()` + 4× `execution_context`). |
| 3 | `conversation-history` | `conversation_history` | Blue `#60a5fa` | `when: origin !== 'one_shot'` → `messages` (bounded `limit: 6`) | Read once at loop entry only; never re-serialized per step. |
| 4 | `memory-search` | `memory_router` | Purple `#c084fc` | `when: fast-triage.needsMemory` → `memories` (`topK: 3`) | Runs once asynchronously only when Triage requests long-term memory. |
| 5 | `fast-triage` | `orchestrator_llm` (`0.8B` `orchestrator`) | Red `#ef4444` | `when: origin === 'human'` → `route, needsMemory` | `<250 ms` 3-way route (`simple_chat \| one_shot_action \| multi_step_loop`). Skipped on `origin === 'autonomy'`. |
| 6 | `fast-one-shot` | `model_router` (`0.8B` `environmentActionSelector`) | Red `#ef4444` | `when: route === 'one_shot_action'` → `toolCalls` | `<450 ms` direct 1-shot dispatch (`"sit"`, `"wave"`, `"turn left 90"`); never wakes `9B`. |
| 7 | `loop-context-init` | `environment_context_builder` (simplified) | Cyan `#22d3ee` | `turn, robotState, history, memories` → `messages[0..1], tools` | Runs **ONCE** per activation. Immutable `messages[0]` (zero timestamps, zero 13 KB schema dump); 6 compact tools (`~520` tok). |
| 8 | `reasoning-model` | `model_router` (upgraded) | Red `#ef4444` | `messages, tools` → `content, thinking, toolCalls, finishReason, timings` | Native GGUF/`llama.cpp` tool loop (`9B` GPU / distilled `2B`/`0.8B` CPU via `ModelResolver`). `95–99%` KV hit on iterations 2..N. |
| 9 | `tool-dispatch` | `embodied_tool_dispatch` (**NEW**, Orange) | Orange `#fb923c` | `toolCalls, content, thinking` → `messages (loop), hasMoreSteps, speechText, finalReply, taskDecision` | Executes 6 canonical tools, appends `role: "tool"` deltas + `image_url`, drains `user_steering`, drives visible `loop: true` edge back to `reasoning-model`. |
| 10 | `tts-out` | `tts` | Green `#4ade80` | `when: tool-dispatch.speechText` → `delivery` | **Sole TTS owner** (mid-loop `speak_aloud` + final speech). Strictly obeys `assistant-speech-preference.ts` (`off \| browser \| body-control`). Disconnecting silences all speech. |
| 11 | `deliver-reply` | `workflow_call -> environment-conversation-mode` | Indigo `#818cf8` | `when: tool-dispatch.done && finalReply` → `delivered` | Explicit visible child call owning `conversation_buffer`, `memory_capture`, `environment_send_text`, and `stream_writer` (removes `tts` duplication inside child so speech never fires twice). |
| 12 | `robot-status-out` | `robot_status_out` | Green `#4ade80` | `when: tool-dispatch.done` → `persisted` | **Sole `robot-status.json` projection writer** (replaces all 4 competing writers). |

### 4.2 Unified `Full Auto` Trigger (`robot-goal-review-mode` DELETED; `robot-autonomy-controller-mode` `26n → 5n, 0 LLM`)

- **`robot-goal-review-mode.json` (19 nodes / 38 edges): `DELETE` completely.** The KV-cached `reasoning-model` sees tool results directly inside `role: "tool"` and terminates via `complete_or_park_objective`.
- **`robot-autonomy-controller-mode.json` (`26n / 62e / 2×9B` → `5n / 5e / 0 LLM` — Option B, Recommended Primary):**
  ```mermaid
  flowchart LR
      RI["1. Autonomy Input\n(robot_operator_input)\nBlue #60a5fa"]
      TC["2. Task & Curiosity Catalog\n(robot_autonomy_task_catalog)\nBlue #60a5fa"]
      AD["3. Active Desires\n(active_desires, limit:5)\nBlue #60a5fa"]
      ENV["4. Run Embodied Loop\n(workflow_call -> environment-mode)\nIndigo #818cf8\norigin='autonomy'"]
      IO["5. Autonomy Inner Log\n(inner_dialogue_buffer)\nGreen #4ade80"]

      RI --> ENV
      TC -->|"catalog + single activity read"| ENV
      AD -->|"desires"| ENV
      ENV -->|"autonomySummary"| IO

      style RI fill:#1e3a5f,stroke:#60a5fa,color:#fff
      style TC fill:#1e3a5f,stroke:#60a5fa,color:#fff
      style AD fill:#1e3a5f,stroke:#60a5fa,color:#fff
      style ENV fill:#272963,stroke:#818cf8,color:#fff
      style IO fill:#164728,stroke:#4ade80,color:#fff
  ```
  - **Zero LLM calls** in this trigger graph (eliminates BOTH `9B` calls in `robot-autonomy-controller-mode.json`, eliminates ungated 5-section persona duplication, eliminates double `readRobotAutonomyActivity` SQLite scan, eliminates 10/24 truncated JSON failures, and eliminates competing status writers).
  - **Option A Alternative (Maximum Graph Reduction, `-1` additional graph):** Wire `task-catalog` and `active-desires` conditionally (`when: origin === 'autonomy'`) directly into `environment-mode.json#loop-context-init` and retire `robot-autonomy-controller-mode.json` completely. Option B is recommended first because it keeps `environment-mode.json` clean at 12 nodes and preserves the existing `workflow.robot-autonomy-controller` Coordinator handler contract with zero disruption.

### 4.3 Fixed Unified Chat Graph (`dual-mode.json` Absorbing `agent-mode`, `emulation-mode`, `response-pipeline`)

Per `AGENTS.md` (*"Do not replace LLM decisions with keyword rules"*):
- **Delete `operator_eligibility` (`packages/core/src/nodes/routing/operator-eligibility.node.ts:51-54`)** whose substring matcher (`create|write|update|delete|run|execute|search|find|list|show|get`) falsely triggers unrestricted CLI execution on words like `"forget"`, `"running"`, `"listening"`, `"creative"`, and `"showed"`, and whose `session_context`/`system_settings`/`auth_check` inputs are dead wires.
- **Delete `claude_full_task` (`packages/core/src/nodes/operator/claude-full-task.node.ts`)** (duplicate Big Brother path) and the 8-LLM `quality_scorer` / `feedback_router` refinement loop in `dual-mode.json`.
- **Unified `dual-mode.json` (`~10 nodes / 13 edges`):**
  1. `user-input` (Blue) + `conversation-history` (Blue) + `persona-loader` (Blue)
  2. `semantic-triage` (`orchestrator_llm`, Red, `0.8B` `orchestrator`, `enableThinking: false`) → outputs `{ needsMemory, needsOperatorTool }` (strictly LLM-selected, zero keyword heuristics!).
  3. `memory-router` (Purple, `when: needsMemory`) + `big-brother-tool` (`big_brother_tool_request` → `big-brother-tool-mode.json`, Orange, `when: needsOperatorTool && modeAllowsTools`).
  4. `context-builder` (Cyan, immutable `messages[0]` system prompt) → `chat-model` (`model_router`, Red, `role: "persona"`) → `deliver-reply` (`workflow_call -> environment-conversation-mode`, Indigo, sharing the exact same buffer + memory + TTS + Cockpit text + stream writer owner as `environment-mode.json`, replacing copy-pasted 11-node I/O tails across `agent-mode`, `dual-mode`, and `emulation-mode`).

---

## Section 5: Core Engine, Provider & Runtime Surgical Fixes

All edits below are strictly read-only specifications pinned to verified file paths and line numbers.

### 5.1 Native Tool-Calling & `llama.cpp` Provider Plumbing (6 Files)

1. **`packages/core/src/providers/types.ts`**
   - **Lines 24–27 (`ProviderMessage`):** Extend `role` to `'system' | 'user' | 'assistant' | 'tool'`; allow `content: ProviderMessageContent | null` (only valid when `role === 'assistant'` and `tool_calls?.length > 0`); add optional `tool_call_id?: string`, `name?: string`, `reasoning_content?: string`, and `tool_calls?: ProviderToolCall[]` (`{ id: string; type: 'function'; function: { name: string; arguments: string } }`).
   - **Lines 142–146 (`inspectProviderMessages`):** Allow `message.content === null || message.content === undefined` when `message.role === 'assistant' && Array.isArray(message.tool_calls) && message.tool_calls.length > 0`; validate `role: 'tool'` messages include non-empty `tool_call_id` and allow typed `ProviderContentPart[]` (including validated `image_url` data URLs) on `role: 'tool'`.
   - **Lines 179–228 (`ProviderOptions` & `ProviderResponse`):**
     - Add to `ProviderOptions`: `tools?: ProviderToolDefinition[]`, `toolChoice?: 'auto' | 'required' | 'none' | { type: 'function'; function: { name: string } }`, `parallelToolCalls?: boolean`, `cachePrompt?: boolean`, `idSlot?: number`.
     - Add to `ProviderResponse`: `toolCalls?: ProviderToolCall[]`, `finishReason?: string`, `timings?: { cacheN?: number; promptN?: number; promptMs?: number; predictedN?: number; predictedMs?: number }`.

2. **`packages/core/src/providers/llama-cpp.ts`**
   - **Lines 162–169 (`/lora-adapters` round-trip cache):** Cache `getLlamaCppAdapters(config)` per `(endpoint, model)` with a TTL/invalidation on HTTP error or adapter-not-found retry, eliminating a blocking `GET /lora-adapters` HTTP round-trip on every `0.8B` specialist call.
   - **Lines 174–193 (Request payload):** Forward `...(options.tools?.length ? { tools: options.tools } : {})`, `...(options.toolChoice !== undefined ? { tool_choice: options.toolChoice } : {})`, `...(options.parallelToolCalls !== undefined ? { parallel_tool_calls: options.parallelToolCalls } : {})`, `cache_prompt: options.cachePrompt ?? true`, and `...(options.idSlot !== undefined ? { id_slot: options.idSlot } : {})`. Note: do NOT combine `response_format` JSON schema with `tools` on the same call (let `llama-server`'s `qwen3-coder` lazy PEG grammar own tool-call structure).
   - **Lines 197–199 (Critical tool-call blocker):** Change empty-content throw to accept valid tool-call responses:
     ```ts
     const toolCalls = Array.isArray(message?.tool_calls) ? message.tool_calls : [];
     const hasContent = typeof message?.content === 'string' && message.content.trim().length > 0;
     if (!hasContent && toolCalls.length === 0) {
       throw new Error(`llama.cpp returned neither assistant text nor tool calls (finish reason: ${choice?.finish_reason || 'missing'})`);
     }
     ```
   - **Lines 200–207 (Eliminate per-call `GET /v1/models` on `qwen3.5:9b` vs `qwen3.5:9B`):** Cache verified `(endpoint, response.model, config.model)` alias pairs (and accept case-normalized alias match verified once against `/v1/models`) so every `9B` call stops paying an extra `GET /v1/models` round-trip.
   - **Lines 213–219 (Return `toolCalls`, `finishReason`, `timings`):** Return `content: typeof message?.content === 'string' ? message.content : ''`, `toolCalls: toolCalls.length ? toolCalls : undefined`, `finishReason: typeof choice?.finish_reason === 'string' ? choice.finish_reason : undefined`, and mapped `timings` from `response.timings` (`cache_n`, `prompt_n`, `prompt_ms`, `predicted_n`, `predicted_ms`).

3. **`packages/core/src/providers/bridge.ts` & `packages/core/src/llm-backend.ts`**
   - **`bridge.ts:405-406` (`callRemoteServerProvider`):** Allow empty `content` when `tool_calls` is present and propagate `thinking`, `toolCalls`, `finishReason`, and `timings` across remote-server and OpenAI/Anthropic/Gemini providers.
   - **`llm-backend.ts`:** Add on-demand read-only `/props?model=...` `n_ctx` query helper (only for already-loaded workers; never wakes idle models on health checks) so the loop runtime knows real serving `n_ctx` (`8192` / `16384` / `32768` from `~/.config/llama.cpp/models.ini:8,36`) rather than stale `262144` from `etc/llm-backend.json:6`.

4. **`packages/core/src/model-router.ts`**
   - **Lines 27–30 (`RouterMessage`):** Mirror `ProviderMessage` (`'tool'`, `tool_call_id`, `tool_calls`, `reasoning_content`, nullable `content`).
   - **Lines 79–94 (`RouterResponse`):** Add `toolCalls`, `finishReason`, `timings`; populate existing dead field `cached: Boolean((providerResponse.timings?.cacheN ?? 0) > 0)` and emit `cacheN` / `promptMs` into the `llm_call` audit record (`lines 274–293`).
   - **Lines 96–113 (`normalizeProviderReasoningResponse`):** Guard the empty-content sentinel with `!providerResponse.toolCalls?.length`:
     ```ts
     const hasToolCalls = Array.isArray(providerResponse.toolCalls) && providerResponse.toolCalls.length > 0;
     return {
       thinking,
       stripped: parsed.stripped || (!hasToolCalls && thinking
         ? '[Response incomplete - thinking exceeded token limit]'
         : ''),
     };
     ```

5. **`packages/core/src/nodes/llm/model-router.node.ts` & `model-router.schema.ts`**
   - Accept optional `tools`, `toolChoice`, `parallelToolCalls`, `cachePrompt` inputs/properties; forward them to `callLLM()`.
   - Return `{ response: response.content, thinking: response.thinking ?? null, toolCalls: response.toolCalls ?? [], finishReason: response.finishReason ?? null, timings: response.timings ?? null }` instead of dropping `thinking` and `toolCalls` at `line 66`.
   - Remove domain-specific `ENVIRONMENT_SELECTOR_JSON_SCHEMA` coupling at `lines 10, 57-59` once `environment_context_builder` passes explicit `tools` / `jsonSchema`.

6. **`packages/core/src/nodes/environment/embodied-tool-dispatch.node.ts` (New Single Tool-Execution Owner)**
   - Implements the 6-tool dispatcher (§2.2), verbatim `assistant { content, reasoning_content, tool_calls }` + `role: "tool"` append, mid-loop `user_steering` drain, factual duplicate-call annotation, optional owner-approved loop guard/compaction, and `speechText` port emission to the visible `tts` node.

### 5.2 Durable Execution & Queue Performance Fixes (4 Files)

1. **Eliminate $O(N^2)$ Cumulative `nodeEntries` Blob Blowup (`packages/core/src/graph-executor.ts:718, 907, 943, 1004` + `packages/core/src/durable-execution/store.ts:1474-1552`):**
   - **Root Cause:** LangGraph's `nodeEntries: Annotation<Array<[string, NodeExecutionState]>>()` re-packs and SHA-256 hashes the entire growing array on every superstep (`durability: 'sync'`), generating **45 checkpoints, 265 writes, `+3.76 MB` of `execution_blobs`, and `603.36 ms`** for 43 no-op nodes (`WS-2` §3.1).
   - **Fix:** Store per-node outputs incrementally in the **already-existing `execution_nodes` table** keyed by `(execution_id, node_id, iteration)`, keeping LangGraph checkpoint state to lightweight `{ queue, counts, completedNodeRefs: Record<string, string>, modelFeedback }` pointers (`<2 KB` constant size, $O(N)$ instead of $O(N^2)$). Cache compiled immutable `StateGraph` topologies by `graphHash` (`graph-executor.ts:651, 715-963`), and remove the robot-domain `import('./environment-interface/display-feedback.js')` leak at `graph-executor.ts:1101-1109`.
2. **Eliminate `78.7%` (`59/75`) `graph.resume` Queue Churn (`packages/core/src/durable-execution/store.ts:1150, 1167, 1170, 1272-1338, 1442`):**
   - **Root Cause:** `deliverActionResult` (`1150`), `deliverEvent` (`1167, 1170`), and `deliverWorkResult` (`1442`) unconditionally call `scheduleResume()` even while a live in-process writer holds an active lease (`status === 'running' && owner && leaseUntil > now`) and immediately consumes events in `graph-executor.ts:983-1000`.
   - **Fix:** Gate `scheduleResume()` (`lines 1272-1289`): if `execution.status === 'running' && execution.owner && (execution.leaseUntil ?? 0) > Date.now()`, **do not insert a `graph_resume` outbox row**! Instead, when the live writer transitions out of `running` to `waiting`/`idle` (or releases its lease), perform one atomic check: if `lastEventSequence > lastProcessedSequence`, schedule a single coalesced `graph_resume`. Once verified in steady state, delete the compensating `filterExecutionLoopChurn()` band-aid in `execution-context.node.ts:111-140` and leave `recovery.ts:61-68` strictly for genuine crash-recovery races.
3. **Scope `executable-version.ts` Hashing & Provide Non-Durable Path for Stateless 1-Step Transforms:**
   - Replace synchronous recursive hashing of every `.ts/.js/.json` under `packages/core/src` (`30 ms` isolated / `253 ms` cold startup) with an explicit contract/schema version manifest.
   - Expose a non-durable execution path in `graph-runtime.ts` for stateless 3-node batch enrichments (`organizer-agent.json`) and retire 1-node LangGraph wrappers (`system-event.json`, `robot-buffer-admission.json`, `robot-display-feedback-mode.json`, `robot-speech-mode.json`).
4. **Index `work-items.sqlite` (`packages/core/src/queue/queue-persister.ts`):** Promote `handler`, `state`, and `created_at` to indexed SQLite columns alongside the JSON document so queue lookups avoid full-table JSON deserialization.

### 5.3 Active-Operator Watcher Storm & Embodied Multi-Step Bug Fixes (4 Files)

1. **`brain/agents/active-operator/core.ts:95-105, 181, 217`:**
   - **Delete `watchDirectory(getQueueStateDir(), () => void assess())` at line 217** (and stop watching raw `logs/run/` SQLite/state-file churn at line 181). Subscribe instead to explicit coarse Coordinator/event-bus domain events (`environment.body_connection_changed`, `environment.condition_trigger`, `autonomy.goal_settled`, idle timer).
   - **Reconcile `inFlightAutonomyDelivery` (`lines 95-101`) with `docs/technical/MAINTAINED_SURFACE.md:267`** (either honor non-blocking Full Auto assessments per doc or update doc with Owner approval) and add explicit error telemetry / failure backoff so HTTP 400 or provider outages never spin in an infinite tight loop.
2. **`packages/core/src/nodes/utility/execution-context.node.ts:254-310` & `execution-event-wait.node.ts:34-86` & `nodes/robot-operator/goal-review-parser.node.ts:151-157`:**
   - **Immediate Interim Fix (Phase 1, before full loop cutover):** Remove durable state mutation (`recordTask`) from `execution-context.node.ts:254-296`, propagate `origin: 'human' | 'autonomy'` across continuations instead of nulling `userMessage` and testing `hasUserInput` (`execution-event-wait.node.ts:84` + `goal-review-parser.node.ts:151-157`), and remove blind `0.8B` `needsGoalReview` gating (`execution-context.node.ts:307`).
   - **Final State (Phase 3 cutover):** Delete `goal-review-parser.node.ts`, retire 3 of 4 `execution_context` clones in `environment-mode.json`, and let `complete_or_park_objective` own terminal task status exclusively.
3. **`packages/core/src/nodes/environment/active-task.node.ts:69-72, 275, 395, 961`:**
   - Include `'visual'` in `stepNeedsDepth` (`lines 69-72`) so MoGe-2 depth is active whenever obstacle clearance is checked (`lines 539-551`).
   - Derive `environment.identify` queue resource from active `ModelResolver` placement instead of hardcoding `resource: 'remote-llm'` (`line 395`), and pass `enableThinking: false` in `environment-interface/active-task.ts:425-458`.
   - Remove competing `projectRobotStatus()` writes (`lines 275, 961`) in favor of single-owner `robot-status-out`.
4. **`packages/core/src/nodes/environment/context-builder.node.ts:318-319, 357-359, 668-683` & `environment-interface/task-selection.ts:366-368`:**
   - Delete lines `668-683` (`13,118`-char `locomotion.programSteps` raw JSON Schema injection into user prompts).
   - Remove redundant `readRobotStatusLive()` (`line 357`) and hidden quiet-hours/cooldown suppression (`lines 318-319`).
   - Move `currentTime`/`localTime` out of leading keys (`task-selection.ts:366-368`) to preserve KV/SSM prefix caching.

---

## Section 6: Complete 39-Graph & Codebase Deletion / Consolidation Manifest

### 6.1 Master Disposition Table — All 39/39 Cognitive Graphs (`etc/cognitive-graphs/*.json`)

Every single `.json` file on disk in `etc/cognitive-graphs/` (verified count: **39 graphs, 355 nodes, 671 edges**) is accounted for below. Target count: **23 surviving graphs** (Option B: keeping 5-node 0-LLM `robot-autonomy-controller-mode.json`), or **22 surviving graphs** (Option A: direct autonomy input port in `environment-mode.json`).

| # | Graph File (`etc/cognitive-graphs/`) | Current (N / E) | Disposition | Target Owner / Action | Target (N / E) |
|---:|---|---:|---|---|---:|
| 1 | `environment-mode.json` | 43 / 166 | **SIMPLIFY** | Unified 2-speed fast-lane + native KV-cached tool loop; absorbs `body-event-trigger-mode` | 12 / 18 |
| 2 | `robot-goal-review-mode.json` | 19 / 38 | **DELETE** | Absorbed into native KV-cached tool loop (`complete_or_park_objective`) | 0 / 0 |
| 3 | `robot-autonomy-controller-mode.json` | 26 / 62 | **SIMPLIFY** *(or MERGE)* | Thin 5-node 0-LLM trigger → `workflow_call(environment-mode)` *(Option A: merge into `environment-mode` → 0/0)* | 5 / 5 |
| 4 | `robot-status-mode.json` | 12 / 19 | **DELETE** | Replaced by deterministic single-writer `ExecutionStore` + `robot-status-live.ts` (0 LLM) | 0 / 0 |
| 5 | `body-event-trigger-mode.json` | 4 / 3 | **MERGE** | Merge into `environment-mode.json` unified `turn-input` (eliminates unbounded buffer bug) | 0 / 0 |
| 6 | `robot-display-feedback-mode.json` | 2 / 1 | **DELETE** | Direct `prepareEnvironmentCommand({type:'faceExpression'})` admission | 0 / 0 |
| 7 | `robot-buffer-admission.json` | 1 / 0 | **DELETE** | Direct validated `robot-buffer` admission (eliminates 51 ms LangGraph wrap) | 0 / 0 |
| 8 | `robot-speech-mode.json` | 1 / 0 | **DELETE** | Direct Coordinator playback admission from `tts.robot-speech` (saves 51 ms TTS latency) | 0 / 0 |
| 9 | `environment-conversation-mode.json` | 6 / 8 | **SIMPLIFY** | Shared outward delivery subgraph (buffer + memory + Cockpit text + stream); absorbs `big-brother-response-mode` | 5 / 6 |
| 10 | `robot-active-task-mode.json` | 2 / 2 | **KEEP** | Physical program step/wait loop (`depthDemand` + `enableThinking:false` fixes) | 2 / 2 |
| 11 | `robot-wake-up-mode.json` | 11 / 17 | **SIMPLIFY** | Restore documented `memory_capture`, fix `actionResults` ref, normalize UI types | 10 / 15 |
| 12 | `fast-body-event-mode.json` | 8 / 16 | **KEEP** | Clean `0.8B` reflex graph (`tipped`, `rapid_movement`, `servo_stall`) | 8 / 16 |
| 13 | `environment-training-curator-mode.json` | 3 / 5 | **KEEP** | Offline Sleep-stage training curator (add strict `jsonSchema`) | 3 / 5 |
| 14 | `dual-mode.json` | 22 / 42 | **SIMPLIFY** | Unified interactive chat graph (0.8B semantic triage + optional `big_brother_tool_request`, drop 8-LLM scorer loop); absorbs `agent-mode`, `emulation-mode`, `response-pipeline` | 10 / 13 |
| 15 | `agent-mode.json` | 20 / 27 | **MERGE** | Merge into unified `dual-mode.json`; delete keyword `operator_eligibility` & `claude_full_task` | 0 / 0 |
| 16 | `emulation-mode.json` | 16 / 20 | **MERGE** | Merge into unified `dual-mode.json` (configurable tool/memory toggles) | 0 / 0 |
| 17 | `response-pipeline.json` | 7 / 27 | **MERGE** | Fold card replies into unified `dual-mode.json` chat action dispatch (Phase 5) | 0 / 0 |
| 18 | `big-brother-response-mode.json` | 7 / 7 | **MERGE** | Merge into shared `environment-conversation-mode.json` delivery subgraph | 0 / 0 |
| 19 | `big-brother-tool-mode.json` | 8 / 11 | **KEEP** | Sole delegated computer/code tool execution owner (`terminal/client.ts`) | 8 / 11 |
| 20 | `system-code-review-mode.json` | 8 / 13 | **KEEP** | Code review graph (move `reportOnly` fallback inside graph) | 8 / 13 |
| 21 | `system-event.json` | 1 / 0 | **DELETE** | Direct validated `SystemBuffer` write in `buffer-admission.ts` (saves 51 ms/event) | 0 / 0 |
| 22 | `desire-generator.json` | 3 / 4 | **SIMPLIFY** | Single combined reinforce+generate pass per cycle (1 run instead of 2) | 3 / 4 |
| 23 | `desire-planner.json` | 10 / 22 | **SIMPLIFY** | Combined `plan_and_review` workflow; absorbs `desire-reviewer.json` | 7 / 12 |
| 24 | `desire-reviewer.json` | 11 / 21 | **MERGE** | Merge into `desire-planner.json` (1 combined alignment+safety structured call) | 0 / 0 |
| 25 | `desire-executor.json` | 7 / 8 | **SIMPLIFY** | Combined `execute_and_evaluate` delegating robot steps to unified `environment-mode`; absorbs `desire-outcome-reviewer` & `desire-checkin` | 7 / 8 |
| 26 | `desire-outcome-reviewer.json` | 7 / 7 | **MERGE** | Merge into `desire-executor.json` (eliminates double review of robot desire steps) | 0 / 0 |
| 27 | `desire-checkin.json` | 3 / 3 | **MERGE** | Merge into `desire-executor.json` evaluation branch | 0 / 0 |
| 28 | `curiosity-mode.json` | 23 / 48 | **SIMPLIFY** | Parameterized branch routing eliminating 14–19 skipped nodes/run | 9 / 14 |
| 29 | `reflector-mode.json` | 14 / 15 | **SIMPLIFY** | Remove duplicate unused `reasoning` buffer/saver nodes (`enableThinking: false`) | 9 / 10 |
| 30 | `dreamer-mode.json` | 10 / 14 | **SIMPLIFY** | Parameterized `mode: 'daydream' \| 'dream'`; absorbs `daydreamer-mode.json` | 8 / 11 |
| 31 | `daydreamer-mode.json` | 8 / 9 | **MERGE** | Merge into `dreamer-mode.json` | 0 / 0 |
| 32 | `train-of-thought.json` | 11 / 13 | **KEEP** | Clean bounded associative thought loop | 11 / 13 |
| 33 | `organizer-agent.json` | 3 / 3 | **SIMPLIFY** | Unified memory/transcript enricher (non-durable batch path); absorbs `audio-organizer.json` | 3 / 3 |
| 34 | `audio-organizer.json` | 3 / 5 | **MERGE** | Merge into `organizer-agent.json` | 0 / 0 |
| 35 | `curator-mode.json` | 5 / 4 | **SIMPLIFY** | Pass runtime params via `context`; remove hardcoded node-ID mutation in `curator/core.ts:244-247` | 5 / 4 |
| 36 | `mood-review.json` | 4 / 4 | **KEEP** | Clean 4-node mood classifier | 4 / 4 |
| 37 | `psychoanalyzer.json` | 2 / 3 | **KEEP** | Clean 2-node Sleep-stage analysis (retire duplicate JSON ledger in `psychoanalyzer/core.ts`) | 2 / 3 |
| 38 | `persona-extraction.json` | 2 / 1 | **KEEP** | Clean 2-node persona extractor | 2 / 1 |
| 39 | `persona-interview-question.json` | 2 / 3 | **KEEP** | Clean 2-node interview question generator | 2 / 3 |
| **ALL** | **39 Graphs Verified** | **355 / 671** | **10 KEEP · 13 SIMPLIFY · 10 MERGE · 6 DELETE** | **23 Surviving Graphs** *(**22** under Option A direct autonomy entry)* | **143 / 194** *(**138 / 189** Opt. A)* |

### 6.2 Explicit File-by-File Deletion, Repair & Test-Registration Manifest (`metahuman` & `Ainekio`)

| Repo & File Path | Lines / Scope | Action | Concrete Reason & Surviving Owner |
| --- | --- | --- | --- |
| `metahuman/packages/core/src/nodes/environment/action-context-input.node.ts` + `action-context-identity.spec.ts` | 89L + 39L | **DELETE** | 0 callers across all 39 graphs & prod TS; superseded by `environment_active_task`. |
| `metahuman/packages/core/src/nodes/environment/feedback.node.ts` + `evidence-node-editor-contract.spec.ts` | 77L + 104L | **DELETE** | 0 callers; bit-rotted unregistered spec asserting obsolete node name/inputs. |
| `metahuman/packages/core/src/nodes/environment/map-input.node.ts` | 102L | **DELETE** | 0 callers, 0 tests; speculative unused scaffolding (`AGENTS.md`). |
| `metahuman/packages/core/src/nodes/environment/result-wait.node.ts` | 53L | **DELETE** | 0 callers; superseded by `environment_active_task_wait` (update `graph-executor.spec.ts` fixture). |
| `metahuman/packages/core/src/nodes/environment/task-planner.node.ts` | 39L | **DELETE** | Violates `NODE_WORKFLOW_DESIGN.md` (hidden `planning-model` 9B call + circular import of `graph-executor.ts`). |
| `metahuman/packages/core/src/environment-interface/interpretation.ts` | 108L | **DELETE** | Fragile runtime JSON-DAG surgery on `environment-mode.json`; replaced by appending `role: "user"` steering to live loop `messages[]`. |
| `metahuman/packages/core/src/nodes/robot-operator/goal-review-parser.node.ts` + `autonomy-controller-parser.node.ts` | 186L + 147L | **DELETE** | Retired with `robot-goal-review-mode.json` and double-9B `robot-autonomy-controller-mode.json`. |
| `metahuman/packages/core/src/nodes/routing/operator-eligibility.node.ts` + `nodes/operator/claude-full-task.node.ts` | 66L + ~190L | **DELETE** | Violates `AGENTS.md` (substring keyword routing) + duplicate unrestricted Big Brother path; replaced by `orchestrator_llm` + `big_brother_tool_execution`. |
| `metahuman/packages/core/src/nodes/llm/persona-llm.node.ts` + `reflector-llm.node.ts` | ~320L | **DELETE** | Duplicate `model_router` wrappers that mask errors and drop `context.abortSignal`; merge into `model_router`. |
| `metahuman/packages/core/src/nodes/environment/expression.node.ts` (`environment_expression_feedback`) | ~35L | **SIMPLIFY** | Retire pass-through `environment_expression_feedback` wrapper + 10 face-expression graph nodes (`environment-mode` ×6, `robot-goal-review` ×4); keep `faceExpression` capability via `control_posture_or_expression` + `fast-body-event`. |
| `metahuman/packages/core/src/nodes/environment/send-action.node.ts` & `action-parser.node.ts` | 279L + 259L | **SIMPLIFY / INTERNALIZE** | 0 direct graph callers; extract clean command admission helper into `environment-interface/store.ts`, delete stale `environment_send_action` checks (`execution-engine.ts:93`, `persona-chat.ts:435`), delete legacy `inspect`/`visualApproach` validation (`action-parser.node.ts:47-115, 195-215`). |
| `metahuman/packages/core/src/nodes/environment/context-builder.node.ts:668-683` + `environment-mode.json#save-task-decision` | 761L → ~280L | **SIMPLIFY & FIX** | Delete `13,118c` `locomotion.programSteps` schema-in-prompt injection, remove hidden quiet-hours/cooldown & redundant `readRobotStatusLive()`, fix `save-task-decision` prompt/response corruption (replace with trajectory rollout recorder). |
| `metahuman/packages/core/src/nodes/environment/save-visual-observation.node.ts:36-52` | 55L | **SIMPLIFY** | Remove concealed `InnerDialogueBufferNode` / `InnerDialogueSaverNode` writes violating `NODE_WORKFLOW_DESIGN.md:37-41`. |
| `metahuman/packages/core/src/nodes/utility/execution-context.node.ts:111-140, 254-310` | 361L → ~140L | **SIMPLIFY** | Delete `filterExecutionLoopChurn()` (once `store.ts` resume churn fixed) and hidden `recordTask` auto-complete mutation; retire 3 of 4 graph clones. |
| `metahuman/packages/core/src/environment-interface/{task-selection.ts,types.ts,visual-approach.ts}` + `Ainekio/Master/gateway/environment_adapter/translation.py:49-75` | ~200L dead code | **DELETE DEAD PATHS** | Delete unadvertised legacy `inspect` & `visualApproach` actions across BOTH repos (`translation.py:49-75`, `task-selection.ts:28-29, 328-333, 451-472`, `types.ts:10-11, 68-156`, `visual-approach.ts:84-189`); keep `normalizeEnvironmentTargetBox`. |
| `metahuman/docs/robot/BODY_CAPABILITIES.md:118` + `Ainekio/Master/gateway/dashboard/static/dashboard.js:3532` + `Ainekio/Master/gateway/__pycache__/yolo_backend.cpython-312.pyc` | Stale refs + orphan `.pyc` | **FIX / DELETE** | Replace stale `YOLOE` text with verified `RT-DETRv2 + OWLv2` stack and delete orphaned `yolo_backend.cpython-312.pyc`. |
| `metahuman/brain/training/environment-action-selector/embodied-enactment-cases.ts:936-966` | Corpus bug | **FIX** | Change visual-search intent targets from `needsGoalReview: false` → `route: "multi_step_loop"` (and `needsGoalReview: true` if interim `intent-distilled` retained). |
| **12 Unregistered `.spec.ts` Files (`WS-1` §4.3)** | 2,603L total | **9 REGISTER · 3 DELETE/PRUNE** | **REGISTER (9) in root `package.json`:** `bridge-input.node.spec.ts`, `conversation-linkage.spec.ts`, `active-task-gateway.spec.ts`, `diagnostics.spec.ts`, `diagnostics-api.spec.ts`, `locomotion-goal.spec.ts`, `perception-gateway.spec.ts`, `timing.spec.ts`, pruned `action-first-observation.spec.ts` (drop retired Boredom Movement test). **DELETE (3):** `evidence-node-editor-contract.spec.ts`, `action-context-identity.spec.ts`, and `visual-approach.spec.ts` (upon deleting dead `inspect`/`visualApproach`). |

### 6.3 Estimated Net Code & Complexity Delta (Proving Net Subtraction)

| Artifact Category | Removed / Retired | Added / Updated | **Net System Delta** |
| --- | --- | --- | --- |
| Cognitive Graph JSON Files | `-16` to `-17` files (`-212` to `-217` nodes, `-477` to `-482` edges) | `0` new graphs | **`-16` to `-17` graphs (`-60%` nodes, `-71%` edges)** |
| Node Type Implementations (`.node.ts`) | `-11` node files (`~1,460` LoC) + `~1,100` LoC removed from simplified nodes | `+1` reusable `embodied-tool-dispatch.node.ts` (`~260` LoC) + `~120` LoC provider/router plumbing | **`-10` node files, `~-2,180` net LoC** |
| Dead Cross-Repo Bridge & Graph-Surgery Code | `-108` LoC (`interpretation.ts`) + `~-200` LoC (`inspect`/`visualApproach` across `metahuman` & `Ainekio`) + `~-350` LoC duplicate compactors/churn filters | `+0` new frameworks | **`~-660` net LoC** |
| **Combined Engineering Footprint** | **`~-3,220` LoC, `-16..17` graphs, `-11` node files** | **`~+380` LoC, `+1` reusable node** | **`~-2,840` net LoC (`~8.5:1` removal-to-addition ratio)** |

---

## Section 7: Mandatory Owner-Authorization Gate Checklist (`AGENTS.md` Compliance)

Per `AGENTS.md` (model-visible instructions, new runtime guards/compaction, model routing, and node types require explicit Installation Owner authorization) and `NODE_WORKFLOW_DESIGN.md:25-29`, **NO Phase 1–6 production code edit may begin until the Owner explicitly approves or adjusts these 6 items**:

- [ ] **Gate 1 — Immutable System Prompt & 6-Tool Schema Wording (Model-Visible Instructions):**
  - Approve the exact static `messages[0]` system prompt text (no timestamps, persona summary + tool-use instructions) and the exact parameter descriptions for the 6 native tools (`sense_environment`, `move_body`, `control_posture_or_expression`, `speak_aloud`, `delegate_operator`, `complete_or_park_objective`).
  - Confirm that removing hidden quiet-hours / `90s` speech suppression from `context-builder.node.ts:318-319` in favor of passing factual quiet-hours state to the model (or explicit owner-configured policy) matches Owner intent.
- [ ] **Gate 2 — Graph Consolidation & Single New Reusable Node Type (`NODE_WORKFLOW_DESIGN.md:25-29`):**
  - Approve registering **`embodied_tool_dispatch`** (Orange `#fb923c`) as the single new reusable tool-execution node paired with `model_router`, while deleting 11 obsolete node files.
  - Approve retiring `robot-goal-review-mode.json`, `robot-status-mode.json`, `robot-display-feedback-mode.json`, `robot-buffer-admission.json`, `robot-speech-mode.json`, and `system-event.json`.
  - Choose **Option B** (5-node 0-LLM `robot-autonomy-controller-mode.json` thin trigger → **23 surviving graphs**) vs. **Option A** (direct autonomy trigger port on `environment-mode.json` → **22 surviving graphs**), and confirm the non-robot merges (`agent-mode` + `emulation-mode` + `response-pipeline` → `dual-mode`; `desire` 6→3; `daydreamer`→`dreamer`; `audio-organizer`→`organizer-agent`; `big-brother-response`→`environment-conversation`).
- [ ] **Gate 3 — Proposed Runtime Loop Guards & Context Compaction Rules:**
  - Approve (or disable/adjust) proposed per-activation `maxSteps` defaults (`12` human / `8` autonomy, configurable to `0` = unbounded in editor).
  - Approve (or keep factual-annotation-only) the `3`-consecutive-identical-failed-tool-call circuit breaker.
  - Approve prefix-preserving rolling compaction at `80%` of live `/props` `n_ctx` (plus completed-goal raw base64 image eviction to text summaries across new user turns).
  - Confirm desired Full Auto concurrency behavior in `brain/agents/active-operator/core.ts:95-101` (`inFlightAutonomyDelivery` blocking vs. `MAINTAINED_SURFACE.md:267` non-blocking).
- [ ] **Gate 4 — `llama.cpp` `models.ini` & Backend Runtime Tuning:**
  - Approve increasing `~/.config/llama.cpp/models.ini` `[qwen3.5:9b]` `ctx-size` from `8192` → **`16384`** (`+109 MiB` VRAM) or **`32768`** (`+326 MiB` VRAM), and syncing `etc/llm-backend.json` `contextWindow` (`262144` → live preset value).
  - Approve quantizing `[environment-0.8b-base]` base weights from `BF16` (`1.5 GB`) → `Q8_0` (`~0.85 GB`) to reclaim `~0.7 GiB` VRAM (after validating existing `:0` LoRAs against `Q8_0` base).
- [ ] **Gate 5 — Training Dataset Repair & Optional Distilled Tool-Loop LoRA (`0.8B` / `2B`):**
  - Approve fixing `brain/training/environment-action-selector/embodied-enactment-cases.ts:936-966` (`"find my keys"` & visual-search cases → `multi_step_loop`) and retraining the slimmed 3-way `0.8B` Triage LoRA (`<15` output tokens).
  - Decide whether to authorize Phase 6 teacher-trajectory generation + `r=32, α=32` `Qwen3.5-2B Q4_K_M` (and/or `0.8B Q8_0`) Tool-Loop LoRA training for weak CPU / Radxa Dragon Q6A hosts.
- [ ] **Gate 6 — Stale Doc & Legacy Action Removal Authorization:**
  - Approve deleting unadvertised legacy `inspect` & `visualApproach` actions across both `metahuman` and `Ainekio`, deleting `yolo_backend.cpython-312.pyc`, and updating `BODY_CAPABILITIES.md:118` + `dashboard.js:3532` (`YOLOE` → `RT-DETRv2 + OWLv2`).

---

## Section 8: Staged, Self-Verifying Implementation & Qualification Roadmap

Every phase ends with runnable automated verification from root `package.json` (note: `packages/core/package.json` has no standalone `test` script; all maintained test suites execute via root `pnpm` scripts) and concrete live/hardware gates where applicable. No phase leaves superseded code or parallel test harnesses behind (`REFACTOR_BLUEPRINT.md`).

### Phase 1: Zero-Risk Engine, Queue, Provider & Dead-Code Foundation (No Prompt/Graph Semantics Broken)
- **Scope (`metahuman` + `Ainekio`):**
  1. Extend `packages/core/src/providers/types.ts`, `providers/llama-cpp.ts`, `providers/bridge.ts`, `model-router.ts`, `llm-backend.ts`, and `nodes/llm/model-router.node.ts` for native OpenAI `tools`/`tool_calls`/`role: "tool"`/`reasoning_content`/`timings.cacheN` + `/lora-adapters` & `/v1/models` alias caching.
  2. Fix `packages/core/src/durable-execution/store.ts:1150,1167,1170,1272-1338,1442` (`scheduleResume()` active-lease guard eliminating `78.7%` `graph.resume` churn), incremental `execution_nodes` storage in `graph-executor.ts` (eliminating $O(N^2)$ `+3.76 MB` blob amplification), and scoped `executable-version.ts` hashing.
  3. Fix `brain/agents/active-operator/core.ts:217` (remove `fs.watch(getQueueStateDir())`), `context-builder.node.ts:668-683` (delete `13,118c` schema-in-prompt sink), `active-task.node.ts:69-72,395` (`depthDemand` on `visual`, dynamic resource lane, `enableThinking: false` in `active-task.ts:425`), and `embodied-enactment-cases.ts:936-966`.
  4. Delete 4 confirmed orphaned node files (`action-context-input`, `feedback`, `map-input`, `result-wait`) + 2 bit-rotted specs; register the 9 valid unregistered `.spec.ts` files in root `package.json`; delete dead `inspect`/`visualApproach` across both repos & fix stale `YOLOE` refs.
- **Automated Verification Gates:**
  - New regression tests in `packages/core/src/llama-cpp.spec.ts` and `provider-contract.spec.ts` proving `finish_reason: "tool_calls"` with empty `content` + `thinking` succeeds without throwing or fabricating `[Response incomplete...]`, and `timings.cacheN` populates `RouterResponse.cached`.
  - New regression tests in `packages/core/src/durable-execution/store.spec.ts` and `graph-executor.spec.ts` asserting **0** redundant `graph.resume` outbox rows during active-lease consumption and $O(N)$ blob growth (`<100 KB` for 43 nodes vs. `3.76 MB`).
  - Run: `pnpm typecheck:core && pnpm test:durable-execution && pnpm test:environment-perception && pnpm test:environment-graph && pnpm test:model-defaults`.

### Phase 2: Native Tool-Loop Runtime & `environment-mode.json` Cutover (`43n → 12–13n`)
- **Scope (`metahuman`):**
  1. Implement `packages/core/src/nodes/environment/embodied-tool-dispatch.node.ts` (+ `embodied-tool-wait` 2-step superstep boundary per **Guardrails D1 & D2** in `06-FINAL-CARBON-HIGH-VERIFICATION-AUDIT.md` so outbox `dispatches` commit before `waitForEvent()` `GraphInterrupt` and mid-loop `tts-out` executes immediately per iteration; embed additive `live_user_steering` inside `role: "tool"` JSON per **Guardrail D3**; never synchronously re-enter `local-llm` Coordinator lock per **Guardrail D4**).
  2. Replace `etc/cognitive-graphs/environment-mode.json` with the 12–13 node topology (§4.1); **DELETE** `robot-goal-review-mode.json`, `task-planner.node.ts`, `goal-review-parser.node.ts`, `interpretation.ts`, `body-event-trigger-mode.json`, and 10 face-expression relay nodes; remove `filterExecutionLoopChurn()` and `execution-context.node.ts:254-296` hidden state mutation.
  3. Update `~/.config/llama.cpp/models.ini:8` (`qwen3.5:9b` `ctx-size = 16384`, quantizing `0.8B` `BF16 → Q8_0` first before testing `32768` per **Guardrail D4**) and `etc/llm-backend.json:6`.
  4. Migrate brittle 43-node assertions in `request-routing.spec.ts` and `context-builder.node.spec.ts` to behavioral contract tests covering 1-shot fast lane, multi-step `"Find my keys"` loop (including Reactive Step 2–5!), mid-loop `speak_aloud` on intermediate iterations, mid-loop `live_user_steering`, and `tts` graph-port ownership.
- **Automated Verification Gates:**
  - `pnpm validate:graphs && pnpm validate:node-defaults && pnpm validate:tts-node-ownership && pnpm test:environment-graph && pnpm test:environment-perception && pnpm test:durable-execution`.
- **Live Hardware / Runtime Qualification Gates (`:8080` + Body Control `:8791`):**
  - **Live `"Find my keys"` Reactive Benchmark (Full Auto OFF):** Verify Triage `<300 ms`, `sense_environment(owlv2_queries=["keys"])` → `move_body(relative_turn)` → `move_body(approach)` → close-up verify → `speak_aloud` / `complete_or_park_objective`, checking `audit` logs for **`cache_n / prompt_tokens >= 0.90`** on Steps 2–N and `PYTHONPATH=Master:Slave/software python3 -m gateway.episodes --data-dir build/gateway/physical --limit 20` for clean correlated receipts.
  - **Live UI TTS Switch Check:** Toggle main chat speaker across `'off'`, `'browser'`, and `'body-control'` during a live loop; confirm zero audio on `'off'`, browser playback on `'browser'`, Kokoro PCM on `'body-control'`, and zero audio when `tts-out` edge is disconnected in the Flow Editor.
  - **Live Mid-Loop Stop & Barge-In Check:** Issue user speech / Stop mid-search; confirm active `llama-server` generation cancels immediately (`server-cancellation.patch`), robot stops cleanly (`stop` receipt), and stale TTS drops (`generation` check).

### Phase 3: `Full Auto` Unification & Status-Writer Consolidation (`robot-autonomy-controller` `26n → 5n`)
- **Scope (`metahuman`):**
  1. Replace `etc/cognitive-graphs/robot-autonomy-controller-mode.json` with the 5-node 0-LLM thin trigger (§4.2, or Option A direct autonomy entry in `environment-mode.json`); delete `autonomy-controller-parser.node.ts` and `robot-status-mode.json` (12 nodes); remove competing `projectRobotStatus()` writes from `active-task.node.ts:275,961`.
  2. Delete 1-node LangGraph wrappers (`robot-buffer-admission.json`, `robot-display-feedback-mode.json`, `robot-speech-mode.json`, `system-event.json`) in favor of direct validated owners — updating `tts.node.ts:92-99`, `robot-speech.ts:157-171`, `tts-node-ownership.spec.ts`, and `BODY_CAPABILITIES.md:126` atomically in the same commit per **Guardrail D5** so `loadGraphForMode('robot-speech')` never throws `ENOENT`.
  3. Fix `robot-wake-up-mode.json` (add documented `memory_capture`, fix `actionResults` prompt ref, normalize node UI types).
- **Automated Verification Gates:**
  - `pnpm test:durable-execution && pnpm test:environment-graph && pnpm validate:graphs && pnpm validate:tts-delivery-queue`.
- **Live Qualification Gate (10-Minute Sustained `Full Auto` Test):**
  - Run `Full Auto` for 10 continuous minutes against `:8080` + `:8791`. Verify: **0%** HTTP 400 / JSON truncation errors (down from `66.7%`), **<5%** `graph.resume` queue share (down from `37.3%` / `78.7%` churn), continuous varied self-directed activity per `ROBOT_BIBLE.md` (exploration, musing, agent dispatch—never stuck idle), and single-writer `robot-status.json` consistency.

### Phase 4: Interactive Chat & Big Brother Consolidation (`dual-mode` Absorbing `agent`, `emulation`, `response-pipeline`)
- **Scope (`metahuman`):**
  1. Merge `agent-mode.json`, `emulation-mode.json`, and `response-pipeline.json` into simplified `dual-mode.json` (§4.3); merge `big-brother-response-mode.json` into `environment-conversation-mode.json`.
  2. Delete `operator-eligibility.node.ts` (keyword routing violating `AGENTS.md`), `claude-full-task.node.ts` (duplicate Big Brother path), `persona-llm.node.ts`, and `reflector-llm.node.ts` (missing `abortSignal`, silent error masking).
- **Automated Verification Gates:**
  - `pnpm test:dual-graph && pnpm validate:terminal-lifecycle && pnpm validate:big-brother-session && pnpm validate:graphs && pnpm typecheck`.
  - Explicit regression test proving messages containing `"forget"`, `"running"`, `"listening"`, `"creative"`, and `"showed"` never trigger operator execution via substring rules.

### Phase 5: Background Agency, Curiosity, Dreamer & Organizer Consolidation (`39 → 22–23` Complete)
- **Scope (`metahuman`):**
  1. Collapse 6 `desire-*.json` graphs → 3 (`desire-generator`, `desire-planner` [merged w/ `desire-reviewer`], `desire-executor` [merged w/ `desire-outcome-reviewer` & `desire-checkin`]) and unify `agency/operational-context.ts` with robot operational context.
  2. Merge `daydreamer-mode.json` → `dreamer-mode.json`; merge `audio-organizer.json` → `organizer-agent.json` (with non-durable batch execution); simplify `curiosity-mode.json` (remove 14–19 skipped nodes/run) and `reflector-mode.json` (drop unused reasoning saver); fix `brain/agents/curator/core.ts:244-247` hardcoded node-ID mutation; retire duplicate JSON ledger in `brain/agents/psychoanalyzer/core.ts`.
- **Automated Verification Gates:**
  - Full repository gate: `pnpm verify && ./bin/audit check` (runs `typecheck`, `check:architecture`, all registered test/validation suites, and `apps/site` `pnpm build`).

### Phase 6: Fast `0.8B` Triage LoRA, `0.8B Q8_0` Quantization & Optional Edge `2B`/`0.8B` Tool-Loop LoRA
- **Scope (`metahuman` training + `models.ini`):**
  1. Retrain slim 3-way `0.8B` Triage LoRA (`brain/training/environment-action-selector/train.ts`) using fixed `embodied-enactment-cases.ts`; evaluate `Q8_0` base weights for `[environment-0.8b-base]` against all three `:0` LoRAs (`Triage`, `1-Shot Action`, `Freestyle`) confirming zero accuracy/motion regression and `~0.7 GiB` VRAM savings.
  2. *(If authorized in Gate 5)* Synthesize 1,500–3,000 verified `9B` multi-turn native `<think>` + `<tool_call>` trajectories over a deterministic `SpatialCuriosity` + `OWLv2` + `MoGe-2` room simulator, train `r=32, α=32` prompt-distilled `Qwen3.5-2B Q4_K_M` (and/or `0.8B Q4_K_M`) Tool-Loop LoRA, and qualify on CPU-only / Radxa Dragon Q6A (`11.288 GiB` RAM) hardware.
- **Automated & Hardware Qualification Gates:**
  - `pnpm validate:environment-action-selector && pnpm validate:training-process`, plus offline evaluation report (`>=95%` 3-way triage accuracy, `0` `unsafeAuth` violations on 1-shot action, `>=75%` multi-step `"Find my keys"` completion on `2B` LoRA + OWLv2 simulator).
  - Real hardware verification on Desktop RTX 4080 (`nvidia-smi` peak VRAM, latency, `gateway.episodes`) and Q6A (`free -h`, RSS, thermal, per-step latency).

### Canonical Documentation & Ledger Synchronization (Final Step of Cutover)
To ensure future agents inherit one authoritative, drift-free system map (`ROBOT_BIBLE.md:144-149`, `REFACTOR_BLUEPRINT.md:110-118`), update the existing canonical owners—never create another parallel ledger:
1. `docs/robot/ROBOT_BIBLE.md` — Update diagnostic/entry references if graph names or status owners changed.
2. `docs/robot/SYSTEM_ARCHITECTURE.md` — Replace the 43-node relay and 4-writer status diagrams with the 12-node unified tool-loop architecture, single `robot-status` writer, and shared `:8080` slot topology.
3. `docs/robot/BODY_CAPABILITIES.md` — Replace stale `YOLOE` reference (`line 118`) with `RT-DETRv2 + OWLv2`, remove retired `inspect`/`visualApproach`, and document the 6-tool capability mapping.
4. `docs/robot/MODELS_AND_LEARNING.md` — Document the two-speed `0.8B` Fast Specialists + `9B` / distilled `2B`/`0.8B` native tool-loop role architecture, `Q8_0` `0.8B` base, and `16K–32K` `9B` context window.
5. `docs/technical/NODE_WORKFLOW_DESIGN.md` — Record `embodied_tool_dispatch` (Orange `#fb923c`) and verify all surviving graphs pass functional color/layout checks in the live Svelte Flow editor.
6. `docs/technical/MAINTAINED_SURFACE.md` — Update maintained graph inventory (`39 → 22–23`) and update lines `261` (`claude_full_task`), `263` (`robot-wake-up-mode` & `body-event-trigger-mode`), `267` (`active-operator` Full Auto concurrency), `268` (`robot-autonomy-controller` standing persona / 2-stage selection), `270` (`environment_expression_feedback` & `robot-display-feedback-mode`), and `271` (`environment-mode` multi-stage contract) in lockstep with each approved phase cutover.
