# Work Coordinator, Durable Execution, Event Bus, and Agent Supervision

**Status:** Audited & hardened (`2026-12-01`)

This guide documents the single execution, scheduling, process-supervision, and live-observation backbone shared by chat turns, autonomous workflows, Sleep, training, and persistent services.

---

## 1. Architecture Overview

```text
Web / Mobile UI (zero polling)
  │  SSE: /api/queue-stream       (work-coordinator.ts -> sleep-status.ts, trigger-manager.ts)
  │  SSE: /api/monitor/stream     (agent-catalog.ts -> AgentMonitor, AgentCatalog*)
  ▼
Core API Handlers (fail-closed 401/403/423 + session-validated SSE heartbeats)
  │
  ├──► Work Coordinator (packages/core/src/queue/)
  │      ├── UnifiedQueueManager     (in-memory lanes, leases, resource pruning)
  │      ├── QueuePersister          (logs/run/queue/work-items.sqlite, 0o600 WAL/SHM, AES-256 payload encryption)
  │      ├── ExecutionEngine         (handlers, isolated finite-agent runner, shutdown unwind)
  │      ├── TriggerManager / Config (etc/agents.json, active-session targeting, timezone-aware clocks)
  │      └── SleepWorkflow / Runtime (logs/run/sleep-state.json, 8 stages, waking -> awake transition)
  │
  ├──► Durable Execution (packages/core/src/durable-execution/)
  │      ├── ExecutionStore          (<profile>/state/sessions/executions.sqlite, keyed HMAC blob dedup)
  │      ├── Checkpointer & Runtime  (LangGraph checkpoints, deferred resume relay, lease fencing)
  │      ├── Coordinator Outbox      (durable dispatch/receipt handoff & conflict rejection)
  │      └── Recovery & Loop Guard   (authenticated recovery, non-dispatch receipts, action-joined loop check)
  │
  ├──► Event Bus (packages/core/src/infrastructure/event-bus/)
  │      └── ws://127.0.0.1:3100     (per-boot 0o600 event-bus.token, explicit subscribe, 4 MiB backpressure)
  │
  └──► Agent Supervision & Audit (packages/core/src/)
         ├── AgentCatalogService     (etc/agents.json + etc/services.json + verified brain paths)
         ├── AgentProcessRunner      (per-agent startup lock, sanitized env, PGID/starttime tracking)
         ├── AgentExecutableResolver (strict kebab-case IDs, realpath brain containment, allowService guard)
         ├── Locks                   (0o700 dir, O_NOFOLLOW symlink rejection, atomic .reclaim mutex)
         └── Audit & Logging         (0o700/0o600, secret redaction, strict YYYY-MM-DD, O(N) reverse reader)
```

---

## 2. Work Coordinator & Durable Execution

### Queue Persistence & AES-256 Privacy
- **Owner:** [queue-persister.ts](../../../packages/core/src/queue/queue-persister.ts), [unified-queue-manager.ts](../../../packages/core/src/queue/unified-queue-manager.ts)
- `logs/run/queue/` is enforced `0o700` (non-symlink), and `work-items.sqlite` plus its `-wal` and `-shm` sidecars are enforced `0o600` after enabling WAL and on commits.
- Tasks belonging to AES-256 encrypted profiles encrypt sensitive payload fields (`input`, `result`, `output`, `metadata`, `error`, `admissionIdentity`) into `__encryptedPayload` via `profileDataCodec(username)` (omitting completed `output` chunks once terminal), keeping only non-sensitive scheduling envelope fields readable for lane/lease management. Locked profiles load safely without crashing, preserve raw ciphertext across saves, and decrypt lazily via `decryptLockedTask()` once unlocked.
- Idle per-execution resource lanes (`execution:<id>`) are pruned from `UnifiedQueueManager.resources` once `currentRunning === 0` and no active task references them.
- `importState()` runs `supersedePendingDisplay()` chronologically by `createdAt` rather than priority-sorted map order.
- `'system'` and `'anonymous'` tasks never set `failureNoticePending = true`, preventing stalled terminal-history eviction.

### Coordinator Token & Internal Enqueue Boundary
- **Owner:** [work-coordinator-ownership.ts](../../../packages/core/src/queue/work-coordinator-ownership.ts), [work-submission.ts](../../../packages/core/src/queue/work-submission.ts)
- `claimWorkCoordinatorOwnership()` rotates a fresh 32-byte random hex `service-token` per coordinator boot using an atomic `0o600` temp file + rename inside non-symlink `0o700` `logs/run/queue/`.
- `getWorkCoordinatorUrl()` accepts only `http://` loopback origins (`127.0.0.1`, `localhost`, `[::1]`) and integer ports `1..65535`; `submitCoordinatorWork()` sets `redirect: 'error'`.
- `POST /api/internal/work-coordinator/enqueue` enforces loopback-only host/proxy-header validation in both `router.ts` and `unified-queue.ts` even when `MH_EXPOSURE_MODE=shared`.

