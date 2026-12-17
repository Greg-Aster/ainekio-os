# Autonomy, Agency (Desires), and Background Agents

**Status:** Audited & hardened (`2026-12-02`)

This guide documents Active Operator autonomy modes, the Desire / Agency lifecycle, autonomous background cognitive agents, storage boundary enforcement, owner-guarded HTTP/SSE APIs, and the zero-polling Agency / Active Operator UI.

---

## 1. Architecture Overview

```text
Site Web UI (owner-only Agency & Active Operator, zero polling)
  ├── LeftSidebar / CenterContent (Agency, Trust, Agent Catalog, Trigger Manager gated on $isOwner; guest writes disabled)
  ├── ActiveOperatorDashboard / ActiveOperatorSettings (shared Work Coordinator SSE, Emergency Stop in Semi + Full)
  ├── AgencyDashboard / ApprovalPrompt (readJsonSafe, POST SSE via readServerEvents, per-action busy/abort guards)
  └── MoodAgentSettings / ServerStatus / CuriosityCard (owner-only status/graph links, $canWriteMemory write gates)
  │
  ▼
Core HTTP/SSE APIs (fail-closed 401/403/423 + Cache-Control: no-store + sanitized 5xx + audit)
  ├── agency-access.ts          (shared owner/session/profile-lock guard, prototype-key validation, error sanitization)
  ├── agency.ts / agency-*.ts   (19 owner-guarded routes; POST-only outcome-review-stream; 15s SSE heartbeats + revocation)
  ├── active-operator.ts        (POST /config & POST /control {set-mode, emergency-stop}; readActiveOperatorStatus for SSE)
  ├── curiosity-questions.ts / mood-settings.ts / psychoanalyzer-config.ts (fail-closed RBAC + 423 + validation)
  └── system-error.ts           (POST /api/system-error: 401/403 non-guest, bounded fields, ISO timestamp, 423, audit)
  │
  ▼
Core Autonomy, Agency & Storage Owners (packages/core/src/)
  ├── storage-client.ts         (realpath + per-segment symlink rejection, O_NOFOLLOW + fstat EISDIR, 0o600/0o700 defaults)
  ├── active-operator/*         (ModeController, logs/run/active-operator-config.json 0o600 seeded from etc/active-operator.json)
  ├── queue/queue-system.ts     (emits non-sensitive queue.task_terminal on eventBus after terminal SQLite commits)
  ├── agency/*                  (assertAgencyOwner, withAgencyLock RMW, 0o600 + 423 propagation, archived guards, Object.hasOwn)
  ├── nodes/{robot-operator,curiosity,thought,dreamer,memory,agent,agency}/* (AbortSignal, attribution, Big Brother tool sandbox)
  └── terminal/{service,client}.ts (/tool provider validation, pre-daemon owner check)
  │
  ▼
Brain Autonomous & Background Agents (brain/agents/)
  ├── active-operator           (persistent robot-operator service; event-driven Full-Auto continuity via queue.task_terminal)
  ├── desire-generator / desire-planner (owner-only, MH_TRIGGER_USERNAME lock, single-pass encrypted episodic scan)
  ├── curiosity-researcher / curiosity-service / inner-curiosity (storageClient AES-256 writes, no raw .backups)
  ├── dreamer / daydreamer / reflector / train-of-thought / mood / psychoanalyzer / organizer / ingestor
  └── system-code-review        (owner-only entry, plain-object MH_TASK_PAYLOAD validation, canonical loadTrustLevel)
```

---

## 2. Active Operator, Full-Auto Continuity & Storage Hardening

### Runtime Configuration Split & Activation Baselines
- **Owners:** [state-persister.ts](../../../packages/core/src/active-operator/state-persister.ts), [mode-controller.ts](../../../packages/core/src/active-operator/mode-controller.ts), [activation.ts](../../../packages/core/src/active-operator/activation.ts), [task-catalog.node.ts](../../../packages/core/src/nodes/robot-operator/task-catalog.node.ts)
- Runtime-mutated Active Operator state (`autonomyMode`, `semiAssessmentMinutes`, `modeUpdatedAt`) persists atomically under `acquireLock` to `logs/run/active-operator-config.json` (`0o600`), seeded on first read from tracked read-only [etc/active-operator.json](../../../etc/active-operator.json) (`autonomyMode: "reactive"`, `semiAssessmentMinutes: 5`). Runtime mode transitions never modify tracked `etc/active-operator.json`.
- `ModeController.setMode()` stamps `modeUpdatedAt` on every mode transition (`reactive`, `semi`, `full`), refreshes the activation baseline on boot for both `semi` and `full` (matching standalone startup in [brain/agents/active-operator/core.ts](../../../brain/agents/active-operator/core.ts)), and drops dead `start()`, `stop()`, and `reset()` methods.
- `readActiveOperatorCatalogStatus()` filters prior assessments through `resolveActivationBaseline(assessments[0], mode, modeUpdatedAt)` so assessments from prior modes or boots never bleed into current Semi/Full status projections.
- Legacy `packages/core/src/autonomy.ts` and `etc/autonomy.json.template` (+ profile/CLI template copy scaffolding) are deleted.

