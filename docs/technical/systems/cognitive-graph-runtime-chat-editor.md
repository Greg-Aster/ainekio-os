# Cognitive Graph Runtime, Node Executors, and Chat / Flow Editor

**Status:** Audited & hardened (`2026-12-01`)

This guide documents the cognitive graph schema, LangGraph-backed executor, node registry, graph/mode/feedback/chat APIs, and the Site Flow Editor and Chat interfaces.

---

## 1. Architecture Overview

```text
Site Web / Mobile UI
  ├── Chat UI (ChatLayout, ChatInterface, MessageList, BaseMessageCard, buffer-feed.ts)
  │     ├── POST /api/unified-queue (user_message -> chat.persona / chat.response-pipeline)
  │     ├── SSE  /api/buffer-stream (conversation, inner, system; terminal owner-only; skipped for guests)
  │     └── POST /api/feedback, GET/POST /api/cognitive-mode, GET/POST /api/chat-settings
  │
  └── Flow Editor UI (owner-only: FlowEditorLayout, FlowEditor, ExecutionPanel, NodePropertyField)
        ├── GET/POST /api/cognitive-graphs, /api/cognitive-graph (owner-guarded)
        ├── GET      /api/node-schemas, GET /api/graph-traces (owner-guarded)
        └── SSE      /api/execute-graph-stream (owner-guarded, session/lock validated)
  │
  ▼
Core Graph & Chat API Handlers (fail-closed 401/403/423 + session-validated SSE heartbeats)
  │
  ├──► Graph Runtime & Scheduler (packages/core/src/)
  │      ├── cognitive-graph-schema.ts  (SvelteFlow contract, Object.hasOwn + prototype-key guards, perIteration)
  │      ├── graph-streaming.ts         (strict graphKey, realpath containment, Map cache, structuredClone)
  │      ├── graph-runtime.ts           (durable execution entry, cognitiveGraphPath containment, dotted provenance)
  │      ├── graph-executor.ts          (LangGraph scheduler, activation.when loops, 0o600 redacted traces, cycle guard)
  │      └── context-serialization.ts   (undefined-safe, memoized linear-time DAG $ref expansion)
  │
  ├──► Node Registry & Executors (packages/core/src/nodes/)
  │      ├── types.ts                   (prototype-safe property materialization, strict CSS color allowlist)
  │      ├── big-brother-tools.node.ts  (owner-role enforcement, readOnly -> access: 'read-only', property preservation)
  │      ├── inner-dialogue-saver/buffer (explicit username propagation, displayColor sanitization)
  │      ├── response/*                 (ALS-verified owner RBAC, deferred buffer creation, abort propagation)
  │      └── durable-execution/execution-context-helpers.ts (non-node execution compaction helpers)
  │
  └──► Profile Storage Owners (all routed through storageClient for AES-256 + 0o600 + 423 lock safety)
         ├── cognitive-mode.ts          (never writes on read, preserves locked/corrupt state)
         ├── help-tickets/index.ts      (AES-256 encrypted, strict ticketId regex)
         ├── curiosity-questions.ts     (AES-256 encrypted, exclusive creation/resolution)
         ├── chat-settings.ts           (0o600 atomic writes, fail-closed auth)
         └── agency/storage.ts          (strict desireId regex containment)
```

---

## 2. Graph Runtime, Schema, Scheduler & Node Registry