### Execution Engine & Finite-Agent Isolation
- **Owner:** [execution-engine.ts](../../../packages/core/src/queue/execution-engine.ts), [queue-system.ts](../../../packages/core/src/queue/queue-system.ts), [chat-work-handler.ts](../../../packages/core/src/queue/chat-work-handler.ts)
- `ExecutionEngine.registerAgentHandler()` and `resolveHandler()` enforce `/^[a-z0-9]+(?:-[a-z0-9]+)*$/`, reject persistent services (`lifecycle === 'service'`), and pass `{ allowService: false }` to `resolveAgentExecutablePath()`. Unsafe dynamic handler registration from `QueueSystem.enqueue()` is removed.
- Spawned agents receive an allowlisted child environment (`buildSanitizedAgentEnv()`), stripping unrelated host secrets (`MH_ENVIRONMENT_BRIDGE_TOKEN`, `MH_ENVIRONMENT_ADAPTER_TOKEN`, `MH_TERMINAL_VIEWER_TOKEN`, cloud API keys) while retaining required runtime vars and `MH_TASK_PAYLOAD`.
- `dispatchReady()` attaches `.catch()` so handler or post-handler receipt delivery failures on locked profiles never terminate Node 22 with an unhandled rejection. Post-handler `complete()` persistence failures never re-queue already-completed work.
- `ExecutionEngine.stop()` signals a dedicated shutdown `AbortController` (separate from user cancellation `cancellationRequestedAt`) so active work unwinds cleanly on SIGTERM while preserving `'leased'` state for restart recovery. `dispose()` detaches the queue listener from the singleton manager.
- `chat-work-handler.ts` resolves authoritative live user records via `getUserByUsername(task.username)` (rejecting missing/mismatched `metadata.requestUser` and passing real `user.id`) and buffers split-chunk SSE error events across stream chunks.

### Durable Execution Store, Outbox, Recovery & Loop Detection
- **Owner:** [store.ts](../../../packages/core/src/durable-execution/store.ts), [storage.ts](../../../packages/core/src/durable-execution/storage.ts), [checkpointer.ts](../../../packages/core/src/durable-execution/checkpointer.ts), [coordinator-outbox.ts](../../../packages/core/src/durable-execution/coordinator-outbox.ts), [recovery.ts](../../../packages/core/src/durable-execution/recovery.ts), [runtime.ts](../../../packages/core/src/durable-execution/runtime.ts), [work-results.ts](../../../packages/core/src/durable-execution/work-results.ts), [loop-detection.ts](../../../packages/core/src/durable-execution/loop-detection.ts)
- `openExecutionStore()` fails closed when `resolved.usingFallback` is true (preventing split-brain writes onto fallback storage). `ExecutionStore` closes `this.db` if open/migration fails and rejects `schemaVersion > EXECUTION_SCHEMA_VERSION`.
- `profileDataCodec(username).digest()` uses keyed HMAC-SHA256 for AES-256 profiles so identical checkpoint blobs deduplicate across random IVs without leaking plaintext hashes; `checkpointer.ts` commits blobs only after idempotency/conflict checks.
- Pre-dispatch cancellation/expiry (`!startedAt && !bodyLease`) delivers correlated `not_sent` receipts across **all** `environment_command` types (not just `speak`/`faceExpression`) so waiting parents never deadlock.
- `runDurableGraph()` relays pending outbox dispatches after releasing its lease (flushing deferred `graph_resume` wakes); `QueueSystem.confirmRobotStopped()` also relays the outbox.
- `requestRecovery()` and `recoverDurableExecutions()` avoid duplicate `graph.resume` dispatches while a live writer or queued/waiting `graph.resume` exists, and settle obsolete recovery rows when `checkpoint_version` advances.
- Terminal `execution_event` conflicts (target already terminated or incompatible) transition via `rejectExecutionInput()` instead of head-of-line blocking the sender's outbox and pruning.
- `QueueSystem.cancelTask()` excludes `durable.executionId` for `scope === 'independent'` child work and still cancels the queue task even when the execution store is locked or retired.
- `evaluateExecutionLoopGuard()` guards `canonicalJson` against `undefined`, joins `action_accepted` via `actionId` to real dispatched/result action payloads, and reads real `EnvironmentFeedback` progress fields.

---

## 3. Event Bus, Agent Supervision, Locks, Triggers, Sleep & Audit

