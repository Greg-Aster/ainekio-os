# Models and learning

[Roles and providers](#roles-backends-and-delegated-computer-work) · [Learning](#learning-and-personalization) · [Learned persona](#intended-model-specialization-and-learned-persona) · [Training by mode](#conversational-training-by-cognitive-mode)

[Start with the robot design core](ROBOT_BIBLE.md). Read this for role separation, model selection, learning and persona-review intent.

[Model roles](../../packages/core/src/model-roles.ts) own category definitions;
[specialist training](../../brain/training/environment-action-selector/README.md)
and existing Core training owners retain their executable contracts.

This page states the maintained capability contract. It does not report current
service state, selected weights or installed firmware. Use the linked owners for
configuration and [qualification](QUALIFICATION.md) for proof of behavior.
Dated deployments, comparisons and incidents are retained in the
reference history (retained locally).
A historical success or failure is evidence under its recorded conditions;
refresh those conditions before treating it as the present state.

## Models and learning

### Roles, backends, and delegated computer work

- **Role catalog and assignments:** Category names, IDs and descriptions live in [`packages/core/src/model-roles.ts`](../../packages/core/src/model-roles.ts). Graph nodes select the category they need; the status widget assigns concrete deployments and optional LoRA adapters per profile and cognitive mode through Model Registry/Router. Multiple adapter assignments share one base deployment. `orchestrator` is the single program-wide input-routing category (preserving each mode's Intent assignment, including the trained Environment specialist).
- **Server Status `Local` placement invariant:** Selecting **Local** in [`ServerStatus.svelte`](../../apps/site/src/components/ServerStatus.svelte) must assign exclusively local deployments across `defaults` and all four cognitive modes (`dual`, `agent`, `emulation`, `environment`), disable `bigBrotherMode` in `etc/operator.json`, and stop any active Big Brother session. Under `Local` on `llama.cpp`, `environment` and `agent` route `orchestrator` to the latest registered `environment-0.8b-base` `triage` specialist LoRA (falling back to `intent`, preferring `promptDistilled: true`) and `environmentActionSelector` to the latest `task` specialist LoRA; `environment` routes embodied loop roles (`persona`, `planner`, `autonomy`, `environmentVision`) to the latest registered `qwen3.5:9b` `tool-loop` specialist LoRA when present (`model-router` applies `specialist: "tool-loop"` adapter scale strictly when native `tools` are supplied and sets `scale: 0` on non-tool JSON/prose calls sharing the resident `qwen3.5:9b` worker; falling back to the `qwen3.5:9b` base without hardcoded adapter hashes); `lightweight` routes to the shared unadapted `qwen3.5:9b` base deployment (`enableThinking: false`, `lora: []`, `topK: 40`) while `llama-cpp.environment-0.8b-base` retains explicit non-greedy `topK: 40` when selected directly; `embedder` routes to the CPU `qwen3-embedding-0.6b` deployment; and remaining general roles across modes route to the local `qwen3.5:9b` base without hardcoded adapter hashes. The `Local` preset indicator highlights only when every assigned role is local and Big Brother is disabled across all modes; when `Default Backend` is `llama.cpp` (`Local`) and Big Brother is disabled, role dropdowns list only local models (plus any explicitly assigned model).
- **Role boundaries:** Complex planning (`planner`), concrete task selection (`environmentActionSelector`), visual planning (`environmentVision`), independent review (`psychotherapist`), autonomous assessment (`autonomy`), fast event reactions (`lightweight`), and conversational expression (`persona`) remain distinct responsibilities. Selecting Persona does not automatically inject the full persona prompt, and selecting Psychotherapist for Desire review does not grant Desire Agent persona-editing authority. Image input stays on the selected category and provider rather than silently falling back to `orchestrator`.
- **Shared llama.cpp residency:** App startup can start this computer's shared `llama-cpp.service` via `bin/llama-cpp-services` without loading weights into memory. Co-located MetaHuman and Freestyle clients share that service (0.8B specialists share one base deployment and select LoRAs per request; 9B deployments select request-local LoRAs per role; Q6A uses its own service when hosting Body Control inference; Embedder demand-loads on CPU per its preset). Inference requests demand-load the assigned deployment and adapter; native llama.cpp unloads idle weights per preset policy. Health checks and opening the model inventory do not load or retain weights, and stopping MetaHuman or Body Control leaves `llama-cpp.service` running. See [shared llama.cpp hosting](SYSTEM_ARCHITECTURE.md#shared-llamacpp-hosting).
- **Big Brother and Codex calls:** Big Brother ([`docs/technical/BIG_BROTHER.md`](../technical/BIG_BROTHER.md)) is both a selectable role deployment and a terminal/tool provider for delegated computer work or diagnostics. Ordinary Codex-backed model calls preserve graph message roles, image positions, and the graph's system instructions without injecting repository coding rules, Codex personal memories or skills; diagnostic and delegated computer-work sessions keep their agent context.
- **Reasoning configuration:** Supported model-calling nodes expose a Reasoning checkbox mapped through Model Router. Full Autonomy assessments request high reasoning via the connected mode input; Semi assessments and ordinary operational calls request none unless explicitly overridden on the node.

### Learning and personalization

The learning loop is **original inputs and outputs + separately attributed outcomes → review/curation and corrections → training data → fitting → independent evaluation → authorized activation → observed behavior**. Saving an example, completing a training run, and activating an evaluated artifact are separate steps.

### Intended model specialization and learned persona

- **Continuous System-1 Subconscious Neural Governor (`SubconsciousCore`):** Autonomous drive modulation, non-blocking mid-task social reflexes, live objective steering/parking/resuming, cue-triggered desire recall, and System-2 escalation are governed by [`SubconsciousCore`](../../packages/core/src/subconscious-governor/) ([`brain/training/subconscious-governor/`](../../brain/training/subconscious-governor/), active bundle in `out/subconscious-governor/active/subconscious_core_v1.{onnx,weights.bin,manifest.json}`), a `15.05M`-parameter Hybrid Set-Cross-Attention + Continuous-Time Selective State-Space + Top-2 Sparse MoE neural policy running at `5 Hz` (`200 ms` + immediate perception wakeups) on CPU alongside `qwen3-embedding-0.6b` (`1024`-d) cached semantic projections while reserving `Qwen3.5-9B` for deliberative System-2 dialogue, VQA, and multi-step planning.
- **Specialist adapters:** Local operation uses trained specialists for Intent and Task decisions alongside larger models for conversation and complex planning. The Environment training evidence reader supplies the original admitted request, ordered execution evidence, current objective state and saved decision identities (using lossless initial-observation/change records with image timestamps) to the Curator workflow. Retraining uses the selected adapter's recorded base and native checkpoint stage through the existing trainer; activation requires independent evaluation and owner approval.
- **Learned persona direction:** Prompt-based persona injection is a bootstrap mechanism. As reviewed Environment conversations accumulate, the personalization pipeline is intended to train and evaluate Ainekio's identity and expression in conversational model weights or a LoRA so the full persona description no longer needs to be injected into every conversational call (while task instructions, memories and robot status remain supplied per operation).

### Conversational training by cognitive mode

The cognitive mode recorded when a conversation occurred determines whose reply personalization learns:

| Recorded cognitive mode | Reply to learn | Purpose |
| --- | --- | --- |
| Dual Consciousness | Greg's human reply | Learn the human's expression and response patterns from their own contributions. |
| Environment | Ainekio's assistant reply | Improve the robot companion's conversational responses from its reviewed interactions. |

- **Provenance and pairing:** Saved conversational records and background-generated memories preserve their originating cognitive mode at work admission, actual speaker/role, and the explicit link between a user message and each asynchronous reply (including separate review acknowledgments). Curation and dataset builders use the exact reviewed request/reply pair and recorded mode rather than reinterpreting earlier records from the currently selected UI mode. Agent and Emulation modes do not infer a training policy from these two mappings.
- **Persona-review subject:** Psychotherapist develops Ainekio's own personality while keeping facts about Greg as separately attributed memories; learning a reply style for a mode never relabels the human's circumstances as the companion's identity.

Sources: [specialist training](../../brain/training/environment-action-selector/README.md), [training configuration](../../packages/core/src/training-config.ts), [training dataset owner](../../packages/core/src/training-dataset.ts), [model router](../../packages/core/src/model-router.ts), [backend owner](../../packages/core/src/llm-backend.ts).