### Schema, Prototype Safety & CSS Color Validation
- **Owners:** [cognitive-graph-schema.ts](../../../packages/core/src/cognitive-graph-schema.ts), [nodes/types.ts](../../../packages/core/src/nodes/types.ts), [durable-execution/graph-contract.ts](../../../packages/core/src/durable-execution/graph-contract.ts)
- `validateRegisteredNodeContracts()` and `validateOutputCondition()` use `Object.hasOwn(...)` and explicitly reject `__proto__`, `constructor`, and `prototype` keys at any nesting depth. `clonePropertyValue()` and `materializeProperties()` copy own properties safely without invoking `Object.prototype.__proto__`.
- `validatePropertyValue()` validates `type: 'color'` against a strict safe CSS color allowlist (`isSafeCssColor`: hex `#rgb`/`#rgba`/`#rrggbb`/`#rrggbbaa`, numeric `rgb()/rgba()/hsl()/hsla()`, or safe alphabetic CSS keywords). `inner-dialogue-buffer.node.ts` enforces the same allowlist on `displayColor`.
- `SvelteFlowEdge` declares and validates `data.perIteration?: boolean`, and `executionDefinition(graph)` hashes `perIteration` into `graphHash` for durable checkpoint compatibility.
- Legacy LiteGraph conversion and validation helpers (`convertToLegacyFormat`, `normalizeForExecution`, `validateCognitiveGraph`, `sanitizeGraphName`, `graphNameToFilename`, `isBuiltInTemplate`, `createEmptyGraph`, `updateGraphMetadata`) are retired.

### Graph Loading, Caching & Workflow Calls
- **Owners:** [graph-streaming.ts](../../../packages/core/src/graph-streaming.ts), [graph-runtime.ts](../../../packages/core/src/graph-runtime.ts), [workflow-call.node.ts](../../../packages/core/src/nodes/utility/workflow-call.node.ts)
- `loadGraphForMode()` validates `graphKey` against `/^[a-z0-9_-]+$/i`, rejects prototype keys, enforces `path.resolve` + `lstat`/`realpath` containment inside `etc/cognitive-graphs`, stores caches in `Map` instances (preventing plain-object prototype hazards), returns `structuredClone()` copies to prevent cross-request cache mutation, and handles `ENOENT`/`ENOTDIR` races cleanly. `cognitiveGraphPath()` enforces the same directory containment.
- Module-global `activeCancellations` / `cancellationListeners` (`requestCancellation`, `onCancellation`, `checkCancellation`, `clearCancellation`) are retired; all cancellation flows through per-execution `AbortSignal` (`req.signal` → `graphAbortController`).
- `workflow_call` validates target workflow names, prevents recursive cycles via an ALS `workflowCallStack` + `executeGraph` `callStack` guard, protects authenticated `username`/`userId`/`userRole` from overwrite by `inputs.context`, and resolves response provenance against `child.executedGraph` (the pinned durable snapshot) with dotted `sourceHandle` lookup via `readOutputPath()`.

### Scheduler, Traces & Serialization
- **Owners:** [graph-executor.ts](../../../packages/core/src/graph-executor.ts), [context-serialization.ts](../../../packages/core/src/context-serialization.ts)
- `executeNodeByType()` calls `signal.throwIfAborted()` before constructing its cancellation race promise, preventing unhandled promise rejections on pre-aborted signals. Non-`Error` thrown values are normalized safely before trace logging and LangGraph error propagation.
- `getLoopNodes()`, `getOutputPathNodes()`, `getPerIterationNodes()`, and `receive_input` all follow both graph edges and `activation.when` dependencies. `getLoopNodes()` excludes post-loop `outputPathNodes` and direct `perIteration`-only targets while keeping per-iteration loop-body descendants (`inner-dialogue-out` → `inner-dialogue-saver` / `tts-thinking-out` in `environment-mode.json`) executing on iterations `2..N`. When a `loopSourceId` is skipped, deferred `outputPathNodes` are re-enqueued so they record explicit `'skipped'` states.
- `writeGraphTrace()` enforces `0o700` on `logs/` and `0o600` on `logs/graph-traces.ndjson`, redacts absolute filesystem paths from logged errors, and atomically trims/rotates the trace file above 2 MiB.
- `serializeContext(undefined)` serializes safely to `'null'`, and `parseContext()` memoizes acyclic `$ref` DAG expansions in linear time.

