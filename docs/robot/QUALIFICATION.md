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
| Speak to the robot and receive an appropriate reply | Body audio → Bridge/STT → `Turn Input` → `Fast Triage` → `Loop Context Init` → `Embodied Reasoning Loop` (`persona` 9B LoRA) → `Embodied Tool Dispatch` → visible `TTS Output` / `Deliver Final Reply`; retain speaker and request identity | [Environment routing](../../packages/core/src/nodes/environment/request-routing.spec.ts), [conversation delivery](../../packages/core/src/nodes/environment/conversation-delivery.spec.ts), [TTS node ownership](../../packages/core/src/tts-node-ownership.spec.ts), [gateway speech](../../../Ainekio/tests/test_environment_speech.py) | Actual microphone/transcription, model interpretation and audible response |
| Speak and move during the same interaction | Independent speech and movement progress; narration receives the relevant action evidence via `Embodied Tool Wait`; replacement speech uses its existing delivery owner | [Speech progress](../../packages/core/src/nodes/environment/speech-progress.spec.ts), [speech interruption](../../packages/core/src/queue/speech-interruption.spec.ts), [Bridge concurrency](../../brain/agents/environment-bridge/async-control.spec.ts) | Supported physical concurrency, speech timing and loaded motion |
| Change or stop an active request, including manual takeover, `-> Reactive`, shutdown, or reconnect | Preserve the original instruction, admitted work identity and actual outcomes through Core → gateway → simulated body; distinguish a stop request from original-motion termination; cancel autonomous walks on `-> Reactive`, graceful shutdown, or `> 8.0 s` orphan disconnect while preserving `< 8 s` transient drops | [Paired task/gateway suite](../../packages/core/src/environment-interface/active-task-gateway.spec.ts), [Ainekio harness](../../../Ainekio/tests/program_ownership_harness.py), [Bridge receipt/reconnect suite](../../brain/agents/environment-bridge/core-lifecycle.spec.ts) | Live model routing, network authentication and actual stopping; recovery must not replay a physical action |
| See something, discuss it, remember it and recall it later | Fresh image/evidence (`RT-DETRv2 + OWLv2` + `MoGe-2` depth) → `Loop Context Init` / `Embodied Tool Wait` → attributed conversation record → retrieval → appropriate later use | [Perception](../../packages/core/src/environment-interface/perception.spec.ts), [visual reads](../../packages/core/src/environment-interface/visual-read.spec.ts), [conversation memory](../../packages/core/src/environment-conversation-memory.spec.ts), [memory attribution](../../packages/core/src/memory-index-attribution.spec.ts) | Camera quality/freshness and useful semantic recall; a saved record alone does not qualify the complete loop |
| Pursue an autonomous intention and modulate continuously in flight | Continuous `5 Hz` (`200 ms`) `SubconsciousCore` neural governor ([golden rule](ROBOT_BIBLE.md#mandatory-agent-brief); `subconscious_core_v1` in [`packages/core/src/subconscious-governor/`](../../packages/core/src/subconscious-governor/) + [`robot-autonomy-controller-mode.json`](../../etc/cognitive-graphs/robot-autonomy-controller-mode.json), `usesLLM: false`) governs `Semi` `[0, 100]` integration and `Full` parallel modulation + deliberative dispatch, logs intentions to `Inner Dialogue Buffer`, coordinates non-blocking social/expressive acknowledgments alongside active motion, cue-recalls Agency desires, and feeds outcomes and memories back into live state | [Locked Golden Qualification](../../tests/qualification/autonomy-and-architecture-gate.spec.ts), [Subconscious live qualification](../../packages/core/src/subconscious-governor/subconscious-live-qualification.spec.ts), [Parallel reflex & park/resume](../../packages/core/src/environment-interface/parallel-reflex-and-park-resume.spec.ts), [Neural kernel](../../packages/core/src/subconscious-governor/neural-kernel.spec.ts), [Token bus](../../packages/core/src/subconscious-governor/subconscious-token-bus.spec.ts), [Causal companion pathways](../../packages/core/src/subconscious-governor/causal-companion-pathways.spec.ts), [Autonomy continuity](../../packages/core/src/nodes/robot-operator/autonomy-decision-continuity.spec.ts), [autonomy workflow](../../packages/core/src/nodes/robot-operator/autonomy-workflow.spec.ts) | Continuous closed-loop governance, mid-walk person acknowledgment without dropping the active search, cue-triggered desire recall, connected inner-to-embodied chains, and low GPU duty cycle |
| Sleep, produce inner activity and return to interaction | Existing Sleep owner admits enabled stages, records individual outcomes and handles user activity; dreams retain their attribution for later recall | [Sleep workflow](../../packages/core/src/queue/sleep-workflow.spec.ts), [Dreamer persistence](../../packages/core/src/nodes/dreamer/dreamer-persistence.spec.ts), [Daydreamer contract](../../packages/core/src/nodes/dreamer/daydreamer-contract.spec.ts) | Complete live cycle, recall/use of inner activity and return to awake interaction; body low-power state is separate |
| Learn from a reviewed experience | Original model input/output and outcome evidence → curation → mode-correct dataset → fitting/evaluation → authorized activation; persona facts retain their subject | [Training review](../../packages/core/src/nodes/environment/training-review.graph.spec.ts), [dataset](../../packages/core/src/training-dataset.spec.ts), [persona learning](../../packages/core/src/persona-learning.spec.ts), [specialist evaluation](../../brain/training/environment-action-selector/README.md) | Better behavior after activation, held-out quality and absence of relevant regressions; a completed fit is insufficient |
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
| Work beside it on a familiar project | Shared context, initiative and personal fit | Selected observations and relevant history; the timing and relevance of its contribution; whether it supported or disrupted the person's activity. |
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
node --experimental-test-module-mocks --import tsx --test --test-concurrency=1 packages/core/src/nodes/environment/speech-progress.spec.ts packages/core/src/queue/speech-interruption.spec.ts brain/agents/environment-bridge/async-control.spec.ts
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

**Current native tool-loop contract (`environment-mode.json`, 17 nodes):**
Environment Mode executes through `Loop Context Init`, `Embodied Reasoning Loop`
(`persona` / `autonomy` dynamic 9B LoRA), `Embodied Tool Dispatch`, `Conversation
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
node --experimental-test-module-mocks --import tsx --test --test-concurrency=1 packages/core/src/queue/queue-persister.spec.ts packages/core/src/durable-execution/store.spec.ts packages/core/src/durable-execution/recovery.spec.ts packages/core/src/memory-index-attribution.spec.ts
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
  3. *Failure disqualifiers:* Completing one scan and sitting idle, going blind to
     live perception while moving, repeating ungrounded inner rumination, or
     relying on hardcoded task rotations fails qualification.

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
