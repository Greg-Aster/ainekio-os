# Known Issues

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

**Future idea.** In the yellow-duck retest, the camera frames were available
in the execution record. Conversation chat only showed the user's request.
Show a thumbnail with the robot's update when it refers to a camera
observation, and let the user open it at full size. Reuse the saved frame
associated with that observation so the person can see what the robot was
looking at when it made the claim.

Consider an optional detection box or depth overlay when the evidence belongs
to that exact frame. A search update could show the yellow object the robot
noticed and indicate whether it is a candidate or a confirmed match.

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