### Node Hardening & Retired Nodes
- **Owners:** [nodes/index.ts](../../../packages/core/src/nodes/index.ts), [big-brother-tools.node.ts](../../../packages/core/src/nodes/utility/big-brother-tools.node.ts), [inner-dialogue-saver.node.ts](../../../packages/core/src/nodes/cognitive/inner-dialogue-saver.node.ts), [response-action-router.node.ts](../../../packages/core/src/nodes/response/response-action-router.node.ts), [execution-context-helpers.ts](../../../packages/core/src/durable-execution/execution-context-helpers.ts)
- **Big Brother tool enforcement:** `big_brother_tool_request`, `big_brother_tool_execution`, `embodied_tool_dispatch`, `ExecutionEngine` (`environment.tools`), and `terminal/runtime.ts` (`executeTool`) enforce `owner` role. `big_brother_tool_execution` forwards `selectedContext.readOnly === true` / `access: 'read-only'` into `executeBigBrotherTool()` and preserves edited node properties unless explicitly overridden.
- **Identity & privacy:** `InnerDialogueSaverNode`, `TTSNode`, `CardInputNode`, and `OrchestratorLLMNode` resolve real usernames via ALS / `getUser()` (never treating raw UUIDs as usernames) and pass explicit `username` into `captureEventWithDetails`. `SemanticSearchNode` requires matching `cachedPackage.username` before cache reuse. `StreamWriterNode` no longer logs plaintext response snippets to stdout.
- **Response pipeline & `AGENTS.md` compliance:** `ResponseActionRouterNode` verifies role from ALS / user records (blocking guests and requiring `owner` for `clarifying_questions` and `curiosity_response`), and `CardContextLoaderNode` defers `createResponseBuffer()` until after loading/validation/abort checks succeed. Hardcoded `.slice(-20)` in `context-builder.node.ts`, silent `8_000`-byte metadata drop in `conversation-buffer.node.ts`, silent truncation in `reflection-memory-sampler.node.ts`, and hardcoded `responseLength` override / regex default fabrication in `orchestrator-llm.node.ts` are removed. `work-result-wait.node.ts` preserves all concurrent `user_steering` turns.
- **Retired nodes & scripts:** 16 unused/retired nodes (`response_synthesizer`, `quality_scorer`, `feedback_router`, `gateway`, `smart_router`, `auth_check`, `instruction_resolver`, `session_context`, `system_settings`, `execution_event_out`, `execution_event_wait`, `output_viewer`, `json_parser`, `execution_context`, `chat_view`, `display_buffer`), 4 empty directories (`nodes/operator`, `nodes/routing`, `nodes/boredom-movement`, `nodes/skill`, plus empty `core/src/reasoning` and `core/src/operator`), broken `validate:safety`, and the 6 persisted editor-only `schema` fields in `etc/cognitive-graphs/*.json` are removed. Pure execution-context helpers live in [execution-context-helpers.ts](../../../packages/core/src/durable-execution/execution-context-helpers.ts).

---

## 3. Graph, Mode, Trace, Feedback & Chat APIs

- **Router & security checks ([router.ts](../../../packages/core/src/api/router.ts), [validate-security-routes.ts](../../../scripts/validate-security-routes.ts)):**
  - `GET /api/cognitive-graphs`, `GET /api/cognitive-graph`, `POST /api/cognitive-graph`, `GET /api/graph-traces`, and `POST /api/execute-graph-stream` require `guard: 'owner'` plus direct-call `401`/`403`/`423` checks.
  - `GET /api/cognitive-mode` requires `requiresAuth: true`; `GET /api/node-schemas` fails closed with `401`.
  - Retired HTTP routes removed: `DELETE /api/cognitive-graph`, `POST /api/cancel-chat`, `DELETE /api/persona_chat`, and direct `POST /api/response-pipeline` (live card replies enter through `POST /api/unified-queue` `kind: 'response-pipeline'` → [chat-work-handler.ts](../../../packages/core/src/queue/chat-work-handler.ts) → `handleResponsePipelineApi`).
