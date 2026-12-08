# Companion behavior and lifecycle

[Companion guidelines](#companion-design-guidelines) · [Modes and sleep](#modes-and-lifecycle) · [Memory and persona](#memory-persona-and-inner-dialogue) · [Goals and autonomy](#goals-desires-and-autonomy) · [Interaction flow](#workflows-and-interaction-examples)

[Start with the robot design core](ROBOT_BIBLE.md). Read the relevant subsection for modes, memory, identity, goals, autonomy or interaction flow.

The existing Core, agent and graph owners implement these behaviors;
[Maintained Surface](../technical/MAINTAINED_SURFACE.md#critical-runtime-ownership-boundaries)
owns their detailed execution boundaries.

This page states the maintained capability contract. It does not report current
service state, selected weights or installed firmware. Use the linked owners for
configuration and [qualification](QUALIFICATION.md) for proof of behavior.
Dated deployments, comparisons and incidents are retained in the
reference history (retained locally).
A historical success or failure is evidence under its recorded conditions;
refresh those conditions before treating it as the present state.

## Companion design guidelines

The [design core](ROBOT_BIBLE.md#purpose) defines Ainekio as a companion, friend,
familiar and assistant. These guidelines describe the qualities that make those
roles observable in everyday life. Conversation, shared exploration, play,
practical assistance and a continuing familiar presence can all have value.
Evaluate the developing interaction and relationship as well as individual tasks.

These are product design and review criteria, synthesized from the research below.
They are not a validated universal standard, a runtime prompt or an activity
script. The models retain interpretation, personality expression, context
selection and behavior choices through the existing workflows and owners.

| Principle | Design expectation | Observable evidence |
| --- | --- | --- |
| Responsiveness | Current human input and relevant events can meaningfully influence the next contribution. Interaction uses the supplied evidence and acknowledges uncertainty. | A correction, answer or changed situation affects what follows; the exchange develops rather than repeating a generic contribution. |
| Shared context | The companion can participate in the situation shared with the person, drawing on selected observations, conversation and memories with their source and time. | It can discuss a shared object or project using relevant evidence, distinguish what it observed from what it inferred, and use the person's explanation. |
| Continuity | Persistent identity and shared experience support familiarity across encounters. Remembering is useful when retrieved experience appropriately informs later behavior. | An earlier topic, preference or unfinished pursuit can be resumed with accurate attribution; a correction remains useful in a later encounter. |
| Initiative | Within the selected autonomy mode, the companion can originate and pursue model-chosen interests, questions, play or assistance through its available capabilities. | It contributes a relevant pursuit without a person supplying every next step, and subsequent choices reflect actual progress or outcomes. |
| Reciprocity | Both person and companion can contribute direction. Responses and feedback influence how an exchange or shared activity develops. | Turn-taking, elaboration, questions and changes of direction form a connected interaction; the person can steer, correct or end the activity through the existing controls. |
| Coherence | Speech, expression, action, identity and remembered experience support a consistent account of what is happening and what the companion can do. | Its statements agree with observed actions and known capabilities; attempted work, completed execution and achieved outcomes remain distinguishable. |
| Personal fit | Participation develops around the individual person's preferences, attention and situation while preserving the companion's identity and model-selected choices. | Across encounters, timing and contributions become more appropriate for the person; the person reports feeling understood, enjoying the interaction or receiving worthwhile support. |

These principles apply through the existing mode contracts. Reactive behavior
remains responsive to admitted inputs and events; Semi and Full retain their
defined initiative. Outward companion speech—talking, greeting, commenting, and
muttering aloud (`speak_aloud` and conversational replies)—is natural and common
through `Conversation TTS Output` (`tts-out`, `defaultMode: "conversation"`),
while spoken internal thoughts use a separate visible `Speak Thoughts Aloud (Dev)
TTS Output` node (`tts-thinking-out`, `defaultMode: "inner"`) wired from
`Inner Dialogue Buffer` during development so the owner hears the companion's
reasoning and can turn it off for production simply by disconnecting or removing
that node in the workflow editor. Full Auto's activity requirement and approved
scheduling remain as defined in the
[Full Auto contract](#full-auto-continuity--owner-contract).

Examples illustrate acceptance rather than prescribe behavior. While the person
works on a project, the companion might relate an observation to an earlier
conversation, ask a relevant question, and use the answer in a later contribution.
Another appropriate interaction could develop through play or shared exploration.
The evidence is the connected exchange and its value to the person. No particular
line, gesture, emotion, fixed task rotation or frequency of interruption follows
from these examples. Assess the relevant qualities through
[everyday companion evaluation](QUALIFICATION.md#everyday-companion-evaluation).

### Research basis and limits

| Reference | Contribution to these guidelines | Evidence boundary |
| --- | --- | --- |
| Kerstin Dautenhahn, [Socially intelligent robots: dimensions of human–robot interaction](https://pmc.ncbi.nlm.nih.gov/articles/PMC2346526/) (2007) | Personalized domestic companions combine useful capabilities, socially appropriate conduct, consistency and adaptation over repeated encounters; the paper discusses household "robotiquette." | An HRI design reference and account of companion research, rather than a complete recipe or qualification of Ainekio. |
| Timothy Bickmore and Rosalind Picard, [Establishing and maintaining long-term human-computer relationships](https://doi.org/10.1145/1067860.1067867) (2005; [authors' summary and preprint](https://www.media.mit.edu/publications/establishing-and-maintaining-long-term-human-computer-relationships/)) | Relational agents support relationship development across interactions. In a month-long study with 101 participants, the relational agent received better relationship evaluations than a task-oriented comparison. | A screen-based exercise agent and a bounded study; this does not establish lifelong relationships or physical robot performance. |
| Cynthia Breazeal, [Toward sociable robots](https://www.sciencedirect.com/science/article/pii/S0921889002003731) (2003) | Sociable robotics treats embodied social exchange as a design concern; Kismet's vocal turn-taking provides a concrete case. | Evidence about particular social interaction mechanisms, rather than proof of a complete companion architecture. |
| Eric Horvitz, [Principles of mixed-initiative user interfaces](https://www.microsoft.com/en-us/research/publication/principles-mixed-initiative-user-interfaces/) (1999) | Initiative considers human attention, uncertain intentions, the value of contributions and opportunities for direct steering and correction. | An interface design framework. Its application here is a design interpretation, not a replacement for the approved autonomy contracts. |
| Richard Ryan and Edward Deci, [Self-determination theory and the facilitation of intrinsic motivation, social development, and well-being](https://selfdeterminationtheory.org/SDT/documents/2000_RyanDeci_SDT.pdf) (2000) | Human autonomy, competence and relatedness offer questions for personal fit: can the person steer the exchange, receive useful support and feel understood or connected? | A theory of human motivation. Applying it to companion evaluation is our synthesis; it does not establish psychological needs or subjective experience in the robot. |

Apply these criteria through the existing context, memory, decision, execution
and delivery owners in the [software architecture](SYSTEM_ARCHITECTURE.md).
Future implementation follows the repository's change-authorization rules and
qualification paths. Source, software tests, model decisions and observed
companionship retain their separate [evidence levels](QUALIFICATION.md#evidence-levels).

## Modes and lifecycle

Three separate controls govern operation:

| Control | Choices / function | Distinction |
| --- | --- | --- |
| Ainekio OS cognitive mode | Dual Consciousness, Agent, Emulation, Environment | Selects the kind of cognitive operation and its associated policies/graphs |
| Robot autonomy mode | Reactive, Semi, Full | Selects how new embodied work is initiated and continued |
| Lifecycle | Ainekio OS Sleep Workflow; body Idle/Doze/sleep states | Cognitive maintenance and physical power/peripheral states are separate |

[The cognitive-mode source](../../packages/core/src/cognitive-mode.ts) defines Dual for deep identity/memory-oriented operation, Agent for command/task assistance, Emulation for use of an existing persona with read-only defaults, and Environment for embodied interaction. Environment Mode is the robot workflow covered throughout this reference. Cognitive mode also determines whose conversational replies personalization learns; see [Conversational training by cognitive mode](MODELS_AND_LEARNING.md#conversational-training-by-cognitive-mode).

### Robot autonomy modes — owner-defined behavior

These are the robot's three autonomy modes within the embodied system. Body power states and the Sleep Workflow are separate features.

| Mode | Intended function | End-to-end acceptance |
| --- | --- | --- |
| Reactive | Respond to user input and immediate physical events (`wake`, `tipped`, `rapid_movement`, `servo_stall`); never initiate self-directed activities. Switching into `Reactive` immediately cancels active autonomous executions and stops their in-flight autonomous movement. | Human input and configured boot/wake, tipping, rapid-movement and motor-stall events reach their existing response owners with continuity and accurate outcomes; entering `Reactive` terminates active autonomy-origin durable executions and sends `environment.cancel` / `gateway.estop` for any in-flight autonomous motion. |
| Semi-autonomous | Reactive interaction plus continuous neural salience integration (scaled by `semiAssessmentMinutes`, default `5` minutes) routed through [`robot-autonomy-controller-mode.json`](../../etc/cognitive-graphs/robot-autonomy-controller-mode.json). Operations start at `0%` on boot (connecting the body never launches immediate movement), accumulate and decay continuously in `[0, 100]` from live sensor, conversational, and internal state, trigger **only** when reaching `100%` (`selectActivatedOperations`), and reset the triggered bar to `0%`. | Both ongoing interaction and inactivity inform continuous salience evolution. Context produces relevant, varied activity without independent per-task timers, pre-dispatch LLM polling, or a permanently filled task queue. |
| Fully autonomous | Continuous subconscious neural governance ([golden rule](ROBOT_BIBLE.md#mandatory-agent-brief)) ingesting all live sensor, identity, conversation, persona/mood, goal, desire, inner-thought, and queue streams to drive both **parallel non-blocking modulations** (acknowledging people, shifting expression/gaze, cue-recalling desires, steering or parking/resuming objectives mid-motion) and **deliberative companion workflows** (`environment-mode.json`, `reflector`, `curiosity`, `dreamer`, `train-of-thought`, `desire-agent`, `mood`, `sleep`) without pegging the GPU. | The companion perceives, adapts, and originates connected inner and embodied activity continuously — acknowledging a recognized person while continuing a search, recalling desires from environmental cues, and carrying dreams/reflections into desires, mood, and action without stopping after one task or going blind while moving. |

The LLM owns high-level choices with unrestricted companion self-direction: talking, muttering aloud, wandering when bored or curious, stretching or gesturing via Freestyle, inspecting objects, reflecting, daydreaming, or running Sleep are all valid companion choices when initiated with intent and evaluated step-by-step. Implementing Full autonomy means making the decision, execution, evidence, memory and review paths work together—not adding a fixed task rotation, keyword behaviors, mandatory activity quotas or an imposed personality. Reactive retains physical-event reactions (`wake`, `tipped`, `rapid_movement`, `servo_stall`) through the existing body-event owners while excluding self-directed activities and cancelling active autonomous work upon mode entry.

**Mode-exit, shutdown, and transient-disconnect lifecycle:**
- **Transitioning to `Reactive`:** [`ModeController.applyMode('reactive')`](../../packages/core/src/active-operator/mode-controller.ts) terminates running/waiting autonomy-origin durable executions in `ExecutionStore`, invokes `reconcileTerminatedExecutionWork`, and cancels active autonomy-correlated `environment_command` work through the canonical `pendingEnvironmentCancellations` → `environment.cancel` → `gateway.estop` path.
- **Graceful MetaHuman shutdown vs. short network drops:** Transient Environment Bridge network blips (`< 8 s`) preserve in-flight actions and reconnect without replaying work. On graceful MetaHuman `SIGINT`/`SIGTERM` shutdown, [`brain/agents/environment-bridge/core.ts`](../../brain/agents/environment-bridge/core.ts) sends explicit `environment.cancel` for active leased continuous movement before closing the WebSocket; if the bridge remains disconnected past the `8.0 s` reconnect grace window while an open-ended `steps: 0` (`continuous: true`) `locomotionGoal` walk is active, Body Control gracefully `estop`s that orphaned walk and records its terminal outcome.

### Sleep, wake, and maintenance

Ainekio OS's [Sleep Workflow](../../packages/core/src/queue/sleep-workflow.ts) sequences Organizer → memory Curator → Environment decision-review proposals → eligible personalization training → Desire Agent → Dreamer → persona review → memory-index refresh. The Environment Training Curator uses its existing agent and proposal store for recorded Environment decisions (controlled by its Agent Catalog enable switch); proposals retain separate human review and specialist training without fitting or activating models or reviewing Freestyle motions during Sleep. User activity ends the remaining sleep chain through its lifecycle owner, coordinated with awake automation and robot operator scheduling.

Sleep organizes experience, supports reviewed learning and persona development, and produces internal material for later cognition. It is separate from body low-power states, and a body boot/wake event does not imply an Ainekio OS sleep session occurred.

## Memory, persona, and inner dialogue

The companion's continuity comes from distinct state owners rather than a language model automatically remembering every earlier request:

| Information | Purpose | What it is not |
| --- | --- | --- |
| Persona (dynamic `Qwen3.5-9B` LoRA + stored facets) | Persistent identity, voice, values and standing goals served via a request-local GGUF LoRA adapter on `Qwen3.5-9B` (`persona` / `autonomy` roles in profile `etc/models.json`, `includePersonaSummary: false`), avoiding prompt stuffing while keeping base `Qwen3.5-9B` shared across roles | Evidence that an imagined event physically occurred |
| Inner Dialogue (`inner`) | Window into the companion's mind recorded by `Inner Dialogue Buffer` (`inner_dialogue_buffer`): internal reasoning (`thinking`), autonomous intentions, reflections, dreams and daydreams, fed back into `environment-mode.json` (`includeInnerDialogue: true`) for continuity of thought | Outward user-facing speech unless routed through a visible `TTS Output` node |
| Recent buffers | Attributed conversation, internal activity, system and robot events available to later context assembly | An instruction to load every item into every call |
| Persistent memory | Saved experiences and records available beyond recent buffers | Proof that a record was indexed, retrieved, or used |
| Robot Status | Projection of selected-body condition, current task, action outcomes, and dated observations | A separate goal executor or an independent replacement for receipts |
| Durable execution | Original objective, corrections, selected work, progress, results and continuation state | A second persona or general conversational memory |
| Model weights / LoRAs | Learned behavior, persona identity and tendencies following training | Live storage of the current conversation |
| Inference context / cache | Input and working state for generation, with backend-dependent reuse | The authoritative persistent memory store |

The interface can merge feeds visually while their records retain separate speaker, source, type, identity and time (originating turn time, acquisition time and receipt time can differ). Semantic memory search includes both the person's messages and Ainekio's saved replies (`indexContentMode: all`), with speaker attribution attached so a retrieved assistant statement establishes what was said rather than whether its factual claims were true. Retrieval eligibility is separate from mode-aware training and Curator policies in [Models and learning](MODELS_AND_LEARNING.md#models-and-learning). Memory selection supports relevance or newest ordering, explicit time ranges and latest-sleep-cycle scope through the memory owner; the current input record is excluded from its own recall by saved identity while earlier records remain eligible.

Robot Status uses the [live projection owner](../../packages/core/src/robot-status-live.ts) to expose current execution and command evidence to the interface and workflow context. It preserves motion parameters (`continuous`, `units`, `durationMs`), command work state/start time, correlated receipts, overall objective criteria, and behavior-step criteria (plain actions have no behavior-step criteria). It also separates the current running/waiting task from `parkedGoals` (unfinished idle objectives retaining their identity, source, decision and timestamps). Each saved summary, environment description, user-context field and uncertainty list retains optional `situationEvidence` (producer recording time, source timestamps and frame references); receipt updates do not renew retained prose. Robot Status admits no actions and creates no independent goal store.

Reflection, Dreamer/Daydreamer, Unified Curiosity, Train of Thought and Mood Review provide internal activities:
- **Dreams and daydreams** ([`dreamer-mode.json`](../../etc/cognitive-graphs/dreamer-mode.json), parameterized `mode: 'dream' | 'daydream'`) are generated surreal or imaginative stories derived from remembered events, saved and recalled with dream attribution rather than treated as physical events.
- **Reflection** ([`reflector-mode.json`](../../etc/cognitive-graphs/reflector-mode.json)) examines supplied experience; **associative thought** ([`train-of-thought.json`](../../etc/cognitive-graphs/train-of-thought.json)) continues from a persisted seed.
- **Unified Curiosity** ([`curiosity-mode.json`](../../etc/cognitive-graphs/curiosity-mode.json), parameterized `outward` / `inner` / `research`) carries the original delegated purpose into both question and answer stages and presents selected memories with their recorded identity, time, type and speaker/source/mode.
- **Visible two-node `TTS Output` maintainability:** Every speaking workflow admits audio solely through visible `TTS Output` (`nodeType: "tts"`) nodes. In [`environment-mode.json`](../../etc/cognitive-graphs/environment-mode.json), `Conversation TTS Output` (`tts-out`, `defaultMode: "conversation"`) handles natural outward companion dialogue and muttering aloud, while `Speak Thoughts Aloud (Dev) TTS Output` (`tts-thinking-out`, `defaultMode: "inner"`) is wired from `Inner Dialogue Buffer` during development so the owner hears internal thoughts and can disable spoken internal reasoning in production solely by disconnecting or removing that node in the workflow editor. Workflow-connected TTS settles independently of finite agent completion.

References: [buffer owner](../../packages/core/src/conversation-buffer.ts), [memory owner](../../packages/core/src/memory.ts), [Robot Status](../../packages/core/src/robot-status.ts), [Unified Curiosity graph](../../etc/cognitive-graphs/curiosity-mode.json), [Dreamer/Daydreamer graph](../../etc/cognitive-graphs/dreamer-mode.json), [Reflector graph](../../etc/cognitive-graphs/reflector-mode.json), [Train of Thought](../../etc/cognitive-graphs/train-of-thought.json), [persona learning](../../packages/core/src/persona-learning.ts).

## Goals, desires, and autonomy

| Concept | Horizon & scope | Meaning and existing responsibility |
| --- | --- | --- |
| Persona goal | Weeks to months (identity-wide) | A longer-term developmental, relational or aspirational direction represented in `core.json`; guides the companion without becoming an automatically running command |
| Agency desire | Days to weeks (cross-session life themes) | A long-horizon outcome represented in Agency (e.g., helping an owner feel less lonely, researching a computer upgrade, improving a pet's routine), grown or faded gradually from attributed recurring themes across conversations, memories, reflections and dreams through planning, review, approval, execution and outcome review |
| Short-term embodied goal / execution objective | Seconds to minutes (current environment) | An immediate model-chosen pursuit in the active physical or simulated space (e.g., noticing boxes and inspecting them, exploring an open sector, stretching/playing, or asking the owner a question), retained by `ForegroundMindState` and durable execution (`ExecutionObjective`) and naturally retired or adapted when the environment changes |
| Program / action | Sub-second to seconds | Selected physical or conversational work toward the current objective; a receipt describes execution, not necessarily fulfillment |
| Terminal objective commitment (`complete_or_park_objective`) | Per embodied episode | Sole terminal task-lifecycle commit inside [`environment-mode.json`](../../etc/cognitive-graphs/environment-mode.json) (`completed`, `parked`, `failed`, `await_user`), replacing retired standalone Goal Review |
| Agency outcome review | Per approved desire plan step/cycle | Review of Agency-owned plans and steps through their own lifecycle |

**Persona goals vs. long-horizon Agency desires vs. short-term embodied goals:**
- **Learned model judgment, zero hardcoded behavior:** Neural networks, LoRAs, and language models decide what short-term curiosities to pursue, when to talk with the owner, when a changed environment makes an old room goal moot, when to rest watchfully, and how long-horizon desires strengthen or fade. Code supplies honest attribution (distinguishing human/experiential evidence from self-generated autonomous outputs and tracking active `(sessionId, robotId)` / environment context) without imposing hardcoded behavioral gates, timers, or delta clamps.
- **Psychotherapist** (internally `psychoanalyzer`, using the `psychotherapist` role) is the sole autonomous editor of persona and standing persona goals through the persona-learning owner. Human statements remain attributed to the speaker and do not automatically become Ainekio's traits.
- **Desire Agent** is the public controller for multi-day/week Agency work (invocable manually, by Sleep, or by Robot Autonomy) covering generation, nurturing, planning, execution, outcome review and check-in. Transient room props, single camera snapshots, or immediate embodied actions belong to **short-term embodied goals** in `Environment Mode` — never to Agency Desires. Only **approved** Agency desire plans may execute; unapproved (`nascent`, `pending`, `planning`, `reviewing`, `questioning`, `awaiting_approval`) desires are never handed to `Environment Mode` as embodied search instructions.
- **Desire nurturing** reassesses open desires against attributed human conversation, episodic memory, task, goal, curiosity, reflection and dream sources, standing persona goals, and actual capabilities. Self-generated autonomous retries and assistant utterances are never counted as external reinforcement of the robot's own desires. The model selects a target strength in `[0, 1]` with a reason and supporting evidence references for upgrades or downgrades (distinct from elapsed-time decay). At strength `0`, the Agency storage owner archives the desire (retaining history) and requests Coordinator cancellation of its remaining work; late receipts do not reopen an archived desire.
- **Short-term embodied goals and environment transitions:** When Ainekio sees something interesting in a room (such as boxes or an unexplored hallway), `SubconsciousCore` and `Environment Mode` pursue it as a short-term embodied objective. When the active body or environment changes (for example, moving from the physical attic into a virtual simulator room), live state exposes the environment transition so Ainekio recognizes the prior room objective no longer applies, lets it age out or replaces it, or talks with its owner about the new environment rather than hallucinating objects from the old room.
- Desire generation and nurturing select the `psychotherapist` model role with the per-node Reasoning checkbox off; only Full Autonomy assessments request high reasoning through the connected mode input.

**Unified Environment Mode execution (`environment-mode.json`, 17 nodes):**
- Human turns, non-fast body events (`origin: "body_event"`), and embodied autonomous intentions (`origin: "autonomy"`) all enter the unified 17-node [`environment-mode.json`](../../etc/cognitive-graphs/environment-mode.json):
  1. `Turn Input` (`environment_event_request`) admits human inputs to Conversation Buffer and memory before cognition.
  2. `Robot State` (`environment_bridge_input`) projects live capabilities, pose, detections, depth clearance, and 8-sector `SpatialCuriosity`.
  3. `Conversation History` (`conversation_history` with `includeInnerDialogue: true`) supplies bounded recent dialogue plus recent inner thoughts for continuity of thought.
  4. `Fast Triage 0.8B` (`orchestrator_llm` with `outputContract: "slim_triage"`) classifies human turns into `simple_chat`, `one_shot_action`, `embodied_reply`, or `multi_step_loop` plus `needsMemory`.
  5. `Memory Recall` (`memory_router`) performs semantic memory lookup only when `needsMemory` is true.
  6. `Loop Context Init` (`environment_context_builder`, `purpose: "tool_loop"`) runs once per activation, assembling an immutable KV-cached system prefix, bounded recent inner dialogue (`<= 320` chars per entry in `messages[1]`), the 6 native tools, `modelRole` (`persona` for human turns, `autonomy` for autonomous turns), and selective `enableThinking` (`true` only for `origin: "autonomy"` or `triageRoute: "multi_step_loop"`; `false` for `simple_chat`, `one_shot_action`, `embodied_reply`, and reactive `body_event` turns).
  7. `Fast One-Shot 0.8B` (`model_router`, role `environmentActionSelector`, `enableThinking: false`) executes direct pure physical one-shot actions (`includeResponse: false`, excluding `sendText`) without waking the 9B model (escalating via `{ delegatePlanning: true }` into the reasoning loop with `enableThinking: true` when planning is needed).
  8. `Embodied Reasoning Loop` (`model_router`, `enableThinking: false` by default and dynamically driven by `loop-context-init.enableThinking` / `tool-wait.enableThinking`, wired to `loop-context-init.modelRole` so `persona` / `autonomy` dynamically activate the `Qwen3.5-9B` Persona LoRA per request) delivers low-latency non-thinking responses for ordinary conversation (`simple_chat`) and combined motion-and-speech (`embodied_reply`) turns while enabling thinking dynamically for `multi_step_loop` planning/exploration, `autonomy`, and `delegatePlanning` escalations across iterations `1..N`.
  9. `Embodied Tool Dispatch` (`embodied_tool_dispatch`) admits the 6 native tools (`sense_environment`, `move_body`, `control_posture_or_expression`, `speak_aloud`, `delegate_operator`, `complete_or_park_objective`), emits immediate per-step outward speech (`speechText`), and forwards internal reasoning (`thinking`) and inner thoughts to `Inner Dialogue Buffer`.
  10. `Conversation TTS Output` (`tts-out`, `nodeType: "tts"`, `defaultMode: "conversation"`) speaks outward companion dialogue and natural muttering aloud immediately per step (kept connected in production).
  11. `Inner Dialogue Buffer` (`inner_dialogue_buffer`) records internal reasoning (`thinking`) and inner thoughts to the `inner` buffer.
  12. `Inner Dialogue Memory Saver` (`inner_dialogue_saver`) persists admitted inner-dialogue entries to long-term Persona Memory.
  13. `Speak Thoughts Aloud (Dev) TTS Output` (`tts-thinking-out`, `nodeType: "tts"`, `defaultMode: "inner"`) speaks internal reasoning aloud during development when wired from `Inner Dialogue Buffer` and is silenced in production by disconnecting or removing this node in the workflow editor.
  14. `Embodied Tool Wait` (`embodied_tool_wait`) awaits correlated receipts from [`robot-active-task-mode.json`](../../etc/cognitive-graphs/robot-active-task-mode.json) / Bridge via durable `waitForEvent`, drains live user steering into `role: "tool"` deltas, loops back via `data.loop: true` while `hasMoreSteps === true`, and commits terminal `ExecutionObjective` state on `complete_or_park_objective`.
  15. `Deliver Final Reply` (`workflow_call` → [`environment-conversation-mode.json`](../../etc/cognitive-graphs/environment-conversation-mode.json)) persists final replies to Conversation Buffer, memory, Body Control text stream, and Stream Writer without double-speaking.
  16. `Conversation Image Output` (`image-out`, `nodeType: "image_output"`) attaches retained camera observation frame references and exact-frame detection/depth overlays to Conversation chat replies (and can be disconnected or removed in the workflow editor to disable chat thumbnails).
  17. `Robot Status Out` (`robot_status_out`) is the single authoritative `state/robot-status.json` projection writer.
- Conversational exchanges do not require inventing a physical goal. **Objective completion vs. step completion:** `complete_or_park_objective` commits the overall execution objective (`completed`, `parked`, `failed`, `await_user`), while a visual behavior step's own `completionCriteria` inside [`robot-active-task-mode.json`](../../etc/cognitive-graphs/robot-active-task-mode.json) governs when that step requests gait Finish.

### Active Operator and Subconscious Governor contract

> **Installed 5 Hz Subconscious Neural Governor (`SubconsciousCore`, `subconscious_core_v1`):** The installed runtime ([`brain/agents/active-operator/`](../../brain/agents/active-operator/), [`packages/core/src/subconscious-governor/`](../../packages/core/src/subconscious-governor/), [`parallel-reflex.ts`](../../packages/core/src/environment-interface/parallel-reflex.ts), and [`salience-governor.node.ts`](../../packages/core/src/nodes/robot-operator/salience-governor.node.ts) in [`robot-autonomy-controller-mode.json`](../../etc/cognitive-graphs/robot-autonomy-controller-mode.json)) runs `subconscious_core_v1` (`out/subconscious-governor/active/`), a `5 Hz` (`200 ms`) `15.05M`-parameter stateful recurrent neural governor over multimodal `StateTokenSet` groups (`sceneEntities`, `bodyAndCompute`, `personaAffect`, `goalsDesiresObjectives`, `streamMemories`) and persistent `ForegroundMindState`, emitting 5 parallel heads (`parallel_reflex`, `objective_modulation`, `memory_resonance`, `drive_salience`, `cortex_escalation`) while [`environment-mode.json`](../../etc/cognitive-graphs/environment-mode.json) supplies full companion context (`messages[1].companion`) to the dynamic `Qwen3.5-9B` Persona LoRA tool loop.

The [Active Operator graph](../../etc/cognitive-graphs/robot-autonomy-controller-mode.json) ([`brain/agents/active-operator/`](../../brain/agents/active-operator/)) is shared by Semi and Full modes as the host-side autonomy governor, working in concert with [`environment-mode.json`](../../etc/cognitive-graphs/environment-mode.json) and Body Control:

- **Continuous subconscious governance (`NeuralPose` parallel for mind and behavior):**
  - **Multi-stream ingestion:** Rather than reducing the world to scalar timers, the governor contract consumes live semantic + geometric streams from Body Control (`RT-DETRv2 + OWLv2 + YuNet/SFace` person/object tracks, bearings, ranges, `MoGe-2` depth, IMU, joint/power status), attributed user speech/text, Persona identity and active mood facet, standing persona goals, active and dormant Agency desires, live execution objectives, recent conversation and inner thoughts/dreams, and compute/queue load.
  - **Semi mode:** Starts all bars at `0%` on boot or mode entry, continuously upgrades and downgrades `[0, 100]` salience scaled by `semiAssessmentMinutes` (default `5` minutes), holds during live user speech/requests, triggers **only** operations that reach `100%` (`selectActivatedOperations(updates, 'semi')`), and resets the triggered bar to `0%`.
  - **Full mode (parallel channels + learned watchful pacing):** Runs continuously at `5 Hz` lightweight CPU cost (`0%` LLM GPU burn while watching/resting), supporting **parallel non-blocking modulations** (greeting a recognized person or shifting face/gaze while continuing an active walk, noticing an environment transition, or parking and later resuming an interrupted objective) alongside **learned deliberative escalation** (`environment-mode.json` for short-term exploration, object inspection, expressive movement, or proactive conversation with the owner; plus `reflector`, `dreamer`, `curiosity`, `train-of-thought`, `desire-agent`, `mood`, and `sleep` when Expected Value of Control warrants waking System 2). Watchful `hold_subconscious` idle between bounded episodes is learned neural pacing — never a hardcoded timer, and never back-to-back 9B loops pegging the GPU.
- **Controller visibility and dispatch (`robot-autonomy-controller-mode.json`, 11 nodes, `usesLLM: false`):**
  - Loads current robot operator inputs, live environment observation, available autonomy task options, active desires, recent conversation, and recent inner dialogue into `Salience Governor` (`salience_governor`), which synthesizes grounded contextual briefs and dispatches activated work (`active_operator_dispatch`) without pre-dispatch LLM polling.
  - Controller assessments and dispatched autonomous intentions are published to `Inner Dialogue: Autonomy Intention` (`inner_dialogue_buffer`) and saved by `Memory: Autonomy Intention` (`inner_dialogue_saver`), with a visible `Thinking Aloud TTS Output (Dev)` (`tts-thinking-out`, `nodeType: "tts"`, `defaultMode: "inner"`) node on the graph canvas so spoken visibility is controlled directly in the workflow editor rather than hardcoded off in TypeScript.
  - Already-read context is handed to Environment Mode with the originating intention; source owners reuse only matching retrieval scopes and camera session evidence while human input clears unrelated autonomous context.

### Full Auto continuity — owner contract

Full Auto requires continuous, adaptive, causally connected companion life — perceiving at `5 Hz` on CPU, adjusting in real time, talking and checking in naturally with its owner, recognizing new environments, pursuing varied short-term curiosities, resting watchfully without burning GPU when a space is settled, musing, reflecting on dreams and experiences, nurturing multi-day desires over time, shifting mood when warranted, and running Sleep. Going blind to live person/object/environment changes, pegging the GPU with repetitive ungrounded searches, obsessing over an unapproved desire or a goal from a previous room, or substituting hardcoded rules, cooldown timers, or fixed task rotations are all invalid Full Auto behavior.

- **Independent execution and continuation:** Selected operations run through independent Work Coordinator admissions so their duration does not block subsequent assessments. Full can initiate new work, continue an existing execution by ID through the durable autonomy event owner (preserving original objective, autonomous authorship and prior results), or invoke a Desire lifecycle stage through Desire Agent. Delegated computer-tool work through Big Brother Terminal (`claude-code`, `codex`, or `gemini`) settles independently while speech rendering is pending.
- **Canonical activity and connection state:**
  - Activity context reads canonical execution outcomes (up to Task Receipt Limit for completed activities, plus all linked running, waiting and idle objectives), pairing each selected action ID with its correlated receipt so later speech playback cannot overwrite action evidence.
  - Core's Robot Operator body-connection reader supplies actual selected-body connectivity (`bodyConnection`) in model-visible `activationState` (a gateway connection alone is insufficient). When no robot session is connected, `environment-mode.json` remains usable for non-embodied companion activity (reasoning, memory, inner dialogue, agents, delegated computer tasks, and Sleep) while embodied body commands report disconnected status accurately.
  - Disconnected finite camera reads resolve immediately with their actual failure across Bridge teardown and Coordinator recovery without leaving stranded subscribers.
- **Inner Dialogue recording & visible TTS control:** Autonomous intentions and controller reasoning in both Semi and Full Auto modes (dispatched via `active_operator_dispatch`) are published to `Inner Dialogue Buffer` and saved by `Inner Dialogue Memory Saver` with the selected instruction, stated reason, observed context and provenance metadata (`autonomy`, `autonomy-intention`). This records the declared intention without claiming physical completion; whether those inner thoughts are spoken aloud is controlled solely by the graph's visible `TTS Output` node (`tts-thinking-out` / controller `TTS Output`) and the two-stage speaker switches.

References: [autonomy controller](../../etc/cognitive-graphs/robot-autonomy-controller-mode.json), [shared human/autonomy executor](../../etc/cognitive-graphs/environment-mode.json), [Active Operator](../../brain/agents/active-operator/), [Agency owners](../../packages/core/src/agency), [execution context projection](../../packages/core/src/durable-execution/execution-context-helpers.ts).

## Workflows and interaction examples

Connections and the existing execution owners determine scheduling. This describes responsibility and information flow in the unified 17-node [`environment-mode.json`](../../etc/cognitive-graphs/environment-mode.json), not a mandatory serial sequence:

1. Human input, non-fast body events (`origin: "body_event"`), or autonomous intentions (`origin: "autonomy"`) enter `Turn Input` (`environment_event_request`) with originating instruction and attribution.
2. Human turns run 0.8B `Fast Triage` (`slim_triage`) to classify into `simple_chat`, `one_shot_action`, `embodied_reply`, or `multi_step_loop` plus `needsMemory`, invoking `Memory Recall` only when needed.
3. `Robot State`, `Conversation History` (`includeInnerDialogue: true`), and optional recalled memories feed `Loop Context Init` (`environment_context_builder`), which builds the immutable KV-cached system prefix and selects `modelRole` (`persona` or `autonomy`).
4. Pure one-shot physical requests take the sub-second `Fast One-Shot 0.8B` (`environmentActionSelector`) lane; conversational (`simple_chat`), combined motion-and-speech (`embodied_reply`), multi-step (`multi_step_loop`), body-event, and autonomous turns run `Embodied Reasoning Loop` (`model_router` with dynamic `Qwen3.5-9B` LoRA) over the 6 native tools.
5. `Embodied Tool Dispatch` commits tool intents (delegating goal-directed locomotion and ongoing visual behaviors to [`robot-active-task-mode.json`](../../etc/cognitive-graphs/robot-active-task-mode.json)), emits immediate outward speech to `Conversation TTS Output` (`tts-out`), and publishes internal reasoning to `Inner Dialogue Buffer` (persisted to long-term Persona Memory by `Inner Dialogue Memory Saver` and wired in dev to `Speak Thoughts Aloud (Dev) TTS Output`).
6. `Embodied Tool Wait` awaits correlated receipts via durable `waitForEvent`, appends compact `role: "tool"` observation deltas, loops back while `hasMoreSteps === true`, and commits terminal objective state when the model invokes `complete_or_park_objective`.
7. When a final outward reply is present, `Deliver Final Reply` ([`environment-conversation-mode.json`](../../etc/cognitive-graphs/environment-conversation-mode.json)) persists it to Conversation Buffer, long-term memory, Body Control text stream, and Stream Writer; `Robot Status Out` writes `state/robot-status.json`.

Core distinction: **request → selected tool/action → dispatched operation → operation receipt → observed evidence → next loop step or `complete_or_park_objective`**. Receiving command completion does not by itself prove that an object was found, tracking is active, or a clearer image was obtained. Conversation inference or delivery failure remains a failure rather than an empty successful reply.

Sources: [Environment graph](../../etc/cognitive-graphs/environment-mode.json), [autonomy controller](../../etc/cognitive-graphs/robot-autonomy-controller-mode.json), [Active Task executor](../../etc/cognitive-graphs/robot-active-task-mode.json), [conversation delivery](../../etc/cognitive-graphs/environment-conversation-mode.json).

### Illustrative request paths

These examples explain intended information flow. They are not runtime prompts, forced action sequences, or claims that every case currently passes. The triage and reasoning models decide the actual response and tool calls from the supplied evidence.

| Request or trigger | Relevant path and expected evidence |
| --- | --- |
| “How are you?” | `Fast Triage` routes to `simple_chat` (with `needsMemory` only if needed). `Embodied Reasoning Loop` (`persona` 9B LoRA, `enableThinking: false`) replies directly with low latency via `Conversation TTS Output` and `Deliver Final Reply`. No body action is required. |
| “What do you see?” | The loop calls `sense_environment(inspect_frame: true)` (or `capture_photo: true` when sharing a full-resolution photo), inspects the `448×336` projected frame and ambient detections directly in `Qwen3.5-9B` multimodal vision, and speaks its observation while `Conversation Image Output` retains the full-resolution frame. A capture receipt without image evidence does not establish what was seen. |
| “Walk forward,” then “Please stop” | The first turn invokes `move_body(mode: "walk")` with measured distance/clearance protection (`MoGe-2` depth + IMU). The later turn steers or calls `move_body(mode: "stop")` through the existing execution owner. Results distinguish endpoint evidence from gait termination; Stop, detach and Finish remain distinct. |
| “Tell me what you see, a fact about cats, and bow” | The native tool loop can capture an image, call `control_posture_or_expression` (Freestyle bow), and speak/narrate with the actual observed results once returned. Independent speech and motion overlap where supported. |
| “Help me find my wallet” | `Fast Triage` routes to `multi_step_loop`, dynamically enabling `enableThinking: true` on `Embodied Reasoning Loop`. The companion uses `sense_environment(inspect_frame: true)` (plus optional `points: [{ label, point: [x, y] }]`), `move_body` (`walk` / `relative_turn` to scan open sectors, then `approach` with `target_point: [x, y]` once the wallet is seen in a frame), and `sense_environment(capture_photo: true)` for close confirmation until `complete_or_park_objective` commits `completed`, `parked`, or `await_user`. |
| Full-auto activity | `SubconsciousCore` (`subconscious_core_v1`, `15.05M` parameters) evaluates multimodal `StateTokenSet` + `ForegroundMindState` at `5 Hz` (`200 ms`) on CPU (`usesLLM: false` on `robot-operator`), queuing non-blocking parallel expressions, greetings, and live objective steering/park/resume via `parallel-reflex.ts` while escalating deliberative switches (`propose_switch`) through `robot-autonomy-controller-mode.json` (`salience_governor`, `usesLLM: false`), recording intentions in `Inner Dialogue Buffer`, and dispatching background agents, Sleep, or `environment-mode.json` (`origin: "autonomy"`, `enableThinking: true`, `messages[1].companion`). |
| “What did you dream about last night?” | `Fast Triage` sets `needsMemory: true` (or the loop calls `delegate_operator(memory_search)`), retrieving dated dream records with dream attribution rather than confusing dreams with physical events or inventing a memory. |

### Dependencies and concurrency

`Fast Triage` precedes conditional `Memory Recall`, and describing a newly captured picture depends on the returned image delta in `Embodied Tool Wait`. These are necessary data dependencies. Independent speech, motion, sensing and delegated computer work overlap through their existing owners; one shared graph is not a requirement that the entire robot perform only one activity at a time. Hardware, speaker ordering, configured inference capacity and real requested ordering still affect concurrency.

`Embodied Tool Wait` joins receipts and live user steering into ordered `role: "tool"` messages before the next `Embodied Reasoning Loop` iteration. It does not magically inject evidence into an in-flight model call. Correct result handoff and continuation are therefore part of the functional contract, not optional reporting details.

Execution recovery services outstanding work: interrupted execution, pending delivery, unfinished cancellation, and results belonging to current jobs. It does not repeatedly process completed history or dormant goals. An arriving result retains the identity of its originating execution; separate live requests can progress independently. Historical evidence and goals can remain available to selected context without entering the recovery loop. Cleanup selects records due under the existing retention policy separately. This distinction does not change the existing application-restart policy or the preservation of admitted work through a transient Body Control disconnection (`< 8 s`); entering `Reactive`, graceful MetaHuman shutdown, or exceeding the `8.0 s` disconnect grace window on an open-ended `steps: 0` walk cancels active autonomous locomotion cleanly.

Active Operator reads the Coordinator's active-item membership, not its retained receipt payloads. Receipt recovery resumes unacknowledged handoffs, including a result recorded just before its queue acknowledgement was interrupted; it does not repeat the original action. The queue retains unfinished work, undelivered results or failure notices, and the existing recent-activity window used by autonomy. After the execution owner records a result, the same delivery handoff acknowledges it to the Coordinator. Normal queue lifecycle removes the copy when it leaves that activity window; no later cleanup sweep or parent-goal completion is needed. The execution outbox and events retain the original admission and result identities; a settled outbox does not resubmit work on reconnect. Terminal-execution history has its separate configured retention period, measured from the execution's last update. That period does not extend the lifetime of unused queue payloads.

### Active Operator activation display and evidence

Agency → Active Operator displays the configured operation list, current activation percentages, recent assessment trends, reasons, instructions and work states. The operation selection is editable in the graph's Available Autonomy Tasks node; per-mode model role assignments live in the right-sidebar **Server Status** (`Servers & Placement`) panel while graph `Model Router` nodes select the role category. Assessment records remain in durable executions and are projected into the next decision; there is no separate accumulating queue history. Initial unassessed operations start at `0%` with no assessment date (connecting the body on boot never raises levels or bypasses `semiAssessmentMinutes`). Semi levels accumulate model-selected signed `delta` adjustments in `[0, 100]` and trigger only at `100%`; non-triggered levels carry across assessments without artificial decay or automatic raises, while operations that reach `100%` and trigger in Semi-Auto reset to `0%` in persisted levels for the next cycle. Reflection, daydream and curiosity timers migrated to this owner are removed; Sleep and explicit manual invocation retain their existing owners.
