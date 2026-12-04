# Robot / Embodied Environment Bridge & Perception

**Status:** Audited & hardened (`2026-12-02`)

This guide documents the Environment Bridge transport and tunnel lifecycle, Core `environment-interface` state/perception/locomotion owners, embodied cognitive graphs and nodes, Robot Status persistence, owner-locked HTTP/SSE APIs, and Robot Bridge / Camera Viewer UI components.

---

## 1. Architecture Overview

```text
Site Web UI (owner-only, zero polling, zero {@html})
  ├── AgentMonitor -> BodyConnectionSelector (sshGatewayPort 1..65535 clamp, busy guard, keyed connections)
  ├── AgentMonitor -> EnvironmentBridgeDiagnostics (finite telemetry/rate/battery/progress clamps, media on:error)
  ├── Chat cards   -> CameraObservationViewer (<= 64x64 SVG depth grid cap, [0,1] boxes, frame on:error)
  └── Flow Editor  -> property-suggestions.ts (owner-only /api/environment-bridge/status?view=...)
  │
  ▼
Core Environment Bridge & Execution Frame APIs (packages/core/src/api/handlers/environment-bridge.ts)
  ├── Owner-guarded reads (401 validateSession + 403 owner + 423 lock + Cache-Control: no-store)
  │   ├── GET /api/environment-bridge/status?view=session-options|expression-options (400 otherwise)
  │   ├── GET /api/environment-bridge/diagnostics/media (in-memory Map, nosniff, private no-store)
  │   └── GET /api/executions/:executionId/frames/:frameId (image/jpeg|png|webp only, <=512 KiB, no DB creation on GET)
  └── Loopback-only service-token routes (isInternalLoopbackRequest + SHA-256 timingSafeEqual + prototype checks)
      ├── POST /api/environment-bridge/{behavior-settings,observation,visual-result,telemetry,diagnostics/audio,action-result}
      └── GET  /api/environment-bridge/stream (SSE, Cache-Control: no-store, .unref() heartbeat + mid-stream token check)
  │
  ▼
Core Environment Interface, Robot Status & Embodied Nodes (packages/core/src/)
  ├── environment-interface/store.ts      (0o600 locked state file, O_NOFOLLOW, UNSAFE_KEYS/Object.hasOwn, stale session pruning)
  ├── environment-interface/diagnostics.ts (bounded LRU MAX_DIAGNOSTIC_SESSIONS=32 for sessions & media Maps)
  ├── environment-interface/active-task.ts (positive-wrap heading error, clamped horizontalOffset, depth/visual goals)
  ├── environment-interface/tool-loop.ts  (6 compact native tools, bounded evidence, no hardcoded truncations)
  ├── robot-status.ts & robot-status-live.ts (storageClient AES-256 0o600 + 423 lock propagation, safe store.find)
  └── nodes/environment/* & nodes/robot-status/* (delegate_operator RBAC, bridgeEnabled/capability gates, honest 1-shot status)
  │
  ▼
Brain Environment Bridge Service (brain/agents/environment-bridge/) & Embodied Cognitive Graphs (etc/cognitive-graphs/)
  ├── core.ts / connections.ts / forwarder.ts (finite maxPayload, wss/https remote, allowlisted child env, hardened SSH, graceful cancel flush)
  └── environment-mode.json (17 nodes), environment-conversation-mode.json, fast-body-event-mode.json, robot-active-task-mode.json, robot-wake-up-mode.json
```

---

## 2. Environment Interface Core & Bridge Transport Hardening

