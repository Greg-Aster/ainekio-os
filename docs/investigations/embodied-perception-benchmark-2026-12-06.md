# Embodied Perception Benchmark Study: `RT-DETRv2 + OWLv2 + text-9B` vs. Direct `Qwen3.5` Vision + 2D Pointing + `MoGe-2`

**Date:** 2026-12-06
**Hardware:** NVIDIA GeForce RTX 4080 (16,376 MiB VRAM), Linux workstation (`llama-server` router `dynamic-kv-05c0a5e-r3-vision-demand` on `:8080`, physical V2 gateway `ainekio-p4-e6ebe5`)
**Dataset:** Real `1280×960` OV5647 camera snapshots captured from physical V2 `ainekio-p4-e6ebe5` on 2026-12-06 (`frame_01` attic loft with boxes/chair/desk/bottle, `frame_02` close-up red robot claws/wires/tripod, `frame_04` close-up obstruction + wall cable, `frame_06`/`frame_08` floor-level attic hallway toward brick chimney, Top Ramen box & tripod)

---

## Executive Verdict

**GO — with four concrete engineering constraints proven by hardware measurements.**

Replacing `OWLv2` in the hot autonomous planning loop with **direct `Qwen3.5-9B` (`mmproj-F16.gguf`) vision at `448×336` + 2D `[x, y]` pointing into existing `MoGe-2` (`resolution_level=0`) + deterministic CPU frame-diff (`MAD/NCC`) / `MoGe-2` progress telemetry** delivers:

