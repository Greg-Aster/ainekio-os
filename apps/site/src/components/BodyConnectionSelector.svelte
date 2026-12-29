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

  const DEFAULT_LOCAL_ADAPTER_URL = 'ws://127.0.0.1:8790/environment';

  let initialized = false;
  let localUrl = DEFAULT_LOCAL_ADAPTER_URL;
  let mdnsDiscovery = true;
  let additionalEndpointsText = '';

  function value(id: string, key: string) {
    return agents.find(agent => agent.id === id)?.variables.find(variable => variable.key === key)?.value;
  }

  function normalizeEndpointsText(raw: unknown): string {
    if (Array.isArray(raw)) {
      return raw.map(item => String(item ?? '').trim()).filter(Boolean).join('\n');
    }
    if (typeof raw === 'string') {
      return raw.split(/[\r\n,]+/).map(item => item.trim()).filter(Boolean).join('\n');
    }
    return '';
  }

  $: hasBridgeAgent = agents.some(agent => agent.id === 'environment-bridge');
  $: if (!hasBridgeAgent) {
    initialized = false;
  } else if (!initialized) {
    const configuredLocal = String(value('environment-bridge', 'adapterUrl') ?? '').trim();
    localUrl = configuredLocal || DEFAULT_LOCAL_ADAPTER_URL;
    const rawMdns = value('environment-bridge', 'mdnsDiscovery');
    mdnsDiscovery = rawMdns === undefined || rawMdns === null ? true : Boolean(rawMdns);
    additionalEndpointsText = normalizeEndpointsText(value('environment-bridge', 'additionalEndpoints'));
    initialized = true;
  }

  async function connect() {
    if (busy) return;
    const normalizedLocal = localUrl.trim() || DEFAULT_LOCAL_ADAPTER_URL;
    const normalizedAdditional = normalizeEndpointsText(additionalEndpointsText);
    localUrl = normalizedLocal;
    additionalEndpointsText = normalizedAdditional;
    await onConnect('environment-bridge', {
      adapterUrl: normalizedLocal,
      mdnsDiscovery,
      additionalEndpoints: normalizedAdditional,
    });
  }

  function revealSection(node: HTMLFormElement, requested: boolean) {
    function update(visible: boolean) {
      if (!visible) return;
      node.scrollIntoView({ block: 'nearest' });
      node.querySelector('input')?.focus({ preventScroll: true });
    }
    update(requested);
    return { update };
  }
</script>

{#if initialized}
  <form id="body-connection" use:revealSection={reveal} class="mt-3 space-y-2 rounded border border-gray-300 p-2 dark:border-gray-700" on:submit|preventDefault={connect}>
    <fieldset disabled={busy} class="space-y-2 disabled:opacity-50">
      <legend class="text-xs font-semibold">Body connection</legend>
      {#each connections ?? [] as connection (connection.endpoint)}
        <p class="break-all text-xs">{connection.endpoint}{connection.discovered ? ' (LAN mDNS)' : ''} · Body Control: {connection.adapterConnected ? 'connected' : 'disconnected'} · Robot: {connection.connected ? connection.robotId || 'connected' : 'disconnected'} · Bridge: {connection.ready ? 'ready' : connection.active ? 'connecting' : 'not selected'}{connection.error ? ` — ${connection.error}` : ''}</p>
      {/each}
      <p class="text-xs text-gray-500 dark:text-gray-400">Local loopback is prioritized first, followed by LAN mDNS discovery and any additional private/VPN (<code>ws://</code>) or public (<code>wss://</code>) endpoints. Saved locally in gitignored <code>etc/environment-bridge.json</code>.</p>
      <label class="block text-xs">Primary local adapter URL
        <input required type="url" bind:value={localUrl} placeholder="ws://127.0.0.1:8790/environment" class="mt-1 w-full rounded border bg-transparent p-2" />
      </label>
      <label class="flex items-center gap-2 text-xs">
        <input type="checkbox" bind:checked={mdnsDiscovery} />
        Automatically discover Body Control on LAN (mDNS)
      </label>
      <label class="block text-xs">Additional private / remote endpoints (one per line)
        <textarea rows="2" bind:value={additionalEndpointsText} placeholder="ws://10.77.42.2:8790/environment&#10;wss://host.example/environment" class="mt-1 w-full rounded border bg-transparent p-2 font-mono text-xs"></textarea>
      </label>
      <button type="submit" class="rounded bg-gray-900 px-3 py-2 text-xs font-semibold text-white dark:bg-gray-100 dark:text-gray-950">{busy ? 'Connecting…' : 'Save and connect'}</button>
    </fieldset>
  </form>
{/if}
