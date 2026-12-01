# Voice Pipeline (TTS / STT / Audio)

This document describes MetaHuman OS's speech-to-text (STT), text-to-speech
(TTS), shared voice inference servers, browser and robot speech delivery
queues, Environment Bridge audio/speech transport, HTTP/SSE voice APIs, and
web/mobile audio clients. Source paths were audited and reconciled on
**2026-11-29**.

For system-wide architecture and dependency rules, see
[ARCHITECTURE.md](../ARCHITECTURE.md). For robot speech and listening contracts,
see [ROBOT_BIBLE.md](../../robot/ROBOT_BIBLE.md),
[BODY_CAPABILITIES.md](../../robot/BODY_CAPABILITIES.md#listening-and-speaking),
and [SYSTEM_ARCHITECTURE.md](../../robot/SYSTEM_ARCHITECTURE.md#voice-input-and-speech-output).
For user-facing voice setup, see
[Voice Features](../../user-guide/using-metahuman/voice-features.md).

## Ownership Map

| Surface | Canonical owners |
| --- | --- |
| Local Python voice inference servers | [`external/kokoro/kokoro_server.py`](../../../external/kokoro/kokoro_server.py), [`external/whisper/whisper_server.py`](../../../external/whisper/whisper_server.py) |
| Shared voice server supervision, readiness, and config | [`packages/core/src/voice-service-manager.ts`](../../../packages/core/src/voice-service-manager.ts), [`etc/voice-servers.json`](../../../etc/voice-servers.json), [`bin/start-voice-server`](../../../bin/start-voice-server), [`bin/stop-voice-server`](../../../bin/stop-voice-server), [`bin/install-kokoro.sh`](../../../bin/install-kokoro.sh) |
| Voice CLI commands | [`packages/cli/src/commands/voice-server.ts`](../../../packages/cli/src/commands/voice-server.ts), [`packages/cli/src/commands/kokoro.ts`](../../../packages/cli/src/commands/kokoro.ts) |
| Core TTS engine, providers, caching, and chunking | [`packages/core/src/tts.ts`](../../../packages/core/src/tts.ts), [`packages/core/src/tts/interface.ts`](../../../packages/core/src/tts/interface.ts), [`packages/core/src/tts/providers/kokoro-service.ts`](../../../packages/core/src/tts/providers/kokoro-service.ts), [`packages/core/src/tts/providers/piper-service.ts`](../../../packages/core/src/tts/providers/piper-service.ts), [`packages/core/src/tts/cache.ts`](../../../packages/core/src/tts/cache.ts), [`packages/core/src/tts/speech-chunks.ts`](../../../packages/core/src/tts/speech-chunks.ts) |
| Browser TTS queue, robot speech rendering, and PCM spool | [`packages/core/src/tts/delivery-queue.ts`](../../../packages/core/src/tts/delivery-queue.ts), [`packages/core/src/tts/robot-speech.ts`](../../../packages/core/src/tts/robot-speech.ts), [`packages/core/src/tts/robot-audio.ts`](../../../packages/core/src/tts/robot-audio.ts), [`packages/core/src/queue/unified-queue-manager.ts`](../../../packages/core/src/queue/unified-queue-manager.ts), [`packages/core/src/durable-execution/coordinator-outbox.ts`](../../../packages/core/src/durable-execution/coordinator-outbox.ts) |
| Visible workflow speech admission | [`packages/core/src/nodes/output/tts.node.ts`](../../../packages/core/src/nodes/output/tts.node.ts) (enforced by [`packages/core/src/tts-node-ownership.spec.ts`](../../../packages/core/src/tts-node-ownership.spec.ts) and [`scripts/check-architecture.ts`](../../../scripts/check-architecture.ts)) |
| Core STT engine and Whisper client | [`packages/core/src/stt.ts`](../../../packages/core/src/stt.ts), [`packages/core/src/stt/providers/whisper-service.ts`](../../../packages/core/src/stt/providers/whisper-service.ts) |
| Environment Bridge robot audio/speech transport | [`brain/agents/environment-bridge/audio-transport.ts`](../../../brain/agents/environment-bridge/audio-transport.ts), [`brain/agents/environment-bridge/speech-transport.ts`](../../../brain/agents/environment-bridge/speech-transport.ts), [`brain/agents/environment-bridge/core.ts`](../../../brain/agents/environment-bridge/core.ts), [`packages/core/src/environment-interface/diagnostics.ts`](../../../packages/core/src/environment-interface/diagnostics.ts) |
| Profile voice config template and storage helper | [`etc/voice.json.template`](../../../etc/voice.json.template), [`packages/core/src/config.ts`](../../../packages/core/src/config.ts), [`packages/core/src/profile.ts`](../../../packages/core/src/profile.ts) |
| Voice HTTP/SSE API handlers and router | [`packages/core/src/api/router.ts`](../../../packages/core/src/api/router.ts), [`packages/core/src/api/handlers/tts-service-routes.ts`](../../../packages/core/src/api/handlers/tts-service-routes.ts), [`packages/core/src/api/handlers/tts.ts`](../../../packages/core/src/api/handlers/tts.ts), [`packages/core/src/api/handlers/tts-stream.ts`](../../../packages/core/src/api/handlers/tts-stream.ts), [`packages/core/src/api/handlers/tts-queue-stream.ts`](../../../packages/core/src/api/handlers/tts-queue-stream.ts), [`packages/core/src/api/handlers/stt.ts`](../../../packages/core/src/api/handlers/stt.ts), [`packages/core/src/api/handlers/voice-settings.ts`](../../../packages/core/src/api/handlers/voice-settings.ts), [`packages/core/src/api/handlers/voice-status.ts`](../../../packages/core/src/api/handlers/voice-status.ts), [`packages/core/src/api/handlers/voice-models.ts`](../../../packages/core/src/api/handlers/voice-models.ts) |
| Web and mobile audio/voice client | [`apps/site/src/lib/client/assistant-speech-preference.ts`](../../../apps/site/src/lib/client/assistant-speech-preference.ts), [`apps/site/src/lib/client/composables/useTTS.ts`](../../../apps/site/src/lib/client/composables/useTTS.ts), [`apps/site/src/lib/client/composables/useMicrophone.ts`](../../../apps/site/src/lib/client/composables/useMicrophone.ts), [`apps/site/src/lib/client/utils/audio-utils.ts`](../../../apps/site/src/lib/client/utils/audio-utils.ts), [`apps/site/src/components/TTSQueueConsumer.svelte`](../../../apps/site/src/components/TTSQueueConsumer.svelte), [`apps/site/src/components/VoiceSettings.svelte`](../../../apps/site/src/components/VoiceSettings.svelte), [`apps/site/src/components/architecture-map/ReadAloud.svelte`](../../../apps/site/src/components/architecture-map/ReadAloud.svelte), [`apps/react-native/App.tsx`](../../../apps/react-native/App.tsx), [`apps/react-native/android/app/src/main/AndroidManifest.xml`](../../../apps/react-native/android/app/src/main/AndroidManifest.xml) |

## 1. Local Voice Inference Servers and Process Supervision

```text
etc/voice-servers.json (machine-level service config: kokoro :9882, whisper :9883)
  -> packages/core/src/voice-service-manager.ts (independent of Agent Monitor)
       ├── Cross-process advisory locks: logs/run/{id}-server.lock & voice-servers-config.lock
       ├── Local spawn -> atomic PID write -> verified /proc/<pid>/cmdline ownership -> readiness poll
       └── Remote target -> SSRF/DNS-validated http(s) origin -> redirect: 'error' health probe
  -> external/kokoro/kokoro_server.py (Kokoro ONNX v1.0 + Misaki frontend)
  -> external/whisper/whisper_server.py (faster-whisper + ffmpeg conversion)
```

### Supervision and Server Invariants

- **Strict separation from Agent Monitor:** Kokoro (`:9882`) and Whisper (`:9883`) are owned exclusively by `voice-service-manager.ts`, `etc/voice-servers.json`, `bin/start-voice-server`, and `bin/stop-voice-server`—never `etc/services.json`. Both servers bind strictly to `127.0.0.1` by default.
- **Process identity and concurrency safety (`voice-service-manager.ts`):**
  - `readManagedPid` verifies `/proc/<pid>/cmdline` on Linux (or `ps -p <pid> -o command=` failing closed on non-Linux) matches the repository's `kokoro_server.py` / `whisper_server.py` entrypoint before reporting a service running or signaling its process group, cleaning stale/reused PID files instead of killing unrelated processes.
  - All lifecycle mutations (`ensureVoiceServiceRunning`, `stopVoiceService`, `updateVoiceServiceDevice`, `updateVoiceServiceTarget`) serialize behind both in-process promise tails and cross-process advisory file locks (`logs/run/${id}-server.lock`, `logs/run/voice-servers-config.lock`). PID files are written atomically, `ensureVoiceServiceRunning` / `waitForVoiceServiceReady` honor `AbortSignal`, and startup/readiness failures terminate the spawned child and unlink only matching PIDs.
  - `updateVoiceServiceDevice` is transactional (restoring the previous `etc/voice-servers.json` on failed restart), and `updateVoiceServiceTarget` refuses env-masked overrides, validates remote URLs/DNS (`validateVoiceServiceRemoteUrl` + `assertVoiceServiceRemoteHostSafe`, blocking IMDS, link-local, unspecified addresses, credentials, non-root paths/queries/fragments, and redirects while allowing legitimate loopback/LAN hosts), and aborts before persisting `'remote'` if stopping the local server fails.
  - `isKokoroRuntimeInstalled()` is the single canonical check (executable `venv/bin/python3`, `kokoro_server.py`, `models/kokoro-v1.0.onnx`, `models/voices-v1.0.bin`) reused by `KokoroService`, `addons.ts`, and `mh kokoro`. `bin/install-kokoro.sh` refuses to reinstall while a managed Kokoro PID is running and uninstalls conflicting `onnxruntime`/`onnxruntime-gpu` wheels before switching CPU/CUDA.
- **Kokoro server (`external/kokoro/kokoro_server.py`):**
  - Confines `custom_voicepack` via `os.path.realpath` strictly to regular `.pt` files (`O_NONBLOCK | O_NOFOLLOW` + `stat.S_ISREG`) inside `<root>/profiles/<user>/out/voices/kokoro-voicepacks` or `--voices-dir`. Loads with `weights_only=True` **outside** `synthesis_lock` and returns HTTP 400 with sanitized errors so bad paths/FIFOs cannot oracle host files or deadlock synthesis.
  - Validates non-empty `text`, finite positive `speed`, and allowlisted `lang_code` (`a,b,e,f,h,i,j,p,z`), caches frontends per `lang_code` instead of overwriting global `pipeline`, logs `text_len` rather than raw spoken text, memoizes CUDA contention checks inside `synthesis_lock`, and runs startup under FastAPI `lifespan`.
- **Whisper server (`external/whisper/whisper_server.py`):**
  - Streams upload chunks (`1 MiB`) directly into a per-request private `tempfile.TemporaryDirectory()` cleaned in `finally`, allowlists audio extensions (`.wav`, `.webm`, `.ogg`, `.m4a`, `.mp3`, `.flac`), runs `ffmpeg` with `-nostdin` and `stdin=subprocess.DEVNULL`, and serializes `model.transcribe` behind `transcribe_lock`.
  - Returns HTTP `503` from `/health` while loading or in error, narrows `local_files_only=True` retries to local cache misses, validates CLI `--device`/`--compute-type`, and signals clean shutdown on fatal model load failure instead of wedging port `9883`.

## 2. Single-Owner Speech Admission and Two-Stage Destination Routing

```text
Cognitive Graph -> Visible TTS Output node (packages/core/src/nodes/output/tts.node.ts)
  -> Stage 1: Profile etc/voice.json (tts.speechDisabled, tts.outputTarget)
       ├── Off (speechDisabled: true)     -> Reject admission + advance queue generation + interrupt active speech
       ├── Browser (outputTarget: local)  -> TTSDeliveryQueueStore (profiles/<user>/state/tts-queue.json)
       │                                     -> SSE /api/tts-queue-stream -> <TTSQueueConsumer /> -> useTTS
       └── Body Control (outputTarget: robot)
            -> Coordinator tts.robot-speech (packages/core/src/tts/robot-speech.ts)
                 -> KokoroService -> linear volume PCM spool (robot-audio.ts)
                 -> Environment Bridge speech-transport.ts (UTF-8 <= 4096B metadata)
                 -> Stage 2: Body Control speech-output.json (robot I2S speaker | host computer audio)
```

### Speech Routing, Engine, and Storage Invariants

- **Visible `TTS Output` single ownership:** Every speaking workflow admits audio exclusively through visible `TTS Output` (`nodeType: "tts"`) graph nodes. Direct `deliverTTSOutput` calls across `packages/` and `brain/` outside `tts.node.ts` are forbidden and mechanically enforced by `scripts/check-architecture.ts` and `packages/core/src/tts-node-ownership.spec.ts`. `tts.node.ts` forwards `mode` and `signal` to non-durable robot speech, requires a connected bridge session (`requireConnected: true`), reports truthful `conversationQueued`/`innerQueued` booleans, and does not fall back to generic text when a specific channel was rejected.
- **Explicit user scoping and AES-256 profile encryption:**
  - `packages/core/src/tts.ts`, `packages/core/src/stt.ts`, `packages/core/src/tts/robot-speech.ts`, `packages/core/src/tts/delivery-queue.ts`, `packages/core/src/config.ts`, and `packages/core/src/api/handlers/voice-settings.ts` all resolve profile config/state through `storageClient` (AES-256 aware, failing closed on locked or corrupt profiles rather than silently falling back to shared plaintext files).
  - `tts.ts` prioritizes explicit `username` over ambient `userContext`, always isolates authenticated users to profile-scoped `out/voice-cache` (`0o700` dirs / `0o600` files, `.wav.enc` for unlocked AES-256 profiles, skipping disk writes when locked), resolves `customVoicepackPath` only when `useCustomVoicepack === true` with strict `realpathSync` containment in `profilePaths.kokoroVoicepacks`, and supports explicit `custom_<id>` previews directly inside `KokoroService.resolveOptions`.
  - `TTSDeliveryQueueStore` persists solely through profile `storageClient` (the unencrypted `logs/run/tts-queue/` fallback is removed), uses cross-process advisory file locks, rejects `'guest'`/`'anonymous'`, advances `generation` on `'speech-disabled'`/`'manual-stop'`/`'barge-in'`, and preserves monotonic `generation`/`interruptionRevision` across corrupt-file recovery.
  - `TTSCache` re-checks generation after `rename` (preventing cleared-cache resurrection), cleans `.tmp` and `.wav.enc` on `clearCache`, and refreshes cross-process directory indexes on `mtimeMs` changes.
- **Piper & `mutant-super-intelligence` hardening:** `PiperService` confines voice selection strictly inside `systemPaths.voiceModels` (`*.onnx`, accepting logical voice IDs without exposing host paths), validates finite positive `speakingRate`, writes `.tmp` files in a private `0o700` dir, and awaits `cacheAudio`. `generateMultiVoiceSpeech` (used by the guest `mutant-super-intelligence` profile via `GET /api/voice-models`) forwards `username`/`signal`, isolates temp files in `0o700`/`0o600` directories, terminates `ffprobe`/`ffmpeg` on abort, and parses real RIFF `fmt `/`data` chunks in `mixWAVBuffers`.
- **Speech chunking & robot PCM delivery:**
  - `splitSpeechText` normalizes all horizontal whitespace (including non-breaking spaces `\u00a0`) per paragraph and constructs remainders from consumed sentence units so tight policies never duplicate or drop characters.
  - `robot-speech.ts` re-checks `!speechDisabled && outputTarget === 'robot'` before synthesis and chunk admission, uses fixed linear volume scaling (`scaleRobotSpeechVolume`) instead of per-chunk peak normalization, preserves committed `.pcm` artifacts across transient post-commit relay errors (`onCommitted`), stops synthesis and discards spooled artifacts on cancellation (`UnifiedQueueManager` also discards unstarted cancelled `.pcm` artifacts), and `cleanupSpool()` safely ignores concurrent `ENOENT` while reaping `.pcm.tmp-*` files.
  - `speech-transport.ts` trims `speechText` by UTF-8 code points to stay within the 4096-byte JSON metadata limit; `audio-transport.ts` and `environment-bridge/core.ts` validate `latestObservation.sessionId` before updating `diagnosticSessionId`/display/diagnostics, propagate teardown `AbortSignal` into `transcribeAudio`, and evict diagnostic media when bridge sessions disconnect or are replaced.
- **Core STT (`packages/core/src/stt.ts`, `whisper-service.ts`):** Loads profile `voice.json` fresh per request via `storageClient`, sources machine-level `model`/`device`/`computeType` exclusively from `getVoiceServiceConfig('whisper')`, safely defaults omitted `whisper.server` to `{ useServer: true, autoStart: true }`, enforces the runtime audio format allowlist (`wav`/`webm`/`mp3`) with `0o700`/`0o600` (`wx`) CLI temp files, uses `redirect: 'error'` and `finally`-scoped timeouts, URL-encodes `language`, propagates `AbortSignal`, and reads persona `core.json` read-only for `hotwords` (skipping `'guest'`/`'anonymous'` and returning `undefined` if locked/missing).

## 3. HTTP / SSE Voice APIs and Web / Mobile Clients

### API Boundary Rules

- **Owner RBAC (`router.ts`, `tts-service-routes.ts`):** `POST /api/kokoro-server` and `POST /api/whisper-server` (unified in `tts-service-routes.ts`) require `owner` both in `router.ts` (`guard: 'owner'`) and in-handler; `GET` strips host `pid`, `url`, `remoteUrl`, and raw `health` for non-owners. All voice handlers sanitize HTTP 500 and SSE error responses.
- **Guest & path isolation:**
  - `/api/tts-queue-stream`, `/api/tts-queue-delivery`, and `/api/tts-queue-interrupt` reject `guest` (`403`), check `req.signal?.aborted` at entry, guard `watcher.close()`, handle `fs.watch` null filenames, revalidate session and profile lock status on claims and heartbeats, and advance queue generation on interruption.
  - `POST /api/voice-settings` rejects `guest` (`403`), `GET /api/voice-settings` returns read-only defaults for guests without touching disk, `syncTTSBackends` daemon spawning is restricted to `owner`, raw `kokoro.customVoicepackPath` is rejected from request bodies, and no endpoint returns raw host filesystem paths (`modelPath`, `configPath`, `voicepackPath`, `kokoroDir`, `serverUrl`).
  - `POST /api/stt` allowlists `format` (`wav`/`webm`/`mp3`); `POST /api/tts` (with `Cache-Control: private, no-store`) and `POST /api/tts-stream` (resolving omitted `provider` from user `voice.json`) accept logical voice IDs only and validate finite positive `speakingRate`/`speed`.
- **Client audio & two-stage switch sync:**
  - `assistant-speech-preference.ts` maintains a server-synced reactive store keyed to `currentUserStore` / `voice-settings-updated` / auth failures (preventing stale cross-profile `localStorage` suppression) and provides a LAN-HTTP-safe `createClientId()`.
  - `ChatInterface.svelte`, `ServerStatus.svelte`, `VoiceSettings.svelte`, `TTSQueueConsumer.svelte`, and `ReadAloud.svelte` keep Stage 1 state synchronized: switching to `Off` or `Browser -> Body Control` interrupts active browser audio and the browser queue; switching `Body Control -> Browser` interrupts active robot speech; `VoiceSettings` probes `MediaRecorder.isTypeSupported(...)`, sets `Content-Type` on VAD `/api/stt` uploads, and previews Kokoro `custom_<id>` / logical Piper IDs directly without saving unrelated form drafts.
  - `useTTS.ts` bounds `AudioContext.resume()` with timeouts, cancels/releases stream readers in `finally`, wires `prepared.cancel` before awaiting headers, frees decoded `AudioBuffer`s on completion, and invalidates its provider cache on `voice-settings-updated`.
  - `useMicrophone.ts` runs a single generation-guarded `rAF` loop (no compounding loops), releases `MediaSession` `silentAudio` / `MediaStream` / `AudioContext` / tracked timers on error and cleanup, nulls `recorder.onstop` and aborts in-flight `/api/stt` fetches on unmount, routes mobile conversation restarts to `startMobileSpeech()`, and validates `event.origin`/`event.source` on native bridge messages. `audio-utils.ts` uses `analyser.context.sampleRate` and excludes DC bin 0.
  - `apps/react-native/android/app/src/main/AndroidManifest.xml` declares `<queries>` for `android.speech.RecognitionService` (Android 11–16 visibility), and `App.tsx` sets `mediaPlaybackRequiresUserAction={false}` on the WebView.

## 4. Retired and Removed Surfaces

- **`vendor/whisper.cpp` submodule:** Unregistered and removed from `.gitmodules`, `NOTICE`, and `THIRD_PARTY_INVENTORY.json` (replaced by `faster-whisper` in `external/whisper/whisper_server.py`; `packages/core/src/providers/multimodal.spec.ts` now uses local fixture [`test-1x1.jpg`](../../../packages/core/src/providers/fixtures/test-1x1.jpg)).
- **`audio-organizer` agent and graph branch:** Removed `brain/agents/audio-organizer/`, `etc/audio.json.template`, its `organizer-agent.json` audio mode properties/branches, and catalog/CLI/architecture-map registrations (its Transcriber producer was already retired).
- **Unused voice endpoints, graph nodes, and dead helpers:** Removed `external/kokoro/server_defaults.py` + `POST /synthesize-default`, `GET /config` on `whisper_server.py`, `packages/core/src/api/handlers/whisper-server.ts` (consolidated into `tts-service-routes.ts`), `packages/core/src/api/handlers/voice-samples.ts`, `GET /api/tts`, dead `environment-bridge.ts` exports (`handleEnvironmentBridgeDiagnostics`, `handleEnvironmentBridgeControl`), unused `mic-input.node.ts` / `speech-to-text.node.ts`, dead `pitchShift`/`stt.wakeWord`/`stt.autoStart`/`ttsServerStatus` fields, dead `--background` flag on `bin/start-services`, leftover `"rvc"` logger config, and unreachable browser-native `SpeechRecognition` code in `useMicrophone.ts`.

## 5. Verification Coverage

Maintained validation commands in [`package.json`](../../../package.json):
- `pnpm validate:tts-node-ownership` — visible `TTS Output` ownership, `assistant-speech-preference`, `useTTS`, `useMicrophone`, and SSE lifecycle specs.
- `pnpm validate:tts-synthesis` — TTS config, AES-256 cache, `speech-chunks`, `KokoroService`, `robot-audio`, `robot-speech`, bridge `speech-transport` / `audio-transport`, synthesis ownership, and `external/kokoro` Python unit tests.
- `pnpm validate:tts-delivery-queue` — `delivery-queue`, `tts-queue-stream`, and `voice-security` specs.
- `pnpm validate:voice-service-ownership` — `voice-service-manager`, readiness, device/speech settings, service ownership, `stt`, and `external/whisper` Python unit tests.
- `pnpm validate:security-routes` — owner RBAC and authenticated voice route contracts.
