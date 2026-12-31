# Cognitive Graphs

This directory contains the 21 built-in executable graphs used by Core's graph
executor and the web editor.

## Complete Built-In Graph Inventory (21 Graphs)

| Graph file | Purpose and primary owner |
| --- | --- |
| `dual-mode.json` | Unified interactive chat graph serving `dual`, `agent`, and `emulation` modes plus structured card replies (`response-pipeline`), with LLM `slim_triage`, conditional `memory_router`, conditional `big_brother_tool_request`, `model_router` (`persona`), and shared outward delivery (`conversation_buffer`, `memory_capture`, `stream_writer`, `tts`, `environment_send_text`). |
| `environment-mode.json` | Unified 14-node single-model embodied companion graph for human turns, all physical body events (`wake`, `rapid_movement`, `tipped`, `servo_stall`, and custom body events; `origin: "body_event"`), and embodied autonomous intentions (`origin: "autonomy"`): `Turn Input`, `Robot State`, `Conversation History` (`includeInnerDialogue: true`), `Loop Context Init` (entering directly without `0.8B` pre-triage or `0.8B` 1-shot lanes, wiring `modelRole: persona \| autonomy` for dynamic `Qwen4-35B-A3B` Persona + `tool-loop` LoRA co-loading, purposeful `enableThinking` — `false` for Step 1 interactive `origin: "human"` turns and idle `body_event` turns without an interrupted goal; `true` with untruncated `reasoning-budget = -1` for `origin: "autonomy"` and interrupted active-goal/emergency `body_event` recovery — and inline `observation.visual` projection on `body_event` turns), `Embodied Reasoning Loop`, `Embodied Tool Dispatch`, `Conversation TTS Output` (`tts-out`), `Inner Dialogue Buffer`, `Inner Dialogue Memory Saver`, `Speak Thoughts Aloud (Dev) TTS Output` (`tts-thinking-out`, ordered ahead of `tts-out` via a `data: { "kind": "control" }` FIFO edge), `Embodied Tool Wait` (keeping `enableThinking: false` after speech/expression-only steps and enabling `enableThinking: true` on Step 2+ `sense_environment` / `move_body` / `delegate_operator` / multi-step objective evaluation while preserving `<|im_start|>system` token-0 KV cache), `Deliver Final Reply`, `Conversation Image Output` (`image-out`), and single-owner `Robot Status Out`. |
| `environment-conversation-mode.json` | Shared outward delivery subgraph owning Conversation/Terminal Buffer, long-term Memory Saver, Body Control text stream, Stream Writer, and conditional standalone `TTS Output` (skipped when parent `environment-mode.json` already spoke). |
| `robot-autonomy-controller-mode.json` | 9-node `5 Hz` `SubconsciousCore` neural governor controller (`usesLLM: false`) shared by `Semi` (`[0, 100]` continuous drive integration triggering at `100%`) and `Full` (5 parallel output heads governing drives, non-blocking social reflexes, objective park/steer/resume, desire cue resonance, and System-2 escalation): loads inputs, observation, task catalog, active/cue-recalled desires, recent conversation, and recent inner dialogue through `salience_governor` → `active_operator_dispatch` → `System Buffer: Autonomy Dispatch` (`system_buffer`, zero `Inner Dialogue` or `TTS Output` nodes). |
| `robot-active-task-mode.json` | Sole physical task executor invoked inside durable Environment Mode executions for exploratory/metric `walk` & `relative_turn`, visible-detection `approach`, Freestyle gestures, ongoing visual behaviors, asynchronous identification, and live gait steering. |
| `big-brother-tool-mode.json` | Executes delegated Big Brother computer/web tool work through Terminal and returns attributed results through conversation, memory, and visible `TTS Output`. |
| `curiosity-mode.json` | Unified parameterized curiosity workflow owning outward user questions (`curiosityMode: "outward"`), private inner curiosity Q&A with optional Train of Thought admission (`curiosityMode: "inner"`), and pending-question memory/external research (`curiosityMode: "research"`). |
| `dreamer-mode.json` | Unified parameterized dream and daydream workflow (`mode: "dream" \| "daydream"`) curating weighted episodic memories into imaginative stories saved with dream attribution and visible `TTS Output`. |
| `reflector-mode.json` | Mind Wandering / Reflector workflow loading persona and sampled historical memories via `model_router` to generate attributed reflections, optionally seeding Train of Thought. |
| `train-of-thought.json` | Extends one supplied thought or bounded profile-memory seed through related historical memories into an associative reasoning chain persisted to Inner Dialogue and memory. |
| `desire-generator.json` | Agency desire nurturing and candidate generation pass (`psychotherapist` role) over canonical attributed evidence and standing persona goals. |
| `desire-planner.json` | Combined Agency plan-and-review workflow assessing feasibility, clarifying when needed, and producing validated finite plans. |
| `desire-executor.json` | Unified Agency desire execution, outcome review, and check-in workflow (`execute` / `review` / `checkin`), advancing persisted plans one step at a time. |
| `curator-mode.json` | Sleep/memory Curator validating episodic memories into canonical curated training conversation records. |
| `environment-training-curator-mode.json` | Reviews one saved Environment decision through the configured curator model and saves a correction proposal for human review. |
| `organizer-agent.json` | Enriches one Core-selected episodic memory or completed audio transcript with validated tags, entities, and optional summary. |
| `mood-review.json` | Reviews configured conversation buffers and selects an enabled per-user persona facet (including idle reset). |
| `psychoanalyzer.json` | Reviews one canonical agent-selected evidence set and returns a validated persona-learning proposal (sole autonomous persona editor). |
| `persona-extraction.json` | Admits an authenticated interview transcript and extracts one validated draft matching the canonical persona schema. |
| `persona-interview-question.json` | Admits an authenticated persona interview and generates one non-duplicate question for its target category. |
| `system-code-review-mode.json` | Investigates unresolved technical help-ticket issues using Model Router and Big Brother Tool Execution, recording diagnosis, authorized repairs, and outcomes. |

