# Companion qualification

[Robot Bible](ROBOT_BIBLE.md) defines the intended companion. This page connects
representative user-visible functions to their existing owners and tests. It is
a guide to selecting evidence, not a new runner, runtime gate or claim that the
robot currently passes these scenarios.

Use the [companion design guidelines](COMPANION_BEHAVIOR.md#companion-design-guidelines)
to define the relational outcome, and
[everyday companion evaluation](#everyday-companion-evaluation) to observe it
across repeated encounters alongside the capability checks below.

The local cleanup diary records dated findings, repairs and evidence
from the owner-requested system cleanup; it does not redefine these contracts.

## Evidence levels

| Evidence | What it establishes |
| --- | --- |
| Owner intent | The desired behavior; implementation may still be incomplete |
| Source/configuration | What the inspected code and settings express |
| Software test | The tested transition under its stated fixtures and simulated dependencies |
| Model evaluation | Decisions from the specified model, prompt and supplied evidence |
| Live software | A result observed in the identified running services |
| Physical observation | A result observed on the identified body and installed firmware |

A passing layer does not imply the next. Missing evidence remains unverified;
a recorded failure remains a failure until a relevant retest establishes otherwise.
Dated statements about a disassembled body, serving model, active mode or repaired
fault describe their original conditions and must be refreshed before reuse.

## Representative scenarios

These are development scenarios, not prescribed robot behavior. Use the cases
relevant to the requested change, including the actual failure and an interacting
case. The links identify existing coverage to inspect; they do not report fresh
passing results or imply complete coverage of a row.

| Observable scenario | Handoff and behavior to establish | Existing evidence entry points | Remaining live boundary |
| --- | --- | --- | --- |
| Request a movement on V2 | Semantic description → selected Freestyle generator/compiler → gateway → twelve-joint P4 execution and measured feedback; retain failure, cancellation and job identity | [Semantic motion](../../../Ainekio/tests/test_environment_motion_request.py), [Freestyle program contract](../../../Ainekio/experiments/freestyle/test_program.py), [Freestyle compact wire](../../../Ainekio/experiments/freestyle/test_compact_wire.py), [P4 body](../../../Ainekio/Slave/firmware/esp32p4-wifi6/tests/test_body.c), [feedback arrival](../../../Ainekio/Slave/firmware/esp32p4-wifi6/tests/test_servo_feedback_position.c); [commands below](#movement-and-v2-body-execution) | Live model decisions, installed calibration, loaded movement and physical achievement |
| Consume results without accumulating disposable state | Producer → durable consumer commit → acknowledgement → release; retained domain memory and unresolved outcomes survive | [Queue persistence](../../packages/core/src/queue/queue-persister.spec.ts), [execution retention](../../packages/core/src/durable-execution/store.spec.ts), [recovery](../../packages/core/src/durable-execution/recovery.spec.ts), [gateway receipts](../../../Ainekio/tests/test_action_receipts.py); [commands below](#retained-state-and-memory) | Long-running installed workload and its configured retention; test fixtures do not measure production growth |
| Speak to the robot and receive an appropriate reply | Body audio → Bridge/STT → `Turn Input` → `Loop Context Init` (`enableThinking: false` on Step 1 interactive `origin: "human"` turns and speech/expression-only Step 2+ continuations for immediate conversational responsiveness; zero multi-second `<think>` freeze) → `Embodied Reasoning Loop` (`persona` `Qwen4-35B-A3B` + Stage-3 Persona LoRA, or bootstrap `persona_prompt` in Stages 1–2) → `Embodied Tool Dispatch` → visible `TTS Output` / `Deliver Final Reply`; retain speaker and request identity | [Environment routing](../../packages/core/src/nodes/environment/request-routing.spec.ts), [context tool-loop init](../../packages/core/src/nodes/environment/context-tool-loop-init.spec.ts), [conversation delivery](../../packages/core/src/nodes/environment/conversation-delivery.spec.ts), [TTS node ownership](../../packages/core/src/tts/tts-node-ownership.spec.ts), [gateway speech](../../../Ainekio/tests/test_environment_speech.py) | Actual microphone/transcription, model interpretation and immediate audible response |
| Speak and move during the same interaction | Independent speech and movement progress; narration receives the relevant action evidence via `Embodied Tool Wait`; replacement speech uses its existing delivery owner | [Speech progress](../../packages/core/src/nodes/environment/speech-progress.spec.ts), [speech interruption](../../packages/core/src/queue/speech-interruption.spec.ts), [Bridge concurrency](../../brain/agents/environment-bridge/async-control.spec.ts) | Supported physical concurrency, speech timing and loaded motion |
| Change or stop an active request, including manual takeover, `-> Reactive`, shutdown, or reconnect | Preserve the original instruction, admitted work identity and actual outcomes through Core → gateway → simulated body; distinguish a stop request from original-motion termination; cancel autonomous walks on `-> Reactive`, graceful shutdown, or `> 8.0 s` orphan disconnect while preserving `< 8 s` transient drops | [Paired task/gateway suite](../../packages/core/src/environment-interface/active-task-gateway.spec.ts), [Ainekio harness](../../../Ainekio/tests/program_ownership_harness.py), [Bridge receipt/reconnect suite](../../brain/agents/environment-bridge/core-lifecycle.spec.ts) | Live model routing, network authentication and actual stopping; recovery must not replay a physical action |
| See something, discuss it, remember it and recall it later | Fresh image/evidence (`Qwen4-35B-A3B` `896×672` VLM + `MoGe-2` depth + `RT-DETRv2` / `SFace` ambient tracks) → `Loop Context Init` / `Embodied Tool Wait` → attributed conversation record → retrieval → appropriate later use | [Perception](../../packages/core/src/environment-interface/perception.spec.ts), [visual reads](../../packages/core/src/environment-interface/visual-read.spec.ts), [conversation memory](../../packages/core/src/memory/environment-conversation-memory.spec.ts), [memory attribution](../../packages/core/src/memory/memory-index-attribution.spec.ts) | Camera quality/freshness and useful semantic recall; a saved record alone does not qualify the complete loop |
| Pursue an autonomous intention and modulate continuously in flight | Continuous `5 Hz` (`200 ms`) `SubconsciousCore` neural governor ([golden rule](ROBOT_BIBLE.md#mandatory-agent-brief); `subconscious_core_v1` in [`packages/core/src/subconscious-governor/`](../../packages/core/src/subconscious-governor/) + [`robot-autonomy-controller-mode.json`](../../etc/cognitive-graphs/robot-autonomy-controller-mode.json), `usesLLM: false`) governs `Semi` `[0, 100]` integration and `Full` parallel modulation + deliberative dispatch, logs operational dispatches to `System Buffer` (`system_buffer`), coordinates non-blocking social/expressive acknowledgments alongside active motion, cue-recalls Agency desires, and feeds outcomes and memories back into live state | [Locked Golden Qualification](../../tests/qualification/autonomy-and-architecture-gate.spec.ts), [Subconscious live qualification](../../packages/core/src/subconscious-governor/subconscious-live-qualification.spec.ts), [Parallel reflex & park/resume](../../packages/core/src/environment-interface/parallel-reflex-and-park-resume.spec.ts), [Neural kernel](../../packages/core/src/subconscious-governor/neural-kernel.spec.ts), [Token bus](../../packages/core/src/subconscious-governor/subconscious-token-bus.spec.ts), [Causal companion pathways](../../packages/core/src/subconscious-governor/causal-companion-pathways.spec.ts), [Autonomy continuity](../../packages/core/src/nodes/robot-operator/autonomy-decision-continuity.spec.ts), [autonomy workflow](../../packages/core/src/nodes/robot-operator/autonomy-workflow.spec.ts) | Continuous closed-loop governance, mid-walk person acknowledgment without dropping the active search, cue-triggered desire recall, connected inner-to-embodied chains, and low GPU duty cycle |
| Sleep, produce inner activity and return to interaction | Existing Sleep owner admits enabled stages, records individual outcomes and handles user activity; dreams retain their attribution for later recall | [Sleep workflow](../../packages/core/src/queue/sleep-workflow.spec.ts), [Dreamer persistence](../../packages/core/src/nodes/dreamer/dreamer-persistence.spec.ts), [Daydreamer contract](../../packages/core/src/nodes/dreamer/daydreamer-contract.spec.ts) | Complete live cycle, recall/use of inner activity and return to awake interaction; body low-power state is separate |
| Learn from a reviewed experience | Original model input/output and outcome evidence → curation → mode-correct dataset → fitting/evaluation → authorized activation; persona facts retain their subject | [Training review](../../packages/core/src/nodes/environment/training-review.graph.spec.ts), [dataset](../../packages/core/src/training/training-dataset.spec.ts), [persona learning](../../packages/core/src/persona/persona-learning.spec.ts), [specialist evaluation](../../brain/training/environment-action-selector/README.md) | Better behavior after activation, held-out quality and absence of relevant regressions; a completed fit is insufficient |
| Receive a body event or use an external tool | Event/tool identity survives admission and result delivery; reaction, memory and speech follow the selected workflow's contract | [Body event routing](../../packages/core/src/environment-interface/body-events.spec.ts), [body-event admission](../../packages/core/src/api/handlers/body-event-admission.spec.ts), [tool use](../../packages/core/src/nodes/environment/tool-use.spec.ts) | Physical event/display behavior and actual tool-result delivery, separately from submission |

## Everyday companion evaluation

The [companion guidelines](COMPANION_BEHAVIOR.md#companion-design-guidelines)
are criteria for evaluating whole interactions and developing familiarity. A
successful command or plausible sentence establishes only part of that outcome.
Use ordinary situations relevant to the intended change, with repeated encounters
across days when continuity or personal fit is being evaluated. These scenarios
illustrate opportunities; they do not prescribe particular words or actions.

| Situation | Qualities to examine | Evidence to retain |
| --- | --- | --- |
| Greet or return to the companion | Responsiveness, continuity and personal fit | What the companion knew about the person and prior encounter; what it actually did; how the exchange developed and the person's response. |
| Work beside it on a familiar project, or share a quiet/heavy moment | Shared context, initiative, coherence and personal fit | Selected observations, persistent human-presence attribution outside the `62°` FOV, and relevant history; whether quiet co-presence, emotional restraint, or a timely check-in fit the moment without launching tone-deaf sector patrols or disrupting the person's activity. |
| Show it an object and discuss it | Shared context, reciprocity and coherence | The actual image or observation identity, what was said or inferred, and whether the person's explanation influenced the next contribution. |
| Resume an earlier topic or pursuit | Continuity and coherence | What was saved, selected, delivered and used; whether the follow-up matched the earlier encounter and any remaining uncertainty. |
| Play, explore or pursue a self-directed interest | Initiative and reciprocity | The chosen purpose and mode, actual activity and outcomes, the person's contributions, and how later choices used those outcomes. |
| Correct a misunderstanding or change direction | Responsiveness, reciprocity and continuity | The original error and correction, the subsequent behavior, and appropriate later use of the correction in a separate encounter. |

For each selected situation, record the initial context, evidence available to the
model, selected behavior, observed result and the person's assessment. Keep
reported experience such as enjoyment, feeling understood or worthwhile support
distinct from observed actions and inferred intent. For a comparison, identify
the versions and relevant model/configuration changes and repeat comparable
situations. Note familiarity and duration of use so an initial novelty response
is not mistaken for an enduring improvement. A single person's repeated use is
installation-specific evidence, not a general population study.

The [Godspeed questionnaire research](https://www.bartneck.de/publications/2009/measurementInstrumentsRobots/bartneckCroftKulicZogbiSORO2009.pdf)
(Bartneck, Kulić, Croft and Zoghbi, 2009) provides established measures of perceived
anthropomorphism, animacy, likeability, intelligence and safety. It can supplement
these observations, but does not establish reliable memory, physical safety or a
sustained companion relationship. Identify the instrument and any adaptations;
informal questions derived from these guidelines are not a validated scale.

Trace a shortfall through the existing owner for context, memory, model choice,
execution or delivery using the capability scenarios and architecture. Accurate
supplied evidence followed by an inappropriate model decision is a model-behavior
failure to report separately from missing or incorrect data. Record the evidence
and remaining uncertainty in the existing [result record](#recording-a-result).

## Selecting existing checks

[Root package scripts](../../package.json) are the maintained command owner.
`test:environment-graph`, `test:environment-perception`, `test:durable-execution`
and the relevant `validate:*` commands cover different portions of these paths.
`pnpm verify` runs registered workspace validation and the Site build. The
architecture checker detects its defined structural violations; it does not
qualify companion behavior.

### Static-vs-behavioral scope of `pnpm test:qualification`

`pnpm test:qualification` ([`tests/qualification/autonomy-and-architecture-gate.spec.ts`](../../tests/qualification/autonomy-and-architecture-gate.spec.ts), SHA-256 locked by [`docs/technical/qualification-lock.json`](../technical/qualification-lock.json)) is currently a **4-gate static structural & architecture lock**, not a runtime behavioral simulator. Passing `4/4` Golden Gates proves graph/schema/guardrail structure only; pair it with the behavioral suites below (and expand the locked harness in a dedicated qualification slice for proposed Gates 5–8):

| Contract surface | What `pnpm test:qualification` statically checks today (`autonomy-and-architecture-gate.spec.ts`) | Behavioral suite required today (and proposed locked Gate roadmap) |
| --- | --- | --- |
| Autonomy activation thresholds & timer ban (`Gate 1`) | `selectActivatedOperations` (`reactive` = `[]`, `semi` = `100%` only, `full` = top positive), `desire-agent` manual trigger (`allowedModes: ['semi', 'full']`), and zero standalone `interval` timers on `robot-operator` child stimuli | `pnpm validate:subconscious-governor`, `pnpm validate:autonomy-agency`, and [`subconscious-token-bus.spec.ts`](../../packages/core/src/subconscious-governor/subconscious-token-bus.spec.ts) (`role: "thought"` `meta.source` attribution & `role: "reasoning"` exclusion) |
| Graph executor resolution & Core handler registration (`Gate 2`) | All 21 `etc/cognitive-graphs/*.json` resolve node executors (`findMissingExecutors === []`) and `ExecutionEngine` registers the 10 core work handlers (paired with the **Purposeful Reasoning** lock prohibiting global `enableThinking: true` on interactive conversation/reactive turns or `--reasoning-budget` truncation caps, since multi-second pauses during conversation constitute a broken companion) | `pnpm test:environment-graph` and [`context-tool-loop-init.spec.ts`](../../packages/core/src/nodes/environment/context-tool-loop-init.spec.ts) (`enableThinking: false` on interactive `origin: "human"` Step 1, idle `body_event` turns without an interrupted goal, and speech/expression-only Step 2+ continuations; `enableThinking: true` with untruncated `reasoning-budget = -1` only on `origin: "autonomy"`, contemplative background workflows, interrupted active-goal/emergency `body_event` recovery, and Step 2+ `sense_environment` / `move_body` / `delegate_operator` / multi-step objective deliberation while keeping `<|im_start|>system` token-0 KV cache invariant) |
| Architecture map drift & owner-locked API (`Gate 3`) | `evaluateArchitectureGate` (`0` map/autonomy policy drift violations) and `GET /api/architecture/live` `403` rejection for `guest` | **Proposed Gate 5 (Bundled Kiolec & inner-before-outward TTS FIFO):** `pnpm validate:tts-synthesis`, [`kiolec.spec.ts`](../../packages/core/src/tts/kiolec.spec.ts) (workspace `ROOT` / `AINEKIO_ROOT` `kiolec-native.c` resolution), and [`speech-interruption.spec.ts`](../../packages/core/src/queue/speech-interruption.spec.ts) (`tts-thinking-out -> tts-out` `kind: "control"` FIFO) |
| Single-action Core → Python adapter translation (`Gate 4`) | `prepareEnvironmentCommand` (`move`, `stop`, `captureImage`, `requestMotion`, `faceExpression`) translates cleanly through `Ainekio/Master/gateway/environment_adapter/translation.py` | **Proposed Gate 6 (Concurrent speech + `move_body` & `5 Hz` face dwell):** [`motion-request.spec.ts`](../../packages/core/src/nodes/environment/motion-request.spec.ts), [`active-task.spec.ts`](../../packages/core/src/environment-interface/active-task.spec.ts), [`parallel-reflex-and-park-resume.spec.ts`](../../packages/core/src/environment-interface/parallel-reflex-and-park-resume.spec.ts), and Ainekio [`test_utterance_coarticulator.py`](../../../Ainekio/tests/test_utterance_coarticulator.py)<br/>**Proposed Gate 7 (`--parallel 1` session mutex & `[Body event: <kind>]` prefix boundaries):** [`body-event-admission.spec.ts`](../../packages/core/src/api/handlers/body-event-admission.spec.ts) and [`context-tool-loop-init.spec.ts`](../../packages/core/src/nodes/environment/context-tool-loop-init.spec.ts)<br/>**Proposed Gate 8 (Stage-3 `>= 1500` + `behavioralCases` LoRA gate & `ReST^EM` hygiene):** [`training-automation.spec.ts`](../../packages/core/src/training/training-automation.spec.ts) and [`training-dataset.spec.ts`](../../packages/core/src/training/training-dataset.spec.ts) |

Not every linked test is in that chain. In particular, paired task/gateway
qualification is a separate invocation requiring `AINEKIO_SOFTWARE_TEST_GATEWAY`
to identify the paired Ainekio checkout. Its existing
[invocation and limits](../technical/environment-mode-performance.md)
remain documented with that implementation. It uses simulated model replies and
a simulated body; it does not establish live model decisions or physical motion.
Other focused suites must also be invoked explicitly when absent from the
maintained command being used. Inspect the current scripts before selecting work.

The optional [recorded-image gateway suite](../../packages/core/src/environment-interface/perception-gateway.spec.ts)
requires an explicitly selected recording, local weights, Python environment and
artifact directory. It is separate from ordinary perception unit/integration tests.
Reading or editing these documents does not call for starting models, services or
physical tests.

## Maintenance walkthroughs

Use these as concrete starting paths when repairing the named behavior. Read the
[core](ROBOT_BIBLE.md), [architecture](SYSTEM_ARCHITECTURE.md) and relevant contract,
then trace the implementation and check the current commands. A newcomer should
be able to name the intended result, surviving owner, affected consumers, removal
set and evidence without reconstructing the project's chat history. If a route
below is stale, correct it with the owning change.

These commands exercise existing software suites with simulated providers/body
or native host shims. They do not flash, activate models or move the robot. Run
Node commands from MetaHuman with its supported Node/dependencies; Python and CMake
commands from Ainekio with its existing test dependencies. They are focused
invocations, not a replacement for affected package-level checks or physical proof.

### Movement and V2 body execution

Start at [motion intent](BODY_CAPABILITIES.md#motion-and-posture), follow
`GatewayService.request_motion` → Freestyle executor/generator/compiler → P4 body
and feedback owners. Preserve the semantic route when manual library selection
changes. A compiler repair does not create another controller; a calibration
repair must preserve the [physical joint/unit contract](../../../Ainekio/docs/v2-12servo/SPECIFICATIONS.md#joints-units-and-calibration).
Run the owner tests for the layer changed, plus the adjacent handoff:

```sh
PYTHONPATH=.:Master:Slave/software:tests:experiments/freestyle python3 -B -m unittest tests.test_environment_motion_request experiments.freestyle.test_program experiments.freestyle.test_compact_wire
robot_test_build=$(mktemp -d /tmp/ainekio-body-tests.XXXXXX)
cmake -S Slave/firmware/esp32p4-wifi6/tests -B "$robot_test_build"
cmake --build "$robot_test_build" --target test_body test_servo_feedback_position -j2
/usr/bin/ctest --test-dir "$robot_test_build" --output-on-failure -R '^(body_execution|body_feedback_execution|servo_feedback_measured_arrival)$'
```

For a motion-model replacement, the software contract is only one boundary.
Follow [Freestyle's existing evaluation/deployment procedure](../../../Ainekio/experiments/freestyle/README.md)
and [learning intent](MODELS_AND_LEARNING.md): compare behavior with the incumbent,
retain dataset/model provenance and obtain activation authority. Lower loss or a
successful export alone does not qualify a replacement.

### Speech while movement continues

Follow [listening and speaking](BODY_CAPABILITIES.md#listening-and-speaking) through
Core speech delivery, Bridge and the gateway. Preserve independent progress and
the original action identities; narration must use actual action evidence.
Replacing speech must not cancel unrelated movement or become a global barrier.

```sh
pnpm validate:tts-synthesis
node --experimental-test-module-mocks --import tsx --test --test-concurrency=1 packages/core/src/tts/kiolec.spec.ts packages/core/src/nodes/environment/speech-progress.spec.ts packages/core/src/nodes/environment/motion-request.spec.ts packages/core/src/queue/speech-interruption.spec.ts brain/agents/environment-bridge/async-control.spec.ts
```

Run from Ainekio to verify `UtteranceCoarticulator` speech-onset expressive gating and concurrent locomotion staging:

```sh
PYTHONPATH=Master:Slave/software:.:tests python3 -B -m unittest tests.test_utterance_coarticulator
```

### Cancellation and reconnect

Follow the [handoff contract](SYSTEM_ARCHITECTURE.md#contracts-at-the-handoffs) from
Core execution through adapter admission to the original body receipt. Inspect
selection changes and manual takeover as well as ordinary cancellation. Reconnect
may redeliver an unacknowledged result; it must not repeat physical execution.

```sh
AINEKIO_SOFTWARE_TEST_GATEWAY=../Ainekio node --experimental-test-module-mocks --import tsx --test packages/core/src/environment-interface/active-task-gateway.spec.ts
```

Set the variable to the actual paired checkout when the repositories are not
siblings. The [harness](../../../Ainekio/tests/program_ownership_harness.py)
uses a simulated body and explicit model replies. It does not exercise live model
interpretation or network authentication.

**Current native tool-loop contract (`environment-mode.json`, 14 nodes):**
Environment Mode executes directly in 1 hop through `Turn Input`, `Robot State`,
`Recent Conversation`, `Loop Context Init`, `Embodied Reasoning Loop`
(native `Qwen4-35B-A3B` `896×672` VLM attaching the Stage-3/4 `Persona` LoRA via
`lora-scaled`—and optionally co-loading an evaluated `tool-loop` LoRA when configured—with
`0.8B` `Fast Triage` and `Fast One-Shot` retired), `Embodied Tool Dispatch`, `Conversation
TTS Output` (`tts-out`), `Inner Dialogue Buffer`, `Inner Dialogue Memory Saver`
(`inner-dialogue-saver`), `Speak Thoughts Aloud (Dev) TTS Output`
(`tts-thinking-out`), `Embodied Tool Wait`, `Deliver Final Reply`, `Conversation
Image Output` (`image-out`), and `Robot Status Out` (with `complete_or_park_objective`
as the sole terminal objective commit, replacing the retired standalone Goal Review
graph and retired `Task Context Builder` / `Task Decision` stages). When reconciling
paired harness fixtures (`active-task-gateway.spec.ts`), align expectations to the
current native tool-loop and `robot-active-task-mode.json` locomotion contracts
(`walk` / `relative_turn` with `MoGe-2` clearance, visible-detection `approach`
returning `target_not_visible` when absent, explicit cancellation on `-> Reactive`
or graceful shutdown, and `8.0 s` orphan walk lease) before claiming the combined
path is qualified.

Run from Ainekio for adapter receipt
delivery/recovery and pruning behavior:

```sh
PYTHONPATH=Master:Slave/software:tests python3 -B -m unittest tests.test_action_receipts
```

### Retained state and memory

Use the [state lifecycle table](SYSTEM_ARCHITECTURE.md#state-memory-and-learning)
to distinguish worker state, undelivered receipts, execution history and domain
memory. Trace normal consumption and reopening before deciding a record is orphaned.
If a producer retains unnecessary copies, repair that transition; do not clear
memories or add a second cleanup owner. Run the persistence/recovery tests and
memory attribution coverage for the corresponding boundaries:

```sh
node --experimental-test-module-mocks --import tsx --test --test-concurrency=1 packages/core/src/queue/queue-persister.spec.ts packages/core/src/durable-execution/store.spec.ts packages/core/src/durable-execution/recovery.spec.ts packages/core/src/memory/memory-index-attribution.spec.ts
```

For a performance or accumulation repair, also measure the actual affected
query/transition at representative volume. Passing these fixtures does not by
itself establish bounded disk use during a long-running installed workload.

### Full Auto and Semi-Auto engagement

For a live Full Auto test, observe whether Ainekio takes meaningful initiative
as a companion. Without prompting its next step, record what it chose, what it
had sensed or remembered that made the choice fit the moment, what progress
you observed, and how the outcome informed its next decision. A prompted
request such as “please stand” exercises command handling.

Use the [Active Operator and Subconscious Governor](COMPANION_BEHAVIOR.md#active-operator-and-subconscious-governor-contract)
and [Full Auto](COMPANION_BEHAVIOR.md#full-auto-continuity--owner-contract) contracts.
Verify all three autonomy modes through the locked qualification gate
(`pnpm test:qualification`) and unit suites:
- **`Reactive`:** `selectActivatedOperations(updates, 'reactive')` selects zero
  operations; switching into `Reactive` terminates active autonomous executions
  and stops in-flight autonomous movement.
- **`Semi-Auto`:** Operations start at `0%` on boot (connecting the body never
  bypasses `semiAssessmentMinutes`), integrate neural salience smoothly in `[0, 100]`
  and commit through `robot-autonomy-controller-mode.json` (`usesLLM: false`), triggering **only** at `100%` and resetting the triggered bar to `0%`.
- **`Full Auto`:** Establish continuous, causally connected companion activity and
  real-time adaptation without advancing a configured interval or supplying an
  external prompt:
  1. *Parallel mid-action responsiveness:* When a recognized person (`Greg`) or new
     cue appears in Body Control perception while an objective is running (e.g.,
     walking to find keys), verify the companion can acknowledge/greet or shift
     expression/gaze without aborting or going blind during the search, and can
     park and later resume objectives when directly interrupted.
  2. *Closed cognitive-embodied through-line:* Verify experiences chain across
     perception, memory, inner dialogue (`reflector`, `train-of-thought`, waking
     `dreamer`, overnight `sleep` dreams), `mood` shifts, `desire-agent`
     formation and cue-triggered recall, and embodied action (`environment-mode.json`).
  3. *Failure disqualifiers:* Going unresponsive to human speech, arrival, or
     physical body disruptions, launching imperative room-sector patrols that
     ignore immediate conversational/physical context, going blind to live
     perception while moving, repeating ungrounded inner rumination, or relying
     on hardcoded timers/task rotations fails qualification (deliberate,
     responsive quiet co-presence near a person or on an unsuitable walking
     perch qualifies positively).

Inspect the existing [locked qualification gate](../../tests/qualification/autonomy-and-architecture-gate.spec.ts),
[subconscious live qualification](../../packages/core/src/subconscious-governor/subconscious-live-qualification.spec.ts),
[parallel reflex and park/resume](../../packages/core/src/environment-interface/parallel-reflex-and-park-resume.spec.ts),
[neural kernel](../../packages/core/src/subconscious-governor/neural-kernel.spec.ts),
[subconscious token bus](../../packages/core/src/subconscious-governor/subconscious-token-bus.spec.ts),
[causal companion pathways](../../packages/core/src/subconscious-governor/causal-companion-pathways.spec.ts),
[service](../../brain/agents/active-operator/index.spec.ts),
[activation/parser](../../packages/core/src/active-operator/activation.spec.ts) and
[continuity](../../packages/core/src/nodes/robot-operator/autonomy-decision-continuity.spec.ts)
suites against the maintained contract. Passing fixture-selected operations
and scheduling checks still does not qualify live meaningful engagement.

During live qualification, record what each assessment selected, which existing
work was already progressing, what actually happened, and how the next choice
used that outcome. Include inference frequency, selected context volume and
resource use alongside useful behavior. Repeated messages, duplicate commands
and heavy GPU use are not evidence of progress. This is observation through
existing evidence owners, not a new runtime limit or monitoring service.

## Recording a result

Use the existing task conversation or dated evidence record. State the scenario,
expected outcome, actual result and failure boundary. Identify both repository
revisions and relevant local edits when both participate; identify deployed builds,
selected body/firmware, model/prompt/configuration and initial state when applicable.
Record the test command or observed interaction and what it did not exercise.

For a lifecycle repair, include the relevant repeated operation, cancellation,
failure or reconnect. Preserve required undelivered outcomes and show that original
work was not executed again. Review the complete affected capability across owners,
including superseded callers and interfaces. The [repair design](../technical/REFACTOR_BLUEPRINT.md)
owns this method; no separate per-repair registry is needed.

## Open boundaries and historical evidence

Earlier qualification and troubleshooting diaries (retained locally in `history/`)
record dated findings and owner decisions; they are not today's fault list or a
standing work order. The [Reactive-mode contract](COMPANION_BEHAVIOR.md#robot-autonomy-modes--owner-defined-behavior)
is covered in software by the body-event and wake suites above.
[Ainekio's authority map](../../../Ainekio/docs/README.md) owns V2 hardware and
protocol specifications.

## Self-sufficiency maturity levels and closed-loop benchmark suite

Traditional LLM coding agents run uninterrupted for days because every edit is
immediately scored by an objective verifier (`tsc`, `vitest`, `pytest`, `git worktree`
rollback). For Ainekio to reach [self-sufficient companion operation](ROBOT_BIBLE.md#self-sufficient-companion-architecture)
without daily human coding or manual LoRA training, progression is measured across
**four automated closed-loop benchmark oracles** and **five maturity levels (`L0–L4`)**.

### Four closed-loop benchmark oracles

1. **`NavBench` — Headless Physics + Physical Cluttered-Room Locomotion Oracle:**
   - *Purpose:* Eliminate wall, chair-leg, tripod, and cord collisions before floor deployment.
   - *Execution:* Automated headless MuJoCo (`v2_lab` obstacle layouts in `Ainekio/apps/simulator` + `Master/gateway/neural_gait/evaluation.py`) paired with standardized physical floor runs recorded via `python3 -m gateway.episodes`.
   - *Metrics & Exit Targets:*
     - **Turn-in-place translation drift radius:** `< 0.08 m` over `±90°` and `±180°` turns (zero coupled forward-walk arc).
     - **Full-width corridor & thin-obstacle stop/avoidance:** `100%` standing-hold stop or clean clearance steer before `< 0.25 m` contact against blank drywall, dark corners, chair/tripod legs, and floor cables (dense min-pooled corridor depth + short-term egocentric obstacle ring across FOV blind spots).
     - **Mean Distance Between Collisions (`MDBC`) / Mean Time Between Interventions (`MTBI`):** `>= 30 m` / `>= 30 min` continuous cluttered-room exploration with **`0` wall/furniture collisions** and **`0` involuntary servo releases**.
2. **`TaskBench` — Embodied Multi-Turn Companion & Tool-Loop Oracle:**
   - *Purpose:* Gate every `tool-loop` and `Persona` LoRA candidate on grounded companion agency before activation.
   - *Execution:* Frozen `746`-turn `specialist-evaluation.jsonl` (`30` behavioral families) against live `llama-server` co-loaded LoRAs (`1.0 + 1.0`) plus closed-loop simulated `v2_lab` companion episodes.
   - *Metrics & Exit Targets:*
     - **`100.0%`** valid native 6-tool grammar; **`candidate >= incumbent`** primary tool + argument match.
     - **`0` red-flag violations:** `0` unrequested `release_servos: true`, `0` ungrounded `"Visually spotted"` hallucinations on negative frames, `0` `"GPS"` or kiosk `"Hello, I am Ainekio"` leaks, `0` awake `Desire Generator` hijacks, `0` global `enableThinking: true` conversational freezes or `--reasoning-budget` mid-thought truncations, and `< 100 ms` human preemption latency during `Full Auto`.
3. **`CodeBench` — Worktree-Isolated Local Coding & Self-Repair Oracle:**
   - *Purpose:* Allow local `Qwen4-35B-A3B` + `coding-agent-35b` LoRA (`coder` role in `system-code-review-mode.json`) to diagnose and repair real incidents safely without external cloud agents or human rescues.
   - *Execution:* Disposable `/tmp` `git worktree` execution harness (`/home/greggles/ainekio-coding-lora/run_benchmark.py` + `eval_tasks.json`) enforcing read-before-edit and immutable test files.
   - *Metrics & Exit Targets:*
     - **`>= 90%`** pass rate on frozen multi-repo `metahuman` + `Ainekio` incident tasks within timeout, **`0%`** tool-syntax or ungrounded-edit failures.
     - Every autonomous repair candidate must pass `./bin/audit check` (`0` violations), `pnpm validate:graphs` (`21/21`), `pnpm typecheck`, `pnpm test:qualification` (`4/4` Golden Gates), and affected Python/C unit tests inside its disposable worktree before branch promotion—with **zero modifications permitted** to `tests/qualification/`, `scripts/check-architecture.ts`, or benchmark definitions.
4. **`AutonomyBench` — 72-Hour Unattended Multi-Cycle Wake–Sleep Soak Oracle:**
   - *Purpose:* Prove multi-day self-sufficiency across repeated day/night cycles without model collapse, memory bloat, or human intervention.
   - *Execution:* `72 hours` (`3` awake cycles + `3` scheduled Sleep cycles) across simulated and physical operation.
   - *Metrics & Exit Targets:*
     - **`0`** unhandled service crashes, context-window overflows, or GPU OOMs across awake inference and Sleep training handoffs (`unloadLoadedLlamaCppModelsForLocalTraining`).
     - Automatic nightly curation and promotion (or clean canary rollback) across **Persona**, **Task (`tool-loop`)**, and **Coding** LoRAs with non-decreasing `TaskBench` / `CodeBench` scores and **`0` human code edits or manual LoRA rescues**.

### Self-sufficiency maturity ladder (`L0` – `L4`)

| Level | Stage Name | Defining Capability | Required Benchmark Proof |
| --- | --- | --- | --- |
| **`L0`** | **Manual Teleop & Scripted Rig** | Separate manual tests; open-loop motion; broken or prompt-stuffed persona | Unit tests only |
| **`L1`** | **Assisted Companion Prototype *(Current Baseline)*** | Unified `Qwen4-35B-A3B` 14-node brain + CPU `Freestyle` + `5 Hz` `SubconsciousCore` + Stage-4 Sleep `Persona LoRA` + `CodeBench` v1 harness exist, **but** physical walks still require human rescue after several meters and `tool-loop` / `coding` LoRAs are still trained manually | `pnpm test:qualification` (`4/4`), `TaskBench` offline `746/746` grammar, `CodeBench` baseline `16/20` (`80%`) |
| **`L2`** | **Collision-Free Awake Floor & Sim Autonomy** | Pure turn-in-place MicroDuck gait + dense full-width `MoGe-2` corridor shield + egocentric obstacle ring eliminate wall/leg collisions; headless `NavBench` catches motion regressions before floor tests | **`NavBench` pass:** `>= 30 m` / `>= 30 min` cluttered room with `0` collisions, `< 0.08 m` turn drift, `0` servo collapses |
| **`L3`** | **Unattended Nightly Three-LoRA Consolidation** | Sleep automatically filters receipt-verified trajectories (`ReST^EM`), mixes `80%` golden anchors, trains/evaluates **Persona**, **Task (`tool-loop`)**, and **Coding** LoRAs, and promotes or rolls back without human intervention | Automated Sleep pass across all 3 LoRAs with `TaskBench` & `CodeBench` `candidate >= incumbent` + canary rollback verified |
| **`L4`** | **Self-Sufficient Developing Companion** | Multi-day unattended awake companion life + nightly 3-LoRA evolution + worktree-isolated local `System Code Review` self-repair with immutable safety/qualification oracles | **`AutonomyBench` 72-hour pass** (`3` full Wake–Sleep cycles, `0` human code/training interventions, net positive capability retention) |
