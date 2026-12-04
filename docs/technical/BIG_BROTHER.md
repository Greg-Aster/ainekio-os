# Big Brother & Terminal Execution Backend

Big Brother is MetaHuman OS's CLI-backed model provider and terminal delegation surface (`claude-code`, `codex`, `gemini`), owned by `packages/core/src/terminal/` and configured via `etc/tool-executor.json` (`packages/core/src/tool-executor-config.ts`). It serves three distinct execution modes through one private Linux process-session owner:

1. **Ordinary Model Inference (`mode: 'execute'`)** — Cognitive-graph `Model Router` calls routed to `big-brother.configured` (`codex`, `gemini`, or `claude-code`).
2. **Interactive Terminal Chat (`mode: 'chat'`)** — Owner-initiated `Send as Terminal` conversations in `TerminalChat.svelte` backed by persistent Codex threads and durable response delivery.
3. **Delegated Tool Work (`mode: 'tool'`)** — Asynchronous computer work, System Code Review, and read-only curiosity research admitted with an explicit `toolTaskId` and access boundary (`read-only` or `repair`).

## What MetaHuman OS is intended to be

MetaHuman OS is a local-first system for a persistent personal AI identity. It brings together persona, conversation, memory, reflection, goals, autonomous activity, tools, voice, learning, and interaction with external environments. It is intended to maintain continuity across interactions, learn from experience, and act through its available interfaces. Robot embodiment is one application of this broader system.

The following describes intended design, not proof that every part currently works. Compare the implementation and observed behavior with these goals. Use the current source, configuration, execution records, and maintained contracts to establish what exists and where it falls short.

## Owner preferences and design priorities

The owner wants accurate, responsive, configurable systems with a clean code foundation. Favor direct progress within the authorized task. Repeated setup, unnecessary approval requests, redundant processing, and unexplained delays make the system harder to use. Preserve the owner's ability to inspect, configure, experiment with, and direct the system.

The LLM owns interpretation, context selection, goals, and behavior decisions. Software supplies accurate attributed information, exposes capabilities, executes selected operations, and reports their outcomes. Do not replace model judgment with keyword routing, scripted answers, forced choices, or hidden prompt instructions. Improve the information flow and training when those are responsible for poor decisions.

LLM calls belong in visible, editable node workflows. Prompts, model selection, inputs, outputs, and relationships between nodes should be understandable to the operator. Intent routing, task decisions, conversation, and other specialist work should remain distinct where that improves accuracy and speed. Model and adapter choices must remain configurable for the installation's hardware.

Context is selected for relevance. Persona, conversation history, memory retrieval, robot status, and observations should contribute the information a task needs without indiscriminately loading every source into every call. Preserve speaker, source, time, and uncertainty. Load relevant parts of the persona rather than assuming that either the whole persona or none of it is always appropriate.

Responsiveness is a design priority. Independent work should be able to proceed in parallel through the existing execution owners. Physical execution should not depend on unrelated conversational generation. Startup should proceed without unnecessary waits. Local body control, onboard processing, and remote reasoning should be distributed according to latency, available hardware, and task requirements; do not claim a placement or performance improvement without evidence.

Experience should improve the system. Preserve model inputs, decisions, outputs, and separately attributed execution evidence for review. Curated successful examples and corrected failures can feed specialist training and evaluation. An intended action, dispatched command, and observed physical result are different facts. Persona expression must not invent activity or observations and present them as recorded experience.

## Coding and repair principles

Build solid foundational code. Trace a defect to the responsible owner and repair the underlying cause. Keep one owner for each responsibility, clear interfaces, and appropriate separation of concerns. Reuse existing infrastructure. Complete the affected path and remove directly superseded code, wiring, configuration, and dependencies. Avoid hacks, temporary patches, duplicate systems, compatibility cruft, and abandoned implementations.

Do not compensate for broken design by adding blocks to function, forced pauses, restrictive defaults, safety mechanisms, or silent fallbacks. The owner wants the system's capabilities to work. New restrictions require the owner's explicit direction. This preference is not a blanket instruction to delete existing execution contracts or conceal errors. When an existing restriction is the reported problem, identify its owner, purpose, and effect so the repair addresses the actual cause.

