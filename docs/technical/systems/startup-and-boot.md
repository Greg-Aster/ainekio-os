# Startup, Services, and Shutdown Lifecycle

This document describes how MetaHuman OS boots, starts background services, runs
the web application, activates post-authentication services, and tears down
cleanly. Source paths were audited and reconciled on **2026-11-28**.

For quick operator commands, see [STARTUP.md](../../../STARTUP.md). For the
system-wide architecture map, see [ARCHITECTURE.md](../ARCHITECTURE.md).

## Ownership Map

| Responsibility | Canonical owner |
| --- | --- |
| Primary launcher, foreground web host supervision, and `--restart-app` | [`start.sh`](../../../start.sh) |
| Full and `--services-only` ordered shutdown | [`stop.sh`](../../../stop.sh) |
| Concurrent background service dispatch | [`bin/start-services`](../../../bin/start-services) |
| Release verification and prebuilt Node web startup | [`bin/run-site`](../../../bin/run-site), [`apps/site/build-release.mjs`](../../../apps/site/build-release.mjs) |
| Domain Event Bus process, PID, and socket/HTTP lifecycle | [`bin/start-event-bus`](../../../bin/start-event-bus), [`bin/stop-event-bus`](../../../bin/stop-event-bus), [`packages/core/src/infrastructure/event-bus/server.ts`](../../../packages/core/src/infrastructure/event-bus/server.ts) |
| Local/remote Kokoro TTS (`:9882`) and Whisper STT (`:9883`) voice servers | [`bin/start-voice-server`](../../../bin/start-voice-server), [`bin/stop-voice-server`](../../../bin/stop-voice-server), [`external/kokoro/kokoro_server.py`](../../../external/kokoro/kokoro_server.py), [`external/whisper/whisper_server.py`](../../../external/whisper/whisper_server.py), [`packages/core/src/voice-service-manager.ts`](../../../packages/core/src/voice-service-manager.ts) |
| Shared native llama.cpp inference service activation (post-auth) | [`bin/llama-cpp-services`](../../../bin/llama-cpp-services), [`packages/core/src/llm-backend.ts`](../../../packages/core/src/llm-backend.ts) |
| Work Coordinator, Trigger Manager, Queue Persister, and recovery | [`packages/core/src/queue/queue-system.ts`](../../../packages/core/src/queue/queue-system.ts), [`trigger-manager.ts`](../../../packages/core/src/queue/trigger-manager.ts), [`queue-persister.ts`](../../../packages/core/src/queue/queue-persister.ts), [`unified-queue-manager.ts`](../../../packages/core/src/queue/unified-queue-manager.ts), [`packages/core/src/durable-execution/recovery.ts`](../../../packages/core/src/durable-execution/recovery.ts) |
| Persistent service and agent process registry | [`packages/core/src/agent-monitor.ts`](../../../packages/core/src/agent-monitor.ts), [`packages/core/src/agent-process-runner.ts`](../../../packages/core/src/agent-process-runner.ts) |
| Cloudflare tunnel boot (when `autoStart` enabled) | [`bin/start-cloudflare`](../../../bin/start-cloudflare), [`packages/core/src/cloudflare-exposure.ts`](../../../packages/core/src/cloudflare-exposure.ts), [`packages/core/src/cloudflare-tunnel.ts`](../../../packages/core/src/cloudflare-tunnel.ts) |
| Browser bootstrap and session restoration | [`apps/site/src/pages/index.astro`](../../../apps/site/src/pages/index.astro), [`apps/site/src/components/App.svelte`](../../../apps/site/src/components/App.svelte), [`apps/site/src/components/AuthGate.svelte`](../../../apps/site/src/components/AuthGate.svelte) |

## Boot Sequence

```text
./start.sh
  ├── Validates Node runtime (>=22.3.0 <23) and prebuilt apps/site/dist release
  │   (never installs packages or compiles TypeScript during startup)
  ├── Launches bin/start-services concurrently (tracks unfinished launcher PIDs)
  │     ├── Event Bus (bin/start-event-bus -> logs/run/event-bus.pid)
  │     ├── Voice Servers (bin/start-voice-server -> Kokoro :9882 / Whisper :9883
  │     │   according to etc/voice-servers.json local vs remote config)
  │     ├── Agent Monitor auto-start services (per etc/services.json)
  │     └── Optional Cloudflare Tunnel (bin/start-cloudflare when enabled)
  └── Starts prebuilt Astro/Node server in foreground (bin/run-site)
        ├── Calls beginAuthenticatedRuntime() (clears stale prior-boot session selection)
        └── Starts Work Coordinator (QueueSystem.start())
              ├── Restores durable SQLite queue/outbox state (queue-persister.ts)
              ├── Syncs Agent Catalog and registers clocks/events (trigger-manager.ts)
              └── Schedules durable execution recovery (gated on authenticated profile selection)
```

