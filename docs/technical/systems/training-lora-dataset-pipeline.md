# Training, LoRA, and Dataset Pipeline

**Status:** Audited & hardened (`2026-12-02`)

This guide documents personalization and specialist model curation, dataset assembly, training launch and supervision, candidate review/promotion, owner-guarded HTTP/SSE APIs, and the zero-polling Training UI.

---

## 1. Architecture Overview

```text
Site Web UI (owner-only, zero polling)
  ├── LeftSidebar / CenterContent (AI Training & Environment Training gated on $isOwner)
  ├── Shared SSE Store (apps/site/src/lib/stores/training-stream.ts -> GET /api/training/stream)
  ├── TrainingMonitor, TrainingHistory, TrainingWizard (subscribe to training-stream; 0 setInterval)
  └── AutomaticTraining, EnvironmentTrainingMemory, TrainingDataControls (readJsonSafe + busy/abort guards)
  │
  ▼
Core Training, RunPod & Environment-Training APIs (fail-closed 401/403/423 + Cache-Control: no-store + audit)
  ├── training-access.ts          (shared owner/session/profile-lock guard + sanitized error mapper)
  ├── training-stream.ts          (GET /api/training/stream: debounced fs.watch + eventBus + 15s session/lock heartbeat)
  ├── training.ts / training-*.ts (config, data, launch, cancel, status, running, history, console-logs, logs, models, automation, dataset-stats)
  ├── runpod-config.ts / runpod-validate.ts (redacted preview, Bearer auth, redirect: 'error', body cancel, audit)
  └── environment-training.ts     (owner-only candidate listing & review with cross-profile execution isolation)
  │
  ▼
Core Training, Adapter, Curator & Bank Owners (packages/core/src/)
  ├── training-launch.ts          (allowlisted config/request validation, 0o600/0o700 staging, FD cleanup)
  ├── training-process.ts         (PID starttime/pgid/zombie verification, 0o600 lifecycle sidecars, bounded tail log reads)
  ├── training-config.ts / training-schema.ts / training-dataset.ts / training-automation.ts (storageClient AES-256 + 0o600 + locks)
  ├── adapters.ts / ollama-lora.ts (normalized approval gate, AbortSignal, createOllamaGgufModel SSRF/Modelfile hardening)
  ├── runpod-config.ts            (owner-only system env fallback, 0o600 storageClient persistence)
  ├── environment-training-bank.ts / environment-training-promotion.ts (storageClient export, modelMessages capture, llama-cpp latency gate)
  └── nodes/curator/* & nodes/environment/training-review.node.ts (explicit username, poison-pill isolation, lock propagation)
  │
  ▼
Brain Training Agents & Pipelines (brain/agents/, brain/training/)
  ├── curator & environment-training-curator (reject cross-user --username overrides vs MH_TRIGGER_USERNAME)
  ├── environment-training-trainer (owner-only, slim-triage-v1 support, consolidated llama-cpp.service promotion)
  ├── personalization/* (dataset-pipeline, full-cycle*, fine-tune-cycle, lora-trainer: AES-256 .enc at rest, 0o700 ephemeral staging, sanitized child env)
  └── environment-action-selector/* (train, evaluate-folds, export-merged*, generate-*, score-development, serve-promotion, Python scripts)
```

---

## 2. Core Training, Adapters, Datasets & Curator Owners