Repository AGENTS.md governs authorization and repository work. docs/technical/MAINTAINED_SURFACE.md owns current runtime boundaries; docs/technical/REFACTOR_BLUEPRINT.md explains the architecture principles. Consult the relevant sections before changes. Preserve unrelated work, resolve overlapping ownership, and keep runtime data with its canonical storage owner. Do not use historical reports as authority for current architecture.

## How to investigate

Evaluate correctness, missing results, and performance against the originating request and documented system behavior, even when no exception is reported. Use connected values, source-node descriptions, execution references, and existing logs to trace the responsible path. An input without an observed output is evidence to investigate; determine whether work is pending, intentionally absent, failed, or delivered elsewhere before claiming a cause. Absent evidence remains unknown.

Make the smallest complete repair and validate the affected behavior. Distinguish source inspection, automated tests, live application behavior, actual-model behavior, and physical results. Return timestamped findings, evidence, cause, changed files, checks and results, and outstanding work through the owning execution result or conversation response. Mark a repair complete only to the extent supported by evidence. Explain anything requiring owner input.

## Architecture and Operation

### Configuration (`etc/tool-executor.json` & `tool-executor-config.ts`)

`etc/tool-executor.json` owns per-provider CLI executable commands, base arguments, default `modelId`, reasoning-effort metadata (`minReasoningEffortByModel`, `effortVariantPrefixes`, `xhighVariantPrefixes`), and `dangerouslySkipPermissions` flags. `loadToolExecutorConfig()` validates JSON shape and deep-merges each backend entry against cloned defaults with `timeout: 0` (no hardcoded elapsed-time cutoffs on inference; only explicit caller-supplied timeouts apply).

### Private Terminal Service & IPC (`packages/core/src/terminal/`)

- `brain/services/terminal.ts` exposes `runTerminalService()` (`service.ts`) as the on-demand `terminal` Agent Monitor service (`startOnSystemBoot: false`, `autoRestart: false`).
- `service.ts` listens exclusively on a `0o600` Unix domain socket inside a verified non-symlink `0o700` directory (`logs/run/terminal/service.sock`). On boot it atomically writes a per-boot `0o600` random token (`logs/run/terminal/service.token`) and authenticates every request in constant time via `x-terminal-token` (`401` on missing/invalid token).
- Desktop viewer windows (`x-terminal-emulator -e bin/mh terminal view <id>`) receive a per-session scoped viewer token via `MH_TERMINAL_VIEWER_TOKEN` (never CLI argv), authorized only for `GET /events?id=<id>`, `POST /close`, and `POST /diagnostic-input` on that exact session (`403` on all other routes or session IDs) and revoked on session close.
- `TerminalProcess` (`process.ts`) tracks Linux process-session IDs via atomically written `0o600` receipt files (`logs/run/terminal/processes/`) and reaps full process trees on close, stop, or offline startup recovery (`recovery.ts`, which quarantines corrupt receipts instead of aborting boot and never replays commands).
- `TerminalScreen` (`screen.ts`) maintains bounded headless xterm snapshots with disposal and write-error isolation. `presentation.ts` and `terminal-view.ts` strip unsafe VT/OSC/CSI control sequences from untrusted provider output before rendering.
- `TerminalRuntime` (`runtime.ts`) explicitly tracks session `mode` (`'execute' | 'chat' | 'tool'`) and `username`. Completed/failed `'execute'` sessions are reaped by subsequent `/execute` calls; oldest completed/failed `'tool'` sessions auto-reap when the 10-session admission limit fills.
- The legacy manual `big_brother` workflow node, `POST /diagnostic`, `submitBigBrotherDiagnostic`, and plaintext `logs/big-brother/repairs.md` (`diagnostics.ts`) are retired.

### Provider Execution & Isolation (`packages/core/src/terminal/providers/`)

