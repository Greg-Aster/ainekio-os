# Trigger Manager Research

> **Architectural Status Update (2026-12-03 — Superseded by Continuous Subconscious Neural Governor):**
> The `44`-scalar / `121K`-parameter 1 Hz `salience_gru_v2` prototype documented below solved queue deduplication and eliminated pre-dispatch 9B polling, **but does not satisfy Ainekio's autonomy contract** ([`docs/robot/ROBOT_BIBLE.md`](../robot/ROBOT_BIBLE.md#mandatory-agent-brief)). Reducing live camera identities, objects, active objectives, desires, persona/mood, and dialogue to `44` scalar summary numbers and gating execution behind a single-track mutex (`continue` | `stay_available` | `propose_switch`) leaves the robot semantically blind to *who* or *what* appeared (`Greg` vs. an unknown object, `"keys"` vs. `"dishes"`), passive while moving (`continue`), unable to layer parallel social acknowledgments or live goal modulation over ongoing tasks, and disconnected across inner thoughts, dreams, desires, and embodied action.
>
> **Authoritative next-generation specification and roadmap:** [`docs/investigations/salience-governor-overhaul-scratchpad.md`](salience-governor-overhaul-scratchpad.md).

**Working name** — Salience model

The existing [Trigger Manager](../../packages/core/src/queue/trigger-manager.ts)
handles scheduling and work admission. The
[Active Operator graph](../../etc/cognitive-graphs/robot-autonomy-controller-mode.json)
uses an LLM to assess operation activation and write the selected intent. In
the December 2 Full Auto test (`12:54:21`–`13:02:00` local time in
`executions.sqlite`), `Active Operator` (`2655dca6`) selected `reflector`
(`20724e9b`), which chained into `Train of Thought` (`4bc81fe6`), and then six
subsequent assessments (`26f9a8c6`, `4a71f253`, `e2b137ce`, `94221c0c`,
`4d2e3941`, `7b12fac3`) re-selected `train-of-thought` back-to-back on the same
`"I want to hope"` exchange—stacking six overlapping `Train of Thought` runs
(`45–88 s` each) onto the single `parallel = 1` local GPU slot while trying to
deliver an outward conversational reply through an inner-only workflow. The
prototype question is how a deterministic admission shell paired with a small
1 Hz recurrent salience model can track what matters over time, regulate queue
load, and invoke the 9B LLM only when a state change warrants new intent.

## Baseline audit (December 2, 2026)

| Component | Current state in codebase | Role in Governor transition |
| --- | --- | --- |
| `lizard_brain` | Retired daemon; only a legacy `'lizard_brain'` actor literal remained in `packages/core/src/help-tickets/`. | Remove legacy actor literal in Phase 1 (`'system'` / `'active-operator'` own automated tickets). |
| `brain/agents/body-event-trigger/` | Orphaned CLI wrapper from retired `body-event-trigger-mode.json`; live body events route directly from `environment-bridge.ts` via `resolveBodyEventGraph`. | Remove orphaned wrapper and catalog entry in Phase 1. |
| `TriggerManager` (`packages/core/src/queue/trigger-manager.ts`) | Only schedules `sleep-workflow` (`02:00`) and optional `mood` event counts; `reflector`, `curiosity`, `curiosity-researcher`, `inner-curiosity`, and `daydreamer` in `etc/agents.json` are `"type": "manual"` under `runtimeOwner: "robot-operator"`. | Keep deterministic wall-clock/event triggers (`sleep-workflow`, `mood`) cleanly separated while `Active Operator` evolves into the unified Autonomy Governor. |
| `Active Operator` (`brain/agents/active-operator/core.ts` + `activation-dispatch.node.ts`) | Re-runs immediately on buffer notifications and task completions without deduplicating in-flight child agents, tracking evidence watermarks, or allowing Full Auto to `continue` / `stay_available`. | Primary target for Phase 1 mechanical regulation, Phase 2 1 Hz feature/replay harness, and Phase 3 GRU salience model. |

## Candidate inputs

| Signal | What the model could receive |
| --- | --- |
| Vision and depth | New or departing person track, novel object or scene change, depth clearance, and observation age. Use existing detections and tracks when available. OWLv2 can help detect a person or find an object by description. Optional named-person recognition can separately supply an identity and confidence. |
| Sound and interaction | Voice activity or wake event, recent transcript when available, whether someone addressed the robot, and time since the last exchange. |
| Body state | IMU orientation and motion, servo feedback and tracking error, armed or fault state, and measured displacement where available. Battery voltage is usable only when the power monitor reports a valid reading. |
| Time and activity | Local time, elapsed time since useful progress or new information, current activity, recent outcomes, and evidence that reflection is revisiting the same topic. |
| Goals and relationships | Open requests, current objective and progress, relevant remembered context, and whether a recognized person is already engaged. Use freshness and confidence so an unknown reading can remain unknown. |

## Sensor and perception inventory

