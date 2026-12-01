# Second Live Simulation Test (`20:52`–`20:56` UTC) — Forensic Root-Cause Trace & Clean Remediation

**Date:** 2026-11-28  
**Orchestrator:** Primary Coordinator Agent  
**Worker Tier:** `gemini-4-neon-xhigh` (`--effort xhigh`)  
**Final Verification Auditor:** `gemini-4-carbon-high` (`--effort high`)

---

## 1. Observed Live Symptoms vs. Intended Companion Contract

During the second live simulation run (`2026-11-28T20:52:35Z`–`20:56:07Z`), four concrete issues occurred, while one critical fix from the prior remediation (`Reactive` downshift cancellation) succeeded cleanly:

1. **Confirmed Working (`REM-W1`):** Switching from `Semi`/`Full` back to `Reactive` at `20:55:56.945Z` immediately cancelled active autonomous execution `b85ed61b` (`cancelled_at = 1795899356924`) and stopped autonomous activity cleanly.
2. **Symptom 1A — Duplicate Chat Response in `Reactive` Mode (`20:53:45Z`, Execution `5d65330b`):**
   - Sending `"good morning. how are you?"` in Web Chat (`cognitiveMode: "environment"`) rendered the assistant's reply **twice** in `ChatInterface.svelte`.
3. **Symptom 1B — Silent Speech in `Reactive` Mode (`20:54:08Z`–`20:54:11Z`, Execution `5d65330b`):**
   - Despite TTS being enabled (`outputTarget: "robot"` in `voice.json` and `playbackTarget: "computer"` in Body Control `speech-output.json`), the reply was **not spoken aloud**, and execution `5d65330b` remained stuck in `waiting` (`effect_delivery`).
4. **Symptom 2A — `Semi` Mode Started an Autonomous Loop 26 Seconds After Mode Switch (`20:54:47Z` → `20:55:13Z`, Execution `b9be071f`):**
   - Switching `Reactive → Semi` did not wait for the 5-minute `semiAssessmentMinutes` periodic timer and did not start Semi activation levels from `0%`.
5. **Symptom 2B — Tight ~2.2s Repetitive Reasoning Loop Flooding Kokoro With Terminal Errors (`20:55:22Z`–`20:55:56Z`, Execution `b85ed61b`):**
   - Once `b85ed61b` launched, it repeated identical memorized reasoning sentences every ~2.2 seconds, faster than Kokoro (~3.0–3.9s synthesis) could finish rendering, causing continuous `TTS generation aborted`, `tts_fallback -> piper`, and `ERROR context_function_failed` logs in the terminal.

---

## 2. Exact Forensic Root Causes (Verified Against SQLite Ledgers & Source)

### Root Cause 1A — `findResponseEntryReference` Ignores Child `workflow_call` Buffer Admissions
- **Source:** `packages/core/src/graph-runtime.ts:121-172`, `packages/core/src/nodes/utility/workflow-call.node.ts:20-35`, `packages/core/src/api/handlers/persona-chat.ts:426-430`, `apps/site/src/lib/client/buffer-feed.ts:53-76`.
- **Mechanism:**
  - In `environment-mode.json`, `Deliver Final Reply` (`deliver-reply`) is a `workflow_call` node invoking `environment-conversation-mode.json`, which executes `conversation_buffer` (`persisted: true`, `idempotencyKey: "<execId>:<occId>:assistant"`).
  - `extractGraphOutput(graphState)` selects `tool-wait.outputs` (`response`), and `persona-chat.ts` calls `findResponseEntryReference(loaded.graph, graphState, output, ...)`.
  - `findResponseEntryReference` only inspects top-level `state.nodes` for `node.definition?.type === 'conversation_buffer'`. Because `conversation_buffer` ran inside `workflow_call`, `findResponseEntryReference` returns `undefined`.
  - `persona-chat.ts` emits `answer` without `responseEntry`, so `projectBufferFeed` (`buffer-feed.ts:65-75`) computes `deliveryIdentity(presentation) === undefined` and appends a second copy alongside the SSE `conversation_buffer` entry.
- **Clean Root Fix:**
  - Have `workflow_call` compute `responseEntry` on the child graph via `findResponseEntryReference(loaded.graph, child, childResult, ...)` and include `responseEntry` on its outputs; update `findResponseEntryReference` in `packages/core/src/graph-runtime.ts` to resolve `responseEntry` from completed `workflow_call` child deliveries when no top-level `conversation_buffer` node exists.