### Key Boot Invariants

1. **Non-blocking concurrent service dispatch:** `start.sh` starts the web server while `bin/start-services` dispatches background services concurrently. Dispatch does not imply readiness; failed launchers report exit codes and keep details in `logs/run/<service>.launcher.log`.
2. **Release isolation:** `pnpm build` writes into a fresh `apps/site/build/releases/<uuid>` directory and atomically updates `apps/site/dist` (including compiled catalog agent entrypoints resolved via `agent-executable-resolver.ts`). Running servers and workers retain their loaded release files until restarted.
3. **No unauthenticated model loading or profile guessing:** Unauthenticated boot does not select a default profile, recover prior-profile workflows, or start per-profile model endpoints.
4. **Exposure defaults to local:** Startup defaults `MH_EXPOSURE_MODE` to local (`127.0.0.1` / loopback boundary); shared exposure is enabled only when explicitly configured or derived from Cloudflare tunnel lifecycle.

## Voice Servers (`:9882` and `:9883`)

- `etc/voice-servers.json` is the single machine-level configuration owner for local vs. remote Whisper STT and Kokoro TTS targets and CPU/CUDA device placement. User `voice.json` files store request preferences only.
- `external/kokoro/kokoro_server.py` (`:9882`) and `external/whisper/whisper_server.py` (`:9883`) are launched by `bin/start-voice-server` and managed at runtime by `packages/core/src/voice-service-manager.ts`.
- Both servers bind host/port configuration cleanly, handle graceful shutdown signals, and stay independent from Agent Monitor.

## Post-Authentication and Browser Bootstrap

1. Browser loads `apps/site/src/pages/index.astro` → `App.svelte` → `AuthGate.svelte`.
2. `AuthGate.svelte` calls `GET /api/auth/me` (and `GET /api/status` for public setup metadata).
3. On login, explicit unlock, or valid session restoration after restart, Core commits authenticated profile selection in `sessions.ts` (`selectAuthenticatedSession`), validates storage/encryption readiness, and calls `startAssignedModelServices()` via `packages/core/src/llm-backend.ts`.
4. `llm-backend.ts` resolves the active profile's configured model assignments through `model-resolver.ts` and invokes `bin/llama-cpp-services` only for selected loopback endpoints of this host's independent `llama-cpp.service` systemd unit (and starts Ollama only if `config.ollama.autoStart` is enabled and installed).
5. Work Coordinator recovery (`authenticated-recovery`) resumes only the committed authenticated profile's unfinished durable work and pending outbox effects—never scanning other profiles.
6. Only after verified admission does `AuthGate.svelte` publish the verified user and fresh security policy (`stores/security-policy.ts`) and mount the authenticated workspace.

## In-Place Web Restart (`--restart-app`)

`./start.sh --restart-app` signals the running `start.sh` launcher to verify the new `apps/site/dist` release (`apps/site/dist/server/check-runtime.mjs`) and replace only the web server child process. Background services (Event Bus, voice servers, llama.cpp, training) remain running undisturbed.

## Shutdown Lifecycle

- **Ctrl+C on `start.sh`:** Cancels any unfinished `bin/start-services` launcher processes first (preventing late launches from recreating stopped services), stops the web server child, and delegates to `./stop.sh --services-only`.
- **Full `./stop.sh`:** Signals the running `start.sh` launcher via `USR2` to stop only the web application and unfinished launchers, then dispatches each service owner's stop path once (agents, terminal sessions, voice servers, tunnel, event bus).
- **Ownership discipline:** Each owner releases only its own tracked PID/state (`logs/run/event-bus.pid`, Agent Monitor registry PIDs, voice PIDs). Scripts do not kill processes by scanning arbitrary names or ports. `llama-cpp.service` remains independent and is left running on application shutdown.

## Verification

- Launcher and shutdown lifecycle: `pnpm test:launcher`
- Voice service ownership and Python syntax: `pnpm validate:voice-service-ownership` and `pnpm validate:tts-synthesis`
- Authenticated restart recovery: `node --experimental-test-module-mocks --import tsx --test packages/core/src/queue/authenticated-recovery.spec.ts`
- Compiled release verification: `pnpm build && node apps/site/dist/server/check-runtime.mjs "$PWD"`