### Launch Validation, RunPod Credentials & Process Lifecycle
- **Owners:** [training-launch.ts](../../../packages/core/src/training-launch.ts), [training-process.ts](../../../packages/core/src/training-process.ts), [runpod-config.ts](../../../packages/core/src/runpod-config.ts)
- `validateTrainingLaunchConfig()` and `validateTrainingLaunchRequest()` reject unknown keys and prototype-pollution keys (`__proto__`, `constructor`, `prototype`), validate `base_model` and `base_model_revision` strictly (blocking leading `-`, `..`, control/newline chars, and arbitrary paths), validate `generationEvaluation` and `runpodConfig` bounds, and construct explicit allowlisted payloads in `buildTrainingEngineConfig()` and `admitTrainingJob()`.
- Staging (`0o600` `config.json` and `O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW` `0o600` logs inside `0o700` dirs; profile-owned work dir for encrypted profiles) completes before profile config mutation, and the parent closes `logStream` immediately after `spawn()` (and on error).
- `runpod-config.ts` restricts system environment key fallback (`isSystemEnvFallbackAllowed`) strictly to `role === 'owner'`. `admitTrainingJob()` never persists host env fallback keys into a profile's `etc/runpod.json` and omits `RUNPOD_API_KEY` from `buildTrainingEnvironmentOverrides()`.
- `trackTrainingProcess()` records Linux `/proc/<pid>/stat` `starttime`, and `isExpectedTrainingProcess()` / `stopTrainingProcesses()` verify `state !== 'Z'`, `pgrp === pid`, `starttime`, and script basename before signaling (refusing empty/blank `username` unless `{ allowAll: true }`).
- Terminal lifecycle receipts write atomically (`0o600`, `O_EXCL | O_NOFOLLOW`) to `<log>.lifecycle.json` sidecars under a lifecycle lock (authoritative over stdout markers; stale PIDs still release when logs are missing). `readTrainingHistory()` and `readTrainingLogForUser()` use bounded head/tail chunk reads (`<= 5000` lines / `2 MiB`), isolate malformed logs per file, verify `lstatSync`/`realpathSync` containment, enforce profile locks, and clamp operation progress to finite `0..100`.

### Adapter Review, Ollama GGUF & Environment Training Bank
- **Owners:** [adapters.ts](../../../packages/core/src/adapters.ts), [ollama-lora.ts](../../../packages/core/src/ollama-lora.ts), [environment-training-bank.ts](../../../packages/core/src/environment-training-bank.ts), [environment-training-promotion.ts](../../../packages/core/src/environment-training-promotion.ts)
- `assertTrainingModelApproved()` normalizes Ollama model names (`trim().toLowerCase()`, stripping registry and `library/` prefixes) so unapproved candidates cannot bypass review, and compares canonical `realpathSync` paths for `llama-cpp` LoRAs. Serving review calls propagate `AbortSignal`, hash lock names with SHA-256, and do not impose a hardcoded `512`-token truncation cap.
- `ollama-lora.ts` retains hardened `createOllamaGgufModel()` (`assertResolvedRemoteHostSafe`, profile lock check, strict Modelfile path validation, `0o700`/`0o600` temp Modelfile, `AbortSignal`). Legacy safetensors packaging functions (`discoverOllamaLoraAdapters`, `createOllamaLoraModel`, etc.) and `GET`/`PUT /api/ollama/loras` are retired.
- `environment-training-bank.ts` enforces `storageClient.status(username).available`, `!usingFallback`, `assertProfileMemoryAvailable(username)`, `realpathSync`/`lstatSync` containment, locked RMW mutations (`mode: 0o600`), and routes `exportReviewedEnvironmentTraining()` through `storageClient.writeSync`. `candidateFromNode()` prefers recorded `state.outputs.modelMessages`. Orphaned node `environment_training_output` (`training-output.{node,schema}.ts`) and `recordEnvironmentTrainingOutput` are removed.
- `compareEnvironmentSpecialistReports()` validates finite bounds, non-empty `providers`, `aggregate.total > 0`, and gates latency-only promotion strictly on measured `llama-cpp` serving latency (never Transformers batch proxies).

### Curator, Datasets, Config & Automation
- **Owners:** [nodes/curator/](../../../packages/core/src/nodes/curator/), [training-dataset.ts](../../../packages/core/src/training-dataset.ts), [training-schema.ts](../../../packages/core/src/training-schema.ts), [training-config.ts](../../../packages/core/src/training-config.ts), [training-automation.ts](../../../packages/core/src/training-automation.ts)
- `PersonaSummaryLoaderNode` resolves explicit `context.username || context.userId` and falls back to `loadPersonaCore(username)` when `activeFacet: 'inactive'`. `curated-store.ts` checks storage lock upfront without swallowing lock errors, enforces `realpathSync` containment, writes `0o600`, and uses `Object.hasOwn`. `source-assembler.ts` and `curator-llm.node.ts` isolate malformed/conflicting-mode pairs per item and validate Curator model roles.
- `training-schema.ts` validates `metadata.mode`, `metadata.sourceType`, and `metadata.curatedRecordIds`; `training-dataset.ts` checks profile lock and `realpathSync` containment on both `dataset-manifest.json` and `run.json`; `training-config.ts` serializes `updateProfileTrainingConfig` under a lock (`0o600`) and removes unused `profileTrainingConfigPath`/`ensureProfileTrainingConfig`; `training-automation.ts` includes `listUnconfirmedTrainingCleanup(username)` as a readiness blocker and uses consistent `cutoff` timestamps.