### Root Cause 1B — Browser Chat `sessionId` Masquerading as Environment Bridge `sessionId`
- **Source:** `packages/core/src/nodes/environment/body-event.node.ts:63-66`, `packages/core/src/nodes/environment/bridge-input.node.ts:198-221`, `packages/core/src/nodes/environment/embodied-tool-dispatch.node.ts:148-156`, `packages/core/src/nodes/output/tts.node.ts:88-96`, `packages/core/src/tts/robot-speech.ts:134-135`.
- **Mechanism:**
  - On a Web Chat request, `context.sessionId` is the browser chat tab ID (`'1788301024970-qpj1h3'`), **not** the Environment Bridge robot session ID (`'ainekio-01'`).
  - `environmentEventRequestNode` emitted `sessionId = context.sessionId` (`'1788301024970-qpj1h3'`), which propagated into `environment_bridge_input` (`observation = null`, `connected = false`), `embodied_tool_dispatch` (`bodyConnected = false`), and `tts-out` → `tts.robot-speech`.
  - `prepareRobotSpeechChunks` (`robot-speech.ts:134`) used `options.sessionId || getRobotSpeakerSession()`, enqueuing two `environment.command` (`type: 'speak'`) tasks in `work-items.sqlite` with `sessionId: '1788301024970-qpj1h3'`.
  - Because `environment-bridge` only drains `sessionId === 'ainekio-01'`, both `speak` tasks stayed `queued` forever and left execution `5d65330b` stuck in `waiting` (`effect_delivery`). (Meanwhile, at `20:55:26Z`, tasks with `sessionId: 'ainekio-01'` reached Body Control `computer-speech` immediately.)
- **Clean Root Fix:**
  - Add canonical `resolveEnvironmentSessionId(candidate?: unknown, options?: { fallbackToConnected?: boolean }): string` in `packages/core/src/environment-interface/store.ts` that validates any candidate `sessionId` against known/connected Environment Bridge sessions (`summarizeEnvironmentBridgeState().sessions` / `getLatestEnvironmentObservation`), falling back to the connected Bridge session when `candidate` is empty or is a Web Chat conversation ID.
  - Keep `context.sessionId` intact for `ConversationBufferNode` chat history, while resolving Bridge `sessionId` through `resolveEnvironmentSessionId` in `environmentEventRequestNode`, `environmentBridgeInputNode`, `embodiedToolDispatchNode` (`resolveBodyAvailability`), `deliverTTSOutput` (`tts.node.ts`), and `prepareRobotSpeechChunks` (`robot-speech.ts`).

### Root Cause 2A — `Semi-Auto` Timer Bypass (`novel_objects:bird`) + Stale `Full-Auto` `88%` Level Carryover
- **Source:** `packages/core/src/active-operator/activation.ts:140-172`, `brain/agents/active-operator/core.ts:62, 184-210`, `packages/core/src/nodes/robot-operator/task-catalog.node.ts:307`.
- **Mechanism:**
  1. `COMPANION_BEHAVIOR.md` (`lines 99, 183, 246`) specifies that `Semi` mode runs periodic assessments on `semiAssessmentMinutes` (`5` min) measured from entering `Semi` or finishing the last assessment, while physical events (`wake`, `tipped`, `rapid_movement`, `servo_stall`) have their dedicated Reactive/Bridge owners. However, `detectEnvironmentalConditionTrigger` (`activation.ts:160-170`) bypassed `waitForSemiAssessment()` after 20s whenever RT-DETRv2 detected a label (`novel_objects:bird` at `20:55:13.824Z`, 26s after switching to `Semi`), on posture changes, or after 180s stationary (`prolonged_stationary:180s`).
  2. In `b9be071f`, `task-catalog.node.ts:307` loaded the prior day's **`Full`-mode** assessment (`89febc9d`, `mode: "full"`, `robot-autonomy-executor: 88%`). When the Semi controller returned `delta: +42`, `autonomy-controller-parser.node.ts` computed `88 + 42 = 100%` and triggered `robot-autonomy-executor` on the very first assessment instead of starting `Semi` at `0%`.
- **Clean Root Fix:**
  1. Remove passive Semi timer bypasses (`pendingEnvironmentalTriggerReason` / `detectEnvironmentalConditionTrigger` on `environment-bridge-state.json` changes in `brain/agents/active-operator/core.ts`) so `Semi` genuinely enforces its `semiAssessmentMinutes` (`5` min) schedule.
  2. Persist `modeEnteredAt` in `ActiveOperatorConfig` (`active-operator.json`) whenever `autonomyMode` transitions in `ModeController.applyMode`. In `task-catalog.node.ts`, when `mode === 'semi'`, only retain `previous` assessment levels if `previous.mode === 'semi'` **and** `Date.parse(previous.assessedAt) >= Date.parse(modeEnteredAt)` — guaranteeing that entering `Semi` from `Reactive` or `Full` (or on fresh boot) starts all Semi operation baselines cleanly at `0%`.