- **Graph persistence ([cognitive-graph.ts](../../../packages/core/src/api/handlers/cognitive-graph.ts), [cognitive-graphs.ts](../../../packages/core/src/api/handlers/cognitive-graphs.ts)):** Enforces `realpathSync`/`lstatSync` containment under `etc/cognitive-graphs/`, atomic `0o600` writes (`0o700` dirs), exact `${name}[_-]<timestamp>.json` backup boundary matching, aligned GET/POST `scope` resolution, server-authored `last_modified`, `clearGraphCache()` invalidation on save, `cognitive_graph_saved` security audits, and preserves group frame fields (`parentId`, `extent`, `expandParent`, `zIndex`) in `sanitizeGraphForPersistence()`.
- **Cognitive mode & profile storage ([cognitive-mode.ts](../../../packages/core/src/cognitive-mode.ts), [api/handlers/cognitive-mode.ts](../../../packages/core/src/api/handlers/cognitive-mode.ts), [help-tickets/index.ts](../../../packages/core/src/help-tickets/index.ts), [curiosity-questions.ts](../../../packages/core/src/curiosity-questions.ts), [chat-settings.ts](../../../packages/core/src/chat-settings.ts), [agency/storage.ts](../../../packages/core/src/agency/storage.ts)):**
  - All profile-scoped configs/records route through `storageClient` (`0o600`, AES-256 encrypted, lock-enforcing `423`). `cognitive-mode.ts` never writes on read and preserves corrupt/locked files; `POST /api/cognitive-mode` enforces `owner`, `isModeAllowed(mode)`, pre-mutation lock/fallback checks (preventing mode/trust desync), and derives audit `actor` strictly from `req.user.username`.
  - `ticketId` and `desireId` validate strictly against `/^[a-zA-Z0-9_-]{1,128}$/`.
- **Guest read-only isolation ([persona-chat.ts](../../../packages/core/src/api/handlers/persona-chat.ts), [response-pipeline.ts](../../../packages/core/src/api/handlers/response-pipeline.ts), [feedback.ts](../../../packages/core/src/api/handlers/feedback.ts), [unified-queue.ts](../../../packages/core/src/api/handlers/unified-queue.ts)):**
  - Guests (`role === 'guest'`) are rejected with `403` on `/api/feedback`, `response-pipeline`, and `mode === 'inner'` chat. Interactive guest chat is locked to `cognitiveMode = 'emulation'` with `allowMemoryWrites = false`, `recordPersonaMemory = false`, and skips `recordSystemActivity` and `replyToDesireId` mutations.
  - `persona-chat.ts` uses `req.signal` cancellation (no global cancellation map or 250ms poll), bounds in-memory `histories` (LRU max 200), validates `replyToDesireId`, and removes dead Big Brother / `response_synthesizer` / `GET` branches.
- **SSE streaming & traces ([execute-graph-stream.ts](../../../packages/core/src/api/handlers/execute-graph-stream.ts), [response-pipeline.ts](../../../packages/core/src/api/handlers/response-pipeline.ts), [graph-traces.ts](../../../packages/core/src/api/handlers/graph-traces.ts)):**
  - Both SSE handlers validate session (`validateSession`), role, profile lock (`423`), and request schema (`400`) **before** calling `beginTTSUserTurn()` or opening SSE; emit `Cache-Control: no-store`; run periodic heartbeats with mid-stream session/lock revocation; cancel readers/streams cleanly on disconnect; and pass explicit `username` into `loadCognitiveMode(username)` inside `streamResponsePipeline`.
  - `handleGetGraphTraces` validates `limit` with `Number.isFinite` (preventing `?limit=abc` `NaN` full-file dumps) and tail-reads a bounded 512 KB chunk instead of loading the entire log into memory.