### Event-Driven Full-Auto Continuity (Zero Polling)
- **Owners:** [queue-system.ts](../../../packages/core/src/queue/queue-system.ts), [brain/agents/active-operator/core.ts](../../../brain/agents/active-operator/core.ts)
- After `UnifiedQueueManager` commits terminal work transitions (`task_completed`, `task_failed`, `task_cancelled`, `task_expired`) to SQLite and releases the lease, `QueueSystem.queueListener` emits a non-sensitive `queue.task_terminal` event (`{ taskId, eventType, handler, type, state, producer }`) on `eventBus` without usernames or task payloads.
- `brain/agents/active-operator/core.ts` subscribes to `queue.task_terminal` (plus `graph.execution.completed`), removes dead `agent.completed` / `autonomy.goal_settled` listeners, and watches both `logs/run/active-operator-config.json` and `etc/{active-operator,services,agents}.json`.
- `evaluating` gates only on active `workflow.robot-autonomy-controller` tasks/executions. Dispatched operations, `environment.command`, and `tts.robot-speech` run asynchronously and never block the next Full-Auto assessment.

### Profile Storage Boundary & Permissions
- **Owner:** [storage-client.ts](../../../packages/core/src/storage-client.ts)
- `storageClient` enforces `realpathSync` containment and per-segment symlink rejection inside profile roots (including `.enc` ciphertext targets), rejects null bytes, reads via `O_RDONLY | O_NOFOLLOW` + `fstatSync` (preserving POSIX `EISDIR` on directories while rejecting non-regular files and enforcing optional `maxBytes`), and defaults file writes to `0o600` and created directories to `0o700`.
- [robot-operator.ts](../../../packages/core/src/robot-operator.ts), [mood-settings.ts](../../../packages/core/src/mood-settings.ts), and [psychoanalyzer-config.ts](../../../packages/core/src/psychoanalyzer-config.ts) enforce locked atomic `0o600`/`0o700` writes and clean up randomized temp files on failure.

---

## 3. Agency (Desires) Core, Nodes, Queue Handlers & Desire Agents

### Owner RBAC & Big Brother Tool Sandboxing
- **Owners:** [agency/config.ts](../../../packages/core/src/agency/config.ts), [agency/plan-policy.ts](../../../packages/core/src/agency/plan-policy.ts), [nodes/agency/desire-executor.node.ts](../../../packages/core/src/nodes/agency/desire-executor.node.ts), [agency/desire-execution-handler.ts](../../../packages/core/src/agency/desire-execution-handler.ts), [agency/desire-outcome-handler.ts](../../../packages/core/src/agency/desire-outcome-handler.ts), [agency/desire-checkin-handler.ts](../../../packages/core/src/agency/desire-checkin-handler.ts)
- `assertAgencyOwner(username, action)` enforces `role === 'owner'` across Desire generation, planning, approval, execution, outcome review, check-in, and queue handlers; `canAutoApprove()` refuses non-owners even under permissive trust modes.
- Digital desire steps in `desire-executor.node.ts` execute exclusively through `executeBigBrotherTool()` (`mode: 'tool'`, unique `toolTaskId`, `access: 'read-only'` by default; `'repair'` only for non-`'none'` step risk with explicit owner approval, `adaptive_auto`, or `yolo`), replacing unsandboxed `escalate()` execution in `ROOT`.
- [etc/cognitive-graphs/desire-executor.json](../../../etc/cognitive-graphs/desire-executor.json) routes Node `"8"` (`tts`) with `"defaultMode": "inner"` and `targetHandle: "innerDialogue"`.