### Event Bus (`ws://127.0.0.1:3100`)
- **Owner:** [server.ts](../../../packages/core/src/infrastructure/event-bus/server.ts), [client.ts](../../../packages/core/src/infrastructure/event-bus/client.ts), [schema.ts](../../../packages/core/src/infrastructure/event-bus/schema.ts)
- `EventBusServer` writes a per-boot 32-byte random hex token atomically (`0o600`) to `logs/run/event-bus.token` (`0o700` dir) and verifies `x-event-bus-token` with `crypto.timingSafeEqual` alongside `!origin` on upgrade. `EventBusClient` re-reads the token on every connect/reconnect.
- Connected publish-only clients do not receive broadcasts; clients opt in via `{ type: 'subscribe' }`. Stalled subscribers exceeding `4 MiB` `bufferedAmount` are evicted rather than OOMing the server.
- `logs/events/` is `0o700` and daily files are `0o600`; private payloads (`audit`, `conversation.feed`, `conversation.activity`) are excluded from system-wide plaintext disk logs; `logStream` attaches an `'error'` listener.
- `EventBusClient` honors `reconnectTimer` backoff with jitter, guards stale socket callbacks with `this.ws !== socket`, preserves remaining queued events on flush errors (`slice(i)`), isolates listener exceptions, and reports internal errors to `process.stderr.write` (preventing recursion with `initGlobalLogger`).
- `event-bus.pid` stores atomic JSON `{ pid, procStartTime }` (`0o600`) verified against Linux `/proc/<pid>/stat` before signaling.

### Agent Executable Resolution, Supervision & Locks
- **Owner:** [agent-executable-resolver.ts](../../../packages/core/src/agent-executable-resolver.ts), [agent-process-runner.ts](../../../packages/core/src/agent-process-runner.ts), [agent-monitor-registry.ts](../../../packages/core/src/agent-monitor-registry.ts), [agent-monitor.ts](../../../packages/core/src/agent-monitor.ts), [agent-catalog.ts](../../../packages/core/src/agent-catalog.ts), [locks.ts](../../../packages/core/src/locks.ts)
- `resolveAgentExecutablePath(agentName, { allowService })` validates kebab-case `agentName`, uses `Object.hasOwn` on compiled maps, enforces `path.resolve` + `realpathSync` containment inside `systemPaths.brain`, and blocks persistent services when `allowService === false`.
- `locks.ts` enforces `0o700` on `logs/run/locks`, rejects/unlinks symlinks (`lstatSync` + `O_NOFOLLOW`), and serializes stale-lock reclamation through a per-lock atomic `.reclaim` directory mutex to eliminate dual-ownership TOCTOU races.
- `agent-process-runner.ts` validates agent IDs, writes `0o700`/`0o600` non-symlink logs, sanitizes child `env` (forwarding bridge tokens only to `environment-bridge`), serializes concurrent starts via per-agent locks, captures crash log tails for detached exits, and bounds non-detached in-memory log tails.
- `agent-monitor-registry.ts` serializes `running.json` / `failures.json` under `agent-monitor-registry` lock with atomic `0o600` writes, tracks `{ pid, pgid, procStartTime }`, verifies Linux `starttime` before signaling, and signals `-pgid` for detached services. Read-only `getAgentStatuses()` no longer mutates `running.json` and delegates lock inspection to `getLockOwnerPid()`; `maintenance-service.ts` calls locked `pruneDeadAgents()` on its health-check interval to remove dead or PID-recycled registry entries.

### Triggers, Sleep Workflow & Activity Tracking
- **Owner:** [trigger-config-service.ts](../../../packages/core/src/queue/trigger-config-service.ts), [trigger-manager.ts](../../../packages/core/src/queue/trigger-manager.ts), [sleep-config.ts](../../../packages/core/src/sleep-config.ts), [sleep-runtime.ts](../../../packages/core/src/sleep-runtime.ts), [sleep-workflow.ts](../../../packages/core/src/queue/sleep-workflow.ts), [system-activity.ts](../../../packages/core/src/system-activity.ts)
- `trigger-config-service.ts` locks RMW commits, uses `Object.hasOwn` (blocking prototype keys), rejects array payloads, blocks HTTP patching of `agentPath`/`handler`/`runtimeOwner`, validates `jitterMs < interval * 1000`, and validates `resource`/`usesLLM`/`conditions`.
- `trigger-manager.ts` resolves scheduled-trigger users strictly via `getCurrentlyActiveUser()` (`sessions.ts`) rather than stale `lastActiveUsername`/`'system'`, ignores guest/non-owner activity updates, preserves pre-jitter `admissionKey`, bounds `eventCounts`/`eventSubjects`, resolves `userId` to username, and handles spring-forward DST.
- `sleep-config.ts` routes profile reads/writes through `storageClient.readSync`/`writeSync` (supporting AES-256 `.enc` and failing closed when locked), never mutates `etc/sleep.json` on read, and exports timezone-aware `isWithinSleepWindow()` shared with `execution-engine.ts`.
- `sleep-runtime.ts` serializes state transitions under `sleep-runtime` lock (`0o600` atomic writes), persists `phase: 'waking'` while cancelled sleep tasks unwind until `reconcileSleepRuntime()` finalizes `phase: 'awake'`, and reconciles stale sleeping sessions for unauthenticated/locked owners. `sleep-workflow.ts` handles unregistered optional stages (`environment-training-curator`) safely.
- `system-activity.ts` writes atomically (`0o700`/`0o600`), and Dreamer no longer overwrites `last-activity.json` during Sleep.

