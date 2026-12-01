# Freestyle, NeuralPose, and Stall/Jam Protection Architecture Audit (2026-11-20)

This audit traces the physical motion, closed-loop adaptation, and hardware stall/jam protection paths across Ainekio (`experiments/freestyle/`, `Master/gateway/`, `Slave/firmware/esp32p4-wifi6/`) and MetaHuman OS (`docs/robot/`, `packages/core/src/nodes/environment/`) per [AUDIT_PROTOCOL.md](../technical/AUDIT_PROTOCOL.md).

## Intended System Contract (Target Design)

1. **One-shot semantic motion generation (`Freestyle`):** The `0.8B` Freestyle LoRA (`generator.py`) translates a natural-language or cognitive motion request into a compact 12-joint program **once** and hands it to the closed-loop neural executor. It does **not** run recursive or event-driven "recalculate the movements" loops.
2. **Closed-loop fluid execution (`NeuralPose`):** The 50 Hz host neural policy (`experiments/freestyle/neural_pose/`) executes the requested posture/gesture program over `walk_nominal_v1` (`walk_target` foot offsets), reading live 4th-wire shaft angles, velocities, usability flags, and IMU orientation to adapt on the fly to bad initial angles, folded boot postures, carpet friction snags, slippery floors, external pushes, and stumbles.
3. **Independent last-ditch hardware thermal protection (`ESP32-P4`):** Firmware's `I²t` thermal integrator (`ainekio_p4_feedback_thermal_step` / `handle_thermal_cutoff`) is **strictly separate** from Freestyle. Only when a servo is genuinely mechanically bound or broken with no position progress for `~9–11 s` does firmware cut PWM (`outputs_released: true`), cancel the active motion cleanly, and emit a `servo_stall` `body_event` to MetaHuman OS (`fast-body-event-mode.json`) so the companion can notify the user. Normal standing and choreography must never reach this fuse.

---

## Per-Owner Findings

### 1. `Ainekio/experiments/freestyle/bridge.py`, `body_control.js`, & `Master/gateway/dashboard/`
- **Owner:** Body Control Freestyle coordinator and dashboard UI (`service` / `interface` layers).
- **Summary:** Coordinates `/generate` calls, dispatches programs to `execute_neural_pose_program` (with fallback to legacy `motion_plan_v2`), records trial evidence, and still hosts the legacy `recover_events` / `recovery_owner` LLM recalculation state machine.
- **Boundary issues:**
  - `bridge.py` lines `23–39`, `58–65`, `240–273`, `289–291`, `441–480`, `772–818`, and `829–831` implement event-triggered LLM movement recalculation (`recover_events`, `recovery_owner`, `motion_goal`, `joint_progress`, `last_correction`, `freestyle_recovery_state`), re-invoking the `0.8B` generator on `servo_stall` (`outputs_released: false`), `servo_feedback_fault`, `tipped`, `rapid_movement`, and `slip`.
  - When `recover_events` is enabled in `freestyle-settings.json`, a `tipped` or `rapid_movement` event during motion submits a competing Freestyle LLM generation that cancels `NeuralPose`'s active 50 Hz stream via `_admit_recovery` instead of letting the neural policy stabilize the body continuously.
  - `Master/gateway/server/service.py` (`1392`, `2235–2236`), `Master/gateway/dashboard/server.py` (`379`), `Master/gateway/dashboard/static/dashboard.js` (`3850–3851`, `4532–4539`), and `experiments/freestyle/body_control.js` (`71`, `100`) expose and persist the legacy `recover_events` toggle.
- **Technical debt:**
  - Two parallel execution engines live inside `bridge.py`: the active `execute_neural_pose_program` path (`505–516`) and ~160 lines of legacy open-loop `motion_plan_v2` / `trajectory` upload playback (`517–672`, plus `_compile_motion`, `_compile_action`, `_discard_trajectory`) retained only when `walk_nominal_v1` or `policy.onnx` is absent.
