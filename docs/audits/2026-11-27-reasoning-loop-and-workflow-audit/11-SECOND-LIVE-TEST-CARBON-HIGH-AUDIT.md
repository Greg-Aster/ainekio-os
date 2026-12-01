# 11 — Second Live Simulation Test Remediation — Independent Final Verification Audit (`REM2-AUDIT`)

- **Audit Date:** 2026-11-28
- **Auditor:** Independent Final Verification Auditor `REM2-AUDIT` (Gemini 4 Carbon (High), `--effort high`)
- **Forensic Baseline & Contracts Audited Against:**
  - `docs/audits/2026-11-27-reasoning-loop-and-workflow-audit/10-SECOND-LIVE-TEST-FORENSIC-AND-REMEDIATION.md`
  - `docs/robot/ROBOT_BIBLE.md`, `docs/robot/COMPANION_BEHAVIOR.md`, `docs/robot/BODY_CAPABILITIES.md`
  - `AGENTS.md`
- **Mode & Remote-Safety Guarantee:** Strictly read-only across all production source files, cognitive graphs, tests, profiles, `qualification-lock.json`, and `~/.config/llama.cpp/models.ini`. Contains zero API keys, tokens, personal home-directory paths, SSH/LAN endpoints, or private profile contents.

---

## 1. Executive Summary & Overall Verdict

### **`OVERALL VERDICT: PASS`**

Independent source inspection, execution-path tracing, git diff verification, and automated gate/test execution across `REM2-W1`, `REM2-W2`, and the compiled `apps/site` release bundle (`apps/site/dist -> build/releases/6f25a523-adce-4752-92b1-78d1b1b6dc67`) confirm that **all four root causes uncovered in the Second Live Simulation Test (`20:52`–`20:56` UTC) are resolved at their authoritative owners with zero symptom-masking patches, zero regressions, and 100% passing verification gates**.

### Special Architectural Requirements Verification (Installation Owner Mandate)

