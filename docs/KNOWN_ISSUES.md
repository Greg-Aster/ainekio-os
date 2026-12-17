# Known Issues

## Live V2 simulator replay leaves three motion issues open

**Open.** Observed December 14, 2026, around 4:24–4:27 p.m. Pacific in
Reactive Environment Mode on `ainekio-v2-sim`, session `ainekio-01`, with
MetaHuman release `851a17ec-fa7c-4e53-b185-85f324410f15`. The Local 35B
preset assigned Qwen4-35B to vision, persona, and autonomy with its 35B
tool-loop v13 and Persona adapters. The 0.8B triage and action-selection
roles remained enabled. The records below establish the preset and
commands, but do not identify which model made each disputed decision.

1. **Steering acknowledgement can still time out.** A 73° left turn
   (`58b2e07f-f231-4c06-a8b4-e0f01b52403c`, execution
   `cf102ab0-17ac-4711-b6d7-4f2c727f2a2e`) was accepted, and steering
   revision 1 was dispatched as gateway sequence 51. Body Control
   reported `walk update acknowledgement timed out`. Active Task
   detected a stall and requested a standing-hold stop while the
   steering acknowledgement was still unresolved. Body Control initially
   reported termination unconfirmed, then returned the original move's
   terminal `cancelled / stop` receipt. MetaHuman settled the steering
   update with its delivery still uncertain, and a later turn reached Body
   Control. The original acknowledgement timeout also occurred on the 9B
   preset. Its cause remains open. This replay does not establish that
   the older telemetry deadlock documented below recurred.
   [Active Task stop handling](../packages/core/src/nodes/environment/active-task.node.ts#L503) ·
   [Paired gateway regression](../packages/core/src/environment-interface/active-task-gateway.spec.ts#L531).
2. **Ainekio reports a backup it never commanded.** The straight 30 cm
   backup request finished as execution
   `855b8fa7-5b2d-4f87-b47a-d0d201823b22`.
   Ainekio said its backup hit a heading mismatch before the simulator
   reset. Neither MetaHuman's movement queue nor Body Control recorded a
   backup command for that turn. In the first conditional 73° turn
   request, execution `e8e2d11b-c285-48f8-af46-e9a17ee26452`, Ainekio
   similarly echoed earlier backup and odometry details without sending a
   movement command. The failure is visible in the reply and command
   records. The source of the stale narrative and whether triage,
   context, or the response model produced it remain unverified.
   [Environment tool loop](../packages/core/src/environment-interface/tool-loop.ts).
3. **A requested right turn was dispatched left.** The 15° right-turn
   request produced a Body Control move with `direction: left` and a
   `relativeTurn` goal of `+15°`
   (`9275801d-9daf-4b4b-bc81-270bffb4e0c3`, execution
   `db1415bb-4314-4bae-98b6-ac6481c793e8`). The move ended with
   `cancelled / stop`. Ainekio's initial reply said it was turning
   right. The records show a wrong-direction command, but do not
   establish the achieved yaw or whether the sign changed in model tool
   selection or command translation.
   [Relative-turn dispatch](../packages/core/src/nodes/environment/embodied-tool-dispatch.node.ts#L501) ·
   [Locomotion goal evaluation](../packages/core/src/environment-interface/active-task.ts#L335).

Evidence is in the Ainekio profile's `state/sessions/executions.sqlite`
and `state/conversation-buffer-conversation.json`, MetaHuman's
`logs/run/queue/work-items.sqlite`, and the Body Control episode records
for the simulator. No physical V2 run was part of this replay.

## Kokoro TTS speaks raw numeric/hex identifiers, telemetry fields, emojis, and overly verbose internal and conversational strings

**Resolved in source, `9b-v6` & `0.8b-v6` LoRAs trained/promoted, and built (2026-12-07):**

Observed on December 7, 2026 (`09:19`–`09:27` Pacific, V2 Simulator Full Auto session `ainekio-01`, verified in `profiles/Ainekio/state/sessions/executions.sqlite` `execution_outbox`, `profiles/Ainekio/state/conversation-buffer-inner.json`, `profiles/Ainekio/state/conversation-buffer-conversation.json`, and `logs/run/kokoro-server.log`):

- **Raw `Active Operator` diagnostic telemetry spoken aloud (`da0f809e`, `8ae39be6`, `9a4560a8`, `23c6e7d4`, `939ea164`, `bd5c05a1`):** [`activation-dispatch.node.ts`](../packages/core/src/nodes/robot-operator/activation-dispatch.node.ts) emits `innerEntry.content` strings formatted as `Intention: ...\n\nReason: ...` containing raw desire IDs, status flags, percentages, and governor float metrics, and [`robot-autonomy-controller-mode.json`](../etc/cognitive-graphs/robot-autonomy-controller-mode.json) wires `autonomy-inner-output` (`inner_dialogue_buffer`) directly into `tts-thinking-out` (`defaultMode: "inner"`). For example, `9a4560a8` (`09:22:39` Pacific) queued the following literal string to `local_tts` for Kokoro synthesis:
  > `Intention: Pursue cue-recalled desire "Investigate Scattered Boxes in Attic" (id=desire-1796596450335-56021bfa1066, status=planning) triggered by Cue resonance (58%) via car.`
  >
  > `Reason: SubconsciousCore escalate_embodied_loop (conf=87.3%, EVC=0.81, drive=desire_pursuit) (cue-recalled desire: "Investigate Scattered Boxes in Attic", status=planning)`
- **Step-by-step `Environment Mode` `reasoning_content` with 32-hex camera/track IDs and coordinate arrays spoken aloud (`28f30be1`, `6f95191f`):** [`environment-mode.json`](../etc/cognitive-graphs/environment-mode.json) routes each tool-loop turn's `reasoning_content` through `Inner Dialogue Buffer` into `tts-thinking-out` (`source: "environment-mode-inner"`, `mode: "inner"`). The tool-loop model generated full camera frame IDs, hex track IDs, tool parameter assignments, and 2D pixel coordinate arrays inside `reasoning_content` on every step—for example, emitting ten nearly identical `local_tts` items across frames `400`–`478` in `6f95191f` (`09:25:40`–`09:26:52` Pacific):
  > `Visually confirmed scattered boxes ahead in ainekio-camera-7749ed617ae04074b8cd3d58479d11-ainekio-v2-sim-3-478. Capture a fresh full-resolution photo and mark track d0434d7b8a224e8cabf4b7e4fa52c22b:1 inspected.`

  and:

  > `Visually confirmed scattered boxes ahead in ainekio-camera-7749ed617ae04074b8cd3d58479d9d11-ainekio-v2-sim-3-393. Project 2D image points [284, 705], [324, 694] to MoGe-2 for exact metric range and bearing.`

  Each synthesis call generated `~432,448` audio samples (`~18.0 s` of spoken digits and letters at `24 kHz`, `speed: 0.9`) while also spending LLM output tokens generating the verbose identifier strings on every loop iteration.
- **Long-winded literary prose and metric-heavy sentences in outward `conversation` speech (`e9bba9ff`, `74505c64`):** Outward `mode: "conversation"` items queued to `local_tts` included overly verbose literary narration and raw numeric state readouts rather than concise robot speech, such as `e9bba9ff` (`09:23:12` Pacific): `"The scent of old paper and dried lavender hangs heavy in the air, anchoring me to my desire as I investigate the scattered boxes before us."` and `74505c64`: `"I shift my focus to reinforce Safe Movement & Balance Awareness as I work within three meters at a bearing of negative seventeen point four degrees."`
- **Numbers, identifiers, and emojis passed through to Kokoro verbatim:** [`normalizeTextForSpeech`](../apps/site/src/lib/client/composables/useTTS.ts) and [`normalizeRobotSpeechText`](../packages/core/src/tts/robot-speech.ts) strip markdown, HTML tags, code fences, and `<think>...</think>` tags, leaving numeric/hex IDs, key-value telemetry (`id=...`, `conf=...`, `EVC=...`), coordinate arrays, and Unicode emojis intact in the payload sent by [`kokoro-service.ts`](../packages/core/src/tts/providers/kokoro-service.ts) to Kokoro `/synthesize`, so Kokoro reads out every digit, symbol/emoji name, and collapsed snake_case token (e.g. `[*_]{1,3}([^*_]+)[*_]{1,3}` collapsing `inspect_frame=true` and `target_point` into `inspectframe=true` and `targetpoint`).

[`salience-governor.node.ts`](../packages/core/src/nodes/robot-operator/salience-governor.node.ts) and [`activation-dispatch.node.ts`](../packages/core/src/nodes/robot-operator/activation-dispatch.node.ts) (`formatAutonomyInnerDialogueContent`) now keep `id=desire-...`, `status=...`, `conf=...`, `EVC=...`, and `drive=...` strictly in structured `meta.plannerDecision` / state JSON while emitting concise plain-English autonomy briefs and inner thoughts; [`parallel-reflex.ts`](../packages/core/src/environment-interface/parallel-reflex.ts) separates person-only social targets from non-person `cueEntityIndex` objects, omits raw `targetBearingDeg`/`targetRangeMeters` floats from speech `factualEvidence`, cleans telemetry from `activeObjective`, and excludes multi-paragraph or telemetry anomalies from `avoidRepeatingPhrases`; Body Control [`service.py`](../../Ainekio/Master/gateway/server/service.py) and [`detector_backend.py`](../../Ainekio/Master/gateway/detector_backend.py) shorten `instance_id` (`8` hex chars) and `_track_namespace` (`6` hex chars); [`generate-tool-loop-trajectories.ts`](../brain/training/environment-action-selector/generate-tool-loop-trajectories.ts) (`tool-loop-development.jsonl` / `tool-loop-evaluation.jsonl`) removes all `ainekio-camera-...` frame IDs, track IDs, `[x, y]` coordinate arrays, and `=true`/`=false` flags across all `3,897` affected `reasoning_content` turns (enforced in [`tool-loop.spec.ts`](../brain/training/environment-action-selector/tool-loop.spec.ts)); and [`text-normalizer.ts`](../packages/core/src/tts/text-normalizer.ts), [`kokoro-service.ts`](../packages/core/src/tts/providers/kokoro-service.ts), [`robot-speech.ts`](../packages/core/src/tts/robot-speech.ts), [`tts.node.ts`](../packages/core/src/nodes/output/tts.node.ts), [`useTTS.ts`](../apps/site/src/lib/client/composables/useTTS.ts), and [`TTSQueueConsumer.svelte`](../apps/site/src/components/TTSQueueConsumer.svelte) strip non-phonemic Unicode emoji sequences, skip un-speakable emoji-only items, and separate `snake_case` words cleanly without collapsing underscores.

## Full Auto in V2 Simulator falsely confirms an absent cue-recalled desire, re-escalates it repeatedly, and loses optical correspondence on `target_point` approach

Observed on December 7, 2026 (`09:19:07`–`09:27:00` Pacific) with the V2 Simulator (`robotId: "ainekio-v2-sim"`, `sessionId: "ainekio-01"`) in the MuJoCo Ainekio Proving Lab, serving `qwen3.5:9b` with `tool-loop-distilled-9b-v5-20261206` and `environment-0.8b-base` with `tool-loop-distilled-0.8b-v5-20261206`:

- **Baseline interactive visual check prior to Full Auto (`cccc7c38`, `09:19:07`–`09:19:21` Pacific, Reactive mode):** When asked `"what do you see?"`, `Environment Mode` called `sense_environment({"capture_photo": true, "curiosity_sectors": true})`, received a `448×336` VLM JPEG (`18,937` bytes; full-resolution `115.8 KB` frame persisted in `ExecutionStore`), and replied: `"Right in front of me is a sleek V2 command center with glowing blue walkways and several data screens overhead."`
- **False visual confirmation of an absent cue-recalled desire target (`d37ad718`, `09:20:59`–`09:21:44` Pacific; `a14cc186`, `09:21:52`–`09:22:31` Pacific):**
  - Body Control `RT-DETRv2` classified the wide overhead Proving Lab display (`0.95 × 0.43` normalized bounding box) as `"train"` (`confidence: 0.45–0.67`), producing `52%–88%` cue resonance against `desire-1796596450335-56021bfa1066` (`"Investigate Scattered Boxes in Attic"`, `status: "planning"`, while `Desire Plan & Review` execution `865655c6` sat in `waiting`).
  - `Active Operator` (`da0f809e`) launched `Environment Mode` (`d37ad718`) with `Pursue cue-recalled desire "Investigate Scattered Boxes in Attic" (status=planning) triggered by Cue resonance (88%) via train`. The simulator camera frame (`ainekio-v2-sim-3-141`) showed only the dark Ainekio Proving Lab (neon cyan walkways, red-and-white slalom barrels, green floating diamond ring, overhead telemetry screens, and a solid black floor, with no cardboard boxes or attic present).
  - On Step 1 of `d37ad718`, before `sense_environment({"inspect_frame": true})` returned an image, the model called `speak_aloud` with `"I see a pile of cardboard boxes right ahead in the attic storage area."` On Step 2, after receiving the `448×336` Proving Lab frame, it called `sense_environment({"capture_photo": true, "points": [{"label": "scattered cardboard boxes", "point": [527, 735]}, {"point": [661, 734]}, {"point": [660, 854]}, {"point": [528, 855]}]})` pointing onto the empty black floor (`MoGe-2` returned `range_m: 0.67–0.87`, `bearing_deg: -1.5` to `-9.1`), and on Step 3 called `complete_or_park_objective({"outcome": "completed"})` speaking `"Found your scattered cardboard boxes right ahead in the attic storage area!"`
- **Repeated Full Auto re-dispatch of the same `status: "planning"` cue-recalled desire (`d37ad718` -> `a14cc186` -> `28f30be1` -> `6f95191f`):**
  - Eight seconds after `d37ad718` completed (`09:21:44`), `Active Operator` (`8ae39be6`, `SubconsciousCore escalate_embodied_loop`, `EVC=0.89`, `drive=desire_pursuit`) re-escalated the same `desire-1796596450335-56021bfa1066` into `a14cc186` (`09:21:52`–`09:22:31` Pacific), which again completed with `"Found your scattered cardboard boxes right ahead in the attic storage area!"`
  - `Active Operator` (`9a4560a8`) escalated the same desire a third time into `28f30be1` (`09:22:39`–`09:24:39` Pacific, `222` execution events before being cancelled when `Active Operator` was switched to Reactive mode). When Full Auto was re-enabled at `09:24:58`, `Active Operator` (`23c6e7d4`) immediately escalated the same desire a fourth time into `6f95191f` (`09:24:59`–`09:27:00` Pacific, `96` execution events before being cancelled when switched back to Reactive mode).
- **`target_point` approach rejected with `Selected source-to-current optical correspondence lost` (`a14cc186`):**
  - In `a14cc186`, Step 1 called `move_body({"mode": "approach", "target_label_or_id": "boxes"})` and received `error: "target_not_visible"`. Step 2 called `sense_environment({"inspect_frame": true, "curiosity_sectors": true})`, and Step 3 called `move_body({"mode": "approach", "target_point": [496, 742], "stop_meters": 0.4})` targeting `[496, 742]` on the solid black Proving Lab floor while the robot was stationary. The command returned `action_id: null` and `error: "Selected source-to-current optical correspondence lost"` without initiating motion.

## Desire Plan & Review fails during planning and strands desires in `reviewing` without a plan

**Resolved in source and built (2026-12-06):**

During the `16:46:30`–`16:50:44` Pacific V2 Simulator Full Auto run (`ainekio-01`), once [`Desire Generator`](../brain/agents/desire-generator/core.ts) (`c182a9f4`) nurtured `desire-1796596450335-56021bfa1066` (`"Investigate Scattered Boxes in Attic"`) out of `nascent` as ready for planning, [`Desire Plan & Review`](../brain/agents/desire-planner/core.ts) failed across three distinct failure modes before `governor.ts` gated `desire-agent` under `saturated_unchanged_evidence`:
- **Unplanned branch into Alignment Review (`3038fcac`, `16:48:10`):** [`desire-alignment-reviewer.node.ts`](../packages/core/src/nodes/agency/desire-alignment-reviewer.node.ts) threw `Alignment Review requires a desire and validated plan` when `node 8` (`desire_feasibility`) skipped `node 9`/`node 5`/`node 6` while `node 7` (`desire_updater`, `newStatus: "reviewing"`) lacked an activation gate and still ran from `node 1`'s `desire` edge with `plan: undefined`.
- **Single-option `choice` question crash (`64bf6a33`, `16:49:12`):** [`desire-questions.ts`](../packages/core/src/agency/desire-questions.ts) threw `Choice question 1 must include at least two options` because [`desire-question-generator.node.ts`](../packages/core/src/nodes/agency/desire-question-generator.node.ts) called `callLLM` without a structured `jsonSchema` constraint.
- **Stranded `reviewing` state without persisted plan (`00:49:44.952`):** Because `node 7` persisted `status: "reviewing"` with `plan: undefined` before `review` threw, [`brain/agents/desire-planner/core.ts`](../brain/agents/desire-planner/core.ts) subsequently failed with `Cannot resume review for desire desire-1796596450335-56021bfa1066 without a persisted plan`.

[`desire-planner.json`](../etc/cognitive-graphs/desire-planner.json) now gates `node 6` (`Validate Plan`) on `requiredInputs: ["plan"]`, `node 7` (`Persist Validated Plan`) on `node 6.valid === true`, and `verdict` (`desire_verdict`) on `requiredInputs: ["desire", "alignmentReview", "safetyReview", "trustLevel"]`; [`desire-updater.node.ts`](../packages/core/src/nodes/agency/desire-updater.node.ts) refuses `newStatus === 'reviewing'` without a plan; [`desire-question-generator.node.ts`](../packages/core/src/nodes/agency/desire-question-generator.node.ts) enforces `CLARIFYING_QUESTIONS_JSON_SCHEMA` (`options` `minItems: 2` on `choice` questions); and [`brain/agents/desire-planner/core.ts`](../brain/agents/desire-planner/core.ts) repairs any planless `reviewing` desire back to `status: "planning"` so it re-enters plan generation cleanly.

## Unprompted `park_objective` / `resume_parked_objective` churn without a preemption trigger

**Resolved in source and built (2026-12-06):**

During the `16:48:06`–`16:50:42` Pacific V2 Simulator Full Auto run (`ainekio-01`), `SubconsciousCore`'s `ObjectiveModulationHead` emitted `park_objective` during uncontested autonomous exploration when no human request, voice activity, or body fault was present, and [`executeParallelReflexAndModulation`](../packages/core/src/environment-interface/parallel-reflex.ts) executed `subconscious_park` unconditionally:
- **Premature autonomous parking without preemption (`ecff78a9` at `16:49:34`, `f1d26ac8` at `16:50:22`):** Active `Environment Mode` searches were parked mid-scan (`subconscious_park` + `stop`) with `openUserRequest === false` and `voiceActive === false`, then immediately re-queued via `resume_parked_objective` (`e34b5ad4` -> `f1d26ac8` at `16:50:05`).
- **Unscoped `projectedParked[0]` fallback across bodies (`d1ee971e` -> `1d2062ae` at `16:50:24`):** Both the physical V2 robot (`robotId: "ainekio-p4-e6ebe5"`) and V2 Simulator (`robotId: "ainekio-v2-sim"`) shared `sessionId: "ainekio-01"`, allowing `projectedParked[0]` to resume an older physical-robot attic objective inside the simulator.

[`parallel-reflex.ts`](../packages/core/src/environment-interface/parallel-reflex.ts) now requires an active preemption trigger (`openUserRequest`, `voiceActive`, body disconnect, servo stall, or measured low battery) before executing `park_objective`, and [`foreground-mind.ts`](../packages/core/src/subconscious-governor/foreground-mind.ts), [`token-bus.ts`](../packages/core/src/subconscious-governor/token-bus.ts), and [`parallel-reflex.ts`](../packages/core/src/environment-interface/parallel-reflex.ts) scope `parkedGoals` and `parkedObjectiveSummary` to `(sessionId, robotId)` so parked goals never leak across physical and virtual bodies or across sessions (verified in [`parallel-reflex-and-park-resume.spec.ts`](../packages/core/src/environment-interface/parallel-reflex-and-park-resume.spec.ts)).

## Standalone non-durable command receipts spawn unprompted Environment Mode turns

**Resolved in source and built (2026-12-06):**

During the `15:05:18`–`15:08:18` Pacific physical V2 Full Auto run (`ainekio-p4-e6ebe5`), `SubconsciousCore` dispatched standalone non-durable `faceExpression` commands via [`parallel-reflex.ts`](../packages/core/src/environment-interface/parallel-reflex.ts) every `~15 s` (`15:05:16`–`15:06:37`). When P4 returned `feedback: [{ type: "completed", message: "done", data: { command: "face" } }]` without text, visual frames, or body-event metadata, [`environmentObservationNeedsCognition`](../packages/core/src/api/handlers/environment-bridge.ts) treated `Boolean(observation.feedback?.length)` as unconditionally requiring cognition, and [`publishEnvironmentObservation`](../packages/core/src/environment-interface/store.ts) fell through (`parentWork?.durable` undefined) to enqueue eight `priority: "high"` `environment.observation` tasks (`a3270c1a`, `43449006`, `8aaf06a9`, `946f1968`, `12b41fe4`, `43889b58`, `36b3416b`, `626ac0ce`). Each receipt launched an unprompted 9B `Environment Mode` execution (`8a756cff`, `ecc15b99`, `f0b7a816`, `6430061d`, `54473cb4`, `060b0f0b`, `cc456571`, `ea1bf604`) with `userMessage: ""`, repeatedly capturing photos and posting duplicate `"I took a photo of the cluttered storage loft."` (`5x`) and `"Your attic space feels rich with untold stories!..."` (`2x`) replies while saturating `local-llm`.

[`environmentObservationNeedsCognition`](../packages/core/src/api/handlers/environment-bridge.ts) (`observationFeedbackNeedsCognition`) now checks the correlated `environment_command` owner: feedback-only observations enter cognition only when their `actionId` belongs to a durable workflow execution (`parentWork.durable`), carries `robotObserver` metadata, or has no local standalone command owner. Standalone non-durable command receipts (`faceExpression`, `stop`, `speak`) persist their observation and feedback in Bridge state via `recordEnvironmentObservation` (`graphQueued: false, reason: "state_only_observation"`) without queuing `Environment Mode` turns (verified in [`compatibility.spec.ts`](../packages/core/src/environment-interface/compatibility.spec.ts)).

## Full Auto repeatedly dispatches `desire-planner` on `nascent` desires and loops on failure

**Resolved in source and built (2026-12-06):**

At `14:34:08` Pacific (`e4fda0f4`), `Desire Generator` created `desire-1796596450335-56021bfa1066` (`"Investigate Scattered Boxes in Attic"`, `status: "nascent"`). When `SubconsciousCore` recalled that desire (`77–88%` cue resonance) and selected `desire-agent`, [`salience-governor.node.ts`](../packages/core/src/nodes/robot-operator/salience-governor.node.ts) mapped `status === 'nascent'` to `operation: 'plan'` (`agent.desire-planner`), which requires `status === 'planning'` (`prepareTargetDesire` in [`desire-planner/core.ts`](../brain/agents/desire-planner/core.ts)) and exited with code `1`. Because [`governor.ts`](../packages/core/src/active-operator/governor.ts) ignored `state === 'failed'` runs when computing `latestDesireRunAtMs`, [`live-runtime.ts`](../packages/core/src/subconscious-governor/live-runtime.ts) renewed `recalledAt` every 200 ms and unlocked `desire-agent` without checking `catalystMs > latestDesireAttemptMs`, and [`brain/agents/active-operator/core.ts`](../brain/agents/active-operator/core.ts) immediately re-evaluated on `queue.task_terminal`, `Active Operator` re-dispatched the same failing `desire-planner` task seven times between `15:05:22` and `15:06:45` (`e301744c`, `359156dd`, `16d1b7f7`, `89dab463`, `73abe13d`, `010832b1`, `72c0bc6c`).

[`lifecycle-policy.ts`](../packages/core/src/agency/lifecycle-policy.ts) now exports `recommendedOperationForStatus` as the single status-to-operation owner (`nascent | evaluating -> 'nurture'`, `pending | planning | reviewing -> 'plan'`, `approved -> 'execute'`, `awaiting_review -> 'review'`, owner-held/paused/terminal -> `null`); [`salience-governor.node.ts`](../packages/core/src/nodes/robot-operator/salience-governor.node.ts) routes `'nurture'` to `target: null` (`agent.desire-generator`); [`governor.ts`](../packages/core/src/active-operator/governor.ts) maps all Desire Agent sub-handlers (`agent.desire-planner`, `agency.desire-execute`, `agency.desire-outcome-review`, `agency.desire-checkin`) and records both `completed` and `failed` runs in `latestDesireAttemptAt`; [`live-runtime.ts`](../packages/core/src/subconscious-governor/live-runtime.ts) preserves initial `recalledAt` timestamps and only unlocks `desire-agent` when a catalyst is newer than `latestDesireAttemptAt`; and [`task-catalog.node.ts`](../packages/core/src/nodes/robot-operator/task-catalog.node.ts) reuses supplied `salienceProposal` without running a duplicate neural pass (`55/55` tests passing).

## Parallel reflex speech fires without an external social trigger, lacks role framing, and resets Governor evidence gates

**Resolved in source and built (2026-12-06):**

During the `14:33` and `15:05` Full Auto runs, three interacting defects in [`parallel-reflex.ts`](../packages/core/src/environment-interface/parallel-reflex.ts), [`conversation-buffer.node.ts`](../packages/core/src/nodes/output/conversation-buffer.node.ts), and [`governor.ts`](../packages/core/src/active-operator/governor.ts) produced unprompted out-of-character speech and prevented quiet GPU idle:
- **Unprompted reflex speech without social/state transitions:** `SubconsciousCore`'s `parallelReflex.fastSocialSpeech` emitted `overwhelm_hold_moment`, `brief_acknowledge`, and `status_aside_while_working` every `~25 s` (`a01da282`, `6b98237c`, `6a131309`, `aee9bebf`, `2d145009`) when no person had appeared or spoken.
- **Raw JSON user message without conversation framing:** [`admitReflexConversationDelivery`](../packages/core/src/environment-interface/parallel-reflex.ts) submitted `{ role: 'user', content: JSON.stringify(factualEvidence) }` (including raw `affect` floats) with no system framing to the `lightweight` model role (`qwen3.5:9b`), causing meta-acknowledgements (`"Understood! I am ready to proceed as Ainekio with the specified emotional and cognitive parameters. How can I assist you?"`) and repeated 200-token fiction (`"The attic air hangs heavy with the scent of old paper and dried lavender..."`).
- **Self-generated output treated as fresh external evidence:** [`measureLatestExternalEvidenceMs`](../packages/core/src/active-operator/governor.ts) read all `conversation` and non-inner-TTS `robot` buffer entries as external evidence, so autonomous `parallel-reflex` utterances and autonomous `robot` action receipts continuously advanced `baselineFloorMs` and unlocked saturated inner/desire operations.

[`parallel-reflex.ts`](../packages/core/src/environment-interface/parallel-reflex.ts) now enforces situational preconditions before admitting reflex speech (`greet_person` requires a visible person; `brief_acknowledge` requires a visible person or open user request; `status_aside_while_working` requires both an active objective and a social listener/request; `overwhelm_hold_moment` requires genuine load pressure alongside a social listener/request), prepends the owner-approved `REFLEX_CONVERSATION_SYSTEM_PROMPT` as `messages[0]`, and omits raw `affect` floats from `factualEvidence`. [`conversation-buffer.node.ts`](../packages/core/src/nodes/output/conversation-buffer.node.ts), [`store.ts`](../packages/core/src/environment-interface/store.ts), and [`environment-bridge.ts`](../packages/core/src/api/handlers/environment-bridge.ts) preserve autonomous provenance (`origin: 'autonomy'` and `commandSource`), and [`measureLatestExternalEvidenceMs`](../packages/core/src/active-operator/governor.ts) excludes self-generated autonomous `conversation` and `robot` buffer entries so quiet-idle pacing holds until fresh human turns or physical `bodyEvent` signals arrive (verified in [`parallel-reflex-and-park-resume.spec.ts`](../packages/core/src/environment-interface/parallel-reflex-and-park-resume.spec.ts) and [`governor-salience.spec.ts`](../packages/core/src/active-operator/governor-salience.spec.ts)).

## Full Auto treats an unavailable battery reading as a drained battery

**Resolved in source (2026-12-06; live physical V2 re-verification ready):**

With the physical V2 (`ainekio-p4-e6ebe5`) connected and its hardware battery sense circuit not yet attached (`power_monitor_ready: false, vbat: 0`), `SubconsciousCore` ([`token-bus.ts`](../packages/core/src/subconscious-governor/token-bus.ts)) treated the unready monitor as nominal/unmeasured and selected an unexplored sector, whereas downstream Environment Mode producers ([`bridge-input.node.ts`](../packages/core/src/nodes/environment/bridge-input.node.ts), [`tool-loop.ts`](../packages/core/src/environment-interface/tool-loop.ts), [`embodied-tool-wait.node.ts`](../packages/core/src/nodes/environment/embodied-tool-wait.node.ts), [`robot-operator/context-builder.node.ts`](../packages/core/src/nodes/robot-operator/context-builder.node.ts), and [`robot-status.ts`](../packages/core/src/robot-status.ts)) forwarded `vbat: 0` without checking `power_monitor_ready !== false && vbat > 0`. That injected `"battery_v": 0` into `messages[1].robot` (`6634efb5`, `839a5186`), causing `tool-loop-distilled-9b-v4` to park for a drained `0V` battery.

[`measuredRobotBatteryVoltage`](../packages/core/src/environment-interface/tool-loop.ts) now gates measured voltage on `power_monitor_ready !== false && vbat > 0` across `compactRobotBaseline`, `Environment Bridge Input`, `embodied_tool_wait` motion deltas, `compactControllerState`, and `compactLiveRobotStatusForModel` (preserving raw `{ voltage: 0, monitorReady: false }` diagnostic telemetry in `readRobotStatusLive`). Unattached monitors omit `battery_v` as unknown (verified against live `qwen3.5:9b` + `tool-loop-distilled-9b-v4` on the physical robot payload: proceeds directly to `sense_environment`), while attached monitors (`power_monitor_ready: true, vbat > 0`) report real voltage automatically without code changes.

## Apparent servo stalls while standing still

**Resolved and deployed via Wi-Fi OTA (`ainekio-p4-e6ebe5`, `ota_1` accepted, 2026-12-06):**

Decompressed `evidence` snapshots in `Ainekio/build/gateway/physical/freestyle-recordings.sqlite` showed all four `rear_right_carrier` (`joint 4`, `mask=16`, `cmd_seq=0`, `outputs_released: true`) cutoffs (`2026-12-03` `04:31:31Z`/`04:47:15Z` and `2026-12-06` `20:51:52Z`/`22:38:48Z`) began at exact `T + 180.0 s` after the preceding motion command, when P4's local 3-minute inactivity timer (`rest_step` in [`body.c`](../../Ainekio/Slave/firmware/esp32p4-wifi6/main/body.c#L2583)) started built-in `lay_down` (`command_sequence: 0, connection: 0`, `release_on_complete = true`). Folding onto the belly drove `rear_right_carrier` from standing `444 mV` past its 3-point calibration window to `1,440–1,445 mV` (`above_calibration`), where potentiometer end-travel diverges from linear `[point[1], point[2]]` extrapolation; `1.7–2.5 s` later, `lay_down` finished and emitted the expected all-joint `mask=4095` feedback-range notice.

Commit `f595dfec` (`2026-12-02`) had dropped the `joint_pulse` (`raw_in_range && filtered_in_range`) guard inside `jam_measurement` in [`servo_feedback_position.c`](../../Ainekio/Slave/firmware/esp32p4-wifi6/main/servo_feedback_position.c#L75), linearly extrapolating out-of-calibration ADC readings into synthetic `> 7°` stall/thermal errors even though `ainekio_p4_feedback_frame`, `usable_mask`, and [`body_events.py`](../../Ainekio/Master/gateway/body_events.py#L46) already treated out-of-range feedback as unusable (`motion_policy: "continue_authored_motion"`). `jam_measurement` now requires `joint_pulse(s, j, &pulse_us)` again: out-of-calibration readings report `below_calibration` / `above_calibration` health, clear stall progress, and cool `thermal_load` toward `0`, while genuine mechanical jams inside calibrated `[point[0], point[2]]` range still report `servo_stall` and trip `ainekio_p4_feedback_thermal_step` in `~8.5 s` ([`test_servo_feedback_position.c`](../../Ainekio/Slave/firmware/esp32p4-wifi6/tests/test_servo_feedback_position.c#L325)). Upload [`ainekio_p4_body.bin`](../../Ainekio/Slave/firmware/esp32p4-wifi6/build/ainekio_p4_body.bin) via Body Control OTA to deploy on hardware.

## SubconsciousCore qualification fails two mid-walk scenarios

**Resolved in source (2026-12-06; physical Full Auto qualification remains open):**

Both software qualification scenarios now pass (`6/6` in [`subconscious-live-qualification.spec.ts`](../packages/core/src/subconscious-governor/subconscious-live-qualification.spec.ts)):
- **Greeting during a search:** [`admitReflexConversationDelivery`](../packages/core/src/environment-interface/parallel-reflex.ts) enters `environment-conversation-mode.json` in durable `waiting` state (`store.enterWaitingWork`) and queues `environment.conversation` on `local-llm`, setting `speechQueued: true` while [`resolveInFlightEnvironmentObjectiveFallback`](../packages/core/src/subconscious-governor/token-bus.ts) exposes Iteration-1 active objectives before first tool commit and clears `justAppeared` once `greetedRecently` is recorded.
- **Urgent request during an autonomous walk:** In-flight Iteration-1 `Environment Mode` objectives are projected into `GoalDesireObjectiveTokens` (`active_objective`), allowing `SubconsciousCore` to emit `park_objective` (`subconscious_park` deduplicated per execution in `parallel-reflex.ts`), dispatch `stop`, retain the objective in `parkedGoals`, and resume the same `objectiveId` once the human turn finishes.

## Full Auto exploration repeatedly scanned simulator sectors

**Resolved in source (2026-12-03; live V2 simulator re-verification and next manual `tool-loop` LoRA re-fit remain open):**

Inspection of the `11:40:28`–`11:47:08 a.m.` Pacific V2 simulator run (`logs/run/queue/work-items.sqlite`, `profiles/Ainekio/state/sessions/executions.sqlite` execution `4db5c593-d29d-4051-84cc-98014cad9a03`, and `logs/audit/2026-12-03.ndjson`) established that `salience_gru_v2` triggered **once** (`action:robot_autonomy_controller_completed: 1`) and held `continue` for the entire 6m 36s run with zero duplicate autonomous spawns, while exposing three downstream producer defects now repaired at their owners without hardcoded step caps:

- **Dev inner-thought TTS FIFO backlog (`~70` queued items -> superseded at queue owner):** `69` of the `71` cancelled queue items at shutdown were `environment.command` (`type: "speak"`, `speechMode: "inner"`) waiting on single-lane `environment-speech:ainekio-01` (`68` unstarted + `1` interrupted mid-playback; all `32` `move` items completed cleanly) because [`Speak Thoughts Aloud (Dev)`](../etc/cognitive-graphs/environment-mode.json) (`tts-thinking-out`, `defaultMode: "inner"`) emitted `8.3–9.2 s` Kokoro clips every `~3.5 s`. [`UnifiedQueueManager.applySpeechInterruption`](../packages/core/src/queue/unified-queue-manager.ts) and [`TTSDeliveryQueueStore.enqueue`](../packages/core/src/tts/delivery-queue.ts) now supersede completely unstarted stale `inner` thoughts on the same session (discarding unstarted `.pcm` spool artifacts) while preserving outward `conversation` speech and active/multi-chunk playback.
- **Autonomy brief & envelope handoff (`0` photos, `0` chat messages -> aligned at controller/context owners):** [`buildGroundedSalienceBrief`](../packages/core/src/nodes/robot-operator/salience-governor.node.ts) previously formatted `explore_sector` (`sector_1_45deg`) as `"Inspect sector_1_45deg near bearing 45° (explore_sector)..."`, while [`active_operator_dispatch`](../packages/core/src/nodes/robot-operator/activation-dispatch.node.ts), [`robot-autonomy-controller-mode.json`](../etc/cognitive-graphs/robot-autonomy-controller-mode.json), and [`environment_event_request`](../packages/core/src/nodes/environment/body-event.node.ts) omitted `autonomyTasks`, `activationState`, and `activeDesires` from `robotOperatorContext`, leaving `"autonomy": {}` empty in `messages[1]` and pushing the prompt-distilled `tool-loop` LoRA (seeded by an initial `0.78`-conf simulator wall `"train"` false-positive) into a `capture_photo: false` OWLv2 object search (`owlv2_queries: ["train", "locomotive"]`). `buildGroundedSalienceBrief` now emits the canonical non-prescriptive autonomous wakeup requests (keeping factual sensor detail in `reason`), and `robotOperatorContext` forwards `autonomyTasks`, `activationState`, and `activeDesires` end-to-end into `messages[1].autonomy`.
- **Perpetual `explore_sector` affordances, unwrapped yaw, & empty-sector `tool-loop` trajectories (`113` steps -> repaired at curiosity/delta/dataset owners):** [`compactSpatialCuriosity`](../packages/core/src/environment-interface/tool-loop.ts) and [`extractObservationSalienceEvidence`](../packages/core/src/active-operator/salience-features.ts) no longer forward shifting `explore_sector` `top_affordance` entries or inflate `topSectorPriority` (`0.66`) on already-observed sectors; `compactSpatialCuriosity` projects wrapped `yaw_deg` (`[-180, 180]`) and relative `unvisited_turns` (`{ sector, turn_deg }`) from current heading; [`embodied_tool_wait`](../packages/core/src/nodes/environment/embodied-tool-wait.node.ts) wraps cumulative IMU `yaw.degrees` (eliminating `yaw_deg: 977`) across motion and sense deltas; and [`generate-tool-loop-trajectories.ts`](../brain/training/environment-action-selector/generate-tool-loop-trajectories.ts) (`tool-loop-development.jsonl` / `tool-loop-evaluation.jsonl`) now covers all 8 starting sectors, `unvisited_turns`, `active_desires: []`, and empty-sector (`visible_hits: []` / `detections: []` -> `sense_environment(capture_photo: true)` -> `complete_or_park_objective(completed)`) `full_auto_exploration` trajectories ready for the next manual `tool-loop` LoRA fit.

## Full Auto stayed available after completing simulator exploration

**MetaHuman OS autonomy & memory owners resolved in source (2026-12-03); external simulator level-switch WebSocket `1002` disconnect remains open in Merkin / Ainekio:**

Trace of the `1:05:59`–`1:52:21 p.m.` Pacific V2 simulator run (`db80eb9e-cd81-4dbb-80f3-908ad89b3d74`, `e6c4a2cf-c72d-411d-a982-153c2b691bbb`, `c594a92d-62e4-46f2-90e6-ca1f63a740ce` in `profiles/Ainekio/state/sessions/executions.sqlite`, `logs/run/robot-operator-state.json`, and `profiles/Ainekio/memory/episodic/`) confirmed that `db80eb9e` scanned all 8 sectors, captured confirmation photos with zero speech backlog, and completed at `1:11:43 p.m.` (`21:11:43Z`), after which Full Auto remained on `stay_available` for `41` minutes (`1:11:43`–`1:52:21 p.m.`) due to three MetaHuman OS defects now repaired at their owners:

- **Severed Persona Memory persistence on autonomous executions (`0` episodic memories written across `21:05`–`21:11Z` -> restored at Coordinator handlers):** [`execution-engine.ts`](../packages/core/src/queue/execution-engine.ts) set `allowMemoryWrites: Boolean(conversationInput) && canWriteMemory('environment')` on `environment.observation` (evaluating to `false` whenever player text was empty on `robotObserver` / `bodyEvent` turns), and [`robot-autonomy-trigger-handler.ts`](../packages/core/src/active-operator/robot-autonomy-trigger-handler.ts) hardcoded `allowMemoryWrites: false` on `workflow.robot-autonomy-controller`. Both [`memory_capture`](../packages/core/src/nodes/output/memory-capture.node.ts) and [`inner_dialogue_saver`](../packages/core/src/nodes/cognitive/inner-dialogue-saver.node.ts) silently skipped every autonomous intention, inner thought, and spoken exploration summary, leaving `Reflector`, `Train of Thought`, `Dreamer`, `Curiosity`, and `Desire Agent` with zero episodic records of what Ainekio saw or did. Both handlers now honor `canWriteMemory('environment')`.
- **Live salience feature projection poisoning (`consecutive_same_op_norm = 1.0`, `last_model_latency_norm = 1.0`, `inner_rumination_score` blinded -> repaired in [`salience-live.ts`](../packages/core/src/active-operator/salience-live.ts), [`autonomy-activity-history.node.ts`](../packages/core/src/nodes/robot-operator/autonomy-activity-history.node.ts), [`task-catalog.node.ts`](../packages/core/src/nodes/robot-operator/task-catalog.node.ts), and [`governor.ts`](../packages/core/src/active-operator/governor.ts)):**
  - `salience-live.ts` previously counted `consecutiveSame` across 17-hour-old and cancelled runs (`5/5 -> 1.0`, matching rumination-storm suppression), measured multi-minute durable embodied expedition span (`344 s` across 8 sectors) as single-call `lastModelLatencySec` (`30/30 -> 1.0`, matching compute-overload suppression), and sliced `inner.slice(-12)` *before* filtering `role === 'reasoning'` (so 37 tool-step reasoning entries hid prior reflections and left `inner_rumination_score` invalid).
  - `projectAutonomyActivityOutcomes` now exposes durable execution `updatedAt`; `salience-live.ts` resolves true durable completion timestamps, measures single-turn settlement latency within a `120 s` recency window, bounds `consecutiveSame` (`<= 15 m`, non-cancelled, post-human-turn) and `recentFailureCount` (`<= 10 m`, `failed` only), filters `role !== 'reasoning'` before slicing `inner`, and resolves admissible controller candidates via `resolveControllerAdmissibleTaskIds` (excluding disabled `mood` and capacity-full `curiosity` up front); and `governor.ts` includes `dreamer` in `INNER_RUMINATION_OPERATIONS` and gates `desire-agent` on unchanged external + inner evidence.
- **Post-exploration `stay_available` training gap & 0-desire deadlock in `salience_gru_v2` -> repaired in [`generate_episodes.py`](../brain/training/salience-governor/generate_episodes.py) and retrained into `out/salience-governor/active/salience_gru_v2.*`:** Previously, `spatial_curiosity_vs_body_safety` labeled `100%` of post-exploration `done` ticks (`unexplored_ratio <= 0.20`, `sec_since_exec < 180 s`) as `stay_available`, and `desire-agent` was only trained to fire when `eligible_desires >= 1` or a human uttered a wish (`profiles/Ainekio/state/agency/` had `0` desires). Added `continuous_companion_lifecycle` and post-exploration transitions (`reflector` -> `desire-agent` even at `0` existing desires -> `train-of-thought` -> waking `dreamer` -> embodied `robot-autonomy-executor` re-engagement) across arbitrary `human_turn_novelty` (`0.0..0.90`), holding `97.6%` gate accuracy, `98.9%` top-1 operation accuracy, and `100%` rumination & live-user-exchange non-interference.
- **Upgraded to Generation 5 `5 Hz` Continuous Subconscious Neural Governor (`SubconsciousCore`, 2026-12-03):** Superseded single-track 44-float scalar gating as the primary autonomous controller with [`packages/core/src/subconscious-governor/`](../packages/core/src/subconscious-governor/) and [`out/subconscious-governor/active/subconscious_core_v1.*`](../brain/training/subconscious-governor/) (`15,046,213` parameters, `5 Hz` / `200 ms` closed loop + immediate perception wakeups in [`brain/agents/active-operator/core.ts`](../brain/agents/active-operator/core.ts), `5.75 ms` CPU inference / `7.56 ms` full-pipeline median tick, `1.144e-5` ONNX Runtime parity). `SubconsciousCore` ingests live multimodal `StateTokenSet` groups (`SceneEntityTokens`, `BodyAndComputeToken`, `PersonaAffectToken`, `GoalDesireObjectiveTokens` including dormant desires and parked objectives, and `StreamMemoryTokens` + shared `ForegroundMindState`) and emits five parallel heads (`DriveSalienceHead`, `ParallelReflexSocialHead` via [`parallel-reflex.ts`](../packages/core/src/environment-interface/parallel-reflex.ts) & `environment-conversation-mode.json` visible `tts-out`, `ObjectiveModulationHead` for non-blocking `subconscious_steer` and `subconscious_park`/resume across [`ExecutionStore.projectedTasks`](../packages/core/src/durable-execution/store.ts), `MemoryDesireResonanceHead` cue-triggering dormant desires, and `CortexEscalationHead`), alongside restored factual `companion` context (`persona_name`, `active_facet`, `standing_goals`, `foreground_mind`) in `Environment Mode` `messages[1]` and `1,710` dev / `242` eval companion tool-loop trajectories.
- **Separate simulator level-switch disconnect & offline reply echo (external to MetaHuman OS):** At `1:19:49 p.m.`, switching levels in the browser simulator (`Merkin`) caused Body Control (`Ainekio/Master/gateway/server/service.py:1226-1231`) to close the simulator WebSocket with code `1002` (`malformed control frame: invalid JSON` on a text frame). When `"what do you see?"` arrived at `1:23:18 p.m.` (`e6c4a2cf`), `body_connected` and `camera_ready` were `false`, and `Qwen3.5-9B` echoed an earlier offline stretch message from `recent_dialogue`; once reconnected at `1:25:15 p.m.` (`c594a92d`), `"what do you see?"` captured a live frame and described the Proving Lab. Tracing the malformed text control frame emitted during simulator level transition belongs in `Merkin` / `Ainekio`.

## Full Auto can launch optional work against the salience governor's decision

**Resolved in source (2026-12-03):**

- **Controller entanglement retired:** Replaced `model_router` (`Assess Operation Activation`) and `robot_autonomy_controller_parser` inside [`etc/cognitive-graphs/robot-autonomy-controller-mode.json`](../etc/cognitive-graphs/robot-autonomy-controller-mode.json) with the native `salience_governor` operator node ([`salience-governor.node.ts`](../packages/core/src/nodes/robot-operator/salience-governor.node.ts), `usesLLM: false`, `resource: "system"`), and enforced strict `continue` / `stay_available` hold in [`activation-dispatch.node.ts`](../packages/core/src/nodes/robot-operator/activation-dispatch.node.ts). Both `Semi-Auto` (`[0..100%]` smooth salience integration scaled by `semiAssessmentMinutes`, triggering at `100%` and resetting to `0%`) and `Full Auto` (`continue` / `stay_available` / `propose_switch`) now run on the 1 Hz CPU Salience Governor in [`brain/agents/active-operator/core.ts`](../brain/agents/active-operator/core.ts), while `Reactive` disconnects it completely.
- **Queue & single-body serialization repaired:** [`unified-queue-manager.ts`](../packages/core/src/queue/unified-queue-manager.ts) now shares `local-llm` (`maxConcurrent: 1`, ordered strictly by `PRIORITY_VALUES`) across direct user SSE streams (`acquireInteractiveLease` in [`persona-chat.ts`](../packages/core/src/api/handlers/persona-chat.ts) and [`execute-graph-stream.ts`](../packages/core/src/api/handlers/execute-graph-stream.ts)), `graph.resume` (`resource: "execution:<id>"`), and low-priority autonomous tasks, while gating overlapping `target: null` autonomous embodied spawns when an embodied execution is already active.
- **Real sensor mapping & `salience_gru_v2` trained:** Fixed real Body Control `perception.objects[]` (`rtdetrv2+sface`), locomotion, IMU, depth clearance, and `spatialCuriosity.affordances` projections in [`salience-features.ts`](../packages/core/src/active-operator/salience-features.ts), wired Agency desires, sleep-window eligibility, and persona facet in [`salience-live.ts`](../packages/core/src/active-operator/salience-live.ts), and trained/exported `salience_gru_v2` (`98.60%` gate accuracy, `100%` rumination & live-user-exchange non-interference) so direct user turns retain their existing response path without competing autonomous spawns. Live physical-robot soak remains to be observed when the owner next enables Semi or Full Auto.
See the [research handoff](investigations/TRIGGER_MANAGER_RESEARCH.md#implementation-handoff) and [overhaul scratchpad](investigations/salience-governor-overhaul-scratchpad.md).

## MetaHuman reports the robot disconnected when both bodies are online

On December 2, 2026, the physical V2 (`ainekio-p4-e6ebe5`) and the local V2
simulator (`ainekio-v2-sim`) were both connected to the same Body Control
gateway. With no bridge target selected, Body Control reported
`robotId: null, connected: false` to MetaHuman. MetaHuman showed Body
Control as connected and the robot as disconnected. Restarting MetaHuman
did not clear the condition. Direct Body Control commands still reached
the physical robot, while “please stand” in MetaHuman produced an offline
reply and no stand command appeared in the gateway log.

**Workaround.** Disconnect the simulator or explicitly select the physical
robot as the bridge target in Body Control. After the simulator was
disconnected, the live bridge reported the physical robot as connected.
The stand command was not retried in that session.

## Environment Mode can omit speech from one-shot actions

**Passed in the V2 simulator.** The retest confirmed limb movement and speech
for the mixed requests. The user accepted that as the success criterion.
Speech timing, visible paw clearance, and the precision of the spoken π
remain refinements.

In a November 28, 2026 test with the V2 simulator in Reactive mode, the request
below took the `one_shot_action` path twice. The action model selected the paw
lift and returned an empty `response` both times. Body Control completed the
motion, and the graph skipped `tts-out` because it received no speech text.

> Execute this motion now: lift your front-right paw off the floor. As you do it,
> say aloud, “Here comes my right paw.”

An earlier paw → spoken π → dance request also took the one-shot path. The model
put a `sendText` action between the two motions. The simulator confirmed the
motions and text delivery in sequence, and the speech step was missed.

### Phase 1 (November 29 morning): 4-way triage and `spokenConversationParts`

1. Restored `fast-one-shot` (`0.8B` `environmentActionSelector`) to pure
   physical actions (`includeResponse: false`, `'sendText'` excluded).
2. Extended `slim_triage` to 4 routes (`simple_chat`, `one_shot_action`,
   `embodied_reply`, `multi_step_loop`) and promoted
   `triage-distilled-v37b-20261129` (`98.7%` held-out route accuracy across 380
   records, `57/57` on `embodied_reply`, `9/9` canary exact match).
3. Added `spokenConversationParts` across dispatch and wait.

In the November 29 midday V2 simulator retest (`1ef540b1` and `ea62867a`),
`triage-distilled-v37b-20261129` routed both mixed requests to `embodied_reply`,
but unadapted base `Qwen3.5 9B` (`tool_choice: auto`, no tool-loop LoRA)
roleplayed the motions in plain text (`4/6` seeds called tools on simultaneous
paw+speech; `1/6` on `left paw → spoken π → dance`; `0/2` in the live runs),
which `embodied_tool_dispatch` treated as a completed plain-text reply. Review
also found four smaller issues: tool-loop training envelopes had drifted from
runtime `buildToolLoopInitialUserMessage` and lacked simultaneous/ordered
`enableThinking: false` speech+motion trajectories; ordinary `assistantText`
alongside tool calls fell through to TTS on autonomous turns; a distinct
`speak_final` replaced earlier `speak_aloud` lines in chat; and suppressed
duplicate `speak_aloud` calls returned `queued: true` with an empty delivery ID.

### Phase 2 (November 29 afternoon): Dispatch/wait repairs and local 9B + 0.8B tool-loop LoRAs

1. **Dispatch, wait, and zero-prompt-bloat cleanup:**
   - Reverted the extra instruction line from `DEFAULT_TOOL_LOOP_SYSTEM_PROMPT`
     and enabled `promptDistilled: true` (`Role: embodied_tool_loop_specialist`,
     5 tokens) on the promoted 9B and 0.8B tool-loop specialists.
   - Removed the `assistantMessage.content` → `tts-out` fallback on tool-call
     turns so outward mid-loop speech comes strictly from explicit `speak_aloud`
     or `speak_final`.
   - Switched final chat reply assembly to `accumulatedSpoken || explicitFinal`
     so earlier `speak_aloud` lines and a distinct `speak_final` are preserved
     in chronological order.
   - Reported truthful `{ queued: false, deduplicated: true, delivery_id: "" }`
     receipts on suppressed duplicate `speak_aloud` calls, and awaited
     `tts.robot-speech` + Body Control `speak` completion receipts on solo
     robot-speaker `speak_aloud` steps (`motion → speech → motion`) while
     keeping simultaneous `motion + speak_aloud` steps concurrent.
2. **Tool-loop corpus parity and expansion (`1,360` dev / `186` held-out eval trajectories):**
   - Aligned `generate-tool-loop-trajectories.ts` byte-for-byte with runtime
     `buildToolLoopInitialUserMessage` and V2 12-servo tool schemas, added
     per-trajectory `enableThinking` (`false` for `one_shot_physical`,
     `simple_chat_no_tool`, `embodied_simultaneous_speech_motion`, and
     `embodied_ordered_motion_speech`; `true` for search/autonomy/delegation),
     and added disjoint simultaneous (`140` dev / `20` eval), ordered
     multi-step (`140` dev / `20` eval), and verbal non-execution contrast
     (`100` dev / `16` eval) trajectories.
3. **Local 9B + 0.8B training, promotion, and 6-seed replay (`:8080`):**
   - Trained and promoted `tool-loop-distilled-9b-20261129` on `qwen3.5:9b`
     (`57.6 tok/s` on GPU) and `tool-loop-distilled-0.8b-20261129` on
     `environment-0.8b-base` (`98.4%` / `631/641` held-out teacher-forced turns,
     `40/40` on simultaneous speech+motion, `3/3` V2 speech+motion simulator
     rollouts).
   - Six-seed (`temperature: 0.7`) live `:8080` replay of both V2 prompts:

| Model | Right paw + speech in same turn | Left paw step 1 | Full 4-step `paw → spoken π → dance → complete` | Verbal-only π contrast (`0` tools) |
| --- | ---: | ---: | ---: | --- |
| Previous base `Qwen3.5 9B` | 4/6 | 1/6 | 0/6 | — |
| **Promoted `Qwen3.5 9B` + `tool-loop-distilled-9b-20261129`** | **6/6** | **6/6** | **6/6** (`"Three, one, four, one, five."`) | **Pass** |
| Previous `Qwen3.5 0.8B` + `tool-loop-distilled-0.8b-20261127` | 0/6 | 0/6 | 0/6 | — |
| **Promoted `Qwen3.5 0.8B` + `tool-loop-distilled-0.8b-20261129`** | **6/6** | **6/6** | **6/6** | **Pass** |

### Live V2 simulator retest (November 29 afternoon)

All three executions used Reactive mode, the promoted 9B tool-loop LoRA, and
the virtual V2 as the sole connected body. Playback receipts were for the
host computer. Chat saved each spoken reply once.

- **Right paw with speech** (`ca1ae9b5-12dd-49ad-bba4-db683de11d3a`). The
  model called both tools in one turn. The generated program asked for a
  44 mm upward right-paw offset and a 0.8-second hold. Simulator feedback
  recorded the front-right crank joint changing from −11.5° to 24.3° during
  the lift operation. Body Control recorded motion completion. The observer
  did not see a paw lift, and the recorded joint angles do not establish foot
  clearance. The speech command was accepted about 7.9 seconds after the
  motion job finished.
- **Left paw → spoken π → dance** (`d5ebe075-364e-4f73-9960-2cf6cdb5b653`).
  The paw motion completed at 7.69 seconds, speech playback completed at
  18.15 seconds, and the dance command was accepted at 19.84 seconds and
  completed at 41.47 seconds. The observer saw movement. The transcript and
  audio used `3.1415926535`, which has 11 significant digits. The requested
  rounding to 10 significant digits is `3.141592654`.
- **Right paw repeat** (`961a7419-6bea-4c64-bf49-25f6b1497ddc`). The same
  two tools ran and the Freestyle job completed. Playback overlapped the
  initial motion setup and ended about 0.37 seconds before the right-paw
  lift operation started.

[4-way triage contract](../packages/core/src/nodes/llm/orchestrator-llm.node.ts#L180) ·
[One-shot schema and context](../packages/core/src/nodes/environment/context-builder.node.ts#L439) ·
[Speech dispatch](../packages/core/src/nodes/environment/embodied-tool-dispatch.node.ts#L752) ·
[Speech playback wait and final reply](../packages/core/src/nodes/environment/embodied-tool-wait.node.ts#L319) ·
[Tool-loop trajectory generator](../brain/training/environment-action-selector/generate-tool-loop-trajectories.ts#L140) ·
[Model role and Local preset contract](robot/MODELS_AND_LEARNING.md#roles-backends-and-delegated-computer-work).

## Qwen3.5 9B can slow down or fail to process images under VRAM pressure

**Ready for retest.** On November 28, 2026 at 1:57 p.m. Pacific, the `qwen3.5:9b`
worker failed a 248 MiB CUDA allocation while estimating vision memory, placed
32 of 33 model blocks on `CPU_REPACK`, and generated 1–2 tokens per second. At
4:41 p.m. (`0700ca89-acb0-48ca-843b-71a3c4bef925`), a later camera request failed
to allocate 876 MiB for the vision encoder (`failed to process mtmd chunk`). A
temporary `mmproj-offload = false` + `ctx-size = 16384` workaround moved image
encoding to the CPU (~22–28 seconds per frame) and clamped the model's context
window.

Root causes confirmed from `journalctl --user -u llama-cpp.service` and the
custom `llama.cpp` source tree:

1. `mtmd_get_memory_usage` called `clip_init` with `no_alloc = true`, which still
   invoked `ggml_backend_alloc_ctx_tensors_from_buft` (`875.61 MiB`) and
   `ggml_backend_sched_reserve` (`248.10 MiB`) via real `cudaMalloc` before the
   text model loaded. At 1:57 p.m., external GPU workloads left under 1.12 GiB of
   free VRAM on the 16 GiB RTX 4080, so `--fit` placed 32 of 33 blocks on CPU.
2. `server-context.cpp` permanently subtracted the `1,124 MiB` `mmproj` footprint
   from `fit_params_target` even when `mmproj_on_demand = true` kept vision
   weights unloaded between image batches.
3. `mtmd_batch_encode_on_demand` had no fallback when transient external VRAM
   contention prevented `mtmd_reload_projector_weights` from allocating `876 MiB`
   on CUDA.

Applied November 29, 2026:

1. Made `no_alloc = true` in `tools/mtmd/clip.cpp` zero-allocation (0-byte dummy
   tensor buffer + `ggml_backend_sched_reserve_size`).
2. Updated `tools/server/server-context.cpp` so `--fit` does not permanently
   reserve `mmproj` VRAM when `mmproj_on_demand = true`.
3. Added automatic per-batch CPU vision fallback in
   `mtmd_batch_encode_on_demand` (`tools/mtmd/mtmd.cpp`): if GPU weight or
   compute allocation fails, partial GPU state is released, that batch encodes
   through a temporary CPU `mtmd_context`, and later image requests resume GPU
   vision once VRAM frees up.
4. Restored `[qwen3.5:9b]` in `~/.config/llama.cpp/models.ini` and
   `profiles/Ainekio/etc/models.json` to `ctx-size = 0` (`262,144` native
   dynamic-KV context via `LLAMA_CUDA_DYNAMIC_KV=1`) with GPU
   `mmproj-on-demand = true` and active `tool-loop-distilled-9b-20261129`.

Single-variable benchmark matrix on the RTX 4080 (`16,376 MiB` total, Blender +
ComfyUI concurrently resident at `~1.53 GiB`) replaying the saved simulator
prompt and frames:

| Configuration | GPU layers | Loaded worker VRAM | 2-frame eval (`4,905` tok) | Generation speed |
| --- | ---: | ---: | ---: | ---: |
| `ctx=16384`, 0 LoRA, CPU vision (`--no-mmproj-offload`) | 33/33 | 5,324 MiB | 56.13 s | 57.5 tok/s |
| `ctx=16384`, 0 LoRA, GPU `--mmproj-on-demand` | 33/33 | 5,324 MiB | 2.94 s | 61.1 tok/s |
| `ctx=262144` dynamic KV, 0 LoRA, GPU `--mmproj-on-demand` | 33/33 | 6,524 MiB | 2.69 s | 56.7 tok/s |
| `ctx=262144` dynamic KV, 9B LoRA, GPU `--mmproj-on-demand` | 33/33 | 6,580 MiB | 2.89 s | 52.9 tok/s |

Additional live checks:

- **6-frame search replay (`ec3286dc`, `10,049` prompt tokens):** 7.06 seconds
  uncached prompt + image evaluation on live `:8080` at 53.5 tokens/s.
- **Forced `< 250 MiB` free VRAM (`206 MiB` free):** `cudaMalloc(875.61 MiB)`
  failed cleanly, 1-frame CPU fallback completed in 28.82 seconds with 65.9
  tokens/s GPU decode, and the next uncached frame after freeing VRAM resumed GPU
  encoding in 1.76 seconds at 72.9 tokens/s.

## The provider image-count limit aborts multi-frame searches

**Ready for retest.** On November 28, 2026, the Ainekio V2 simulator received
“Can you help me find the yellow duck in the scene?” in Semi-Auto mode
(`ec3286dc-34bd-4958-ae64-532ebfe5a7b4`). After a duck candidate appeared, the
robot took a fifth photo to confirm it, and MetaHuman rejected the next reasoning
request before inference with `ProviderInputError` because `DEFAULT_PROVIDER_IMAGE_POLICY`
capped requests at four images (`MAX_PROVIDER_IMAGES = 16`).

Applied November 29, 2026:

1. Removed `maxImages`, `MAX_PROVIDER_IMAGES`, and pre-inference image-count
   rejections across `ProviderImagePolicy`, `callProvider`, `model-router`,
   `llm-proxy`, `model-registry`, `ModelRegistrySettings.svelte`, and the CLI/ACP
   provider adapters while keeping structural base64, MIME-type, per-image byte,
   and vision-capability validation intact.
2. Verified with `multimodal.spec.ts` (`inspectProviderMessages` with 6 images)
   and by replaying all 6 saved simulator frames from `ec3286dc` through the
   live `qwen3.5:9b` worker (`10,049` tokens, 7.06 s prompt/image evaluation).

Recheck a simulator search that needs more than four photos to confirm it runs
to completion and delivers the outcome to the user.

[Photo history](../packages/core/src/nodes/environment/embodied-tool-wait.node.ts#L586) ·
[Provider policy](../packages/core/src/providers/types.ts#L65) ·
[Provider validation](../packages/core/src/providers/bridge.ts#L119) ·
[Model registry](../packages/core/src/api/handlers/model-registry.ts#L890).

## The reasoning loop can search without giving the user progress updates

**Passed in the V2 simulator.** In the November 28, 2026 yellow-duck run
(`ec3286dc-34bd-4958-ae64-532ebfe5a7b4`), Conversation chat saved the user's
request and received no assistant reply. The robot issued no speech jobs. Base
`Qwen3.5 9B` generated conversational progress text inside `assistant.content`
alongside its tool calls instead of calling `speak_aloud(mode="conversation")`,
and `deliver-reply` only ran after the entire loop terminated.

Root causes:

1. In `environment-mode.json`, `tool-dispatch.speechText` connected only to
   `tts-out`, while `deliver-reply` (`environment-conversation-mode.json`) had
   no `perIteration` schedule and ran only at terminal exit, concatenating
   earlier spoken updates after the fact (and losing them if a search parked or
   failed mid-run).
2. `persona-chat.ts` closed Turn 1's SSE stream as soon as `tool-wait` suspended
   (`status === 'waiting'`), causing `ChatInterface.svelte` to stop
   `thinkingTraceApi` while resumed durable steps (`graph.resume`) continued in
   the background.
3. All five human visual-search builders in
   `generate-tool-loop-trajectories.ts` omitted `speak_aloud` on Step 1 (`0%`),
   training the specialist not to acknowledge human search requests when
   starting an initial scan.

Applied November 29, 2026:

1. **Real-time per-step chat and speech delivery (zero duplication):**
   - Enabled `perIteration: true` on `e-wait-delivery-reply` in
     `environment-mode.json` (preserving the 16-node topology and visible
     `deliver-reply` ownership).
   - Staged immediate live `conversation_feed` presentations in
     `embodied-tool-dispatch.node.ts` at dispatch checkpoint time with a
     deterministic per-step `idempotencyKey`
     (`${executionId}:step:${stepCount}:assistant`), and persisted that same
     key through `deliver-reply` (`environmentConversationSpeak: false`) in
     `embodied-tool-wait.node.ts` so live bubbles reconcile in-place into
     `Conversation Buffer` without duplicate messages or double TTS.
   - Tracked `deliveredConversationCount` in `EmbodiedToolLoopState` so
     terminal `complete_or_park_objective(speak_final=...)` delivers only
     undelivered final remarks while keeping chronological `finalReply` on
     `robot-status-out`.
2. **Live UI activity status across durable loop steps:**
   - Emitted factual step status events (`conversation.activity`, e.g.,
     `Capturing photo & searching for yellow duck…`,
     `Turning right 90° to scan…`, `Processing camera image (step 2)…`) from
     `embodied-tool-dispatch.node.ts`, `embodied-tool-wait.node.ts`, and
     `execution-engine.ts` (`graph.resume` failure/cancel cleanup) over the
     existing authenticated `/api/buffer-stream` SSE connection, keeping
     `thinkingTraceApi` active in `ChatInterface.svelte` across `graph_waiting`
     until terminal completion, failure, or cancellation.
3. **Tool-loop specialist update and local retraining (`tool-loop-distilled-9b-v2-20261129` & `tool-loop-distilled-0.8b-v2-20261129`):**
   - Updated human visual-search trajectories in
     `generate-tool-loop-trajectories.ts` (`1,360` dev / `186` eval, `454,053`
     supervised tokens, zero runtime prompt additions) to pair Step 1
     `speak_aloud(mode="conversation")` acknowledgement with `sense_environment`,
     retrained locally, and promoted both `.F16.gguf` adapters on `:8080`.

Verified live in the V2 simulator on November 30, 2026.

[Speech tool & activity helper](../packages/core/src/environment-interface/tool-loop.ts#L102) ·
[Mid-loop dispatch](../packages/core/src/nodes/environment/embodied-tool-dispatch.node.ts#L1515) ·
[Per-step wait delivery](../packages/core/src/nodes/environment/embodied-tool-wait.node.ts#L789) ·
[Buffer stream](../packages/core/src/api/handlers/buffer-stream.ts#L180) ·
[Chat UI stream](../apps/site/src/components/ChatInterface.svelte#L789) ·
[Environment graph](../etc/cognitive-graphs/environment-mode.json#L1018).

## Full camera images slow the search loop

**Ready for retest.** In the [yellow-duck retest](#the-reasoning-loop-can-search-without-giving-the-user-progress-updates),
the four model calls that processed a new image spent 21.7–23.0 seconds each
on prompt processing, including CPU image encoding.

Root causes:

1. **GPU VRAM starvation forced multimodal `mmproj` onto CPU (`~22–25 s` per image):**
   Body Control pinned `4,098 MiB` of GPU VRAM even while idle because
   `DetectorBackend` loaded `OWLv2` (`owlv2-base-patch16-ensemble`) in `float32`
   (`2,794 MiB`) on CUDA at startup and kept it resident on GPU in `"release"`
   mode, while `CameraFramePlugin.capture()` unconditionally spawned the
   `MoGe-2` (`depth_motion_worker.py`, `1,304 MiB`) worker on every live preview
   frame even when no `depthDemand` consumer was active. Combined with desktop /
   simulator GPU memory, `llama-server` lacked contiguous VRAM to allocate the
   `Qwen3.5-9B` vision projector on CUDA and fell back to CPU vision encoding.
2. **Live `state.perception` and face recognition were omitted from Turn 1 `compactRobotBaseline`:**
   `compactRobotBaseline` projected battery, pose, joints, and curiosity sectors,
   but dropped Body Control's continuous `state.perception` stream (including
   `YuNet/SFace` person `identity` / `face_match` and visible object `bearing_deg`),
   forcing a redundant tool turn even when the person or object was already in
   view.
3. **Every search scan step attached a full `960P` JPEG (`capture_photo=true`) before a candidate existed:**
   The `v2` tool-loop dataset called `sense_environment(capture_photo=true)` on
   every empty 90° scan step instead of scanning cheaply via Body Control's
   stream detector (`capture_photo=false`, `owlv2_queries=[...]`) and reserving
   `capture_photo=true` (`960P` still) for visual confirmation or inspection.

Applied November 30, 2026:

1. **Reclaimed `~4.1 GiB` idle GPU VRAM in Body Control (`0 MiB` idle GPU VRAM):**
   - `DetectorBackend` (`Master/gateway/detector_backend.py`) now loads `OWLv2`
     in `float16` on CPU (`0 MiB` GPU VRAM) while in `"release"` mode, moves it
     to CUDA (`< 700 MiB` vs `2,794 MiB` FP32) only during `"search"` /
     `"select"`, and offloads back to CPU + `torch.cuda.empty_cache()` on
     `"release"`.
   - `CameraFramePlugin.capture()` and `_run_metrics()` (`Master/gateway/plugins.py`)
     gate `MoGe-2` metric depth on active `_metric_consumers`, and
     `embodied-tool-dispatch.node.ts` reuses warm `getActiveEnvironmentDepthConsumer`
     leases so `MoGe-2` spins up on demand and unloads cleanly when an execution
     ends.
   - Live `960P` (`1280×960`) multimodal benchmark on `:8080` (`qwen3.5:9b` +
     `mmproj-F16.gguf` + `9b-v3` LoRA with Body Control active): **`5.46 s`**
     cold-load and **`3.52 s`** warm end-to-end (`~1.2 s` GPU image encode +
     prompt eval at `515.3 tok/s`, down from `21.7–23.0 s`), with **`6.2 GiB`**
     free GPU VRAM headroom (`10,033 / 16,376 MiB`).
2. **Live `robot.perception` & face recognition in Turn 1 + detector-guided search:**
   - `compactRobotBaseline` (`tool-loop.ts`) now projects fresh unexpired
     `state.perception` (`frame_id`, `summary`, `objects` with `bearing_deg`,
     and `YuNet/SFace` person `identity` `face_match` / `tracked`) directly into
     Turn 1 context so greetings (`"hello"`) and already-visible questions
     respond immediately in 1 turn with 0 camera actions.
   - `sense_environment(capture_photo=false)` awaits a fresh post-motion stream
     analysis (`awaitFreshAnalysis: true`) when perception predates the last
     body turn, retains matched candidate JPEGs in `execution_frames`
     (`includeMatchedVisual: true`) without attaching `image_url` tokens to the
     LLM prompt, and reports numeric `depth_clearance_m` (plus `clearance_m` on
     `move_body` deltas). Explicit `capture_photo=true` always dispatches a
     full `960P` `captureImage` snapshot on demand.
3. **Retrained and promoted `v3` tool-loop specialists (`tool-loop-distilled-9b-v3-20261130` & `tool-loop-distilled-0.8b-v3-20261130`):**
   - Regenerated `tool-loop-development.jsonl` (`1,360` trajectories, `5,099`
     assistant turns, `487,436` supervised tokens) and `tool-loop-evaluation.jsonl`
     (`186` trajectories, `671` turns) with zero model-visible prompt or schema
     edits:
     - **`tool-loop-distilled-0.8b-v3-20261130`:** `100.0%` (`671/671`) valid
       XML/grammar, `98.51%` (`661/671`) held-out exact tool + `capture_photo`
       match (`244/244` `visual_search_multi_step`, `66/66`
       `visual_search_not_found`, `16/16` `simple_chat_no_tool`).
     - **`tool-loop-distilled-9b-v3-20261130`:** `100.0%` (`671/671`) valid
       XML/grammar, `99.11%` (`665/671`) held-out exact tool + `capture_photo`
       match (`244/244` `visual_search_multi_step`, `66/66`
       `visual_search_not_found`, `16/16` `simple_chat_no_tool`), passing unseen
       face-recognition greeting (`0` tools), already-visible perception, and
       detector-first search + `960P` visual confirmation rollouts.

Recheck a multi-step search and face-recognized greeting in the V2 simulator to
confirm fast detector-guided scanning (`capture_photo=false`), GPU-accelerated
`960P` confirmation (`capture_photo=true`), and immediate Turn 1 perception awareness.

[Baseline perception](../packages/core/src/environment-interface/tool-loop.ts#L341) ·
[Embodied dispatch](../packages/core/src/nodes/environment/embodied-tool-dispatch.node.ts#L897) ·
[Embodied wait](../packages/core/src/nodes/environment/embodied-tool-wait.node.ts#L67) ·
[Trajectory generator](../brain/training/environment-action-selector/generate-tool-loop-trajectories.ts).

## Show robot camera observations in Conversation chat

**Ready for retest.** In the yellow-duck retest, the camera frames were available
in the execution record, while Conversation chat only showed text replies.

Applied December 1, 2026:

1. **Visible leaf `Image Output` (`image_output`) node (`#4ade80`, `category: "output"`):**
   - Added `ImageOutputNode` (`packages/core/src/nodes/output/image-output.node.ts`)
     with configurable `showDetections` and `showDepth` properties and wired it
     as a delete-safe leaf output node (`image-out`) in
     `etc/cognitive-graphs/environment-mode.json` (`tool-wait.visualObservation -> image-out.visualObservation`,
     `perIteration: true`) and `etc/cognitive-graphs/robot-wake-up-mode.json`
     (`photo.frames` + `buffer.entry` -> `image-out`). Disconnecting or deleting
     `image-out` in Svelte Flow disables chat thumbnails cleanly without
     breaking `deliver-reply`, `tts-out`, or `execution_frames` retention.
2. **Zero-duplication frame serving & order-independent buffer/feed attachment:**
   - Kept `execution_frames` (`executions.sqlite`) as the sole JPEG byte store
     (zero base64 strings written to `conversation-buffer-conversation.json` or
     replayed into `ConversationHistoryNode`) and added authenticated
     `GET /api/executions/:executionId/frames/:frameId` (`environment-bridge.ts`)
     with private immutable HTTP caching.
   - Added the `conversation_image` committed outbox projection in
     `coordinator-outbox.ts` + `attachConversationBufferImages` in
     `conversation-buffer.ts` and live merge in `buffer-feed.ts` so thumbnails
     appear immediately on live `conversation.feed` bubbles and persist across
     page reloads, attaching frames only when an outward reply refers to a
     retained camera observation (`Candidate` mid-loop hits, `Confirmed`
     terminal `evidence_frame_id` matches, captured stills, and startup wake
     greetings).
3. **Clickable thumbnail, full-size viewer, and exact-frame overlays:**
   - Added `CameraObservationViewer.svelte` inside `AssistantMessageCard.svelte`
     with a clickable thumbnail, full-size modal viewer (`Escape` / backdrop
     close), and toggleable SVG detection boxes (`Candidate` / `Confirmed` /
     face-match badges) plus `8×8` `MoGe-2` metric depth and `groundRange`
     overlays strictly when the evidence belongs to that exact `frameId`.

Recheck a visual search or photo description in Conversation chat to confirm the
thumbnail appears alongside the robot's observation update, opens at full size
with exact-frame detection/depth toggles, and turns off if `image-out` is
disconnected in the workflow editor.

[Image Output node](../packages/core/src/nodes/output/image-output.node.ts) ·
[Execution frame route](../packages/core/src/api/handlers/environment-bridge.ts#L599) ·
[Embodied wait observation](../packages/core/src/nodes/environment/embodied-tool-wait.node.ts#L200) ·
[Chat observation viewer](../apps/site/src/components/chat/cards/CameraObservationViewer.svelte).

## The robot can share a photo and skip the requested scene description

**Ready for retest.** In a December 1, 2026 V2 simulator test
(`5852c877-61ae-4b12-bcf5-e2388f911eb6`), the request was “Take one photo of
what’s in front of you, describe what you see, and share the photo with me in
chat.” The model received the exact JPEG that appeared in chat. Its saved
reasoning identified the glowing blue floor markings and telemetry screens,
then it called `complete_or_park_objective(status="completed")` with the photo
as evidence and “Here is a photo of the scene right in front of me” as the
final reply. Chat delivered the photo and that reply. All three model-only
replays with the saved input also omitted a description of visible details.

A later description-only request from the simulator chat
(`b704bdd0-690d-4c03-b0f7-fae29e498d3f`) took a fresh photo and returned both a
description and an attachment. The two requests differed in wording, entry
point, and routing (`multi_step_loop` and `simple_chat`, respectively).

Root causes isolated via SQLite trace inspection and a 10-cell single-variable
ablation on `:8080` (`qwen3.5:9B` + `tool-loop-distilled-9b-v3-20261130`)
holding the saved `960P` simulator JPEG (`frame 107`) and surrounding context
from `5852c877` constant:

1. **Zero scene-description trajectories under `enableThinking: true` (`multi_step_loop`):**
   - `slim_triage` (`triage-contract.ts` + `intent-perception-cases.ts`
     `perception-new-photograph`) maps every `"Take a photo and describe..."`
     request to `multi_step_loop` (`enableThinking = true` in
     `context-builder.node.ts`), whereas `"please descibe what you see in the scene"`
     (`perception-visible-detail`) maps to `simple_chat` (`enableThinking = false`).
   - In `v3` (`1,360` dev records), all `20` capture-and-describe examples lived
     inside `one_shot_physical` with `enableThinking: false`, while `0 / 810`
     `enableThinking: true` trajectories described a scene in `speak_final`
     (placing visual details inside `<think>` and emitting a 1-clause status
     confirmation in `speak_final`). Even after dropping `"and share the photo with me in chat"`,
     `enableThinking = true` omitted the description, whereas flipping only
     `enableThinking = false` produced a grounded visual description.
2. **Zero compound *"share photo + describe"* trajectories + caption shortcut:**
   - Keeping `enableThinking = false` and restoring `"and share the photo with me in chat"`
     collapsed `speak_final` back to `"Here is a photo of the scene in front of me!"`
     (or parroted raw COCO `detections` labels). Unadapted Base `Qwen3.5-9B`
     (`LoRA = 0.0`) described the `960P` simulator image richly under both
     `enable_thinking = true` and `false`, confirming the omission came from the
     `v3` LoRA distribution rather than vision encoding or entry point /
     surrounding context.
3. **Evaluation gate blind spot (`evaluate_tool_loop.py`):**
   - `_check_key_args` checked discrete control flags without verifying
     `evidence_frame_id` or rejecting caption-only `speak_final` strings on
     scene-description turns.

Applied December 1, 2026:

1. **Expanded `v4` trajectory corpus (`1,540` dev / `214` held-out eval, `530,780` supervised tokens, zero runtime prompt edits):**
   - Added `visual_scene_description` (`110` dev / `16` eval, `enableThinking: true`,
     covering single-shot capture+describe, combined capture+describe+share in
     both clause orders, and multi-step orient/walk + capture+describe+share)
     and `visual_scene_description_direct` (`70` dev / `12` eval,
     `enableThinking: false`) in `generate-tool-loop-trajectories.ts`, strictly
     disjoint from held-out eval scenes and unseen V2 Proving Lab prompts/vocabulary
     (`tool-loop.spec.ts` `3/3`).
2. **Tightened evaluation gate (`evaluate_tool_loop.py`):**
   - Extended `_check_key_args` to enforce exact `evidence_frame_id` binding and
     substantive visual descriptions (`_is_substantive_scene_description`,
     rejecting caption-only handoffs such as `"Here is a photo..."` /
     `"I took a photo..."`), and added `sim-v4-photo-describe-share-think`,
     `sim-v4-photo-describe-share-nothink`, and `sim-v4-turn-photo-describe-share`
     closed-loop rollouts.
3. **Retrained, evaluated, and promoted `v4` specialists (`tool-loop-distilled-9b-v4-20261201` & `tool-loop-distilled-0.8b-v4-20261201`) on `:8080`:**
   - **`tool-loop-distilled-0.8b-v4-20261201`:** `100.0%` (`731/731`) valid
     XML/grammar, **`99.04%`** (`724/731`) held-out exact tool+arg accuracy
     (`36/36` `visual_scene_description`, `24/24` `visual_scene_description_direct`,
     `244/244` `visual_search_multi_step`), and `3/3` on `sim-v4-*` rollouts.
   - **`tool-loop-distilled-9b-v4-20261201`:** `100.0%` (`731/731`) valid
     XML/grammar, **`99.04%`** (`724/731`) held-out exact tool+arg accuracy
     (`36/36` `visual_scene_description`, `24/24` `visual_scene_description_direct`,
     `24/24` `one_shot_physical`, `72/72` `embodied_ordered_motion_speech`,
     `244/244` `visual_search_multi_step`).
   - **Focused 2-turn live `:8080` VLM comparison (same `9B-v4` model, Web Chat context, and saved `960P` simulator JPEG `frame 107`):**

| Request & Mode | `v3` Baseline | `9B-v4` (`temp=0`) | `9B-v4` (`6` seeds, `temp=0.7`) | Sample `9B-v4` `speak_final` |
| --- | :---: | :---: | :---: | --- |
| Combined `"Take one photo... describe... and share..."` (`multi_step_loop`, `think=true`) | `0/3` *(omitted description)* | **Pass** (photo + grounded desc) | **6/6** | *"Here is a photo of my current view: I am facing a dark control room with three glowing telemetry monitors mounted above a glass barrier, two orange safety barrels on the floor, and bright blue directional floor markings leading forward."* |
| Combined `"Take one photo... describe... and share..."` (`think=false`) | Fail *(caption-only)* | **Pass** (photo + grounded desc) | **6/6** *(5/6 >=2 groups, 6/6 grounded + photo)* | *"I took a photo and shared it with you in chat! In front of me is the Ainekio Proving Lab control room, featuring three large telemetry dashboards mounted on a dark wall above an orange-and-white barrier tape. The floor has bright blue directional arrows and glowing edge lights."* |
| Description-only `"please descibe what you see in the scene"` (`simple_chat`, `think=false`) | Pass | **Pass** (photo + grounded desc) | **6/6** | *"Ahead of me is the Ainekio Proving Lab, a dark testing bay lit by glowing blue floor stripes and purple LED accents. Three dashboards display autonomous vision metrics, 500 Hz ... telemetry with a green ring plot, and a SLAM occupancy map..."* |

Recheck the combined photo + description + chat-share request live in the V2
simulator to confirm Conversation chat displays both the attached camera
thumbnail and a grounded visual description of the scene.

[Photo attachment workflow](#show-robot-camera-observations-in-conversation-chat) ·
[Completion handling](../packages/core/src/nodes/environment/embodied-tool-wait.node.ts#L1209) ·
[Scene description trajectories](../brain/training/environment-action-selector/generate-tool-loop-trajectories.ts#L3691) ·
[Tool evaluation](../brain/training/environment-action-selector/evaluate_tool_loop.py#L1094).

## Full Auto assessments can exceed the model's context window

**Ready for retest.** In a two-minute Full Auto test on November 28, 2026, the
first autonomy assessment (`cfca9a36-419e-4bd0-8046-d70ff88f44d3`) completed
with a 13,461-token (`40,451`-byte) prompt and independently picked up the
earlier yellow-duck search. The next assessment (`a6ac304c-e522-4499-a845-196f4c1e30d0`)
submitted 16,637 tokens (`50,173` bytes) to the `qwen3.5:9b` worker while that
worker was clamped to `ctx-size = 16384`. llama.cpp returned HTTP 400
(`exceed_context_size_error`) before generation, and Full Auto's continuous
assessment loop submitted 39 rejected assessments before the test timer restored
Reactive.

Diffing the saved `cfca9a36` and `a6ac304c` prompt payloads in SQLite showed
four sources of non-evidentiary duplication alongside the `16,384`-token clamp:

1. `robotStimulus.state` (`11,201` B) included raw firmware servo `calibration`
   PWM microsecond tables twice (`2,529` B in `selectedRobot.status` and
   `2,529` B in `selectedRobot.lastTerminal`), verbose `locomotionMeasurement`
   (`1,486` B), and `freestyleMovement` (`729` B).
2. `robotStimulus.capabilities` (`4,327` B) included `3,855` bytes of
   `expressionLibrary` pixel sprite definitions.
3. `robotOperatorContext.recentNarrativeContext` (`15,592` B, `+3,430` B after
   the first cycle) replayed raw per-step `<think>` scratchpad entries
   (`role: 'reasoning'`) from `conversation-buffer-inner.json` as assistant
   history.
4. `activeOperator.history` (`10,745` B, `+4,450` B after the first cycle)
   serialized both the `executions` outcome array and the redundant
   `workReceipt` wrapper (`9,250` B).

Applied November 29, 2026:

1. Excluded raw `role: 'reasoning'` `<think>` scratchpad entries from LLM
   prompt replay in `ConversationHistoryNode` and `consolidatedInnerHistory`
   while retaining them in `conversation-buffer-inner.json` for UI inspection
   and `Speak Thoughts Aloud (Dev)`, and keeping all `reflection`, `thought`,
   `dream`, `daydream`, and `autonomy-intention` entries in full with zero
   truncation.
2. Added `compactControllerCapabilities`, `compactControllerState`, and
   `compactControllerRecordedActivity` in `robot-operator/context-builder.node.ts`
   to omit raw servo PWM `calibration` tables, `expressionLibrary` pixel sprite
   definitions, and duplicate `workReceipt` wrappers when `executions` outcomes
   are present.
3. Unclamped `qwen3.5:9b` in `~/.config/llama.cpp/models.ini` and
   `profiles/Ainekio/etc/models.json` from `16,384` back to its native `262,144`
   dynamic-KV context window while leaving Full Auto's continuous re-assessment
   contract intact (`brain/agents/active-operator/index.spec.ts`).

Recheck Full Auto in the V2 simulator across successive cycles to confirm
assessments stay compact and continue the active goal without context errors.

[Autonomy controller graph](../etc/cognitive-graphs/robot-autonomy-controller-mode.json) ·
[Conversation history](../packages/core/src/nodes/context/conversation-history.node.ts#L69) ·
[Context builder](../packages/core/src/nodes/robot-operator/context-builder.node.ts#L987) ·
[Repository guidance](../AGENTS.md#authority-and-scope).

## Full Auto can route a body turn to Curiosity and delegate a local chat reply

**Ready for retest.** In a two-minute V2 simulator test on December 1, 2026, Full Auto
ran three assessments (`0a94af7e-65a7-43a1-9eff-0510c5f1fae4`,
`ffabc327-8a45-4c36-9f7a-f3ecacc5ebc2`, and `1a48d629-5806-4463-aa3e-85145a5e5525`),
spawned two embodied runs (`443f9c3c-3126-4e8b-bb5a-9262cb290f12` and
`4bbd77b8-5f3c-4976-9be5-aecf5704f5bb`) plus one Big Brother tool workflow
(`0609c3bb-00ab-477a-bf5c-dbbf37123a69`), took two photos, and played speech
through the host. Body Control received no movement command, and the test ended
in Reactive with an empty queue.

- The first assessment (`0a94af7e`) paired `Turn -45 degrees.` with operation
  `curiosity`. `active_operator_dispatch` dispatched `agent.curiosity-service`,
  which ran `evaluateQuestionAdmission` in imperative TypeScript *before*
  invoking `curiosity-mode.json`, exited early with `max-open` (`5/5` pending
  questions), and never entered `robot-autonomy-executor`.
- The second assessment (`ffabc327`) revisited a 2.5-hour-old already-answered
  photo request (`5852c877`) and dispatched embodied execution `443f9c3c`. On
  Step 2 (`tool-loop-distilled-9b-v3-20261130`), `443f9c3c` called
  `delegate_operator(target="big_brother_tool", request="sendText")` before
  attaching the photo and scene description on Step 3. `embodied-tool-dispatch`
  admitted `0609c3bb` (`big-brother-tool-mode.json`) even though the profile was
  in `Local` mode (`bigBrotherMode.enabled: false` in `operator.json` and all
  roles mapped to `llama-cpp` in `models.json`). `executeBigBrotherTool` opened
  an `x-terminal-emulator -T "MetaHuman Big Brother"` window and ran hardcoded
  `codex` (`TerminalRuntime.pumpDiagnosticSession`), which returned that no
  message or destination was supplied and spoke a second standalone chat reply
  26 seconds after `443f9c3c` had already completed. The third assessment
  (`1a48d629`) started the same photo task again before Reactive cancelled it.

Root causes confirmed from `executions.sqlite`, single-variable `:8080`
ablations on the saved prompts, and a repository-wide audit of legacy Big
Brother / non-graph paths:

1. **Out-of-distribution `tool-loop` LoRA applied to non-tool-loop calls (`role: "autonomy"` / `"persona"` / `"environmentVision"`):**
   - `cognitiveModeMappings.environment` mapped `autonomy`, `persona`, `planner`,
     and `environmentVision` to `tool-loop-distilled-9b`, and `model-router.ts`
     applied that `specialist: "tool-loop"` LoRA at `scale: 1` even when a graph
     node passed zero native `tools` (`robot-autonomy-controller-mode.json` JSON
     assessment, `big-brother-tool-mode.json`, `robot-wake-up-mode.json`, and
     `identifyActiveTaskImage`).
   - Under `LoRA = 1.0`, memorized `tool-loop` scratchpad tokens leaked into
     Active Operator's `<think>` and `reason` (`"begin active visual search for orange duck"`,
     `"processedFps ~0.99"`), and caused `ffabc327` / `1a48d629` to treat a
     2.5-hour-old answered user turn in `recentNarrativeContext` as a live
     incoming request. At `LoRA = 0.0` (unadapted `Qwen3.5-9B`), `0/6` seeds
     re-ran the answered photo request.
2. **Cross-mode `previousDecision` bleed, `curiosity` vs `spatialCuriosity` ambiguity, and stripped skip receipts:**
   - `resolveActivationBaseline` (`activation.ts`) guarded `semi` against `full`
     state, but when `mode === 'full'` (`if (mode !== 'semi') return previous`)
     it imported a 2.5-hour-old `semi` assessment (`87839d28`), seeding
     `operations[curiosity].activation = 35` and `previousDecision` (`instruction: "Turn -45 degrees."`).
   - `agent-catalog-definitions.ts` and `robot-autonomy-controller-mode.json`
     (`"asking or exploring curiosity (curiosity)"` alongside Body Control's
     `spatialCuriosity`) did not state that `curiosity` is a text-only user
     question generator with no body/camera control, and `task-catalog.node.ts`
     kept offering `curiosity` as executable even when saturated at
     `openQuestions >= maxOpenQuestions` (`max-open`).
   - `curiosity-service/core.ts` bypassed `curiosity-mode.json` on `max-open`
     skips, `execution-engine.ts` (`runAgent`) discarded structured agent
     outcomes in favor of `{ stdout, stderr }`, and
     `compactControllerRecordedActivity` stripped `workReceipt.result` down to
     `{ state: "completed", error: null }`, making `curiosity` appear to have
     completed `"Turn -45 degrees."`.
3. **Orphaned pre-model-selector Big Brother / `claude-code` paths and `"sendText"` capability projection:**
   - After Big Brother was rolled into the backend model selector
     (`models.json` role assignments `big-brother.configured` / `codex` /
     `gemini`, retiring `big-brother.claude`), four legacy paths still bypassed
     role resolution or retained retired `'claude-code'` defaults:
     `embodied-tool-dispatch.node.ts` + `buildEmbodiedNativeTools` (advertising
     and dispatching `big_brother_tool` even when all profile roles are `Local`),
     `curiosity-research.node.ts` (calling `executeBigBrotherTool` whenever
     `curiosity.json` had `researchMode: "web"` even in `Local` mode),
     `desire-executor.node.ts` + `etc/agency.json` (`preferredBackend: "claude-code"`),
     `etc/tool-executor.json` (`activeBackend` / `defaultBackend: "claude-code"`),
     and `TerminalRuntime.pumpDiagnosticSession` (hardcoding `'codex'`).
   - On the embodied side, `buildToolLoopInitialUserMessage` advertised internal
     bridge action `"sendText"` first in `robot.capabilities.actions`; in `v3`
     that led Step 2 to escalate `"sendText"` to `big_brother_tool` (replaying
     `443f9c3c` Step 2 on `9B-v4` yielded `0/7` `delegate_operator` calls).

Applied December 2, 2026:

- **Decoupled `specialist: "tool-loop"` LoRAs from non-tool-loop calls (`model-router.ts`):**
  When a role resolves to a `specialist: "tool-loop"` model entry without native
  `tools` (`!hasNativeTools` and no explicit per-call `options.lora`),
  `model-router.ts` now zeros the per-request LoRA scale (`scale: 0`) so
  `robot-autonomy-controller-mode.json`, `robot-wake-up-mode.json`,
  `big-brother-tool-mode.json`, and `identifyActiveTaskImage` run on the
  already-resident unadapted `qwen3.5:9b` base model with zero VRAM reload and
  zero LoRA scratchpad bleed, while `environment-mode.json` `reasoning-model`
  (`tools.length === 6`) continues running at `scale: 1`.
- **Isolated Semi/Full activation state, moved `curiosity` admission into the node graph, and preserved structured agent receipts:**
  - `resolveActivationBaseline` (`activation.ts`) now isolates `semi` and `full`
    baselines symmetrically (`previous.mode !== mode` returns `null`), enforces
    `modeUpdatedAt` across both modes, and strips opposite-mode `levels` entries.
  - Moved `evaluateQuestionAdmission` (`disabled`, `trust`, `max-open`) into
    `curiosity-questions.ts` and wired outward admission directly into
    `inner_curiosity_state` inside `curiosity-mode.json` so `curiosity-service`
    always runs through the cognitive graph instead of bypassing `runGraph`.
  - `resolveAvailableAutonomyTasks` (`task-catalog.node.ts`) now gates saturated
    (`max-open`) or disabled `curiosity` into `unavailableTaskIds`,
    `agent-catalog-definitions.ts` + `robot-autonomy-controller-mode.json`
    clarify that `curiosity` is a text-only user-question generator (while
    physical movement and `spatialCuriosity` belong to `robot-autonomy-executor`)
    and enforce timestamp/assistant-reply checking on `recentNarrativeContext`,
    and `execution-engine.ts` (`mh:agent-result` IPC) +
    `compactControllerRecordedActivity` preserve structured agent outcomes
    (`skipped`, `reason`, `questionId`) on `workReceipt.result`.
- **Migrated legacy Big Brother / `claude-code` paths to model-selector governance and dropped `"sendText"` projection:**
  - Added `resolveBigBrotherDelegationModel(username, cognitiveMode)` in
    `model-resolver.ts` so external CLI delegation is governed by the profile's
    selected `big-brother` backend (`models.json` / `operator.json`), returning
    `null` when the profile is in `Local` mode, and migrated retired
    `'claude-code'` fallback defaults in `model-resolver.ts`,
    `etc/tool-executor.json`, `tool-executor-config.ts`, `etc/agency.json`, and
    `agency/config.ts` to `'codex'` (`fallbackBackend: 'gemini'`).
  - Wired `DiagnosticRequest.provider` through `big-brother-tools.node.ts` and
    `TerminalRuntime.pumpDiagnosticSession` so `'tool'` sessions honor the
    configured Big Brother CLI provider (`codex` | `gemini` | `claude-code`),
    gated `embodied-tool-dispatch.node.ts`, `curiosity-research.node.ts`
    (`web` mode), and `desire-executor.node.ts` (falling back to local `coder`
    `callLLM`) on `resolveBigBrotherDelegationModel`, hid `'big_brother_tool'`
    from non-distilled `buildEmbodiedNativeTools` in `Local` mode (keeping
    distilled 6-tool schemas intact for BPE prefix parity), and filtered
    internal `'sendText'` out of model-facing `robot.capabilities.actions` in
    `tool-loop.ts`.
- **Verified against live `:8080` (`12/12` seeds) and regression suites:**
  Replaying the Full Auto controller state on live `:8080` routed `6/6` seeds to
  `robot-autonomy-executor` (`0/6` `curiosity` misroutes, `0/6` `"orange duck"`
  hallucinations, `0/6` repeats of the answered photo turn) when `curiosity` is
  at `5/5` `max-open`, and achieved `6/6` (`100%`) operation-to-intention
  alignment when `curiosity` has open capacity (`5/6` physical sector exploration
  via `robot-autonomy-executor`, `1/6` genuine text-only user question via
  `curiosity`). All 23 cognitive graphs validate cleanly and all regression
  suites pass.

[LoRA tool gating](../packages/core/src/model-router.ts#L339) ·
[Mode baseline isolation](../packages/core/src/active-operator/activation.ts#L45) ·
[Curiosity catalog entry](../packages/core/src/agent-catalog-definitions.ts#L100) ·
[Graph question admission](../packages/core/src/nodes/curiosity/inner-curiosity-lifecycle.node.ts#L360) ·
[Autonomy task catalog](../packages/core/src/nodes/robot-operator/task-catalog.node.ts#L48) ·
[Big Brother role resolver](../packages/core/src/model-resolver.ts#L788) ·
[Big Brother delegation](../packages/core/src/nodes/environment/embodied-tool-dispatch.node.ts#L1515) ·
[Delegated backend settings](../etc/tool-executor.json) ·
[Terminal backend](technical/BIG_BROTHER.md).

## Detector results can lack their source camera frame

**Ready for retest.** The November 28, 2026 Semi-Auto yellow-duck retest
(`ec3286dc-34bd-4958-ae64-532ebfe5a7b4`) recorded four detector results from
the live stream. None of their frame counters matched a photo retained in
that execution. This included the `yellow duck` candidate with score `0.522`
on frame `10763`, so the exact image could not be reviewed to confirm it.
During the same run, a range request for the yellow diamond returned
`Exact ground-contact source frame is not retained` and the targeted
approach could not proceed.

Root causes:

1. **Separate 1-frame stream buffer vs requested `960P` capture retention:**
   `execution_frames` only persisted explicit `captureImage` stills (`960P`, e.g.
   counters `10760`, `10764`), whereas live `state.perception` ran asynchronously
   on the continuous `640×480` preview stream (`10763`). Body Control's
   `CameraFramePlugin`, `DepthMotion` (`depth_motion_worker.py`), and
   `GroundPlane` (`ground_plane.py`) each retained only a single most-recent
   frame (`self._analyses[robot]`, `last_gray` / `last_identity`), so subsequent
   preview frames immediately overwrote `10763` before a follow-up visual read
   or `groundRange` request arrived.
2. **Virtual V2 simulator `_range_metric` bypassed `_effective_depth_config`:**
   In `CameraFramePlugin._range_metric` (`Master/gateway/plugins.py`), metric
   routing checked `self._depth_settings.get(robot, {}).get("source", "off")`
   instead of `self._effective_depth_config(robot).get("source", "off")`. For
   virtual V2 simulator sessions (`virtual-2-*`, which auto-enable `moge2` only
   in `_effective_depth_config`), `uses_moge` evaluated to `False` and routed
   `groundRange` into an unpopulated `GroundPlane` instance (`last_gray is None`),
   returning `Exact ground-contact source frame is not retained`.
3. **Approach and completion frame-ID fallback to stale `observation.visual`:**
   `resolveApproachGoal` (`embodied-tool-dispatch.node.ts`) fell back to
   `observation.visual` (an older `captureImage` still) instead of binding to
   `perceptionFrameId(perception)` (`ainekio-camera-${gatewayInstance}-${robotId}-${epoch}-${frameCounter}`),
   and `robot-active-task` had no durable step to fetch and commit a missing
   stream-detected target frame into `execution_frames` before issuing
   `groundRange`.

Applied November 30, 2026:

1. **Bounded `16`-frame ring buffers & cross-resolution (`960P` ↔ `VGA`) LK tracking in Body Control:**
   - Added `16`-frame per-robot ring buffers in `CameraFramePlugin`
     (`_recent_analyses` + `analysis_by_frame_id`), `DepthMotion`
     (`frame_history` storing `(gray, identity)` 2-tuples in
     `depth_motion_worker.py`), and `GroundPlane` (`ground_plane.py`), clearing
     history on robot epoch rollover or reset.
   - Added aspect-matched `4:3` (`1280×960` ↔ `640×480`) grayscale alignment in
     `depth_motion_worker.py` and `ground_plane.py` so LK optical-flow
     ground-contact tracking works seamlessly across `960P` stills and `VGA`
     stream frames.
   - Fixed `CameraFramePlugin._range_metric` to read
     `self._effective_depth_config(robot)` so virtual V2 simulator `groundRange`
     routes to `DepthMotion` (`MoGe-2`), and auto-supplies retained JPEG bytes
     from `_recent_analyses` when ranging against a pre-`depthDemand` detector
     frame.
   - Extended `environment.visual.read` (`Master/gateway/environment_adapter/server.py`)
     to serve exact historical frames by `frameId` from `analysis_by_frame_id`
     and attach `includeMatchedVisual` JPEGs when `search` / `select` hits an
     object.
2. **End-to-end exact frame provenance in MetaHuman OS (`execution_frames`):**
   - `resolveApproachGoal` (`embodied-tool-dispatch.node.ts`) binds
     `move_body(mode="approach")` directly to `perceptionFrameId(perception)`.
   - `robot-active-task` (`active-task.node.ts` `state.targetFrameEffectId` +
     `active-task.ts` `readTargetFrame`) durably fetches any missing target
     source frame from Body Control's `16`-frame ring buffer and commits it to
     `execution_frames` via `execution.recordFrames([vis])` before dispatching
     `groundRange`.
   - `sense_environment(capture_photo=false)` with `includeMatchedVisual` and
     `complete_or_park_objective(evidence_frame_id=...)` durably retain exact
     detector source JPEGs in `execution_frames` (`visual-read.spec.ts` `12/12`
     and `test_depth_motion.py` `41/41`).

Recheck a detector-guided approach in the V2 simulator to confirm that stream
detector hits retain their exact source JPEG in `execution_frames` and
`move_body(mode="approach")` resolves `groundRange` cleanly without missing-frame
errors.

[Active task frame retention](../packages/core/src/nodes/environment/active-task.node.ts#L540) ·
[Approach provenance](../packages/core/src/nodes/environment/embodied-tool-dispatch.node.ts#L294) ·
[Visual read store](../packages/core/src/environment-interface/store.ts#L1438) ·
[Execution frame storage](../packages/core/src/durable-execution/store.ts#L914).

## Simulator telemetry can stall mid-turn and leave the command pending

**Ready for retest.** On December 1, 2026 at 8:42 a.m. Pacific, a Reactive
yellow-duck search in the V2 simulator (`769d6165-3245-4250-ac0c-f5dabb317617`)
sent a 90° left turn as Body Control command sequence 12 in connection epoch 2.
The gateway recorded the command at 08:42:25.179. Across the next 0.38 seconds,
the simulator reported active locomotion and its IMU heading changed by 13.46°.
Body Control then stopped receiving telemetry. The steering update timed out,
and the simulator remained marked stale with sequence 12 still pending.

Cancelling the search ended the Ainekio OS execution. Body Control returned
`outcome_unknown` for the original turn because it could not confirm
termination. The queue entry records that unresolved outcome. The turn's
final position, the approach, and a confirmation photo were unverified.

Root causes:

1. **Reentrant `_send_lock` self-deadlock between `GatewayConnection.send_command` and `NeuralPosePresence._on_command`:**
   Kernel TCP telemetry (`Recv-Q = 1.81 MB` in Body Control, `Send-Q = 2.57 MB`
   in the browser simulator across `502.6 s` of continued simulator streaming)
   and `freestyle-recordings.sqlite` confirmed a host-side deadlock, not a
   simulator failure. Spoken update `0feb57a3` activated external speech at
   `16:42:24.071Z`; `NeuralPosePresence` set foreground expression `seq: 11`
   (`"expr": "talk_happy"`, `"token": "pr_0fbbecaf7fb440738cfe6e17"`) at
   `16:42:25.009Z` and marked `foreground_face_owned = True`. When `dd8e029a`
   dispatched `seq: 12` (`walk` `turn_l`) at `16:42:25.179Z`,
   `GatewayConnection.send_command` awaited `self.service._publish_command(...)`
   while still holding non-reentrant `self._send_lock`, and
   `NeuralPosePresence._on_command` awaited `_release_foreground_face` ->
   `queue_intent("face", release=True)` -> `send_command` -> `self._send_lock`
   on the same task. `GatewayConnection.run()` continued reading 21 IMU samples
   and 1 `status` frame until `16:42:25.560Z`, when replying `pong` to an
   incoming `ping` blocked on `self._send_lock`.
2. **Inline subscriber awaits and teardown/walk-update coupling:**
   `GatewayConnection.run()` awaited event and frame subscribers on the same
   coroutine that read WebSocket frames and checked `CONTROL_STALE_SECONDS`,
   allowing a blocked subscriber to freeze `websocket.recv()` and suppress
   heartbeat cleanup (or a slow host event loop to evaluate staleness before
   draining buffered frames). `EnvironmentAdapter._update_walk` also awaited
   `queue_intent` without bounding dispatch, leaving singleton
   `_walk_update_task` hung across later epochs when `_send_lock` stalled, and
   `GatewayConnection.close()` did not cancel a stuck reader/subscriber task on
   session replacement.

Applied December 1, 2026:

1. **Lock-free command publication & single-owner presence face release:**
   - Moved `await self.service._publish_command(...)` outside
     `async with self._send_lock:` in `GatewayConnection.send_command`
     (`Master/gateway/server/service.py`), preserving synchronous audit and
     recording sequence order while preventing subscriber awaits from holding or
     re-entering `_send_lock`.
   - Made `NeuralPosePresence._on_command`
     (`experiments/freestyle/neural_pose/presence.py`) synchronous and removed
     its duplicate inline `_release_foreground_face` call so `_robot_loop` is
     the sole owner of mutual-exclusion face release on immediate wakeup.
2. **Adaptive per-connection subscriber queue, drain-before-stale liveness, and bounded teardown:**
   - Decoupled async event/frame subscriber delivery onto a per-connection
     worker (`_deliver_publications`) in `GatewayConnection` that coalesces
     unconsumed high-rate `imu` / `status` / `servo_feedback` updates and excess
     preview JPEGs when host hardware is slow. Discrete events and requested
     stills are kept in the queue. When 1,024 microphone PCM frames are waiting
     (about 20 seconds of audio), the next frame displaces the oldest one. This
     was reproduced by deliberately filling the queue in an isolated test.
   - Updated `GatewayConnection.run()` to drain buffered incoming frames before
     evaluating `CONTROL_STALE_SECONDS` (preventing false disconnects after slow
     host stalls while still closing dead sessions on schedule) and updated
     `GatewayConnection.close()` / `GatewayService.handler()` to cancel stuck
     reader/subscriber tasks on disconnect or session replacement so
     `disconnected` always publishes.
   - Bounded `queue_intent` dispatch in `EnvironmentAdapter._update_walk` by
     `max(WALK_UPDATE_ACK_TIMEOUT_SECONDS, validity_ms / 1000.0)` with explicit
     rejection/uncertainty messages so `_walk_update_task` always settles and
     clears (`test_gateway_service.py`, `test_active_movement.py`, and
     `test_neural_pose.py` `NeuralPosePresenceTests`).

Restart Body Control to clear the pre-fix leaked `epoch: 2` task in the live
gateway process, then recheck a spoken-update + continuous turn + steering
update + cancellation sequence in the V2 simulator.

[Command lock boundary](../../Ainekio/Master/gateway/server/service.py#L708) ·
[Adaptive subscriber queue & receive loop](../../Ainekio/Master/gateway/server/service.py#L1160) ·
[Presence preemption wakeup](../../Ainekio/Master/gateway/server/service.py#L1569) ·
[Presence command observer](../../Ainekio/experiments/freestyle/neural_pose/presence.py#L258) ·
[Walk update dispatch bound](../../Ainekio/Master/gateway/environment_adapter/server.py#L690) ·
[Body Control cancellation result](../../Ainekio/Master/gateway/environment_adapter/server.py#L2626).

## Hosted simulator opens but cannot connect to Body Control

**Ready for retest.** On December 1, 2026, the Body Control cockpit's **Open
remote simulator** button opened `https://simulator.ainek.io/`. The hosted page
responded with HTTP 200, while `wss://robot-gateway.ainek.io/robot` returned
HTTP 530 with Cloudflare error 1033 because `SimulationManager` emitted the
configured Cloudflare hostname whenever `AINEKIO_CLOUDFLARE_TUNNEL_ID` was set
in `.env` without starting or supervising a `cloudflared` tunnel connector.

Root cause & fix:
1. `SimulationManager` (`Master/gateway/simulation.py`) now owns an on-demand,
   lifeline-supervised `cloudflared` `/robot` relay (`ensure_remote_relay`,
   `start_remote_relay`, `stop_remote_relay`) that validates `/robot`-only
   ingress (`^/robot$` -> `127.0.0.1:<gateway_port>`, `http_status:404` catch-all,
   never exposing `:8791` or `/environment`), refuses in-repo credential files,
   reuses an external connector if one is already running, and waits for local
   `/ready` edge registration before returning the launch URL.
2. Body Control's **Virtual simulation** tab (`dashboard.html` + `dashboard.js` +
   `POST /api/simulation`) now triggers `op: "open_remote"` when clicking **Open
   remote simulator (simulator.ainek.io)**—automatically starting the relay and
   opening `https://simulator.ainek.io/` in one click just like **Open local
   simulator tab**—alongside a live relay status indicator and an explicit
   **Start / Stop remote relay** toggle button (plus auto-start when copying a
   remote pairing code).

Restart Body Control (`./Master/start-physical-gateway.sh` after stopping the
previous gateway process) to load the updated cockpit and server before live
retesting. A live retest passes when clicking **Open remote simulator** starts
the relay, `https://simulator.ainek.io/` connects through
`wss://robot-gateway.ainek.io/robot`, Body Control reports `ainekio-v2-sim`
online, and Ainekio OS selects it and receives a fresh camera frame.

[Managed /robot relay](../../Ainekio/Master/gateway/simulation.py#L937) ·
[Remote launch prepare](../../Ainekio/Master/gateway/simulation.py#L1327) ·
[Dashboard /api/simulation](../../Ainekio/Master/gateway/dashboard/server.py#L1358) ·
[Virtual simulation controls](../../Ainekio/Master/gateway/dashboard/static/dashboard.html#L1381) ·
[One-click remote open](../../Ainekio/Master/gateway/dashboard/static/dashboard.js#L4117).

## Spoken body warnings can hide which event occurred

**Ready for retest.** During physical V2 testing on December 2, 2026, the Fast Body Event
workflow said “I'm trying to keep you steady, but your fear is just a
distraction” for `servo_stall`, `rapid_movement`, and `tipped` events (`20`
consecutive executions from `08:19 AM` to `10:13 AM`). The spoken line gave no
indication which event had occurred or whether a walk had stopped.

The rapid-movement suppression checks whether the body is in a commanded
movement phase. The two traced `rapid_movement` events were recorded about
35 seconds and nearly five minutes after the corresponding walks had stopped.
All 30 focused body-event tests passed, including suppression during commanded
locomotion. The repeated wording made the separate fault and motion events
sound like a single sensor problem.

Root causes confirmed from `executions.sqlite` (`33` historical `Fast Body Event`
runs) and live `:8080` single-variable replays:

1. **Silent `top_k = 1` greedy decoding on `[environment-0.8b-base]`:**
   `[environment-0.8b-base]` in `~/.config/llama.cpp/models.ini` sets `top-k = 1`
   for deterministic `triage` and `task` LoRAs. Neither `llama-cpp.environment-0.8b-base`
   in `models.json` nor `fast-body-event-mode.json` set `topK`, so `callLlamaCpp`
   omitted `top_k` and `llama-server` applied `top_k = 1` before `temperature`,
   making `temperature: 0.8` a no-op.
2. **Cross-event `recentReactions` echo-locking:**
   `fast-body-event.node.ts` injected `6` non-deduplicated `{ eventKind, speech, timestamp }`
   objects across all event kinds into the user JSON. Once `rapid_movement`
   drifted onto `"I'm trying to keep you steady, but your fear is just a distraction."`,
   6 repeated `{ eventKind, speech }` objects acted as 6-shot pattern completion
   for unadapted `0.8B`, overriding `motorStallPrompt` on run `#14` and locking
   runs `#14`–`#33` (`servo_stall`, `rapid_movement`, `tipped`) into an identical
   fixed-point output.
3. **Stripped event telemetry & missing stopped-motion evidence:**
   `fast-body-event.node.ts` omitted `tilt_degrees`, `acceleration_change_g`,
   `rotation_dps`, and `active_motion` from `tipped` / `rapid_movement`, and
   Body Control's `servo_stall` payload did not record whether cancelling
   pending locomotion / Freestyle commands stopped an active walk or motion.
4. **Unadapted `0.8B` perspective confusion vs resident `qwen3.5:9b`:**
   Even with `top_k = 40` and empty history, unadapted `Qwen3.5-0.8B` frequently
   inverted `you` vs `me` on physical body events, whereas the already-resident
   `qwen3.5:9b` base (`enableThinking: false`, `lora: []`) generates grounded
   first-person reactions in `~500–700 ms` warm with zero VRAM reload.

Applied December 2, 2026:

1. **Non-greedy `topK: 40` sampling & Option A `lightweight` routing (`qwen3.5:9b`, `enableThinking: false`):**
   - Added explicit `topK: 40` to `llama-cpp.qwen3.5:9b` and
     `llama-cpp.environment-0.8b-base` in `profiles/Ainekio/etc/models.json`,
     optional `topK` support on `ModelRouterNode` (`topK: 40` in
     `fast-body-event-mode.json`), and routed `lightweight` under **Local**
     (`ServerStatus.svelte`, `profiles/Ainekio/etc/models.json`, and
     `etc/models.json`) to the resident unadapted `qwen3.5:9b` base deployment
     with `enableThinking: false`.
2. **Deduplicated `avoidRepeatingPhrases` & compact situational telemetry:**
   - Replaced raw `{ eventKind, speech }` history in `fast-body-event.node.ts`
     with normalized, deduplicated `avoidRepeatingPhrases: string[]` (collapsing
     any historical duplicate echoes to a single entry).
   - Supplied compact rounded `tilt_degrees` / `active_motion` on `tipped`,
     `acceleration_change_g` / `rotation_dps` / notable `tilt_degrees` on
     `rapid_movement`, and human-readable `stalled_joint_names` +
     `motion_stopped` / `stopped_commands` (populated by
     `GatewayConnection._abort_pending_motion_on_stall` and
     `EnvironmentAdapter._abort_released_stall_waiters` in Body Control) on
     `servo_stall`, alongside updated first-person prompts in
     `fast-body-event-mode.json`.
3. **Verified with unit suites and live `:8080` replay against `Ainekio` SQLite:**
   - `fast-body-event.spec.ts` (`19/19`), `test_body_events` +
     `test_released_servo_stall` (`31/31`), `ChatLayout.spec.ts`, and
     `validate-graphs.ts` (`23/23`) all pass.
   - Live `:8080` 5-event replay against `Ainekio`'s existing SQLite store
     produced distinct, event-specific speech in `571–957 ms` warm across
     walk-stopping `servo_stall`, idle multi-joint `servo_stall`, back-to-back
     `rapid_movement` jolts, and walk-interrupting `tipped` events (`0/5`
     generic repeats).

[Body event classification](../../Ainekio/Master/gateway/body_events.py#L155) ·
[Stall motion-stop tracking](../../Ainekio/Master/gateway/server/service.py#L436) ·
[Fast Body Event context](../packages/core/src/nodes/environment/fast-body-event.node.ts#L71) ·
[Fast Body Event workflow](../etc/cognitive-graphs/fast-body-event-mode.json) ·
[Suppression test](../../Ainekio/tests/test_body_events.py#L75).

## The front-right crank repeatedly reports no position progress

**Resolved and deployed via Wi-Fi OTA (`ainekio-p4-e6ebe5`, `ota_1` accepted, 2026-12-06):**

All five December 2 `front_right_crank` (`joint 11`, `mask=2048`, `outputs_released: true`) cutoffs (`1,049–1,067 mV`, `below_calibration_mask` bit 11 set across both standing `cmd_seq=0` and zero-velocity Freestyle `walk` `cmd_seq=2026`) traced to the same `jam_measurement` contract divergence introduced in commit `f595dfec`: `NeuralPose` (`usable_mask` via `joint_pulse`) marked joint 11 unusable and held commanded angles cleanly, whereas `jam_measurement` in [`servo_feedback_position.c`](../../Ainekio/Slave/firmware/esp32p4-wifi6/main/servo_feedback_position.c#L75) omitted `joint_pulse` and accumulated thermal load on linearly extrapolated below-calibration ADC values.

Restoring `joint_pulse` inside `jam_measurement` brings `ainekio_p4_feedback_stalled` and `ainekio_p4_feedback_thermal_step` back into agreement with `ainekio_p4_feedback_frame`, `NeuralPose`, and [`body_events.py`](../../Ainekio/Master/gateway/body_events.py#L46): out-of-calibration sensors report `below_calibration` / `above_calibration` diagnostics and cool `thermal_load` without tripping `outputs_released`, while in-range mechanical jams still trip thermal isolation in `~8–10 s`. Optional 3-point feedback recalibration in Body Control can widen joint 11's calibrated shaft window if live feedback coverage at that angle is desired after uploading [`ainekio_p4_body.bin`](../../Ainekio/Slave/firmware/esp32p4-wifi6/build/ainekio_p4_body.bin).

[Servo-stall event mapping](../../Ainekio/Master/gateway/body_events.py#L74) ·
[Firmware calibrated-range jam gate](../../Ainekio/Slave/firmware/esp32p4-wifi6/main/servo_feedback_position.c#L75) ·
[Firmware motion completion and stall handling](../../Ainekio/Slave/firmware/esp32p4-wifi6/main/body.c#L2162) ·
[NeuralPose observation contract](../../Ainekio/experiments/freestyle/neural_pose/contract.py#L46).