## Ownership and Speech Invariants

- Graphs that retain outward conversation own one `conversation_buffer`
  instance and route its exact admitted entries to `memory_capture`. Interactive
  modes admit user inputs via `user_input` (`saveToBuffer` / `saveToLongTermMemory`)
  before cognition; autonomous conversational graphs connect only their response.
- **Visible `TTS Output` only:** Every workflow that speaks aloud admits audio
  solely through a visible `TTS Output` (`nodeType: "tts"`) node on its canvas
  (enforced mechanically by `scripts/check-architecture.ts` and
  `packages/core/src/tts/tts-node-ownership.spec.ts`). Each `TTS Output` node exposes
  a non-destructive `muted: boolean` property. In `environment-mode.json`,
  `Conversation TTS Output` (`tts-out`, `defaultMode: "conversation"`) handles
  outward companion dialogue and muttering aloud, while `Speak Thoughts Aloud
  (Dev) TTS Output` (`tts-thinking-out`, `defaultMode: "inner"`, `muted: true` by
  default)—along with the `defaultMode: "inner"` `TTS Output` nodes in
  `curiosity-mode.json`, `train-of-thought.json`, `reflector-mode.json`, and
  `dreamer-mode.json`—stays wired from `Inner Dialogue Buffer` on the canvas so
  private inner thoughts stay silent by default and can be toggled on
  non-destructively via `tts.speakInnerDialogue` in Voice Settings or `muted: false`
  in the Flow Editor (with a `data: { "kind": "control" }` edge `tts-thinking-out -> tts-out`
  sequencing same-step Kiolec `KLC2` inner speech ahead of outward Kokoro speech
  in FIFO order). Operational governor and Agency status graphs
  (`robot-autonomy-controller-mode.json`, `desire-planner.json`, and
  `desire-executor.json`) write solely to `system_buffer` with zero `TTS Output`
  nodes.