### Bridge State, Prototype Safety & AES-256 Alignment
- **Owners:** [store.ts](../../../packages/core/src/environment-interface/store.ts), [diagnostics.ts](../../../packages/core/src/environment-interface/diagnostics.ts), [perception.ts](../../../packages/core/src/environment-interface/perception.ts), [task-selection.ts](../../../packages/core/src/environment-interface/task-selection.ts)
- `cloneBridgeJson()` and `normalizeState()` strip forbidden keys (`__proto__`, `constructor`, `prototype`); `sessionId`, `consumerId`, and `robotId` reject unsafe keys at ingress, and plain-object lookups across `store.ts`, `perception.ts`, `task-selection.ts`, and `active-task.ts` use `Object.hasOwn()`.
- `logs/run/environment-bridge-state.json` writes atomically (`0o700` dir, randomized `0o600` temp file with `flag: 'wx'`) under re-entrant `withBridgeStateLock()` (`acquireLock`), reads with `O_RDONLY | O_NOFOLLOW` + regular-file + 16 MiB cap, preserves live in-memory sensor updates across disk reloads, and prunes replaced and stale (`> STALE_AFTER_MS`) unreferenced sessions via `pruneInactiveSessions()`.
- `enqueueConnectedEnvironmentStops()` filters on live `sessionStatus(session, now) === 'connected'` so Emergency Stop never targets dead historical sessions.
- `diagnostics.ts` caps both `sessions` and `media` Maps at `MAX_DIAGNOSTIC_SESSIONS = 32` with LRU eviction and evicts replaced sessions on endpoint switch.
- `environmentObservationResource()` checks profile model configuration through `storageClient.exists(...)` (AES-256 `.enc`-aware) and resolves provider locality through canonical backend/provider helpers instead of a hardcoded provider list.
- `wakeEnvironmentSensorWaiters()`, `reconcileEnvironmentDepthDemands()`, `dispatchEnvironmentVisualReads()`, and `dispatchEnvironmentActions()` check `getProfileLockReason()` / `isProfileLockedError()` so locked encrypted profiles skip cleanly without triggering HTTP `400`/`500` reconnect storms or SSE crashes. Failed `depthDemand` acquires clean up their demand entry, and `depthDemand` ownership is validated before `manager.claim`.
- `QueueSystem.cancelPending()` ([queue-system.ts](../../../packages/core/src/queue/queue-system.ts)) cancels owner queued/waiting tasks including global `'system'` jobs while isolating other user profiles.

### Locomotion, Transport & Tunnel Security
- **Owners:** [active-task.ts](../../../packages/core/src/environment-interface/active-task.ts), [brain/agents/environment-bridge/core.ts](../../../brain/agents/environment-bridge/core.ts), [connections.ts](../../../brain/agents/environment-bridge/connections.ts), [forwarder.ts](../../../brain/agents/environment-bridge/forwarder.ts), [audio-transport.ts](../../../brain/agents/environment-bridge/audio-transport.ts), [bin/connect-environment](../../../bin/connect-environment)
- `evaluateLocomotionGoal()` computes wrapped heading error safely across `±180°` and multi-turn unwrapped IMU angles (`((((bearing - heading - (reverse ? 180 : 0)) % 360) + 540) % 360) - 180`) and clamps `horizontalOffset` to finite `[-100, 100]`; `normalizeAction()` validates finite bounded locomotion controls.
- `connectOnce` teardown uses `shutdownSignal` (not per-host `connectionSignal`) for `reportActionDelivery`, `inboundMessages.drain()`, and final `flushTelemetry` inside `Promise.allSettled`, so transient host drops still report `outcome_unknown` and drain audio/media/stream cleanly.
- Graceful `SIGINT`/`SIGTERM` shutdown awaits `websocket.send` completion callbacks (250 ms timeout) for active continuous-motion `environment.cancel` frames before closing the socket, and `connections.ts` defers `forwarder.stop()` until after `selection` settles so SSH/`cloudflared` tunnels never drop the cancel frame before TCP flush.
- `forwarder.ts` passes an allowlisted child `env` (never leaking `MH_ENVIRONMENT_BRIDGE_TOKEN` or `MH_ENVIRONMENT_ADAPTER_TOKEN`), rejects symlinks and enforces `0o600` + owner UID on `accessEnvFile`, restricts `sshTarget` to `^[a-zA-Z0-9._-]+(?:@[a-zA-Z0-9._:-]+)?$`, passes `-o StrictHostKeyChecking=yes -o ClearAllForwardings=yes -o ForwardAgent=no -o PermitLocalCommand=no`, and `bin/connect-environment` validates `$hostname` and `$local_port` (`1..65535`).
- `connections.ts` and `core.ts` enforce finite WebSocket `maxPayload` (`64 KiB` on `bridge.watch`, `16 MiB` on control socket), `followRedirects: false`, `wss://`/`https://` for non-loopback endpoints, and `redirect: 'error'` on Core `fetch()` calls.
- `core.ts` uses a bounded `Map` (cap 64) for `pendingFeedback` correlation across concurrent actions, throws on non-`OPEN` sockets in `sendAction`, evicts `movementUpdates` and clears `activeContinuousMoves` via `environmentActionHasEnded()` and `stop`, checks `MAX_PENDING_AUDIO_UTTERANCES` before uploading diagnostic WAVs, fixes `flushTelemetry` event-drop races and skips idle unchanged telemetry POSTs, and handles multi-line SSE `data:` blocks with a 4 MiB buffer cap. `audio-transport.ts` rejects control characters/CRLF in header-forwarded metadata.

---

## 3. Environment Nodes, Robot Status & Embodied Cognitive Graphs

