# Live Incident #3 (`13:57`–`14:07` PST) — Selective Reasoning (`enableThinking`), `AbortSignal` Slot Release & `16K` GPU Fit Remediation

**Date:** 2026-11-28  
**Orchestrator:** Primary Coordinator Agent  
**Worker Tier:** `gemini-4-neon-xhigh` (`--effort xhigh`)  
**Final Verification Auditor:** `gemini-4-carbon-high` (`--effort high`)

---

## 1. Root Causes Identified

### Root Cause 1 — Severe Specification Violation: Blanket `enableThinking: true` Hardcoded on `environment-mode.json` & `robot-autonomy-controller-mode.json`
- **Owner Specification:** Thinking (`<think>`) must be **OFF (`enableThinking: false`) by default** for conversation (`simple_chat`), general 1-shot/single-step tasks, reactive `body_event` turns, and `Semi-Auto` periodic activation assessments so the companion responds with low latency and zero wasted `<think>` tokens. Thinking (`enableThinking: true`) is reserved strictly for:
  1. **Self-directed autonomous instruction / Full-Auto reasoning** (`origin === "autonomy"` in `environment-mode.json`, and `fullMode === true` on `robot-autonomy-controller-mode.json` per `COMPANION_BEHAVIOR.md:156`), and
  2. **Multi-step planning / exploration requests** (`triageRoute === "multi_step_loop"` from `0.8B` Fast Triage, e.g., *"can you help me find the duck in the scene"*, or explicit `{ delegatePlanning: true }` escalation from `fast-one-shot`).
- **What Broke:**
  - `etc/cognitive-graphs/environment-mode.json:187` hardcoded `"enableThinking": true` on `reasoning-model` (`model_router`) with no `enableThinking` edge from `loop-context-init`, forcing 380+ `<think>` tokens on casual remarks like `"sorry about the shake. you are in a virtual world"`.
  - `etc/cognitive-graphs/robot-autonomy-controller-mode.json:170` hardcoded `"enableThinking": true` on `llm` and omitted the `context.fullMode -> llm.enableThinking` edge documented in `COMPANION_BEHAVIOR.md:156`.
  - Additionally, `context-builder.node.ts:310-318` injected raw un-truncated multi-paragraph `<think>` entries from `recentInnerDialogue` into `messages[1]` (~952 uncached prompt tokens per chat turn).

### Root Cause 2 — `persona-chat.ts` Dropped `req.signal` (`AbortSignal`), Leaving `llama-server` Slot 0 Locked After Cancellation
- **Source:** `packages/core/src/api/handlers/persona-chat.ts:381, 560, 740` vs. `packages/core/src/queue/chat-work-handler.ts:45`.
- **Mechanism:** `executeChatWork` attaches the Coordinator's `AbortSignal` to `req.signal`, and `providers/llama-cpp.ts:155` closes the HTTP connection on `signal` abort so `llama-server` cancels the active slot immediately. However, `handlePersonaChat` never extracted `req.signal` and never passed `signal` to `streamGraphExecution` → `runGraph(...)` (nor bridged `checkCancellation(sessionId)` into an `AbortController` signal). As a result, cancelling execution `6f65c663` left `task 0` running on `llama-server` Slot 0 for 6.5 additional minutes, blocking subsequent requests.

### Root Cause 3 — `fit-ctx = 32768` + Unused `:0` 9B LoRAs Caused `0/33` GPU Layer Offload & Disabled `CPU_REPACK`
- **Source:** `~/.config/llama.cpp/models.ini:8-12`, `etc/llm-backend.json`.
- **Mechanism:** With desktop + simulation + `0.8B` occupying `~7.7 GiB` of the 16 GB GPU (`~8.47 GiB` free), `fit-ctx = 32768` + `mmproj-F16.gguf` requested `~9.4 GiB`, triggering `cudaMalloc failed: out of memory` during `mtmd_get_memory_usage` and causing `llama-server` to offload `0/33` layers to GPU while unused `--lora-scaled` entries disabled `CPU_REPACK` SIMD matmuls (`1.0 tok/s`).
- **Clean Root Fix:** Set `ctx-size = 16384` and `fit-ctx = 16384` on `[qwen3.5:9b]` (matching `etc/llm-backend.json`) and comment out unused Oct-15/Oct-30 `:0` 9B LoRA entries until a current 9B Persona LoRA is active—fitting all `33/33` layers on GPU (`~7.1 GiB`) alongside the live simulation while keeping `CPU_REPACK` enabled whenever partial CPU offload occurs on tighter VRAM budgets.

---

## 2. Clean Root-Source Implementation Plan

1. **Selective `enableThinking` Wiring + Living Architecture Guardrail:**
   - `packages/core/src/nodes/environment/context-builder.node.ts`: Compute `const enableThinking = origin === 'autonomy' || triageRoute === 'multi_step_loop'` in `purpose === 'tool_loop'`, expose `enableThinking` output port on `environment_context_builder`, and bound each `recentInnerDialogue` entry in `messages[1]` (`<= 320` chars) so inner continuity stays concise without dumping multi-kilobyte raw `<think>` traces into every user turn.
   - `packages/core/src/environment-interface/tool-loop.ts`, `packages/core/src/nodes/environment/embodied-tool-dispatch.node.ts`, `packages/core/src/nodes/environment/embodied-tool-wait.node.ts`: Carry `enableThinking: boolean` through `EmbodiedToolLoopState` / `EmbodiedToolDispatchState`, flipping `enableThinking = true` when `state.escalateToLoop === true` (`{ delegatePlanning: true }`), and output `enableThinking` from `embodied_tool_wait` for loop iterations `2..N`.
   - `etc/cognitive-graphs/environment-mode.json`: Set `reasoning-model.data.properties.enableThinking = false`; wire `loop-context-init.enableThinking -> reasoning-model.enableThinking` (`when: isOneShotAction === false`), `loop-context-init.enableThinking -> tool-dispatch.enableThinking`, and `tool-wait.enableThinking -> reasoning-model.enableThinking` (`loop: true`, `when: hasMoreSteps === true`).
   - `etc/cognitive-graphs/robot-autonomy-controller-mode.json`: Set `llm.data.properties.enableThinking = false` and wire `context.fullMode -> llm.enableThinking` (`e-mode-thinking`) per `COMPANION_BEHAVIOR.md:156`.
   - `scripts/check-architecture.ts` + `docs/robot/COMPANION_BEHAVIOR.md`: Enforce in `./bin/audit check` that both `environment-mode.json` (`reasoning-model`) and `robot-autonomy-controller-mode.json` (`llm`) keep `properties.enableThinking === false` with explicit dynamic `enableThinking` edges.
2. **End-to-End `AbortSignal` Propagation in `persona-chat.ts`:**
   - Pass `req.signal` into `streamGraphExecution` and combine it with a per-request `AbortController` (aborted immediately if `req.signal` aborts or `checkCancellation(sessionId)` triggers) forwarded as `signal` to `runGraph({ graph: loaded.graph, context: contextData, eventHandler, signal })` so `llama-cpp.ts` closes the HTTP request to `llama-server` immediately on cancel.
3. **`16K` GPU Fit & Clean Reload on `:8080`:**
   - Update `~/.config/llama.cpp/models.ini` (`ctx-size = 16384`, `fit-ctx = 16384`, comment out unused Oct-15/Oct-30 `:0` 9B LoRAs with explanatory note) and `etc/llm-backend.json` (`contextWindow: 16384`), restart the stuck CPU child server (`56943`), and verify live on `:8080` + `nvidia-smi` that `qwen3.5:9b` loads on GPU with sub-second prefill.
