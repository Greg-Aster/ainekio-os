# MetaHuman OS Architecture

MetaHuman OS is a local-first TypeScript monorepo. Interfaces are thin; Core
owns application behavior; Brain owns asynchronous cognitive work.

## Repository Owners

| Surface | Owner |
| --- | --- |
| Web interface and Astro transport | `apps/site` |
| React Native interface and bundled HTTP host | `apps/react-native` |
| Domain services, API contracts, graphs, queues, storage, providers, and persistent-process supervision | `packages/core` |
| Command-line interface | `packages/cli` |
| Shared finite-agent execution interfaces | `packages/agent-runtime` |
| Persistent service and agent-process lifecycle | Agent Monitor and `packages/core/src/agent-process-runner.ts` |
| Shared native inference host and clients | `bin/llama-cpp-services`, `packages/core/src/providers/llama-cpp.ts` |
| Finite agents, persistent service entrypoints, and model training | `brain` |
| Operator defaults, deployment configuration, and editable graph composition | `etc` |
| Policy checks and maintained automation | `scripts`, `bin` |

## Component Systems

Subsystem technical guides live under `docs/technical/systems/` and are updated
as each subsystem is audited and hardened:

| Component system | Reference | Status |
| --- | --- | --- |
| Startup, Services, and Shutdown Lifecycle | [systems/startup-and-boot.md](systems/startup-and-boot.md) | Audited & documented (2026-11-28) |
| Auth, Sessions, Request Context, and Profile Storage / Encryption | [systems/auth-sessions-storage-encryption.md](systems/auth-sessions-storage-encryption.md) | Audited & documented (2026-11-28) |
| Robot & Embodied Companion Software | [../robot/SYSTEM_ARCHITECTURE.md](../robot/SYSTEM_ARCHITECTURE.md) | Maintained canonical map |
| Big Brother & Terminal Execution Backend | [BIG_BROTHER.md](BIG_BROTHER.md) | Audited & documented (2026-12-01) |
| Memory, Vector Index, Conversation Buffers, and Persona | [systems/memory-buffers-persona.md](systems/memory-buffers-persona.md) | Audited & documented (2026-11-28) |
| External Perimeter, Tunnels, Addons, and Updater | [systems/perimeter-tunnels-updater.md](systems/perimeter-tunnels-updater.md) | Audited & documented (2026-11-29) |
| Voice Pipeline (TTS / STT / Audio) | [systems/voice-pipeline.md](systems/voice-pipeline.md) | Audited & documented (2026-11-29) |
| Model Routing and LLM Backends | [systems/model-routing-backends.md](systems/model-routing-backends.md) | Audited & documented (2026-12-01) |
| Work Coordinator, Durable Execution, Event Bus, and Agent Supervision | [systems/work-coordinator-durable-execution-supervision.md](systems/work-coordinator-durable-execution-supervision.md) | Audited & documented (2026-12-01) |
| Cognitive Graph Runtime, Node Executors, and Chat / Flow Editor | [systems/cognitive-graph-runtime-chat-editor.md](systems/cognitive-graph-runtime-chat-editor.md) | Audited & documented (2026-12-01) |
| Training, LoRA, and Dataset Pipeline | [systems/training-lora-dataset-pipeline.md](systems/training-lora-dataset-pipeline.md) | Audited & documented (2026-12-02) |
| Autonomy, Agency (Desires), and Background Agents | [systems/autonomy-agency-background-agents.md](systems/autonomy-agency-background-agents.md) | Audited & documented (2026-12-02) |
| Robot / Embodied Environment Bridge & Perception | [systems/robot-embodied-environment-bridge-perception.md](systems/robot-embodied-environment-bridge-perception.md) | Audited & documented (2026-12-02) |

## Request Flow

```text
Web or mobile client
  -> transport adapter
  -> Core API router and handler
  -> Core domain owner
  -> response
```

Astro route files forward requests through
`@metahuman/core/api/adapters/astro`. They do not own business logic. Mobile
uses the same Core router through its HTTP adapter.

Long-running work follows a different path:

```text
Core service or API handler
  -> Work Coordinator queue
  -> registered finite agent or Core-owned workflow handler
  -> durable result and audit event
```

The queue is the admission owner. Features must not add private schedulers,
parallel queues, or direct background execution paths.

## Cognitive Runtime

Cognitive graphs are the conversation and environment execution model. Graph
JSON defines composition; registered Core nodes own behavior; the graph
executor owns execution and traces. There is no second imperative cognitive
pipeline or configurable cognitive-layer stack.

The maintained conversation path builds authenticated user context, executes
the selected graph, records durable memory through its canonical owner, and
streams typed events to clients.

## Models and Training

The model registry assigns model roles. Core provider and backend services own
llama.cpp, Ollama, remote-server, RunPod, and Hugging Face integration.

Multimodal messages use the same role resolver, backend selection, and provider
bridge as text messages. Image content does not select a parallel vision backend.
The selected model category retains its configured assignment for image requests;
image input does not substitute the Orchestrator category. The provider path must
preserve the selected image input or report its actual capability error.

Training has one curation path and one artifact per requested target:

- Ollama training produces a merged GGUF model.
- Backend Settings owns runtime loading and unloading.

Training lifecycle state is tracked by exact PID records in
`packages/core/src/training-process.ts`; training scripts do not scan or kill
unrelated processes.

## Data Boundary

`persona`, `profiles`, `memory`, `logs`, `out`, and local runtime directories
are user-owned data. Maintained source resolves them through Core path and
storage services. Source code must not embed a developer username, assume the
owner profile, or commit generated runtime content.

## Dependency Rules

- `packages/core` does not import from `apps`, `brain`, framework UI code, or
  runtime data.
- `brain` consumes public `@metahuman/core` exports.
- Interface packages do not duplicate Core domain behavior.
- Cross-cutting work has one named owner and typed contracts at boundaries.
- Retired owners, feature flags, compatibility routes, and obsolete docs are
  deleted when their replacement is established.

See [MAINTAINED_SURFACE.md](MAINTAINED_SURFACE.md) for scope,
[AUDIT_PROTOCOL.md](AUDIT_PROTOCOL.md) for review procedure, and
[REFACTOR_BLUEPRINT.md](REFACTOR_BLUEPRINT.md) for the active refactor protocol.