---

## 4. Flow Editor & Chat UI

### Flow Editor (`apps/site/src/components/flow-editor/`, `apps/site/src/lib/client/flow-editor/`)
- **Owner RBAC:** `ChatLayout.svelte`, `FlowEditorLayout.svelte`, and `ExecutionPanel.svelte` gate the Graph Editor link, `?workspace=graph-editor`, graph reads/saves, execution, and trace loading on `$isOwner`.
- **Round-trip integrity & auto-load:** `FlowEditor.svelte` preserves `graphCognitiveMode` and `graphVersion` across load/save/undo snapshots; `template-converter.ts` preserves `edge.type` and group frame metadata (`parentId`, `extent`, `expandParent`, `zIndex`); `FlowEditorLayout.svelte` auto-loads once on empty initial boot only and maps `dual|agent|emulation` → `dual-mode` and `environment` → `environment-mode` via `cognitiveModeGraphName()`.
- **Editor reliability & safety:** Added `isSaving` concurrency guard, monotonic request tokens + `AbortController` in `refreshSavedGraphs`, `ExecutionPanel` trace refresh on run completion (zero polling), `readJsonSafe` across all fetch sites, `Object.hasOwn` + prototype-key stripping in `graph-authoring.ts` / `template-converter.ts` / `node-property-state.ts`, strict CSS color validation and preserved `jsonError` in `NodePropertyField.svelte`, `AbortSignal` in `property-suggestions.ts`, undo coalescing / `ungroupSelected` / clipboard fixes in `FlowEditor.svelte`, human-readable labels in `GraphInspector.svelte`, and removed dead `deleteSelected()` / internal exports.

### Chat UI, Cards, Buffer Feed & Composables (`apps/site/src/components/`, `apps/site/src/lib/client/`)
- **SSE, TTS & lifecycle:** `ChatInterface.svelte` gates Terminal tab and Active Operator toggle on `$isOwner`, excludes `'terminal'` from `/api/buffer-stream` for non-owners, skips `/api/buffer-stream` and `/api/activity-ping` for guest/anonymous sessions, guards stale SSE callbacks, handles permanent `EventSource.CLOSED` with `/api/auth/me` probe + visible Reconnect banner, calls `ttsApi.cleanup()` in `onDestroy`, and guards post-await speech actions with `isComponentMounted`.
- **Buffer feed & clear consistency:** `buffer-feed.ts` and `useMessages.ts` propagate `BufferFeedState` (`seenCanonicalIds`, `clearedEpoch`) across `pushMessage`/`deleteMessage` so evicted or cleared messages never resurrect, track selection by stable `selectedMessageKey` rather than projection index, and guard `clearChat()` with per-target monotonic `clearEpochs` and server acknowledgement before clearing live state.
- **Rendering & input safety:** `BaseMessageCard.svelte` and `CenterContent.svelte` sanitize `displayColor` through allowlist `sanitizeCssColor()`. `InputArea.svelte` enforces `readOnly` across touch/contextmenu/click/keyboard triggers; `FeedbackButtons.svelte` prevents double-submit; `CameraObservationViewer.svelte` guards numeric fields with `Number.isFinite` and uses unique `#each` keys; `ChatSettings.svelte` defaults `isReadOnly` fail-closed and rolls back rejected `401`/`403`/`423` saves; `ChatLayout.svelte` wraps `localStorage` in `try/catch`; and all chat fetch paths use `readJsonSafe`.
- **Dead UI cleanup:** Retired `useMessages.clearMessages()`, `useThinkingTrace.start()`/`getTrace()`/`getCurrentMode`/`getReasoningDepth` (and made `showIndicator` reactive via `reasoningStagesCount`), orphaned `reasoningDepth`/`reasoningLabels`, dead `isVisibleInMode`, stale `'boredom-movement'` labels, and retired `'/api/persona_chat'` in `api-config.ts`.