### Encrypted Robot Status & Safe Live Projection
- **Owners:** [robot-status.ts](../../../packages/core/src/robot-status.ts), [robot-status-live.ts](../../../packages/core/src/robot-status-live.ts), [nodes/robot-status/out.node.ts](../../../packages/core/src/nodes/robot-status/out.node.ts)
- `robotStatusPath()`, `readRobotStatusSnapshot()`, and `saveRobotStatus()` persist through `storageClient` (`category: 'state'`, `relativePath: 'robot-status.json'`, `mode: 0o600`), writing `.enc` ciphertext on AES-256 profiles and propagating `Profile is locked` (`423`), read-only fallback, and path-containment errors instead of masking them as `null`.
- `readRobotStatusLive()` uses `store.find(id)` before snapshot projection (avoiding crashes on pruned/uncommitted executions) and safely parses checkpoint steering JSON; `boundedRecord()` no longer drops keys beyond #32.
- `robot_status_out` falls back `userInstruction` to `inputs.instruction` when `inputs.inputSource === 'user'` so `situation.userContext` updates on human turns.

### Embodied Tool Authorization, Honest 1-Shot Status & Graph Wiring
- **Owners:** [embodied-tool-dispatch.node.ts](../../../packages/core/src/nodes/environment/embodied-tool-dispatch.node.ts), [embodied-tool-wait.node.ts](../../../packages/core/src/nodes/environment/embodied-tool-wait.node.ts), [context-builder.node.ts](../../../packages/core/src/nodes/environment/context-builder.node.ts), [tool-loop.ts](../../../packages/core/src/environment-interface/tool-loop.ts), [etc/cognitive-graphs/environment-mode.json](../../../etc/cognitive-graphs/environment-mode.json)
- `authorizeDelegation()` enforces shared RBAC across all `delegate_operator` targets (`memory_search`, `big_brother_tool`, `background_agent`, `workflow.sleep`): rejects `guest`/`anonymous`/blank usernames, checks `alsUser.username === username` when ALS context is present, requires `role === 'owner'` for privileged/non-`'standard'` agents (such as `system-code-review`), `profile-sync`, training agents, and `workflow.sleep`, and verifies `sleep-workflow` is enabled in Agent Catalog.
- Physical dispatches check `bodyInfo.bridgeEnabled` and advertised `capabilities.actions`, wrap `prepareEnvironmentCommand()` in structured `invalid_arguments` error deltas, and derive 1-shot terminal status honestly from actual results/errors so rejected or offline 1-shot actions commit `'failed'`/`'cancelled'` rather than fabricating `'completed'`.
- `environment-mode.json` (17 nodes, including `image-out` `Conversation Image Output`) wires `robot-state.{batteryVoltage,bodyState}` and `turn-input.memories` (for non-human autonomy turns) into `loop-context-init`, activates `tts-thinking-out` only on non-empty `innerDialogue`, and sets `maxTokens: -1` on `fast-triage`, `fast-one-shot`, and `fast-body-event-mode.json` (zero model-visible prompt edits).
- Removed silent hardcoded context overrides (`.slice(0, 3)`/`.slice(-6)` in `context-builder.node.ts`/`tool-loop.ts`, 5-desire/200-char caps, `expressionLibrary.slice(0, 16)`, `perception.objects.slice(0, 12)` aligned to 32, `task-selection.ts` `reason`/`objective` slicing, `image-input.node.ts` 200-char ID slicing) and removed hardcoded `'llama-cpp'` / `127.0.0.1:8080` lookup in `embodied-tool-wait.node.ts` (resolving via `ModelResolver` metadata).
- Fixed `body-event.node.ts` autonomy-vs-human precedence, `capture_photo` missing-frame wait hang, `typeof execution?.frame === 'function'` guards, `Object.hasOwn` / forbidden-key checks across all dynamic object indexing (`robots[robotId]`, `observedFramesById[fid]`, `context-routing.ts`, `fast-body-event.node.ts`), `AbortSignal` entry checks, `send-text.node.ts` cycle guard, and `tool-loop.ts` `item.args.depth === true` activity label.
- **Retired dead code removed:** Deleted empty `environment-interface/adapters/`, 6 unused environment nodes (`environment_bridge_status`, `observation_history`, `save_visual_observation`, `body_event_context`, `body_event_decision`, `environment_visual_read`), and retired helpers (`reportGraphDisplayFailure`, `claimEnvironmentTextEvents`/`processedTextEventIds`, `getEnvironmentFeedback`, `hasFreshCorrelatedVisual`, `RobotOperatorContext`, `ROBOT_STATUS_SEMANTIC_JSON_SCHEMA`, `FastBodyReactionHistoryEntry`, `isLegacyBridgeDeliveryFailure`, dead `state.interpretation` branch). Retired `brain/agents/body-event-trigger/` remains removed.

