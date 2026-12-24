# Running Ainekio OS

The maintained runtime is Linux-first. Install dependencies and build the Site
before starting it:

```bash
pnpm install
pnpm build
```

## Production

```bash
./start.sh
```

`start.sh` is the canonical startup owner. It validates Node, starts configured
background services, and runs the prebuilt web server in the foreground. It
never installs packages or builds source. Background launchers run concurrently;
dispatch does not mean readiness. The application starts while its dispatcher
owns the unfinished launch commands. Failed launchers print their exit code and
log path in the terminal. Details remain in `logs/run/<service>.launcher.log`.
Stopping the application cancels unfinished startup commands before stopping
their services, so a late launch cannot recreate a stopped service.

Assigned model endpoints start through Core after authentication selects an
unlocked, available profile, including restoration of a surviving browser
session. Unauthenticated boot does not select a default profile or load models.

Normal Ctrl+C delegates service shutdown to `stop.sh --services-only`, including
on-demand agents and terminal sessions. Full `./stop.sh` first asks the launcher to stop only
its application and unfinished startup commands, then dispatches service stops
once. The internal `USR2` signal selects that existing application-only cleanup.
Each service releases its own processes and state; the scripts do not
rewrite agent registries or scan for service names to kill. Failed owners are
reported, remaining shutdown steps run, and full shutdown returns a failure code.