### Storage Locking, AES-256 Scanning & Archived-Desire Invariants
- **Owners:** [agency/storage.ts](../../../packages/core/src/agency/storage.ts), [agency/desire-plan-review-transition.ts](../../../packages/core/src/agency/desire-plan-review-transition.ts), [agency/user-approval-transition.ts](../../../packages/core/src/agency/user-approval-transition.ts), [brain/agents/desire-generator/core.ts](../../../brain/agents/desire-generator/core.ts), [brain/agents/desire-planner/core.ts](../../../brain/agents/desire-planner/core.ts)
- `withAgencyLock` serializes Agency RMW mutations (in-process queue + cross-process `acquireLock` released in `finally`), writes with `mode: 0o600`, strictly validates `desireId`, `reviewId`, scratchpad `filename`, `entry.type`, and positive integer `version`/`attemptNumber`, and propagates `isProfileLockedError` (`423`) rather than swallowing locked reads as empty results.
- Archived zero-strength desires cannot be reopened or re-enqueued by late planner, approval, milestone, or check-in workers.
- `brain/agents/desire-generator/core.ts` loads episodic records in a single pass through encryption-aware `scanEpisodicMemoryRecords(username)`, failing closed when decryption/read fails on locked AES-256 profiles.
- Both `desire-generator` and `desire-planner` reject cross-user `--username` overrides against `MH_TRIGGER_USERNAME`, validate CLI flags inside `try {}`, and thread explicit `username` through all data loaders instead of zero-arg `getTargetUser()`.
- Dead fields (`minStrength`, `reinforcementBoost`, `logToTerminal`), 20 unused storage/config/type exports, dead `hasGarbageContent` ANSI filtering, repeated 19-directory legacy scans, and retired `desire_plan_review_recorder` / `hasSeparateRecorder` / dead node branches are removed. `brain/agents/desire-planner/index.ts` retains a 1-line barrel export for `agent-contract`.

---

## 4. Background Agents & `AGENTS.md` Compliance

- **Identity & Encryption ([brain/agents/](../../../brain/agents/)):**
  - `psychoanalyzer`, `curiosity-researcher`, `reflector`, `train-of-thought`, `dreamer`, `ingestor`, and `system-code-review` reject `--username` overrides against `MH_TRIGGER_USERNAME`, validate usernames/flags, and parse CLI arguments inside `try {}`.
  - `curiosity-researcher/core.ts` and `inner-curiosity-lifecycle.node.ts` write research records and receipts through `storageClient` (`mode: 0o600`, AES-256 `.enc`, fail-closed when locked, no plaintext `.backups/*.bak`).
  - `ingestor/core.ts` eliminates TOCTOU races by reading through `storageClient.read(..., maxBytes)` and its atomic `mtimeMs`.
  - `system-code-review` enforces `role === 'owner'`, validates `MH_TASK_PAYLOAD` as a plain object, and delegates trust resolution in [help-tickets/code-review.ts](../../../packages/core/src/help-tickets/code-review.ts) to canonical `loadTrustLevel({ strict: false, username })`.
  - `terminal/service.ts` validates optional `provider` on `POST /tool`; `terminal/client.ts` and `curiosity-research.node.ts` enforce owner/trust checks before spawning the `terminal` daemon and log unexpected `TerminalError` failures.
- **No Hidden Caps, Cutoffs, or Bias (Zero Model-Visible Prompt Changes):**
  - Removed hardcoded `AbortSignal.timeout(45_000)` (`curiosity-research.node.ts`), 10-minute `DEFAULT_EXECUTION_TIMEOUT` (`desire-executor.node.ts`), `maxTokens: 500`/`800` caps (`desire-checkin-evaluator`, `desire-question-generator`), `200`/`1500`-char step-result and memory truncations (`desire-outcome-reviewer`, `desire-plan-generator`, `curiosity-research`, `dreamer-dream-generator`, `loop-memory-search`), and `TECHNICAL_KEYWORDS` memory downweighting (`curiosity-memory-sampling.ts`, `reflection-memory-sampler.node.ts`).
  - Forwarded `AbortSignal` (and explicit `userId`/`cognitiveMode`) across all Agency and background-agent LLM nodes; fixed speaker/role attribution in outward curiosity, `loop-memory-search`, and `psychoanalyzer`.
  - Waking Active Operator `dreamer` dispatches (when `isSleepRuntimeActive()` is false) execute `daydream` mode using the existing `{{taskBrief}}` wiring.
  - Stripped dead `timeout: 300000` / `delaySeconds: 60` properties from `curiosity-mode.json`, `dreamer-mode.json`, and `train-of-thought.json`, removed dead ReAct V2 sections from [etc/operator.json](../../../etc/operator.json), and deleted 9 retired node registrations (`desire_plan_review_recorder`, `robot_goal_review_context`, `robot_autonomy_activity_history`, `robot_status_context_builder`, `robot_status_writer`, `curiosity_research_input`, `inner_curiosity_entry`, `inner_curiosity_no_memories`, `inner_curiosity_memory_search`) while preserving runtime-imported helpers (`readRobotAutonomyActivity`, etc.).

