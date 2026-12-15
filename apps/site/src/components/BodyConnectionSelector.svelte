<script lang="ts">
  import type { EnvironmentBridgeDiagnosticsSnapshot } from '../lib/client/environment-bridge-diagnostics-types';
  interface ConnectionAgent {
    id: string;
    variables: { key: string; value: string | number | boolean | string[] | null }[];
  }
  export let agents: ConnectionAgent[] = [];
  export let connections: EnvironmentBridgeDiagnosticsSnapshot['connections'] = [];
  export let busy = false;
  export let reveal = false;
  export let onConnect: (agent: string, settings: Record<string, string | number | boolean>) => Promise<void>;

  const DEFAULT_SSH_GATEWAY_PORT = 8790;
  const DEFAULT_ONLINE_ADAPTER_URL = 'wss://body.ainek.io/environment';
  const DEFAULT_FORWARDED_ADAPTER_URL = 'ws://127.0.0.1:18790/environment';

  let route = 'local';
  let followRobot = false;
  let initialized = false;
  let localUrl = '';
  let remoteUrl = '';
  let sshTarget = '';
  let sshGatewayPort = DEFAULT_SSH_GATEWAY_PORT;
  let cloudflareHostname = '';
  let accessEnvFile = '';

  function value(id: string, key: string) {
    return agents.find(agent => agent.id === id)?.variables.find(variable => variable.key === key)?.value;
  }

  function parseSshGatewayPort(raw: unknown): number {
    if (raw === '' || raw === null || raw === undefined || typeof raw === 'boolean') {
      return DEFAULT_SSH_GATEWAY_PORT;
    }
    const parsed = typeof raw === 'number' ? raw : Number(String(raw).trim());
    if (!Number.isFinite(parsed)) {
      return DEFAULT_SSH_GATEWAY_PORT;
    }
    const integer = Math.trunc(parsed);
    if (integer < 1) {
      return DEFAULT_SSH_GATEWAY_PORT;
    }
    return Math.min(65535, integer);
  }

  $: hasBridgeAgent = agents.some(agent => agent.id === 'environment-bridge');
  $: if (!hasBridgeAgent) {
    initialized = false;
  } else if (!initialized) {
    localUrl = String(value('environment-bridge', 'adapterUrl') || 'ws://127.0.0.1:8790/environment');
    route = String(value('environment-bridge', 'transport') || 'local');
    remoteUrl = String(value('environment-bridge', 'remoteAdapterUrl') || (route === 'online' ? DEFAULT_ONLINE_ADAPTER_URL : ''));
    sshTarget = String(value('environment-bridge', 'sshTarget') || '');
    sshGatewayPort = parseSshGatewayPort(value('environment-bridge', 'sshGatewayPort'));
    cloudflareHostname = String(value('environment-bridge', 'cloudflareHostname') || '');
    accessEnvFile = String(value('environment-bridge', 'accessEnvFile') || '');
    followRobot = value('environment-bridge', 'followRobot') === true;
    initialized = true;
  }

  function onRouteChange() {
    if (route === 'online' && (!remoteUrl || remoteUrl === DEFAULT_FORWARDED_ADAPTER_URL)) {
      remoteUrl = DEFAULT_ONLINE_ADAPTER_URL;
    } else if ((route === 'ssh' || route === 'cloudflare') && (!remoteUrl || remoteUrl === DEFAULT_ONLINE_ADAPTER_URL)) {
      remoteUrl = DEFAULT_FORWARDED_ADAPTER_URL;
    }
  }

  async function connect() {
    if (busy) return;
    const normalizedPort = parseSshGatewayPort(sshGatewayPort);
    sshGatewayPort = normalizedPort;
    await onConnect('environment-bridge', { adapterUrl: localUrl, remoteAdapterUrl: remoteUrl,
      followRobot, transport: route, sshTarget, sshGatewayPort: normalizedPort, cloudflareHostname, accessEnvFile });
  }

  function revealSection(node: HTMLFormElement, requested: boolean) {
    function update(visible: boolean) {
      if (!visible) return;
      node.scrollIntoView({ block: 'nearest' });
      node.querySelector('select')?.focus({ preventScroll: true });
    }
    update(requested);
    return { update };
  }
</script>