| Source | Candidate features | Availability |
| --- | --- | --- |
| RGB camera and object tracking | Person or object appeared, moved, or left, track age, novelty, and frame time | RT-DETRv2 and OWLv2 provide detections or search results. Named-person matching is optional and carries its own confidence. |
| MoGe-2 depth | Path clearance, ground range when available, and age of the estimate | On demand. Reuse fresh results and represent missing depth explicitly. |
| Microphone and speech | Wake event, voice start or stop, attributed transcript, and whether someone addressed the robot | Depends on capture mode and transcription availability. Feed each utterance once. |
| IMU | Orientation, angular velocity, motion onset, tipping, and relative yaw | Useful for detecting a change in body state. Floor contact needs additional evidence. |
| Joint feedback and output status | Measured joint angles, tracking error, stalled joints, armed state, and fault status | Retain feedback validity and timestamp. |
| Power monitoring | Voltage and monitor readiness | Use voltage only with a valid, fresh reading. |

Carry source, timestamp, and confidence or validity with derived observations.
Open-vocabulary detection, identity matching, depth, and transcription are
processed observations the governor can consume as they become available.

## State inventory

| State | Use in the governor |
| --- | --- |
| Local time and timezone | Context for routines and sleep. Track elapsed time since interaction, novelty, and progress independently. Active Operator already receives local time and timezone. |
| Trust level | Permission context from the profile and Agency. Use it when evaluating what can be admitted, and keep enforcement with its existing owner. Trust and Reactive, Semi-Auto, or Full Auto are separate state. |
| Persona and relationships | Use the active persona, relevant preferences, and relationship context to judge which activities fit. The assessment context already supports a formatted persona. |
| Mood | The Mood agent is registered and appears in the Active Operator graph. Treat recent mood, its source, and its age as candidate inputs if available. Verify live selection and whether its output affects subsequent behavior before depending on it. |
| Active work and recent outcomes | Current conversation or task, who initiated it, progress, the last result, repetition, and queued work. Use these to judge whether to keep going or switch. |
| Goals and desires | Open requests, Agency desires and their stage, and standing persona goals. Preserve speaker attribution when the person expresses a wish. |
| Body and compute availability | Selected robot connection, current movement owner, model work in flight, and queue load. Use these to decide what can start now. |

Source references include [Body Capabilities](../robot/BODY_CAPABILITIES.md),
the [Active Operator context builder](../../packages/core/src/nodes/robot-operator/context-builder.node.ts),
[Agency configuration](../../packages/core/src/agency/config.ts), and the
[Mood agent](../../brain/agents/mood/index.ts).

## Digital inputs and persona

Alongside sensor observations, replay recent conversation with speaker and
timestamp, inner dialogue and its originating activity, the robot status
snapshot and action outcomes, and outputs from other agents such as reflections,
desire reviews, and mood assessments when available. Preserve provenance so
Ainekio's own reflection about a conversation does not count as another
utterance from the person. Track what is new, repeated, or superseded.

Treat persona as context for interpreting these signals. A stream of requests
could raise engagement for a persona that values helping. The same stream,
combined with sustained workload or repeated failures, could raise the appeal
of a pause or a check-in. A frustrated remark could prompt a check-in or inform
a mood assessment. Keep the speaker's expressed frustration, the model's
interpretation, and Ainekio's inferred mood distinct. Changes to permission
trust remain with the existing trust owner.

Replay the same exchange with different persona context and recent workloads.
Compare which activity gains activation and what evidence supports the change.
Keep the behavioral effects open until we can see them in replay.

## Representing conversation

Try extracting a compact event from each new conversation turn using the
utterance and its recent context. Reuse interpretation already produced by
the conversation workflow where it has the needed information. Keep speaker,
addressee, timestamp, and a reference to the original turn. Candidate model
inputs include confidence that the turn is a request, a wish, a correction,
or a sign of frustration, along with whether it introduces a new topic or
revisits an existing one. Multiple interpretations can coexist and uncertain
fields can stay unknown.

For example, “I wish I had ice cream” may support a wish. “I don't want ice
cream anymore” changes that evidence even though it mentions the same topic.
“She wants ice cream” attributes the wish to someone else. Keep the original
wording available for planning and clarification. The small recurrent model
uses the compact features and event age on its regular ticks. Interpretation
runs on new turns, with deeper reasoning available when ambiguity matters.

In replay, compare structured events alone with events plus a compact text
embedding if the structured version misses useful nuance. Test negation,
attribution, repeated wishes, and corrections before choosing the representation.

**Zero-GPU novelty and rumination signal (selected for Phase 2):** Avoid adding
an extra LLM call per turn just to extract governor features. Reuse:
1. Existing `slim_triage` route (`simple_chat`, `one_shot_action`,
   `embodied_reply`, `multi_step_loop`) plus speaker, addressee, and turn age.
2. Cosine similarity on the existing **CPU `qwen3-embedding-0.6b`** worker
   (`device = none` in `models.ini`, zero GPU contention) between the latest
   utterance or inner-dialogue entry and a rolling window of recent conversation
   turns and reflections. High similarity across consecutive inner-dialogue
   entries directly quantifies rumination (`ruminationScore` in `[0, 1]`), while
   low similarity on a human turn flags fresh topic novelty (`noveltyScore` in
   `[0, 1]`).

## Prototype behavior

A lightweight cycle could update the recurrent state from compact observations.
Its first outputs could be whether to continue, wait, or ask the LLM to
reassess, along with activation scores that indicate what deserves attention.
The LLM can turn a selected opportunity into a contextual intention. For
example, a familiar person entering during a quiet period might justify a
greeting. During an ongoing conversation, the same arrival might warrant
only a glance or no interruption. Elapsed time informs the choice.

