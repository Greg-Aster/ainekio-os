# V2 Servo Jam Diagnosis Guide

Step-by-step troubleshooting procedure for repeated or "phantom" servo jam reports (where no external physical obstacle is visible) on the V2 twelve-servo quadruped (**`v2-12servo` / Kanzagroth**).

For physical specifications, CAD geometry, and full wiring diagrams, see [`../Ainekio/docs/v2-12servo/SPECIFICATIONS.md`](../../../Ainekio/docs/v2-12servo/SPECIFICATIONS.md) and [`../Ainekio/docs/v2-12servo/ASSEMBLY_GUIDE.md`](../../../Ainekio/docs/v2-12servo/ASSEMBLY_GUIDE.md). For runtime motion and body-event architecture, see [Body Capabilities](BODY_CAPABILITIES.md#motion-and-posture).

---

## 1. How Firmware Detects a Jam (Why "Invisible" Jams Happen)

V2 does **not** use motor-current sensing or limit switches to detect a jam. Instead, ESP32-P4 firmware evaluates 50 Hz 4th-wire potentiometer readings multiplexed through the `CD74HC4067` (`ADC2_CH0` / `GPIO49`) in two independent stages:

1. **No-Progress Jam Report (`ainekio_p4_feedback_stalled`):**
   - Active when `enabled`, `jam_enabled`, and `no_progress_ms > 0` are configured and all 12 joints have valid 3-point (`500 / 1650 / 2800 µs`) ADC curves.
   - **Important diagnostic clue:** Clipped ADC readings (`raw == 0` or `4095`) and readings outside the joint's calibrated `[point[0], point[2]]` ADC span (`below_calibration` / `above_calibration`) are **excluded** from jam checks. If a jam registers, the multiplexer channel is returning an **unclipped, in-range voltage** that disagrees with the commanded PWM target.
   - Whenever `|command_us - measured_us| > max(tolerance_us, 80 µs)` (`~7.2°` minimum deadband at `11.1111 µs/°`), firmware expects the joint either to slew toward the target at **`>= 80 µs/s`** or to advance at least **`progress_us`** (default `5 µs`) within **`no_progress_ms`** (default **`1000 ms`**).
   - If no progress occurs within that window, firmware flags the joint in `stalled_joints` (`Last reported jam` in Body Control) while retaining powered hold (`jam_policy: "recovery_first"`).
2. **Independent `I²t` Thermal Cutoff (`ainekio_p4_feedback_thermal_step`):**
   - If an energized joint sustains locked-rotor error outside the `6.5°` zero-heat deadband without slewing toward target for **`~9–11 s`**, P4 trips the thermal fuse, cuts PWM (`outputs_released: true`), aborts the active motion, and emits a `servo_stall` `body_event` to `Environment Mode`.

Because `command_us` drives the MG90S's internal analog comparator while `measured_us` is computed independently on the ESP32-P4 from the 4th-wire ADC curve, a jam without an external obstruction always comes from one of four root causes:
- **A. 4th-wire curve drift or ground offset** (the servo physically reached its setpoint and stopped, so `velocity = 0`, while the P4's saved 3-point ADC curve miscalculates `measured_us` by `> 80 µs`).
- **B. Multiplexer channel mismatch, swapped plug, or wiring fault** (watching the wrong wiper or an aliased mux channel).
- **C. Internal closed 4-bar linkage fight or bearing pinch** (Carrier and Crank servos fighting each other across the `31.0 mm` connecting rod, or a missing bearing shim).
- **D. Under-load gravity sag or `5.0 V` rail drop** (steady-state droop `> 7.2°` under body weight).

---

## 2. Quick Hardware Lookup (`Mux = PCA + 4`)

> **Trap Warning — Legacy CAD Tags Reverse Front and Rear:** Left and right are always the robot's own sides looking forward out of the LCD face (`+X` forward, `+Y` left, `+Z` up), but legacy CAD object prefixes swap front and rear (`FR` = **Physical Rear Right**, `RR` = **Physical Front Right**). Always trace physical wires using the table below.

| Physical Leg | Legacy CAD Tag | Joint Role | Joint ID | PCA9685 Socket | CD74HC4067 Input | Mux `S3..S0` (`GPIO30..27`) | Carrier / Crank `Invert` | Rearward Home Pulse (`Angle`) |
| --- | :---: | --- | :---: | :---: | :---: | :---: | :---: | --- |
| **Rear Left** | `FL` | Shoulder | `0` | `0` | **`C4`** | `0100` | *(per mount)* | `~1650 µs` (`0.00°`) |
| **Rear Left** | `FL` | Carrier (`28 mm`) | `1` | `1` | **`C5`** | `0101` | **On (`true`)** | **`2800 µs`** (`-30.87°`) |
| **Rear Left** | `FL` | Crank (`16 mm`) | `2` | `2` | **`C6`** | `0110` | **On (`true`)** | **`2800 µs`** (`-130.00°`) |
| **Rear Right** | `FR` | Shoulder | `3` | `3` | **`C7`** | `0111` | *(per mount)* | `~1650 µs` (`0.00°`) |
| **Rear Right** | `FR` | Carrier (`28 mm`) | `4` | `4` | **`C8`** | `1000` | **Off (`false`)** | **`500 µs`** (`-30.87°`) |
| **Rear Right** | `FR` | Crank (`16 mm`) | `5` | `5` | **`C9`** | `1001` | **Off (`false`)** | **`500 µs`** (`-130.00°`) |
| **Front Left** | `RL` | Shoulder | `6` | `6` | **`C10`** | `1010` | *(per mount)* | `~1650 µs` (`0.00°`) |
| **Front Left** | `RL` | Carrier (`28 mm`) | `7` | `7` | **`C11`** | `1011` | **On (`true`)** | **`2800 µs`** (`-30.87°`) |
| **Front Left** | `RL` | Crank (`16 mm`) | `8` | `8` | **`C12`** | `1100` | **On (`true`)** | **`2800 µs`** (`-130.00°`) |
| **Front Right** | `RR` | Shoulder | `9` | `9` | **`C13`** | `1101` | *(per mount)* | `~1650 µs` (`0.00°`) |
| **Front Right** | `RR` | Carrier (`28 mm`) | `10` | `10` | **`C14`** | `1110` | **Off (`false`)** | **`500 µs`** (`-30.87°`) |
| **Front Right** | `RR` | Crank (`16 mm`) | `11` | `11` | **`C15`** | `1111` | **Off (`false`)** | **`500 µs`** (`-130.00°`) |

### Electrical Safety Rules Before Touching Connectors
- **Unplug battery and USB-C** before moving any servo plug or multiplexer lead.
- **Power sequencing:** Always power the `3.3 V` ESP32-P4 / mux logic rail **before or simultaneously with** the `5.0 V` Mini560 servo rail, and switch off the `5.0 V` servo rail **first** on shutdown so energized `0–3.3 V` wipers never back-feed an unpowered `CD74HC4067`.

---

## 3. Step 1 — Live Telemetry Split Test (Feet Suspended vs. Floor)

Do **not** disassemble the leg first. Place the robot on its **Training Stand** (all four feet suspended free of the table), open **Body Control (`http://127.0.0.1:8791`) → `Maintenance → Servo feedback`**, and inspect the row for the stalling joint while commanding **`Stand`** (`0.00°, -5.46°, -62.08°`):

| What You Observe in `Maintenance → Servo feedback` (Feet Suspended) | Diagnosis | Go To |
| --- | --- | --- |
| **`|Error µs| > 80 µs` in mid-air, AND the servo is silent/cool (physically finished moving)** | Saved 3-point ADC curve no longer matches the servo's actual equilibrium wiper voltage, or ground offset shifted `measured_us`. | **Step 2** (check `spread`/ground), then **Step 5** |
| **`Raw ADC` does not change when the joint moves, OR changes when a *different* joint moves** | Swapped 4th-wire lead, wrong `Joint → C` channel assignment, legacy CAD `FR`/`RR` swap, or mux address line fault. | **Step 2** |
| **`|Error µs| > 80 µs` in mid-air, AND the servo hums, buzzes, or warms up** | Mechanical fight inside the closed 4-bar linkage (`Carrier` vs. `Crank`) or pinched `683ZZ` bearing. | **Step 3** |
| **`|Error µs|` settles `< 30 µs` in mid-air, and ONLY exceeds `80 µs` when standing/walking on the floor** | Gravity/torque droop under body weight, side-load bearing drag, weak MG90S gear/motor, or `5.0 V` contact drop. | **Step 4** |

---

## 4. Step 2 — Electrical, Multiplexer & Wiper Signal Checks

1. **Verify `Joint → Mux Channel` assignment:**
   - Confirm every joint `J` (`0..11`) is mapped to `C(J + 4)` (`C4..C15`). Blank NVS defaults to `C0..C11`; if reset, click **`Map J0–J11 → C4–C15`** in Body Control rather than moving wires.
2. **Single-joint channel isolation check:**
   - In **Joint Calibration**, nudge only the suspect joint by `±100 µs`, then nudge its neighbor on the same leg (e.g., for Rear Right Carrier `Joint 4` / `C8`, also test Rear Right Crank `Joint 5` / `C9`, Rear Right Shoulder `Joint 3` / `C7`, and Front Right Carrier `Joint 10` / `C14`).
   - Confirm **only** the expected `C` channel changes.
   - *Address-bit clue:* `C8` (`1000` binary) is the first channel that drives **`S3` (`GPIO30`, P4 header `L5`)** HIGH. If `C8..C15` mirror `C0..C7` or read garbage simultaneously, inspect `S3` (`GPIO30`); if only one channel misbehaves, inspect that single `C` pin and wiper wire.
3. **Check ADC `spread` and Common Ground Star:**
   - Firmware discards the first conversion after switching mux channels and records the min-to-max `spread` across 4 consecutive ADC reads.
   - Healthy stationary `spread` is small (typically single-digit to low-double-digit ADC counts). Large or erratic `spread` points to:
     - A cold solder joint where the `28–30 AWG` 4th wire meets the MG90S center potentiometer wiper lug, or pinched insulation under the servo bottom cap.
     - Missing local **`EN → GND`** jumper on the `CD74HC4067` breakout.
     - Poor continuity on the **common ground star** (`BMS P−`, `Mini560 OUT−`, `PCA9685 GND`, `ESP32-P4 GND`, and `CD74HC4067 GND` must measure `0 Ω` with power off). Even a `50–100 mV` ground offset under servo current shifts `measured_us` by `50–100+ µs` (`~3 mV/°` on a `0.3–3.2 V` wiper span).

---

## 5. Step 3 — Closed 4-Bar Linkage Isolation (1-Screw Test)

On each Study A leg (`28.0 mm` carrier `Part_023`, `16.0 mm` crank `Part_009`, `31.0 mm` rod `Part_026`, `37.0 / 55.0 mm` pickup/lower leg `Part_027`), the **Carrier** and **Crank** servos are locked together in a closed kinematic loop. If either horn is off by **one spline tooth (`17.14°`)** or **half a tooth (`8.57°`)**, or if one joint's `home_us` / `Invert` setting drifted, the two servos physically fight each other through `Part_026` with zero visible outside obstruction.

1. **Open the 4-bar loop (1 screw):**
   - Remove only the single `M3 × 6 mm` **rod-output screw** (`Part_026 ↔ Part_027`) on the affected leg (keep the `0.2 mm` outer washer and `0.1 mm` inner-race shim together).
   - Carrier (`Part_023`) and Crank (`Part_009`) can now rotate freely without coupling.
2. **Re-test the suspect joint unloaded in Body Control:**
   - Command `500 → 1650 → 2800 µs` on the suspect joint.
   - If `|Error µs|` immediately drops near `0 µs` with `Part_026` unbolted, the servo and its 4th-wire feedback are healthy—the jam was caused by **4-bar kinematic fighting or bearing pinch**. Proceed to sub-steps 3 and 4 below.
3. **Inspect all three `683ZZ` (`3 × 7 × 3 mm`) linkage bearings by hand:**
   - Spin the **Main Knee** (`Part_027 ↔ Part_023`), **Rod Input** (`Part_026 ↔ Part_009`), and **Rod Output** (`Part_026 ↔ Part_027`) pivots by hand.
   - Confirm every pivot has its **`0.1 mm` inner-race shim** against the printed boss, its **`0.2 mm` washer** under the `M3 × 6 mm` screw head, and—at the main knee—the **`2.15 mm` `Part_023 - knee spacer`**. Without the inner-race shim, tightening the `M3` screw clamps the outer bearing race against the PLA/PETG boss and binds under load.
   - Verify printed link center-to-center distances match **Study A (`28 / 16 / 37 / 31 / 55 mm`)** rather than legacy object-name strings (`35 / 20 / 28 / 38 mm`).
4. **Verify Rearward Home horn indexing (`-30.87°` Carrier / `-130.00°` Crank):**
   - With `Part_026` still unbolted:
     - **Left legs (`Joints 1, 2` and `7, 8`):** Verify `Invert = On` (`true`) and command **`2800 µs`**.
     - **Right legs (`Joints 4, 5` and `10, 11`):** Verify `Invert = Off` (`false`) and command **`500 µs`**.
   - **Carrier (`Part_023`, `28.0 mm`):** Must point **straight horizontally aft (`-X`)** (`-30.87°` model / `0.8°` below horizontal). If off by `~8–9°`, remove `Part_023` and flip its symmetric 2-way horn (`Horn_023`) `180°` on the 21-tooth MG90S spline to shift engagement by **half a tooth (`8.57°`)**.
   - **Crank (`Part_009`, `16.0 mm`):** Must point forward and slightly up (`+12.38°` above `+X`, `-130.00°` model), **barely clearing (`~0.2 mm`) the top bevel of `Part_023`'s snout**. If seated one tooth too low, `Part_009` bottoms out against `Part_023`'s snout (`-131.0°` hard mesh contact) and stalls the carrier/crank pair.
   - Re-bolt `Part_026 ↔ Part_027`. At the Rearward Home pulse (`2800 µs` Left / `500 µs` Right), the **`55 mm` lower leg / shin must hang straight vertical (`~2°` from plumb)**.

---

## 6. Step 4 — Under-Load Torque Droop & `5.0 V` Servo Rail Checks

If the joint tracks cleanly (`|Error µs| < 30 µs`) on the Training Stand with `Part_026` bolted, and only stalls when bearing weight on the floor:

1. **Compare symmetric Left vs. Right `Error µs` on flat ground:**
   - The rear legs support a higher share of V2's `650 g` mass (`2S1P INR21700` battery cradle + two-tier `Rear power carrier`). Place the robot in `Stand` on a flat surface and compare Rear Left Carrier (`Joint 1` / `C5`) against Rear Right Carrier (`Joint 4` / `C8`).
   - If one carrier droops `> 80 µs` (`> 7.2°`) while its mirror holds `< 40 µs`, that MG90S likely has worn motor brushes, a cracked/stripped internal gear tooth that slips only under torque, or a high-resistance connector pin.
2. **Check `5.0 V` Mini560 rail & PCA9685 header pins under load:**
   - Measure voltage directly at the `PCA9685 V+` and `GND` pins while standing (`5.0 V` nominal from the `Mini560 5 V / 5 A` buck).
   - Inspect the 3-pin servo plug (`PWM / V+ / GND`) on the stalling PCA9685 channel for a backed-out or oxidized female DuPont crimp causing localized voltage drop when that motor draws stall/hold current.

---

## 7. Step 5 — Re-Commissioning After Any Servo Swap or Re-Index

> **Critical:** Every 3-point (`500 / 1650 / 2800 µs`) ADC curve in `p4_feedback` characterizes one specific physical MG90S potentiometer. If you replace a servo or swap two servos between sockets, you **must** re-capture the 3-point feedback curve before re-enabling Stand verification or jam detection.

1. **Full-Range 3-Point Feedback Capture (`[400, 1650, 2900] µs` / Unloaded `[500, 1650, 2800] µs`):**
   - Automated `Calibrate servos` (`auto_calibration.py`) projects the measured linear potentiometer slope from its closed-4-bar sweep across **`[400, 1650, 2900] µs`** (clamped within unclipped 12-bit ADC `1..4094`) so full servo travel stays inside `[point[0], point[2]]`.
   - If capturing manually in `Maintenance → Servo feedback`, place the robot on the Training Stand with **`Part_026` output unbolted** (or horn removed so the shaft cannot hit a linkage limit), command **`500 µs`** (**Low**), **`1650 µs`** (**Middle**), and **`2800 µs`** (**High**), and confirm `Raw ADC` is strictly monotonic and stays well away from `0` and `4095`.
2. **Re-Capture Home (`Joint Calibration`):**
   - Re-seat horns if removed, re-bolt `Part_026 ↔ Part_027` (`0.1 mm` shim + `0.2 mm` washer), place the leg in the **Rearward Assembly Pose** (`-30.87°` carrier horizontal aft, `-130.00°` crank kissing/clearing carrier snout, shin plumb vertical) with outputs detached.
   - Click **Capture Home** on the affected Carrier and Crank joints so `home_us` matches the fresh `measured_us` curve, then click **Apply & save to robot**.
3. **Final Verification:**
   - On the Training Stand, command **`Stand`** and confirm all 12 joints settle with `|Error µs| < 30 µs` and zero `Last reported jam` alerts.
   - Place the robot on the floor, command **`Stand`** and a short walk step, and confirm `stalled_joints` remains clear under load.