{#if initialized}
  <form id="body-connection" use:revealSection={reveal} class="mt-3 space-y-2 rounded border border-gray-300 p-2 dark:border-gray-700" on:submit|preventDefault={connect}>
    <fieldset disabled={busy} class="space-y-2 disabled:opacity-50">
      <legend class="text-xs font-semibold">Body connection</legend>
      <label class="flex items-center gap-2 text-xs"><input type="checkbox" bind:checked={followRobot} /> Follow active Body Control across saved hosts</label>
      <label class="block text-xs">{followRobot ? 'Saved remote connection' : 'Connection'}
        <select bind:value={route} on:change={onRouteChange} class="mt-1 w-full rounded border bg-white p-2 text-gray-900 dark:bg-gray-950 dark:text-gray-100">
          <option value="local">{followRobot ? "No remote host" : "Local — this computer"}</option>
          <option value="online">Remote — Body Control Online (body.ainek.io)</option>
          <option value="ssh">Remote — SSH</option>
          <option value="cloudflare">Remote — Cloudflare Access</option>
        </select>
      </label>
      {#each connections ?? [] as connection (connection.endpoint)}
        <p class="break-all text-xs">{connection.endpoint} · Body Control: {connection.adapterConnected ? 'connected' : 'disconnected'} · Robot: {connection.connected ? connection.robotId || 'connected' : 'disconnected'} · Bridge: {connection.ready ? 'ready' : connection.active ? 'connecting' : 'not selected'}{connection.error ? ` — ${connection.error}` : ''}</p>
      {/each}
      <p class="text-xs text-gray-500">{followRobot ? 'The local host and saved remote route are watched. Body Control owns robot selection and reports the active robot automatically.' : 'Only the selected connection runs. Body Control must be running on that computer.'}</p>
      {#if route === 'local' || followRobot}
      <label class="block text-xs">Local adapter URL
        <input required type="url" bind:value={localUrl} class="mt-1 w-full rounded border bg-transparent p-2" />
      </label>
      {/if}
      {#if route !== 'local'}
        {#if route === 'online'}
          <label class="block text-xs">Online Body Control adapter URL
            <input required type="url" bind:value={remoteUrl} placeholder="wss://body.ainek.io/environment" class="mt-1 w-full rounded border bg-transparent p-2" />
          </label>
          <p class="text-xs text-gray-500 dark:text-gray-400">Connects directly over TLS WebSocket to Body Control Online on Cloudflare and automatically starts local GPU vision, Freestyle, and standby simulation while Ainekio OS runs.</p>
        {:else}
          {#if route === 'ssh'}
            <label class="block text-xs">SSH destination
              <input bind:value={sshTarget} placeholder="user@hostname or SSH host alias" class="mt-1 w-full rounded border bg-transparent p-2" />
            </label>
            <label class="block text-xs">Gateway port on remote machine
              <input required type="number" min="1" max="65535" bind:value={sshGatewayPort} class="mt-1 w-full rounded border bg-transparent p-2" />
            </label>
            <p class="text-xs text-gray-500 dark:text-gray-400">Set up trusted, noninteractive SSH access from the Ainekio OS machine first. SSH host aliases can specify a user, key and SSH port. This forwards the gateway, not the dashboard.</p>
          {:else}
            <label class="block text-xs">Cloudflare hostname
              <input bind:value={cloudflareHostname} placeholder="Your configured Access TCP hostname" class="mt-1 w-full rounded border bg-transparent p-2" />
            </label>
            <label class="block text-xs">Service token file on Ainekio OS machine
              <input bind:value={accessEnvFile} placeholder="Empty uses existing browser login" class="mt-1 w-full rounded border bg-transparent p-2" />
            </label>
          {/if}
          <label class="block text-xs">Forwarded adapter URL on Ainekio OS machine
            <input type="url" bind:value={remoteUrl} class="mt-1 w-full rounded border bg-transparent p-2" />
          </label>
        {/if}
      {/if}
      <p class="text-xs text-gray-500 dark:text-gray-400">Save and connect applies these settings. Body Control owns which robot is active; MetaHuman automatically follows whichever robot Body Control reports. Manual local mode leaves remote connections stopped.</p>
      <button type="submit" class="rounded bg-gray-900 px-3 py-2 text-xs font-semibold text-white dark:bg-gray-100 dark:text-gray-950">{busy ? 'Connecting…' : 'Save and connect'}</button>
    </fieldset>
  </form>
{/if}
