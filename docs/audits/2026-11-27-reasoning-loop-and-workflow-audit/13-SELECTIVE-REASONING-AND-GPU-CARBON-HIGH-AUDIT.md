# 13 — Live Incident #3 Remediation (`Selective Reasoning`, `AbortSignal` Slot Release & `16K` GPU Fit) — Independent Final Verification Audit (`REM3-AUDIT`)

- **Audit Date:** 2026-11-28
- **Auditor:** Independent Final Verification Auditor `REM3-AUDIT` (Gemini 4 Carbon (High), `--effort high`)
- **Forensic Baseline & Canonical Contracts Audited Against:**
  - `docs/audits/2026-11-27-reasoning-loop-and-workflow-audit/12-SELECTIVE-REASONING-SIGNAL-ABORT-AND-VRAM-REMEDIATION.md`
  - `docs/robot/ROBOT_BIBLE.md`, `docs/robot/COMPANION_BEHAVIOR.md`, `docs/robot/BODY_CAPABILITIES.md`
  - `AGENTS.md`
- **Mode & Remote-Safety Guarantee:** Strictly read-only across all production source files, cognitive graphs, tests, profiles, `qualification-lock.json`, and `~/.config/llama.cpp/models.ini`. Contains zero API keys, tokens, personal home-directory paths, usernames, SSH/LAN endpoints, or private profile contents.

---

## 1. Executive Summary & Overall Verdict

### **`OVERALL VERDICT: PASS`**

Independent end-to-end verification across all 23 cognitive graphs, runtime TypeScript node/handler/provider source, compiled `apps/site` release bundles (`apps/site/dist -> build/releases/48014d29-2562-4778-b364-2a076677d7e0`), automated repository verification gates, and live `http://127.0.0.1:8080` + `nvidia-smi` GPU probes confirms that **all three root causes from Live Incident #3 (`13:57`–`14:07` PST) are cleanly and completely resolved at their architectural owners**:

1. **Selective `enableThinking` & Bounded `recentInnerDialogue` Projection (`PASS`):** Zero conversational or general-purpose cognitive graphs hardcode `"enableThinking": true`. Ordinary chat (`simple_chat`), 1-shot fast actions (`one_shot_action`), reactive `body_event` turns, and periodic `Semi-Auto` assessments run with `enableThinking: false`, while multi-step planning/exploration (`triageRoute === 'multi_step_loop'`), `{ delegatePlanning: true }` escalations, self-directed `origin === 'autonomy'` loops, and `Full-Auto` assessments dynamically enable `enableThinking: true` across loop iterations `1..N`. `compactInnerDialogueProjection` strips `<think>` tags and bounds each `recent_inner_dialogue` prompt entry in `messages[1]` to `<= 320` characters while leaving full `Inner Dialogue Buffer` persistence untouched. `./bin/audit check` mechanically enforces this contract via `checkSelectiveThinkingContract`.
2. **End-to-End `AbortSignal` Propagation & Immediate Slot 0 Release (`PASS`):** `handlePersonaChat` forwards `req.signal` into `streamGraphExecution` and bridges both `req.signal` and synchronous `onCancellation(sessionId)` / `checkCancellation(sessionId)` into `graphAbortController.signal` -> `runGraph` -> `runDurableGraph` -> `executeGraph` (`context.abortSignal`) -> `ModelRouterNode` / `orchestrator_llm` -> `callLLM` -> `callLlamaCpp` (`http.request(..., { signal, agent: false })`), immediately tearing down the dedicated TCP connection to `llama-server` so Slot 0 is never orphaned after user cancellation.
3. **`16K` GPU VRAM Fit & Sub-Second Non-Thinking Latency on `:8080` (`PASS`):** `~/.config/llama.cpp/models.ini` (`ctx-size = 16384`, `fit-ctx = 16384`, unused `:0` 9B LoRAs commented out so `CPU_REPACK` remains enabled) and `etc/llm-backend.json` (`contextWindow: 16384`) load `qwen3.5:9B` cleanly into GPU VRAM (`5368 MiB` used by `llama-server`, `2629 MiB` free VRAM remaining on the 16 GB RTX 4080 alongside concurrent GPU workloads). Live `/v1/chat/completions` probes (`enable_thinking: false`) returned in **`439.9 ms` cold** (`67.63 tok/s` decode, `236.31 tok/s` prefill) and **`361.0 ms` KV-cached** (`cache_n: 31`, `prompt_ms: 68.40 ms`, `67.23 tok/s` decode) with **`reasoning_content: null`** and **zero `<think>` tokens** (a **67x decode speedup** over the `1.0 tok/s` CPU fallback in Incident #3).

---

## 2. Detailed Architectural Audit Findings

### Mission 1 — Selective `enableThinking` Across All Cognitive Graphs & Runtime Nodes (`PASS`)

#### 1A. Complete Audit of All 23 Cognitive Graphs (`etc/cognitive-graphs/*.json`)

Every JSON file in `etc/cognitive-graphs/` (`23` maintained graphs) was inspected across all node `properties` and `edges`:

| Cognitive Graph | LLM Nodes & `properties.enableThinking` | Dynamic `enableThinking` Edges | Audit Result |
| :--- | :--- | :--- | :--- |
| `environment-mode.json` (16 nodes) | `fast-triage` (`orchestrator_llm`, `false`), `fast-one-shot` (`model_router`, `false`), `reasoning-model` (`model_router`, `false` at `line 187`) | `e-init-loop-thinking`: `loop-context-init.enableThinking -> reasoning-model.enableThinking` (`when: isOneShotAction === false`, `lines 654-667`); `e-init-thinking-dispatch`: `loop-context-init.enableThinking -> tool-dispatch.enableThinking` (`lines 768-777`); `e-loop-thinking-model`: `tool-wait.enableThinking -> reasoning-model.enableThinking` (`loop: true`, `when: hasMoreSteps === true`, `lines 1002-1016`) | **`PASS`** |
| `robot-autonomy-controller-mode.json` (14 nodes) | `llm` (`model_router`, `role: "autonomy"`, `enableThinking: false` at `line 170`) | `e-mode-thinking`: `context.fullMode -> llm.enableThinking` (`lines 431-440`) | **`PASS`** |
| `dual-mode.json` (19 nodes) | `semantic-triage` (`orchestrator_llm`, `false`), `chat-model` (`model_router`, `false`), `card-llm` (`response_llm`, schema default `false`) | None (conversational mode stays non-thinking) | **`PASS`** |
| `fast-body-event-mode.json` (8 nodes) | `model` (`model_router`, `role: "lightweight"`, `false` at `line 95`) | None | **`PASS`** |
| `robot-wake-up-mode.json` (12 nodes) | `greeting` (`environment_conversation`, `role: "persona"`, `false` at `line 110`) | None | **`PASS`** |
| `reflector-mode.json` (9 nodes) | `1` (`model_router`, `role: "persona"`, `false` at `line 80`) | None | **`PASS`** |
| `desire-generator.json` (3 nodes) | `generate` (`desire_generation`, `role: "psychotherapist"`, `false` at `line 42`) | None | **`PASS`** |
| `big-brother-tool-mode.json`, `environment-training-curator-mode.json`, `curator-mode.json`, `curiosity-mode.json`, `desire-executor.json`, `desire-planner.json`, `dreamer-mode.json`, `environment-conversation-mode.json`, `mood-review.json`, `organizer-agent.json`, `persona-extraction.json`, `persona-interview-question.json`, `psychoanalyzer.json`, `robot-active-task-mode.json`, `train-of-thought.json` (15 graphs) | Zero `"enableThinking": true` properties; every `model_router` (`model-router.node.ts:65-67`, `model-router.schema.ts:34`) and specialized node (`properties?.enableThinking === true`) evaluates to `enableThinking: false` | None | **`PASS`** |
| `system-code-review-mode.json` (8 nodes) | `planner` (`model_router`, `role: "coder"`, `enableThinking: true` at `line 41`) | Explicit Big Brother code-review workflow (not a conversational or general-purpose companion workflow) | **`PASS`** |

#### 1B. Source & Unit-Test Verification of Selective Reasoning Matrix

- **Initial Turn Classification (`packages/core/src/nodes/environment/context-builder.node.ts:285-298, 506`):**
  - In `purpose === 'tool_loop'`, `environmentContextBuilderNode` computes:
    `const enableThinking = origin === 'autonomy' || triageRoute === 'multi_step_loop';`
  - Consequently:
    - `simple_chat` human turns -> `enableThinking === false`.
    - `one_shot_action` human turns -> `isOneShotAction === true` (`fast-one-shot` runs with `enableThinking: false`; `reasoning-model` is skipped via `when: { output: "isOneShotAction", equals: false }`).
    - Reactive `body_event` turns (`origin === 'body_event'`, `fast-triage` skipped) -> `enableThinking === false`.
    - Multi-step planning/exploration human turns (`triageRoute === 'multi_step_loop'`, e.g., *"can you help me find the duck in the scene"*) -> `enableThinking === true`.
    - Self-directed autonomous turns (`origin === 'autonomy'`) -> `enableThinking === true`.
- **Carry Across Loop Steps & `delegatePlanning` Escalation:**
  - `embodiedToolDispatchNode` (`packages/core/src/nodes/environment/embodied-tool-dispatch.node.ts:415, 446, 481`) initializes `const enableThinking = prior?.enableThinking ?? (inputs.enableThinking === true)` on `EmbodiedToolLoopState` / `EmbodiedToolDispatchState`.
  - When `fast-one-shot` returns `{ delegatePlanning: true }` (or malformed 1-shot JSON), `embodiedToolDispatchNode` (`lines 491-536`) sets `escalateToLoop: true`, and `embodiedToolWaitNode` (`packages/core/src/nodes/environment/embodied-tool-wait.node.ts:249-280`) flips both `nextLoopState.enableThinking = true` and output `enableThinking: true`, feeding `reasoning-model.enableThinking` via `e-loop-thinking-model` (`loop: true`) across iterations `1..N`.
  - For ongoing non-escalated loops (`embodied-tool-wait.node.ts:652-685`), `nextEnableThinking = Boolean(state.enableThinking)` preserves the turn's selective `enableThinking` value across all subsequent steps.
- **`Semi-Auto` vs. `Full-Auto` Controller Assessments (`packages/core/src/nodes/robot-operator/context-builder.node.ts:796, 823-825`):**
  - `robotAutonomyControllerContextNode` outputs `fullMode: nodeInputs.activationState?.mode === 'full'`, wired via `e-mode-thinking` (`context.fullMode -> llm.enableThinking`) in `robot-autonomy-controller-mode.json:431-440`. `ModelRouterNode` (`packages/core/src/nodes/llm/model-router.node.ts:65-67`) gives precedence to `typeof inputs.enableThinking === 'boolean' ? inputs.enableThinking : properties?.enableThinking === true`, ensuring `Semi-Auto` assessments run with `enableThinking: false` and `Full-Auto` assessments run with `enableThinking: true`, matching `docs/robot/COMPANION_BEHAVIOR.md:156, 187, 231`.
- **Bounded `recentInnerDialogue` Projection (`packages/core/src/environment-interface/tool-loop.ts:337-372, 387-395` & `context-builder.node.ts:313-321`):**
  - `compactInnerDialogueProjection` strips `<think>`/`</think>` tags, normalizes whitespace, and truncates cleanly at sentence/word boundaries to `<= 320` characters (`MAX_INNER_DIALOGUE_PROJECTION_CHARS = 320`) for the `<= 6` `recent_inner_dialogue` items in `messages[1]`, preventing multi-kilobyte `<think>` monologues from bloating subsequent chat prompts while keeping disk persistence in `Inner Dialogue Buffer` completely unmodified.
- **Living-Architecture Guardrail (`scripts/check-architecture.ts:524-670, 891`):**
  - `checkSelectiveThinkingContract` mechanically verifies inside `./bin/audit check` that `environment-mode.json` (`reasoning-model`) and `robot-autonomy-controller-mode.json` (`llm`) both maintain `data.properties.enableThinking === false` and retain their required dynamic `enableThinking` edges (`loop-context-init -> reasoning-model`, `loop: true` `tool-wait -> reasoning-model`, and `context.fullMode -> llm`).
- **Unit & Integration Test Coverage Verified:**
  - `packages/core/src/nodes/environment/request-routing.spec.ts:603-811` (exercises `simple_chat` with multi-KB `<think>` inner dialogue history bounded `<= 320` chars & tag-stripped, `body_event`, `multi_step_loop` `"can you help me find the duck in the scene"` across 2 iterations, `origin: "autonomy"` across 2 iterations, and `{ delegatePlanning: true }` escalation across 2 iterations).
  - `packages/core/src/nodes/robot-operator/autonomy-workflow.spec.ts:765-875` (verifies `Semi` -> `enableThinking: false` and `Full` -> `enableThinking: true` on `robot-autonomy-controller-mode.json`).
  - `packages/core/src/nodes/robot-operator/result-contract.spec.ts:43-70`, `tests/environment-freestyle-graph.spec.ts:77, 106-107, 117`, and `scripts/check-architecture.spec.ts:184-261`.

---

### Mission 2 — Immediate `AbortSignal` Propagation (`persona-chat.ts` -> `runGraph` -> `llama-cpp.ts`) (`PASS`)

- **Files Inspected:**
  - `packages/core/src/queue/chat-work-handler.ts:40-49, 81-111`
  - `packages/core/src/graph-streaming.ts:27-83`
  - `packages/core/src/api/handlers/persona-chat.ts:220-286, 342-354, 428-496, 613-634, 833-855`
  - `packages/core/src/graph-runtime.ts:103-114`
  - `packages/core/src/durable-execution/runtime.ts:108-109, 152-160, 175-183`
  - `packages/core/src/graph-executor.ts:490-520`
  - `packages/core/src/nodes/llm/model-router.node.ts:79` & `orchestrator-llm.node.ts:573`
  - `packages/core/src/model-router.ts:175, 249`
  - `packages/core/src/providers/llama-cpp.ts:155-190, 276, 305, 324-326`
  - `packages/core/src/api/handlers/graph-outcome.spec.ts:260-355`
- **End-to-End Cancellation Trace:**
  1. **Coordinator & Session Cancellation Entrypoints:** `executeChatWork` (`chat-work-handler.ts:45, 86`) passes the Coordinator worker's `context.signal` on `req.signal` and invokes `requestCancellation(sessionId, 'Coordinator work cancelled')` on abort; UI stop requests invoke `requestCancellation(sessionId, ...)` (`graph-streaming.ts:33-46`), which marks `activeCancellations` and synchronously fires registered `onCancellation(sessionId, listener)` callbacks.
  2. **`handlePersonaChat` -> `streamGraphExecution` (`persona-chat.ts:853, 229-260, 429-463`):** `handlePersonaChat` forwards `signal: req.signal` to `streamGraphExecution`, which creates `graphAbortController = new AbortController()` and wires:
     - `req.signal` (`signal.addEventListener('abort', onExternalAbort, { once: true })`, or immediate `onExternalAbort()` if already aborted),
     - synchronous `onCancellation(sessionId, ...)` subscription (`lines 257-259`),
     - defensive `250 ms` `unref()`'d `checkCancellation(sessionId)` poll (`lines 429-435`) plus pre-load/pre-start/`eventHandler` checks, and
     - complete listener/timer teardown plus `if (!graphSettled) abortGraph('Stream closed')` in `finally` (`lines 458-462, 620-632`).
  3. **Graph & Node Runtime (`persona-chat.ts:444-449` -> `graph-runtime.ts:113` -> `durable-execution/runtime.ts:109, 178` -> `graph-executor.ts:490-520`):** `graphAbortController.signal` is combined via `AbortSignal.any([params.signal, controller.signal])`, exposed as `scopedContext.abortSignal` to every node (including child `callGraph` invocations), and raced directly via `Promise.race([executor(...), cancelled])`.
  4. **LLM Transport Socket Teardown (`model-router.node.ts:79` -> `model-router.ts:249` -> `llama-cpp.ts:161, 169, 325`):** `requestJson` passes `signal` to Node's `http.request(url, { method, headers, signal, agent: false })`. Aborting `graphAbortController.signal` immediately destroys the dedicated HTTP socket to `127.0.0.1:8080`, causing `llama-server` to detect client disconnect and release Slot 0 immediately rather than continuing orphaned token generation.
  5. **Regression Tests Verified:** `graph-outcome.spec.ts:260-355` proves synchronous `AbortSignal` propagation into an in-flight `runGraph` call for both `req.signal` abort and mid-call `requestCancellation(sessionId)`, emitting SSE `cancelled` with zero `answer` or `error` leakage.

---

### Mission 3 — Live GPU VRAM Fit & `:8080` Performance Verification (`PASS`)

- **Configuration Alignment Verified:**
  - `~/.config/llama.cpp/models.ini:3-30`: `[qwen3.5:9b]` sets `ctx-size = 16384` (`line 10`), `fit = on` (`line 11`), `fit-ctx = 16384` (`line 12`), `chat-template-kwargs = {"enable_thinking":false}` (`line 29`), and comments out unused `:0` 9B LoRA adapters (`lines 8-9`) with a clear note explaining that unused `--lora-scaled` adapters disable `CPU_REPACK` on fallback layers.
  - `etc/llm-backend.json:3-15`: `llamaCpp.contextWindow` is `16384` (`line 6`) with `enableThinking: false` (`line 10`).
  - `profiles/<owner-profile>/etc/models.json`: Active companion mappings for `persona`, `autonomy`, `planner`, `summarizer`, `curator`, `psychotherapist`, `coder`, `fallback`, and `environmentVision` all resolve to `llama-cpp.qwen3.5:9b` (`enableThinking: false`, zero dangling 9B LoRA references), while `0.8B` specialist roles (`orchestrator`, `environmentActionSelector`) map to `environment-0.8b-base` whose 4 adapters remain registered in `models.ini:37`.
- **Live `:8080` Inference Probes & `nvidia-smi` GPU Telemetry:**
  - `/v1/models`, `/props?model=qwen3.5%3A9b`, and `/lora-adapters?model=qwen3.5%3A9b` on `http://127.0.0.1:8080`:
    - `qwen3.5:9B` status: **`loaded`** (`--ctx-size 16384 --fit on --fit-ctx 16384 --flash-attn on --cache-type-k q8_0 --cache-type-v q4_0 --n-gpu-layers auto`).
    - Reported `default_generation_settings.n_ctx`: **`16384`**.
    - Loaded 9B LoRA count: **`0`**.
  - **Live Probe #1 (Cold Prompt, `enable_thinking: false`):**
    - Request: `POST http://127.0.0.1:8080/v1/chat/completions` (`model: "qwen3.5:9b"`, `chat_template_kwargs: { "enable_thinking": false }`, `max_tokens: 64`).
    - End-to-end HTTP wall time: **`439.9 ms`** (`0.44 s`).
    - Timings: `prompt_n = 35`, `prompt_ms = 148.11 ms` (**`236.31 tok/s` prefill**), `predicted_n = 19`, `predicted_ms = 266.17 ms` (**`67.63 tok/s` decode**).
    - Output hygiene: `content = "Hello! I'm Ainekio, your friendly companion robot ready to chat with you."`, `reasoning_content = null`, `<think>` tags present = **`false`**.
  - **Live Probe #2 (KV Prefix Cache Hit, `enable_thinking: false`):**
    - End-to-end HTTP wall time: **`361.0 ms`** (`0.36 s`).
    - Timings: `cache_n = 31`, `prompt_n = 4`, `prompt_ms = 68.40 ms`, `predicted_n = 19`, `predicted_ms = 267.73 ms` (**`67.23 tok/s` decode**).
  - **Live `nvidia-smi` GPU VRAM Allocation (`NVIDIA GeForce RTX 4080`, `16376 MiB` total):**
    - `<repo-root>/external/llama.cpp/dynamic-kv-05c0a5e-r3-vision-demand/bin/llama-server` (PID `1505323`): **`5368 MiB` GPU VRAM** (`33/33` layers offloaded to GPU).
    - Concurrent active GPU processes (`<blender-bin>`: `3057 MiB`, `<comfyui-python>`: `2794 MiB`).
    - Total GPU memory: **`13284 MiB` used / `2629 MiB` free**, leaving comfortable headroom for `environment-0.8b-base` and on-demand `mmproj` without triggering `cudaMalloc` OOM fallback.

---

## 3. Repository Gates, Typechecks, Test Suites & Remote-Safety Verification

| Verification Gate / Command | Outcome | Details |
| :--- | :--- | :--- |
| **Locked Golden Qualification Integrity** (`git diff tests/qualification/autonomy-and-architecture-gate.spec.ts docs/technical/qualification-lock.json` + SHA-256) | **`PASS`** | Diff is empty; SHA-256 matches `1c862efd6c47c14e300139d561a814f55df407e5854a73923abba515158a2fc9` byte-for-byte. |
| **`pnpm typecheck` (All 8 Workspaces)** | **`PASS`** | `core`, `brain`, `cli`, `agent-runtime`, `scripts`, `tests`, `mobile`, and `site` (`astro check` `0` errors; `svelte-check` `0` errors) all exited `0`. |
| **`./bin/audit check`** | **`PASS`** | `Current architecture violations: 0` (`1461/1592` tracked files under `MAINTAINED_SURFACE.md`), including `checkSelectiveThinkingContract`. |
| **`pnpm test:qualification`** | **`PASS`** | `4/4` locked qualification gates passed (`2.97 s`). |
| **`pnpm --dir apps/site test:compiled-agents`** | **`PASS`** | `3/3` compiled-runtime tests passed against freshly built `apps/site/dist -> build/releases/48014d29-2562-4778-b364-2a076677d7e0` (`19` compiled symbol hits for `compactInnerDialogueProjection`, `graphAbortController`, and `onCancellation`). |
| **`pnpm validate:graphs` & `pnpm validate:node-defaults`** | **`PASS`** | `23/23` cognitive graphs valid (`0` invalid); node defaults validation passed. |
| **`pnpm test:model-defaults`** | **`PASS`** | `81/81` model-router, `llama.cpp` transport/cancellation, role-resolution, and node-schema tests passed (`0` failures). |
| **Focused `REM3` Remediation & Adjacent Suites** | **`PASS`** | `request-routing.spec.ts`, `graph-outcome.spec.ts`, `model-router.node.spec.ts`, `autonomy-workflow.spec.ts`, `result-contract.spec.ts`, `check-architecture.spec.ts`, `tests/environment-freestyle-graph.spec.ts`, `tool-loop.spec.ts`, `triage.spec.ts`, `tts-output-routing.spec.ts`, `speech-interruption.spec.ts`, `context-builder.node.spec.ts`, `work-lifecycle.spec.ts`, `response-pipeline-curiosity.spec.ts`, `graph-executor.spec.ts` — **100% passed (`0` failures)**. |
| **`git diff --check`** | **`PASS`** | Zero whitespace errors or conflict markers across the repository. |
| **Remote-Safety Scan (`docs/audits/2026-11-27-reasoning-loop-and-workflow-audit/` & Modified Tracked Files)** | **`PASS`** | Zero personal home-directory paths, API keys, or secrets across `00-*.md`..`13-*.md` and all `REM3` modified source/graph/test/doc files. *(Pre-publication and baseline notes below.)* |

### Non-Blocking Baseline & Operational Notes (Outside `REM3` Scope)

1. **Pre-Existing `REM1` Assertion in `packages/core/src/nodes/environment/tool-use.spec.ts:327-328`:** Untouched since `11:37` PST (prior to `REM1` wiring `tts-thinking-out` in `environment-mode.json`), `tool-use.spec.ts:327-328` filters `manager.getAllTasks()` only by `handler === 'tts.robot-speech'` (`expected 1, actual 2`) without filtering `task.input.mode === 'conversation'`, because Step 0 (`thinking: 'Delegate to Big Brother.'` with no outward speech) now legitimately queues one dev `mode: 'inner'` utterance via `Speak Thoughts Aloud (Dev)` before Step 1 queues the `mode: 'conversation'` reply (and lack of `finally` cleanup on `parent.id` cascades to the two subsequent loop iterations in that spec). All `167/170` other tests in `pnpm test:environment-graph` pass.
2. **Host Linux `inotify` Instance Saturation During Watcher-Heavy Specs:** Host `/proc/sys/fs/inotify/max_user_instances` is currently `128` with `~132` active user `inotify` descriptors held by live desktop/GPU/dev processes, causing `fs.watch` `EMFILE` errors in `environment-bridge-cancellation.spec.ts` and `stream-lifecycle.spec.ts` unless `fs.inotify.max_user_instances` is raised (e.g., `512`+) or background watchers are closed.
3. **Uncommitted Local Runtime Config (`etc/services.json:56-62`, `etc/active-operator.json`):** As noted in prior audits (`09`, `11`), working-tree `etc/services.json` holds active machine-local bridge connection parameters (`accessEnvFile`, `sshTarget`) and `etc/active-operator.json` reflects live mode state (`reactive`, `modeUpdatedAt`); keep machine-local config unstaged when preparing any remote git commit.

---

**Signed:** `REM3-AUDIT` — Independent Final Verification Auditor (Gemini 4 Carbon (High), `--effort high`)
