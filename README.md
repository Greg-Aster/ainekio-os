# Ainekio OS — Local-First Cognitive OS for an Embodied AI Companion

**Ainekio OS** is a local-first personal AI operating system and cognitive runtime for a persistent companion and physical quadruped robot ([Ainekio](https://github.com/Greg-Aster/Ainekio-bot)). It combines **23 visual node-based cognitive workflows**, **`99.7%` KV-cached `llama.cpp` reasoning & tool loops** running inside **`6.56 GiB` VRAM**, provenance-tagged episodic memory, Whisper/Kokoro local voice I/O, LoRA continual learning, an 8-stage `02:00` sleep/dream consolidation cycle, and live physical or browser-simulated robot embodiment.

[![Project Docs & 57 Guides](https://img.shields.io/badge/Docs%20%26%20Architecture-ainek.io-14b8a6?style=for-the-badge)](https://ainek.io/posts/ainekio-os/)
[![Launch 3D Robot Simulator](https://img.shields.io/badge/%E2%96%B6%20Live%203D%20Simulator-simulator.ainek.io-0ea5e9?style=for-the-badge)](https://simulator.ainek.io)
[![Quadruped Hardware & P4 Firmware](https://img.shields.io/badge/Robot%20Hardware%20%26%20Firmware-Ainekio--bot-ef4444?style=for-the-badge)](https://github.com/Greg-Aster/Ainekio-bot)
[![3D ECS Engine](https://img.shields.io/badge/3D%20ECS%20Engine-ainekio--engine-f59e0b?style=for-the-badge)](https://github.com/Greg-Aster/ainekio-engine)

**[Project Site (`ainek.io`)](https://ainek.io)** · **[▶ Live 3D Robot Simulator (`simulator.ainek.io`)](https://simulator.ainek.io)** · **[Ainekio OS Architecture Guide](https://ainek.io/posts/ainekio-os/)** · **[23-Workflow & 99.7% KV-Cache Study](https://ainek.io/posts/2026-11-28-autonomous-node-workflow-refactor-kv-caching-and-specialists/)** · **[Build Journal](https://ainek.io/updates/)**

![Ainekio OS interface](docs/images/ainekio-os-ui.png)

---

## Core Capabilities

- **23 Visual, Durable Cognitive Workflows (`etc/cognitive-graphs/`)**: Editable SvelteFlow node graphs backed by `ExecutionStore` v2 ($O(N)$ content-addressed SQLite checkpoints, `-78.7%` queue churn, live SSE progress streams, and crash-safe sequence reconciliation so physical robot motions never replay twice).
- **Two-Speed Embodied Tool Loop (`99.7%` `llama.cpp` KV Reuse in `6.56 GiB` VRAM)**: `15`-node `environment-mode.json` pairs a `~310 ms` `0.8B` 1-shot fast lane with a 6-tool native GGUF reasoning loop (`sense_environment`, `move_body`, `control_posture_or_expression`, `speak_aloud`, `delegate_operator`, `complete_or_park_objective`). Co-hosts quantized `Qwen3.5-0.8B Q8_0` (`4× :0` hot-swapped F16 LoRAs) and `32K`-context `Qwen3.5-9B` (+ dynamic Persona LoRA) in **`6.56 GiB` total VRAM**.
- **Provenance-Tagged Episodic Memory**: Profile-scoped storage and CPU vector search (`Qwen3-Embedding-0.6B` / `Nomic-Embed-Text-v1.5`) separating human chat, voice transcripts, verified robot camera observations, internal reflections, and symbolic dreams so imagined scenes never pollute real facts.
- **Physical & Simulated Robot Embodiment**: Zero-pinning Environment Bridge connects directly to physical [Ainekio V1/V2 quadrupeds](https://github.com/Greg-Aster/Ainekio-bot) or browser twins on [`simulator.ainek.io`](https://simulator.ainek.io) across **Reactive**, **Semi-Auto** (`5 min` `[0, 100]` thresholded drives), and **Full Auto** modes—consuming `RT-DETRv2 + OWLv2` detections, `MoGe-2` metric depth affordances, IMU events, and 4th-wire servo receipts.
- **Local Voice, Two-Stage TTS Switch & `02:00` Sleep Cycle**: Offline-first Whisper STT (`:9883`) and VRAM-aware Kokoro/Piper TTS (`:9882`) routed exclusively through visible graph `TTS Output` nodes (`Conversation` + disconnectable dev `Thinking Aloud`), plus an 8-stage nightly sleep cycle for memory tagging, LoRA dataset curation, symbolic dreaming, and Psychotherapist persona review.

## Cognitive Modes

| Mode | Purpose | Execution Profile |
| --- | --- | --- |
| **Dual Consciousness** | Primary long-running companion and personal counterpart mode | Full memory reads and writes, proactive background agents, reflections, and continual learning |
| **Agent Mode** | Direct command and tool execution | Task-focused context, explicit instruction following, CLI coding delegation (`codex`, `claude-code`, `gemini`) |
| **Emulation Mode** | Read-only persona snapshot | Answers from existing persona and memory state without mutating profile data |
| **Environment Mode** | Embodied robot and simulator operation | Runs the `15`-node two-speed fast lane + `99.7%` KV-cached 6-tool loop across physical V1/V2 and `simulator.ainek.io` bodies |

## Repository Layout

| Path | Responsibility |
| --- | --- |
| `apps/site` | Astro + Svelte web workbench, operator consoles, architecture map, and SvelteFlow node editor |
| `apps/react-native` | Android mobile client shell with embedded Node.js runtime |
| `packages/core` | Storage, policy, $O(N)$ durable SQLite execution, graph nodes, model router, native `llama.cpp` tool-loop provider, voice, and training |
| `packages/agent-runtime` | Shared execution contracts for background agents |
| `packages/cli` | `mh` command-line interface for status, memory, tasks, and operations |
| `brain/` | Autonomous agents (`Active Operator`, `Environment Bridge`, `Desire`, `Dreamer`, `Reflector`, `Curator`) and LoRA distillation pipelines |
| `etc/cognitive-graphs/` | All `23` built-in color-standardized cognitive workflow JSON definitions ([inventory](etc/cognitive-graphs/README.md)) |
| `docs/` | Robot contracts, technical architecture, audits, and user documentation |

## Quick Start

Requires Node.js `>=22.3.0 <23` and `pnpm` `>=10.15.1 <11`.

```bash
pnpm install
pnpm build
./start.sh
```

Rebuild and hot-restart the web release while keeping voice and runtime services up:

```bash
pnpm build && ./start.sh --restart-app
```

Run the web interface in Vite/Astro dev mode:

```bash
pnpm dev
```

See [STARTUP.md](STARTUP.md) for service lifecycle options and the [User Guide](docs/user-guide/index.md) for onboarding, profile setup, and model configuration.

## Verification

```bash
pnpm verify            # Workspace typechecks, architecture rules, test suites, and Site build
./bin/audit check      # Living-architecture boundary, broken-doc-link, and TTS ownership audit
pnpm validate:graphs   # Validates all 23 cognitive graph schemas and executor contracts
```

## Documentation

- [Robot Design Core](docs/robot/ROBOT_BIBLE.md) — Companion purpose, ownership boundaries, and capability contracts
- [Robot Software Architecture](docs/robot/SYSTEM_ARCHITECTURE.md) — End-to-end processes, protocols, and execution paths
- [Body Capabilities](docs/robot/BODY_CAPABILITIES.md) & [Companion Behavior](docs/robot/COMPANION_BEHAVIOR.md) — Physical action and behavioral contracts
- [Node and Workflow Design](docs/technical/NODE_WORKFLOW_DESIGN.md) — Functional 10-color palette and native tool-loop conventions
- [Maintained Surface](docs/technical/MAINTAINED_SURFACE.md) & [Refactor Blueprint](docs/technical/REFACTOR_BLUEPRINT.md) — Monorepo ownership and design rules
- [User Guide](docs/user-guide/index.md) — Installation, modes, voice, agency, and training setup
- [Known Issues](docs/KNOWN_ISSUES.md) — Open issues and how to reproduce them

## Citation & License

Cite this work via [`CITATION.cff`](CITATION.cff) (GitHub's **"Cite this repository"** button). Free and source-available for **personal, academic, and non-commercial research use**:

- **Software & Cognitive Workflows**: [PolyForm Noncommercial License 1.0.0](LICENSE) (`PolyForm-Noncommercial-1.0.0`)
- **Documentation & Media**: [Creative Commons Attribution-NonCommercial-ShareAlike 4.0 International](LICENSE-DOCS) (`CC-BY-NC-SA-4.0`)
- **Required Attribution & Commercial Licensing**: See [NOTICE](NOTICE).