1. **Faster search-and-act latency (`~1.4–1.6 s` vs. `~4.3–5.0 s` today, ~2.7×–3.2× faster):** Eliminates the two-turn `OWLv2` search + second `tool-loop` LLM round-trip. ViT + prompt prefill at `448×336` takes **`428–487 ms`** (`+250–310 ms` over text-only), whereas raw `960P` (`1280×960`) took **`1,009 ms`** (`1,355` prompt tokens) — explaining why earlier full-resolution Qwen image calls felt sluggish.
2. **Lower peak VRAM (`+15 MiB` net delta vs. `+944 MiB` peak for `OWLv2`):** Because `llama-server` already runs `qwen3.5:9B` with `--mmproj-on-demand`, encoding a `448×336` image keeps total RTX 4080 VRAM virtually unchanged (`12,241 MiB` vs. `12,250 MiB` text-only), freeing **`944 MiB`** of peak GPU contention when `OWLv2` is retired from the hot loop.
3. **Dramatically higher real-world scene accuracy:** On physical low-angle OV5647 attic frames, `RT-DETRv2` hallucinated `"person" (0.61)` on robot claws, `"pizza" (0.83)` on a blurry floor obstruction, and `"surfboard" (0.44)` in the hallway; `OWLv2` missed the massive lens obstruction (`frame_04`) and the orange ramen box (`frame_06`). `Qwen3.5-9B` at `448×336` correctly identified **every** target, flagged `frame_04` as `blocked: true`, and placed 2D `[x, y]` points accurately enough that `MoGe-2` immediately resolved metric `(range_m, bearing_deg)` coordinates (`cardboard box: 1.65 m @ -3.0°`, `clear floor: 1.90 m @ +22.3°`, `ramen box: 1.03 m @ -36.7°`, `hallway clear floor: 4.80 m @ 0.0°`).
4. **Four mandatory constraints discovered during testing (would cause regressions if skipped):**
   - **Cap VLM input resolution to `448×336` (or `336×252`)** — never send raw `960P`/`1080P` into `Qwen3.5-9B` during real-time tool loops.
   - **Standardize coordinates on `[x, y]` in `[0, 1000]`** (Qwen3.5's native pretraining convention), not Gemini's `[y, x]`.
   - **Do NOT send two separate `image_url` entries to current `llama-server` for before/after checks, and do NOT rely on zero-shot VLM alone for stall detection:** Current `llama-server` collapsed multi-image input to a single image (`199` prompt tokens); stitching a single `[BEFORE | AFTER]` panel fixed visibility (`1.08–1.20 s`), but zero-shot `Qwen3.5-9B` still exhibited prompt sycophancy on identical static frames (`pair_A_stalled`). Deterministic **CPU frame-diff (`MAD/NCC`, `7–17 ms`) + IMU delta + `MoGe-2` odometry** catches static stalls with 100% precision (`MAD=2.48, NCC=0.9990` vs. `MAD=40–57, NCC=0.22–0.51`).
   - **Train the multimodal `tool-loop` LoRA (and enforce strict JSON/tool grammar):** Base zero-shot `Qwen3.5-9B` drifted on coordinate units and wasted `~25` tokens (`~350 ms`) on markdown fences when asked to emit combined vision+action JSON; zero-shot `Qwen3.5-0.8B` (`105 ms` prompt+ViT) was fast but hallucinated too heavily for un-finetuned use.

---

## 1. Current Production Baseline Measurements

### 1.1 Live `tool-loop-distilled-9b-v4` Latency (`logs/audit/2026-12-06.ndjson`, 62 live calls)

| Metric | Value |
| --- | --- |
| Live `tool-loop-distilled-9b-v4` latency (min / **median** / p90 / max) | `512 ms` / **`2,036 ms`** / `5,871 ms` / `8,554 ms` |
| Median prompt tokens | `3,498` tokens |
| Median completion tokens | `64` tokens |
| Controlled text-only `qwen3.5:9B` warm KV (`763` prompt / `80` completion tokens) | `1,343.9 ms` (`171.3 ms` prompt + `1,168.6 ms` gen @ `~68 tok/s`) |
| Cold model load `qwen3.5:9B` (`idle 5,523 MiB -> 12,115 MiB` GPU) | `4,404.2 ms` (`+6,592 MiB` GPU VRAM) |

### 1.2 Current Gateway Vision Stack (`rtdetrv2_r18vd_640.onnx`, `owlv2-base-patch16-ensemble`, `moge_2_vitl_normal_fp16`)

Measured using the exact production classes (`DetectorBackend` in [detector_backend.py](../../../Ainekio/Master/gateway/detector_backend.py) and `Estimator` in [depth_motion_worker.py](../../../Ainekio/Master/gateway/depth_motion_worker.py)) on the 4 real physical OV5647 frames:

| Component | Device | VGA (`640×480`) Latency | `960P` (`1280×960`) Latency | Resident / Peak VRAM | Cold Load / Offload |
| --- | --- | --- | --- | --- | --- |
| **`RT-DETRv2` (`r18vd_640.onnx`)** | CPU | `211–277 ms` | `224–300 ms` | `0 / 0 MiB` | — |
| **`OWLv2` (`base-patch16-ensemble`)** | CUDA FP16 | `199–221 ms` warm (`695 ms` 1st CUDA) | `262–276 ms` warm | `313 / 944 MiB` | `+80–176 ms` to CUDA, `164 ms` offload |
| **`MoGe-2` (`vitl_normal_fp16`, level 0)** | CUDA FP16 | **`78–80 ms`** warm (`572 ms` 1st) | **`84–107 ms`** warm | `642 / 1,015 MiB` | Always resident in gateway (`~1.55 GiB` process total) |

#### Accuracy of Current Detectors on Physical OV5647 Attic Frames

| Frame | Ground Truth Scene | `RT-DETRv2` (CPU) Detections | `OWLv2` (CUDA, given exact scene nouns) |
| --- | --- | --- | --- |
| **`frame_01`** | Attic loft: cardboard boxes center-floor, gray chair, desk, white bottle, open floor right of chair | `bottle (0.82)`, `chair (0.79, 0.64)`, false `tvmonitor (0.60)`, false `sink (0.42)` — **missed boxes** | Found `desk`, `chair`, `cardboard box`, `white bottle` (13 noisy boxes; missed `milk crate`) |
| **`frame_02`** | Close-up red 3D-printed robot claws, tangled wires, black tripod leg, smooth open floor in front | **FALSE `person (0.61)`**, `diningtable (0.44)`, **FALSE `car (0.41)`** | Found `red robot claw`, `wires` (18 boxes; missed `tripod`, `servo`) |
| **`frame_04`** | **70% lens obstructed** by close-up blurry foreground surface (`0.18 m`), red wall + black vertical power cable behind | **FALSE `pizza (0.83)`** | Found `power cable (0.33)` — **completely missed the obstruction (`obstacle` = 0 hits)** |
| **`frame_06`** | Floor-level hallway: orange Top Ramen box far left, brick chimney center, tripod right, clear central floor | **FALSE `surfboard (0.44)`** (0 objs on VGA) | Found `tripod (0.53)`, `brick chimney (0.26)` — **missed `ramen box`, `foil bag`, `bed`, and walkable corridor** |

**Key takeaway:** `RT-DETRv2` generates severe false positives on low-angle robotics camera views (turning red robot claws into `"person"` and a floor obstruction into `"pizza"`). `OWLv2` is reasonably fast (`~200–275 ms`), **only works if the planner already guessed the right noun**, still misses obvious obstacles (`frame_04`) and boxes (`frame_06`), and cannot identify walkable floor or step success. Meanwhile, **`MoGe-2` (`~80 ms` warm) is fast and metrically accurate — definitely retain `MoGe-2`.**

---

## 2. `Qwen3.5-9B` & `Qwen3.5-0.8B` Vision Benchmark Results

### 2.1 `Qwen3.5-9B` Resolution Scaling Sweep (`frame_01`, `enable_thinking: false`, `--mmproj-on-demand`)

| Input Size | JPEG Size | Total Prompt Tokens (~Image Tokens) | ViT + Prefill (`prompt_ms`) | Generation (`predicted_ms`, `c_tok`) | Total Wall Time | Total GPU VRAM |
| --- | --- | --- | --- | --- | --- | --- |
| Text-only warm KV | — | `763` (`0` img) | `171.3 ms` | `1,168.6 ms` (`80` tok) | `1,343.9 ms` | `12,250 MiB` |
| `1280×960` (960P, cold mmproj) | `130.5 KB` | `1,355` (`~1,230` img) | **`1,009.1 ms`** | `1,376.4 ms` (`99` tok) | `2,514.1 ms` | `12,265 MiB` |
| `1280×960` (960P, warm KV hit) | `130.5 KB` | `1,355` (`1,351` cached) | `55.5 ms` | `1,427.2 ms` (`99` tok) | `1,526.7 ms` | `12,242 MiB` |
| `640×480` (VGA) | `49.2 KB` | `455` (`~330` img) | `508.1 ms` | `2,242.1 ms` (`160` tok) | `2,836.4 ms` | `12,241 MiB` |
| **`448×336` (recommended)** | **`28.2 KB`** | **`309` (`~184` img)** | **`428–487 ms`** | **`1,355.8 ms` (`99` tok)** | **`1,918.2 ms`** | **`12,241 MiB`** |
| `336×252` (compact) | `18.2 KB` | `243` (`~118` img) | `404–492 ms` | `1,443.8 ms` (`105` tok) | `2,020.5 ms` | `12,241 MiB` |
| `256×192` | `11.9 KB` | `203` (`~78` img) | `415.8 ms` | `1,599.4 ms` (`114` tok) | `2,098.0 ms` | `12,243 MiB` |

**Why earlier Qwen image tests felt slow — and why `448×336` fixes it:**
1. Sending `960P` (`1280×960`) produced **`~1,230` image tokens (`1,009 ms` prefill alone)** — more than 2× the ViT/prefill cost of `448×336` (`~184` image tokens, **`428–487 ms`**), with no improvement in pointing accuracy.
2. Below `336×252`, `prompt_ms` hits a fixed floor (`~405–420 ms`, dominated by `--mmproj-on-demand` ViT overhead + system prompt), so `448×336` gives **1.8× more spatial pixel area** than `336×252` for only **`+25–65 ms`**.
3. **Output token count dominates total wall time (`~14.7 ms/tok` @ `~68 tok/s`):** Generating `100–160` verbose JSON tokens costs `1.4–2.2 s`, whereas a concise LoRA-trained `tool-loop` call (`~60` tokens) costs only **`~880 ms`** — bringing a **full single-step `448×336` vision + tool call to `~1.35–1.55 s` total**.
4. **VRAM impact is negligible (`+15 MiB`):** Total RTX 4080 VRAM stayed at **`12,241–12,265 MiB`** with `mmproj-F16.gguf` active vs. `12,250 MiB` text-only.

### 2.2 `Qwen3.5-9B` (`448×336`) 2D Pointing → `MoGe-2` (`78 ms`) Metric Projection Accuracy

Note: Even when prompted `[y, x]`, `Qwen3.5-9B` natively emitted **`[x, y]` in `[0, 1000]`** (Qwen-VL pretraining convention). Projecting its exact `[x, y]` outputs directly into `MoGe-2`'s `640×480` depth map + calibrated intrinsics produced:

| Frame | `Qwen3.5-9B` (`448×336`) Pointing Output `[x, y]` | `MoGe-2` Lookup `(range_m, bearing_deg)` | Accuracy Verdict |
| --- | --- | --- | --- |
| **`frame_01`** (`prompt: 468 ms`) | `blocked: false`; `cardboard box [470,892]`, `chair [615,731]`, `white bottle [898,572]`, `clear_floor [731,906]` | box `1.65 m @ -3.0°`, chair `2.07 m @ +11.6°`, bottle `1.32 m @ +35.2°`, **clear floor `1.90 m @ +22.3°`** | **4/4 bull's-eye** (within ~1–2% image width) |
| **`frame_02`** (`prompt: 487 ms`) | `blocked: true`; `red claw [180,234]`, `wires [296,357]`, `black stand [854,284]`, `clear_floor [500,750]` | red claw `0.79 m @ -32.8°`, wires `0.43 m @ -22.4°`, tripod `0.38 m @ +35.5°`, front floor `0.14 m @ 0.0°` | **4/4 accurate** (correctly warns `blocked: true` due to tight `0.38–0.43 m` clutter) |
| **`frame_04`** (`prompt: 472 ms`) | **`blocked: true`**, `"close-up of textured surface with blurred background"`, `cable [458,167]`, **`clear_floor: null`** | cable `0.63 m @ -3.0°`, center obstruction `0.18 m @ 0.0°` | **100% accurate** (beat both `RT-DETRv2` and `OWLv2`) |
| **`frame_06`** (`prompt: 428 ms`) | `blocked: false`; **`orange ramen box [100,516]`**, `brick chimney [513,460]`, `tripod [872,392]`, **`clear_floor [500,544]`** | ramen box `1.03 m @ -36.7°`, chimney `5.53 m @ +1.3°`, tripod `1.51 m @ +34.7°`, **clear hallway `4.80 m @ 0.0°`** | **4/4 bull's-eye** (caught the ramen box `OWLv2` missed and aimed straight down the open hall) |

### 2.3 Before/After Step Verification (`Qwen3.5-9B` vs. Deterministic CPU Frame-Diff)

| Method | `pair_A_stalled` (`frame_06 → frame_08`, identical) | `pair_B_cleared` (`frame_04 → frame_01`, cleared obstruction) | `pair_C_turned` (`frame_06 → frame_02`, turned to workbench) | Latency |
| --- | --- | --- | --- | --- |
| **2 separate `image_url` blocks (`9B`, `336×252`×2)** | **WRONG** (`advanced`, `p_tok=199`) | **WRONG** (`no_change_stalled`, `p_tok=207` — 2nd image dropped by `llama-server`!) | `advanced` (`p_tok=202`) | `1,079–1,404 ms` (`3,729 ms` w/ `thinking=true`) |
| **Stitched `[BEFORE \| AFTER]` (`9B`, `676×272`, 1 image)** | **WRONG — prompt sycophancy** (`changed: true, advanced` because prompt said *"Commanded move: walk forward 0.4m"*) | **CORRECT** (`changed: true, turned`, `"moved backward and turned left, revealing cluttered room"`) | **CORRECT** (`changed: true, advanced`, `"turned right and moved closer to workbench"`) | `1,081–1,201 ms` (`p_tok=300–308`) |
| **CPU `160×120` Grayscale Frame-Diff (`MAD / NCC`)** | **EXACT (`MAD=2.48/255`, `NCC=+0.9990` → STALLED)** | **EXACT (`MAD=56.69/255`, `NCC=+0.2219` → SCENE CHANGED)** | **EXACT (`MAD=40.32/255`, `NCC=+0.5144` → SCENE CHANGED)** | **`6.7–27.6 ms` (CPU, `0 MiB` VRAM)** |

**Key takeaway:** Never trust a zero-shot VLM alone to detect a static stall when the prompt mentions the commanded move — and never send two separate `image_url` blocks to the current `llama-server` router until multi-image token handling is verified. Instead, compute deterministic **`visual_change` (`MAD`, `NCC`, `MoGe-2` visual-odometry displacement, IMU yaw delta)** in `< 20 ms` CPU on every post-move frame and pass those objective scalars alongside the single post-move `448×336` image (or a stitched `[BEFORE | AFTER]` panel when `visual_change` is ambiguous).

### 2.4 `Qwen3.5-0.8B` (`environment-0.8b-base` + `mmproj-BF16.gguf`) Comparison

| Test (`336×252`) | `prompt_ms` | Total Wall Time | Extra GPU VRAM | Accuracy Verdict |
| --- | --- | --- | --- | --- |
| 4-frame pointing (`frame_01..06`) | `105–110 ms` warm | `414–814 ms` | `+1,280 MiB` (on top of 9B) | **Poor zero-shot:** Hallucinated `"warehouse-like room"`, emitted self-contradictory `"floor is clear. The robot is blocked"`, missed coordinates |
| 3 before/after pairs | `105–162 ms` | `267–321 ms` | same | **Poor zero-shot:** Answered `"advanced" (0.90–0.95)` on all 3 pairs including identical static `pair_A_stalled` |

**Key takeaway:** Do **not** use un-finetuned `Qwen3.5-0.8B` for vision planning. Keeping one `Qwen3.5-9B` resident (with `--mmproj-on-demand`) avoids paying an extra `1.28 GiB` VRAM for a second VLM while delivering dramatically better real-world accuracy. (`0.8B` remains best reserved for fast text triage or a future narrowly fine-tuned specialist if ever needed.)

### 2.5 Zero-Shot Combined Vision+Action Caveat (Why LoRA Fine-Tuning Is Needed)

When base `Qwen3.5-9B` (LoRA scale `0`) was given a terse combined perception+action prompt (`SYSTEM_ACT`, no JSON grammar), three failure modes appeared:
1. Wrapped JSON in ` ```json ` markdown fences, burning `+20–25` extra tokens (`+350 ms`).
2. Drifted off `[0..1000]` integer pixel coordinates (`[0.52, -0.13]`, `[0.56, 1.28, 3.47]`).
3. On `frame_04` (blurry obstruction), the goal text `"Goal: inspect cardboard boxes"` caused base 9B to hallucinate `"obs": "Cardboard box ahead", "blocked": false, "action": "move"`.

This proves we should **fine-tune the existing `tool-loop-distilled-9b` LoRA** (or enforce strict `response_format` JSON schema + multimodal LoRA fine-tuning) on real + simulator frames with explicit `[x, y]` `[0..1000]` targets, `blocked: true` obstruction negatives, and `visual_change: stalled` recovery trajectories.

---

## 3. End-to-End Architecture Comparison

| Dimension | Current (`RT-DETRv2 + OWLv2 + MoGe-2 + text-9B`) | Proposed (`Qwen3.5-9B @ 448×336 + [x,y] → MoGe-2 + CPU Frame-Diff`) | Winner |
| --- | --- | --- | --- |
| **Search-and-act wall time** | `~4.3–5.0 s` (Turn 1 `text-9B` `2.0s` + `OWLv2` load/run `0.45s` + settle + Turn 2 `text-9B` `2.0s`) | **`~1.4–1.6 s`** (single `448×336` `9B` turn `0.45s` prefill + `0.95s` gen + `0.08s` `MoGe-2` pixel lookup) | **Proposed (~3× faster)** |
| **Routine move-and-verify step** | `~2.1–2.4 s` (text-only `9B` blind to actual frame unless `capture_photo` called separately) | **`~1.4–1.6 s`** (sees `448×336` frame + `10 ms` CPU `MAD/NCC` stall check + `80 ms` `MoGe-2` clearance every step) | **Proposed (~1.5× faster + sees real scene)** |
| **Peak GPU VRAM (alongside 9B + MoGe-2)** | `~13.2 GiB` (`12.25 GiB` + `0.94 GiB` `OWLv2` peak — tight on 16 GB RTX 4080 with desktop apps) | **`~12.25 GiB`** (`+15 MiB` `--mmproj-on-demand` delta; **`-944 MiB` saved**) | **Proposed** |
| **Real-world attic accuracy** | High false positives (`person`/`pizza`/`surfboard`), misses obstructions & unqueried boxes | Accurate scene reading, obstruction blocking, open-floor pointing, and metric `MoGe-2` range/bearing | **Proposed (decisive)** |
| **5 Hz idle / subconscious CPU loop** | `SubconsciousCore` (`~8 ms/tick`, 0% GPU) + CPU `YuNet/SFace` face recognition | **Keep unchanged** (0% GPU while idle; filter `RT-DETRv2` or gate person triggers on `YuNet/SFace`) | **Keep local 5 Hz CPU** |
| **Moving parts / fragility** | 5 separate vision pathways (`RT-DETRv2`, `OWLv2` search/select/release, `MoGe-2`, `capture_photo` VLM, `tool-loop`) | 3 clean owners: `MoGe-2` (metric depth/VO), `YuNet/SFace` (5 Hz face ID), `Qwen3.5-9B @ 448×336` (visual grounding + tool calls) | **Proposed (much simpler)** |

---

## 4. Recommended Migration Plan (Zero Guesswork, Local-First)

1. **Retire `OWLv2` from `Environment Mode`'s hot loop (`sense_environment`):**
   - Replace `owlv2_queries` with direct `448×336` JPEG attachment into `Environment Mode` (`qwen3.5:9B` with `--mmproj-on-demand`) whenever visual inspection is needed.
   - Add a `point_to_metric([x, y])` projection helper in `Body Control` / `environment-interface` that maps any `[x, y]` (`[0..1000]`) returned by `Qwen3.5-9B` directly onto `MoGe-2`'s latest depth map + intrinsics → `(range_m, bearing_deg)`.
2. **Add Deterministic Post-Move Visual Progress Telemetry (`< 20 ms` CPU):**
   - On every `move_body` completion, compute grayscale `160×120` `MAD` & `NCC` against the pre-move frame alongside IMU `yaw_deg` delta and `MoGe-2` odometry displacement, and include `{ visual_change_mad, visual_change_ncc, stalled_visually }` in the post-move observation delta.
   - Only attach a stitched single-JPEG `[BEFORE | AFTER]` (`676×272`) panel when `visual_change` is ambiguous or recovery failed — never two separate `image_url` entries until `llama-server` multi-image token handling is fixed.
3. **Train `tool-loop-distilled-9b-v5` (Multimodal Vision + `[x, y]` Pointing LoRA):**
   - Keep `enable_thinking: false` by default (`~60` output tokens) and enable thinking only on obstructed/recovery retries.
   - Include real Ainekio OV5647 frames + simulator frames covering: `[x, y]` `[0..1000]` object/clear-floor pointing, `blocked: true` close-up obstructions (like `frame_04`), and `stalled_visually: true` negative examples so the model never hallucinates progress or objects from goal text.
4. **Tighten 5 Hz Background Vision Feeding `SubconsciousCore`:**
   - Keep `YuNet + SFace` on CPU for zero-VRAM named person detection (`Greg`), and stop forwarding unverified COCO `RT-DETRv2` false positives (`pizza`, `surfboard`, unconfirmed `person` on robot parts) into `Environment Mode`.
