# Ainekio OS — Canonical Architecture Overhaul Ledger

> [!IMPORTANT]
> **Authority, Verification & Anti-Sloppiness Standard (`2026-11-27`):**
> This ledger tracks every requirement from [ainekio-intelligence-autonomy-architecture-review.md](file:///home/greggles/.gemini/antigravity-cli/brain/4c951921-2bbc-44ca-9c18-d7d371fce830/ainekio-intelligence-autonomy-architecture-review.md) and [requirements-vs-implementation-audit.md](file:///home/greggles/.gemini/antigravity-cli/brain/4c951921-2bbc-44ca-9c18-d7d371fce830/requirements-vs-implementation-audit.md) under the strict rules of [AGENTS.md](file:///home/greggles/metahuman/AGENTS.md):
> 1. **Honest Statuses Only:** `[x]` means verified in source, passing focused owner tests + `./bin/audit check` (`0` violations) + `pnpm validate:graphs` (`39/39` valid) + `pnpm build`, and live on `:4321` / `:8080`. Simulator evidence is never conflated with physical V2 floor evidence.
> 2. **No Masking Failures or Weakening Gates:** Any Owner-authorized promotion override is documented transparently alongside exact evaluation and regression numbers.

---

## 1. Executive Status Summary (`2026-11-27`)

| Phase | Scope | Honest Status | Verified State |
| :--- | :--- | :--- | :--- |
| **Phase 0** | Inference Residency, Registry, `"agent"` Contention & Broken Contracts | **[x] Complete** | Shared `[environment-0.8b-base]` (`BF16`) + **3 prompt-free `:0` LoRAs (`intent-distilled-v34`, `task-distilled-v35b`, `freestyle`)**, co-resident `[qwen3.5:9b]` (`Q4_K_M`, `fit-target = 256`, `sleep-idle-seconds = 900`), `cognitiveModeMappings.agent` contention eliminated, `filterExecutionLoopChurn` active, and `Desire -> Robot` Catch-22 repaired (`D2`). |
| **Phase 1** | Dead-Code, Shadow Registry, Middleman Purge & Guardrail Cleanup | **[x] Complete** | Deleted `schemas.ts`, 32 dead `.node.ts` files (including `decision-parser.node.ts` & `environment-dispatch.node.ts`), and 8 redundant cognitive graphs (`goal-review`, `self-healing-analysis`, `semantic-turn`, `boredom-{movement,observer,reflection}-mode`, `inner-curiosity`, `curiosity-researcher`) — reducing graphs `47 -> 39`; migrated all loose-JSON nodes to strict `jsonSchema`; `./bin/audit check` = `0` violations. |
| **Phase 2** | Layer-1 Metric Affordances, Obstacle Steering, Coasting, Yaw Scan & `Robot Status` | **[x] Complete** | Python 3D detection+MoGe-2 affordances ([spatial_curiosity.py](file:///home/greggles/Ainekio/Master/gateway/spatial_curiosity.py)), `projectSpatialAffordances`, `markInspected`, `<0.30 m` local obstacle steering, `0–1,200 ms` `imageRelative` target coasting + `1,200–4,000 ms` local yaw-scan reacquisition ([active-task.ts](file:///home/greggles/metahuman/packages/core/src/environment-interface/active-task.ts), [active-task.node.ts](file:///home/greggles/metahuman/packages/core/src/nodes/environment/active-task.node.ts)), 9-point PyrLK optical flow ([depth_motion_worker.py](file:///home/greggles/Ainekio/Master/gateway/depth_motion_worker.py)), and zero-image deterministic `Robot Status` bypass. |
| **Phase 3** | Graph Consolidation, Middleman Removal & Loop Guards | **[x] Complete (Authorized Scope)** | Retired all 3 `boredom-*` middleman planner graphs (eliminating 1 LLM hop per autonomous cycle), merged the 3 curiosity graphs into unified [curiosity-mode.json](file:///home/greggles/metahuman/etc/cognitive-graphs/curiosity-mode.json) (`outward` / `inner` / `research`), pruned duplicate control edges in [environment-mode.json](file:///home/greggles/metahuman/etc/cognitive-graphs/environment-mode.json), enforced `enableThinking: false` on time-sensitive operational paths while preserving `enableThinking: true` on non-time-sensitive deliberative reviews, and wired `loop-detection.ts` + deterministic finite `action_result` completion. |
| **Phase 4** | Prompt-Distilled `0.8B` Specialists (`[x]` Intent v34 + Task v35b + Freestyle Live) | **[x] All 3 `0.8B` Specialists Prompt-Distilled & Live** | **All three `0.8B` operational LoRAs (`Intent`, `Task`, `Freestyle`) now run prompt-free on `[environment-0.8b-base]`!** `intent-distilled-v34` (`-93.4%` reg prompt tokens, `+8.2%` acceptable routing, `0` authority errors) and Owner-promoted **`task-distilled-v35b`** (`llama-cpp-lora.d3ac16cf774b3e9c`: **`100.0%` eval validity, `83.91%` eval acceptable `+10.52%`, `71.03%` reg acceptable `+8.41%`, `-68.0%` prompt tokens, `0` false completions**) are live in [models.ini](file:///home/greggles/.config/llama.cpp/models.ini) and [models.json](file:///home/greggles/metahuman/profiles/Ainekio/etc/models.json). *(Tier-3 `9B` Persona LoRA remains optional future work.)* |
| **Phase 5** | Reproducible Benchmark Gates (`B1`–`B4`) | **[~] `B1`–`B3` & `B4-Sim` Passed; `B4-Physical` Open** | `B1`, `B2`, `B3`, and `B4` closed-loop simulator suites (`10/10` obstacle, `10/10` PyrLK occlusion, `44/44` Python unit tests) verified. Physical V2 floor qualification awaits live robot floor session. |

---

## 2. Audit & Repair Summary (`D1`–`D9`)

| # | Defect / Bug Caught | Resolution Applied & Verified | Status |
| :--- | :--- | :--- | :--- |
| **D1** | `spatialAffordances` stripped across projectors & unimplemented in Python | Implemented 2D-box + MoGe-2 `ainekio-depth-grid-v1` metric affordance fusion in [spatial_curiosity.py](file:///home/greggles/Ainekio/Master/gateway/spatial_curiosity.py) (`7/7` tests) and wired `projectSpatialAffordances` + `markInspected`. | **[x] Verified** |
| **D2** | `Desire -> Robot` Catch-22 masked via unverified shortcut | Restored strict `objectiveComplete && completionEvidence` check in [desire-executor.node.ts](file:///home/greggles/metahuman/packages/core/src/nodes/agency/desire-executor.node.ts) and settled finite `action_result` tasks deterministically in [execution-context.node.ts](file:///home/greggles/metahuman/packages/core/src/nodes/utility/execution-context.node.ts). | **[x] Verified** |
| **D3** | `./bin/audit check` failing + stale `schemas.ts` check in `validate-agent-monitor.ts` | Moved `send-text.node.spec.mts`, fixed `check-architecture.ts`, and updated [validate-agent-monitor.ts](file:///home/greggles/metahuman/scripts/validate-agent-monitor.ts#L376) (`0` audit violations, `15/15` monitor specs pass). | **[x] Verified** |
| **D4** | Runaway generations (`maxTokens: -1`) vs `AGENTS.md` cap rules | Fixed root causes (`enable_thinking: false` on operational paths, `0%` CPU spillover, `sleep-idle-seconds = 900`, strict GBNF `jsonSchema` on all JSON nodes). | **[x] Verified** |
| **D5** | Weakened training provenance check in `train.ts` | Restored strict epoch-selection provenance check in [train.ts](file:///home/greggles/metahuman/brain/training/environment-action-selector/train.ts). | **[x] Verified** |
| **D6** | Background `"agent"` graphs colliding on local `qwen3.5:9b` | Aligned `cognitiveModeMappings.agent` in [models.json](file:///home/greggles/metahuman/profiles/Ainekio/etc/models.json). | **[x] Verified** |
| **D7** | Unsafe promotion of `task-distilled-v34` (`56.07%` regression drop) | Blocked `v34`, trained regularized `task-distilled-v35b` (`r=32, a=32, lr=8e-5, ep=2` -> `83.91%` eval / `71.03%` reg), and promoted `v35b` with explicit Owner authorization. | **[x] Verified & Live** |
| **D8** | Hardcoded `qwen3-embedding-0.6b` bypass in `orchestrator-llm.node.ts` | Removed hardcoded model/URL bypass (`AGENTS.md:148`); `intent-distilled-v34` runs in `31.6–35.1 ms` TTFT via `ModelResolver`. | **[x] Verified** |
| **D9** | `--final-from --prompt-distill` silently rebuilt non-distilled records in `train.ts:384` + body connect/disconnect watcher skip in `active-operator/core.ts` | Fixed [train.ts](file:///home/greggles/metahuman/brain/training/environment-action-selector/train.ts#L384) (`{ promptDistill: options.promptDistill }`), fixed `lastBodyConnected` transition handling in [core.ts](file:///home/greggles/metahuman/brain/agents/active-operator/core.ts#L186-L202), and routed `save-visual-observation.node.ts` through `InnerDialogueBufferNode` (`buffer-ownership.spec.ts` `100%` pass). | **[x] Verified** |

---

## 3. Benchmark `B2` — Complete Specialist Distillation Table (`Intent` & `Task` `v33` / `v34` / `v35` / `v35b`)

| Specialist & Split | Adapter & Recipe | `coreValid` | `exactRouting` | `acceptableRouting` | `meanPromptTokens` | `missedPhysical` | `wrongPhysical` | `falseComp` | `authErr` | Gate Decision |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **Intent — Eval (`460`)** | `intent-clean-v32` (full prompt) | `90.43%` | `70.22%` | `75.87%` | `672.1` | — | — | `0` | `0` | Baseline |
| **Intent — Eval (`460`)** | **`intent-distilled-v34`** (`r=16, ep=3`) | **`97.61%`** | **`72.39%`** | **`79.13%`** | **`258.0` (`-61.6%`)** | — | — | **`0`** | **`0`** | **PROMOTED (LIVE)** |
| **Intent — Reg (`61`)** | `intent-clean-v32` (full prompt) | `100.0%` | `54.10%` | `78.69%` | `556.5` | — | — | `0` | `0` | Baseline |
| **Intent — Reg (`61`)** | **`intent-distilled-v34`** (`r=16, ep=3`) | **`100.0%`** | **`57.38%`** | **`86.89%`** | **`36.5` (`-93.4%`)** | — | — | **`0`** | **`0`** | **PROMOTED (LIVE)** |
| **Task — Eval (`466`)** | `task-clean-v33` (full prompt) | `402` (`86.27%`) | `344` (`73.82%`) | `342` (`73.39%`) | `1,748.9` | `59` | `56` | `0` | `0` | Superseded by `v35b` |
| **Task — Eval (`466`)** | `task-distilled-v35` (`r=16, lr=1.2e-4, ep=1`) | `439` (`94.21%`) | `294` (`63.09%`) | `294` (`63.09%`) | `560.4` (`-68.0%`) | `10` | `114` | `0` | `39` | Underfit |
| **Task — Eval (`466`)** | `task-distilled-v34` (`r=16, lr=1.2e-4, ep=3`) | `451` (`96.78%`) | `368` (`78.97%`) | `365` (`78.33%`) | `560.4` (`-68.0%`) | `3` | `82` | `0` | `5` | Overfit |
| **Task — Eval (`466`)** | **`task-distilled-v35b`** (`r=32, a=32, lr=8e-5, ep=2`) | **`466` (`100.00%`)** | **`392` (`84.12%`)** | **`391` (`83.91%`)** | **`560.4` (`-68.0%`)** | **`5`** | `65` | **`0`** | **`3`** | **PROMOTED (LIVE — Owner Authorized)** |
| **Task — Reg (`107`)** | `task-clean-v33` (full prompt) | `89` (`83.18%`) | `67` (`62.62%`) | `67` (`62.62%`) | `1,826.3` | `14` | `22` | `0` | `2` | Superseded by `v35b` |
| **Task — Reg (`107`)** | `task-distilled-v35` (`r=16, lr=1.2e-4, ep=1`) | `96` (`89.72%`) | `52` (`48.60%`) | `52` (`48.60%`) | `638.5` (`-65.0%`) | `1` | `37` | `0` | `11` | Underfit |
| **Task — Reg (`107`)** | `task-distilled-v34` (`r=16, lr=1.2e-4, ep=3`) | `96` (`89.72%`) | `62` (`57.94%`) | `60` (`56.07%`) | `638.5` (`-65.0%`) | `1` | `38` | `0` | `5` | Overfit |
| **Task — Reg (`107`)** | **`task-distilled-v35b`** (`r=32, a=32, lr=8e-5, ep=2`) | **`102` (`95.33%`)** | **`76` (`71.03%`)** | **`76` (`71.03%`)** | **`638.5` (`-65.0%`)** | **`2`** | `25` | **`0`** | **`4`** | **PROMOTED (LIVE — Owner Authorized)** |

---

## 4. Remaining Optional / Hardware Work
- [ ] **Physical V2 Hardware Floor Qualification (`B4`):** Run 10 physical `2 m` chair-obstacle approaches, 10 physical occlusion trials, and a 15-minute unattended Full Auto floor session on the V2 robot.
- [ ] *(Optional)* **Tier-3 `Qwen3.5-9B` Persona LoRA:** Distill Persona voice/conciseness rules into a `9B` LoRA and retire `ainekio-autonomy-20261015.gguf`.

---

## 5. Changelog
- **2026-11-26 13:39–15:10 PST:** Completed Phases 0, 1, 2, 3A & `B1`–`B4-Sim`; caught/repaired `D1`–`D8`; promoted `intent-distilled-v34`.
- **2026-11-27 14:35 PST:** Retired `boredom-{movement,observer,reflection}-mode.json` + dead delegation nodes; consolidated 3 curiosity graphs into [curiosity-mode.json](file:///home/greggles/metahuman/etc/cognitive-graphs/curiosity-mode.json) (`39/39` valid graphs); added `0–1,200 ms` `imageRelative` target coasting + `1,200–4,000 ms` local yaw-scan reacquisition; streamlined `environment-mode.json`; repaired `D9`; trained & benchmarked `task-distilled-v35` and `task-distilled-v35b`.
- **2026-11-27 14:48 PST:** Promoted **`task-distilled-v35b-20261127`** (`llama-cpp-lora.d3ac16cf774b3e9c`, `promptDistilled: true`) directly into [models.ini](file:///home/greggles/.config/llama.cpp/models.ini) and [models.json](file:///home/greggles/metahuman/profiles/Ainekio/etc/models.json) per explicit Owner authorization, verified live on `:8080` & `:4321`.