### Audit & Logging
- **Owner:** [audit.ts](../../../packages/core/src/audit.ts), [logging.ts](../../../packages/core/src/logging.ts), [logger.ts](../../../packages/core/src/logger.ts), [auth.ts](../../../packages/core/src/api/handlers/auth.ts)
- `auth.ts` logs only a truncated `sessionIdPrefix` (`session.id.slice(0, 8)`) — never live `mh_session` tokens. `audit.ts` recursively redacts sensitive secret keys, enforces `0o700`/`0o600`, validates strict `YYYY-MM-DD` dates + containment inside `logs/audit`, skips individual corrupt lines without breaking the day (reporting damaged files with zero valid entries), avoids O(N²) chunk copies, and uses `lstatSync` in `purgeOldAuditLogs()`.
- `logging.ts` guards `initGlobalLogger` against re-entrant recursion; `logger.ts` strictly validates `level`, `levels`, and `audit.retentionDays` (`1..3650`) with UUID atomic `0o600` writes.

---

## 4. HTTP/SSE APIs & Zero-Polling Site Stores

- **Fail-closed APIs (`packages/core/src/api/handlers/`):** All queue, monitor, catalog, agent, trigger, sleep, audit, logging, and event-bus handlers enforce direct-call `401` authentication, `403` owner RBAC (including `router.ts` `guard: 'owner'` on `POST /api/unified-queue/executions/:id`, `GET /api/event-bus-status`, `GET /api/logging-config`), `423` AES-256 profile-lock checks, strict input/prototype-key validation, and sanitized `5xx` errors.
- **Cross-user agent trigger defense:** `handleTriggerAgent` blocks non-owner `--username`/`--user` args (`403`) and validates allowed flags; `brain/agents/environment-training-trainer/cli.ts` fails closed if `--username` conflicts with `MH_TRIGGER_USERNAME`.
- **SSE stream lifecycle (`unified-queue.ts`, `monitor-stream.ts`):** Both validate `sessionId` and profile lock before opening and on `.unref()` 15s heartbeats, early-return on pre-aborted signals, clean up all listeners/watchers independently in `finally`, set `Cache-Control: no-store`, and filter non-owner queue snapshots (`activeOperator`, global stats, and trigger state stay owner-only).
- **Zero polling in Site stores (`apps/site/src/lib/stores/`):**
  - `/api/queue-stream` embeds `sleepStatus` (from shared `readSleepStatusSnapshot()`) and watches `SLEEP_RUNTIME_FILE` for immediate SSE pushes. `sleep-status.ts` derives strictly from `work-coordinator.ts` with **zero `setInterval` polling**.
  - `agent-catalog.ts` owns one ref-counted, SSR-safe, `isOwner`-reactive `/api/monitor/stream` connection shared by `AgentMonitor.svelte`, `AgentCatalogDashboard.svelte`, and `AgentCatalogSettings.svelte`.
  - Both SSE stores detach cleanly on permanent `EventSource.CLOSED` (no stuck `'reconnecting'`) and run one finite `/api/auth/me` probe to surface `401` auth recovery.
  - All supervision components use `readJsonSafe`, gate owner controls on `$isOwner`, guard `Intl.DateTimeFormat` against invalid timezones, and have zero `{@html}` sinks.
- **Retired surfaces:** Removed unused `GET /api/agent-catalog`, `GET /api/unified-queue`, `GET /api/unified-queue/tasks/:id`, `monitor` `view=agent|logs`, `audit` `?security=true`/`securityCheck()`, `agents/control` `'stop-all'`, `unified-queue/control` `'start'|'stop'`, standalone unlinked `audit.astro`/`AuditViewer.svelte`, and dead queue/event-bus/supervision exports.
