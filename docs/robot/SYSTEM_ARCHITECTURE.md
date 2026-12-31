# Robot software architecture

This is the canonical software map for **V2** across Ainekio and Ainekio OS:
processes, interfaces, execution paths and state owners. V1 work is paused.
Source paths were traced on **2026-11-28**; this is not a claim that every
checkout change is deployed.
The [design core](ROBOT_BIBLE.md) owns product intent; [V2 specifications](https://github.com/Greg-Aster/Ainekio-bot/blob/dev/docs/v2-12servo/SPECIFICATIONS.md)
own the physical assembly. Read this page before changing robot software.

The Bible links the intended capability contracts; this page owns their software
wiring. The [supervised walkthrough](history/2026-11-03-supervised-walkthrough.md)
retains dated file-review and repair evidence, separate from this map.

## Processes and connections

The diagrams below separate the overview from the implementation details.
Follow the labels on the arrows to see what passes between components. Blue
boxes are interfaces, purple boxes are application code, teal boxes are model
or persistent services, amber boxes are hardware and green boxes are stored data.

- [System overview](#system-overview)
- [User interfaces](#user-interfaces)
- [Engine functions](#engine-functions)
- [Agent scheduling and services](#agent-scheduling-and-services)
- [Agent jobs and robot workflows](#agent-jobs-and-robot-workflows)
- [Body Control and movement](#body-control-and-movement)
- [Voice input and speech output](#voice-input-and-speech-output)
- [Model and embedding services](#model-and-embedding-services)
- [Stored data and training](#stored-data-and-training)

### System overview

Start here. Each box is expanded in a diagram below. Arrows name the information crossing between systems. They do not show live execution.

```mermaid
%%{init: {"theme":"base","themeVariables":{"darkMode":true,"background":"#0f172a","primaryColor":"#29233e","primaryTextColor":"#ede9fe","primaryBorderColor":"#b39aef","lineColor":"#94a3b8","edgeLabelBackground":"#17202d","clusterBkg":"#151e2c","clusterBorder":"#526176","titleColor":"#e2e8f0","fontSize":"16px"},"flowchart":{"nodeSpacing":20,"rankSpacing":35,"useMaxWidth":true}}}%%
flowchart TB
  H((Human)):::human
  UI["Browser or terminal"]:::ui
  MH["Ainekio OS<br/>Conversations, memory and tasks"]:::software
  MODELS["Model services<br/>Text, vision and embeddings"]:::service
  BR["Environment Bridge"]:::software
  BC["Body Control<br/>Python application"]:::software
  DASH["Body Control dashboard"]:::ui
  P4["P4 controller and robot hardware"]:::hardware
  H <-->|"Text, controls and replies"| UI
  UI <-->|"Requests and results"| MH
  MH <-->|"Model input and output"| MODELS
  MH <-->|"Actions, observations and results"| BR
  BR <-->|"Authenticated robot connection"| BC
  H <-->|"Manual controls and feedback"| DASH
  DASH <-->|"Dashboard requests and status"| BC
  BC <-->|"Commands, audio and telemetry"| P4
  H -->|"Voice"| P4
  P4 -->|"Speech, expressions and movement"| H
  classDef human fill:#263344,stroke:#cbd5e1,color:#f1f5f9
  classDef ui fill:#172d47,stroke:#60a5fa,color:#dbeafe
  classDef software fill:#29233e,stroke:#b39aef,color:#ede9fe
  classDef service fill:#153638,stroke:#5eead4,color:#ccfbf1
  classDef hardware fill:#382d1b,stroke:#fbbf24,color:#fef3c7
  classDef data fill:#263126,stroke:#86c995,color:#dcfce7
```

### User interfaces

The conversation screen, workflow editor and architecture map run in the browser. Svelte Flow draws the two node canvases; the engine executes workflow graphs.

```mermaid
%%{init: {"theme":"base","themeVariables":{"darkMode":true,"background":"#0f172a","primaryColor":"#29233e","primaryTextColor":"#ede9fe","primaryBorderColor":"#b39aef","lineColor":"#94a3b8","edgeLabelBackground":"#17202d","clusterBkg":"#151e2c","clusterBorder":"#526176","titleColor":"#e2e8f0","fontSize":"16px"},"flowchart":{"nodeSpacing":20,"rankSpacing":35,"useMaxWidth":true}}}%%
flowchart TB
  H((Human)):::human
  subgraph BROWSER["Web browser"]
    CHAT["Conversation interface<br/>Messages and replies"]:::ui
    EDIT["Workflow editor<br/>Svelte Flow"]:::ui
    MAP["Architecture map<br/>Svelte Flow"]:::ui
  end
  WEB["Astro web server<br/>Node.js · apps/site/"]:::software
  CLI["mh terminal CLI<br/>Node.js · packages/cli/"]:::ui
  MOBILE["Android app<br/>React Native and WebView"]:::ui
  LOCAL["Android local server<br/>Embedded Node.js"]:::software
  CORE["Shared engine library<br/>packages/core/src/"]:::software
  H <-->|"Messages and replies"| CHAT
  H <-->|"Graph edits and run results"| EDIT
  H <-->|"Diagram selection and descriptions"| MAP
  CHAT <-->|"Chat jobs and response streams"| WEB
  EDIT <-->|"Load, save and execute graphs"| WEB
  MAP <-->|"Page files and read-aloud audio"| WEB
  H <-->|"Commands and text results"| CLI
  H <-->|"Touch controls and device input"| MOBILE
  MOBILE <-->|"App-local HTTP"| LOCAL
  WEB <-->|"Engine calls and results"| CORE
  CLI <-->|"Engine calls and results"| CORE
  LOCAL <-->|"Shared HTTP API adapter"| CORE
  classDef human fill:#263344,stroke:#cbd5e1,color:#f1f5f9
  classDef ui fill:#172d47,stroke:#60a5fa,color:#dbeafe
  classDef software fill:#29233e,stroke:#b39aef,color:#ede9fe
  classDef service fill:#153638,stroke:#5eead4,color:#ccfbf1
  classDef hardware fill:#382d1b,stroke:#fbbf24,color:#fef3c7
  classDef data fill:#263126,stroke:#86c995,color:#dcfce7
```

### Engine functions

Core is a TypeScript library used by the server, CLI and workers. The branches below are available functions, not steps that every request must run.

```mermaid
%%{init: {"theme":"base","themeVariables":{"darkMode":true,"background":"#0f172a","primaryColor":"#29233e","primaryTextColor":"#ede9fe","primaryBorderColor":"#b39aef","lineColor":"#94a3b8","edgeLabelBackground":"#17202d","clusterBkg":"#151e2c","clusterBorder":"#526176","titleColor":"#e2e8f0","fontSize":"16px"},"flowchart":{"nodeSpacing":20,"rankSpacing":35,"useMaxWidth":true}}}%%
flowchart TB
  ENTRY["API handlers and library exports"]:::software
  ACCESS["Profiles and access<br/>User, session and settings"]:::software
  QUEUE["Tasks and execution records<br/>Queue, progress and results"]:::software
  GRAPH["Workflow execution<br/>Run graph nodes"]:::software
  CONTEXT["Context and persona<br/>Build model input"]:::software
  MEMORY["Memory and recall<br/>Save and retrieve records"]:::data
  AGENCY["Goals and desires<br/>Evidence, plans and outcomes"]:::data
  ROUTER["Model routing<br/>Role, provider and adapter"]:::software
  PROVIDER["Configured model provider"]:::service
  TOOLS["Computer tools and sessions"]:::software
  VOICE["Speech requests and delivery"]:::software
  ROBOT["Robot capabilities and feedback"]:::software
  LEARNING["Learning and model management<br/>Datasets, training and adapters"]:::software
  ENTRY <-->|"Account and profile lookup"| ACCESS
  ENTRY <-->|"Submit work and read results"| QUEUE
  QUEUE <-->|"Run inputs, outputs and cancellation"| GRAPH
  GRAPH <-->|"Selected context"| CONTEXT
  CONTEXT <-->|"Search and matching memories"| MEMORY
  CONTEXT <-->|"Current desires and evidence"| AGENCY
  GRAPH <-->|"Model request and response"| ROUTER
  ROUTER <-->|"Provider protocol"| PROVIDER
  GRAPH <-->|"Tool calls and output"| TOOLS
  GRAPH <-->|"Audio, text and delivery results"| VOICE
  GRAPH <-->|"Actions and observations"| ROBOT
  ENTRY <-->|"Training requests and artifacts"| LEARNING
  classDef human fill:#263344,stroke:#cbd5e1,color:#f1f5f9
  classDef ui fill:#172d47,stroke:#60a5fa,color:#dbeafe
  classDef software fill:#29233e,stroke:#b39aef,color:#ede9fe
  classDef service fill:#153638,stroke:#5eead4,color:#ccfbf1
  classDef hardware fill:#382d1b,stroke:#fbbf24,color:#fef3c7
  classDef data fill:#263126,stroke:#86c995,color:#dcfce7
```

### Agent scheduling and services

Individual agent jobs run in workers. Persistent services have their own processes. A trigger submits work; the engine queue executes it.

```mermaid
%%{init: {"theme":"base","themeVariables":{"darkMode":true,"background":"#0f172a","primaryColor":"#29233e","primaryTextColor":"#ede9fe","primaryBorderColor":"#b39aef","lineColor":"#94a3b8","edgeLabelBackground":"#17202d","clusterBkg":"#151e2c","clusterBorder":"#526176","titleColor":"#e2e8f0","fontSize":"16px"},"flowchart":{"nodeSpacing":20,"rankSpacing":35,"useMaxWidth":true}}}%%
flowchart TB
  CATALOG["Agent Catalog<br/>List and register agents"]:::software
  CONFIG["Agent and service settings<br/>etc/agents.json · etc/services.json"]:::data
  TRIGGER["Trigger Manager<br/>Time, event or manual request"]:::software
  QUEUE["Engine queue"]:::software
  JOB["Agent job execution<br/>Worker calls an agent module"]:::software
  SLEEP["Sleep Workflow<br/>Submit and track cycle stages"]:::software
  LIFE["Service process lifecycle<br/>Start processes and record exits"]:::software
  MONITOR["Agent Monitor<br/>Status, logs and failures"]:::software
  OP["Active Operator<br/>Assess robot activity"]:::service
  BR["Environment Bridge<br/>Carry body commands and feedback"]:::service
  TERM["Terminal service<br/>Shell and provider sessions"]:::service
  MAINT["Maintenance service<br/>Stale locks and audit retention"]:::service
  CATALOG -->|"Job registrations"| TRIGGER
  CONFIG -->|"Trigger settings"| TRIGGER
  TRIGGER -->|"Due jobs"| QUEUE
  QUEUE <-->|"Job inputs and results"| JOB
  QUEUE <-->|"Sleep stages and outcomes"| SLEEP
  CONFIG -->|"Service settings"| LIFE
  LIFE -->|"Start and stop"| OP & BR & TERM & MAINT
  OP -->|"Selected autonomy work"| QUEUE
  JOB -->|"Job status"| MONITOR
  LIFE -->|"Process status"| MONITOR
  classDef human fill:#263344,stroke:#cbd5e1,color:#f1f5f9
  classDef ui fill:#172d47,stroke:#60a5fa,color:#dbeafe
  classDef software fill:#29233e,stroke:#b39aef,color:#ede9fe
  classDef service fill:#153638,stroke:#5eead4,color:#ccfbf1
  classDef hardware fill:#382d1b,stroke:#fbbf24,color:#fef3c7
  classDef data fill:#263126,stroke:#86c995,color:#dcfce7
```

### Agent jobs and robot workflows

The queue selects the required job. These branches are alternatives, not a sequence. Source implementations are in `brain/agents/`; robot workflow nodes are in `packages/core/src/nodes/robot-operator/`.

```mermaid
%%{init: {"theme":"base","themeVariables":{"darkMode":true,"background":"#0f172a","primaryColor":"#29233e","primaryTextColor":"#ede9fe","primaryBorderColor":"#b39aef","lineColor":"#94a3b8","edgeLabelBackground":"#17202d","clusterBkg":"#151e2c","clusterBorder":"#526176","titleColor":"#e2e8f0","fontSize":"16px"},"flowchart":{"nodeSpacing":20,"rankSpacing":35,"useMaxWidth":true}}}%%
flowchart LR
  JOB["Selected agent job"]:::software
  MEM["Memory agents<br/>Ingest files and transcripts;<br/>add tags and metadata"]:::software
  TRAIN["Training agents<br/>Curate examples;<br/>train and evaluate adapters"]:::software
  THOUGHT["Thought and dreaming agents<br/>Reflector, Train of Thought,<br/>Daydreamer and Dreamer"]:::software
  CURIOSITY["Curiosity workflow<br/>Unified outward, inner and research graph"]:::software
  PERSONA["Persona agents<br/>Psychotherapist and Mood"]:::software
  DESIRE["Desire Agent<br/>Review desires and plans;<br/>call internal Desire Planner"]:::software
  UTILITY["Profile and body-event jobs<br/>Synchronize data or analyze an event"]:::software
  RESULT["Saved result or error"]:::data
  OP["Active Operator<br/>Continuous neural salience governor"]:::service
  WORKFLOWS["Robot workflows<br/>Environment Mode (14-node tool loop) &amp;<br/>Autonomy Controller (9-node Salience Governor)"]:::software
  JOB --> MEM & TRAIN & THOUGHT & CURIOSITY & PERSONA & DESIRE & UTILITY
  MEM & TRAIN & THOUGHT & CURIOSITY & PERSONA & DESIRE & UTILITY --> RESULT
  OP <-->|"Continuous salience governance &amp; status"| WORKFLOWS
  classDef human fill:#263344,stroke:#cbd5e1,color:#f1f5f9
  classDef ui fill:#172d47,stroke:#60a5fa,color:#dbeafe
  classDef software fill:#29233e,stroke:#b39aef,color:#ede9fe
  classDef service fill:#153638,stroke:#5eead4,color:#ccfbf1
  classDef hardware fill:#382d1b,stroke:#fbbf24,color:#fef3c7
  classDef data fill:#263126,stroke:#86c995,color:#dcfce7
```

### Body Control and movement

Body Control runs on the desktop or robot-local host. Freestyle's coordinator compiles structured `requestMotion.intent` posture/gaze offsets locally on the 4-bar `PoseManifold` in `< 2 ms` from fresh (`<= 1.0 s`) gateway RAM sensor state (sit-aware, zero LLM call, replacing retired procedural `NeuralPosePresence` speech-RMS motion), while Freestyle's generator runs as a separate HTTP service (`8794`) that produces one compact motion program per free-form semantic `requestMotion.description`; `NeuralPose` (`experiments/freestyle/neural_pose/`) executes both at 50 Hz over `walk_nominal_v1` with continuous sensorimotor adaptation. Firmware executes physical commands (including `walk_target` foot offsets, analytic gaits and the embedded Microduck neural policy) and independently enforces last-ditch `I²t` servo thermal cutoff (`jam_enabled`); returned feedback establishes what happened.

```mermaid
%%{init: {"theme":"base","themeVariables":{"darkMode":true,"background":"#0f172a","primaryColor":"#29233e","primaryTextColor":"#ede9fe","primaryBorderColor":"#b39aef","lineColor":"#94a3b8","edgeLabelBackground":"#17202d","clusterBkg":"#151e2c","clusterBorder":"#526176","titleColor":"#e2e8f0","fontSize":"16px"},"flowchart":{"nodeSpacing":20,"rankSpacing":35,"useMaxWidth":true}}}%%
flowchart TB
  BR["Ainekio OS Environment Bridge"]:::service
  DASH["Body Control dashboard<br/>Browser · port 8791"]:::ui
  ADAPTER["Environment adapter<br/>/environment · port 8790"]:::software
  GW["GatewayService<br/>Robot sessions and command transport"]:::software
  EXEC["Freestyle Bridge + 50 Hz NeuralPose<br/>One-shot program + closed-loop adaptation"]:::software
  GEN["Freestyle generator<br/>HTTP · port 8794"]:::service
  MODEL["Shared llama.cpp or Big Brother SSH<br/>0.8B LoRA or remote provider"]:::service
  NEURAL["Neural gait service<br/>MuJoCo/MJX · port 8796"]:::service
  P4["P4 firmware + Microduck + I²t fuse<br/>/robot connection · port 8790"]:::hardware
  OUT["PCA9685 and servos<br/>LCD and speaker"]:::hardware
  SENSORS["Camera, IMU and joint feedback"]:::hardware
  BR <-->|"Actions, observations and receipts"| ADAPTER
  DASH <-->|"Manual controls and status"| GW
  ADAPTER <-->|"Translated commands and results"| GW
  GW <-->|"50 Hz walk_target stream and results"| EXEC
  EXEC <-->|"One-shot description and program"| GEN
  GEN <-->|"Prompt and generated program"| MODEL
  GW <-->|"Nominal foot targets and sim state"| NEURAL
  GW <-->|"Commands, receipts and telemetry"| P4
  P4 -->|"Targets, expressions and audio"| OUT
  SENSORS -->|"Images and measurements"| P4
  classDef human fill:#263344,stroke:#cbd5e1,color:#f1f5f9
  classDef ui fill:#172d47,stroke:#60a5fa,color:#dbeafe
  classDef software fill:#29233e,stroke:#b39aef,color:#ede9fe
  classDef service fill:#153638,stroke:#5eead4,color:#ccfbf1
  classDef hardware fill:#382d1b,stroke:#fbbf24,color:#fef3c7
  classDef data fill:#263126,stroke:#86c995,color:#dcfce7
```

### Voice input and speech output

Input and output can overlap other work. Output follows the selected audio destination, and Whisper STT / Kokoro TTS support either local ports (`9883` / `9882`) or configured remote targets.

```mermaid
%%{init: {"theme":"base","themeVariables":{"darkMode":true,"background":"#0f172a","primaryColor":"#29233e","primaryTextColor":"#ede9fe","primaryBorderColor":"#b39aef","lineColor":"#94a3b8","edgeLabelBackground":"#17202d","clusterBkg":"#151e2c","clusterBorder":"#526176","titleColor":"#e2e8f0","fontSize":"16px"},"flowchart":{"nodeSpacing":20,"rankSpacing":35,"useMaxWidth":true}}}%%
flowchart TB
  H((Human)):::human
  MIC["Robot microphone"]:::hardware
  BODY["P4, Body Control and Bridge<br/>Transport robot audio"]:::software
  INPUT["Ainekio OS STT client"]:::software
  STT["Whisper STT<br/>Local 9883 or remote target"]:::service
  ENGINE["Ainekio OS speech input and workflows"]:::software
  TTS["Kokoro TTS<br/>Local 9882 or remote target"]:::service
  DELIVERY["Speech delivery<br/>Selected destination"]:::software
  BROWSER["Browser speakers"]:::ui
  HOST["Body Control computer speakers"]:::hardware
  ROBOT["Robot speaker"]:::hardware
  H -->|"Voice"| MIC
  MIC -->|"Captured audio"| BODY
  BODY -->|"Captured utterance"| INPUT
  INPUT -->|"Audio for transcription"| STT
  STT -->|"Transcript"| INPUT
  INPUT -->|"Transcribed message"| ENGINE
  ENGINE -->|"Reply text and voice settings"| TTS
  TTS -->|"Generated audio"| DELIVERY
  DELIVERY -->|"Browser playback"| BROWSER
  DELIVERY -->|"Host audio playback"| HOST
  DELIVERY -->|"Audio via Bridge and P4"| ROBOT
  BROWSER & HOST & ROBOT -->|"Spoken reply"| H
  classDef human fill:#263344,stroke:#cbd5e1,color:#f1f5f9
  classDef ui fill:#172d47,stroke:#60a5fa,color:#dbeafe
  classDef software fill:#29233e,stroke:#b39aef,color:#ede9fe
  classDef service fill:#153638,stroke:#5eead4,color:#ccfbf1
  classDef hardware fill:#382d1b,stroke:#fbbf24,color:#fef3c7
  classDef data fill:#263126,stroke:#86c995,color:#dcfce7
```

### Model and embedding services

One `llama.cpp` service per computer exposes model aliases. Native workers load the selected weights. Desktop presets use GPU offload for generation and CPU inference for embeddings; robot-local SBCs such as Radxa Q6A maintain their own host presets.

```mermaid
%%{init: {"theme":"base","themeVariables":{"darkMode":true,"background":"#0f172a","primaryColor":"#29233e","primaryTextColor":"#ede9fe","primaryBorderColor":"#b39aef","lineColor":"#94a3b8","edgeLabelBackground":"#17202d","clusterBkg":"#151e2c","clusterBorder":"#526176","titleColor":"#e2e8f0","fontSize":"16px"},"flowchart":{"nodeSpacing":20,"rankSpacing":35,"useMaxWidth":true}}}%%
flowchart LR
  ROUTER["Ainekio OS model routing"]:::software
  MOTION["Freestyle generator"]:::software
  LLAMA["llama.cpp HTTP API<br/>8080 · native model workers"]:::service
  Q35["Qwen4-35B-A3B (128K ctx, parallel=1)<br/>Text, 896×672 vision &amp; co-loaded Persona / tool-loop / coder LoRAs"]:::service
  FREE08["Freestyle 0.8B Q4_K_M<br/>Offline-merged motion DSL generator"]:::service
  EQ["Qwen3 Embedding 0.6B<br/>CPU (ctx=8192) · 1024 dimensions"]:::service
  EN["Nomic Embed Text v1.5<br/>CPU · 768 dimensions"]:::service
  BB["Big Brother<br/>Codex · Claude Code · Gemini ACP"]:::service
  OLLAMA["Ollama<br/>HTTP · 11434"]:::service
  REMOTE["Remote & Cloud APIs<br/>Gemini · Claude · OpenAI · OpenRouter · RunPod"]:::service
  ROUTER <-->|"Text, images or embedding input / output"| LLAMA
  MOTION <-->|"Motion prompt and program"| LLAMA
  MOTION <-->|"Optional SSH delegation"| BB
  LLAMA <--> Q35 & FREE08 & EQ & EN
  ROUTER <-->|"Selected provider request / result"| BB
  ROUTER <-->|"Selected provider request / result"| OLLAMA
  ROUTER <-->|"Selected provider request / result"| REMOTE
  classDef human fill:#263344,stroke:#cbd5e1,color:#f1f5f9
  classDef ui fill:#172d47,stroke:#60a5fa,color:#dbeafe
  classDef software fill:#29233e,stroke:#b39aef,color:#ede9fe
  classDef service fill:#153638,stroke:#5eead4,color:#ccfbf1
  classDef hardware fill:#382d1b,stroke:#fbbf24,color:#fef3c7
  classDef data fill:#263126,stroke:#86c995,color:#dcfce7
```

### Stored data and training

Boxes for stored data represent files or databases, not servers. Training produces candidates; deployment and model selection determine what runs in inference.

```mermaid
%%{init: {"theme":"base","themeVariables":{"darkMode":true,"background":"#0f172a","primaryColor":"#29233e","primaryTextColor":"#ede9fe","primaryBorderColor":"#b39aef","lineColor":"#94a3b8","edgeLabelBackground":"#17202d","clusterBkg":"#151e2c","clusterBorder":"#526176","titleColor":"#e2e8f0","fontSize":"16px"},"flowchart":{"nodeSpacing":20,"rankSpacing":35,"useMaxWidth":true}}}%%
flowchart TB
  CONFIG["Configuration and graph files<br/>Models, agents and workflows"]:::data
  CORE["Engine, workflows and agents"]:::software
  PROFILES["Profile data<br/>Persona, conversations and memories"]:::data
  WORK["Durable work records<br/>Progress and result delivery"]:::data
  INDEX["Recall index<br/>Memory vectors and references"]:::data
  EMBED["Selected embedding model"]:::service
  PERSONAL["Personalization training<br/>Reviewed profile examples"]:::software
  ACTION["Action-selector training<br/>System dataset and held-out cases"]:::software
  ARTIFACTS["Training artifacts<br/>Datasets, evaluations and adapters"]:::data
  SELECT["Deployment and model settings"]:::data
  CONFIG -->|"Settings and saved graph definitions"| CORE
  CORE <-->|"Read and write profile records"| PROFILES
  CORE <-->|"Job state and receipts"| WORK
  CORE <-->|"Search and matching records"| INDEX
  INDEX <-->|"Text and vectors"| EMBED
  PROFILES -->|"Reviewed training examples"| PERSONAL
  PERSONAL -->|"Candidate files and reports"| ARTIFACTS
  ACTION -->|"Candidate files and reports"| ARTIFACTS
  ARTIFACTS -->|"Explicit deployment and selection"| SELECT
  SELECT -->|"Active model and adapter assignment"| CORE
  classDef human fill:#263344,stroke:#cbd5e1,color:#f1f5f9
  classDef ui fill:#172d47,stroke:#60a5fa,color:#dbeafe
  classDef software fill:#29233e,stroke:#b39aef,color:#ede9fe
  classDef service fill:#153638,stroke:#5eead4,color:#ccfbf1
  classDef hardware fill:#382d1b,stroke:#fbbf24,color:#fef3c7
  classDef data fill:#263126,stroke:#86c995,color:#dcfce7
```

The interactive Svelte Flow map (`/architecture` in the Site application)
is described in its [implementation notes](../../apps/site/src/components/architecture-map/README.md).
The diagrams show configured paths, not live health or deployment status. See the
[placement table](#shared-llamacpp-hosting) for the desktop/Q6A split and
[listening and speaking](BODY_CAPABILITIES.md#listening-and-speaking) for audio
destination selection.

Sources: the selected profile's `etc/models.json` and `etc/operator.json` resolved
through the [profile registry](../../packages/core/src/models/model-resolver.ts);
[backend configuration](../../etc/llm-backend.json),
[voice service configuration](../../etc/voice-servers.json),
the [embedding request owner](../../packages/core/src/models/embeddings.ts),
the [native llama.cpp provider](../../packages/core/src/providers/llama-cpp.ts),
[deployment configuration](../../etc/deployment.json), and the
[Freestyle service definition](https://github.com/Greg-Aster/Ainekio-bot/blob/dev/experiments/freestyle/ainekio-freestyle-api.service).

**Body Control is a Python application.** Its [composition root](https://github.com/Greg-Aster/Ainekio-bot/blob/dev/Master/gateway/server/__main__.py)
creates GatewayService, the environment adapter, camera processing, gait learning,
the optional host neural gait service (`8796`), and the dashboard HTTP thread.
Freestyle's generator (`8794`) is a separate HTTP service; its executor is loaded
by the dashboard into the gateway process.

**Ainekio OS spans multiple processes and clients.** Core (`packages/core/src/`)
is a shared TypeScript library imported by the Astro Node.js web server, the `mh`
CLI, and worker subprocesses. Brain supplies finite agent adapters and persistent
service entrypoints (including Environment Bridge, supervised through Agent Catalog
and Agent Monitor). The Android app embeds its own local Node.js HTTP server and
shared Core API adapter. Model servers can run locally or remotely; assigning a
model does not move durable task state to that server.

| Connection | Endpoint / owner |
| --- | --- |
| Robot → Body Control | Robot initiates authenticated `/robot`, default port **8790**; gateway assigns session epochs and command sequences |
| Operator → Body Control | Dashboard HTTP, default **8791**, independent of Ainekio OS's web UI |
| Simulator browser → Body Control | Body Control serves the local simulator on **8792** by default. The virtual robot connects through authenticated `/robot` on **8790** |
| Bridge → Body Control | Authenticated `/environment` on **8790** (`Authorization: Bearer` `hmac.compare_digest` + handshake token over `ws://` loopback/LAN/private/WireGuard or `wss://`) |
| Bridge ↔ Ainekio OS Core | Loopback-only service-token `/api/environment-bridge/*` (`observation`, `action-result`, `visual-result`, `telemetry`, `diagnostics/audio`, `behavior-settings`, and `/stream` SSE); owner-guarded `/api/environment-bridge/{status,diagnostics/media}` and `/api/executions/:executionId/frames/:frameId` (for `Conversation Image Output`) |
| Freestyle executor → generator | Configured HTTP endpoint, default `127.0.0.1:8794`; generator calls shared `llama.cpp` or Big Brother over SSH |
| Gateway ↔ neural gait service | Local HTTP/MuJoCo policy service, default `127.0.0.1:8796` |

These are bidirectional information paths, not a serial execution sequence.
Speech, sensing, motion and inference can overlap. For physical V2 startup, use
the [startup guide](https://github.com/Greg-Aster/Ainekio-bot/blob/dev/docs/STARTUP.md).

### Virtual robot simulator

Body Control supports a simulator in an interactive browser tab or in a headless
Chrome process on the Body Control host. The cockpit's **Open remote simulator**
control prepares pairing and opens the hosted simulator in the browser. The
dashboard's authenticated `/api/simulation` endpoint and `SimulationManager` own
the background process used by both the cockpit and `Master/simctl`.
[Dashboard API](https://github.com/Greg-Aster/Ainekio-bot/blob/dev/Master/gateway/dashboard/server.py),
[simulation manager](https://github.com/Greg-Aster/Ainekio-bot/blob/dev/Master/gateway/simulation.py).

The simulator pairs with its own virtual robot ID and uses the same `/robot` and
Environment Bridge interfaces as a physical body. `simctl start` reuses the
configured virtual robot when connected or starts the background simulator using
the saved cockpit settings. It reports readiness when Body Control sees the
virtual robot online and the connected Environment Bridge has selected that same
ID. A ready connection establishes the test target. Movement, camera capture,
and speech each require their own test evidence.
[Simulator startup runbook](https://github.com/Greg-Aster/Ainekio-bot/blob/dev/docs/STARTUP.md#5-start-and-verify-a-simulated-robot).

## Shared llama.cpp hosting

Each computer running local `llama.cpp` inference uses one `llama-cpp.service` and
one host-local preset (conventionally `~/.config/llama.cpp/models.ini`). Systemd
owns the host service lifetime; [`bin/llama-cpp-services`](../../bin/llama-cpp-services)
is its installation and start entrypoint. The unit executes the native
`llama-server` binary directly, independent of Ainekio OS or Body Control.

Model Resolver/Registry own role assignments, capabilities, model aliases,
endpoint placement and request-local LoRA selection. The provider bridge and
[`providers/llama-cpp.ts`](../../packages/core/src/providers/llama-cpp.ts) transport
Ainekio OS requests. Freestyle's [generator](https://github.com/Greg-Aster/Ainekio-bot/blob/dev/experiments/freestyle/generator.py)
builds motion inputs, decodes results and calls `/v1` directly (or delegates over SSH
to Big Brother via `big_brother.py`), separate from its compiler, executor and recordings.

| Arrangement | Ainekio OS client | Freestyle generator client |
| --- | --- | --- |
| Both applications on desktop | Desktop service root, e.g. `http://127.0.0.1:8080` | Same desktop listener plus `/v1`; selects its motion alias (or Big Brother SSH) |
| Ainekio OS on desktop, Body Control on Q6A | Configured desktop service | Q6A's own service plus `/v1` (or SSH to desktop Big Brother); Q6A loopback refers to Q6A |

The host preset defines one section per deployment with absolute artifact paths,
explicit aliases, `load-on-startup = false`, and per-model context, mmproj, KV,
GPU, parallelism, reasoning, sampling and LoRA initialization settings. Keep
model-specific settings in their preset sections rather than global router
arguments. Native demand loading and idle sleep own weight residency. Inventory
and health reads do not load weights; model-qualified property or adapter reads
can load the selected worker. The service runs with `--models-max 0` so router
mode does not impose an artificial model-count eviction cap alongside actual
hardware memory limits. The desktop `:8080` preset centers all Ainekio OS LLM roles on one resident `qwen4-35b-a3b` MoE worker (`ctx-size = 131072`, `parallel = 1`, `kv-unified = true`, `cache-type-k = q8_0`, `cache-type-v = q4_0`, `reasoning-budget = -1` untruncated, `no-reasoning-preserve = true`, `mmproj`, with `:0`-initialized request-local GGUF LoRAs via `lora-scaled` for the graduated `35B` Persona LoRA, `tool-loop-distilled-35b`, and `coding-agent-35b`; single-GPU hosts retain an optional `[qwen3.5:9b]` fallback preset), while isolating Body Control's Freestyle motion generator onto an offline-merged `Q4_K_M` `Qwen3.5-0.8B` motion DSL deployment (`freestyle-dsl-v1-qwen3.5-0.8b.Q4_K_M.gguf`, `device = none` / `gpu-layers = 0` on CPU-pinned presets or isolated secondary device — see [Models and learning](MODELS_AND_LEARNING.md#intended-model-specialization-and-learned-persona)).

**Multi-LoRA co-loading on `[qwen4-35b-a3b]` and staged persona handoff:**
The `Qwen4-35B-A3B` Persona LoRA (`adapter.gguf` — identity, voice, values, and
decision tendencies, trained via 4-bit QLoRA in [`train_unsloth.py`](../../docker/runpod-trainer/train_unsloth.py)
and exported to `F16` GGUF) and the `tool-loop` specialist LoRA (native 6-tool
embodied syntax) are orthogonal adapters co-loaded in `[qwen4-35b-a3b]`
`lora-scaled` (`:0`-initialized in `models.ini`). Before the first Persona LoRA
graduates (`Stage 1: bootstrap_prompt` and `Stage 2: accumulating_experience`),
`globalSettings.includePersonaSummary` is `true` so `PersonaFormatterNode` and
`Loop Context Init` (`messages[1].persona_prompt`) inject the bootstrap
`persona/core.json` (starting from the manually authored seed in
`profiles/Ainekio/persona/core.json`) into both conversational replies and
embodied action decisions. Upon Stage 3 Persona LoRA graduation (`lora_graduated`)
and activation on the `persona` role, `globalSettings.includePersonaSummary`
automatically flips to `false` (suppressing `persona_prompt`, `activePersona`,
and `PersonaLoaderNode` formatted text) and [`model-router.ts`](../../packages/core/src/models/model-router.ts)
applies request-local scales without mutating global adapter state:
`[{ path: personaAdapter, scale: 1 }, { path: toolLoopAdapter, scale: 1 }]` on
native tool-calling turns and
`[{ path: personaAdapter, scale: 1 }, { path: toolLoopAdapter, scale: 0 }]` on
non-tool turns (`Dual Mode`, structured assessments). See
[Staged Persona LoRA and Sleep evolution](MODELS_AND_LEARNING.md#staged-persona-lora-and-sleep-evolution).

Native router mode spawns inference worker processes per loaded model. The
adaptive-KV, proxy-cancellation, and number-sign schema patches live in
[`shared-host-kv.patch`](../../external/llama.cpp/shared-host-kv.patch),
[`server-cancellation.patch`](../../external/llama.cpp/server-cancellation.patch), and
[`json-schema-number-sign.patch`](../../external/llama.cpp/json-schema-number-sign.patch).

Install the shared host service from the Ainekio OS checkout:

```sh
./bin/llama-cpp-services install /absolute/path/to/llama-server \
  --models-preset /absolute/path/to/models.ini \
  --host 127.0.0.1 --port 8080 --models-max 0
systemctl --user start llama-cpp.service
```

App startup may idempotently start the local `llama-cpp.service` for a selected
loopback deployment without scanning units or preloading weights. Freestyle's
generator unit uses `Wants=llama-cpp.service` without `PartOf` or `BindsTo`.
Stopping either client application leaves `llama-cpp.service` running; host
maintenance uses `systemctl --user stop|restart llama-cpp.service`. Note that
`/models?reload=1` reloads presets and can unload changed workers. Adapter
discovery passes `?model=...`, and inference requests pass the selected model
and per-request `lora` list without mutating global adapter scales.

### Native embeddings and indexes

The Embedder role calls `/v1/embeddings` through the shared native service. The
two GGUF aliases—Qwen3 Embedding 0.6B (1024 dimensions, `pooling = last`,
`ctx-size = 8192`) and Nomic Embed Text v1.5 (768 dimensions, `pooling = mean`,
2048-token capacity)—use `device = none` and `gpu-layers = 0` for CPU-pinned execution
and return native L2-normalized vectors without application character truncation
or secondary fallback services. Mobile Core also acts as a client of its
configured native endpoint. `vector-index.ts` enforces vector compatibility and
rebuilds affected indexes from original memory records when the embedding model
changes.

## Follow an operation

### A request to move

1. Human input, non-fast body events (`origin: "body_event"`), and embodied
   autonomous intentions selected by the `5 Hz` (`200 ms`) `SubconsciousCore`
   neural governor ([`packages/core/src/subconscious-governor/`](../../packages/core/src/subconscious-governor/),
   `out/subconscious-governor/active/subconscious_core_v1.*`, and
   [`parallel-reflex.ts`](../../packages/core/src/environment-interface/parallel-reflex.ts))
   via the 9-node Salience Governor
   [`robot-autonomy-controller-mode.json`](../../etc/cognitive-graphs/robot-autonomy-controller-mode.json)
   (`origin: "autonomy"`, `usesLLM: false`, integrating `[0, 100]` salience to `100%` in `Semi` and
   coordinating parallel System-1 reflexes/modulations + `continue` / `stay_available` / `propose_switch`
   escalations in `Full`) all enter the unified 14-node
   [`environment-mode.json`](../../etc/cognitive-graphs/environment-mode.json)
   at `Turn Input` (`environment_event_request`). To preserve `llama-server`
   `--parallel 1` KV-cache slot locality, [`session-execution-mutex.ts`](../../packages/core/src/environment-interface/session-execution-mutex.ts)
   and [`queue-system.ts`](../../packages/core/src/queue/queue-system.ts) enforce a
   single active `Environment Mode` execution per `(sessionId, robotId)` across
   three priority tiers (`human > body_event > autonomy`): fresh human chat or
   robot-mic voice turns supersede active/idle session runs and cancel queued
   `robot-autonomy-controller` tasks (parking interrupted autonomous goals in
   `ForegroundMindState.parkedObjectiveSummary`); hard physical disruptions
   (`tipped`, `servo_stall`) supersede active session runs while preserving queued
   human voice, whereas non-hard body events such as `rapid_movement` during an
   active `origin: "human"` run append a live `kind: "body_event"` event into that
   execution instead of cancelling it; and `origin: "autonomy"` dispatches yield
   whenever the session already has an active or queued `Environment Mode` turn.
2. `Conversation History` loads block-anchored recent dialogue (`limit: 24, blockStride: 8`,
   using monotonic `meta.bufferSeq` in `conversation-buffer.ts` so the start anchor
   stays fixed across `8` consecutive appends for cross-turn `llama.cpp` KV prefix
   reuse, while `conversation-buffer-inner.json` separates transient per-step
   `role: "reasoning"` `<think>` scratchpads — bounded to `<= 25%` of the buffer
   and excluded from cross-turn prompt replay, `SubconsciousCore` `streamMemories`,
   and `ForegroundMindState.activeInnerThread` — from continuity-bearing inner
   life: companion `role: "thought"` entries with `meta.source: "agent"` from
   `speak_aloud(mode: "inner")`, `composeTarget === "inner"` replies, tool-free
   `origin === "autonomy"` thoughts, and `train-of-thought.json`, distinct from
   human `composeTarget === "inner"` inputs with `meta.source: "user"`, plus
   `reflection`, `daydream`, and `dream`) with
   `includeInnerDialogue: true` for continuity of thought, and `Loop Context Init`
   enters directly without a `0.8B` pre-triage or separate `0.8B` 1-shot LLM call,
   computing **Purposeful Reasoning** per step (`enableThinking: false` on Step 1
   interactive `origin: "human"` turns, idle `body_event` turns without an
   interrupted goal, and Step 2+ continuations after speech/expression-only steps
   for immediate conversational responsiveness; `enableThinking: true` with
   untruncated `llama-server` `reasoning-budget = -1` and `no-reasoning-preserve = true`
   only on `origin: "autonomy"` goal deliberation, interrupted active-goal/emergency
   `body_event` recovery, and Step 2+ continuations in `embodied_tool_wait`
   evaluating `sense_environment` visual/depth/sector data, `move_body`
   path/obstacle/stall telemetry, `delegate_capability` / `delegate_operator`
   results, or active multi-step objectives—while keeping `<|im_start|>system`
   token-0 invariant so `enable_thinking: false <-> true` transitions preserve
   the prompt KV cache; global `enableThinking: true` on conversation/reactive
   turns and `--reasoning-budget` token-truncation caps are prohibited and locked
   by `pnpm test:qualification`).
   `Loop Context Init` emits `[system, ...priorUserAssistantTurns, activeTurnUserEnvelope]`
   via [`tool-loop-dialogue-prefix.ts`](../../packages/core/src/environment-interface/tool-loop-dialogue-prefix.ts)
   (inserting explicit `[Body event: <kind>]` `user` turn boundaries, coalescing
   same-execution body-event speech, capping consecutive body-event pairs between
   human turns at `2`, and never concatenating unprompted `origin: "autonomy"`
   monologues onto preceding assistant turns or unanswered human messages)
   so prior dialogue turns form a native KV-cacheable prefix while volatile robot
   state (including factual `robot.stance` from [`posture-intent.ts`](../../packages/core/src/environment-interface/posture-intent.ts)
   and `{ available: false, reason: "camera_offline" }` perception attribution when
   `cameraReady === false`), deduplicated `recent_inner_dialogue`, freshness-bounded `ForegroundMindState`
   dream/daydream residue (`18h` / `4h`), and `timestamp` sit exclusively in the
   final `user` envelope; it selects `modelRole` (`persona` for human and body-event
   turns, `autonomy` for autonomous turns) and injects bootstrap `persona_prompt`
   in the active `user` envelope when `includePersonaSummary: true` (Stages 1–2,
   suppressed once Stage 3 activates the Persona LoRA and sets
   `includePersonaSummary: false`), while `Embodied Reasoning Loop` attaches the
   graduated Stage-3/4 `Qwen4-35B-A3B` Persona LoRA per request (with optional
   `tool-loop` co-loading via `composeRequestLoraAdapters` when an evaluated
   specialist adapter is configured).
   All conversational, silent one-shot physical, multi-step, body-event, and autonomous turns share the KV-cached
   native tool loop (`model_router` → `embodied_tool_dispatch` → `embodied_tool_wait`
   back-edge) exposing 6 compact tools (`sense_environment`, `move_body`,
   `control_posture_or_expression`, `speak_aloud`, `delegate_operator`,
   `complete_or_park_objective`). `embodied_tool_dispatch` strips pure `*asterisk*`
   stage-direction lines from `assistant.content`, routes outward speech
   (`speechText` — using explicit `speak_aloud(mode: "conversation")` or
   `complete_or_park_objective(speak_final=...)` on `origin: "autonomy"` turns so
   tool-free autonomous plain text stays a private companion thought) to
   `Conversation TTS Output` (`tts-out`, `defaultMode: "conversation"`), and routes
   transient `<think>` (`role: "reasoning"`) plus companion inner monologue
   (`role: "thought", meta.source: "agent"`) and `innerSpeechText` (preferring
   explicit `speak_aloud(mode: "inner")` over `formatSpeakableThought(<think>)`
   even on steps that also carry outward speech) to `Inner Dialogue Buffer`
   (persisted to long-term Persona Memory via `Inner Dialogue Memory Saver`, which
   updates `ForegroundMindState.activeInnerThread` only for `meta.source !== "user"`,
   and wired to `Speak Thoughts Aloud (Dev) TTS Output`, `tts-thinking-out`,
   `defaultMode: "inner"`, `muted: true` by default via
   [`packages/core/src/nodes/output/tts.node.ts`](../../packages/core/src/nodes/output/tts.node.ts),
   with a visible `tts-thinking-out -> tts-out` `kind: "control"` edge ordering
   Kiolec `KLC2` inner speech ahead of same-step Kokoro outward speech within the
   shared `durable.executionId` FIFO speech lease whenever `tts.speakInnerDialogue: true`
   or `muted: false`).
3. While ordinary conversation and standalone one-shot photos/inspections keep
   `MoGe-2` unloaded, spatial room search and multi-step exploration
   (`sense_environment` with `curiosity_sectors: true`, `depth: true`, `points`,
   or post-motion `inspect_frame: true`, as well as measured `walk`, `visual`,
   and metric `approach`/`follow` goals) warm on-demand `MoGe-2` (`depthDemand`)
   for the active execution so `depth_clearance_m` and 8-sector `SpatialCuriosity`
   (`blocked`, `open`, `freeFloorMeters`) reflect real obstacle clearance before
   turning or walking. For exploratory or goal-directed locomotion (`move_body`
   modes `walk` and `relative_turn` using IMU + `MoGe-2` spatial-grid clearance,
   and `approach` accepting a VLM-grounded 2D ground-contact `target_point: [x, y]`
   (`[0..1000]`) from an inspected or captured camera frame via `vlm-image.ts`
   `buildPointTargetGeometry`—or a currently visible tracked person/object
   `target_label_or_id`—anchored to `MoGe-2` `groundRange` depth + optical
   correspondence in Body Control's `depth_motion.py` / `ground_plane.py` without
   `OWLv2` in the autonomous loop, returning `target_not_visible` immediately
   without blind motion if no frame/target is available; `move_body` also owns
   standing-hold `stop` with `release_servos: false` by default, admitting
   `release_servos: true` / `detach: true` only on explicit human
   relax/release/power-down requests) and ongoing visual behaviors,
   `embodied_tool_dispatch` admits
   [`robot-active-task-mode.json`](../../etc/cognitive-graphs/robot-active-task-mode.json)
   inside the existing durable execution. Its
   [Active Task node](../../packages/core/src/nodes/environment/active-task.node.ts)
   and [`active-task.ts`](../../packages/core/src/environment-interface/active-task.ts)
   evaluate closed-loop single-frame `8×8` `ainekio-depth-grid-v1` (`depthSpatial`)
   clearance (`hasFreshDepthSpatial` / `summarizeDepthSpatialClearance`, `< 0.30 m`
   forward/near-floor threshold halting both forward `walk` and `approach` cleanly
   in powered standing `hold` with `forward: 0, turn: 0` and `suggestedTurn` —
   never injecting hardcoded detour steering) and `< 0.35 m` `SpatialCuriosity`
   blocked-sector marking—both remaining authoritative even when multi-frame SIFT
   landmark visual odometry (`position.available`) drops on featureless close
   walls—record obstructed `< 0.35 m` clearance on the current `SpatialCuriosity`
   sector on physical `servo_stall` notices during an active walk so stalled wall
   headings are marked `blocked`, and enforce `4`-sample / `3.5 s` zero-progress
   stall detection (`trackLocomotionProgress` in [`locomotion-goal.ts`](../../packages/core/src/environment-interface/locomotion-goal.ts)),
   while running `move_body` (`walk`, `relative_turn`, `approach`) concurrently
   with outward speech free of `afterUtteranceId` speech-completion barriers
   ([`coarticulation.ts`](../../packages/core/src/environment-interface/coarticulation.ts))
   and using Core's
   [environment contract/store](../../packages/core/src/environment-interface/)
   to admit actions and retain their identities. Entering `Reactive` cancels
   active autonomous durable executions and in-flight movement; graceful
   MetaHuman shutdown cancels active leased continuous walks before closing the
   Bridge socket, while transient network drops (`< 8 s`) preserve in-flight work
   and Body Control stops any orphaned `steps: 0` (`continuous: true`)
   `locomotionGoal` walk if the bridge stays disconnected past `8.0 s`.
4. [Environment Bridge](../../brain/agents/environment-bridge/core.ts) consumes
   Core's stream and sends the action to the gateway's
   [environment adapter](https://github.com/Greg-Aster/Ainekio-bot/blob/dev/Master/gateway/environment_adapter/server.py).
   The adapter translates the semantic request (including direct `stop` with `detach: true` when requested) and correlates its result.
5. For `requestMotion` (`control_posture_or_expression` with `posture` or `freestyle_gesture`),
   [`GatewayService.request_motion`](https://github.com/Greg-Aster/Ainekio-bot/blob/dev/Master/gateway/server/service.py)
   calls the [Freestyle coordinator](https://github.com/Greg-Aster/Ainekio-bot/blob/dev/experiments/freestyle/bridge.py),
   reusing fresh (`<= 1.0 s`) cached gateway RAM sensor telemetry (`body_sensor_observation`)
   without an extra robot RPC round-trip. When a structured parameterized `intent`
   (`preset` / `yaw_deg` / `pitch_deg` / `roll_deg` / `dz_mm` / `side` / `cycles`) is
   supplied, [`compile_parameterized_intent`](https://github.com/Greg-Aster/Ainekio-bot/blob/dev/experiments/freestyle/neural_pose/goals.py)
   solves sit-aware 4-bar manifold goals locally in `< 2 ms` (preserving current
   `sit`, `crouch`, or `stand` stance and skipping `:8794` and duplicate same-epoch
   re-sampling); otherwise its [generator](https://github.com/Greg-Aster/Ainekio-bot/blob/dev/experiments/freestyle/generator.py)
   produces one motion program from the free-form `description` and observations.
   [`NeuralPose`](https://github.com/Greg-Aster/Ainekio-bot/blob/dev/experiments/freestyle/neural_pose/executor.py)
   projects those goals onto the closed 4-bar manifold and streams 50 Hz `walk_target`
   foot offsets through the gateway connection, adapting continuously to measured 4th-wire
   positions, floor friction and attitude without re-invoking the generator (procedural
   `NeuralPosePresence` speech-RMS motion is retired). When a terminal turn combines
   `complete_or_park_objective`, outward speech, and a `face_expression` or
   parameterized `intent` emote (with no `move_body`, `sense_environment`, or
   `delegate_operator`), `embodied_tool_dispatch` admits the emote with
   `executionScope: "independent"` (`nonBlocking: true`) so `embodied_tool_wait`
   exits in 1 pass concurrently with speech.
6. P4's [controller](https://github.com/Greg-Aster/Ainekio-bot/blob/dev/Slave/firmware/esp32p4-wifi6/main/controller.c)
   receives the wire command. Its [body executor](https://github.com/Greg-Aster/Ainekio-bot/blob/dev/Slave/firmware/esp32p4-wifi6/main/body.c)
   owns calibrated output, 4th-wire shaft telemetry and independent `I²t` thermal
   cutoff (`jam_enabled`); the
   [PCA9685 driver](https://github.com/Greg-Aster/Ainekio-bot/blob/dev/Slave/firmware/esp32p4-wifi6/components/ainekio_pca9685/pca9685.c)
   writes servo signals. LLM token generation does not clock servo frames.
7. Firmware receipts and telemetry return through GatewayService, adapter and
   Bridge to the same Core action/execution. `embodied_tool_wait` joins those
   receipts, computes `< 20 ms` CPU `160×120` grayscale `visual_change_mad` and
   `visual_change_ncc` via `computeVisualFrameChange` (`vlm-image.ts`) alongside
   IMU yaw delta and `MoGe-2` displacement, downscales `sense_environment` preview
   frames to `<= 896×672` (`projectVlmJpegDataUrl`, retaining full-resolution
   frames in `ExecutionStore`), appends compact `role: "tool"` deltas back to the
   native tool loop until `complete_or_park_objective` is called, commits the
   terminal `ExecutionObjective` as the sole task-lifecycle terminator (replacing
   retired `robot-goal-review-mode.json`), and updates `state/robot-status.json`
   via the single `robot-status-out` writer (replacing retired
   `robot-status-mode.json`). Submission, execution completion and achievement of
   a physical goal remain distinct results.

**Motion ownership:** Freestyle owns `< 2 ms` sit-aware parameterized `intent`
compilation (`compile_parameterized_intent`) and one-shot free-form semantic
program generation (including startup/wake stretch), with procedural
`NeuralPosePresence` speech-RMS motion retired; `NeuralPose` owns 50 Hz closed-loop posture and gesture
execution with C-side `stand_enabled` disabled so firmware never runs a competing
posture replanner; and P4's `jam_enabled` thermal fuse is strictly separate from
Freestyle, releasing servo outputs (`outputs_released: true`) and forwarding a
`servo_stall` `body_event` to `environment-mode.json` (`origin: "body_event"`) only on genuine mechanical
binds. Freestyle never runs event-triggered movement recalculation. Inactivity
rest/release is body-local, as defined in
[the motion contract](BODY_CAPABILITIES.md#motion-and-posture). The manual Motion
Library selector affects explicit manual controls without redirecting Ainekio OS
requests. Native motion, onboard Microduck neural walking, and low-level manual
controls remain available through the same P4 owners. An unavailable generator
is reported rather than silently substituting a library movement. See the
[Freestyle contract](https://github.com/Greg-Aster/Ainekio-bot/blob/dev/experiments/freestyle/README.md) for model,
policy, training and deployment details.

### Contracts at the handoffs

| Boundary | Responsibility and reason | Behavior a change must preserve |
| --- | --- | --- |
| Graph → Core execution | Graphs compose model-selected behavior; Core owns admission and durable progress, so a second agent cannot independently claim the same objective | Preserve execution/effect/work identities, selected ordering and independent concurrent work; a graph return is not automatically goal completion |
| Core → Bridge → adapter | Core owns the requested action; Bridge transports it; the adapter translates it for the selected body | Preserve action identity, body ownership, admission, cancellation and results across reconnect; transport code does not reinterpret the goal |
| Gateway → Freestyle → P4 | Freestyle turns semantic motion into a program; gateway sends it; P4 owns physical execution and calibration | Generation failure is reported; manual library selection does not redirect semantic requests; generated targets are not measured positions |
| P4 → Core | Device and gateway evidence establishes progress and outcomes; Core correlates it to the originating work | Acceptance, termination, failure, unknown outcome and goal achievement remain distinguishable |
| Core → UI / model context | UI projects state and models receive attributed evidence | Preserve source, speaker, time and uncertainty; displaying success cannot create a receipt |

Executable schemas live in the [protocol](https://github.com/Greg-Aster/Ainekio-bot/blob/dev/Slave/software/protocol/README.md)
and [Core environment types](../../packages/core/src/environment-interface/types.ts);
joint positions, socket mappings and electrical units live in the
[V2 specifications](https://github.com/Greg-Aster/Ainekio-bot/blob/dev/docs/v2-12servo/SPECIFICATIONS.md#joints-units-and-calibration).

Core's durable execution/effect identity maps to Coordinator work and the adapter
action; the gateway records the Freestyle job or robot session and sequence that
received it. Reconnect resumes delivery by those identities without repeating
the movement request:
- **Decoupled transport `acknowledged` vs. cognitive `graphQueued` ACKs:** `/api/environment-bridge/observation` ([`api/handlers/environment-bridge.ts`](../../packages/core/src/api/handlers/environment-bridge.ts)) and [`brain/agents/environment-bridge/core.ts`](../../brain/agents/environment-bridge/core.ts) return `acknowledged: true` separately from `graphQueued: boolean` so `environment-actions.sqlite` `delivery` rows drain cleanly on `state_only_observation`, `bridge_disabled`, `duplicate_body_event`, and `local_tts_echo` without stalling the outbox, while holding `acknowledged: false` on `no_active_authorized_user` or `invalid_graph` so unrouted observations survive reconnect. Actionless `servo_feedback_fault` / `servo_feedback_restored` updates stream live as state-only health telemetry without queueing durable outbox rows or cognitive runs.
- **`ExecutionStore` fallback correlation & monotonic `session-presence` freshness:** When late receipts or action-correlated observations arrive after transient work items age out of `UnifiedQueueManager`'s 200-task history ring, [`receipt-correlation.ts`](../../packages/core/src/environment-interface/receipt-correlation.ts) correlates them through `ExecutionStore` (`lookupDurableActionDispatch` / `recordFallbackDurableActionResult`, failing closed on locked profiles rather than misclassifying them as external). During outbox reconnect drains, `isObservationSupersededByExisting` and `monotonicIsoTimestamp` ([`session-presence.ts`](../../packages/core/src/environment-interface/session-presence.ts)) reject older timestamps, superseded robot `epoch`s, or replaced `gatewayInstance` IDs from overwriting newer live `latestObservation` or regressing `lastSeenAt`.
- **Standalone non-lease speech isolation:** Non-Coordinator / standalone `/environment` sockets (`standalone: true` / `role: "standalone"`, or non-lease `speechAudio` without `executionId`/`utteranceId`) skip reconnect recovery, omit Coordinator `environment.observation` speech feedback, and retire their `delivery`/`actions` rows on completion or disconnect (`retire_standalone_actions`).

Cancellation and manual takeover address the original work
even if selection has changed, and a Stop command does not retroactively prove an
earlier movement's outcome. See
[paired qualification](QUALIFICATION.md#cancellation-and-reconnect).

### Hearing, speaking, seeing and body events

- **Hearing:** P4 microphone capture → gateway audio transport → Environment Bridge
  transcription through Core's STT owner → attributed observation → Environment
  Mode. A transcript and a body sensor event retain different source identities.
- **Speaking:** visible graph `TTS Output` nodes
  ([`packages/core/src/nodes/output/tts.node.ts`](../../packages/core/src/nodes/output/tts.node.ts),
  exposing a non-destructive `muted: boolean` property — `tts-out` for outward
  companion speech and `tts-thinking-out` with `muted: true` by default in
  `environment-mode.json` — ordered ahead of `tts-out` via a visible
  `kind: "control"` edge for same-step Kiolec `KLC2` → Kokoro FIFO delivery when
  unmuted — so its `Inner Dialogue Buffer` passthrough edge stays
  intact while spoken inner thoughts stay off by default on open microphones and
  toggle non-destructively via `tts.speakInnerDialogue` or the Flow Editor, plus visible `TTS Output` nodes in
  speaking workflows) →
  Switch Stage 1 (MetaHuman profile `etc/voice.json` / `VoiceSettings.svelte`:
  `Off`, `Browser`, or `Body Control`, resolving per-feature and per-mode providers via
  `resolveFeatureTTSRoute` / `resolveEffectiveTTSProvider` across `tts.provider`,
  `tts.innerProvider`, and `tts.featureProviders` (`conversation`, `embodiedInner`,
  `curiosity`, `innerCuriosity`, `reflector`, `dreamer`, `trainOfThought`, `readAloud` →
  `'default' | 'kokoro' | 'kiolec' | 'piper' | 'muted'`), `tts.speakInnerDialogue: boolean`
  to toggle `defaultMode: "inner"` `tts-thinking-out` nodes aloud without editing graph JSON,
  and `tts.volume` master + Kokoro/Kiolec/Piper/Inner loudness balance) → for `Body Control`, Core
  [robot speech delivery](../../packages/core/src/tts/robot-speech.ts)
  (`tts.robot-speech` Coordinator playback, normalizing markdown/`<think>` text
  via canonical [`text-normalizer.ts`](../../packages/core/src/tts/text-normalizer.ts)
  and dispatching through unified [`ITTSService`](../../packages/core/src/tts/interface.ts):
  `'kiolec'` stages compact `KLC2` melodic-formant packets inline in memory as
  `klc2:<base64>` + `metadata.speechKiolecBase64` with zero `.klc` disk writes
  when Kiolec relative mix trim is unity—or renders live-face-coupled 640-byte-aligned
  scaled `pcm_s16le` when attenuated via `tts.volume`—and optional Layer-3 affect scalars + `innerMode: true` on `mode: "inner"`,
  while `'kokoro'` and `'piper'` spool 16 kHz mono s16le `.pcm` artifacts scaled by `computeRobotSpeechVolume`) →
  Environment Bridge [`AIKSPK01`](../../brain/agents/environment-bridge/speech-transport.ts)
  binary framing (`format: "kiolec_v2" | "pcm_s16le"`) → Switch Stage 2 (Body
  Control `speech-output.json`: `robot` physical I2S speaker—single-packet
  `protocol-v1` `{"t":"tts","op":"kiolec","seq":N,"klc":"..."}` via
  `gateway.kiolec_speak` failing closed with `GatewayError("robot does not support kiolec_v2")`
  if `"kiolec_v2"` is absent from `hello.features`, or streamed 20 ms `0x01` PCM
  frames via `gateway.tts_speak`, holding `UtteranceCoarticulator` across real
  playback duration on both physical V2 and `VirtualBody`/simulator sessions—or
  `computer` host audio device via `_process_computer_speech`, rendering `KLC2`
  to 16 kHz s16le PCM through [`kiolec_native.py`](https://github.com/Greg-Aster/Ainekio-bot/blob/dev/Slave/software/protocol/kiolec_native.py)
  `ctypes` into the shared `paplay` + `set_external_speech` path). Playback
  receipts return to the originating work. For `Browser` audio
  (`<TTSQueueConsumer />`, forwarding per-item `mode` and resolved `provider`
  into `/api/tts` and `/api/tts-stream` 16 kHz WAV responses) and independent
  per-card in-tab **Speak** / Voice Settings live previews (which play locally in
  the tab without interrupting active `Body Control` speech),
  [`useTTS.ts`](../../apps/site/src/lib/client/composables/useTTS.ts)
  reports Web Audio `playback_state` start/end transitions to `/api/tts-queue-delivery` →
  Core [`tts/local-playback-state.ts`](../../packages/core/src/tts/local-playback-state.ts)
  suppresses echoed robot-mic utterances (`local_tts_echo`, active window + `650 ms`
  reverb tail while preserving human barge-in) and emits `external-speech` SSE
  transitions → Bridge `environment.external_speech` → Body Control `EnvironmentAdapter`
  per-socket `gateway.set_external_speech` duplex leases (`90 s` max lease +
  disconnect cleanup).
- **Seeing:** P4 camera frames → gateway [camera plugin](https://github.com/Greg-Aster/Ainekio-bot/blob/dev/Master/gateway/plugins.py)
  and configured [perception owner](https://github.com/Greg-Aster/Ainekio-bot/blob/dev/Master/gateway/perception.py) →
  [adapter](https://github.com/Greg-Aster/Ainekio-bot/blob/dev/Master/gateway/environment_adapter/server.py)/Bridge
  (immediately pushing `environment.observation` on `camera_ready` transitions and
  rejecting stale cached frames/analyses when `camera_ready` is `false` or expired) →
  selected graph image or observation (`camera_offline` / `stale_frame` attributed
  honestly in `embodied_tool_dispatch`, `embodied_tool_wait`, and `Robot Status Out`).
  Acquisition, recognition, metric estimates and retained image identity are separate contracts.
- **Body events:** P4 IMU/feedback/device events → gateway event owner → Bridge →
  configured event workflow. The workflow selects the response. Telemetry also
  updates subscribed active tasks without becoming a new user conversation.

## Where a change belongs

Paths below are implementation owners, not proposed replacement services.

| Responsibility | Existing owner |
| --- | --- |
| P4 initialization and peripheral composition | Ainekio [`main/app_main.c`](https://github.com/Greg-Aster/Ainekio-bot/blob/dev/Slave/firmware/esp32p4-wifi6/main/app_main.c), `board.c`, `controller.c`; `components/ainekio_p4_media/` (including `imu.c`), `main/servo_feedback.c`, `main/display.c` |
| V2 kinematics, postures, analytic gaits and onboard Microduck neural gait | Ainekio [`Slave/software/models/v2-12servo/`](https://github.com/Greg-Aster/Ainekio-bot/tree/dev/Slave/software/models/v2-12servo) (`motions/microduck/`); P4 `body.c` owns 50 Hz device execution |
| Wire fields, joint order and compatibility | Ainekio [`Slave/software/protocol/`](https://github.com/Greg-Aster/Ainekio-bot/tree/dev/Slave/software/protocol), including `joints_v2.py`; Ainekio OS [`environment-interface/types.ts`](../../packages/core/src/environment-interface/types.ts) owns its semantic side |
| Connections, authentication, command sequences and body receipts | Ainekio [`Master/gateway/server/`](https://github.com/Greg-Aster/Ainekio-bot/tree/dev/Master/gateway/server); adapter `translation.py`, `action_receipts.py`, and `coarticulator.py` own semantic translation, durable receipt correlation, and speech-onset expressive coarticulation; Core [`receipt-correlation.ts`](../../packages/core/src/environment-interface/receipt-correlation.ts), [`session-presence.ts`](../../packages/core/src/environment-interface/session-presence.ts), [`session-execution-mutex.ts`](../../packages/core/src/environment-interface/session-execution-mutex.ts), and [`coarticulation.ts`](../../packages/core/src/environment-interface/coarticulation.ts) own host correlation, freshness guards, `--parallel 1` session mutual exclusion, and beat planning |
| Host neural gait simulation, training and policy service | Ainekio [`Master/gateway/neural_gait/`](https://github.com/Greg-Aster/Ainekio-bot/tree/dev/Master/gateway/neural_gait) (`server.py` on port `8796`, `microduck.py`, `microduck_actor.py`) and [`gait_learning_service.py`](https://github.com/Greg-Aster/Ainekio-bot/blob/dev/Master/gateway/gait_learning_service.py) |
| Authenticated robot maintenance HTTP | Ainekio [`robot_learning_transport.py`](https://github.com/Greg-Aster/Ainekio-bot/blob/dev/Master/gateway/robot_learning_transport.py); gait service owns its supplied persistent transport, while Freestyle owns its supplied sparse transport |
| Learned movement generation and execution | Ainekio [`experiments/freestyle/`](https://github.com/Greg-Aster/Ainekio-bot/tree/dev/experiments/freestyle) (`bridge.py` RAM-sensor fast path and `neural_pose/goals.py` `< 2 ms` sit-aware `compile_parameterized_intent`, loaded by `dashboard/server.py`; procedural `neural_pose/presence.py` is retired) and Core [`environment-interface/posture-intent.ts`](../../packages/core/src/environment-interface/posture-intent.ts) (`deriveRobotPostureStance`, `extractToolMotionIntent`, `shouldDispatchConcurrentTerminalEmote`); this is an active runtime dependency despite the directory name |
| Compact episode diagnostics | Ainekio [`Master/gateway/episodes.py`](https://github.com/Greg-Aster/Ainekio-bot/blob/dev/Master/gateway/episodes.py), served at `GET /api/episodes` by `dashboard/server.py` and via `python3 -m gateway.episodes` |
| Host selection, mDNS discovery and reconnect lifecycle | Ainekio OS [connection lifecycle](../../brain/agents/environment-bridge/connections.ts), [`mdns-discovery.ts`](../../brain/agents/environment-bridge/mdns-discovery.ts), [`bridge-connection-config.ts`](../../packages/core/src/environment-interface/bridge-connection-config.ts), and Bridge `core.ts` |
| Work admission and finite execution | Core [`queue/queue-system.ts`](../../packages/core/src/queue/queue-system.ts), `execution-engine.ts`; other processes submit through `work-submission.ts` |
| Graph execution, suspension, results and recovery | Core [`graph-executor.ts`](../../packages/core/src/graph/graph-executor.ts) and [`durable-execution/`](../../packages/core/src/durable-execution/) |
| Task-selection schema, validation, context and planning-delegation contract | Core [`environment-interface/task-selection.ts`](../../packages/core/src/environment-interface/task-selection.ts); graph nodes and training-evidence readers consume this domain contract |
| ER2-inspired VLM vision navigation, 2D-to-3D `MoGe-2` grounding and obstacle clearance | Core [`vlm-image.ts`](../../packages/core/src/environment-interface/vlm-image.ts) (`projectVlmJpegDataUrl`, `buildPointTargetGeometry`, `projectPointsFromDepthSpatial`, `computeVisualFrameChange`), [`active-task.ts`](../../packages/core/src/environment-interface/active-task.ts) (`hasFreshDepthSpatial`, `summarizeDepthSpatialClearance`, `evaluateLocomotionGoal`, `trackLocomotionProgress`), [`embodied-tool-dispatch.node.ts`](../../packages/core/src/nodes/environment/embodied-tool-dispatch.node.ts), and [`embodied-tool-wait.node.ts`](../../packages/core/src/nodes/environment/embodied-tool-wait.node.ts); Body Control [`depth_motion.py`](https://github.com/Greg-Aster/Ainekio-bot/blob/dev/Master/gateway/depth_motion.py), [`ground_plane.py`](https://github.com/Greg-Aster/Ainekio-bot/blob/dev/Master/gateway/ground_plane.py), and [`detector_backend.py`](https://github.com/Greg-Aster/Ainekio-bot/blob/dev/Master/gateway/detector_backend.py) (optional manual/diagnostic `OWLv2` only; CPU `YuNet/SFace` + `RT-DETRv2` for `5 Hz` ambient tracks). See [Body capabilities](BODY_CAPABILITIES.md#camera-perception-recognition-and-tracking) |
| Cognitive composition and node behavior | [`etc/cognitive-graphs/`](../../etc/cognitive-graphs/README.md) connects registered [`Core nodes`](../../packages/core/src/nodes/); graph JSON is composition, not a second implementation |
| Model role resolution and transport | Core [`model-router.ts`](../../packages/core/src/models/model-router.ts), `model-roles.ts`, `llm-backend.ts`, [`providers/bridge.ts`](../../packages/core/src/providers/bridge.ts) |
| Unified TTS synthesis, Kiolec (`KLC2`) codec/synth, per-feature `featureProviders` & `volume` mix balance, and `AIKSPK01` speech transport | Core [`packages/core/src/tts/`](../../packages/core/src/tts/) (`interface.ts`, `text-normalizer.ts`, `kiolec-codec.ts`, `kiolec-coalescer.ts`, `kiolec-synth.ts`, `providers/{kokoro,kiolec,piper}-service.ts`, `robot-speech.ts`, `robot-audio.ts`) and [`tts.ts`](../../packages/core/src/tts/tts.ts); Site [`VoiceSettings.svelte`](../../apps/site/src/components/VoiceSettings.svelte), [`VoiceMixAndRoutingSection.svelte`](../../apps/site/src/components/voice-settings/VoiceMixAndRoutingSection.svelte), and [`useTTS.ts`](../../apps/site/src/lib/client/composables/useTTS.ts); Bridge [`speech-transport.ts`](../../brain/agents/environment-bridge/speech-transport.ts); Ainekio [`Slave/software/core/src/kiolec.c`](https://github.com/Greg-Aster/Ainekio-bot/blob/dev/Slave/software/core/src/kiolec.c), [`kiolec_native.py`](https://github.com/Greg-Aster/Ainekio-bot/blob/dev/Slave/software/protocol/kiolec_native.py), [`speech_transport.py`](https://github.com/Greg-Aster/Ainekio-bot/blob/dev/Master/gateway/environment_adapter/speech_transport.py), and P4 [`media.c`](https://github.com/Greg-Aster/Ainekio-bot/blob/dev/Slave/firmware/esp32p4-wifi6/components/ainekio_p4_media/media.c) |
| Sleep Workflow, Psychotherapist review, and Persona LoRA evolution | Core [`queue/sleep-workflow.ts`](../../packages/core/src/queue/sleep-workflow.ts), [`persona-learning.ts`](../../packages/core/src/persona/persona-learning.ts), [`training-dataset.ts`](../../packages/core/src/training/training-dataset.ts), [`brain/agents/psychoanalyzer/core.ts`](../../brain/agents/psychoanalyzer/core.ts), and [`docker/runpod-trainer/train_unsloth.py`](../../docker/runpod-trainer/train_unsloth.py) |
| Subconscious neural governance, multimodal state tokens and learned pacing | Core [`subconscious-governor/`](../../packages/core/src/subconscious-governor/) (`token-bus.ts`, `foreground-mind.ts`, `live-runtime.ts`, `neural-kernel.ts`) and training pipeline [`brain/training/subconscious-governor/`](../../brain/training/subconscious-governor/); awake connected-body autonomy governs short-term embodied goals, `dt`-scaled homeostatic affect (`evolveHomeostaticAffect`, with stillness passed solely as a raw scalar in `bodyAndCompute`), natural conversation, waking inner life (`daydreamer`, `curiosity`, `inner-curiosity`, `train-of-thought`, `reflector`, `mood`), and `approved` desire execution, while behavioral choice and pacing defects belong in token attribution or neural/LoRA training data rather than hardcoded TypeScript gates |
| Short-term embodied objectives vs. long-horizon Agency desires | Awake connected-body short-term room pursuits, environment transitions, boredom/curiosity, conversation, waking inner life, and `approved` desire execution: [`ForegroundMindState`](../../packages/core/src/subconscious-governor/foreground-mind.ts) (which also passively notes unapproved cue resonance in `cueRecalledDesires`) and [`durable-execution/`](../../packages/core/src/durable-execution/) (`ExecutionObjective`); unapproved (`nascent`/`pending`/etc.) multi-day recurring desire synthesis, nurturing, planning, review and approval run during `Sleep Workflow` (`run-desire-agent`), offline/disconnected-body downtime (`bodyConnected: false`), or manual invocation via Core [`agency/`](../../packages/core/src/agency/) and [`brain/agents/desire-generator/`](../../brain/agents/desire-generator/) + [`desire-planner/`](../../brain/agents/desire-planner/) |
| Agent registration and process lifecycle | Core [`Agent Catalog`](../../packages/core/src/agents/agent-catalog-definitions.ts), `agent-process-runner.ts`; [`brain/agents/`](../../brain/agents/README.md) supplies adapters (compiled agent bundles keep their output chunks isolated per entrypoint so standalone agent workers never collide on shared build chunks or load unrelated server/UI code) |

Site and CLI remain interfaces over Core.

## State, memory and learning

Core's [audit owner](../../packages/core/src/system/audit.ts) stores structured activity
history separately from memories and execution receipts. Explicit audit
diagnostics, training logs and agent diagnostics share its paged reader; agent
run statistics come from retained Coordinator receipts. The event bus transports audit events
live without storing duplicate audit history. Machine `etc/logging.json` owns
recording and retention; Maintenance and housekeeping use that policy.

| State | Producer and consumer | Release / retention responsibility |
| --- | --- | --- |
| Device calibration, peripherals and Wi-Fi | P4 configuration/NVS → physical executor and device setup | Device-owned configuration survives host reconnect; replacing a model or clearing a host queue does not erase it |
| Adapter action and delivery receipts | [ActionReceipts](https://github.com/Greg-Aster/Ainekio-bot/blob/dev/Master/gateway/environment_adapter/action_receipts.py) (`environment-actions.sqlite`) → Bridge/Core admission, evidence ingestion and `episodes.py` | Transport `acknowledged: true` deletes the `delivery` copy independently of `graphQueued`; `speechAudio` retains raw `pcm` or `kiolec` (`kiolec_v2`) payloads only while `received` and compacts both to byte counts and SHA-256 digests (`compact_action_payload`) on dispatch or terminal completion, while standalone non-lease CLI/socket speech retires immediately on completion or disconnect (`retire_standalone_actions`). Action history remains until terminal, its observation is recorded, no delivery refers to it, and the existing age policy permits pruning. [Adapter recovery](https://github.com/Greg-Aster/Ainekio-bot/blob/dev/Master/gateway/environment_adapter/server.py) invokes that pruning; unresolved outcomes remain recoverable |
| Freestyle motion and active body evidence | [Recorder](https://github.com/Greg-Aster/Ainekio-bot/blob/dev/experiments/freestyle/recordings.py) (`freestyle-recordings.sqlite`, `freestyle-inference.sqlite`) and gateway `operations.jsonl` → trial review, Motion Library export and `episodes.py` | Only active multi-tick motion commands (`motion_plan`, non-update motion `intent`, setter `calibration`) capture `imu`/`servo_feedback`/`status` telemetry until terminal (`done`, `nak`, `cancelled`, `calibration_status`), disconnect or `stop`/`mode`/`state`; `episodes.py` projects compact recent-episode summaries across these stores without copying them |
| Coordinator work and terminal results | [Queue manager](../../packages/core/src/queue/unified-queue-manager.ts) / [persister](../../packages/core/src/queue/queue-persister.ts) → executor and [durable receipt ingestion](../../packages/core/src/durable-execution/work-results.ts) | A terminal worker releases execution capacity. A durable result remains until its execution owner has committed the correlated receipt and acknowledges delivery; remaining terminal history follows the existing queue history policy |
| Goals, checkpoints, effects and evidence references | [Execution store](../../packages/core/src/durable-execution/store.ts), profile `state/sessions/executions.sqlite` → graph resume, [execution context](../../packages/core/src/durable-execution/execution-context-helpers.ts), [Desire operational context](../../packages/core/src/agency/operational-context.ts) and `state/robot-status.json` | Pending delivery, unresolved effects and live writers prevent retirement. [Checkpointer](../../packages/core/src/durable-execution/checkpointer.ts) retention removes eligible terminal history and then unreferenced observations/blobs; [recovery](../../packages/core/src/durable-execution/recovery.ts) supplies unfinished-work exclusions. Read-time context projection strips image `dataUrl` bytes, raw `selectedRobot.status` 50 Hz telemetry and nested `feedback.data.observation` duplicates, diffs object arrays (`spatialCuriosity.sectors`) by element, and projects Desire evidence semantically without numeric count truncation—omitting internal loop wakeups, duplicate command-delivery wrappers, transient display-token chrome, continuous active-task steering ticks (`movementUpdate` / `update:*`), internal camera frame-capture (`captureImage`) and step-loop vision-read/lease-cleanup plumbing, raw numeric embedding float vectors, duplicate per-execution gateway/perception state blobs, empty silent `embodied_tool_dispatch` checkpoints, and null-decision sensor-wait `embodied_tool_wait` checkpoints (`taskDecision == null` without terminal objective commit) while retaining every genuine semantic execution, decision, spoken utterance, and terminal receipt intact without mutating stored receipts |
| Conversation, persona, desires and persistent experience | [Buffer admission](../../packages/core/src/buffers/buffer-admission.ts) (`state/conversation-buffer-{conversation,inner,robot}.json`), [memory](../../packages/core/src/memory/memory.ts), [Agency storage](../../packages/core/src/agency/storage.ts) (`state/agency/`) and profile owners → selected context, Desire review and learning | Domain retention is independent of worker completion. Execution cleanup does not erase conversation, desires or learned facts; attribution, deduplication (including `verifiedActionHistory` over the robot buffer and `analyzedInputTokens` pruning of already-reviewed executions in Desire Generator) belong to these owners |
| Training examples, model artifacts and CAD | Existing Core/Brain training owners (including [`environment-training-bank.ts`](../../packages/core/src/training/environment-training-bank.ts) decision banks), Freestyle dataset/deployment owners and Ainekio hardware owners → evaluation, serving, rollback or manufacturing | A completed training job does not make its dataset, active weights or rollback artifact an orphan. Verify references and intended retention at that owner before removal |

Missing release behavior must be repaired at its producing owner and verified
through normal consumption rather than compensated for with a separate cleanup
sweep.

Autonomy, Desire, reflection and sleep initiate work through the Coordinator and
graph owners. Active Operator runs the `5 Hz` (`200 ms`) `15.05M`-parameter
`SubconsciousCore` neural governor ([`packages/core/src/subconscious-governor/`](../../packages/core/src/subconscious-governor/),
`out/subconscious-governor/active/subconscious_core_v1.*`, and
[`packages/core/src/environment-interface/parallel-reflex.ts`](../../packages/core/src/environment-interface/parallel-reflex.ts))
and triggers the 9-node zero-LLM
[`robot-autonomy-controller-mode.json`](../../etc/cognitive-graphs/robot-autonomy-controller-mode.json)
(`usesLLM: false`) per the [Robot Bible](ROBOT_BIBLE.md#mandatory-agent-brief); Desire owns
reviewed multi-step plans, and Active Task executes body programs.

### Sleep Workflow causal stage order

[`packages/core/src/queue/sleep-workflow.ts`](../../packages/core/src/queue/sleep-workflow.ts)
executes **ten stages** in strict causal order:
`1. organize-memory` → `2. review-persona` (Psychotherapist LLM, `userInputOnly: false`, emitting `therapy_session` syntheses) → `3. curate-memory` → `4. curate-environment-decisions` → `5. train-personalization` (`Qwen4-35B-A3B` 4-bit QLoRA → `F16` GGUF Persona LoRA, requiring `minimumTrainableSamples >= 1500`, `candidateLoss <= baselineLoss`, and non-empty `behavioralCases` before Stage-3 graduation flips `globalSettings.includePersonaSummary: false`, with `Qwen3.5-9B` supported on single-GPU fallback hosts) → `6. train-tool-loop` → `7. train-coding-lora` → `8. run-desire-agent` → `9. dream` → `10. rebuild-index`.

[Models and learning](MODELS_AND_LEARNING.md#staged-persona-lora-and-sleep-evolution)
is the authoritative owner for the 10-stage Sleep contract, curation weights,
`ReST^EM` hygiene gates, and three-LoRA (`Persona`, `tool-loop`, `coder`)
request-local co-loading on `Qwen4-35B-A3B`. Staged Persona routing, Inner
Dialogue two-tier continuity, and context reuse across Active Operator and
Environment Mode follow the
[Active Operator and Subconscious Governor contract](COMPANION_BEHAVIOR.md#active-operator-and-subconscious-governor-contract)
and [Full Auto contract](COMPANION_BEHAVIOR.md#full-auto-continuity--owner-contract).

## Intended boundaries and remaining distribution work

P4 owns local physical execution; Body Control owns the selected body and learned
motion execution; Ainekio OS owns cognition and durable objectives. Model-backed
behavior selection remains with the relevant models, while transport and UI
layers report observations and outcomes.

One Environment Bridge owns the gateway connection over native `ws://` / `wss://`
WebSockets authenticated with the 256-bit Bearer adapter token. It automatically
prioritizes local loopback (`ws://127.0.0.1:8790/environment`), then LAN mDNS
(`_ainekio._tcp`) and any additional private/WireGuard (`ws://`) or public
(`wss://`) endpoints saved in gitignored host-local overrides via
[`bridge-connection-config.ts`](../../packages/core/src/environment-interface/bridge-connection-config.ts),
maintaining a single Body Control action stream without subprocess tunnel wrappers
or manual mode lockouts. An authenticated host remains usable without a physical
robot (including for host computer speech). A host advertising an active robot
takes precedence over a host without one, and the bridge follows whichever
active robot Body Control reports. WireGuard (`wg-robot`) remains an OS-managed
interface treated as standard private IP space (`10.0.0.0/8`).

Authenticated Body Control availability, physical robot availability, and Core
stream readiness are reported separately. Agent Monitor exposes Environment
Bridge connection and transcription diagnostics; Chat does not display a
persistent disconnected-robot banner. A firmware listening indicator proves
capture, not delivery. Admitted work retains correlated receipts across
reconnect without replaying physical actions, and new unsolicited input requires
a connected recipient. Explicit Body Control / Simulator mute
(`bridge.enabled === false`) holds Active Operator in `dormant` (`Paused by Body
Control`) without triggering offline `desire-agent` downtime synthesis and drops
inbound observation cognition runs until unmuted.

Host `systemd --user` supervision ([`etc/systemd/metahuman.service`](../../etc/systemd/metahuman.service)
installed via `./start.sh --install-service`), remote `systemctl --user -H`
lifecycle control, zero-cert laptop Secure-Context SSH port forwarding
([`bin/remote-laptop-tunnel.sh`](../../bin/remote-laptop-tunnel.sh)), and LAN HTTPS
reverse-proxy setups are documented in
[`STARTUP.md`](../../STARTUP.md#remote-laptop-and-systemd-operations).

Cross-installation migration of active goals, replicated durable state, and
control handoff remain design proposals in
[DISTRIBUTED_ROBOT_FOUNDATION.md](https://github.com/Greg-Aster/Ainekio-bot/blob/dev/docs/DISTRIBUTED_ROBOT_FOUNDATION.md).
See [Maintained Surface](../technical/MAINTAINED_SURFACE.md) for runtime
constraints, [Refactor Blueprint](../technical/REFACTOR_BLUEPRINT.md) for the
repair method, and [qualification](QUALIFICATION.md) for acceptance checks.