---

## 4. Owner-Locked APIs, Loopback Boundary & Hardened Site UI

- **API Security ([router.ts](../../../packages/core/src/api/router.ts), [environment-bridge.ts](../../../packages/core/src/api/handlers/environment-bridge.ts), [validate-security-routes.ts](../../../scripts/validate-security-routes.ts)):**
  - `GET /api/environment-bridge/status` requires `guard: 'owner'`, `401` (`validateSession`), `403`, `423`, `Cache-Control: no-store`, and strictly allows `?view=session-options|expression-options` (`400` otherwise, retiring the uncalled raw-summary dump).
  - `GET /api/executions/:executionId/frames/:frameId` requires `guard: 'owner'`, `401`/`403`/`423`, checks `fs.existsSync` before `openExecutionStore()` (never creating empty SQLite DBs on `GET`), removes double `decodeURIComponent`, restricts MIME strictly to raster `image/jpeg | image/png | image/webp` (`<= 512 KiB`, blocking SVG XSS), and responds with `Cache-Control: private, no-store` and `X-Content-Type-Options: nosniff`.
  - `GET /api/environment-bridge/diagnostics/media` enforces handler-level `401`/`403`/`423`, `nosniff`, and `private, no-store`.
  - All 7 `public: true` service-token `/api/environment-bridge/*` routes enforce `isInternalLoopbackRequest(req)` in both `router.ts` and `bridgeAuthorizationFailure()` (closing Cloudflare Tunnel `shared`-mode exposure), compare SHA-256 token digests with `timingSafeEqual`, validate plain JSON objects against prototype pollution, sanitize `5xx` errors and map `423`, attach `Cache-Control: no-store`, and emit post-persistence `audit()` on `behavior-settings`.
  - `GET /api/environment-bridge/stream` validates `sessionId`, short-circuits pre-aborted signals, sets `Cache-Control: no-store` and `X-Accel-Buffering: no`, calls `.unref()` on 15s heartbeats, revalidates the bridge token on heartbeats, and catches async microtask errors inside `safeDispatch()`.
- **UI Hardening ([apps/site/src/components/](../../../apps/site/src/components/)):**
  - [EnvironmentBridgeDiagnostics.svelte](../../../apps/site/src/components/EnvironmentBridgeDiagnostics.svelte) clamps bytes, rates, mic level, durations, and movement progress to finite safe ranges, suppresses unit suffixes on missing/non-finite/object robot fields, and adds `on:error` media fallbacks.
  - [BodyConnectionSelector.svelte](../../../apps/site/src/components/BodyConnectionSelector.svelte) & [AgentMonitor.svelte](../../../apps/site/src/components/AgentMonitor.svelte) parse/clamp `sshGatewayPort` to `1..65535` (fallback `8790`), guard `connect()`/`connectBody` against double clicks, clear saved `fieldDrafts`, reset `initialized` when `'environment-bridge'` disappears, key `connections` by `endpoint`, and clamp `formatUptime`.
  - [CameraObservationViewer.svelte](../../../apps/site/src/components/chat/cards/CameraObservationViewer.svelte) caps SVG depth grids to `1..64` rows/columns, clamps detection/groundContact boxes to `[0, 1]`, requires trimmed non-empty IDs, and handles frame load errors cleanly.
  - [property-suggestions.ts](../../../apps/site/src/lib/client/flow-editor/property-suggestions.ts) trims and rejects whitespace-only expression suggestions; [environment-bridge-diagnostics-types.ts](../../../apps/site/src/lib/client/environment-bridge-diagnostics-types.ts) matches Core `diagnostics.ts`.

---

## 5. Verification Commands

- `pnpm test:environment-graph` — embodied graph routing, tool use, body events, fast body events, wake-up, training review, and context serialization.
- `pnpm test:environment-perception` — perception, visual reads, active tasks, locomotion goals, diagnostics, expressions, conversation, and timing.
- `pnpm test:qualification` — locked golden qualification gates (`tests/qualification/autonomy-and-architecture-gate.spec.ts`).
- `pnpm validate:security-routes` — owner RBAC on status/media/execution frames, `public: true` GET/POST allowlists, and loopback enforcement on service-token bridge routes.
- `pnpm validate:graphs && node --import tsx scripts/validate-node-defaults.ts --strict-graphs && pnpm audit:graph-executors && pnpm validate:tts-node-ownership` — cognitive graph and visible TTS ownership invariants.
