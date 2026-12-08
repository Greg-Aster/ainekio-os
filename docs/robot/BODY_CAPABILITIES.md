# Body and interactive capabilities

[Hardware](#body-identity-and-hardware) · [Motion](#motion-and-posture) · [Vision](#camera-perception-recognition-and-tracking) · [Speech](#listening-and-speaking) · [Display](#face-expressions-and-processing-feedback) · [Body events](#body-sensing-events-and-balance) · [Manual operation](#recording-maintenance-and-manual-operation)

[Start with the robot design core](ROBOT_BIBLE.md). Read the relevant subsection for motion, vision, speech, display or physical events.

Ainekio owns the body/gateway contracts. Actual advertised capabilities are the
runtime inventory; this page explains their use by the companion.

This page states the maintained capability contract. It does not report current
service state, selected weights or installed firmware. Use the linked owners for
configuration and [qualification](QUALIFICATION.md) for proof of behavior.
Dated deployments, comparisons and incidents are retained in the
reference history. A historical success or failure is evidence under its recorded
conditions; refresh those conditions before treating it as the present state.

## Body identity and hardware

V2 is the twelve-servo ESP32-P4/PCA9685 body; V1 is the paused eight-servo
ESP32-S3/MCPWM body. They share Body Control and the Environment adapter while
retaining different calibration, motion and joint contracts. V1 simulation
or an eight-joint motion plan does not qualify V2 execution.

Start with the dedicated [V1 specifications](https://github.com/Greg-Aster/Ainekio-bot/blob/dev/docs/v1-8servo/SPECIFICATIONS.md)
or [V2 specifications](https://github.com/Greg-Aster/Ainekio-bot/blob/dev/docs/v2-12servo/SPECIFICATIONS.md) for
hardware, dimensions, wiring and body/remote connections. Use the selected
device and its actual configuration for installed facts.
[Model boundaries](https://github.com/Greg-Aster/Ainekio-bot/blob/dev/docs/ROBOT_MODELS.md),
[V2 hardware records](https://github.com/Greg-Aster/Ainekio-bot/blob/dev/docs/v2-12servo/README.md),
[P4 firmware](https://github.com/Greg-Aster/Ainekio-bot/blob/dev/Slave/firmware/esp32p4-wifi6/README.md),
[motion geometry](https://github.com/Greg-Aster/Ainekio-bot/blob/dev/Slave/software/models/v2-12servo/README.md),
[servo assembly](https://github.com/Greg-Aster/Ainekio-bot/blob/dev/Slave/software/models/v2-12servo/SERVO_ASSEMBLY.md)
and the [resource budget](https://github.com/Greg-Aster/Ainekio-bot/blob/dev/docs/v2-12servo/RESOURCE_BUDGET.md)
own their respective details. Commanded pose and modeled ground contact are
not physical measurements. Geometric zero, Home, Stand, Sit and Rest differ.

CAD, motion-authoring tools and the [emulator](https://github.com/Greg-Aster/Ainekio-bot/blob/dev/Emulator/README.md)
support development; simulation does not establish loaded tracking, balance,
traction or real-world distance.

## Physical and interactive abilities

### Motion and posture

Body Control's Freestyle owner handles Ainekio OS `requestMotion.description`
and startup/wake requests. The manual **Poses and emotes →
Default motion system** selector affects explicit manual controls; it does not
redirect these semantic requests to the legacy Motion Library. Freestyle uses
the configured generator (shared `llama.cpp` LoRA or Big Brother over SSH) and
asynchronous executor, then the gateway/P4 target execution path. A Freestyle
job ID records submission, not successful generation or physical completion. An
unavailable generator is reported without substituting a library movement. Stop,
camera and display remain independent.

Freestyle exposes native Stand as `[["stand"]]`. That program operation invokes
the installed P4 Stand controller, including startup rise, grounded posture
transitions and feedback correction. The model selects this operation; the
library's Stand examples use the same operation directly.

Inactivity rest/release is body-local: the existing configurable timer defaults
to three minutes, plays the built-in Lay Down and releases outputs after it
finishes. The custom-movement curriculum does not teach servo-output release.
Explicit Stop and Release retain their existing contracts. Installed firmware,
gateway and adapter versions determine which recorded contract is active.

The Freestyle motion stack enforces a strict three-part separation without
event-triggered LLM recalculation loops or host-side post-motion target clamps:
- **One-shot semantic choreography (`Freestyle`, `:8794`):** Translates each
  `requestMotion` description once into a compact 12-joint program and hands it
  to `NeuralPose`. Body events (`servo_stall`, `tipped`, `rapid_movement`, `slip`)
  never re-invoke the `0.8B` Freestyle generator.
- **50 Hz closed-loop neural execution (`NeuralPose`, `experiments/freestyle/neural_pose/`):**
  Projects Freestyle targets onto the closed 4-bar manifold and streams 50 Hz
  `walk_target` foot offsets (`walk_nominal_v1`) from a trained equivariant
  residual policy (`policy.onnx`). Reading live 4th-wire shaft angles, velocities,
  usability flags and IMU attitude, `NeuralPose` adapts on the fly—unloading and
  stepping splayed stance paws clear of carpet pile (`<= 5.0°` settle band,
  inside firmware's `6.5°` zero-heat zone), stabilizing on slippery floors,
  rising from folded boot postures, and yielding compliantly on obstructed
  gesture limbs. When `NeuralPose` is active, Body Control disables C-side
  `stand_enabled` (`stand_hold_recover`) on connect so firmware never runs a
  competing posture replanner.
- **Walking unsnag escalation:** Forward gaits escalate from high-step
  clearance to autonomous `1.8 s` reverse unsnag (`[-0.45, 0.0, 0.0]`, with a
  `2.5 s` post-backup cooldown) after `1.8 s` of sustained joint lag or
  zero-progress locomotion before resuming the requested twist. Goal-directed
  locomotion tracks a `5.5 s` no-progress window so autonomous unsnagging can
  complete before Core Active Task stops the gait.
- **Independent last-ditch hardware thermal fuse (`ESP32-P4 jam_enabled`):**
  Completely separate from Freestyle, firmware's `I²t` thermal integrator
  (`ainekio_p4_feedback_thermal_step`) remains armed (`jam_enabled: true`).
  Only when a genuinely stuck or broken servo sustains locked-rotor error with
  no position progress for `~9–11 s` does P4 cut PWM (`outputs_released: true`),
  abort any active `move` or `requestMotion` action cleanly, and forward one
  `servo_stall` `body_event` to `fast-body-event-mode.json` for user notification.

The native library and low-level controls retain their explicit manual contracts.
Ainekio OS's Task model coordinates actions and observations while Body Control
owns joint-program generation. See the [software execution path](SYSTEM_ARCHITECTURE.md#a-request-to-move),
[`GatewayService.request_motion`](https://github.com/Greg-Aster/Ainekio-bot/blob/dev/Master/gateway/server/service.py)
and [Freestyle owner](https://github.com/Greg-Aster/Ainekio-bot/blob/dev/experiments/freestyle/README.md).

On the `/environment` bridge, [action translation](https://github.com/Greg-Aster/Ainekio-bot/blob/dev/Master/gateway/environment_adapter/translation.py) admits `requestMotion` (semantic postures and gestures routed to Freestyle), `move` (goal-directed locomotion), `stop` (with optional `detach: true` to disarm servo PWM directly) / `release`, `faceExpression`, `captureImage`, and `sendText`; manual Body Control command filtering lives in [`body_capabilities.py`](https://github.com/Greg-Aster/Ainekio-bot/blob/dev/Master/gateway/body_capabilities.py).

**Native embodied tool set (`environment-mode.json`):** Inside the unified 17-node Environment Mode tool loop (`embodied_tool_dispatch` + `embodied_tool_wait`), the model invokes six compact native tools instead of retired separate `inspect` / `visualApproach` actions:
1. `sense_environment` — fast live preview inspection (`inspect_frame: true`, attaching a `448×336` VLM frame in `< 50 ms` without switching into `960P` still mode while retaining the full frame in `ExecutionStore`), full-resolution camera still capture (`capture_photo: true`), 2D `[x, y]` (`[0..1000]`) point-to-3D `MoGe-2` metric range and bearing projection (`points`), `MoGe-2` depth clearance (`depth`), 8-sector spatial curiosity inspection (`curiosity_sectors`), or marking a tracked object inspected (`mark_inspected_track_id`), retaining frame provenance, reporting factual pre/post-frame `visual_change` telemetry, and evicting completed-objective images on goal replacement.
2. `move_body` — closed-loop IMU relative turn (`relative_turn`), exploratory/metric walk (`walk`), metric target approach (`approach`, accepting either a viewed 2D `target_point: [x, y]` in `[0..1000]` or a currently-visible `target_label_or_id` track) executed via [`robot-active-task-mode.json`](../../etc/cognitive-graphs/robot-active-task-mode.json), or explicit `stop` (with optional `release_servos: true`, translated to `stop` with `detach: true` to disarm servo PWM).
3. `control_posture_or_expression` — Freestyle semantic choreography (`posture`, `freestyle_gesture` routed via `requestMotion`), LCD `face_expression`, or capability-gated `head_pan_tilt` (filtered out on bodies such as V2 12-servo that do not advertise `look`).
4. `speak_aloud` — immediate mid-loop outward conversational speech/muttering (`conversation` → `Conversation TTS Output`) or private inner thought (`inner` → `Inner Dialogue Buffer` + `Inner Dialogue Memory Saver`, spoken during dev via `Speak Thoughts Aloud (Dev) TTS Output`) without exiting the loop.
5. `delegate_operator` — asynchronous Big Brother computer/web work (`big_brother_tool`), semantic `memory_search`, or cataloged `background_agent` dispatch (including `sleep`).
6. `complete_or_park_objective` — sole terminal objective commitment (`completed`, `parked`, `failed`, `await_user`) with `summary`, optional `evidence_frame_id`, `next_hint`, and `speak_final`.

The V2 body owns continuous gait execution (analytic `Walk` / `Run` / `Crawl` / `Crab`, embedded quantized `int8` `Microduck` 50 Hz neural gait, and optional host `walk_nominal_v1` neural targets), finite gesture trajectories, steering, and per-device calibrated output. Speed, stride/rate, direction, and finite gait-cycle count are distinct controls whose ranges come from the selected body's advertised contract. Commanded joint pose is not measured shaft position, and modeled planted feet are not measured ground contact. P4 [controller source](https://github.com/Greg-Aster/Ainekio-bot/blob/dev/Slave/firmware/esp32p4-wifi6/main/controller.c) distinguishes **ordinary Stop** (cancel motion and hold the commanded pose with outputs enabled; also cancels affected audio/snapshot work), **detach** (`stop` with `detach: true`, disabling PWM outputs immediately), and **gait Finish** (complete the gait's stopping transition, requested by speed zero).

**Exploratory wandering vs. object approach and gait lease ownership:**
- **Intentional wandering and scanning (`move_body` `walk` and `relative_turn`, plus `control_posture_or_expression` Freestyle):** Companion exploration is unrestricted and does **not** require a pre-selected object target. `walk` and `relative_turn` execute goal-bearing locomotion using IMU yaw (subject to the gateway's four-second freshness window) and `MoGe-2` monocular metric depth (`depthDemand`) for obstacle clearance (`< 0.30 m` stop/turn protection), returning observed displacement and clearance directly to the continuous reasoning loop so the companion decides what to do next. Gait percentage controls express actuation (not m/s), and signed lateral Crab motion requires advertised lateral-control capability.
- **Approaching a specific object (`move_body` `approach`):** Accepts either a 2D ground-contact `target_point: [x, y]` (`[0..1000]`) directly from a viewed camera frame (`sense_environment(inspect_frame: true)` or `capture_photo: true`) or a currently-detected ambient track (`target_label_or_id`, such as a face-matched person from `RT-DETRv2 + SFace`), anchored to calibrated `MoGe-2` `groundRange` depth and Lucas-Kanade optical-flow point tracking (computed from camera intrinsics, camera-to-body transform, and the normalized ground-contact point—never guessed from bounding-box height, and without requiring `OWLv2` in the autonomous loop). If no camera frame or matching detection is available, `move_body(approach)` returns `target_not_visible` immediately without starting blind movement so the reasoning loop can call `sense_environment(inspect_frame: true)`, turn, or wander intentionally first. If required sensor evidence disappears mid-gait, Active Task requests Finish on that gait and returns the actual outcome rather than substituting timed travel or blind continuation.
- **Continuous gait ownership and 8 s orphan safety lease:** `locomotionGoal` gaits run as closed-loop `steps: 0` (`continuous: true`) walks where Core Active Task (`robot-active-task-mode.json`) owns progress and sends `Finish` (`speed: 0`) upon reaching the goal. Short Environment Bridge network drops (`< 8 s`) preserve in-flight actions and reconnect without replaying work. Intentional MetaHuman shutdown (`environment-bridge` `SIGINT`/`SIGTERM`) or switching into `Reactive` (`ModeController.applyMode('reactive')`) explicitly cancels active autonomous walks (`environment.cancel` → `gateway.estop`), and Body Control stops any orphaned `steps: 0` `locomotionGoal` walk if the bridge remains disconnected past the `8.0 s` reconnect grace window, recording its terminal feedback honestly.

### Camera, perception, recognition, and tracking

- **On-demand depth lifecycle (`MoGe-2`):** Body Control's camera owner processes monocular metric depth only for active consumers. Core's navigation executor requests it for measured-distance walking, obstacle clearance, and metric approach/follow goals via the camera-read bridge (`operation: "depthDemand"`, `consumerId`, `enabled`), retaining warm demand while an execution is `running`, `waiting`, or `idle` (awaiting continuation input); active gait recording and explicit single-sample dashboard requests share that owner. Ordinary conversation, photos and video streaming do not load the depth model. Consumers release demand on terminal `completed`, `failed`, or `cancelled` states or bridge disconnect (reconnect restores demand for ongoing executions), and the last release unloads the model.
- **Acquisition and exposure:** P4 shares one camera acquisition/JPEG pipeline across preview streaming and correlated still captures (including wake-speech capture correlation). Body Control displays frames and runs configured perception on its camera worker without blocking the robot receive loop. Reading the latest cached image reuses its original identity and time; an explicit capture produces a new correlated still. Exposure stability belongs to the running sensor (preview measurements can serve later snapshots; sensor restart or mode/exposure changes require fresh evidence). An explicitly disconnected body retains its projected camera availability in Bridge Input rather than being overwritten by historical telemetry.
- **Recognition and provenance:** Camera evidence carries recognition results in image metadata (robot ID, gateway instance, connection epoch, frame counter, receipt time). Camera reads return the latest analyzed JPEG/result pair when recognition is enabled, or the raw image otherwise; requested snapshots join that exact frame's analysis on the camera worker before delivery. Autonomy passes the selected image and metadata together to Robot Status, which stores frame provenance and recognition under `recordedSituation` without embedding image bytes in its JSON snapshot.
- **Visual inspection, 2D pointing, and ambient person tracking:** Environment Mode perceives open-world objects directly in `Qwen3.5-9B` (`448×336` VLM projection via `--mmproj-on-demand`) and grounds 2D `[x, y]` (`[0..1000]`) coordinates into `MoGe-2` metric range/bearing (`pointRanges` / `groundRange`), while `RT-DETRv2 + YuNet/SFace` provides lightweight ambient person/COCO tracking and face recognition on the preview stream (`OWLv2` remains available on Body Control for diagnostic/manual queries outside the hot autonomous loop). For an ongoing `behavior` step with its own target, motion and `completionCriteria`, the [active-task owner](../../packages/core/src/nodes/environment/active-task.node.ts) evaluates supplied visual evidence, requests gait Finish when criteria are met, and advances only after the correlated terminal receipt. See [camera source](https://github.com/Greg-Aster/Ainekio-bot/blob/dev/Slave/firmware/esp32p4-wifi6/components/ainekio_p4_media/camera.c), [Body Control perception](https://github.com/Greg-Aster/Ainekio-bot/blob/dev/Master/gateway/README.md#continuous-camera-processing), and [named-person recognition](https://github.com/Greg-Aster/Ainekio-bot/blob/dev/Master/gateway/README.md#named-people-optional-local-models).

### Listening and speaking

Body firmware supports microphone capture with Open, VAD and wake-word modes, saved gain/settings, and audio transport to Ainekio OS's STT owner. Speaker playback and listening interact through firmware's capture/playback rules.

**Single-owner workflow speech (`TTS Output`) and Dev/Prod separation:** Every conversational or thinking workflow that speaks aloud (including Environment Mode, Active Operator, Unified Curiosity, Reflector, Dreamer/Daydreamer, Train of Thought, Desire Executor/Reviewer, Fast Body Event and Robot Wake-Up) admits audio solely through a visible `TTS Output` (`nodeType: "tts"`) node on its graph canvas ([`packages/core/src/nodes/output/tts.node.ts`](../../packages/core/src/nodes/output/tts.node.ts), enforced by [`tts-node-ownership.spec.ts`](../../packages/core/src/tts-node-ownership.spec.ts) and [`scripts/check-architecture.ts`](../../scripts/check-architecture.ts)). API handlers, buffer nodes, tool-dispatch nodes, and memory savers never invoke `deliverTTSOutput`, `queueTTS`, or `renderRobotSpeech` directly, and the `sendText` environment action is a text-only adapter message—not spoken TTS. In [`environment-mode.json`](../../etc/cognitive-graphs/environment-mode.json), `Conversation TTS Output` (`tts-out`, `defaultMode: "conversation"`) handles natural outward companion dialogue and muttering aloud, while `Speak Thoughts Aloud (Dev) TTS Output` (`tts-thinking-out`, `defaultMode: "inner"`) is wired from `Inner Dialogue Buffer` during development so the owner hears what the companion is thinking; to silence internal thoughts or any individual workflow while keeping its written records, disconnect or remove that `TTS Output` node in the workflow editor.

In Environment Mode, conversational (`simple_chat`), combined motion-and-speech (`embodied_reply`), and multi-step tool turns share `Conversation TTS Output` (`tts-out`), while pure physical gestures and finite movements use the response-free `Fast One-Shot 0.8B` selector (`one_shot_action`). Mid-loop `speak_aloud(mode: "conversation")` utterances and terminal replies are sent once to `Conversation TTS Output` as dispatched, and conversation delivery records the accumulated spoken reply without delivering another audio copy.

**Two-stage speech destination switch chain:**
1. **Switch Stage 1 — MetaHuman Chat Interface speaker control (`Off / Browser / Body Control`):** Both the main Chat speaker button and the Server Status quick toggle share one client state helper ([`assistant-speech-preference.ts`](../../apps/site/src/lib/client/assistant-speech-preference.ts)) backed by profile `etc/voice.json` (`tts.speechDisabled`, `tts.outputTarget`). **Off** (`speechDisabled: true`) prevents new speech admission across all workflows and interrupts active playback; **Browser** (`outputTarget: "local"`) plays through the always-mounted `<TTSQueueConsumer />`; **Body Control** (`outputTarget: "robot"`) renders Kokoro chunks through `tts.robot-speech` and admits each synthesized chunk directly through the Environment Bridge command owner to the selected Body Control host.
2. **Switch Stage 2 — Body Control Speech Output switch (`robot / computer`):** Persisted in Body Control's `speech-output.json` (`EnvironmentAdapter.speech_output_settings`), this switch chooses the physical playback sink whenever MetaHuman routes to `Body Control`: **`robot`** plays over the physical robot's I2S speaker (`gateway.tts_speak`), while **`computer`** plays over the Body Control host computer's audio device (`_process_computer_speech`) while animating simulated robot speech state (`set_external_speech`). Speech admission is independent of movement and preserves chunk order. See [speech destinations](https://github.com/Greg-Aster/Ainekio-bot/blob/dev/Master/gateway/README.md#speech-destination) and [voice/TTS ownership](../technical/MAINTAINED_SURFACE.md).

### Face expressions and processing feedback

The body display presents expressions used by motions and standalone face selection through replacement and timeout/release behavior: listening during recording (plus a small P4 shoulder cue in the [firmware reference](https://github.com/Greg-Aster/Ainekio-bot/blob/dev/Slave/firmware/esp32p4-wifi6/README.md)), animated thinking while transcribing/reasoning, speech or motion expressions during activity, normal face at completion, and error/connection indications when applicable.

### Body sensing, events, and balance

P4 acquires IMU data, estimates attitude, publishes timestamped telemetry, and runs V2 balance corrections. Servo-feedback fault/restoration reports serve telemetry and closed-loop posture fallback without directly invoking a conversational workflow.

Body Control detects configured event episodes (tilt, rapid movement, motor stall, boot/wake) and forwards measurements to Core's event router:
- **Robot Wake-Up ([`robot-wake-up-mode.json`](../../etc/cognitive-graphs/robot-wake-up-mode.json)):** Reported `wake` events combine a wake event and fresh camera image from Body Control while Body Control dispatches local stretch (including return to standing). The wake-up graph supplies the event, active persona, image and dated body status to one Persona greeting concurrently with stretching, publishing directly through Conversation Work Result, Conversation Buffer, Save Conversation Memory, Stream Writer, Image Output and TTS Output without creating a goal or invoking Environment Mode.
- **Fast Body Event ([`fast-body-event-mode.json`](../../etc/cognitive-graphs/fast-body-event-mode.json)):** Handles `tipped`, `rapid_movement` and `servo_stall` events without Intent, Task, Planner, persona or memory context:
  - Sends an attributed `be_` foreground display token (`confused` for tipping, `surprised` for rapid movement; P4 foreground and background expression slots remain separate, and Body Control suppresses repeat shake/tip episodes while the `be_` token or configured cooldown is active).
  - Selects the editable **Tipping Prompt**, **Rapid Movement Prompt**, or **Motor Stall Prompt**, passing `eventKind`, compact event measurements, and up to `recentReactionLimit` (default `6`, clamped `0..20`) deduplicated non-cancelled prior Fast Body Event remarks from `ExecutionStore` in `avoidRepeatingPhrases` to the `lightweight` model role (`temperature: 0.8`, `topK: 40`, `repeatPenalty: 1.2`, `enableThinking: false`, `format: "json"`). `servo_stall` additionally forwards gateway-reported `joints`, `stalled_joint_names`, `reason`, `outputs_released`, `release_error`, and `motion_stopped` / `stopped_commands`.
  - Publishes the remark to the live conversation stream only (not saved to conversation buffers, memory or training data) and speaks it through the originating robot session.
  - **Reset Event Expression** releases the `be_` display token after feed publication and correlated robot speech playback receipts complete (or after admission for local computer audio / 60-second robot-local expiry).
- **Other Body Events ([`environment-mode.json`](../../etc/cognitive-graphs/environment-mode.json)):** Remaining body events enter Environment Mode's unified `Turn Input` with `origin: "body_event"`, bypassing human triage and letting the native tool loop decide whether to speak, sense, act, or complete silently. Plain telemetry updates status without starting a cognitive request. See [body events](https://github.com/Greg-Aster/Ainekio-bot/blob/dev/Master/gateway/README.md#v2-body-events-and-imu-status) and [P4 body owner](https://github.com/Greg-Aster/Ainekio-bot/blob/dev/Slave/firmware/esp32p4-wifi6/main/body.c).

### Recording, maintenance, and manual operation

Body Control provides manual motion controls, calibration, camera/recognition settings, audio settings, networking/pairing, body event settings, status and diagnostics. Firmware supports SD video recording alongside preview, clip listing/download, rolling clip reuse, and P4 application OTA upload/activation and log retrieval. See [recording and OTA](https://github.com/Greg-Aster/Ainekio-bot/blob/dev/Slave/firmware/esp32p4-wifi6/RECORDING_OTA.md) and [Body Control workspace](https://github.com/Greg-Aster/Ainekio-bot/blob/dev/Master/gateway/README.md#body-control-workspace).