- **Purposeful Reasoning & immediate conversational responsiveness:** Interactive
  `origin: "human"` turns enter Step 1 with `enableThinking: false`, idle
  `body_event` turns without an interrupted goal run `enableThinking: false`, and
  Step 2+ continuations after speech/expression-only steps stay
  `enableThinking: false` so talking and gesturing are immediate. Native `<think>`
  (`enableThinking: true` with untruncated `reasoning-budget = -1`) is enabled
  **only** when reasoning has a concrete embodied or contemplative purpose —
  `origin: "autonomy"` deliberation, contemplative background graphs
  (`curiosity-mode.json`, `reflector-mode.json`, `train-of-thought.json`,
  `dreamer-mode.json`), interrupted active-goal/emergency `body_event` recovery,
  and Step 2+ continuations evaluating `sense_environment` visual/depth/sector
  data, `move_body` path/obstacle/stall telemetry, `delegate_capability` /
  `delegate_operator` results, or active multi-step objectives — while keeping
  `<|im_start|>system` token-0 invariant so `enable_thinking: false <-> true`
  transitions preserve the prompt KV cache. Turning `enableThinking: true` on
  globally for conversation/reactive turns or adding `--reasoning-budget`
  token-truncation caps is strictly prohibited (multi-second conversational pauses
  constitute a broken companion and are locked by `pnpm test:qualification`).
- **Unified context-aware body events:** All physical body events (`wake`,
  `rapid_movement`, `tipped`, `servo_stall`, and custom body events) route into
  `environment-mode.json` (`origin: "body_event"` — `enableThinking: false` when
  idle without an interrupted goal, `enableThinking: true` on interrupted
  active-goal/emergency recovery or Step 2+ sensor/motion evaluation) with
  full `Conversation History`, `Inner Dialogue`, `ForegroundMind` continuity
  (parking objectives interrupted by physical disruptions), inline fresh
  `observation.visual` camera evidence when image-capable, and standard
  buffer/memory persistence.
- Inner, System, and Robot buffer admissions outside a graph reuse their canonical
  buffer nodes directly in `packages/core/src/buffers/buffer-admission.ts`; there are no
  standalone single-node buffer admission graphs.
- Desire Agent remains the sole public Agency controller; `desire-executor.json`
  binds returned action evidence to the Desire, plan version, and step, stops on
  failure, and admits outcome review through Desire Agent. Reduced inhibition
  remains part of Agency approval policy.

Built-in graphs in this directory are the source used by the editor and runtime.
The mobile backend build packages this same source; no manually synchronized
public copy is maintained. Run `pnpm validate:graphs` after graph changes.

New graphs saved by the editor belong in `custom/`. First-write backups belong
in `backups/`. Both directories are local runtime data and are intentionally
ignored by Git.

Graph structure and node property schemas are defined by Core. Do not add a
second graph format or embed business behavior in the transport handlers. See
`docs/user-guide/advanced-features/node-editor.md` for usage and
`docs/technical/ARCHITECTURE.md` for ownership.

## Scheduler contract

Every graph declares scheduler contract version 1. Core executes active nodes
serially in deterministic topological order and reports inactive nodes as
`skipped`; it does not invoke their executors. Registered node definitions own
their default activation mode and required input handles. A graph node may add
an `activation.when` condition when an entire branch depends on another node's
output.

Edges copy only the exact declared `sourceHandle`. `data.when` selects an edge
from a source output, `data.loop: true` marks the one intentional re-entry edge,
and `data.kind: "control"` orders effects without copying data. False, zero, and
empty strings are valid connected values; missing, `undefined`, and `null`
outputs do not activate a data edge. Loops are bounded by
`scheduler.maxLoopIterations`.
