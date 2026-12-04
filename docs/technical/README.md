# MetaHuman OS — Documentation Index

## Current Authority

- Maintained source surface: [MAINTAINED_SURFACE.md](MAINTAINED_SURFACE.md)
- Refactor blueprint: [REFACTOR_BLUEPRINT.md](REFACTOR_BLUEPRINT.md)
- Audit protocol: [AUDIT_PROTOCOL.md](AUDIT_PROTOCOL.md)
- Architecture boundary contract: [ARCHITECTURE.md](ARCHITECTURE.md)

## Component System Architecture

- Startup, services, and shutdown lifecycle: [systems/startup-and-boot.md](systems/startup-and-boot.md)
- Auth, sessions, request context, and profile storage/encryption: [systems/auth-sessions-storage-encryption.md](systems/auth-sessions-storage-encryption.md)
- Memory, vector index, conversation buffers, and persona: [systems/memory-buffers-persona.md](systems/memory-buffers-persona.md)
- External perimeter, tunnels, addons, and updater: [systems/perimeter-tunnels-updater.md](systems/perimeter-tunnels-updater.md)
- Voice pipeline (TTS, STT, and audio): [systems/voice-pipeline.md](systems/voice-pipeline.md)
- Model routing and LLM backends: [systems/model-routing-backends.md](systems/model-routing-backends.md)
- Work Coordinator, durable execution, event bus, and agent supervision: [systems/work-coordinator-durable-execution-supervision.md](systems/work-coordinator-durable-execution-supervision.md)
- Cognitive graph runtime, node executors, and Chat / Flow Editor: [systems/cognitive-graph-runtime-chat-editor.md](systems/cognitive-graph-runtime-chat-editor.md)
- Training, LoRA, and dataset pipeline: [systems/training-lora-dataset-pipeline.md](systems/training-lora-dataset-pipeline.md)
- Autonomy, Agency (Desires), and background agents: [systems/autonomy-agency-background-agents.md](systems/autonomy-agency-background-agents.md)
- Robot / embodied environment bridge and perception: [systems/robot-embodied-environment-bridge-perception.md](systems/robot-embodied-environment-bridge-perception.md)
- Big Brother diagnostics and terminal delegation: [BIG_BROTHER.md](BIG_BROTHER.md)
- Robot and embodied companion software map: [../robot/SYSTEM_ARCHITECTURE.md](../robot/SYSTEM_ARCHITECTURE.md)

## Maintained Technical Evidence

- Consolidation history: [../audits/consolidation-progress.md](../audits/consolidation-progress.md).
  Dated findings and validation evidence, not current architecture authority or
  standing work orders. Search task-relevant entries instead of rereading it all.
- Maintained-source inventory: [../audits/maintained-source-inventory.md](../audits/maintained-source-inventory.md).
  A generated snapshot; source policy and current files determine present scope.
- Environment Mode performance ledger:
  [environment-mode-performance.md](environment-mode-performance.md)

This ledger preserves dated measurements and validation evidence. Its current
status section is maintained, but historical entries are not current runtime
claims or architecture authority.

## Public Orientation

- Project overview: [../../README.md](../../README.md)
- Startup guide: [../../STARTUP.md](../../STARTUP.md)
- CLI reference: [../user-guide/reference/cli-reference.md](../user-guide/reference/cli-reference.md)
- User guide: [../user-guide/index.md](../user-guide/index.md)

Historical material is isolated under `docs/archive/` and is not an
implementation authority.

Tips
- Use `./bin/mh help` for current CLI.
- Initialize runtime data: `./bin/mh init`
- Check repo hygiene: `./bin/audit check` (full: `./bin/audit all`)
- `apps/*` are interface shells, `packages/core` is the engine, and `brain/*` sits above the engine.
- Runtime logs, memories, persona, profiles, and local agent data are user-owned data, not maintained source.