- **Security/privacy notes:** `freestyle-settings.json` writes with `0600` permissions via atomic `.tmp` rename; no credential or personal-data leaks.
- **Test gap:** `test_program.py` and `test_recordings.py` still test legacy `recover_events: True` LLM replanning rather than asserting that `Bridge` never re-invokes `/generate` on body events while `NeuralPose` owns adaptation.
- **Recommended action:** Remove `recover_events`, `recovery_owner`, `freestyle_recovery_state`, and event-triggered `self.submit(..., event)` from `bridge.py`, `service.py`, and dashboard controls; keep only the `outputs_released: true` abort handler (`bridge.py:735–770`) that terminates an active job cleanly when firmware's hardware thermal fuse trips.

### 2. `Ainekio/experiments/freestyle/library_recovery.py` & `training-data/`
- **Owner:** Freestyle LoRA dataset and synthetic recovery curriculum (`training` layer).
- **Summary:** Generates `756`–`776` synthetic `servo_stall` / `tipped` / `motion_goal` recalculation examples (~33% of the `0.8B` LoRA training rows) using hardcoded millimeter `foot_approach` waypoints.
- **Boundary issues:**
  - Encodes open-loop Cartesian step heuristics (`4 mm` body shift, `19 mm` Z lift) inside the `0.8B` language-to-choreography LoRA, duplicating physical obstacle/friction adaptation that belongs exclusively in the 50 Hz `NeuralPose` policy.
  - Consumes ~33% of the `0.8B` adapter's representational capacity on unused event-recovery schemas (`event`, `motion_goal`, `joint_progress`, `last_correction`).
- **Technical debt:** `recovery-probe.jsonl`, `recovery-coverage.json`, and `compact_wire.py` (`latest_correction`, `joint_progress`) exist solely to feed this legacy recalculation loop.
- **Security/privacy notes:** Synthetic curriculum only; remote-safe.
- **Test gap:** Curriculum audit checks schema validity of synthetic recovery rows instead of flagging multi-leg same-sign standing sprawls (e.g., copying 2-arm seated `[-34, 32, 18]` poses onto all 4 standing legs).
- **Recommended action:** Retire `library_recovery.py` and synthetic event-recovery rows on the next Freestyle `0.8B` LoRA training pass so 100% of `0.8B` capacity is dedicated to clean, physically grounded semantic choreography.

