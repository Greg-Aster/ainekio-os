# External Perimeter, Tunnels, Addons, and Updater

This document describes the Cloudflare tunnel and exposure boundary, remote
robot forwarders, remote server probing and credentials, deployment and runtime
modes, server/mobile self-updaters, addon installation lifecycle, and S3 cloud
artifact uploads. Source paths were audited and reconciled on **2026-11-29**.

For system-wide architecture and dependency rules, see
[ARCHITECTURE.md](../ARCHITECTURE.md). For startup and shutdown handoffs, see
[startup-and-boot.md](startup-and-boot.md). For user-facing tunnel setup, see
[Deployment and Remote Access](../../user-guide/configuration-admin/deployment.md).

## Ownership Map

| Surface | Canonical owners |
| --- | --- |
| Cloudflare tunnel process supervision and config | [`bin/start-cloudflare`](../../../bin/start-cloudflare), [`packages/core/src/cloudflare-tunnel.ts`](../../../packages/core/src/cloudflare-tunnel.ts), [`packages/core/src/api/handlers/cloudflare.ts`](../../../packages/core/src/api/handlers/cloudflare.ts), [`etc/cloudflare.json`](../../../etc/cloudflare.json) |
| Local vs. shared exposure and HTTP Origin/Host boundary | [`packages/core/src/cloudflare-exposure.ts`](../../../packages/core/src/cloudflare-exposure.ts), [`packages/core/src/api/request-boundary.ts`](../../../packages/core/src/api/request-boundary.ts), [`apps/site/src/middleware.ts`](../../../apps/site/src/middleware.ts), [`start.sh`](../../../start.sh), [`bin/start-services`](../../../bin/start-services) |
| Remote robot SSH / Cloudflare Access TCP forwarder | [`brain/agents/environment-bridge/forwarder.ts`](../../../brain/agents/environment-bridge/forwarder.ts), [`bin/connect-environment`](../../../bin/connect-environment), [`packages/core/src/agent-monitor.ts`](../../../packages/core/src/agent-monitor.ts) |
| Deployment config, headless runtime mode, server info, and network UI | [`packages/core/src/deployment.ts`](../../../packages/core/src/deployment.ts), [`etc/deployment.json`](../../../etc/deployment.json), [`packages/core/src/runtime-mode.ts`](../../../packages/core/src/runtime-mode.ts), [`packages/core/src/api/handlers/runtime-mode.ts`](../../../packages/core/src/api/handlers/runtime-mode.ts), [`packages/core/src/api/handlers/server-info.ts`](../../../packages/core/src/api/handlers/server-info.ts), [`apps/site/src/lib/client/server-health.ts`](../../../apps/site/src/lib/client/server-health.ts), [`apps/site/src/components/NetworkServerSettings.svelte`](../../../apps/site/src/components/NetworkServerSettings.svelte), [`apps/site/src/components/HeadlessClaimBanner.svelte`](../../../apps/site/src/components/HeadlessClaimBanner.svelte), [`apps/site/src/components/BackendConnectionStatus.svelte`](../../../apps/site/src/components/BackendConnectionStatus.svelte) |
| Remote compute server probing, sessions, and provider bridge | [`packages/core/src/api/handlers/remote-server.ts`](../../../packages/core/src/api/handlers/remote-server.ts), [`packages/core/src/llm-config.ts`](../../../packages/core/src/llm-config.ts), [`packages/core/src/api/handlers/status.ts`](../../../packages/core/src/api/handlers/status.ts), [`packages/core/src/providers/bridge.ts`](../../../packages/core/src/providers/bridge.ts) |
| Server self-updater and restart handoff | [`packages/core/src/api/handlers/server-update.ts`](../../../packages/core/src/api/handlers/server-update.ts) |
| Mobile release store, streaming APK download, and client updater | [`packages/core/src/mobile-release.ts`](../../../packages/core/src/mobile-release.ts), [`packages/core/src/api/handlers/mobile-version.ts`](../../../packages/core/src/api/handlers/mobile-version.ts), [`packages/core/src/api/handlers/mobile-download.ts`](../../../packages/core/src/api/handlers/mobile-download.ts), [`apps/react-native/scripts/release-apk.sh`](../../../apps/react-native/scripts/release-apk.sh), [`apps/site/src/lib/client/app-updater.ts`](../../../apps/site/src/lib/client/app-updater.ts), [`apps/site/src/components/UpdateManager.svelte`](../../../apps/site/src/components/UpdateManager.svelte) |
| Binary streaming HTTP/Astro/mobile adapters | [`packages/core/src/api/types.ts`](../../../packages/core/src/api/types.ts), [`packages/core/src/api/adapters/astro.ts`](../../../packages/core/src/api/adapters/astro.ts), [`packages/core/src/api/adapters/http.ts`](../../../packages/core/src/api/adapters/http.ts), [`apps/react-native/nodejs-assets/nodejs-project/main.js`](../../../apps/react-native/nodejs-assets/nodejs-project/main.js) |
| Addons installation and lifecycle | [`packages/core/src/api/handlers/addons.ts`](../../../packages/core/src/api/handlers/addons.ts), [`bin/install-kokoro.sh`](../../../bin/install-kokoro.sh), [`etc/addons.json`](../../../etc/addons.json), [`apps/site/src/components/AddonsManager.svelte`](../../../apps/site/src/components/AddonsManager.svelte) |
| S3 cloud training artifact uploads | [`packages/core/src/s3-upload.ts`](../../../packages/core/src/s3-upload.ts), [`packages/core/src/training-launch.ts`](../../../packages/core/src/training-launch.ts) |