---

## 3. Brain Training Agents, Personalization & Specialist Pipelines

- **Agents ([brain/agents/curator/](../../../brain/agents/curator/), [environment-training-curator/](../../../brain/agents/environment-training-curator/), [environment-training-trainer/](../../../brain/agents/environment-training-trainer/)):**
  - All three reject cross-user `--username` overrides against `MH_TRIGGER_USERNAME` and validate username format; `environment-training-trainer` additionally requires `getUserByUsername(username)?.role === 'owner'`. Dead `AgentModule` adapter `curator/core.ts:run()` is removed (minimal barrel `index.ts` files preserve the 3-file `agent-contract` layout).
- **Personalization ([brain/training/personalization/](../../../brain/training/personalization/)):**
  - For AES-256 profiles, `dataset-pipeline.ts` and `full-cycle.ts` persist datasets and manifests encrypted at rest (`.enc`, `0o600` in `0o700` dirs) and materialize ephemeral plaintext inputs inside a `0o700` temp directory wiped in `finally`. `sanitizeSubprocessEnv` strips `RUNPOD_*`, `S3_*`, and `AWS_*` secrets when spawning `organizer`, `curator`, and local `train_unsloth.py`.
  - `full-cycle.ts` preserves saved `mode_filter` when `--mode` is omitted and validates `METAHUMAN_TRAINING_CONFIG_PATH` containment before reading. `lora-trainer.ts` uses `process.on` (removed in `finally`) so repeated signals cannot interrupt RunPod pod termination, bounds `budgetDuration` below 32-bit `setTimeout` overflow, and writes summaries atomically (`0o600`). Broken dead `companion-examples.ts` is removed.
- **Specialist & Tool-Loop ([brain/training/environment-action-selector/](../../../brain/training/environment-action-selector/)):**
  - `serve-promotion.ts` enforces strict loopback-only HTTP endpoints (SSRF guard), validates `nextPath` against control/whitespace/systemd-specifier injection, and manages consolidated `llama-cpp.service` (`models.ini` `lora-scaled` updates with rollback) instead of retired per-specialist units.
  - `train.ts`, `environment-training-trainer/core.ts`, and `score-development.ts` support `slim-triage-v1` validation and scoring (`triage-contract.ts`); `trainReviewedAdapter` stages private turns only in an ephemeral `0o700`/`0o600` profile temp dir cleaned in `finally`.
  - `train.ts`, `evaluate-folds.ts`, `export-merged.ts`, and `environment-training-trainer/core.ts` forward `SIGTERM`/`SIGINT` to Python CUDA children and await `'close'` so GPU services always restore in `finally`. `train.ts` validates numeric CLI hyperparameter bounds, tracks epoch overrides for chained `--reuse-settings-from`, and enforces `realpath` containment.
  - `export-merged.ts` / `export-merged-gguf.py` emit finite integer `num_ctx`, copy processor JSONs from cached `base_path`, and clean `temporary_bf16` in `finally`. `generate-training-data.ts` matches manifest digests under `--prompt-distill`.
  - `generate-tool-loop-trajectories.ts` removes `'Ainekio'` from `HUMAN_SPEAKERS` (regenerating `tool-loop-{development,evaluation}.jsonl` and `tool-loop.manifest.json` with 0 human rows attributed to `'Ainekio'`). `train_tool_loop.py`, `evaluate_tool_loop.py`, and `evaluate_qwen_checkpoint.py` enforce split/manifest/base-model verification, `local_files_only=offline`, direct tool-schema inspection, CPU CUDA guards, and empty-input guards.

---

## 4. Owner-Guarded HTTP/SSE APIs & Zero-Polling UI