| Mandate | Verified Evidence | Status |
| :--- | :--- | :--- |
| **Zero UI deduplication / duplicate-hiding hacks** | `git diff HEAD -- apps/site/src/lib/client/buffer-feed.ts` is completely empty (`0` lines changed). `ChatInterface.svelte` (`lines 130-146, 535-549`) contains zero text-matching or duplicate-hiding filters; `buffer-feed.ts` (`lines 13-19, 64-75`) projects strictly by foreign-key `deliveryIdentity` (`[responseEntry.mode, responseEntry.id]`, `[source, idempotencyKey]`, or `['task', taskId]`). `workflow-call.node.ts` (`lines 17, 31-33, 43`) and `graph-runtime.ts` (`lines 120-147, 205-256`) restore the canonical `responseEntry` foreign-key identity of the single persisted `conversation_buffer` entry inside `environment-conversation-mode.json` when proven by actual graph wiring. | **`PASS`** |
| **Zero regex-guessing on `sessionId`** | `resolveEnvironmentSessionId` in `packages/core/src/environment-interface/store.ts:943-968` contains **zero** regex heuristics on chat IDs: it validates `candidate` strictly against registered Environment Bridge state (`summarizeEnvironmentBridgeState().sessions`, `getEnvironmentBridgeDiagnosticsSnapshot().sessions`, `getLatestEnvironmentObservation(trimmed)`) and falls back to the freshest connected Bridge session when `fallbackToConnected !== false`. `environmentEventRequestNode` in `packages/core/src/nodes/environment/body-event.node.ts:64-69` never reads `context.sessionId` for its Bridge `sessionId` output port while preserving `context.sessionId` intact for `ConversationBufferNode` (`line 101`). | **`PASS`** |
| **Zero error-log suppression in `context.ts`** | `withUserContext` in `packages/core/src/context.ts:58-114` (`catch` block at `lines 98-112`) is **100% untouched** relative to `HEAD` (`801cb6a3`): every uncaught error still logs via `console.error` and records `audit({ level: 'error', event: 'context_function_failed', ... })` before rethrowing, with zero `AbortError` suppression. *(Note: the only diff in `git diff HEAD -- packages/core/src/context.ts` is the earlier consolidation wave's deletion of the unused deprecated `setUserContext` / `clearUserContext` helpers; zero lines of `withUserContext` were altered.)* | **`PASS`** |
| **Zero silent dropping / coalescing of thoughts** | `UnifiedQueueManager.applySpeechInterruption` (`packages/core/src/queue/unified-queue-manager.ts:724-755`) queues dev `mode: 'inner'` utterances (`tts.robot-speech` with `input.mode === 'inner'` and `speak` commands with `metadata.speechMode === 'inner'`, `lines 726-736`) and sequential utterances from the same durable execution (`prior.durable?.executionId === replacement.durable.executionId`, `lines 743-750`) in strict FIFO order on the serial `robot-speech-render` and `environment-speech:<sessionId>` lanes without self-aborting active Kokoro synthesis/playback and without cancelling/dropping queued thoughts. Cross-turn outward `conversation` speech (`exec-2 !== exec-1`) and explicit `interruptSpeech()` (`replacement === undefined`) retain immediate preemption. | **`PASS`** |

---

## 2. Full Checklist Audit Findings

### 1. Issue 1A — `workflow_call` Child `responseEntry` Identity Resolution (`PASS`)

- **Files Inspected:**
  - `packages/core/src/nodes/utility/workflow-call.node.ts:12-45`
  - `packages/core/src/graph-runtime.ts:120-256`
  - `packages/core/src/api/handlers/persona-chat.ts:426-530`
  - `apps/site/src/lib/client/buffer-feed.ts:13-88`
  - `etc/cognitive-graphs/environment-mode.json:359-383, 976-985`
  - `etc/cognitive-graphs/environment-conversation-mode.json:15-231`
  - `packages/core/src/graph-loading.spec.ts:169-319`
  - `apps/site/src/lib/client/buffer-feed.spec.ts:100-136`
- **Root-Cause Verification:**
  1. In `workflow-call.node.ts:31-33, 43`, after `context.graphExecution.callGraph(loaded.graph, ...)` completes `environment-conversation-mode.json`, `workflowCallNode` computes `findResponseEntryReference(loaded.graph, child, childResult, childResult.output !== undefined ? 'output' : 'response')` and exposes `responseEntry` on its declared output port (`line 17`). Inside `environment-conversation-mode.json`, `findResponseEntryReference` traces `12` (`stream_writer`) <- `memory-capture` (`passthrough`) <- `conversation-buffer` (`response`) <- `response` (`environment_conversation_result`), proving exact wiring identity to `entries[0].meta.idempotencyKey`.
  2. In `graph-runtime.ts:205-256`, when top-level `environment-mode.json` completes, `isWorkflowCallFedFromSelected` traverses backward from completed `workflow_call` nodes (`deliver-reply`) across `context` / `invocation` -> `embodied_tool_wait` (`dispatchState`) -> `embodied_tool_dispatch` (`response`, `oneShotResponse`) -> `reasoning-model` / `fast-one-shot`, confirming that `deliver-reply` was genuinely fed by the selected response origin before accepting `extractWorkflowCallResponseEntryId(node.outputs)` (`lines 120-147`, excluding `-terminal.json` buffers and ambiguous multi-entry outputs).
  3. On plain conversational turns (`reasoning-model.outputs.response` non-empty), `persona-chat.ts:428-430, 519-522` attaches `responseEntry: { mode: 'conversation', id: entryKey }` to the `answer` event, which `projectBufferFeed` (`buffer-feed.ts:64-72`) overlays onto the single SSE `conversation_buffer` record. On tool-terminated turns (`complete_or_park_objective({ speak_final })` where `reasoning-model.outputs.response === ''`), `persona-chat.ts:446, 520` emits `response: ''`, which `ChatInterface.svelte:137` ignores so only the single `conversation_buffer` SSE record renders.
  4. `graph-loading.spec.ts:178-319` exercises both the child `environment-conversation-mode.json` topology and parent `environment-mode.json` topology, plus negative tests proving unwired or unrelated-upstream `workflow_call` nodes return `undefined`. `buffer-feed.spec.ts:102-134` verifies arrival-order invariance and proves equal text without matching foreign-key identity is never merged.

---

### 2. Issue 1B — Browser Chat vs. Environment Bridge `sessionId` Separation (`PASS`)

- **Files Inspected:**
  - `packages/core/src/environment-interface/store.ts:939-968`
  - `packages/core/src/nodes/environment/body-event.node.ts:60-117`
  - `packages/core/src/nodes/environment/bridge-input.node.ts:198-227`
  - `packages/core/src/nodes/environment/embodied-tool-dispatch.node.ts:149-171, 447-452`
  - `packages/core/src/nodes/output/tts.node.ts:87-115`
  - `packages/core/src/tts/robot-speech.ts:132-211`
  - `packages/core/src/nodes/environment/request-routing.spec.ts:533-594`
  - `packages/core/src/nodes/output/tts-output-routing.spec.ts:238-328`
- **Root-Cause Verification:**
  1. `resolveEnvironmentSessionId` (`store.ts:943-968`) checks actual registered Bridge state (`bridge.sessions`, `diagnostics.sessions`, `getLatestEnvironmentObservation(trimmed)`) with zero pattern matching or format assumptions on session IDs.
  2. `environmentEventRequestNode` (`body-event.node.ts:64-69`) resolves its Bridge `sessionId` output port strictly from `robotOperatorContext.sessionId`, `context.environmentObservation.sessionId`, or `resolveEnvironmentSessionId()`, never reading `context.sessionId` (which remains untouched on `context` for `ConversationBufferNode` at `line 101`).
  3. Defense-in-depth across downstream Environment/TTS owners:
     - `environmentBridgeInputNode` (`bridge-input.node.ts:206-211`) resolves `inputs.sessionId` through `resolveEnvironmentSessionId(inputSessionId, { fallbackToConnected: !propertySessionId })` unless it already matches the triggering `supplied.sessionId`.
     - `resolveBodyAvailability` (`embodied-tool-dispatch.node.ts:149-159`) validates `sessionId` against `bridge.sessions` and falls back to `observation?.sessionId || resolveEnvironmentSessionId(trimmedSessionId)`, propagating the resolved Bridge `sessionId` on its `sessionId` output port (`lines 431, 451, 1505`) to `tts-out` and `tts-thinking-out`.
     - `deliverTTSOutput` (`tts.node.ts:88-95`) and `prepareRobotSpeechChunks` (`robot-speech.ts:137-143`) validate `sessionId` via `resolveEnvironmentSessionId(..., { fallbackToConnected: false }) || getRobotSpeakerSession()`, only permitting a raw unverified `sessionId` when zero Bridge state exists (isolated unit mocks), and throwing `'The Environment Bridge robot speaker is not ready'` if Bridge state exists without a ready speaker session rather than enqueuing stranded tasks under a Web Chat tab ID.
  4. Verified by `request-routing.spec.ts:533-594` and `tts-output-routing.spec.ts:238-328` using the exact incident format (`'1788301024970-qpj1h3'` and `'conv-1788301024970-abc123'`).

---

### 3. Issue 2A — `Semi-Auto` Strict Periodic Timer & `0%` Mode-Entry / Boot Baseline (`PASS`)

- **Files Inspected:**
  - `brain/agents/active-operator/core.ts:1-227`
  - `brain/agents/active-operator/index.spec.ts:1-407` (specifically verifying `lines 350-407` and `line 388`)
  - `packages/core/src/active-operator/types.ts:1-15`
  - `packages/core/src/active-operator/state-persister.ts:1-76`
  - `packages/core/src/active-operator/mode-controller.ts:90-223`
  - `packages/core/src/active-operator/activation.ts:1-76`
  - `packages/core/src/nodes/robot-operator/task-catalog.node.ts:292-352`
  - `packages/core/src/active-operator/activation.spec.ts:485-690`
  - `packages/core/src/nodes/robot-operator/autonomy-workflow.spec.ts:590-759`
- **Root-Cause Verification:**
  1. **Complete Removal of Passive Semi Timer Bypasses:** Repo-wide search across `packages/`, `brain/`, `apps/`, `tests/`, `scripts/`, and the active compiled site release (`6f25a523-adce-4752-92b1-78d1b1b6dc67`) confirms **zero** remaining occurrences of `detectEnvironmentalConditionTrigger`, `novel_objects`, `prolonged_stationary`, or `pendingEnvironmentalTriggerReason`. In `brain/agents/active-operator/core.ts:172-186`, both the `environment-bridge-state.json` watcher (`line 176: if (!config.enabled || mode !== 'full' ...)`) and `bufferNotificationsDir` watcher (`line 184: if (getOperatorMode() !== 'full') return`) are strictly gated to `full` mode, while `assess()` (`lines 73-77, 103, 108`) resets `semiAssessmentSince = Date.now()` on mode/timestamp change and enforces `waitForSemiAssessment()` (`semiAssessmentMinutes * 60_000`, default `5` min).
  2. **Clean `index.spec.ts:388` Comment Check:** Inspected `brain/agents/active-operator/index.spec.ts:388-394`: line 388 reads `// Mid-interval conversation and inner buffer writes must neither bypass nor reset the Semi timer.` — completely clean, with zero stale references to the deleted function anywhere in the file.
  3. **`0%` Mode-Entry & Boot Baseline (`modeUpdatedAt` + `resolveActivationBaseline`):**
     - `ActiveOperatorConfig` (`types.ts:4-8`) persists optional ISO `modeUpdatedAt`, normalized by `state-persister.ts:17-36`.
     - Every entry into `Semi` stamps `modeUpdatedAt`: `ModeController.applyMode` (`mode-controller.ts:125, 204-208`) stamps `modeUpdatedAt` whenever `modeChanged`, `ModeController.applyConfiguredMode` (`mode-controller.ts:105-107`) stamps `modeUpdatedAt` when booting into `semi`, and `updateConfig` (`state-persister.ts:66-73`) stamps `modeUpdatedAt` on direct `autonomyMode: 'semi'` config transitions while preserving `modeUpdatedAt` when editing `semiAssessmentMinutes`.
     - `task-catalog.node.ts:308-309` passes `(latestAssessment, mode, activeOperatorConfig.modeUpdatedAt)` into `resolveActivationBaseline` (`activation.ts:52-76`), which returns `null` in `semi` whenever `previous.mode !== 'semi'` or `Date.parse(previous.assessedAt) < Date.parse(modeUpdatedAt)` (or unparseable), and strips any non-`semi` level entries—preventing prior `Full`-mode `88%` assessments or pre-transition `Semi` levels from carrying into a newly entered or freshly booted `Semi` session.
  4. Verified end-to-end by `activation.spec.ts:485-690`, `autonomy-workflow.spec.ts:590-759`, and `brain/agents/active-operator/index.spec.ts:146-166, 350-407`.

---

### 4. Issue 2B — Native `qwen3.5:9b` Autonomy Mapping, Non-Self-Preempting FIFO TTS & Kokoro `AbortError` Guard (`PASS`)

- **Files Inspected:**
  - `profiles/<owner-profile>/etc/models.json:716-730`
  - `~/.config/llama.cpp/models.ini:1-89`
  - `packages/core/src/nodes/output/tts.node.ts:97-103`
  - `packages/core/src/tts/robot-speech.ts:155-205`
  - `packages/core/src/durable-execution/runtime.ts:46-91` & `coordinator-outbox.ts:15-30`
  - `packages/core/src/queue/unified-queue-manager.ts:341-345, 717-755`
  - `packages/core/src/tts/providers/kokoro-service.ts:259-302`
  - `packages/core/src/context.ts:58-114`
  - `packages/core/src/queue/speech-interruption.spec.ts:73-156`
  - `packages/core/src/nodes/output/tts-output-routing.spec.ts:330-380`
- **Root-Cause Verification:**
  1. **Native `qwen3.5:9b` Autonomy Role Mapping + Intact LoRA Infrastructure:**
     - Profile `etc/models.json:728` maps `cognitiveModeMappings.environment.autonomy` (as well as `dual.autonomy` at `line 713` and `agent.autonomy` at `line 742`) to `"llama-cpp.qwen3.5:9b"`, retiring the obsolete Oct-15 `ainekio-autonomy-20261015.gguf` adapter from active autonomy routing while `~/.config/llama.cpp/models.ini:3-30` retains `[qwen3.5:9b]` (`ctx-size = 32768`, `lora-scaled = ...:0`) and live `http://127.0.0.1:8080/health` responds `{"status":"ok"}`.
  2. **Non-Self-Preempting FIFO Speech Queueing Across Steps & Dev `inner` Thoughts:**
     - `tts.node.ts:100` forwards `mode: request.mode` into durable `tts.robot-speech` task input, and `prepareRobotSpeechChunks` (`robot-speech.ts:158`) stamps `speechMode: options.mode` into each `speak` command's metadata. Both `tts.robot-speech` and its child `speak` chunks admitted via `admitDurableChildDispatch` -> `executionWorkInput` (`coordinator-outbox.ts:25`) carry `durable.executionId`.
     - `UnifiedQueueManager.applySpeechInterruption` (`unified-queue-manager.ts:724-755`) returns early without cancelling prior speech when `replacement` is `mode === 'inner'` / `speechMode === 'inner'` (`lines 726-736`), and skips `prior` tasks belonging to the same durable execution (`replacement?.durable?.executionId && prior.durable?.executionId === replacement.durable.executionId`, `lines 743-750`), letting sequential steps and dev thinking-aloud utterances play in FIFO order on `robot-speech-render` and `environment-speech:<sessionId>`. New outward turns (`exec-2 !== exec-1`) and explicit `interruptSpeech()` still preempt immediately (`speech-interruption.spec.ts:73-156`).
  3. **Kokoro `AbortError` Rethrow Without Piper Fallback or Error Hiding:**
     - `KokoroService.synthesizeWithMetadata` (`kokoro-service.ts:260-267`) checks `Boolean(options?.signal?.aborted) || (error as Error | undefined)?.name === 'AbortError'`, emits `KOKORO_SYNTHESIZE_FAILED` with `{ aborted: true, level: 'info' }`, and rethrows `error` directly before `autoFallbackToPiper` (`line 270`), preventing spurious `tts_fallback -> piper` attempts on aborted requests (`tts-output-routing.spec.ts:330-380`).
     - `packages/core/src/context.ts:98-112` remains completely unmodified so genuine context execution failures are never masked.

---

## 3. Repository Gates, Typechecks, Test Suites & Remote-Safety Verification

| Verification Gate / Command | Outcome | Details |
| :--- | :--- | :--- |
| **Locked Golden Qualification Integrity** (`git diff tests/qualification/autonomy-and-architecture-gate.spec.ts docs/technical/qualification-lock.json` + `sha256sum`) | **`PASS`** | Diff is empty; SHA-256 matches `1c862efd6c47c14e300139d561a814f55df407e5854a73923abba515158a2fc9` byte-for-byte. |
| **`pnpm typecheck` (All 8 Workspaces)** | **`PASS`** | `core`, `brain`, `cli`, `agent-runtime`, `scripts`, `tests`, `mobile`, and `site` (`astro check` `0` errors; `svelte-check` `0` errors) all exited `0`. |
| **`./bin/audit check`** | **`PASS`** | `Current architecture violations: 0` (`1463/1592` tracked files under `MAINTAINED_SURFACE.md`). |
| **`pnpm test:qualification`** | **`PASS`** | `4/4` locked qualification gates passed. |
| **`pnpm --dir apps/site test:compiled-agents`** | **`PASS`** | `3/3` compiled-runtime tests passed against `apps/site/dist -> build/releases/6f25a523-adce-4752-92b1-78d1b1b6dc67` (`0` occurrences of deleted Semi bypass symbols in compiled release chunks/agents). |
| **`apps/site/src/lib/client/buffer-feed.spec.ts`** | **`PASS`** | `1/1` (`all assertions passed`). |
| **Core & Brain Remediation Unit Suites** | **`PASS`** | `graph-loading.spec.ts`, `request-routing.spec.ts`, `tts-output-routing.spec.ts`, `activation.spec.ts`, `autonomy-workflow.spec.ts`, `speech-interruption.spec.ts`, `tts-node-ownership.spec.ts`, and `brain/agents/active-operator/index.spec.ts` — **`66/66` tests passed (`0` failures)**. |
| **Adjacent TTS, Bridge & Active Operator Suites** | **`PASS`** | `pnpm validate:tts-synthesis` (`28/28` + ownership + `kokoro_server.py` compile), `pnpm validate:tts-delivery-queue`, `state-persister.spec.ts`, `active-operator/agent.spec.ts`, `active-operator/index.spec.ts`, `bridge-input.node.spec.ts`, `conversation-delivery.spec.ts`, `conversation-linkage.spec.ts`, `speech-progress.spec.ts` — **100% passed (`0` failures)**. |
| **`git diff --check` on `REM2` Files** | **`PASS`** | Zero whitespace or conflict-marker issues across all 25 `REM2` source and test files. |
| **Remote-Safety Scan (`docs/audits/2026-11-27-reasoning-loop-and-workflow-audit/` & `REM2` Tracked Files)** | **`PASS`** | Zero personal home-directory paths, usernames, API keys, or secrets across `00-*.md`..`11-*.md` and all `REM2` modified tracked files. *(Operational notes below.)* |

### Non-Blocking Operational & Pre-Publication Notes (Outside `REM2` Code Scope)

1. **Pre-Publication Local Transport Config in `etc/services.json:56-62`:** As previously recorded in `09-COMPANION-REMEDIATION-CARBON-HIGH-AUDIT.md:172`, uncommitted working-tree `etc/services.json` currently holds active machine-local SSH/Cloudflare bridge connection fields (`accessEnvFile`, `sshTarget`) for the live Body Control link, which `pnpm validate:user-agnostic` flags. Keep those local host connection lines unstaged when creating any remote-bound git commit.
2. **Historical Pre-Fix Queue Rows (`REM2-BUILD` Runtime State):** Read-only inspection of untracked `logs/run/queue/work-items.sqlite` shows the two pre-remediation `environment.command` (`speak`) rows from the `20:54Z` incident run (`task-1795899248946-098138a8` and `task-1795899251502-ee1e5896`) still in `state = 'queued'` on nonexistent session `'1788301024970-qpj1h3'`. Because resource lanes and `dispatchEnvironmentActions` / `applySpeechInterruption` are scoped per `sessionId`, they cannot block `ainekio-01` speech or motion, but cancelling those two stale rows before the next live test will reset `summarizeEnvironmentBridgeState().pendingCommandCount` back to `0`.

---

**Signed:** `REM2-AUDIT` — Independent Final Verification Auditor (Gemini 4 Carbon (High), `--effort high`)