## 1. Cloudflare Tunnel, Exposure, and Request Boundary

```text
etc/cloudflare.json (machine-local tunnel config)
  -> start.sh & bin/start-services (aligned JSON check: enabled === true && autoStart === true)
       ├── start.sh activates MH_EXPOSURE_MODE=shared, MH_EXPOSURE_SOURCE=cloudflare-tunnel,
       │   MH_TUNNEL_ADDED_HOSTS / MH_TUNNEL_ADDED_ORIGINS
       └── bin/start-services launches bin/start-cloudflare -> autoStartTunnel()
  -> Runtime controls: GET /api/cloudflare/status, POST /api/cloudflare/{start,stop,toggle} (owner-only)
       └── Serialized mutex in cloudflare-tunnel.ts owns spawn, PID verification, exposure sync, stop
```

### Tunnel and Exposure Invariants

- **Machine-level configuration (`etc/cloudflare.json`):** Tunnel configuration is host-scoped (not per-user) because one host runs one `cloudflared` daemon and shares one public hostname. Before publishing to a public remote, tracked `etc/cloudflare.json` must carry safe disabled defaults (`enabled: false`, `autoStart: false`, `hostname: ""`) so clean checkouts stay in `local` exposure mode.
- **Hardened process supervision (`cloudflare-tunnel.ts`, `handlers/cloudflare.ts`):**
  - Validates `tunnelName` (`/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/`, blocking leading `-` flag injection) and `hostname` (`parseTunnelEndpoint()`) and creates `logs/run` **before** spawning.
  - Resolves and spawns the exact `cloudflared` binary path (`resolveCloudflaredBinary()`), attaches immediate `'error'` and `'exit'` listeners, cleans up on post-spawn failure, checks live exit/signal state plus process ownership (`isOwnedTunnelProcess`, inspecting `/proc` on Linux or `ps` on non-Linux, failing closed), handles corrupt PID files cleanly, and serializes `startTunnel()`, `stopTunnel()`, and `restartTunnel()` behind a module-level promise mutex.
  - Manual `startTunnel()` works independently of `autoStart`; `handleCloudflareToggle` validates before atomic save and never activates `shared` exposure while the tunnel is stopped.
  - All 4 `/api/cloudflare/*` handlers enforce owner-only authorization both in `router.ts` and in-handler.
- **Scoped exposure accounting (`cloudflare-exposure.ts`, `request-boundary.ts`):**
  - Tracks tunnel-added hosts/origins separately (`MH_TUNNEL_ADDED_HOSTS` / `MH_TUNNEL_ADDED_ORIGINS`) so stopping a tunnel removes only tunnel entries and never restricts explicit shared LAN mode (`MH_EXPOSURE_MODE=shared` with unset `MH_ALLOWED_HOSTS`).
  - `request-boundary.ts:isOriginAllowed()` enforces strict `http:`/`https:` origin parsing, requires exact scheme+origin match whenever `MH_ALLOWED_ORIGINS` is configured (or HTTPS-only in `cloudflare-tunnel` mode), and rejects credentialed `Origin: null` in local mode.
  - `router.ts:getHeader()` performs case-insensitive lookup so direct `routeRequest()` calls with Title-Case `Host`/`Origin` headers cannot bypass checks.
- **Environment Bridge forwarder (`brain/agents/environment-bridge/forwarder.ts`):**
  - Verifies `accessEnvFile` is a regular file `<= 64 KiB` (`lstatSync` + `O_NONBLOCK` `openSync` + `fstatSync`) and allowlists **only** `TUNNEL_SERVICE_TOKEN_ID` and `TUNNEL_SERVICE_TOKEN_SECRET` before spawning `bin/connect-environment` (blocking `BASH_ENV`, `PATH`, `LD_PRELOAD` injection).
  - Checks `signal.aborted` before I/O or spawn; validates `sshGatewayPort` (`1..65535`, also enforced in `agent-monitor.ts`), `sshTarget`, and `cloudflareHostname`; spawns detached process groups on POSIX, signals `-child.pid` (`SIGTERM` → `SIGKILL`), settles `exited` on `'exit'`, and destroys stdio pipes so orphaned grandchildren cannot hang `stop()`.