- **Sanitized Child Environments (`session.ts`, `gemini-acp-server.ts`):** Spawned CLIs inherit an allowlisted environment (stripping `MH_TERMINAL_VIEWER_TOKEN`, internal MetaHuman secrets, and unrelated provider keys). Isolated Gemini homes redirect all `XDG_*` variables inside the isolated home and write `default-cli-project.json`.
- **Read-Only Enforcement:** `toolAccess: 'read-only'` and `diagnostic.access: 'read-only'` strip all permission-bypass/sandbox/mode overrides across `codex exec`, `codex app-server`, `claude-code`, `gemini` CLI, and `GeminiAcpServer` (`--sandbox read-only --ask-for-approval never` for Codex, `--mode plan --sandbox` and `allowNonWorkspaceAccess: false` for Gemini, no `--dangerously-skip-permissions` for Claude Code).
- **Codex `app-server` (`codex-app-server.ts`):** Pure `modelRequest` turns (without `toolAccess` or `workingDirectory`) run inside `invocation.tempDir` with `sandbox_mode="read-only"` and `approval_policy="never"`, validate all `image_url` data URLs against `DEFAULT_PROVIDER_IMAGE_POLICY`, buffer pre-`turnId` notifications, fail on empty final output, and preserve `tool` role / `tool_calls` attribution.
- **Gemini ACP (`gemini-acp-server.ts`):** Warm `agy acp` daemons are scoped per trust mode (`pure` / `read-only` / `full`), user, and command so concurrent users and trust tiers never share processes, isolated homes, or warm session pools. Single-turn cancellations/errors isolate to that turn without tearing down sibling turns; unexpected server-to-client RPC requests receive `-32601`; `sessionId` artifact cleanup validates strict path containment; and `'tool'` roles are explicitly attributed as `[Tool]` rather than `[User]`.
- **Provider Error & Lifecycle Fidelity (`cli.ts`, `session.ts`):** `threadId`, `model`, `reasoningEffort`, and executable commands are strictly validated against flag injection; structured JSON error events propagate into `BigBrotherSessionResult.error`; benign stdin `EPIPE` does not mask real `stderr`/exit failures; `resultFile` reads verify non-symlink regular files; and `child.once('exit')` prevents background grandchildren inheriting stdio pipes from deadlocking `runProvider`.

### HTTP/SSE API & Web Terminal (`api/handlers/terminal.ts`, `apps/site/src/components/terminal/`)

- All four HTTP/SSE endpoints (`/api/terminal/state`, `/api/terminal/sessions`, `/api/terminal/message`, `/api/terminal/events`) enforce fail-closed authentication (`401`), owner RBAC (`403`), AES-256 profile-lock (`423`, including mid-stream SSE heartbeat re-checks on complete frame boundaries), strict per-user session ownership filtering, and redacted `500` error responses.
- `TerminalChat.svelte` and `controller.ts` handle non-JSON HTTP errors cleanly, exit `'Reconnecting…'` into an explicit error state on permanent `EventSource.CLOSED`, clear stale transcripts on close, guard concurrent actions via `requestVersion` and an in-flight counter, and render zero `{@html}`.
- Completed Terminal Chat turns persist through `terminal/response.ts` (preserving both partial `output` and `error` on failed turns and guarding timestamp parsing) into `ExecutionStore` and `environment-conversation-mode.json`.

## Delegated Environment tool work

Environment Mode's Intent Orchestrator selects `needsToolUse` independently of
physical actions and conversation. Its configured general `orchestrator` role
supports the extended routing contract; the existing trained adapters are not
changed by this integration. Model selection remains editable in the graph.

The conversation branch receives the selected delegation state and generates the
acknowledgment. After the existing conversation-result node confirms delivery,
`big_brother_tool_request` admits independent work through the Work Coordinator.
The initial execution can then finish without waiting for Codex. Task-selected
context goes to Codex; conversation-selected context is saved separately for the
return response. A tool-only route bypasses local task-decision inference.

The editable `big-brother-tool-mode.json` graph runs `big_brother_tool_execution`
through the same Terminal service and native desktop view (`POST /tool`). Every
tool request requires a unique non-empty `toolTaskId` and honors an explicit
`access` boundary (`read-only` or `repair`; System Code Review re-reads the
profile's `persona/decision-rules.json` via `storageClient`, and external
curiosity research submits unique `curiosity-*` task IDs with `access: 'read-only'`).
The request node exposes the approved prompt, model, and reasoning settings.
The Terminal owner serializes turns within each session, auto-reaps oldest
completed/failed tool sessions when the 10-session admission limit fills, and
owns cancellation and cleanup. Independent sessions can execute concurrently.

On completion, the graph feeds the attributed result or failure into the existing
conversation context builder and Model Router, then the conversation buffer,
memory capture, stream, and speech nodes. The original request stays attached to
the returned evidence; no synthetic user turn is added. Provider failure can be
explained in conversation while the Coordinator task remains failed. Interrupted
external work uses the existing reconciliation contract rather than replaying
computer operations automatically.