Text, vision, motion and embeddings use the shared native llama.cpp host described
in the [software architecture](docs/robot/SYSTEM_ARCHITECTURE.md#shared-llamacpp-hosting).
Model Registry/Router select models; native presets own model loading, CPU/GPU
placement and capacity. The Embedder role uses that same service. Application
shutdown leaves its independent systemd unit running. The old Node embedding
service, process manager and local-model start/stop controls are removed.
Shared voice boot and local/remote Whisper STT + Kokoro TTS target selection
remains in `etc/voice-servers.json`.

Event-bus shell and API controls share the process lifecycle in Core's existing
event-bus server module and `logs/run/event-bus.pid`. Stop terminates the recorded
process and its client connections; it does not kill arbitrary port listeners.

After building an update, replace only the running web application with:

```bash
./start.sh --restart-app
```

The existing launcher verifies the build and replaces its web child. Background
services, including model training and inference services, remain unchanged.
This requires a launcher started with the current script. It reports the restart
request; the launcher log records verification and the new server startup.

## Remote Laptop and `systemd --user` Operations

### 1. Supervising Ainekio OS with `systemd --user`

Install the tracked user unit template ([etc/systemd/metahuman.service](etc/systemd/metahuman.service))
into `~/.config/systemd/user/metahuman.service`:

```bash
./start.sh --install-service
systemctl --user daemon-reload
loginctl enable-linger "$USER"
systemctl --user enable --now metahuman.service
```

- Optional environment overrides live in `~/.config/metahuman/service.env`
  (copy from `~/.config/metahuman/service.env.example`).
- `ExecStop` delegates cleanly to `./stop.sh` (cancelling unfinished launches via
  `USR2` and stopping terminal sessions, agents, voice servers, tunnel, and event
  bus once while leaving `llama-cpp.service` untouched).
- Hot web-only deploys (`pnpm build && ./start.sh --restart-app`) signal the active
  launcher in place (`USR1`), keeping `metahuman.service` active without restarting
  background agents or voice servers.

### 2. Remote Service Control Over SSH (`systemctl --user -H`)

Control the full stack remotely from any laptop with SSH key access—no custom
daemon required:

```bash
# Check status across Ainekio OS, Body Control, Freestyle, and llama.cpp
systemctl --user -H greggles@dndiy status \
  metahuman.service ainekio-gateway.service ainekio-freestyle-api.service llama-cpp.service

# Start / stop / restart individual units
systemctl --user -H greggles@dndiy restart metahuman.service
systemctl --user -H greggles@dndiy restart ainekio-gateway.service

# Stream live logs
journalctl --user -H greggles@dndiy -u metahuman.service -f
```

### 3. Zero-Cert Laptop Access (`window.isSecureContext === true`)

Browsers disable `navigator.mediaDevices.getUserMedia()` (voice mic), Web Audio
`AudioWorklet` (Simulator mic), and `navigator.locks` (multi-tab SSE leader
election) on plain `http://<LAN_IP>:4321`, and Core restricts Owner Terminal / Big
Brother escalation to direct loopback requests unless `MH_EXPOSURE_MODE=shared` HTTPS
is configured.

For single-operator laptop work across LAN, tunnel loopback ports over SSH:

```bash
./bin/remote-laptop-tunnel.sh greggles@dndiy
```

Then open on the laptop:
- **Ainekio OS UI & Owner Terminal:** `http://localhost:4321`
- **Body Control Dashboard:** `http://127.0.0.1:8791`
- **Ainekio 3D Simulator (`@freestyle` / `@ainekio`):** `http://127.0.0.1:8792`

Because `localhost` and `127.0.0.1` are Secure Contexts in Chromium/Firefox/Safari,
browser mic capture, Web Audio TTS playback, Simulator `AudioWorklet` mic + `/robot`
WebSocket (`ws://127.0.0.1:8790/robot`), and loopback owner privileges all work
natively with zero TLS certificates and zero LAN port exposure.

### 4. Shared LAN / Tailscale HTTPS Reverse Proxy (Multi-Device / Tablet)

When accessing Ainekio OS directly from phones, tablets, or browsers without an SSH
tunnel, terminate HTTPS on the host via Tailscale Serve or Caddy and set
`~/.config/metahuman/service.env`:

```ini
MH_EXPOSURE_MODE=shared
HOST=127.0.0.1
PORT=4321
MH_ALLOWED_HOSTS=dndiy.tailnet.ts.net
MH_ALLOWED_ORIGINS=https://dndiy.tailnet.ts.net
```

Example Caddy site block (proxying Site on `/` and Body Control `/robot` WSS on the
same HTTPS origin while keeping `/environment` loopback-only):

```caddyfile
dndiy.tailnet.ts.net {
  handle /robot* {
    reverse_proxy 127.0.0.1:8790
  }
  handle {
    reverse_proxy 127.0.0.1:4321
  }
}
```

Or with Tailscale Serve:

```bash
tailscale serve --bg --set-path / http://127.0.0.1:4321
tailscale serve --bg --set-path /robot http://127.0.0.1:8790/robot
```

### 5. Split Compute (`DNDIY` Brain + `Radxa Q6A` Body Control + Laptop)

When Body Control (`ainekio-gateway.service` on `:8790`/`:8791` and
`ainekio-freestyle-api.service` on `:8794`) runs on a robot-local SBC (such as Radxa
Q6A) while Ainekio OS + `35B-A3B` `llama-cpp.service` run on `DNDIY`:

1. Keep Body Control's `/environment` token protected and connect `DNDIY`'s
   Environment Bridge over its built-in SSH forwarder (`etc/environment-bridge.json`
   or **System Settings → Body Control Bridge**):
   - `transport`: `"ssh"`
   - `sshTarget`: `"greggles@<Q6A_LAN_IP>"`
   - `remoteAdapterUrl`: `"ws://127.0.0.1:18790/environment"` (forwards local
     `127.0.0.1:18790` on `DNDIY` to `127.0.0.1:8790` on `Q6A`)
   - `followRobot`: `true` (automatically follows whichever saved Body Control host
     has an active physical or simulated robot)
2. Toggling **Mute Ainekio OS** in Simulator or Body Control (`bridge.enabled: false`)
   puts Active Operator into `dormant` (`Paused by Body Control`) and drops inbound
   observation graph triggers without firing offline `desire-agent` downtime jobs, so
   `@freestyle` motion testing produces zero background LLM or speech activity until
   unmuted.

## Development

```bash
pnpm dev   # or: pnpm --dir apps/site dev
```

The development command runs only the Site dev server. Start optional background
services separately with `./bin/start-services` when needed.

## Mobile

The maintained mobile shell is `apps/react-native`; its build and release
commands are documented in that package.

## Technical Reference

For process ownership, voice server startup, post-auth model activation,
Work Coordinator boot recovery, and shutdown handoffs, see
[docs/technical/systems/startup-and-boot.md](docs/technical/systems/startup-and-boot.md).