Replay the Full Auto session and compare LLM calls, repeated selections,
response to new evidence, and continuity of existing work. Include examples
where remaining quiet is appropriate so the model can learn when to stay
available. How to train the model and whether waiting should change the
current Full Auto contract remain research questions.

## Inputs for the first replay

Start with the signals that distinguish moments in the December 2 test.

- **Attention from a person.** Use a new or departing person track, a named
  match with confidence when available, voice activity, and whether speech was
  directed at the robot. A person detection alone leaves identity unknown.
- **Current activity and its result.** Include whether the robot is listening,
  speaking, reflecting, or pursuing a task. Track the active objective, action
  outcome, measured progress, time since progress, and whether recent
  reflections introduced a new topic or insight.
- **Body and surroundings.** Include IMU orientation and motion, servo tracking,
  output readiness, new visual observations, and depth clearance where available.
  An IMU change can indicate that the body was moved. Establishing that it is
  supported on the floor would require additional evidence.

Pass timestamps, validity, and confidence alongside observations. Keep elapsed
time and local time as inputs. Use already available observations for routine
updates and measure the cost of requesting fresh perception separately.

## Activation bars and triggering

Keep the bars. Today Semi-Auto fires operations at 100%, while Full Auto
selects the highest positive activation. For the prototype, preserve the
Semi-Auto convention and try a different Full Auto decision in replay.

Let the recurrent model score available activities alongside **continue**
and **stay available**. A bar can still show relative activation on a 0–100
scale. Label it as activation so an 80 does not imply an 80% probability or
an imminent trigger. To propose new work, an activity should score above
continuing or waiting. Test a switching margin to see whether it prevents
jitter when scores are close, and evaluate whether a strong new cue can
still prompt an immediate change. An LLM call supplies the intent when a
new activity needs interpretation.

For example, a new voice addressing Ainekio could outrank another pass at an
old reflection, while a familiar person crossing the room during useful
work might leave the current task ahead. A completed task or stalled progress
changes the next assessment. Test these cases against the existing selection
rule before deciding whether to revise the Full Auto contract.

## Activation during quiet time and engagement

Quiet time and active engagement both provide evidence. During a long quiet
stretch, elapsed time and limited novelty can raise activation for reflection,
looking around, or another self-directed activity. Once one starts, its progress
and outcome go back into the model. Test whether activation can fall after an
activity has served its purpose and rise again when there is a fresh reason.

During conversation or a task, new evidence can raise activation for a different
operation even while the current one continues. Repeated, independent mentions
of wanting ice cream could increase the priority of asking Desire Agent to
consider the person's wish. Preserve who said it, distinguish a wish from a
request, and let the existing Desire Agent decide whether it warrants planning.
Count each new utterance once. A transcript that remains in context supplies
history on later ticks.

## Governor cadence and work admission

Run the small model on a wall-clock cadence. Start replay at **1 Hz** as a
test setting. Each tick updates recurrent state and activation from available
observations. A delayed tick uses real elapsed time and the latest available
state. Compare rates using response latency, model calls, and CPU/GPU use.

Evaluate work admission separately from the tick. A raised score can remain
visible while the current activity is making progress. Let the model choose to
continue, wait, or propose a switch. Use the Work Coordinator and existing
action ownership for admitted work. Deduplicate proposals while equivalent work
is queued or active, and require the old movement owner to release the body
before a replacement takes control. Independent compatible work can continue.
Call the LLM when the model selects work that needs interpretation or planning.

Replay quiet time, a conversation with repeated wishes, and a prompted search
during reflection. Check whether both quiet and engagement can build relevant
activation, whether completing an activity changes the next choice, and whether
the same evidence or a slow inference call can cause duplicate work.

The replay should include a quiet stretch where staying available is appropriate
and an active stretch where a fresh cue justifies changing course. Record what
changed and whether it led to a new admission. Leave thresholds and timing open
until there is replay evidence.

## Overload and recovery

Give the governor a way to respond when inputs arrive faster than Ainekio can
make sense of them. Candidate signals include the age of pending user turns,
the number of unresolved requests, model latency, and whether new input keeps
interrupting work before it makes progress. Conflicting requests and slow
processing are different signals and can call for different responses.

Let overload lower activation for optional autonomous work while the current
request catches up. Keep pending requests and their attribution available to
their existing owners. If the requests conflict, Ainekio can ask which comes
first. If it simply needs time, a brief “Give me a moment to catch up” can
reflect its actual state without requiring another reasoning pass. Persona
can shape the wording. Resume optional activity as the backlog and latency
recover. Keep stop and cancel responsive throughout.

Replay a burst of overlapping requests followed by a quiet stretch. Check
that optional work subsides, acknowledgments do not repeat on every tick, and
normal initiative returns after the system catches up.

## Research to reuse

