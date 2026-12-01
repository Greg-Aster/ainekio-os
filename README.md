# Ainekio OS

Local-first personal AI operating system and cognitive runtime for a persistent companion and physical quadruped robot ([Ainekio](https://github.com/Greg-Aster/Ainekio-bot)). Runs visual node-graph workflows, local memory, voice I/O, LoRA training, and robot embodiment on hardware you control.

[ainek.io](https://ainek.io) · [simulator.ainek.io](https://simulator.ainek.io) · [Ainekio-bot](https://github.com/Greg-Aster/Ainekio-bot) · [ainekio-engine](https://github.com/Greg-Aster/ainekio-engine)

![Ainekio OS interface](docs/images/ainekio-os-ui.png)

## Quick Start

Requires Node.js `>=22.3.0 <23` and `pnpm` `>=10.15.1 <11`.

```bash
pnpm install
pnpm build
./start.sh
```

For dev mode (`pnpm dev`), hot restarts (`pnpm build && ./start.sh --restart-app`), and service options, see [STARTUP.md](STARTUP.md) and the [User Guide](docs/user-guide/index.md).

## Repository Structure

| Path | Description |
| --- | --- |
| `apps/site` | Astro + Svelte web interface and visual workflow editor |
| `apps/react-native` | Android client shell |
| `packages/core` | Storage, policy, durable execution, graph nodes, model router, voice, and training |
| `packages/agent-runtime` | Shared execution contracts for background agents |
| `packages/cli` | `mh` command-line interface |
| `brain/` | Autonomous agents, Environment Bridge, and LoRA training pipelines |
| `etc/cognitive-graphs/` | Cognitive workflow definitions ([inventory](etc/cognitive-graphs/README.md)) |
| `docs/` | Architecture, robot contracts, and user documentation |

## Documentation

- [User Guide](docs/user-guide/index.md) — Setup, cognitive modes, voice, agency, and training
- [Robot Design Core](docs/robot/ROBOT_BIBLE.md) & [System Architecture](docs/robot/SYSTEM_ARCHITECTURE.md) — Companion contracts and runtime paths
- [Node and Workflow Design](docs/technical/NODE_WORKFLOW_DESIGN.md) — Graph conventions and tool loops
- [Maintained Surface](docs/technical/MAINTAINED_SURFACE.md) & [Refactor Blueprint](docs/technical/REFACTOR_BLUEPRINT.md) — Ownership and design rules
- [Known Issues](docs/KNOWN_ISSUES.md) — Open issues and reproductions

## License

Source-available for non-commercial use only (cite via [CITATION.cff](CITATION.cff)):

- **Software & cognitive workflows**: [PolyForm Noncommercial 1.0.0](LICENSE)
- **Documentation & media**: [CC BY-NC-SA 4.0](LICENSE-DOCS)
- **Attribution & commercial inquiries**: [NOTICE](NOTICE)