## 2. Deployment, Runtime Mode, Server Info, and Remote Server Probing

- **Deployment & runtime mode (`deployment.ts`, `runtime-mode.ts`, `handlers/runtime-mode.ts`):**
  - `deployment.ts` falls back empty resolved `local.storagePath` (when `METAHUMAN_ROOT` is unset) to `ROOT`, validates `mode` (`'local' | 'server'`), restricts `${VAR}` expansion to an explicit deployment allowlist, and returns cloned config views.
  - `runtime-mode.ts` fails closed on corrupt existing `etc/runtime.json` (preserving sibling keys such as `cognitive`) and writes via unique atomic temp files with error cleanup. `GET`/`POST /api/runtime/mode` enforce owner checks and validate `claimedBy` (`null | undefined | string <= 256` chars).
- **Owner-gated host introspection (`server-info.ts`):** `GET /api/server-info` enforces `guard: 'owner'` in `router.ts` and fail-closed `401`/`403` checks in `handleGetServerInfo` so guest/standard sessions cannot enumerate host interfaces, VPN/LAN IPs, hostname, or OS metadata.
- **Remote compute server boundary (`remote-server.ts`, `llm-config.ts`, `status.ts`, `providers/bridge.ts`):**
  - All 4 `/api/remote-server/*` routes enforce `guard: 'owner'` in `router.ts` and in-handler.
  - Every outbound fetch (`checkRemoteServerHealth`, `fetchRemoteModels`, `POST /api/auth/login`, and `providers/bridge.ts:callRemoteServerProvider`) enforces `redirect: 'error'`, explicit timeout signals, and bounded/sanitized error body reads (`<= 1 KiB`).
  - `validateRemoteServerUrl()` and `assertResolvedRemoteHostSafe()` strip trailing dots (`metadata.google.internal.`), block IPv4/IPv6 cloud metadata (`169.254.0.0/16`, `fd00:ec2::254`), link-local (`fe80::/10`), and unspecified (`0.0.0.0/8`, `::`) addresses both syntactically and across all `dns.promises.lookup()` records before connecting.
  - Remote sessions validate `sessionId` against cookie-safe token syntax (`/^[A-Za-z0-9._~-]{8,256}$/`), use `mh_session` cookie auth only (broken Basic Auth / `btoa()` removed), never log partial tokens or raw login payloads, persist encrypted/atomic `0o600` credentials via `storageClient` in `llm-config.ts`, and report truthful `success` and `saved` booleans.
  - `GET /api/status` skips remote-server probing for unauthenticated and `guest` sessions, requires `remote.provider === 'server'`, uses per-user credentials, and validates URLs + DNS before probing.

## 3. Server and Mobile Self-Updaters

- **Server self-updater (`server-update.ts`):**
  - Owner-only, single-flight lifecycle (`updateInProgress` / `restartInProgress` mutual exclusion, `409` on overlap, rejected on mobile runtime).
  - Sets `GIT_TERMINAL_PROMPT=0`, validates 40-char hex `remoteCommit` and fast-forwards strictly with `git merge --ff-only <remoteCommit>`, runs `pnpm install --frozen-lockfile`, and runs `pnpm verify` through a `spawn` rolling tail buffer (avoiding 10 MiB `maxBuffer` aborts).
  - Sanitizes credentials (`://***@`) and truncates error tails to `4 KiB` before logging, auditing, or returning HTTP errors. Tracks `lastVerifyFailed` / `pendingInstallRetry` so failed post-pull checks remain retryable at `commitsBehind === 0`.
  - `POST /api/server-update/restart` verifies `logs/run/web-launcher.pid` and delegates cleanly to `./start.sh --restart-app` (`execFile`) instead of calling raw `process.exit(0)` against `start.sh`'s `start.lock`.
- **Mobile release store and binary streaming (`mobile-release.ts`, `mobile-version.ts`, `mobile-download.ts`, `release-apk.sh`):**
  - `release-apk.sh` stages the APK via `mktemp` in `out/releases/mobile/`, verifies size and SHA-256, and atomically `mv -f`s it into place before swapping `version.json`.
  - `mobile-release.ts` verifies `lstatSync` (no symlinks, regular files only), `realpathSync` containment inside `out/releases/mobile/`, and `O_NOFOLLOW` open (`openMobileReleaseApkStream()`) with `fstat()` size verification, streaming via `fs.createReadStream()` over `UnifiedResponse.binaryStream` through `astro.ts` (Web `ReadableStream` with disconnect `destroy()`), `http.ts`, and mobile `main.js`. Non-streaming `Buffer` responses in `astro.ts` use zero-copy `Uint8Array` views.
  - `mobile-version.ts` encodes `downloadUrl` with `encodeURIComponent(release.version)` (supporting SemVer `+` metadata); `mobile-download.ts` caps audited `userAgent` to 256 chars; unexpected 500 errors return sanitized generic messages without host paths.