---

## 5. Owner-Guarded HTTP/SSE APIs & Zero-Polling UI

- **API Hardening ([router.ts](../../../packages/core/src/api/router.ts), [agency-access.ts](../../../packages/core/src/api/handlers/agency-access.ts), [validate-security-routes.ts](../../../scripts/validate-security-routes.ts)):**
  - All 19 surviving `/api/agency/*` routes require `guard: 'owner'` and are verified by `validate:security-routes`.
  - `POST /api/agency/desires/:id/outcome-review-stream` is `POST`-only (`GET` removed), and all 3 Agency SSE streams (`generate-plan-stream`, `run-stream`, `outcome-review-stream`) validate `401`/`403`/`423`/`400`/`404`/`409` before opening HTTP `200 text/event-stream`, emit 15s `.unref()` `: keepalive` heartbeats with mid-stream session/lock revocation checks, set `Cache-Control: no-store` and `X-Accel-Buffering: no`, and sanitize errors via `safeStreamErrorMessage`.
  - `POST /api/system-error`, `curiosity-questions`, `mood-settings`, `psychoanalyzer-config`, `active-operator`, `agency-plans`, and `agency-scratchpad` enforce fail-closed `401`/`403`/`423`, strict query/body/filename/length/ISO-timestamp bounds, `Cache-Control: no-store`, sanitized `5xx` errors, and post-persistence `audit()`. `help-tickets/index.ts` bounds `ticketDirCache` (LRU max 32 dirs, max 500 tickets/dir) without creating missing directories on read.
  - **Retired routes & control actions removed:** 8 uncalled `/api/agency/*` routes (`GET/PUT /api/agency/desires/:id`, `POST /api/agency/desires/:id/{confirm-complete,execute,feedback,ready-to-plan,request-revision}`, `PUT /api/agency/plans`), 2 uncalled Active Operator GET routes (`GET /api/active-operator/{status,config}` — keeping `readActiveOperatorStatus` for `/api/queue-stream` SSE), and 3 unused `POST /api/active-operator/control` actions (`start`, `stop`, `reset`).
- **Site UI ([apps/site/src/components/](../../../apps/site/src/components/)):**
  - Zero `setInterval` polling and zero `{@html}` / `innerHTML` sinks across all Agency, Active Operator, Mood, Curiosity, and Sidebar components.
  - `AgencyDashboard.svelte` uses `POST` + `readServerEvents` for `outcome-review-stream` (removing unused `apiEventSource`/`streamEventSource`), `readJsonSafe` across all fetch sites, per-action busy/abort guards, `[0, 100]` progress clamping, `$isOwner` gating, and removes retired `minStrength`/`reinforcementBoost` inputs.
  - `ActiveOperatorSettings.svelte` renders Emergency Stop in both `semi` and `full` modes with an independent `stopping` guard (never disabled by `saving`) and `readJsonSafe`; `ActiveOperatorDashboard.svelte` gates `useWorkCoordinator()` on `$isOwner` and clamps widths to `[0, 100]`.
  - `LeftSidebar.svelte`, `CenterContent.svelte`, `ServerStatus.svelte`, `MoodAgentSettings.svelte`, and `CuriosityCard.svelte` gate owner-only views/fetches/graph-editor links on `$isOwner` and mutating controls (`Skip`, Memory edits, persona facet cycle, quick preferences) on `$canWriteMemory`.

---

## 6. Verification Commands

- `pnpm validate:autonomy-agency` — runs all 48 System #4 Core, Agency, Node, API security, and Brain agent test suites (`package.json`).
- `pnpm validate:system-code-review` — runs Help Tickets, failure notices, client system-error reporter, and `system-code-review` agent tests.
- `pnpm validate:security-routes` — enforces owner RBAC on `/api/agency/*`, `POST`-only `outcome-review-stream`, and absence of all 10 retired routes.
- `pnpm validate:graphs && pnpm validate:node-defaults && pnpm audit:graph-executors && pnpm validate:tts-node-ownership` — validates all 23 cognitive graphs, 189 nodes, and visible TTS / Inner Dialogue ownership invariants.