- **Fail-closed APIs ([training-access.ts](../../../packages/core/src/api/handlers/training-access.ts), [router.ts](../../../packages/core/src/api/router.ts), [validate-security-routes.ts](../../../scripts/validate-security-routes.ts)):**
  - Every training, RunPod, and environment-training route enforces `guard: 'owner'` in `router.ts` (including `GET /api/training-data`, `GET /api/training/dataset-stats`, `GET /api/environment-training`, `POST /api/environment-training/review`, and `GET /api/training/stream`) plus direct-call `401`/`403`/`423`, `Cache-Control: no-store`, plain-object/prototype-key validation, host-path stripping, sanitized `5xx` errors, and post-persistence `audit()` logging on all mutations.
  - `unified-queue.ts` restricts `environment-training-trainer` triggers to `owner`; `environment-training.ts` isolates execution evidence via `readEnvironmentTrainingEvidenceForProfile`.
  - Retired routes removed: `GET /api/training/:id`, duplicate unbounded `GET /api/training/log-file`, `GET /api/ollama/loras`, and `PUT /api/ollama/loras`.
- **Zero-polling SSE stream & Site UI ([training-stream.ts](../../../packages/core/src/api/handlers/training-stream.ts), [apps/site/src/lib/stores/training-stream.ts](../../../apps/site/src/lib/stores/training-stream.ts)):**
  - `GET /api/training/stream` validates owner session and AES-256 profile lock pre-stream and on 15s `.unref()` heartbeats, watches `logs/run`, `logs/audit`, `metahuman-runs/<username>`, and `out/adapters` via debounced `fs.watch` plus `eventBus`, and emits bounded snapshots (`running`, `operations`, `history`, `consoleLogs`, `logs`) with clean watcher/timer teardown on disconnect.
  - `training-stream.ts` (Site store) owns one ref-counted, SSR-safe, `$isOwner`-reactive `EventSource` shared by `TrainingMonitor.svelte`, `TrainingHistory.svelte`, and `TrainingWizard.svelte` — eliminating all 4 `setInterval` polling loops and halting cleanly on `EventSource.CLOSED` with an `/api/auth/me` probe.
  - `LeftSidebar.svelte` and `CenterContent.svelte` gate AI Training and Environment Training on `$isOwner`; `BackendSettings.svelte` removes the retired Ollama safetensors LoRA card; all Training UI components use `readJsonSafe`, dedicated per-action busy guards, per-request `AbortController`s, finite `0..100` progress clamping, and `rel="noopener noreferrer"` on external links.

---

## 5. RunPod / Local Unsloth Trainer Container (`docker/runpod-trainer/`)

- **Files:** [Dockerfile](../../../docker/runpod-trainer/Dockerfile), [requirements.txt](../../../docker/runpod-trainer/requirements.txt), [start.sh](../../../docker/runpod-trainer/start.sh), [train_unsloth.py](../../../docker/runpod-trainer/train_unsloth.py), [test_train_unsloth.py](../../../docker/runpod-trainer/test_train_unsloth.py)
- `Dockerfile` installs `requirements.txt` at `/workspace/requirements.txt` (matching `train_unsloth.py`'s `check_environment()`), enforces `0700` on `/output`, `/output/adapter`, and `/workspace/input`, and writes `/etc/ssh/sshd_config.d/00-runpod-trainer.conf` disabling password/keyboard-interactive auth and TCP/X11/agent forwarding.
- `start.sh` validates single-line OpenSSH `SSH_PUBLIC_KEY` format (rejecting newlines, `authorized_keys` command options, and flag injection via `grep -qxF --`), sets `0700`/`0600` permissions, and runs idempotent `ssh-keygen -A`.
- `train_unsloth.py` writes JSON atomically with `O_CREAT | O_EXCL | O_NOFOLLOW` at `0o600` (rejecting symlinks), validates `base_model`, `base_model_revision`, `lora_dropout`, `optimizer`, `seed`, `per_device_eval_batch_size`, `save_total_limit`, and `generationEvaluation` bounds, propagates `revision` and `HF_HUB_OFFLINE` (`local_files_only`) across `AutoTokenizer` and `FastModel`, handles missing local cache entries cleanly in `pinned_base_artifacts()`, cleans up `gguf-conversion/` in `finally`, ignores symlinked GGUF files, sets `0o700`/`0o600` on outputs, and forwards `SIGTERM` cleanly to child `--evaluate-artifact` processes while writing terminal failure status.