### Root Cause 2B — Obsolete Oct-15 `ainekio-autonomy-20261015.gguf` LoRA + Self-Preempting Dev `inner` TTS Queue
- **Source:** `profiles/Ainekio/etc/models.json:728`, `packages/core/src/nodes/output/tts.node.ts:91-96`, `packages/core/src/queue/unified-queue-manager.ts:341-344, 724-736`, `packages/core/src/tts/providers/kokoro-service.ts:259-285`, `packages/core/src/context.ts:98-112`.
- **Mechanism:**
  1. **Broken Experimental Oct-15 LoRA:** `cognitiveModeMappings.environment.autonomy` was mapped to `llama-cpp-lora.24c5af08d4c402b0` (`ainekio-autonomy-20261015.gguf`), trained prior to the native 6-tool loop. In `b85ed61b`, it emitted memorized training boilerplate (`"The unchanged scene provides a concrete experiment rather than another camera command. This head position gives a testable visual hypothesis to investigate."`) and invoked `sense_environment({"owlv2_queries": ["Inspect the arrangement of objects in the room."]})` (a full sentence without `capture_photo: true`, so `lastFrameId` remained `null`) 11 times in 25 seconds. By contrast, `llama-cpp.qwen3.5:9b` (`persona`) executes native multimodal tool calls and natural companion speech cleanly.
  2. **Self-Preempting Dev `inner` TTS Queue + Piper Fallback on Abort:**
     - `tts.node.ts:94` omitted `mode: request.mode` from `tts.robot-speech` task input.
     - `UnifiedQueueManager.enqueue` (`unified-queue-manager.ts:343`) unconditionally called `applySpeechInterruption`, cancelling all leased and queued `tts.robot-speech` and `speak` tasks on every new speech admission.
     - Because KV-cached LLM steps took `~2.2s` while Kokoro synthesis took `~3.0–3.9s`, every step's `tts-thinking-out` (`mode: 'inner'`) aborted the previous step's in-flight Kokoro HTTP synthesis!
     - `KokoroService.synthesizeWithMetadata` (`kokoro-service.ts:261`) caught `AbortError` without checking `signal?.aborted`, logged `warn tts_fallback -> piper`, invoked Piper with an already-aborted signal, and `withUserContext` (`context.ts:99-110`) logged `ERROR context_function_failed: TTS generation aborted` on every step.
- **Clean Root Fix:**
  1. Keep `[qwen3.5:9b]` `lora-scaled` infrastructure active in `models.ini` for accepted 9B Persona LoRAs, and set `cognitiveModeMappings.environment.autonomy` in `profiles/Ainekio/etc/models.json` to `"llama-cpp.qwen3.5:9b"` so autonomous reasoning uses clean native `Qwen3.5-9B` tool calling instead of the obsolete Oct-15 experimental adapter.
  2. Pass `mode: request.mode` in `tts.node.ts` `tts.robot-speech` task input. In `UnifiedQueueManager.applySpeechInterruption`:
     - Outward speech (`replacement.input.mode !== 'inner'`) from a new turn/execution and explicit `interruptSpeech()` retain full immediate preemption (`speech-interruption.spec.ts` preserved).
     - Sequential speech emitted across steps of the **same durable execution** (`prior.durable?.executionId === replacement.durable?.executionId`) and dev thinking-aloud (`mode: 'inner'`) queue naturally in FIFO order on the existing serial `robot-speech-render` and `environment-speech` lanes—never self-aborting in-flight Kokoro synthesis/playback and never silently dropping utterances.
  3. Guard `KokoroService.synthesizeWithMetadata` so `AbortError` / `options?.signal?.aborted` rethrows directly without falling back to Piper (`context.ts` error logging remains untouched so genuine runtime errors are never masked).

---

## 3. Remediation Workstream Plan

| Wave / ID | Disjoint File Scope | Assigned Agent | Status |
| :--- | :--- | :--- | :--- |
| **`REM2-W1`** | `environment-interface/{store,index}.ts`, `nodes/environment/{body-event,bridge-input,embodied-tool-dispatch}.node.ts`, `nodes/output/tts.node.ts`, `tts/robot-speech.ts`, `tts/providers/kokoro-service.ts`, `queue/unified-queue-manager.ts`, `nodes/utility/workflow-call.node.ts`, `graph-runtime.ts` + targeted unit specs | Worker `REM2-W1` (`gemini-4-neon-xhigh`, `xhigh`) + Orchestrator root-purity cleanup | **COMPLETE** |
| **`REM2-W2`** | `active-operator/{types,state-persister,mode-controller,activation,index}.ts`, `packages/core/src/index.ts`, `brain/agents/active-operator/core.ts`, `nodes/robot-operator/task-catalog.node.ts`, `profiles/Ainekio/etc/models.json` + targeted unit specs | Worker `REM2-W2` (`gemini-4-neon-xhigh`, `xhigh`) | **COMPLETE** |
| **`REM2-BUILD`** | Rebuild `apps/site` (`pnpm build`) and verify compiled-agent & site bundle gates | Orchestrator | **COMPLETE** |
| **`REM2-AUDIT`** | Independent `gemini-4-carbon-high` (`--effort high`) verification across all 4 live root causes (`11-SECOND-LIVE-TEST-CARBON-HIGH-AUDIT.md`), regression tests, `./bin/audit check`, `pnpm test:qualification`, `pnpm typecheck`, and fresh `apps/site` release build | Final Auditor (`gemini-4-carbon-high`, `high`) | **COMPLETE — `OVERALL VERDICT: PASS`** |