- **Client updater & health monitor (`app-updater.ts`, `UpdateManager.svelte`, `server-health.ts`, `NetworkServerSettings.svelte`):**
  - `app-updater.ts` requires `resolved.pathname === '/api/mobile/download'` plus origin/scheme/no-creds validation, matches exact `pendingDownloadUrl` with a 15 s native acknowledgement timeout, records all errors in `updateState.error`, uses synchronous `get(updateState)` + `updating` guards, aborts superseded update checks, preserves `currentVersion` and `restartRequested` in store state, and parses JSON safely with finite `fileSize` guards.
  - `UpdateManager.svelte` renders distinct update and restart errors and displays mobile SHA-256 checksums.
  - `server-health.ts` aborts superseded and post-stop probes cleanly; `BackendConnectionStatus.svelte` starts the monitor once on mount; `NetworkServerSettings.svelte` separates mutation state from `focus` refreshes, normalizes `https://` display, and handles non-JSON proxy errors cleanly.

## 4. Addons Manager and S3 Cloud Uploads

- **Addons (`addons.ts`, `bin/install-kokoro.sh`, `etc/addons.json`, `AddonsManager.svelte`):**
  - All `/api/addons*` endpoints (`GET /api/addons`, `POST /api/addons/install-stream`, `POST /api/addons/uninstall`) enforce `guard: 'owner'` in `router.ts` and in-handler.
  - `bin/install-kokoro.sh` removes any stale `.installed-ok` marker at start, downloads models via `tempfile.NamedTemporaryFile`, and atomically writes `venv/.installed-ok` only after `PYVERIFY` succeeds. `isAddonInstalled(id)` checks the marker, Python binary, both Kokoro model files, and server scripts so partial/failed installs remain retryable.
  - `addons.ts` enforces a per-addon single-flight mutex (`409` on overlap, released only after child exit), checks `req.signal?.aborted` before spawn, cleans up detached process groups (`SIGTERM` → `SIGKILL`) in `try/finally`, aborts uninstall (`409`) if `stopVoiceService('kokoro')` fails, buffers output lines with `StringDecoder('utf8')`, and sanitizes 500 error messages. `etc/addons.json` requires Python `>=3.10`.
  - `AddonsManager.svelte` uses safe JSON parsing with HTTP-status fallbacks and validates `data.addons` shape before rendering.
- **S3 cloud uploads (`s3-upload.ts`, `training-launch.ts`):**
  - `s3-upload.ts` retains only `loadS3ConfigFromEnv()` (reused by `training-launch.ts`) and `uploadDirectoryToS3()` (used by `brain/training/personalization/lora-trainer.ts`); dead `uploadFileToS3()`, `checkS3FileExists()`, and unused `PutObjectCommand` are deleted, and `createS3Client()` is internal.
  - Validates `https:` credential-free endpoints (stripping trailing `/`), supports `RUNPOD_S3_REGION`, normalizes S3 keys via `path.posix` rejecting `..`, skips symlinks/FIFOs/sockets (`entry.isFile()` + `lstatSync().isFile()`), destroys `S3Client` in `finally` and file streams on error, accumulates byte totals from a single `stat`, supports `AbortSignal` (`upload.abort()`), and uses escaped, anchored, pre-compiled regexes for `excludePatterns`.

## Verification

- Route policy and exposure checks: `pnpm validate:security-routes`
- Launcher, forwarder, tunnel, and exposure tests: `pnpm test:launcher`
- Update ownership, mobile streaming, server update, addons, S3, and client updater tests: `pnpm validate:update-ownership`
- Agent Monitor port/catalog checks: `pnpm validate:agent-monitor`
- Stream, middleware, remote-server SSRF/credential, and UI suites: `pnpm validate:streams`
- Health monitor, status, and mobile lifecycle checks: `apps/site/src/lib/client/server-health.spec.ts`, `packages/core/src/api/handlers/status.spec.ts`, `apps/react-native/nodejs-assets/nodejs-project/mobile-agent-lifecycle.spec.js`
- Shell & JS syntax: `bash -n start.sh bin/start-services bin/install-kokoro.sh apps/react-native/scripts/release-apk.sh && node --check apps/react-native/nodejs-assets/nodejs-project/main.js`