### 3. `Ainekio/experiments/freestyle/neural_pose/` (`trainer.py`, `mdp.py`, `executor.py`, `goals.py`, `contract.py`)
- **Owner:** 50 Hz closed-loop NeuralPose training and runtime execution (`training` / `service` layers).
- **Summary:** Projects Freestyle operations onto the closed 4-bar manifold (`PoseManifold`) and streams 50 Hz `walk_target` foot offsets (`executor.py`) driven by the `(512, 256, 128)` equivariant residual MLP (`policy.onnx`).
- **Boundary issues:**
  - Earlier duplicate host-side Python jam detector and `replan_recovery` loop in `executor.py` were already removed; `executor.py` now cleanly owns 50 Hz streaming, direct `walk (source="host")` cold-boot arming, and arrival settling (`<= 5.0°` stance error, inside firmware's `6.5°` thermal zero-heat zone).
  - In `trainer.py`, injecting `jam_episode` (rigid recoil onto `q_mid`) on `is_suspended` worlds when `leg_support >= 0.5` collided with grounded `STAND` observations (`[0, 0, 1g]` accel, `[0, 0, -1]` gravity), teaching the MLP to stop stepping below `~15°` shoulder error (repaired in the active `2026-11-20` training run by restricting `jam_episode` strictly to `leg_support < 0.5`).
- **Technical debt:** `experiments/freestyle/artifacts/` retains 50+ historical experiment directories (`spatial-v1..v9`, `compact-v1..v3`, `stretch-context-repair-*`, `neural-pose-v1..v5`) totaling multiple gigabytes; these are untracked/local build history and require explicit owner review before archival or deletion so rollback baselines (`neural-pose-v4-equivariant`, active LoRA `freestyle-curriculum-20261119T023053Z`) are preserved.
- **Security/privacy notes:** Reads local robot sensor snapshots in memory; no external network calls.
- **Test gap:** `test_neural_pose.py` previously lacked a slow-servo small-angle (`-6° .. -18°`) carpet-lock sweep and slippery-floor (`mu = 0.12`) + 4-leg re-locking carpet qualification check.
- **Recommended action:** Keep `neural_pose/` as the single closed-loop posture/gesture execution owner; expand `test_neural_pose.py` qualification to enforce `< 3.5°` final stance error across `-40° .. -6°` carpet locks and `0.12 .. 2.0` friction.

### 4. `Ainekio/Master/gateway/presence/controller.py`
- **Owner:** Ambient 20 Hz speech/listening accompaniment and idle lifecycle (`service` layer).
- **Summary:** Provides subtle nose-up wake perks, conversational accompaniment during TTS,YOLOE person-aware idle release deferral, and optional self-righting.
- **Boundary issues:**
  - Previously dispatched firmware's open-loop `intent: stand` (`anchor_needs_step`) `0.65 s` after Freestyle completed whenever a joint rested `> 26°` from nominal stand, dragging splayed paws on carpet and arming firmware's C-side `stand_hold_recover` (`command_sequence: 0`). Removed in current working tree (`0` remaining callers).
- **Technical debt:** Contains 4 remaining `queue_intent("stand")` calls (`clear_passive`, passive handling recovery, self-righting, resting-release wake, and disarmed cold-boot when `self_right_enabled: true`). Currently `self_right_enabled` is `false` in `sensing-controls.json`; long-term, waking from `resting_released` should route through `NeuralPose` rather than open-loop firmware `stand`.
- **Security/privacy notes:** Local gateway state only.
- **Test gap:** Covered by `tests/test_presence.py` (`14/14` passing).
- **Recommended action:** Keep `Presence` strictly passive/compliant around `proj_deg` when `NeuralPose` is idle; route `resting_released` wake-ups through `NeuralPose` stand when unifying native `stand` callers.

### 5. `Ainekio/Slave/firmware/esp32p4-wifi6/main/body.c` & `servo_feedback_position.c`
- **Owner:** 50 Hz on-device PCA9685 driver, `walk_nominal_v1` target consumer, and hardware `I²t` thermal cutoff (`hardware` / `firmware` layer).
- **Summary:** Executes `walk_target` frames, monitors 4th-wire potentiometer feedback, and enforces per-joint `I²t` thermal shutdown (`ainekio_p4_feedback_thermal_step` -> `handle_thermal_cutoff`).
- **Boundary issues:**
  - **Clean thermal fuse:** `ainekio_p4_feedback_thermal_step` (`servo_feedback_model.c:100–115`) is independent of `stand_enabled`: `<= 6.5°` error produces zero heating; sustained locked-rotor error (`>= 18°` at `< 12°/s` for `~9 s`) trips `handle_thermal_cutoff`, zeroes PWM on the stuck joint, and emits `servo_stall` (`outputs_released: true`). This matches the target design and must remain enabled (`jam_enabled: true`).
  - **Competing C-side `stand_hold_recover` (`body.c:2193–2253`, `2464–2512`):** When `stand_enabled: true` in NVS, ending a `walk_nominal_v1` stream with `stop (hold)` calls `arm_standing_hold_if_upright`, which arms `stand_hold_recover` (`MOTION_POSE`, `sequence = 0`) — a second, C-side posture replanner behind `NeuralPose`'s back.
- **Technical debt:** Setting `stand_enabled: false` (while keeping `enabled: true, jam_enabled: true`) in NVS cleanly disables `stand_hold_recover` without reflashing firmware while keeping 4th-wire telemetry and thermal shutdown 100% active.
- **Security/privacy notes:** Device-local NVS configuration.
- **Test gap:** C unit tests (`test_body.c`, `test_servo_feedback.c`) verify thermal trip timing and `stand_hold_recover` separately.
- **Recommended action:** Keep `jam_enabled: true` untouched as the hardware last line of defense; disable `stand_enabled` on robots managed by `NeuralPose` so C-side `stand_hold_recover` never competes with host neural control.

### 6. `Ainekio/Master/gateway/environment_adapter/server.py` & `metahuman/packages/core/src/nodes/environment/fast-body-event.node.ts`
- **Owner:** Body-event forwarding and MetaHuman OS spoken stall notification (`service` / `core engine` layers).
- **Summary:** Filters `servo_stall` events to terminal releases (`outputs_released: true`), aborts waiting `requestMotion` / `move` actions, and invokes `fast-body-event-mode.json` to speak a brief notification.
- **Boundary issues:** Matches the target separation (notification only, zero motion commands dispatched from `fast-body-event-mode.json`).
- **Technical debt:** Dead `correction_failed` field checks remain in `environment_adapter/server.py:1216`, `fast-body-event.node.ts:94`, `fast-body-event.spec.ts:120`, `BODY_CAPABILITIES.md:129`, and `MAINTAINED_SURFACE.md:263`, even though **zero** live producers of `correction_failed` exist anywhere in `Ainekio`.
- **Security/privacy notes:** Authenticated `/environment` bridge; fast-body-event remarks are intentionally excluded from persistent memory and training buffers.
- **Test gap:** `fast-body-event.spec.ts` still tests a synthetic `correction_failed: true` fixture instead of `outputs_released: true` alone.
- **Recommended action:** Remove dead `correction_failed` pass-throughs when cleaning up legacy recalculation fields; keep `outputs_released: true` forwarding intact.

### 7. Canonical Documentation (`metahuman/docs/robot/SYSTEM_ARCHITECTURE.md`, `BODY_CAPABILITIES.md`, `ROBOT_BIBLE.md`, & `Ainekio/experiments/freestyle/README.md`)
- **Owner:** Architecture and capability contracts (`doc` layer).
- **Summary:** Defines robot intent, process/ownership boundaries, and motion/event contracts for engineers and coding agents.
- **Boundary issues (Stale / Contradictory Claims):**
  1. `SYSTEM_ARCHITECTURE.md:212–242` (Body Control diagram) omits `NeuralPose` (`experiments/freestyle/neural_pose/`), and line `494` falsely states *"Freestyle owns description-based motion, startup/wake and **stall correction requests**."*
  2. `BODY_CAPABILITIES.md:70–76` correctly states *"without recursive LLM stall-recovery loops"*, **but** describes `NeuralPose` as a hardcoded rule (*"`>= 10°` at `< 6°/s` for `0.28 s` -> recoils by `2°` and appends a `0.85 s` transition back to Stand"*) rather than a trained 50 Hz closed-loop neural policy with continuous sensorimotor plasticity (stepping, CoM tripod shifting, slip/snag recovery, and gesture compliance).
  3. `Ainekio/experiments/freestyle/README.md:3, 49–65` is pre-`NeuralPose` and still instructs agents that Freestyle compiles `motion_plan_v2` trajectories and runs event-triggered LLM recovery (`recover_events`, `library_recovery.py`).
  4. Neither `metahuman/AGENTS.md` nor `ROBOT_BIBLE.md` states the explicit 3-part invariant that prevents future agents from adding runtime hacks or resurrecting LLM replanning.
- **Recommended action:** Update `SYSTEM_ARCHITECTURE.md`, `BODY_CAPABILITIES.md`, and `experiments/freestyle/README.md` at their owning sections so all three documents state one unambiguous contract:
  - **Freestyle LoRA (`8794`):** One-shot semantic choreography generator (`request` → compact program). Never called on body events or stalls.
  - **NeuralPose (`neural_pose/`):** Sole 50 Hz closed-loop posture/gesture execution owner (`walk_nominal_v1`), responsible for fluid adaptation across bad starting angles, carpet binds, slippery floors, and external disturbances. Fix movement failures in `NeuralPose` training/kinematics, never via host-side clamps or LLM replanning loops.
  - **Hardware Thermal Cutoff (`P4 jam_enabled`):** Separate last-ditch hardware fuse (`outputs_released: true`) for genuine mechanical binds/failures, routed strictly to `fast-body-event-mode.json` for user notification.
