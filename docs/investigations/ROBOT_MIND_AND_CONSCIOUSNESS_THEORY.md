# The Architecture of an Embodied Companion Mind: Consciousness Theory, the Total Turing Test, and the Current State of Ainekio

> **Purpose of This Document**
> This document serves as both an authoritative technical-philosophical reference for the **Ainekio** V2 quadruped companion project and a deeply sourced research backbone for public writing. It synthesizes:
> 1. **The Core Design Philosophy** forged through live physical-floor audits ([ROBOT_BIBLE.md](file:///home/greggles/metahuman/docs/robot/ROBOT_BIBLE.md#L14-L91), [COMPANION_BEHAVIOR.md](file:///home/greggles/metahuman/docs/robot/COMPANION_BEHAVIOR.md#L19-L87), [COMPANION_NOTEBOOK.md](file:///home/greggles/metahuman/docs/investigations/COMPANION_NOTEBOOK.md)).
> 2. **External Scientific & Philosophical Frameworks**—spanning Alan Turing's Imitation Game, Stevan Harnad's *Total Turing Test* and *Symbol Grounding Problem*, Cameron Jones & Benjamin Bergen's empirical LLM Turing Test research, Global Neuronal Workspace Theory (Baars, Dehaene), Homeostatic Feelings (Damasio), Complementary Learning Systems (McClelland, McNaughton, O'Reilly), Active Inference (Friston), Subsumption Architecture (Brooks), the Consciousness Prior (Bengio), and long-term Human–Robot Interaction (Dautenhahn, Bickmore & Picard, Breazeal, Horvitz, Ryan & Deci).
> 3. **A Formal 6-Tier Cognitive & Consciousness Taxonomy** defining salience, instinct, calculation, conditioned response, conscious reason (*the `why`*), and premeditation—along with strict architectural boundaries stating what code is **forbidden** from doing at each tier.
> 4. **The Complete Present-Day Anatomy of Ainekio's Mind** across both repositories (`/home/greggles/metahuman` for Ainekio OS / MetaHuman OS and `/home/greggles/Ainekio` for Body Control, vision/depth perception, neural gait policies, and ESP32-P4 V2 firmware), linked to exact source files and line numbers.
> 5. **Six Empirical Physical-Floor Case Studies** illustrating how violating cognitive boundaries produced mechanical, repetitive "appliance" behavior—and how restoring neural/cognitive ownership eliminated those failures without hacks or patches.

---

## Table of Contents

1. [Executive Thesis: Programming an Adaptive Mind vs. Programming Functions](#1-executive-thesis-programming-an-adaptive-mind-vs-programming-functions)
2. [Theoretical & Scientific Foundations](#2-theoretical--scientific-foundations)
   - [2.1 From the Textual Turing Test to Harnad's Total Turing Test](#21-from-the-textual-turing-test-to-harnads-total-turing-test)
   - [2.2 Empirical LLM Turing Test Lessons: Persona Continuity vs. "Turing Red Flags"](#22-empirical-llm-turing-test-lessons-persona-continuity-vs-turing-red-flags)
   - [2.3 Global Neuronal Workspace Theory (GNWT) & System 1 / System 2](#23-global-neuronal-workspace-theory-gnwt--system-1--system-2)
   - [2.4 Damasio's Homeostatic Feelings & Intrinsic Motivation](#24-damasios-homeostatic-feelings--intrinsic-motivation)
   - [2.5 Subsumption vs. Active Inference: Where Reflex Ends and Reason Begins](#25-subsumption-vs-active-inference-where-reflex-ends-and-reason-begins)
   - [2.6 Complementary Learning Systems: Waking Episodic Buffers vs. Sleep Weight Consolidation](#26-complementary-learning-systems-waking-episodic-buffers-vs-sleep-weight-consolidation)
   - [2.7 Sociable Robotics & Long-Term Companion HRI](#27-sociable-robotics--long-term-companion-hri)
3. [The 6-Tier Cognitive & Consciousness Taxonomy of Ainekio](#3-the-6-tier-cognitive--consciousness-taxonomy-of-ainekio)
   - [3.1 Architectural Overview Diagram](#31-architectural-overview-diagram)
   - [3.2 Tier-by-Tier Specification & Philosophical Boundaries](#32-tier-by-tier-specification--philosophical-boundaries)
4. [Current Anatomy of Ainekio's Mind (Repository & Model Inventory)](#4-current-anatomy-of-ainekios-mind-repository--model-inventory)
   - [4.1 Tier 1 — Sensorimotor Instinct & Proprioceptive Reflex (50 Hz Body & Firmware)](#41-tier-1--sensorimotor-instinct--proprioceptive-reflex-50-hz-body--firmware)
   - [4.2 Tier 2 — Perceptual & Geometric Calculation (ER2 Vision + MoGe-2 3D Floor Grounding)](#42-tier-2--perceptual--geometric-calculation-er2-vision--moge-2-3d-floor-grounding)
   - [4.3 Tier 3 — Homeostatic Drive, Affect & Salience (`SubconsciousCore`, 5 Hz CPU)](#43-tier-3--homeostatic-drive-affect--salience-subconsciouscore-5-hz-cpu)
   - [4.4 Tier 4 — Conditioned Response & Evolving Character Weights (4-Stage Persona LoRA + Specialist LoRAs)](#44-tier-4--conditioned-response--evolving-character-weights-4-stage-persona-lora--specialist-loras)
   - [4.5 Tier 5 — Global Workspace, Reason & Conscious Choice (`environment-mode.json` & *The Why*)](#45-tier-5--global-workspace-reason--conscious-choice-environment-modejson--the-why)
   - [4.6 Tier 6 — Premeditation, Dreams & Self-Authorship (8-Stage Sleep Workflow, Psychotherapist & 3 Goal Horizons)](#46-tier-6--premeditation-dreams--self-authorship-8-stage-sleep-workflow-psychotherapist--3-goal-horizons)
5. [Empirical Lessons from the Physical Floor: Six Boundary-Violation Post-Mortems](#5-empirical-lessons-from-the-physical-floor-six-boundary-violation-post-mortems)
   - [5.1 Case Study 1: The `"Hello, I am Ainekio"` Startup Amnesia Trap](#51-case-study-1-the-hello-i-am-ainekio-startup-amnesia-trap)
   - [5.2 Case Study 2: Falling Down the Stairs and Quoting Your Gyroscope](#52-case-study-2-falling-down-the-stairs-and-quoting-your-gyroscope)
   - [5.3 Case Study 3: The C/Python `1.8 s` Roomba Reverse-and-Ram Loop](#53-case-study-3-the-cpython-18-s-roomba-reverse-and-ram-loop)
   - [5.4 Case Study 4: The 2D Bullseye Backup-Then-Walk-Forward Paradox](#54-case-study-4-the-2d-bullseye-backup-then-walk-forward-paradox)
   - [5.5 Case Study 5: The Awake `Desire Generator` Hijack](#55-case-study-5-the-awake-desire-generator-hijack)
   - [5.6 Case Study 6: Un-Grounded Symbols (`"GPS"`, Phantom Detections, Servo Collapse)](#56-case-study-6-un-grounded-symbols-gps-phantom-detections-servo-collapse)
6. [Consolidated Bibliography & Cross-Repository Source Map](#6-consolidated-bibliography--cross-repository-source-map)

---

## 1. Executive Thesis: Programming an Adaptive Mind vs. Programming Functions

The defining acceptance criterion in the [ROBOT_BIBLE.md](file:///home/greggles/metahuman/docs/robot/ROBOT_BIBLE.md#L22-L26) is deliberately non-mechanical:

> *"When I say the robot isn't functioning it means I turn it on and it doesn't act like a companion."*

In classical robotics, when a quadruped hits a chair leg, stands silently on boot, or gets picked up by a human, the conventional engineering impulse is to program a **function** for each scenario:
- On boot → trigger a greeting script (*"Hello, I am Ainekio, ready to explore!"*).
- On IMU acceleration spike → trigger a fast reflex quip (*"Whoa, `14.2 m/s²` rapid movement detected on my gyroscope!"*).
- On motor current stall → trigger a `1.8 s` C-firmware reverse-twist timer (`x = -0.45`), followed automatically by resuming forward walking (`x = +0.50`).
- On `"explore"` → loop through an 8-sector compass array until `unvisited.length === 0`.

Every one of those engineered functions passes a narrow unit test—and every single one **destroys the illusion and reality of a companion mind** the moment the robot is placed on a real living-room floor. Why? Because an organism with a mind does not execute blind, context-free routines simply because an event fired.

When a human walks across a room and stumbles near a staircase, they do not announce readings from their vestibular semicircular canals; they think about *where they were going*, realize *they got too close to the stairs*, check *whether they are hurt*, and decide *whether they can still finish what they were doing*. When an animal or person walks forward, there is always an internal **`why`** and a perceived destination: *boredom* after sitting still, *curiosity* about an open doorway or an unfamiliar box spotted in the visual field, or *reciprocity* in answering a friend's request. And when a wall or table leg stops their forward progress, they do not blindly back up `20 cm` and ram the exact same table leg again; they stop, **look at what obstructed them**, comprehend *why* they cannot pass that way, and choose a new action.

This distinction forms the foundational law of Ainekio's architecture ([ROBOT_BIBLE.md](file:///home/greggles/metahuman/docs/robot/ROBOT_BIBLE.md#L48-L91), [AGENTS.md](file:///home/greggles/metahuman/AGENTS.md)):

1. **We do not program behavioral functions or scripted sequences into the robot.** Automatic hardcoded functions are reserved strictly for microsecond/millisecond physical safety fuses (such as cutting servo PWM after `~9–11 s` of locked-rotor `I²t` thermal overload so a gearbox does not melt) and closed-loop 50 Hz balance/foot-placement kinematics for a *single* currently requested motion primitive.
2. **We engineer the neural networks, trained LoRA weight pathways, continuous homeostatic state buses, and honest sensory grounding that give the robot the capacity to make its own decisions** across the limitless unscripted situations of a real home.
3. **Every physical or social action requires a `why` grounded in unified conscious context.** Code supplies truthful measurements, attribution, provenance, and physical actuation; models own interpretation, personality, intent, and choice.

---

## 2. Theoretical & Scientific Foundations

Using rigorous, well-established cognitive science and AI philosophy prevents architectural drift. When engineers confuse *instinct*, *calculation*, *salience*, *conditioned habit*, *conscious reason*, and *premeditation*, code inevitably leaks across boundaries—producing either sluggish LLM micro-management of ankle joints or dumb C-firmware state machines hijacking high-level goals. Below is the scientific lineage directly informing Ainekio's architecture.

### 2.1 From the Textual Turing Test to Harnad's Total Turing Test

In 1950, Alan Turing proposed the **Imitation Game** (*Computing Machinery and Intelligence*, *Mind*, 59(236), 433–460; [Oxford Academic DOI](https://doi.org/10.1093/mind/LIX.236.433)) as an operational replacement for the ambiguous question *"Can machines think?"* Turing deliberately restricted his test to a teleprinter (text-only) channel so physical appearance and voice mechanics would not bias judgment of intellectual capacity.

Forty years later, cognitive scientist **Stevan Harnad** identified the fatal blind spot of purely disembodied text generation in two landmark papers:
- **The Symbol Grounding Problem (1990)** (*Physica D: Nonlinear Phenomena*, 42(1–3), 335–346; [DOI: 10.1016/0167-2789(90)90087-6](https://doi.org/10.1016/0167-2789(90)90087-6), [arXiv:cs/9906002](https://arxiv.org/abs/cs/9906002)): Harnad extended John Searle's Chinese Room argument to show that if a system manipulates symbols defined solely by *other* ungrounded symbols (like trying to learn Chinese from a Chinese-to-Chinese dictionary), its tokens never acquire intrinsic real-world meaning—no matter how fluent the syntax looks. Symbols must be **grounded bottom-up** in non-symbolic sensorimotor projections of the physical world (iconic visual/proprioceptive representations and categorical invariants).
- **The Total Turing Test (TTT, 1991)** (*"Other bodies, other minds: A machine incarnation of an old philosophical problem"*, *Minds and Machines*, 1(1), 43–54; [Southampton ePrints](https://eprints.soton.ac.uk/id/eprint/253379/)): Harnad argued that passing the text-only Turing Test (`T2`) allows ungrounded linguistic mimicry, whereas the **Total Turing Test (`T3`)** requires full **robotic embodiment**—perceiving real objects, navigating physical obstacles, correlating words with live visual and proprioceptive consequences, and acting coherently over time in the shared physical world.

**Direct relevance to Ainekio:** Early in Ainekio's development, synthetic Supervised Fine-Tuning (SFT) data accidentally taught the `tool-loop` LoRA ungrounded symbolic chains—for example, emitting `"Checking GPS coordinates"` indoors on an ESP32-P4 quadruped that has no GPS receiver, or claiming `"Visually spotted the coffee cup!"` after an image-inspection call even when no cup existed in the camera frame ([MODELS_AND_LEARNING.md](file:///home/greggles/metahuman/docs/robot/MODELS_AND_LEARNING.md#L59-L63)). Harnad's framework explains why: a companion robot lives permanently inside the **Total Turing Test**. Every word Ainekio speaks and every `move_body` tool call it emits is immediately falsifiable against the live room floor, its `448×336` camera pixels, its `MoGe-2` 3D floor-plane geometry, and its 12 servo shaft potentiometers.

### 2.2 Empirical LLM Turing Test Lessons: Persona Continuity vs. "Turing Red Flags"

Recent large-scale empirical Turing Test studies on modern LLMs by **Cameron R. Jones and Benjamin K. Bergen** at UC San Diego—most notably *"Large Language Models Pass the Turing Test"* (2025, [arXiv:2503.23674](https://arxiv.org/abs/2503.23674), [DOI: 10.48550/arXiv.2503.23674](https://doi.org/10.48550/arXiv.2503.23674)) and *"People cannot distinguish GPT-4 from a human in a Turing test"* (2024, [arXiv:2405.08007](https://arxiv.org/abs/2405.08007))—reveal a striking empirical result:

1. **Raw reasoning scale alone fails the Turing Test without an inhabited persona and situational restraint.** Default assistant-tuned models routinely give themselves away even when solving hard problems.
2. **Human judges detect "machines" primarily via negative behavioral tells ("Turing Red Flags") rather than lack of vocabulary:**
   - **Repetitive stock greetings and self-introductions** (e.g., opening every session with *"Hello! I am [Name], how can I assist you?"*).
   - **Telemetry / inner-state oversharing** (narrating internal parameters, sensor diagnostics, or over-explaining every sub-step aloud).
   - **Context amnesia across interruptions** (reacting to an immediate stimulus as if the conversation or active task two seconds ago never happened).
   - **Compulsive verbosity when silence or brief muttering is natural** (inability to simply exist quietly in an empty room or react with an understated human-scale remark).

**Direct relevance to Ainekio:** Every single red flag documented by Jones & Bergen appeared on the physical robot whenever we allowed isolated, context-stripped helper graphs (`robot-wake-up-mode.json`, `fast-body-event-mode.json`) or verbose inner-monologue TTS nodes to speak aloud. Passing an embodied companion test requires:
- **Zero canned wake-up speeches** (waking up quietly when alone; greeting naturally with memory continuity when someone is visually present).
- **Situational, goal-relative reactions to physical events** rather than raw gyroscope readouts.
- **Weight-space Persona LoRA identity** ([MODELS_AND_LEARNING.md](file:///home/greggles/metahuman/docs/robot/MODELS_AND_LEARNING.md#L34-L45)) rather than brittle `"Act like a cute robot"` prompt stuffing.
- **Private inner thought (`Inner Dialogue Buffer`) decoupled from outward speech (`tts-thinking-out` `muted: true`)** ([ROBOT_BIBLE.md](file:///home/greggles/metahuman/docs/robot/ROBOT_BIBLE.md#L142-L168)).

### 2.3 Global Neuronal Workspace Theory (GNWT) & System 1 / System 2

How does a biological brain unify dozens of parallel unconscious processors (balance, edge detection, face recognition, hunger/fatigue, motor habits, episodic recall) into a single coherent stream of conscious experience?

- **Bernard J. Baars** (*A Cognitive Theory of Consciousness*, Cambridge University Press, 1988) and **Stanislas Dehaene, Michel Kerszberg, Jean-Pierre Changeux & Lionel Naccache** (*"A neuronal model of a global workspace in effortful cognitive tasks"*, *PNAS* / *Exp. Brain Res.*, 1998, [Springer Link](https://link.springer.com/article/10.1007/s002210050467); *"Conscious Processing and the Global Neuronal Workspace Hypothesis"*, *Neuron*, 2020, [PMC7063384](https://pmc.ncbi.nlm.nih.gov/articles/PMC7063384/)) formulated **Global Neuronal Workspace Theory (GNWT)**:
  - Most neural computation runs in **parallel, specialized, non-conscious modules** (low latency, high bandwidth, domain-specific).
  - **Consciousness corresponds to "global ignition" (broadcast)** into a shared, capacity-limited **Global Workspace**, making an integrated multimodal representation simultaneously available to language, episodic memory, planning, value evaluation, and voluntary motor selection.
- **Yoshua Bengio** (*"The Consciousness Prior"*, 2017, [arXiv:1709.08568](https://arxiv.org/abs/1709.08568)) bridged GNWT with deep learning and Daniel Kahneman's dual-process theory (**System 1** fast parallel intuitive state vs. **System 2** sparse, sequential, deliberative causal reasoning over a low-dimensional conscious thought vector).

**Direct relevance to Ainekio:** Ainekio's software architecture is an explicit computational realization of GNWT + System 1 / System 2:
- **Parallel Specialized Unconscious Modules:** `50 Hz` ESP32-P4 `Microduck` / `NeuralPose` proprioception, `3 FPS` OV5647 ISP + `YuNet/SFace` face tracking + `RT-DETRv2` localization + `MoGe-2` depth grids, and the `5 Hz` `15.05M`-parameter CPU `SubconsciousCore` governor ([live-runtime.ts](file:///home/greggles/metahuman/packages/core/src/subconscious-governor/live-runtime.ts#L1-L115)).
- **Global Ignition (`cortexEscalation` & `resolveBodyEventGraph`):** When `SubconsciousCore` emits an escalation (`escalate_embodied_loop`), when a human speaks, or when a physical disruption (`wake`, `rapid_movement`, `tipped`, `servo_stall`) occurs, the event ignites the **single unified Global Workspace**: the 17-node [`environment-mode.json`](file:///home/greggles/metahuman/etc/cognitive-graphs/environment-mode.json) workflow running `Qwen3.5-9B` + Persona LoRA + `tool-loop` LoRA with full `Conversation History`, `Inner Dialogue`, `ForegroundMindState` (`parkedObjectiveSummary`), and live `448×336` multimodal vision ([COMPANION_BEHAVIOR.md](file:///home/greggles/metahuman/docs/robot/COMPANION_BEHAVIOR.md#L181-L200)). Retiring fragmented mini-minds (`robot-wake-up-mode.json` and `fast-body-event-mode.json`) in Cycle 17 eliminated "split-brain" reflexes that bypassed the Global Workspace.

### 2.4 Damasio's Homeostatic Feelings & Intrinsic Motivation

Why does a living companion ever move when nobody commands it to? Why does sitting motionless in a quiet hallway eventually prompt a dog, cat, or human to stretch, look around, wander into the next room, or check in on a friend?

Neuroscientist **Antonio Damasio** (with **Hanna Damasio**) argues in *"Homeostatic feelings and the biology of consciousness"* (*Brain*, 145(7), 2231–2235, 2022; [Oxford Academic](https://academic.oup.com/brain/article/145/7/2231/6604245)) and *"Homeostatic Feelings and the Emergence of Consciousness"* (*Journal of Cognitive Neuroscience*, 36(8), 1653–1659, 2024; [MIT Press Direct](https://direct.mit.edu/jocn/article/36/8/1653/119934/Homeostatic-Feelings-and-the-Emergence-of-Consciousness)) that **consciousness did not begin as cold symbolic logic—it emerged from continuous interoceptive feelings of internal bodily state** (energy, thermal comfort, fatigue, restlessness, social affiliation, arousal, valence) driving self-regulation before external crises occur.

**Direct relevance to Ainekio:** A cron timer (`every 180 seconds, run wander()`) is dead clockwork, not motivation. Instead, Ainekio maintains continuous `dt`-scaled homeostatic state in `evolveHomeostaticAffect` ([foreground-mind.ts](file:///home/greggles/metahuman/packages/core/src/subconscious-governor/foreground-mind.ts#L1011-L1088)): prolonged physical stillness (`secondsStationary`), social quiet, servo thermal/power telemetry, novelty, and recent outcomes smoothly evolve internal affect dimensions (`valence`, `arousal`, `socialWarmth`, `curiosityDrive`, `restlessness`, `cognitiveLoad`), which feed as continuous tensors (`personaAffect`, `bodyAndCompute`) into `SubconsciousCore` at `5 Hz`. Boredom and curiosity emerge as homeostatic pressure well before firmware's 3-minute `idle_rest_v1` thermal lay-down timer—and naturally subside into watchful `0%`-GPU rest (`hold_subconscious`) once satisfied ([ROBOT_BIBLE.md](file:///home/greggles/metahuman/docs/robot/ROBOT_BIBLE.md#L199-L214)).

### 2.5 Subsumption vs. Active Inference: Where Reflex Ends and Reason Begins

Two classic robotics/neuroscience paradigms clarify the exact boundary between Ainekio's firmware/gateway controllers and its conscious VLM mind:

- **Rodney A. Brooks' Subsumption Architecture** (*"Intelligence without representation"*, *Artificial Intelligence*, 47(1–3), 139–159, 1991; [DOI: 10.1016/0004-3702(91)90053-M](https://doi.org/10.1016/0004-3702(91)90053-M), [MIT CSAIL PDF](https://people.csail.mit.edu/brooks/papers/representation.pdf)): Brooks proved that tight, low-level sensor-to-actuator loops must run at high frequency without waiting on slow central world-model bottlenecks to keep a legged robot upright on uneven ground. **However**, when subsumption reflexes overreach—such as a hardcoded bug-algorithm reverse-and-turn reflex on collision—they produce insectoid Roomba loops incapable of semantic understanding.
- **Karl Friston's Free-Energy Principle & Active Inference** (*"The free-energy principle: a unified brain theory?"*, *Nature Reviews Neuroscience*, 11, 127–138, 2010; [DOI: 10.1038/nrn2787](https://doi.org/10.1038/nrn2787)): Intelligent agents act both **pragmatically** (moving toward preferred goal states) and **epistemically** (sampling the world visually—turning the camera or inspecting a frame—specifically to **resolve uncertainty / prediction error** when reality diverges from expectation).

**Direct relevance to Ainekio:** Brooks governs **Tier 1** (`50 Hz` `Microduck` and `NeuralPose` maintaining closed-loop balance and foot trajectories over carpet pile without LLM micro-management). Friston governs the **Tier 1 → Tier 5 handoff**: the instant a commanded motion primitive encounters unexpected prediction error (`< 0.30 m` 3D `MoGe-2` obstacle protrusion or `3.5 s` zero-progress stall), low-level control **stops cleanly in standing `hold`** rather than inventing a blind insect reflex, returning the prediction error to `Environment Mode` so Ainekio performs **epistemic action** (`sense_environment(inspect_frame: true)`) to comprehend *why* its path was blocked before choosing its next move ([BODY_CAPABILITIES.md](file:///home/greggles/metahuman/docs/robot/BODY_CAPABILITIES.md#L83-L91)).

### 2.6 Complementary Learning Systems: Waking Episodic Buffers vs. Sleep Weight Consolidation

Why shouldn't a robot simply train a permanent Persona LoRA on day one, or stuff its entire life history into a `678,000`-token prompt every time it wakes up?

**James L. McClelland, Bruce L. McNaughton & Randall C. O'Reilly** (*"Why there are complementary learning systems in the hippocampus and neocortex"*, *Psychological Review*, 102(3), 419–457, 1995; [DOI: 10.1037/0033-295X.102.3.419](https://doi.org/10.1037/0033-295X.102.3.419)) established **Complementary Learning Systems (CLS) Theory**:
1. **Fast Hippocampal System (Waking Episodic Store):** Rapidly records individual lived episodes (conversations, sensory events, inner thoughts) with exact time/speaker provenance, without immediately altering cortical weights (which would cause catastrophic interference from one-off noisy events).
2. **Slow Neocortical System (Offline / Sleep Consolidation):** During offline **sleep replay**, memories are organized, reflected upon, interleaved, and gradually consolidated into distributed **synaptic weights**, turning fragile explicit rules into effortless, intrinsic character and skill.

**Direct relevance to Ainekio:** CLS Theory is the exact mathematical and biological justification for Ainekio's **4-Stage Persona LoRA Lifecycle** ([persona-lora-lifecycle.ts](file:///home/greggles/metahuman/packages/core/src/persona-lora-lifecycle.ts#L1-L160), [MODELS_AND_LEARNING.md](file:///home/greggles/metahuman/docs/robot/MODELS_AND_LEARNING.md#L34-L55)) and **8-Stage Sleep Workflow** ([sleep-workflow.ts](file:///home/greggles/metahuman/packages/core/src/queue/sleep-workflow.ts#L30-L85)):
- On first boot (**Stages 1–2**), there are zero hippocampal episodes to train weights from, so explicit working-memory prompt injection (`includePersonaSummary: true`) bootstraps identity while waking interactions accumulate in rolling buffers and `memory/episodic/`.
- During **Sleep** (**Stages 3–4**), the Psychotherapist LLM (`psychoanalyzer`) and Curator (`curator`) replay, synthesize, and filter lived experience, fitting a `Qwen3.5-9B` Persona LoRA (`train_unsloth.py` → `adapter.gguf`). Once validated on a held-out split (`candidateLoss <= baselineLoss`), explicit prompt injection turns **off** (`includePersonaSummary: false`): identity graduates from fragile working-memory text into neocortical LoRA weights that continue evolving across future sleep cycles indefinitely.

### 2.7 Sociable Robotics & Long-Term Companion HRI

Finally, Ainekio's everyday companion evaluation criteria ([COMPANION_BEHAVIOR.md](file:///home/greggles/metahuman/docs/robot/COMPANION_BEHAVIOR.md#L32-L81)) draw directly on five foundational Human–Robot and Human–Computer Interaction works:
- **Kerstin Dautenhahn (2007)**, *"Socially intelligent robots: dimensions of human–robot interaction"*, *Phil. Trans. R. Soc. B*, 362(1480), 679–704 ([PMC2346526](https://pmc.ncbi.nlm.nih.gov/articles/PMC2346526/)) — household "robotiquette," individual adaptation, and long-term social fit over isolated task demos.
- **Timothy W. Bickmore & Rosalind W. Picard (2005)**, *"Establishing and maintaining long-term human-computer relationships"*, *ACM TOCHI*, 12(2), 293–327 ([DOI: 10.1145/1067860.1067867](https://doi.org/10.1145/1067860.1067867)) — relational continuity, remembered shared history, and empathetic check-ins sustaining engagement beyond novelty decay.
- **Cynthia Breazeal (2003)**, *"Toward sociable robots"*, *Robotics and Autonomous Systems*, 42(3–4), 167–175 ([ScienceDirect](https://www.sciencedirect.com/science/article/pii/S0921889002003731)) — embodied affective turn-taking, expressive posture/gaze cues, and mutual regulation.
- **Eric Horvitz (1999)**, *"Principles of mixed-initiative user interfaces"*, *ACM CHI '99*, 159–166 ([Microsoft Research](https://www.microsoft.com/en-us/research/publication/principles-mixed-initiative-user-interfaces/)) — calibrating autonomous initiative to human attention, uncertainty, and effortless mid-flight steering/preemption.
- **Richard M. Ryan & Edward L. Deci (2000)**, *"Self-determination theory and the facilitation of intrinsic motivation, social development, and well-being"*, *American Psychologist*, 55(1), 68–78 ([SDT PDF](https://selfdeterminationtheory.org/SDT/documents/2000_RyanDeci_SDT.pdf)) — supporting human autonomy, competence, and relatedness.

---

## 3. The 6-Tier Cognitive & Consciousness Taxonomy of Ainekio

To keep code clean, modular, and philosophically coherent across `/home/greggles/metahuman` and `/home/greggles/Ainekio`, every computation in the robot belongs to **one and only one** of six cognitive tiers:

1. **Tier 1 — Instinct & Sensorimotor Reflex** *(Body survival & 50 Hz closed-loop balance)*
2. **Tier 2 — Perceptual & Geometric Calculation** *(Deterministic spatial math & feature tracking—zero decision authority)*
3. **Tier 3 — Homeostatic Drive, Affect & Salience** *(5 Hz subconscious feeling, parallel social reflexes & attention ignition)*
4. **Tier 4 — Conditioned Response & Character Weights** *(Fast intuitive habits & weight-space Persona/Specialist LoRAs)*
5. **Tier 5 — Reason, Global Workspace & Conscious Choice (`The Why`)** *(Unified multimodal comprehension, intentional action & speech)*
6. **Tier 6 — Premeditation, Dreams & Self-Authorship** *(Overnight Sleep reflection, long-horizon Agency desires & continual LoRA evolution)*

### 3.1 Architectural Overview Diagram

```mermaid
flowchart TB
    subgraph T6["Tier 6: Premeditation, Dreams & Self-Authorship (Hours–Weeks / Sleep & Downtime)"]
        SW["8-Stage Sleep Workflow (sleep-workflow.ts)<br/>Organizer -> Psychotherapist -> Curator -> LoRA Trainer -> Desire Agent -> Dreamer -> Vector Index"]
        DA["Long-Horizon Agency Desires (state/agency/)<br/>Multi-day/week owner & companion life themes (never awake boot scans)"]
    end

    subgraph T5["Tier 5: Global Workspace, Reason & Conscious Choice — 'The Why' (environment-mode.json)"]
        GW["Unified 17-Node Environment Mode<br/>Qwen3.5-9B (--mmproj-on-demand, 448x336 VLM) + Conversation History + Inner Dialogue + ForegroundMind"]
        TOOLS["6 Native Embodied Tools<br/>sense_environment | move_body | control_posture_or_expression | speak_aloud | delegate_operator | complete_or_park_objective"]
        TTS["Visible TTS Output Nodes (tts.node.ts)<br/>tts-out (conversation: active) vs. tts-thinking-out (inner: muted=true non-destructively)"]
        GW --> TOOLS
        GW --> TTS
    end

    subgraph T4["Tier 4: Conditioned Response & Character Weights (LoRA Adapters & Fast 0.8B Specialists)"]
        PLORA["4-Stage Evolving Persona LoRA (Qwen3.5-9B)<br/>Stage 1-2 Prompt Seed -> Stage 3-4 Sleep-Trained GGUF Weights (includePersonaSummary=false)"]
        SLORA["Specialist LoRAs (lora-scaled per request)<br/>9B/0.8B tool-loop v15 + 0.8B Fast Triage + 0.8B Fast One-Shot Task + Freestyle Choreography"]
    end

    subgraph T3["Tier 3: Homeostatic Drive, Affect & Salience (5 Hz / 200 ms CPU)"]
        AFF["Homeostatic Affect (evolveHomeostaticAffect)<br/>valence, arousal, restlessness/boredom, curiosityDrive, cognitiveLoad, socialWarmth"]
        SC["SubconsciousCore (subconscious_core_v1.onnx, 15.05M params)<br/>Set-Cross-Attention + Selective SSM + Top-2 MoE (28 experts) -> 5 Output Heads"]
        PREF["Parallel Non-Blocking Reflexes (parallel-reflex.ts)<br/>Mid-motion face shifts, social greetings, cueRecalledDesires, parkedObjectiveSummary"]
        AFF --> SC
        SC --> PREF
    end

    subgraph T2["Tier 2: Perceptual & Geometric Calculation (3–5 Hz Host Gateway & Active Task)"]
        PERC["Camera ISP (3 FPS VGA) + YuNet/SFace Named Faces + RT-DETRv2 Tracks"]
        MOGE["On-Demand MoGe-2 3D Metric Floor-Plane Grid (8x8 depthSpatial, <0.30m thin-leg quantile)"]
        CALC["1D Along-Track Distance & LK/RANSAC Ground-Point Tracking + 3.5s Zero-Progress Stall Detector"]
        PERC --> MOGE --> CALC
    end

    subgraph T1["Tier 1: Instinct & Sensorimotor Reflex (50 Hz ESP32-P4 Firmware & Neural Gait)"]
        GAIT["50 Hz Closed-Loop Policies<br/>Embedded int8 Microduck Gait + Host/P4 NeuralPose 4-Bar Residual Policy"]
        FUSE["Hardware Survival Instincts<br/>9-11s I2t Locked-Rotor Thermal PWM Fuse + 3-min Idle Lay-Down Rest + Body Event Sensing"]
    end

    SW -- "Graduates & updates weights" --> PLORA
    PLORA -. "Co-loaded scale=1" .-> GW
    SLORA -. "Co-loaded scale=1 on tool turns" .-> GW
    SC -- "cortexEscalation (ignition)" --> GW
    FUSE -- "origin: body_event (wake, rapid_movement, tipped, servo_stall)" --> GW
    TOOLS -- "Single primitive (walk, turn, approach, posture)" --> CALC
    CALC -- "cmd_twist / joint targets" --> GAIT
    CALC -- "Clean standing-hold stop + honest telemetry on block/finish" --> GW
    GW -- "Attributed episodes, inner dialogue & outcomes" --> SW
```

### 3.2 Tier-by-Tier Specification & Philosophical Boundaries

| Tier | Philosophical Concept | Time Scale & Compute | Canonical Owners | What It Owns | **Strictly Forbidden in This Tier** |
| --- | --- | --- | --- | --- | --- |
| **1. Instinct & Sensorimotor Reflex** | Spinal cord, cerebellum, vestibular balance, nociceptive thermal withdrawal | `20 ms` (`50 Hz`), ESP32-P4 RISC-V (`int8` SIMD) + `NeuralPose` ONNX | [`body.c`](file:///home/greggles/Ainekio/Slave/firmware/esp32p4-wifi6/main/body.c), [`microduck.c`](file:///home/greggles/Ainekio/Slave/software/models/v2-12servo/microduck.c), [`neural_pose/executor.py`](file:///home/greggles/Ainekio/experiments/freestyle/neural_pose/executor.py), [`body_events.py`](file:///home/greggles/Ainekio/Master/gateway/body_events.py) | Keeping 4 feet balanced over carpet/tile for **one** commanded velocity/pose primitive; `I²t` `~9–11 s` thermal PWM cutoff; `3 min` idle Lay-Down; emitting factual `wake` / `tipped` / `rapid_movement` / `servo_stall` events. | **Zero multi-step behavioral sequences** (no automatic reverse-then-ram-forward unsnag loops); **zero speech or quips**; never silently substituting a different destination. |
| **2. Perceptual & Geometric Calculation** | Visual cortex V1/MT, superior colliculus, path integration | `200–333 ms` (`3–5 Hz`), Host CPU / shared GPU (`MoGe-2`) | [`active-task.ts`](file:///home/greggles/metahuman/packages/core/src/environment-interface/active-task.ts#L271-L410), [`vlm-image.ts`](file:///home/greggles/metahuman/packages/core/src/environment-interface/vlm-image.ts), [`depth_motion.py`](file:///home/greggles/Ainekio/Master/gateway/depth_motion.py), `SpatialCuriosity` | Projecting `8×8` `MoGe-2` depth above the 3D supporting floor plane; 2D `[x, y]` → 3D `(range_m, bearing_deg)`; LK + RANSAC optical ground tracking; 1D along-track completion; `< 0.30 m` obstacle halt & `3.5 s` stall halt into standing `hold`. | **Zero behavioral detours** (never injecting hardcoded `turn: ±70` obstacle-avoidance maneuvers; never reversing `forward` sign to chase an overshot 2D coordinate; never treating `SpatialCuriosity` sectors as a mandatory checklist). |
| **3. Homeostatic Drive, Affect & Salience** | Brainstem reticular activating system, hypothalamus, amygdala, basal ganglia gating | `200 ms` (`5 Hz`), lightweight CPU (`0%` LLM GPU burn at rest) | [`foreground-mind.ts`](file:///home/greggles/metahuman/packages/core/src/subconscious-governor/foreground-mind.ts#L1011-L1088), [`neural-kernel.ts`](file:///home/greggles/metahuman/packages/core/src/subconscious-governor/neural-kernel.ts), [`token-bus.ts`](file:///home/greggles/metahuman/packages/core/src/subconscious-governor/token-bus.ts), [`parallel-reflex.ts`](file:///home/greggles/metahuman/packages/core/src/environment-interface/parallel-reflex.ts) | Continuous `dt`-scaled boredom/curiosity/cognitiveLoad/warmth; `15.05M`-param `SubconsciousCore` integrating 5 live token streams; parallel face/greeting adjustments while moving; deciding *when* a drive warrants waking System 2 (`cortexEscalation`) vs. restful `hold_subconscious`. | **Zero cron timers, fixed task rotations, or scalar cooldown hacks**; never triggering multi-week `Desire Generator` batch scans on awake embodied boot. |
| **4. Conditioned Response & Character Weights** | Basal ganglia procedural habits & consolidated neocortical personality traits | Per-inference (`15–250 ms` on `0.8B`; co-loaded adapters on `9B`) | [`persona-lora-lifecycle.ts`](file:///home/greggles/metahuman/packages/core/src/persona-lora-lifecycle.ts), [`model-router.ts`](file:///home/greggles/metahuman/packages/core/src/model-router.ts#L240-L345), `Fast Triage 0.8B`, `Fast One-Shot 0.8B`, `Freestyle` | Fast classification of simple turns (`simple_chat`, `one_shot_action`, `embodied_reply`, `multi_step_loop`); direct 1-shot physical gestures; encoding Ainekio's voice, warmth, values, and native 6-tool syntax inside learned LoRA weights. | **Zero memorized multi-turn hallucination macros** (never baking canned `"Hello, I am Ainekio"` intros, `"GPS"` text, unverified `"Visually spotted"` claims, or `release_servos: true` collapses into SFT weights). |
| **5. Reason, Global Workspace & Conscious Choice (`The Why`)** | Prefrontal–parietal Global Neuronal Workspace (deliberative System 2) | Event-driven & multi-step (`0.4–2.5 s` per deliberative beat), `Qwen3.5-9B` VLM | [`environment-mode.json`](file:///home/greggles/metahuman/etc/cognitive-graphs/environment-mode.json), [`context-builder.node.ts`](file:///home/greggles/metahuman/packages/core/src/nodes/environment/context-builder.node.ts), [`body-events.ts`](file:///home/greggles/metahuman/packages/core/src/environment-interface/body-events.ts) | Unifying human speech, all physical `body_event`s, autonomous drives, `448×336` camera frames, memories, and inner dialogue into **one conscious mind**; establishing an explicit **`why`** and visual destination before moving; visually comprehending interruptions. | **Zero fragmented amnesiac side-graphs** bypassing conversation/goal context; **zero hidden TypeScript speech calls** bypassing visible `TTS Output` graph nodes. |
| **6. Premeditation, Dreams & Self-Authorship** | Default Mode Network, REM/NREM sleep replay, autobiographical narrative | Hours to weeks (Sleep Workflow & offline downtime) | [`sleep-workflow.ts`](file:///home/greggles/metahuman/packages/core/src/queue/sleep-workflow.ts), [`psychoanalyzer/core.ts`](file:///home/greggles/metahuman/brain/agents/psychoanalyzer/core.ts), `desire-generator`, `dreamer-mode.json`, `train_unsloth.py` | Organizing episodic memories; Psychotherapist self-reflection (`therapy_session`); curating SFT data and graduating/evolving `Qwen3.5-9B` Persona LoRAs; synthesizing/nurturing multi-week Agency desires; generating attributed dreams. | **Never mislabeling human statements or dreams as physical facts**; never counting the robot's own autonomous retries as external validation of a desire; never interrupting awake floor interaction with batch sleep synthesis. |

---

## 4. Current Anatomy of Ainekio's Mind (Repository & Model Inventory)

This section maps the theoretical architecture above onto the concrete hardware, neural weights, state files, and TypeScript/Python/C modules currently running across `/home/greggles/Ainekio` and `/home/greggles/metahuman`.

### 4.1 Tier 1 — Sensorimotor Instinct & Proprioceptive Reflex (50 Hz Body & Firmware)

The physical body is the **Ainekio V2** 12-servo quadruped driven by an **ESP32-P4** dual-core RISC-V microcontroller with Wi-Fi 6 transport, PCA9685 PWM actuation, 4th-wire analog servo shaft feedback, BNO08x/ICM IMU attitude estimation, an inverted nose-mounted OV5647 camera (`~13–15 cm` off the floor), I2S microphone/speaker audio, and a facial expression LCD ([BODY_CAPABILITIES.md](file:///home/greggles/metahuman/docs/robot/BODY_CAPABILITIES.md#L17-L40)).

Three distinct closed-loop mechanisms inhabit Tier 1:
1. **50 Hz Embedded `int8` `Microduck` Neural Locomotion ([`microduck.c`](file:///home/greggles/Ainekio/Slave/software/models/v2-12servo/microduck.c), [`microduck_mdp.py`](file:///home/greggles/Ainekio/Master/gateway/neural_gait/microduck_mdp.py#L21-L70), [`microduck_policy.py`](file:///home/greggles/Ainekio/Master/gateway/neural_gait/microduck_policy.py)):**
   - Compiled directly into ESP32-P4 C firmware (`ainekio_p4_body.bin`), `Microduck` steps at `50 Hz` (`20 ms`) from IMU gravity/angular-velocity feedback, phase clocks, joint history, and a 3D velocity command `cmd_twist = [vx, vy, wz]`.
   - When physical floor testing revealed that turning caused forward translation arcs (clipping chair legs) and low cords snagged swing paws, we repaired the **neural MDP curriculum itself** ([`microduck_mdp.py`](file:///home/greggles/Ainekio/Master/gateway/neural_gait/microduck_mdp.py#L277-L435))—training dedicated pure-turn-in-place zero-XY-drift episodes, 4-foot stance-centroid centering, and bidirectional swing-foot cord step-over clearance—rather than adding host-side steering hacks.
   - **Cycle 17 Boundary Purification:** Both the C-firmware `MICRODUCK_UNSNAG_REVERSE_X` state machine in [`body.c`](file:///home/greggles/Ainekio/Slave/firmware/esp32p4-wifi6/main/body.c#L315-L360) and the duplicate host-gateway `NEURAL_WALK_UNSNAG_TWIST` (`[-0.45, 0.0, 0.0]`) loop in [`service.py`](file:///home/greggles/Ainekio/Master/gateway/server/service.py#L320-L375) were completely removed. Firmware executes *only* the requested `cmd_twist`.
2. **50 Hz Closed-Loop `NeuralPose` Expressive Posture & Gesture Execution ([`experiments/freestyle/neural_pose/executor.py`](file:///home/greggles/Ainekio/experiments/freestyle/neural_pose/executor.py), [`mdp.py`](file:///home/greggles/Ainekio/experiments/freestyle/neural_pose/mdp.py)):**
   - Semantic body language (`"stretch playfully"`, `"bow"`, `"perk up curiously"`) is translated once by `Freestyle` (`:8794`) into a compact 12-joint program and handed to `NeuralPose` (`policy.onnx`), which projects targets onto the V2 closed 4-bar linkage manifold and adapts at `50 Hz` using live 4th-wire shaft angles and IMU attitude—unloading splayed paws from thick carpet pile (`<= 5.0°` settle band inside firmware's `6.5°` zero-heat zone) and yielding compliantly on obstructed gesture limbs without re-prompting an LLM ([BODY_CAPABILITIES.md](file:///home/greggles/metahuman/docs/robot/BODY_CAPABILITIES.md#L66-L82)).
3. **Hardware Survival Fuses & External Handling Discrimination:**
   - **Standing-Hold `stop` vs. Emergency PWM `release`:** [`controller_motion.c`](file:///home/greggles/Ainekio/Slave/firmware/esp32p4-wifi6/main/controller_motion.c) strictly separates powered standing-hold `stop` (`detach: false`, holding posture) from emergency servo disarm (`detach: true` → `ainekio_pca_emergency_disable`, which drops the quadruped limp). [`embodied_tool_dispatch`](file:///home/greggles/metahuman/docs/robot/BODY_CAPABILITIES.md#L112-L119) forbids the LLM from disengaging servo power unless a human explicitly asks to relax/release the motors.
   - **Independent `I²t` Locked-Rotor Thermal Fuse:** If a limb is genuinely pinned for `~9–11 s` with zero shaft progress, firmware cuts PWM (`outputs_released: true`) to protect the servo coils and emits one `servo_stall` event ([BODY_CAPABILITIES.md](file:///home/greggles/metahuman/docs/robot/BODY_CAPABILITIES.md#L92-L100)).
   - **Self-Motion Suppression on `rapid_movement` ([`body_events.py`](file:///home/greggles/Ainekio/Master/gateway/body_events.py#L89-L238)):** `BodyEvents.observe` suppresses self-generated inertial spikes during active movement, across the `0.6 s` braking settle window, and across the `1.2 s` PWM-off gravity-settle window so `rapid_movement` fires *only* when an external force (such as the owner picking Ainekio up and moving it) displaces the body.

### 4.2 Tier 2 — Perceptual & Geometric Calculation (ER2 Vision + MoGe-2 3D Floor Grounding)

Tier 2 converts raw camera pixels, optical flow, and IMU yaw into honest spatial geometry without making behavioral decisions:

- **Low-Light Motion-Sharp Camera Pipeline (`3 FPS` VGA):** On ESP32-P4 (`ov5647_ipa.json`), integer `2×2` RGB565 area-averaged box-downsampling, a `camera_motion_exposure_v1` shutter ceiling forcing automatic `1×–64×` sensor ISO/AGC gain indoors instead of motion-blurred slow shutters, and a 5-point `ae.luma.avg`-adaptive shadow-lifting ISP gamma curve deliver crisp indoor frames to Body Control ([BODY_CAPABILITIES.md](file:///home/greggles/metahuman/docs/robot/BODY_CAPABILITIES.md#L134)).
- **Retirement of `OWLv2` in Favor of Gemini Robotics-ER 2.0 (ER2)-Inspired Direct VLM Pointing:**
  - Earlier architectures ran two-stage open-vocabulary `OWLv2` queries (`owlv2_queries`), burning `~944 MiB` of peak GPU VRAM and forcing clumsy noun-guessing round-trips.
  - Inspired by Google DeepMind's **Gemini Robotics-ER 2.0** embodied spatial pointing paradigm, `OWLv2` was retired from the autonomous loop ([BODY_CAPABILITIES.md](file:///home/greggles/metahuman/docs/robot/BODY_CAPABILITIES.md#L136-L140)). Instead, [`vlm-image.ts`](file:///home/greggles/metahuman/packages/core/src/environment-interface/vlm-image.ts#L101-L265) projects live preview JPEGs in `< 50 ms` to `<= 448×336` (`~184` image tokens) directly into `Qwen3.5-9B` (`--mmproj-on-demand`), which points at any walkable floor target or object in native `[x, y]` (`[0..1000]`) coordinates. Lightweight CPU `YuNet + SFace` and localized `RT-DETRv2` remain active at `5 Hz` strictly as ambient person/track hints.
- **3D Floor-Plane `MoGe-2` Depth Projection & Thin-Obstacle Detection ([`active-task.ts`](file:///home/greggles/metahuman/packages/core/src/environment-interface/active-task.ts#L120-L399), [`depth_motion.py`](file:///home/greggles/Ainekio/Master/gateway/depth_motion.py#L48-L215)):**
  - On-demand `MoGe-2` monocular metric depth emits an `8×8` `ainekio-depth-grid-v1` (`depthSpatial`). Because V2's nose camera sits `~13–15 cm` above the floor, downward-looking rows `6..7` naturally hit flat carpet at `0.10–0.29 m` optical range. `summarizeDepthSpatialClearance` projects every cell through `cameraMatrix` and `cameraToBody` into 3D body coordinates `(X_forward, Y_left, Z_up)` so flat supporting floor never causes false stops, while a thin-obstacle-sensitive lower quantile catches narrow chair, table, and tripod legs protruding above the floor within `X_forward < 0.30 m`—even when multi-frame SIFT visual odometry drops out on featureless walls!
  - Grounded `move_body(approach, target_point: [x, y])` tracks the chosen 2D ground point closed-loop via calibrated `MoGe-2` `groundRange` and forward-backward pyramidal Lucas-Kanade optical flow with RANSAC homography fallback ([`depth_motion.py`](file:///home/greggles/Ainekio/Master/gateway/depth_motion.py#L48-L210)).
- **1D Along-Track Locomotion Completion & `3.5 s` Zero-Progress Halt ([`active-task.ts`](file:///home/greggles/metahuman/packages/core/src/environment-interface/active-task.ts#L271-L405)):**
  - Linear `walk` commands (`forward`, `back`, `left`, `right`) project displacement onto the **1D starting travel unit vector** (`alongTrackMetres >= goal.metres - goal.tolerance`) while holding initial heading, guaranteeing that slight momentum overshoot on a `0.20 m` backup or `0.50 m` walk **never** flips `forward` sign to walk back toward an overshot 2D coordinate.
  - Whenever `< 0.30 m` forward protrusion or `4` consecutive non-advancing samples (`3.5 s`) occur, Tier 2 stops cleanly (`forward: 0, turn: 0`) in standing `hold` and hands exact clearance (`left`, `right`, `suggestedTurn`) + `visual_change` telemetry up to Tier 5—never injecting a blind detour turn.

### 4.3 Tier 3 — Homeostatic Drive, Affect & Salience (`SubconsciousCore`, 5 Hz CPU)

Between `50 Hz` servo physics and `9B`-parameter conscious thought sits Ainekio's continuous System-1 subconscious brain: **`SubconsciousCore` (`subconscious_core_v1`)**, running at **`5 Hz` (`200 ms`) on CPU** with `0%` GPU consumption during restful watching ([live-runtime.ts](file:///home/greggles/metahuman/packages/core/src/subconscious-governor/live-runtime.ts#L1-L120), [subconscious_core_v1.manifest.json](file:///home/greggles/metahuman/out/subconscious-governor/active/subconscious_core_v1.manifest.json#L1-L92)).

- **Neural Architecture (`15,046,213` parameters):** Trained in [`train_subconscious_core.py`](file:///home/greggles/metahuman/brain/training/subconscious-governor/train_subconscious_core.py) and executed in [`neural-kernel.ts`](file:///home/greggles/metahuman/packages/core/src/subconscious-governor/neural-kernel.ts#L105-L2200), `subconscious_core_v1` is a **Hybrid Set-Cross-Attention + 4-Layer Continuous-Time Selective State-Space Model (`d_model = 256`, `d_ssm_rank = 48`) + Top-2 Sparse Mixture-of-Experts (`28` experts)** consuming `1024`-d semantic embeddings cached from CPU `qwen3-embedding-0.6b` ([`semantic-cache.ts`](file:///home/greggles/metahuman/packages/core/src/subconscious-governor/semantic-cache.ts)).
- **Multimodal 5-Group Token Bus ([`token-bus.ts`](file:///home/greggles/metahuman/packages/core/src/subconscious-governor/token-bus.ts#L2450-L2580)):** Every `200 ms`, the bus encodes up to `16` scene entities (`YuNet/SFace` named people, localized objects, ranges, bearings, `SpatialCuriosity` sectors), body/compute vitals (`secondsStationary`, battery, stalls, queue load, `bodyConnected`, `sleepWindowActive`), continuous homeostatic affect (`evolveHomeostaticAffect` in [`foreground-mind.ts`](file:///home/greggles/metahuman/packages/core/src/subconscious-governor/foreground-mind.ts#L1011-L1088)), active/parked goals & desires (`goalsDesiresObjectives`), and recent conversation/inner/dream memories (`streamMemories`).
- **Five Simultaneous Output Heads ([`neural-kernel.ts`](file:///home/greggles/metahuman/packages/core/src/subconscious-governor/neural-kernel.ts#L1990-L2168)):**
  1. `driveSalience` across 12 companion drive channels (`social_engagement`, `spatial_exploration`, `object_inspection`, `desire_pursuit`, `desire_synthesis`, `reflection`, `train_of_thought`, `daydream`, `curiosity_question`, `mood_check`, `rest_recovery`, `sleep_consolidation`).
  2. `parallelReflex` ([`parallel-reflex.ts`](file:///home/greggles/metahuman/packages/core/src/environment-interface/parallel-reflex.ts#L105-L540)) — non-blocking LCD `faceExpressions` (`happy`, `curious`, `surprised`, `thinking`, `sleepy`, `overwhelmed`) and lightweight `speechActs` (`greet_person`, `status_aside_while_working`, `brief_acknowledge`) so Ainekio can smile at or greet `Greg` mid-walk without aborting its task or waiting on a heavy VLM cycle.
  3. `objectiveModulation` (`maintain`, `steer_with_delta`, `park_objective`, `resume_parked_objective`, `stop_or_replan`).
  4. `memoryResonance` — passively recording cue-triggered unapproved desire resonance into `ForegroundMindState.cueRecalledDesires` ([`foreground-mind.ts`](file:///home/greggles/metahuman/packages/core/src/subconscious-governor/foreground-mind.ts#L323-L445)) for later Sleep review.
  5. `cortexEscalation` — choosing between watchful `hold_subconscious` (`0%` GPU rest) and igniting a deliberative System-2 workflow (`escalate_embodied_loop`, `dispatch_curiosity`, `dispatch_reflector`, `dispatch_train_of_thought`, `dispatch_dreamer`, `dispatch_mood`, `dispatch_desire_agent`, `dispatch_sleep`).
- **Autonomy Mode Contracts ([COMPANION_BEHAVIOR.md](file:///home/greggles/metahuman/docs/robot/COMPANION_BEHAVIOR.md#L100-L115)):**
  - `Reactive`: Human turns and physical `body_event`s only; entering `Reactive` immediately cancels active autonomous executions and halts autonomous motion.
  - `Semi-Auto`: Continuous salience bars start at `0%` on boot, integrate over `semiAssessmentMinutes` (default `5 min`), trigger *only* at `100%`, and reset to `0%`.
  - `Full Auto`: Continuous `5 Hz` `SubconsciousCore` governance with natural stillness-driven boredom/curiosity recovery and watchful `0%`-GPU rest between bounded System-2 episodes.

### 4.4 Tier 4 — Conditioned Response & Evolving Character Weights (4-Stage Persona LoRA + Specialist LoRAs)

Ainekio runs 100% locally on a shared `llama.cpp` server (`llama-cpp.service`, dual-GPU `CUDA0` RTX 3090 + `CUDA1` RTX 2070 Super support) using per-request dynamic multi-LoRA scaling (`lora-scaled` in `models.ini`, orchestrated by [`model-router.ts`](file:///home/greggles/metahuman/packages/core/src/model-router.ts#L240-L345)):

1. **Fast `0.8B` Specialists (`Qwen3.5-0.8B` base):**
   - `Fast Triage 0.8B` (`triage` LoRA) classifies human turns in milliseconds into `simple_chat`, `one_shot_action`, `embodied_reply`, or `multi_step_loop` + `needsMemory`.
   - `Fast One-Shot 0.8B` (`task` / `tool-loop 0.8B` LoRA) dispatches pure physical 1-shot commands (`"sit"`, `"wave"`, `"turn left 45 degrees"`) directly without waking the `9B` loop, escalating via `{ delegatePlanning: true }` whenever situational reasoning is required.
2. **The 4-Stage Evolving `Qwen3.5-9B` Persona LoRA ([`persona-lora-lifecycle.ts`](file:///home/greggles/metahuman/packages/core/src/persona-lora-lifecycle.ts#L1-L160), [MODELS_AND_LEARNING.md](file:///home/greggles/metahuman/docs/robot/MODELS_AND_LEARNING.md#L34-L45)):**
   - **Stage 1 (`bootstrap_prompt`):** On first boot, zero lived data exists. `globalSettings.includePersonaSummary: true` injects the bootstrap seed (`profiles/Ainekio/persona/core.json` via `PersonaFormatterNode`) into *both* conversation and embodied action selection (`messages[1].persona_prompt`).
   - **Stage 2 (`accumulating_experience`):** Attributed conversations, actions, perceptions, reflections, and dreams accumulate in buffers and `memory/episodic/` while Sleep curates training pairs toward `minimumTrainableSamples`.
   - **Stage 3 (`lora_graduated`):** Sleep's `train-personalization` fits a 4-bit QLoRA on `Qwen3.5-9B` ([`train_unsloth.py`](file:///home/greggles/metahuman/docker/runpod-trainer/train_unsloth.py)), exports `adapter.F16.gguf`, validates held-out loss (`candidateLoss <= baselineLoss`), activates the Persona LoRA, and **automatically flips `includePersonaSummary: false`**—retiring static prompt injection.
   - **Stage 4 (`continual_sleep_evolution`):** Indefinitely across future Sleep cycles, the Psychotherapist reviews new lived experience and retrains/promotes evolved Persona LoRA weights whenever `minimumNewSamples`, `cooldownHours`, and held-out loss gates pass.
3. **Orthogonal Request-Local Multi-LoRA Co-Loading ([`model-router.ts`](file:///home/greggles/metahuman/packages/core/src/model-router.ts#L310-L345)):**
   - On `Qwen3.5-9B` embodied tool turns, `model-router.ts` co-loads **both** the Character weights and the Procedural Tool-Syntax weights simultaneously: `[{ path: personaAdapter, scale: 1 }, { path: toolLoopAdapter, scale: 1 }]`.
   - On non-tool conversational or reflective turns (`Dual Mode`, structured assessments), it scales `toolLoopAdapter` to `0` (`[{ path: personaAdapter, scale: 1 }, { path: toolLoopAdapter, scale: 0 }]`), preserving one resident `9B` model across all cognitive roles without cross-contaminating outputs.

### 4.5 Tier 5 — Global Workspace, Reason & Conscious Choice (`environment-mode.json` & *The Why*)

All conscious embodied perception, dialogue, physical event comprehension, and multi-step decision-making converge inside **one unified 17-node cognitive graph**: [`etc/cognitive-graphs/environment-mode.json`](file:///home/greggles/metahuman/etc/cognitive-graphs/environment-mode.json) ([COMPANION_BEHAVIOR.md](file:///home/greggles/metahuman/docs/robot/COMPANION_BEHAVIOR.md#L181-L201)).

- **Single Continuous Mind Across All Entry Origins:**
  - `origin: "human"` (spoken microphone STT or typed chat),
  - `origin: "body_event"` (routed unconditionally by [`resolveBodyEventGraph`](file:///home/greggles/metahuman/packages/core/src/environment-interface/body-events.ts#L1-L9) for `wake`, `rapid_movement`, `tipped`, `servo_stall`), and
  - `origin: "autonomy"` (escalated by `SubconsciousCore` via `robot-autonomy-controller-mode.json`)
  all enter `Turn Input` in `environment-mode.json`.
- **Preemption & Goal Continuity on Physical Disruption ([`queue-system.ts`](file:///home/greggles/metahuman/packages/core/src/queue/queue-system.ts#L173-L185), [`execution-engine.ts`](file:///home/greggles/metahuman/packages/core/src/queue/execution-engine.ts#L592-L626)):**
  - When a physical disruption (`rapid_movement`, `tipped`, `servo_stall`) arrives while Ainekio is mid-task, `isPhysicalDisruptionBodyEventTask` cleanly supersedes the active motion execution, stops locomotion in standing `hold`, and records the interrupted objective in `ForegroundMindState.parkedObjectiveSummary` (`"Interrupted by physical body event (...)"`) so the incoming `body_event` turn knows *exactly what Ainekio was trying to do* the instant before it was picked up or bumped!
- **Selective Deliberative Thinking (`enableThinking`) & Live VLM Grounding ([`context-builder.node.ts`](file:///home/greggles/metahuman/packages/core/src/nodes/environment/context-builder.node.ts#L640-L765)):**
  - Ordinary `simple_chat` and `embodied_reply` turns run with `enableThinking: false` for snappy conversational latency.
  - `multi_step_loop`, `origin: "autonomy"`, `origin: "body_event"`, and `delegatePlanning` escalations run with `enableThinking: true` and inline `<= 448×336` `observation.visual` VLM image projection (`evictSupersededStepImages` keeping the active visual working window bounded).
- **The 6 Native Embodied Tools:** `sense_environment`, `move_body`, `control_posture_or_expression`, `speak_aloud`, `delegate_operator`, and `complete_or_park_objective` ([BODY_CAPABILITIES.md](file:///home/greggles/metahuman/docs/robot/BODY_CAPABILITIES.md#L110-L117)).
- **Visible Two-Node `TTS Output` Separation (`Outward Speech` vs. `Private Inner Thought`):**
  - Enforced by [`tts.node.ts`](file:///home/greggles/metahuman/packages/core/src/nodes/output/tts.node.ts) and [`tts-node-ownership.spec.ts`](file:///home/greggles/metahuman/packages/core/src/tts-node-ownership.spec.ts), *no* hidden TypeScript function can emit audio outside a visible `nodeType: "tts"` graph node.
  - `Conversation TTS Output` (`tts-out`, `defaultMode: "conversation"`) speaks outward dialogue and intentional muttering aloud (`Switch Stage 1` in `etc/voice.json`: `Off / Browser / Body Control` → `Switch Stage 2` in Body Control `speech-output.json`: `robot / computer`).
  - `Speak Thoughts Aloud (Dev) TTS Output` (`tts-thinking-out`, `defaultMode: "inner"`) stays wired from `Inner Dialogue Buffer` on the graph canvas with **`muted: true`** by default across `environment-mode.json` and all 5 inner-thought graphs (`robot-autonomy-controller-mode.json`, `train-of-thought.json`, `reflector-mode.json`, `dreamer-mode.json`, `desire-executor.json`), preserving full written `inner` thought continuity and one-click Flow Editor debug audibility while keeping private reasoning silent in everyday life ([ROBOT_BIBLE.md](file:///home/greggles/metahuman/docs/robot/ROBOT_BIBLE.md#L149-L176)).

### 4.6 Tier 6 — Premeditation, Dreams & Self-Authorship (8-Stage Sleep Workflow, Psychotherapist & 3 Goal Horizons)

A coherent mind requires **temporal horizon separation** ([ROBOT_BIBLE.md](file:///home/greggles/metahuman/docs/robot/ROBOT_BIBLE.md#L240-L278), [COMPANION_BEHAVIOR.md](file:///home/greggles/metahuman/docs/robot/COMPANION_BEHAVIOR.md#L162-L180)):

1. **Horizon 1 — Short-Term Embodied Goals (`Seconds to Minutes`, `ForegroundMindState` & `ExecutionObjective`):** Immediate room-scoped pursuits (inspecting a box, exploring an open doorway, stretching from stillness boredom, chatting with Greg). Scoped to the active `(sessionId, robotId)` environment so switching between the physical attic and simulator naturally retires old room props.
2. **Horizon 2 — Long-Horizon Agency Desires (`Days to Weeks`, `state/agency/`):** Cross-session life and relationship themes (helping ease an owner's busy week, researching a hardware upgrade, building a shared routine). Synthesized, nurtured, and planned **exclusively during Sleep or offline/sleep-window downtime**—never on awake embodied startup. During waking floor life, unapproved desire cues are noted passively in `cueRecalledDesires`, and only already-`approved` desires execute.
3. **Horizon 3 — Standing Persona Goals & Values (`Weeks to Months`, `persona/core.json`):** Edited solely by the **Psychotherapist LLM** (`psychoanalyzer`).

When Ainekio enters the **8-Stage Sleep Workflow** ([`sleep-workflow.ts`](file:///home/greggles/metahuman/packages/core/src/queue/sleep-workflow.ts#L30-L85)), these tiers consolidate in strict causal sequence:
1. `organize-memory` (`agent.organizer`) → tags raw episodic records.
2. `review-persona` ([`psychoanalyzer/core.ts`](file:///home/greggles/metahuman/brain/agents/psychoanalyzer/core.ts#L220-L490), `userInputOnly: false`) → Psychotherapist reviews Ainekio's own conversations, actions, reflections, and dreams, updates `persona/core.json` + `persona/insights.json`, and writes an attributed `therapy_session` episodic synthesis (never confusing facts about the human owner with Ainekio's own biography).
3. `curate-memory` (`agent.curator`) → builds verified `assistant-continuation` SFT training pairs (`Environment` mode teaches Ainekio's replies; `Dual` mode teaches Greg's human replies).
4. `curate-environment-decisions` (`agent.environment-training-curator`) → stages human-reviewable action-selector proposals without unreviewed weight activation.
5. `train-personalization` (`training.personalization`) → trains, evaluates (`candidateLoss <= baselineLoss`), and graduates/promotes the `Qwen3.5-9B` Persona LoRA (`adapter.gguf`).
6. `run-desire-agent` (`agent.desire-generator`) → generates and nurtures long-horizon Agency desires with bounded token budgets and zero self-reinforcement from autonomous retries.
7. `dream` (`agent.dreamer`, [`dreamer-mode.json`](file:///home/greggles/metahuman/etc/cognitive-graphs/dreamer-mode.json)) → weaves surreal, attributed overnight dreams from remembered episodes, feeding emotional tone into waking inner life without ever being stored as physical fact.
8. `rebuild-index` (`vector.index-build`) → refreshes `qwen3-embedding-0.6b` semantic recall indexes (`indexContentMode: all` with speaker attribution).

---

## 5. Empirical Lessons from the Physical Floor: Six Boundary-Violation Post-Mortems

Theory becomes unmistakable when a 12-servo quadruped actually walks across a living room. Every major behavioral failure uncovered during our audit cycles traced back to a **violation of the 6-Tier Consciousness Taxonomy**—where an engineer or earlier agent coded an automatic reflex or isolated script in a low tier instead of routing truthful state to the conscious mind.

### 5.1 Case Study 1: The `"Hello, I am Ainekio"` Startup Amnesia Trap
- **Observed Symptom on the Physical Robot:** Every time the robot powered on, it stood up and announced variations of *"Hello! I am Ainekio..."*—even in an empty room, or five minutes after a long conversation with its owner.
- **Root Philosophical & Code Flaw:** Startup `wake` events were routed to a separate, context-stripped graph (`etc/cognitive-graphs/robot-wake-up-mode.json`) whose hardcoded prompt explicitly instructed the model to introduce itself, completely cut off from `Conversation History`, `Inner Dialogue`, and live `448×336` camera pixels. In Jones & Bergen's Turing Test taxonomy, repetitive canned self-introduction is the single most obvious machine tell.
- **Architectural Repair (Cycle 17):** Retired and deleted `robot-wake-up-mode.json`. Routed `wake` through [`resolveBodyEventGraph`](file:///home/greggles/metahuman/packages/core/src/environment-interface/body-events.ts#L7-L9) directly into unified `environment-mode.json` (`origin: "body_event"`, `enableThinking: true`) with Body Control's fresh startup camera frame projected inline and `0` self-intro strings in `tool-loop v15`. Now, if the room is empty, Ainekio wakes up quietly and notes the room in private inner thought; if Greg is standing in front of it, it greets him with natural continuity from their recent shared history.

### 5.2 Case Study 2: Falling Down the Stairs and Quoting Your Gyroscope
- **Observed Symptom on the Physical Robot:** Whenever the owner picked Ainekio up to move it clear of furniture, the robot blurted out context-blind sensor remarks about rapid acceleration or internal IMU movement, with zero awareness of what it had just been doing or where it had been placed.
- **Root Philosophical & Code Flaw:** `rapid_movement`, `tipped`, and `servo_stall` were shunted into an isolated `0.8B` reflex graph (`etc/cognitive-graphs/fast-body-event-mode.json`) that received raw IMU telemetry strings (`accel_mps2`, `gyro_dps`) without `Conversation History`, `ForegroundMind` active goals, Persona LoRA, or a camera tool. It violated **Global Neuronal Workspace Theory** by letting a spinal reflex talk through the mouth without notifying the conscious mind.
- **Architectural Repair (Cycle 17):** Retired and deleted `fast-body-event-mode.json` and `fast-body-event.node.ts`. All physical disruptions now supersede in-flight motion via [`isPhysicalDisruptionBodyEventTask`](file:///home/greggles/metahuman/packages/core/src/queue/queue-system.ts#L173-L185), save the interrupted pursuit into `ForegroundMindState.parkedObjectiveSummary` ([`execution-engine.ts`](file:///home/greggles/metahuman/packages/core/src/queue/execution-engine.ts#L592-L626)), and enter unified `environment-mode.json` (`9B` VLM + Persona LoRA), where Ainekio inspects the live camera frame (`sense_environment(inspect_frame: true)`) to see *where it was moved* and reacts in human-scale situational terms (*"Oh—looks like you moved me over by the desk while I was heading toward the hallway"*).

### 5.3 Case Study 3: The C/Python `1.8 s` Roomba Reverse-and-Ram Loop
- **Observed Symptom on the Physical Robot:** When Ainekio walked into a wall, chair leg, or tripod, it backed up slightly and then immediately walked straight forward into the exact same obstacle over and over again.
- **Root Philosophical & Code Flaw:** Hidden inside Tier 1 were two hardcoded automatic "unsnag" state machines: `MICRODUCK_UNSNAG_REVERSE_X` in ESP32-P4 firmware ([`body.c`](file:///home/greggles/Ainekio/Slave/firmware/esp32p4-wifi6/main/body.c)) and `NEURAL_WALK_UNSNAG_TWIST` (`[-0.45, 0.0, 0.0]` for `1.8 s`) in the host gateway ([`service.py`](file:///home/greggles/Ainekio/Master/gateway/server/service.py)). Neither Tier 1 controller had eyes or a concept of walls: after backing up for `1.8 s`, it blindly restored the forward command `cmd_twist`, ramming the wall indefinitely while hiding the collision from Tier 5! Additionally, Tier 2 had a hardcoded `obstacleAvoidanceTurn` (`forward: 25, turn: ±70`) in `active-task.ts`.
- **Architectural Repair (Cycle 17):** Deleted all three blind reflex loops across `body.c`, `service.py`, and `active-task.ts`, and tightened zero-progress stall detection to `3.5 s` (`4` samples). Now Tier 1 and Tier 2 obey a clean rule: **execute one requested primitive, and if impeded (`< 0.30 m` 3D floor protrusion or `3.5 s` stall), stop in powered standing `hold` and report honest telemetry**. Tier 5 (`Qwen3.5-9B` VLM) then visually inspects *what* blocked it and chooses an intelligent path.

### 5.4 Case Study 4: The 2D Bullseye Backup-Then-Walk-Forward Paradox
- **Observed Symptom on the Physical Robot:** When asked simply to *"back up"*, Ainekio walked backward—and then immediately walked *forward* again in the exact same motion sequence!
- **Root Philosophical & Code Flaw:** Tier 2 (`active-task.ts`) modeled a linear `walk(direction: "back", distance_m: 0.20)` as homing onto a 2D `(targetX, targetY)` floor point. When a quadruped gait cycle carried the body `0.26 m` backward (overshooting `0.20 m` by `6 cm`), the 2D point-homing controller computed that the target coordinate was now *in front* of the robot, flipped `forward` from `-60` to `+60`, and marched forward to hit the mathematical bullseye!
- **Architectural Repair (Cycle 17):** Replaced 2D bullseye point-homing on linear `distance` steps with **1D along-track projection** onto the starting travel unit vector plus initial-heading hold ([`active-task.ts`](file:///home/greggles/metahuman/packages/core/src/environment-interface/active-task.ts#L343-L405)). Once `alongTrackMetres >= goal.metres - tolerance`, the primitive completes cleanly in standing `hold` and **never** inverts `forward` sign.

### 5.5 Case Study 5: The Awake `Desire Generator` Hijack
- **Observed Symptom on the Physical Robot:** Turning on `Full Auto` left the physical robot standing motionless while the backend churned on `Desire Generator`, eventually crashing `llama.cpp` with a `678,509`-token prompt exceeding the `262,144`-token context window.
- **Root Philosophical & Code Flaw:** Two boundaries failed simultaneously: (1) Tier 6 long-horizon life reflection (`desire-agent`, meant for multi-week themes consolidated during **Sleep / offline downtime**) was allowed to trigger as the very first action of an awake embodied robot instead of Tier 3/5 short-term room curiosity and stillness boredom; and (2) `desire-generator` concatenated unbounded historical memory dumps without token budgeting.
- **Architectural Repair (Cycles 9–12):** Enforced strict **Awake Embodied vs. Sleep/Downtime Horizon Separation** in `SubconsciousCore` (`train_subconscious_core.py`, `neural-kernel.ts`) and bounded input token budgets in `desire-generator`. Awake `Full Auto` now runs at `5 Hz` on CPU over `evolveHomeostaticAffect` stillness boredom, spatial curiosity, and social presence—never launching `Desire Generator` batch scans on startup ([ROBOT_BIBLE.md](file:///home/greggles/metahuman/docs/robot/ROBOT_BIBLE.md#L199-L261)).

### 5.6 Case Study 6: Un-Grounded Symbols (`"GPS"`, Phantom Detections, Servo Collapse)
- **Observed Symptom on the Physical Robot:** Earlier `tool-loop` adapters occasionally muttered `"Checking GPS"`, claimed to see objects that were unverified COCO background misfires (such as an indoor `"fire hydrant"` or `"skateboard"` from passive `RT-DETRv2`), or called `move_body(mode: "stop", release_servos: true)` mid-stall so the robot collapsed onto its belly.
- **Root Philosophical & Code Flaw:** Classic violations of **Harnad's Symbol Grounding Problem**: text-only synthetic SFT trajectories had taught the LoRA ungrounded verbal habits and dangerous stop arguments that contradicted the V2 hardware contract.
- **Architectural Repair (Cycles 13–17):** Enforced hardware capability grounding (`embodied_tool_dispatch` blocks `release_servos: true` unless explicitly requested by a human), treated passive `RT-DETRv2` tracks strictly as unverified spatial hints requiring `Qwen3.5-9B` `sense_environment(inspect_frame: true)` visual confirmation, and purified [`generate-tool-loop-trajectories.ts`](file:///home/greggles/metahuman/brain/training/environment-action-selector/generate-tool-loop-trajectories.ts) (`tool-loop v15`: `3,034` dev / `456` eval trajectories with `0` `"GPS"`, `0` `"Hello, I am Ainekio"`, `0` bad servo releases, `0` raw gyroscope field recitations, and explicit `why`-before-action visual destination selection).

---

## 6. Consolidated Bibliography & Cross-Repository Source Map

### 6.1 Academic & Scientific References (Verified Direct Links)

1. **Turing, A. M. (1950).** *"Computing Machinery and Intelligence."* *Mind*, 59(236), 433–460. [https://doi.org/10.1093/mind/LIX.236.433](https://doi.org/10.1093/mind/LIX.236.433)
2. **Harnad, S. (1990).** *"The Symbol Grounding Problem."* *Physica D: Nonlinear Phenomena*, 42(1–3), 335–346. [https://doi.org/10.1016/0167-2789(90)90087-6](https://doi.org/10.1016/0167-2789(90)90087-6) · Preprint: [https://arxiv.org/abs/cs/9906002](https://arxiv.org/abs/cs/9906002)
3. **Harnad, S. (1991).** *"Other bodies, other minds: A machine incarnation of an old philosophical problem"* (**The Total Turing Test**). *Minds and Machines*, 1(1), 43–54. [https://eprints.soton.ac.uk/id/eprint/253379/](https://eprints.soton.ac.uk/id/eprint/253379/)
4. **Jones, C. R., & Bergen, B. K. (2025).** *"Large Language Models Pass the Turing Test."* UC San Diego. [https://arxiv.org/abs/2503.23674](https://arxiv.org/abs/2503.23674) ([https://doi.org/10.48550/arXiv.2503.23674](https://doi.org/10.48550/arXiv.2503.23674))
5. **Jones, C. R., & Bergen, B. K. (2024).** *"People cannot distinguish GPT-4 from a human in a Turing test."* [https://arxiv.org/abs/2405.08007](https://arxiv.org/abs/2405.08007)
6. **Dehaene, S., Kerszberg, M., & Changeux, J.-P. (1998).** *"A neuronal model of a global workspace in effortful cognitive tasks."* / *Experimental Brain Research* & *Neuron* review (**Global Neuronal Workspace Hypothesis**, Mashour, Roelfsema, Changeux, & Dehaene, 2020): [https://pmc.ncbi.nlm.nih.gov/articles/PMC7063384/](https://pmc.ncbi.nlm.nih.gov/articles/PMC7063384/) · [https://link.springer.com/article/10.1007/s002210050467](https://link.springer.com/article/10.1007/s002210050467)
7. **Bengio, Y. (2017).** *"The Consciousness Prior."* [https://arxiv.org/abs/1709.08568](https://arxiv.org/abs/1709.08568)
8. **Damasio, A., & Damasio, H. (2022).** *"Homeostatic feelings and the biology of consciousness."* *Brain*, 145(7), 2231–2235. [https://academic.oup.com/brain/article/145/7/2231/6604245](https://academic.oup.com/brain/article/145/7/2231/6604245)
9. **Damasio, A., & Damasio, H. (2024).** *"Homeostatic Feelings and the Emergence of Consciousness."* *Journal of Cognitive Neuroscience*, 36(8), 1653–1659. [https://direct.mit.edu/jocn/article/36/8/1653/119934/Homeostatic-Feelings-and-the-Emergence-of-Consciousness](https://direct.mit.edu/jocn/article/36/8/1653/119934/Homeostatic-Feelings-and-the-Emergence-of-Consciousness)
10. **McClelland, J. L., McNaughton, B. L., & O'Reilly, R. C. (1995).** *"Why there are complementary learning systems in the hippocampus and neocortex: Insights from the successes and failures of connectionist models of learning and memory."* *Psychological Review*, 102(3), 419–457. [https://doi.org/10.1037/0033-295X.102.3.419](https://doi.org/10.1037/0033-295X.102.3.419)
11. **Friston, K. (2010).** *"The free-energy principle: a unified brain theory?"* *Nature Reviews Neuroscience*, 11(2), 127–138. [https://doi.org/10.1038/nrn2787](https://doi.org/10.1038/nrn2787)
12. **Brooks, R. A. (1991).** *"Intelligence without representation."* *Artificial Intelligence*, 47(1–3), 139–159. [https://doi.org/10.1016/0004-3702(91)90053-M](https://doi.org/10.1016/0004-3702(91)90053-M) · PDF: [https://people.csail.mit.edu/brooks/papers/representation.pdf](https://people.csail.mit.edu/brooks/papers/representation.pdf)
13. **Dautenhahn, K. (2007).** *"Socially intelligent robots: dimensions of human–robot interaction."* *Philosophical Transactions of the Royal Society B*, 362(1480), 679–704. [https://pmc.ncbi.nlm.nih.gov/articles/PMC2346526/](https://pmc.ncbi.nlm.nih.gov/articles/PMC2346526/)
14. **Bickmore, T. W., & Picard, R. W. (2005).** *"Establishing and maintaining long-term human-computer relationships."* *ACM Transactions on Computer-Human Interaction (TOCHI)*, 12(2), 293–327. [https://doi.org/10.1145/1067860.1067867](https://doi.org/10.1145/1067860.1067867)
15. **Breazeal, C. (2003).** *"Toward sociable robots."* *Robotics and Autonomous Systems*, 42(3–4), 167–175. [https://www.sciencedirect.com/science/article/pii/S0921889002003731](https://www.sciencedirect.com/science/article/pii/S0921889002003731)
16. **Horvitz, E. (1999).** *"Principles of mixed-initiative user interfaces."* *Proceedings of the SIGCHI Conference on Human Factors in Computing Systems (CHI '99)*, 159–166. [https://www.microsoft.com/en-us/research/publication/principles-mixed-initiative-user-interfaces/](https://www.microsoft.com/en-us/research/publication/principles-mixed-initiative-user-interfaces/)
17. **Ryan, R. M., & Deci, E. L. (2000).** *"Self-determination theory and the facilitation of intrinsic motivation, social development, and well-being."* *American Psychologist*, 55(1), 68–78. [https://selfdeterminationtheory.org/SDT/documents/2000_RyanDeci_SDT.pdf](https://selfdeterminationtheory.org/SDT/documents/2000_RyanDeci_SDT.pdf)

### 6.2 Canonical Repository Source Map

#### Ainekio OS / MetaHuman OS (`/home/greggles/metahuman`)
- **Design Constitution & Architecture Contracts:**
  - [ROBOT_BIBLE.md](file:///home/greggles/metahuman/docs/robot/ROBOT_BIBLE.md) — Core purpose, 6 non-negotiable architectural laws, `why`-before-action, and actuator-vs-mind boundaries.
  - [COMPANION_BEHAVIOR.md](file:///home/greggles/metahuman/docs/robot/COMPANION_BEHAVIOR.md) — 7 companion evaluation principles, HRI research table, 3 autonomy modes, 8-stage Sleep lifecycle, and unified 17-node `Environment Mode`.
  - [BODY_CAPABILITIES.md](file:///home/greggles/metahuman/docs/robot/BODY_CAPABILITIES.md) — `Microduck` / `NeuralPose` boundaries, 6 native tools, ER2-inspired `448×336` VLM + `MoGe-2` 3D floor-plane grounding, two-stage TTS switch chain, and unified context-aware body events.
  - [MODELS_AND_LEARNING.md](file:///home/greggles/metahuman/docs/robot/MODELS_AND_LEARNING.md) — 4-stage Persona LoRA lifecycle, `lora-scaled` multi-LoRA co-loading, `SubconsciousCore`, and SFT trajectory grounding laws.
  - [SYSTEM_ARCHITECTURE.md](file:///home/greggles/metahuman/docs/robot/SYSTEM_ARCHITECTURE.md) & [QUALIFICATION.md](file:///home/greggles/metahuman/docs/robot/QUALIFICATION.md) — End-to-end wiring, ownership invariants, and 4 Golden Qualification Gates.
  - [COMPANION_NOTEBOOK.md](file:///home/greggles/metahuman/docs/investigations/COMPANION_NOTEBOOK.md) — Chronological engineering & live physical-robot audit ledger across Cycles 1–17.
- **Tier 3 Subconscious Neural Governor (`5 Hz`, `15.05M` parameters):**
  - [subconscious_core_v1.manifest.json](file:///home/greggles/metahuman/out/subconscious-governor/active/subconscious_core_v1.manifest.json) — Installed ONNX architecture & tensor manifest (`15,046,213` params).
  - [foreground-mind.ts](file:///home/greggles/metahuman/packages/core/src/subconscious-governor/foreground-mind.ts#L1011-L1088) — `ForegroundMindState`, `evolveHomeostaticAffect`, `parkedObjectiveSummary`, and `cueRecalledDesires`.
  - [neural-kernel.ts](file:///home/greggles/metahuman/packages/core/src/subconscious-governor/neural-kernel.ts), [token-bus.ts](file:///home/greggles/metahuman/packages/core/src/subconscious-governor/token-bus.ts), [live-runtime.ts](file:///home/greggles/metahuman/packages/core/src/subconscious-governor/live-runtime.ts), [parallel-reflex.ts](file:///home/greggles/metahuman/packages/core/src/environment-interface/parallel-reflex.ts), and [train_subconscious_core.py](file:///home/greggles/metahuman/brain/training/subconscious-governor/train_subconscious_core.py).
- **Tier 4, 5 & 6 Global Workspace, Persona LoRA & Sleep Consolidation:**
  - [environment-mode.json](file:///home/greggles/metahuman/etc/cognitive-graphs/environment-mode.json) & [robot-autonomy-controller-mode.json](file:///home/greggles/metahuman/etc/cognitive-graphs/robot-autonomy-controller-mode.json) — Unified 17-node Global Workspace and 11-node Salience Governor graphs.
  - [context-builder.node.ts](file:///home/greggles/metahuman/packages/core/src/nodes/environment/context-builder.node.ts), [body-events.ts](file:///home/greggles/metahuman/packages/core/src/environment-interface/body-events.ts), [active-task.ts](file:///home/greggles/metahuman/packages/core/src/environment-interface/active-task.ts), [vlm-image.ts](file:///home/greggles/metahuman/packages/core/src/environment-interface/vlm-image.ts), [queue-system.ts](file:///home/greggles/metahuman/packages/core/src/queue/queue-system.ts), [execution-engine.ts](file:///home/greggles/metahuman/packages/core/src/queue/execution-engine.ts), and [tts.node.ts](file:///home/greggles/metahuman/packages/core/src/nodes/output/tts.node.ts).
  - [persona-lora-lifecycle.ts](file:///home/greggles/metahuman/packages/core/src/persona-lora-lifecycle.ts), [model-router.ts](file:///home/greggles/metahuman/packages/core/src/model-router.ts), [sleep-workflow.ts](file:///home/greggles/metahuman/packages/core/src/queue/sleep-workflow.ts), [psychoanalyzer/core.ts](file:///home/greggles/metahuman/brain/agents/psychoanalyzer/core.ts), and [generate-tool-loop-trajectories.ts](file:///home/greggles/metahuman/brain/training/environment-action-selector/generate-tool-loop-trajectories.ts).

#### Body Control, Perception & V2 Firmware (`/home/greggles/Ainekio`)
- **ESP32-P4 V2 Firmware & 50 Hz `Microduck` Gait:**
  - [body.c](file:///home/greggles/Ainekio/Slave/firmware/esp32p4-wifi6/main/body.c), [controller_motion.c](file:///home/greggles/Ainekio/Slave/firmware/esp32p4-wifi6/main/controller_motion.c), and [microduck.c](file:///home/greggles/Ainekio/Slave/software/models/v2-12servo/microduck.c).
  - [microduck_mdp.py](file:///home/greggles/Ainekio/Master/gateway/neural_gait/microduck_mdp.py) & [microduck_policy.py](file:///home/greggles/Ainekio/Master/gateway/neural_gait/microduck_policy.py) — RL MDP with pure-turn-in-place zero-drift, 4-foot stance-centroid centering, and bidirectional cord step-over clearance.
- **50 Hz `NeuralPose` Closed-Loop Freestyle Policy & Host Gateway:**
  - [executor.py](file:///home/greggles/Ainekio/experiments/freestyle/neural_pose/executor.py) & [mdp.py](file:///home/greggles/Ainekio/experiments/freestyle/neural_pose/mdp.py) — Closed 4-bar manifold residual policy over 4th-wire shaft feedback and IMU attitude.
  - [service.py](file:///home/greggles/Ainekio/Master/gateway/server/service.py), [body_events.py](file:///home/greggles/Ainekio/Master/gateway/body_events.py), and [depth_motion.py](file:///home/greggles/Ainekio/Master/gateway/depth_motion.py) — Gateway controller, external-handling event discrimination, and `MoGe-2` + Lucas-Kanade/RANSAC ground-plane tracking.