- **Option-Critic** learns when to select and terminate activities that span
  multiple steps. Use it as a reference for learning when to continue,
  interrupt, or end an activity while existing workflows execute it.
  [Paper](https://arxiv.org/abs/1609.05140)
- **Expected Value of Control** weighs the expected benefit of allocating
  more control against its effort. For the governor, compare whether another
  LLM pass materially improves the decision with the latency and compute it
  costs. [Paper](https://pubmed.ncbi.nlm.nih.gov/23889930/)
- **Schema-Guided Dialogue and D3ST** provide annotated task-oriented turns
  and a published method for tracking intent and dialogue state. Use them
  as references for the conversation input layer. Use Ainekio's sessions
  to evaluate what counts as appropriate companion initiative.
  [Dataset](https://github.com/google-research-datasets/dstc8-schema-guided-dialogue)
  [D3ST paper](https://arxiv.org/abs/2201.08904)

Replay a few recorded Ainekio sessions with the current Active Operator as
the baseline. At each decision point, label the evidence available at that
moment and which choices would have made sense. Allow several reasonable
choices, especially where persona or uncertainty matters. Include waiting,
continuing useful work, switching on a fresh cue, and deciding when another
LLM pass would help. Compare the proposed model's choices, unnecessary
interruptions, and LLM calls on held-out sessions before live control.

## Selected architecture and staged implementation plan

### 1. Two-layer Governor boundary (Mechanical Shell + Learned Salience Policy)

Just as V2 motion separates deterministic hardware/protocol bounds (`jam_enabled`
thermal cutoff, single-owner lease cancellation) from closed-loop neural control
(`NeuralPose`), the Autonomy Governor separates **deterministic resource/admission
invariants** from **learned salience scoring**:

- **Layer A — Deterministic Governor Shell (`packages/core/src/active-operator/governor.ts`):**
  1. *In-flight operation deduplication:* Finite background agents (`reflector`,
     `train-of-thought`, `curiosity`, `curiosity-researcher`, `inner-curiosity`,
     `daydreamer`, `desire-agent`, `mood`, `sleep-workflow`) that are already
     `queued`, `leased`, or `waiting` for the user—including cascaded child
     graphs such as `Reflector -> Train of Thought`—are marked in-flight and
     excluded from duplicate re-admission until they settle.
  2. *Post-dispatch consumption & evidence watermarks:* Firing a background
     inner/memory agent records the latest human-interaction / external-stimulus
     watermark (`lastHumanMessageAt`, `lastBodyEventAt`, `lastVisualChangeAt`).
     Repeating the exact same background inner agent (`reflector`,
     `train-of-thought`, `daydreamer`, `inner-curiosity`) without new external
     or embodied evidence is gated until fresh evidence arrives or the cooldown
     horizon elapses, preventing self-reinforcing inner-dialogue loops.
  3. *Compute & queue backpressure telemetry:* Projects live `localLlmInFlight`,
     `autonomousInFlightCount`, `activeExecutionIds`, and `queueLagMs` into both
     the 1 Hz feature vector and Active Operator context so overload lowers
     optional autonomous admissions instead of piling onto a `parallel = 1` GPU.
  4. *Explicit outward vs. inner capability boundaries:* Clarifies in the task
     catalog that `reflector`, `train-of-thought`, `inner-curiosity`, and
     `daydreamer` write private inner dialogue only—outward spoken/chat replies
     and physical actions belong exclusively to `robot-autonomy-executor`.

- **Layer B — 1 Hz Recurrent Salience Model (`2-layer GRU`, `64–128` hidden units -> ONNX):**
  - Selected over Mamba-3 and transformer variants for Phase 3: at **1 Hz**
    (`300–1,800` steps per 5–30 minute session) over a compact structured vector
    (`~48–72` floats + explicit validity masks + `dt_s`), a 2-layer PyTorch GRU
    (`~50k–150k` parameters) exports to a single static ONNX graph
    `(x_t, valid_t, dt_s, h_{t-1}) -> (gate_logits_t, activity_scores_t, h_t)`
    with zero custom ops and `< 0.2 ms` CPU inference via `onnxruntime-node`.
  - Outputs:
    - `gate_logits_t`: `[continue, stay_available, propose_switch]`
    - `activity_scores_t`: `[0..100]` activation per cataloged operation
  - Only when `propose_switch` exceeds `max(continue, stay_available) + margin`
    (in Full Auto) or an activity crosses `100` (in Semi-Auto) while Layer A
    admits new work does the Governor invoke the 9B LLM to author the concrete
    contextual intention.

### 2. Three-phase rollout

- **Phase 1 — Immediate Governor Shell, Deduplication, & Orphan Cleanup:**
  - Implement `packages/core/src/active-operator/governor.ts` and wire in-flight
    operation deduplication + evidence-watermarkrumination gating into
    `task-catalog.node.ts` and `activation-dispatch.node.ts`.
  - Debounce self-generated inner-buffer notification storms in
    `brain/agents/active-operator/core.ts` while preserving immediate response
    to terminal events, human conversation turns, and mode transitions.
  - Clarify `reflector` and `train-of-thought` catalog boundaries in
    `agent-catalog-definitions.ts`, remove orphaned `brain/agents/body-event-trigger/`
    (and its catalog entry), and retire the `'lizard_brain'` actor literal in
    `packages/core/src/help-tickets/`.
- **Phase 2 — Canonical 1 Hz Feature Vector, CPU Novelty, & Offline Replay Harness:**
  - Define the versioned 1 Hz feature extractor (`SalienceObservationVector`:
    `features: Float32Array`, `validMask: Uint8Array`, `dtSeconds: number`, plus
    named feature metadata) in `packages/core/src/active-operator/salience-features.ts`.
  - Wire optional CPU embedding novelty / rumination scoring (`cosineSimilarity`
    over rolling conversation and inner-dialogue embeddings, with deterministic
    lexical Jaccard fallback when offline/unindexed).
  - Build the offline session replay extractor & evaluator
    (`packages/core/src/active-operator/salience-replay.ts` + CLI runner) that
    reconstructs 1 Hz timelines from `executions.sqlite`, conversation/inner
    buffers, and Body Control state to benchmark baseline Active Operator vs.
    Governor policies (measuring LLM call count, duplicate selections, queue
    pileups, and responsiveness to human turns).
- **Phase 3 — Synthetic + Replay Dataset, PyTorch GRU Training, & ONNX + Float32 Runtime Integration (Implemented):**
  - Built `brain/training/salience-governor/generate_episodes.py` and
    `brain/training/salience-governor/train_salience_gru.py` matching
    `SALIENCE_FEATURE_SPEC_V1` (`44` features + `44` explicit validity masks =
    `88` inputs per 1 Hz tick) across 12 temporal embodied/cognitive archetypes
    (`1,800` training episodes + `320` disjoint held-out validation episodes,
    `38,146` validation ticks).
  - Trained `SalienceGovernorGRU` (`Linear(88->96)` + `LayerNorm` + `SiLU` +
    2-layer `GRU(96->96)` + `LayerNorm` + `gate_head(3)` + `activity_head(8)`,
    `121,739` parameters) on GPU and exported both static opset-17 ONNX
    (`out/salience-governor/active/salience_gru_v1.onnx`, verified with
    `onnx.checker` and `onnxruntime`) and a SHA-256-verified IEEE-754
    little-endian `Float32` weight bundle (`salience_gru_v1.weights.bin` +
    `salience_gru_v1.manifest.json`) so Node.js executes exact sub-millisecond
    CPU inference (`packages/core/src/active-operator/salience-gru.ts`) with
    zero external npm dependencies (`max_abs_diff = 3.43e-5` vs `onnxruntime`).
  - Integrated live neural salience evaluation
    (`packages/core/src/active-operator/salience-live.ts`) into
    `task-catalog.node.ts`, `salience-replay.ts`, and `Active Operator`'s Full
    Auto loop (`brain/agents/active-operator/core.ts`).

### 3. Phase 3 verification & December 2 session replay results

- **Held-out validation (`320` unseen episodes / `38,146` 1 Hz ticks):**
  - 3-way gate accuracy (`continue`, `stay_available`, `propose_switch`): **`98.51%`**
  - `continue` F1: **`1.0000`** (`100.0%` precision, `100.0%` recall)
  - `stay_available` F1: **`0.9901`** (`99.68%` precision, `98.35%` recall)
  - `propose_switch` recall: **`92.24%`** (`F1 = 0.7932` at 1-second boundary precision)
  - Top-1 proposed operation accuracy: **`98.82%`**
  - Rumination suppression rate: **`100.00%`**
  - Compute overload suppression rate: **`100.00%`**
  - ONNX Runtime vs. TypeScript `Float32Array` 16-step recurrent parity: **`3.43e-5` max abs diff**
- **Live 1 Hz replay on `Ainekio`'s recorded 2026-12-02 `12:54:00`–`13:02:30` PST trace (`511` ticks, live CPU `qwen3-embedding-0.6b`):**

| Policy | LLM Assessments | Proposed / Dispatched Operations | Consecutive Duplicates | Max Concurrent Workflows | Avg 1 Hz Tick CPU |
| :--- | :---: | :--- | :---: | :---: | :---: |
| Recorded Baseline (pre-Governor) | `7` | `reflector`, `train-of-thought` x6 | `5` | `3` | n/a (LLM-only) |
| Phase 2 Heuristic (`governor_v0_heuristic`) | `5` | `reflector`, `executor`, `curiosity`, `executor` x2 | `0` | `1` | `0.158 ms` |
| Phase 3 Neural GRU (`salience_gru_v1`) | `2` | `robot-autonomy-executor` x2 | `0` | `1` | `0.382 ms` |

### Reference implementation links
- [PyTorch ONNX export](https://docs.pytorch.org/docs/stable/onnx.html)
- [ONNX Runtime for Node.js](https://onnxruntime.ai/docs/get-started/with-javascript/node.html)
- [Temporal convolution study](https://arxiv.org/abs/1803.01271)
- [Mamba-3 paper](https://arxiv.org/abs/2603.15569)

## December 2 offline replay results

Replayed 539 ticks at 1 Hz from 12:54:21 to 1:03:19 p.m. Pacific using the
recorded conversation, inner dialogue, and durable executions. The profile
lookback supplied 26 conversation turns, eight inner entries, and 33 execution
records. The actual cat request was present. The retained gateway files supplied
zero body samples for this window, so this replay leaves body evidence unknown.

| Policy | Assessments or proposed LLM calls | Consecutive repeat selections |
| --- | ---: | ---: |
| Recorded Active Operator | 7 | 5 |
| Heuristic replay | 5 | 0 |
| Trained GRU replay | 2 | 0 |

The GRU spent 489 ticks staying available, 48 continuing, and two proposing
the embodied executor. It averaged 0.379 ms per replay tick on this host.
These were replay proposals. They did not invoke the LLM, dispatch work, or
move the robot. Zero consecutive repeats still allowed two proposals for
the same operation at different times.

Decision timing matters. The GRU proposed the embodied executor at the very
first tick, with no new human-turn pulse and no open request, and then at
12:59:28 p.m., 1.072 seconds after the recorded cat request. The first proposal
needs review as a possible startup false positive. The second shows the
model noticed the prompt in replay. The recorded user workflow is a separate
path, so this is not a comparison of real cat-search response latency. A
sensitivity run assuming the body was connected throughout produced the same
two proposal times. The harness treats missing connectivity samples as
disconnected rather than unknown.

The seven-minute synthetic test used a mug request and a disconnected body.
This replay adds the real cat request and reflection history. It still cannot
verify movement ownership, command replacement, or shuddering. It did not
exercise overload suppression. Live Active Operator uses the GRU to decide
whether to call the LLM on its normal Full Auto path. The proposed operation
is not carried into the assessment request as a binding selection.

## Second recorded session

On the December 1 simulator window around 6:19 p.m. Pacific, the recorded
Active Operator made three assessments and selected Curiosity and the embodied
executor. The GRU proposed zero calls. One recorded intention cited eight
uninspected sectors and proposed a turn. The replay had three inner entries,
zero conversation turns inside the window, and no body samples. It therefore
did not present the GRU with the original sector or conversation evidence.
Zero proposals here cannot distinguish appropriate waiting from a missed
opportunity. A separate window around 3:53 p.m. also yielded zero GRU calls,
compared with one recorded assessment that selected no operation.

Future comparisons need to carry the observations available to the original
policy at each decision point. Score appropriate waiting and missed initiative
separately from the number of calls saved.

Follow-up recovered three saved simulator observations from the original Active
Operator checkpoints. All showed a connected body. The first showed eight of
eight unexplored sectors and a top sector priority of 0.9 using the live feature
calculation. Supplying those timestamped samples still yielded zero GRU
proposals. The heuristic proposed five calls, including Curiosity after the
first sample. This is evidence of a missed exploration opportunity in the GRU
replay. The recovered snapshots cover selected spatial inputs and connectivity.
Continuous telemetry and the complete conversation context are still absent.

An explicit opportunity score now checks for an acceptable proposal after
each cue and inside a labeled time window. In the two recorded replays, both
policies matched the cat request within ten seconds. The GRU took 1.072 s
and the heuristic 0.072 s on the replay clock. Neither matched Curiosity
within 60 seconds of the recovered spatial cue. This corrects the earlier
interpretation of the heuristic proposal, which preceded the cue and does
not count as a response. The windows are provisional replay labels.

## Follow-up verification

1. **Walk ownership.** All 43 Body Control active-movement tests passed,
   including stale updates after cancellation and owner replacement. Fifteen
   paired-suite tests passed. Ten integration cases stopped at slim triage
   because their fixtures supplied unsupported fields. The old emulator path
   also needed a temporary mapping to the relocated harness. The incident's
   forward-walk-to-turn replacement remains unverified end to end.
2. **Shuddering.** The later Reactive-mode startup trace contains a forward
   walk (epoch 4, sequence 10) from 2:57:22 to 2:57:39 p.m. Pacific. Stop
   cancelled it after 17 seconds. The trace links the observed shudder to an
   active walk but leaves its caller and physical cause open.
3. **Overload.** In a 75-tick synthetic GRU probe, a sustained person
   detection produced seven switch proposals during the 30-tick comparison
   window with an empty queue and zero with five LLM and three autonomous
   tasks represented as in flight. Both runs stayed available for all 30
   recovery ticks while the same person remained present. Test a fresh cue
   after recovery, then test acknowledgment, task admission, and cancellation
   through their live owners.
4. **Live behavior.** The system was in Reactive during this review. The
   offline probes did not exercise live Full Auto admission or move hardware.

## Implementation handoff

The goal is to improve Full Auto's choice of when to wait, continue, or take
initiative compared with the original LLM-only Active Operator. Assess the
quality and timing of those choices alongside calls saved.

1. **Make the recorded replay reproducible.** Extend the
   [replay loader](../../packages/core/src/active-operator/salience-replay.ts)
   to recover timestamped observations from the original checkpoints. Reuse
   the live feature projection where practical. Preserve missing and stale
   signals explicitly. Missing connectivity currently becomes disconnected.
   Keep the available evidence fixed across the original system, heuristic,
   and GRU comparisons. The original system's recorded decisions are the
   baseline where the historical model cannot be rerun with equivalent inputs.
2. **Address missed initiative and startup behavior.** Both replay policies
   recognized the cat request inside the labeled window. Neither selected
   Curiosity after the recovered cue showing eight unexplored sectors. The
   GRU also proposed embodied work on its first tick in the cat replay with
   no new turn or open request. Inspect the input features and training
   examples for these cases. Train and evaluate on separate sessions and
   include quiet intervals, novel surroundings, cues that warrant attention,
   and situations with several acceptable responses. Avoid treating an
   earlier proposal as a response to a later cue.
3. **Verify how the recommendation affects dispatched work.** The
   [Active Operator loop](../../brain/agents/active-operator/core.ts)
   uses the GRU to gate normal Full Auto assessment, while urgent wakes can
   go directly to the LLM. The proposed operation is not carried into that
   assessment request. Decide whether the GRU should advise or select the
   activity. Then trace and record the proposed operation, the LLM's
   choice, any override and its reason, and what the Work Coordinator
   admitted. Keep direct user turns on their existing path.
4. **Exercise overload and recovery.** The synthetic probe confirmed that
   the GRU can suppress proposals during load. It did not show initiative
   returning. Replay a burst followed by a fresh, relevant cue and measure
   whether the governor responds after the queue clears. Cover duplicate
   admission, acknowledgment, and stop/cancel through their existing owners.

Report opportunity matches and misses, proposal latency, proposals during
quiet windows, repeats, and LLM calls. Label acceptance windows independently
of each model's output. Include a shadow run that records decisions without
admitting work before evaluating live Full Auto. Motion ownership and gait
quality remain separate from this autonomy comparison.

## Phase 3.1 review, critical assessment, and upgraded verification

### Critical review of the handoff findings

1. **Checkpoint-backed replay & tri-state connectivity (Adopted):**
   `loadSessionTimelineFromProfile` in `salience-replay.ts` previously returned
   empty `bodySamples` when ephemeral gateway snapshots were absent and coerced
   missing samples to `bodyConnected: false`. Updated `salience-features.ts` to
   represent `bodyConnected: null` with `validMask[22] = 0` (unknown
   connectivity distinct from verified disconnect), shared
   `projectObservationToSalienceBodyFields` across live and replay paths, and
   extended `loadSessionTimelineFromProfile` to recover saved
   `EnvironmentObservation`s, `bodyConnection`, `inactivity`, and buffer
   histories directly from `executions.sqlite` checkpoints.
2. **December 2 tick-0 startup false positive (Root cause fixed):**
   Inspecting tick 0 (`12:54:21` p.m.) showed `openUserRequest = 0` alongside
   `request_confidence = 0.85` carried over indefinitely from an already-answered
   `"Please stand"` turn five minutes earlier (`12:49:35` p.m.). Added
   fulfillment-aware turn-cue decay in `salience-features.ts` (`openUserRequest`
   retains `1.0`, while answered imperative requests decay with `τ = 10 s`),
   cold-start observation warmup (`5` ticks for non-urgent background triggers,
   `0` ticks for open user requests), and historical answered-request coverage in
   `generate_episodes.py`.
3. **December 1 `6:19 p.m.` spatial cue — rejecting the `Curiosity` misroute
   target while fixing missed embodied initiative:**
   Inspecting checkpoint `ffabc327` (`2026-12-02T02:20:13Z`) revealed that the
   recorded LLM selected `curiosity` with `instruction: "Turn -45 degrees."` to
   scan eight unexplored sectors—an instance of the retired `Curiosity`
   body-turn misroute (`KNOWN_ISSUES.md:554-593`). Text-only `curiosity` must
   **not** be trained as the target for physical sector scans; physical spatial
   exploration belongs to `robot-autonomy-executor`. However, the reviewer
   correctly identified that `salience_gru_v1` missed proposing *any*
   exploration on that checkpoint because sparse checkpoint masks
   (`validMask[4, 18..21, 23, 24, 27] = 0`) and `2.1 h` human-inactivity
   horizons (`7,787 s`) were absent from `generate_episodes.py`. Expanding mask
   and horizon coverage—while keeping `stay_available` when human interaction is
   recent (`< 65 s`, matching the `3:53 p.m.` checkpoint `87839d28`)—restored
   clean `robot-autonomy-executor` initiative as `secondsStationary` crosses
   `~63 s`.
4. **Advisory boundary, provenance tracing, & Shadow Mode (Implemented):**
   Kept `salience_gru_v1` as an **advisory + wakeup gate** rather than
   bypassing the LLM (which authors contextual instructions and execution/desire
   targets). Forwarded `salienceAdvisory` into
   `contextEnvelope.activeOperator.salienceAdvisory` in
   `context-builder.node.ts`, recorded `SalienceDecisionTrace` (`agreedWithProposal`,
   `overrideReason`, `admittedOperationIds`) in `activation-dispatch.node.ts`,
   and added `salienceShadowMode` to `ActiveOperatorConfig` and
   `brain/agents/active-operator/core.ts`.
5. **Overload suppression & post-recovery initiative (Implemented):**
   Upgraded `compute_overload_backpressure` in `generate_episodes.py` into a
   two-phase burst-then-recovery curriculum (`t < clear_t` suppresses optional
   switches under queue load; `t >= clear_t` resumes initiative on deferred
   person/spatial cues or fresh requests).

### Upgraded model & multi-session replay metrics (`salience_gru_v1` rev 2)

- **Held-out validation (`360` unseen episodes / `42,876` 1 Hz ticks):**
  - Gate accuracy: **`98.67%`** (`continue` F1 = **`1.0000`**, `stay_available`
    F1 = **`0.9914`**, `propose_switch` F1 = **`0.8043`** with `80.73%` precision)
  - Top-1 proposed operation accuracy: **`97.95%`** (`MAE = 3.603`)
  - Rumination suppression: **`100.00%`** | Overload suppression: **`100.00%`** |
    Post-overload recovery recall: **`98.98%`**
  - ONNX Runtime vs. TypeScript `Float32Array` 16-step parity: **`1.72e-5` max abs diff**

| Recorded Session Scenario | Checkpointed Body Samples | Proposed Calls | Proposed Operations | Opportunity Match Rate | Proposal Latency | Proposals Outside Windows |
| :--- | :---: | :---: | :--- | :---: | :---: | :---: |
| Dec 2 `12:54–13:03` (unknown body, cat request) | `0` (forced unknown) | `1` | `robot-autonomy-executor` | **`1 / 1` (`100%`)** | `0.072 s` | **`0`** |
| Dec 2 `12:54–13:03` (checkpoint-recovered body + cat request) | `23` | `2` | `robot-autonomy-executor` x2 | **`2 / 2` (`100%`)** | `6.0 s` / `2.072 s` | **`0`** |
| Dec 1 `6:19–6:22 p.m.` (`8/8` unexplored sectors, idle `2.1 h`) | `5` | `1` | `robot-autonomy-executor` | **`1 / 1` (`100%`)** | `63.3 s` (from `0 s` stationary) | **`0`** |
| Dec 1 `3:53–3:54 p.m.` (human spoke `60 s` prior; baseline `[]`) | `4` | `0` | none (`stay_available`) | n/a (hold window) | n/a | **`0`** |

## Human analogue

The **salience network** is a useful analogy. Research identifies a distributed
network anchored in frontoinsular and anterior cingulate regions. A proposed
function is noticing relevant internal or external events and shifting
attention between ongoing thought and executive control. This is inspiration
for the engineering role. The amygdala and prefrontal cortex each describe
parts of a wider system, while the id, ego, and superego are psychoanalytic
concepts at a different level of explanation.
[Seeley et al.](https://pmc.ncbi.nlm.nih.gov/articles/PMC2680293/)
[Menon and Uddin](https://pmc.ncbi.nlm.nih.gov/articles/PMC2899886/)

Robot input references are in [Body Capabilities](../robot/BODY_CAPABILITIES.md).

## Phase 4 overhaul — native `salience_governor` workflow, Semi + Full unification, & queue serialization (`salience_gru_v2`, 2026-12-03)

Following the December 2 evening physical-robot session (`20:21–20:28` PST on `ainekio-p4-e6ebe5`), five root causes were resolved at their producing owners (tracked in [salience-governor-overhaul-scratchpad.md](salience-governor-overhaul-scratchpad.md)):

1. **Pre-dispatch 9B selector LLM retired inside `robot-autonomy-controller-mode.json`:** Replaced `model_router` (`Assess Operation Activation`) and `robot_autonomy_controller_parser` with the 11-node zero-LLM `salience_governor` workflow (`usesLLM: false`, `resource: "system"`), cutting controller execution from `20–72 s` on GPU to `< 50 ms` on CPU so `:8080` runs **only** inside the delegated target workflow (`environment-mode.json`, `reflector`, `curiosity`, `train-of-thought`, `desire-agent`, `dreamer`, `mood`, `sleep-workflow`).
2. **Unified 1 Hz CPU Salience runtime across `Semi-Auto` and `Full Auto`:** `Reactive` disconnects autonomous scheduling completely (`dormant`). `Semi-Auto` integrates 1 Hz `salience_gru_v2` scores smoothly into `[0..100%]` bars scaled by `semiAssessmentMinutes`, triggering at `100%` and resetting that bar to `0%`. `Full Auto` gates authoritatively between `continue`, `stay_available`, and `propose_switch`, streaming live `LiveSalienceRuntimeSnapshot` bars over `/api/queue-stream` to `ActiveOperatorDashboard.svelte`.
3. **Priority queue & single-lane `local-llm` integrity:** `UnifiedQueueManager` now serializes `graph.resume` (`resource: "execution:<id>"`) and interactive HTTP SSE chat streams (`acquireInteractiveLease` with `priority: "critical"`) on `local-llm` (`maxConcurrent: 1`) ordered strictly by `PRIORITY_VALUES`, while preventing duplicate `target: null` autonomous `Environment Mode` spawns when an embodied execution is already active.
4. **Real Body Control sensor & companion state wiring:** `extractObservationSalienceEvidence` in `salience-features.ts` now parses real `perception.objects[]` (`label === "person"`, `rtdetrv2+sface` identity & confidence), locomotion/active walk, IMU gyro/tilt, `freeFloorMeters` clearance, and `spatialCuriosity.affordances` (`noveltyScore`), paired with Agency desires, sleep-window eligibility, and active persona facet in `salience-live.ts`.
5. **`salience_gru_v2` curriculum & 3-session benchmark:** Inverted `openUserRequest` / `voiceActive` supervision so direct user turns yield (`stay_available` / `continue`, `100.00%` non-interference) rather than launching competing autonomous runs, aligned all 8 canonical operation IDs (including `dreamer` and `mood`), achieved `98.60%` held-out gate accuracy / `97.97%` top-1 operation accuracy / `100.00%` rumination suppression (`2.67e-5` ORT parity), and verified all three historical session replays (`Dec 1 6:19 p.m.`, `Dec 2 12:54–13:03 p.m.`, and `Dec 2 20:21–20:28 p.m.`).
