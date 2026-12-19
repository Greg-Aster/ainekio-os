<script lang="ts">
  import type { GraphExecutionMode } from '@metahuman/core/cognitive-graph-contract'
  import type { SvelteFlowGraph } from '../../lib/client/flow-editor/template-converter'
  import {
    inspectAgentCapabilities,
    type BrowserOutputStatus,
    type InspectableGraph,
  } from '../../lib/client/flow-editor/agent-capability-inspector'

  let {
    graph,
    cleanGraphSignature = '',
    onUpdateGraph,
    onSelectNode,
  }: {
    graph: SvelteFlowGraph | null
    cleanGraphSignature?: string
    onUpdateGraph?: (patch: { executionMode?: GraphExecutionMode }) => void
    onSelectNode?: (nodeId: string) => void
  } = $props()

  const inspection = $derived(inspectAgentCapabilities(graph))

  const baselineFingerprint = $derived.by(() => {
    if (!cleanGraphSignature) return null
    try {
      const parsed = JSON.parse(cleanGraphSignature) as InspectableGraph
      return inspectAgentCapabilities(parsed)?.kvPrefixFingerprint ?? null
    } catch {
      return null
    }
  })

  const kvPrefixModified = $derived(
    Boolean(inspection && baselineFingerprint && inspection.kvPrefixFingerprint !== baselineFingerprint),
  )

  const prefixSources = $derived(
    inspection ? inspection.contextSources.filter(source => source.zone === 'prefix') : [],
  )
  const turnSources = $derived(
    inspection ? inspection.contextSources.filter(source => source.zone === 'turn_envelope') : [],
  )

  const outputRows = $derived.by((): Array<{ label: string; detail?: string; status: BrowserOutputStatus }> => {
    if (!inspection) return []
    const o = inspection.outputs
    const imageDetail = o.imageOutput.enabled
      ? [o.imageOutput.showDetections ? 'boxes' : '', o.imageOutput.showDepth ? 'depth' : ''].filter(Boolean).join('+')
      : ''
    return [
      { label: 'Conversation TTS', status: o.conversationTts },
      { label: 'Thinking TTS', status: o.thoughtTts },
      { label: 'Conversation Buffer', status: o.conversationBuffer },
      { label: 'Episodic Memory', status: o.episodicMemory },
      { label: 'Inner Dialogue', status: o.innerDialogue },
      { label: 'Image Output', detail: imageDetail, status: o.imageOutput },
      { label: 'Robot Status', status: o.robotStatus },
    ]
  })

  function outputBadge(status: BrowserOutputStatus): { text: string; tone: 'active' | 'muted' | 'off' } {
    if (status.enabled) return { text: 'Active', tone: 'active' }
    if (status.muted) return { text: 'Muted', tone: 'muted' }
    return { text: 'Off', tone: 'off' }
  }
</script>

{#if inspection}
  <section class="border-b border-slate-700 p-4" aria-label="Agent Capability Composition (Scope 4)">
    <div class="mb-2 flex items-center justify-between gap-2">
      <h4 class="section-title m-0">Agent Capability Composition (Scope 4)</h4>
      <span class="rounded bg-orange-950/60 px-1.5 py-0.5 text-[9px] font-semibold uppercase tracking-wide text-orange-300">Live</span>
    </div>

    <label class="field-label" for="graph-execution-mode">Execution Runtime</label>
    <select
      id="graph-execution-mode"
      class="property-input"
      value={inspection.executionMode}
      onchange={(event) => onUpdateGraph?.({ executionMode: (event.target as HTMLSelectElement).value as GraphExecutionMode })}
    >
      <option value="superstep-graph">Superstep Graph (Legacy Dag/Loop)</option>
      <option value="capability-loop">Direct Capability Loop (ExecutionStore.commitStep)</option>
    </select>

    <div class="mt-3 rounded border border-slate-700 bg-slate-900/70 p-2.5">
      <div class="flex items-center justify-between gap-2">
        <span class="text-[10px] font-semibold uppercase tracking-wide text-slate-400">Reasoning Model</span>
        <button type="button" class="node-link" onclick={() => onSelectNode?.(inspection.model.nodeId)}>
          {inspection.model.label}
        </button>
      </div>
      <div class="mt-1.5 flex flex-wrap gap-x-3 gap-y-1 font-mono text-[11px] text-slate-300">
        <span>role:{inspection.model.role}</span>
        <span>temp:{inspection.model.temperature}</span>
        <span>cache:{inspection.model.cachePrompt ? 'on' : 'off'}</span>
        {#if inspection.model.enableThinking}<span class="text-sky-300">thinking:on</span>{/if}
      </div>
      {#if inspection.matchesToolLoopContract}
        <div class="mt-2 rounded border border-emerald-800/80 bg-emerald-950/40 px-2 py-1 text-[10px] font-medium text-emerald-300">
          6-Tool Embodied LoRA Contract Active
        </div>
      {:else}
        <div class="mt-2 rounded border border-amber-800/80 bg-amber-950/40 px-2 py-1 text-[10px] font-medium text-amber-300">
          Custom Toolset · Tool-Loop LoRA Auto-Bypassed
        </div>
      {/if}
    </div>

    <div class="mt-3 rounded border border-slate-700 bg-slate-900/70 p-2.5">
      <div class="flex items-center justify-between gap-2">
        <span class="text-[10px] font-semibold uppercase tracking-wide text-slate-400">4-Zone KV Prefix</span>
        <code class="rounded bg-slate-800 px-1.5 py-0.5 text-[10px] text-cyan-300">{inspection.kvPrefixFingerprint}</code>
      </div>
      {#if kvPrefixModified}
        <p class="mb-0 mt-1.5 rounded border border-amber-800/80 bg-amber-950/40 px-2 py-1 text-[10px] text-amber-200" role="status">
          KV prefix modified — next turn will re-prefill cold
        </p>
      {:else}
        <p class="mb-0 mt-1 text-[10px] text-emerald-400/90">KV prefix stable against loaded graph snapshot.</p>
      {/if}
    </div>

    <div class="mt-3">
      <div class="sub-heading">Context &amp; History Sources</div>
      {#if inspection.historyPolicy}
        <button type="button" class="source-chip mb-1.5 w-full justify-between" onclick={() => onSelectNode?.(inspection.historyPolicy!.nodeId)}>
          <span>History ({inspection.historyPolicy.mode})</span>
          <span class="font-mono text-[10px] text-cyan-300">
            limit:{inspection.historyPolicy.limit} · stride:{inspection.historyPolicy.blockStride}{inspection.historyPolicy.includeInnerDialogue ? ' · inner' : ''}
          </span>
        </button>
      {/if}
      <div class="grid gap-1.5">
        <div>
          <div class="zone-label text-cyan-300">KV Prefix ({prefixSources.length})</div>
          {#if prefixSources.length === 0}
            <div class="empty-note">No prefix context sources wired.</div>
          {:else}
            <div class="flex flex-wrap gap-1">
              {#each prefixSources as src}
                <button type="button" class="source-chip" title={src.nodeType} onclick={() => onSelectNode?.(src.nodeId)}>{src.label}</button>
              {/each}
            </div>
          {/if}
        </div>
        <div>
          <div class="zone-label text-slate-400">Turn Envelope ({turnSources.length})</div>
          {#if turnSources.length === 0}
            <div class="empty-note">No per-turn sources wired.</div>
          {:else}
            <div class="flex flex-wrap gap-1">
              {#each turnSources as src}
                <button type="button" class="source-chip" title={src.nodeType} onclick={() => onSelectNode?.(src.nodeId)}>{src.label}</button>
              {/each}
            </div>
          {/if}
        </div>
      </div>
    </div>

    <div class="mt-3">
      <div class="sub-heading">Canonically Ordered Tools ({inspection.tools.length})</div>
      {#if inspection.tools.length === 0}
        <div class="empty-note">No native tools attached. Wire Orange Tool Capability nodes into model_router.tools.</div>
      {:else}
        <ol class="m-0 grid list-none gap-1 p-0">
          {#each inspection.tools as tool, index}
            <li class="flex items-center justify-between gap-2 rounded border border-slate-700/80 bg-slate-900/60 px-2 py-1 text-[11px]">
              <span class="flex min-w-0 items-center gap-1.5">
                <span class="font-mono text-[10px] text-orange-400">{index + 1}.</span>
                {#if tool.nodeId}
                  <button type="button" class="node-link truncate font-mono" onclick={() => onSelectNode?.(tool.nodeId!)}>{tool.toolName}</button>
                {:else}
                  <code class="truncate text-slate-200">{tool.toolName}</code>
                {/if}
              </span>
              <span class="shrink-0 rounded px-1 py-0.5 text-[9px] uppercase {tool.canonical ? 'bg-orange-950/60 text-orange-300' : 'bg-amber-950/60 text-amber-300'}">
                {tool.canonical ? 'canonical' : 'custom'}
              </span>
            </li>
          {/each}
        </ol>
      {/if}
    </div>

    <div class="mt-3">
      <div class="sub-heading">Output Destinations</div>
      <div class="grid gap-1">
        {#each outputRows as row}
          {@const badge = outputBadge(row.status)}
          <div class="flex items-center justify-between gap-2 rounded bg-slate-900/50 px-2 py-1 text-[11px]">
            {#if row.status.nodeId}
              <button type="button" class="node-link text-left" onclick={() => onSelectNode?.(row.status.nodeId!)}>
                {row.label}{#if row.detail} <span class="text-[10px] text-slate-500">({row.detail})</span>{/if}
              </button>
            {:else}
              <span class="text-slate-400">{row.label}</span>
            {/if}
            <span class="status-pill status-{badge.tone}">{badge.text}</span>
          </div>
        {/each}
      </div>
    </div>
  </section>
{/if}

<style>
  .section-title { @apply text-xs font-semibold uppercase tracking-wide text-slate-400; }
  .sub-heading { @apply mb-1.5 text-[10px] font-semibold uppercase tracking-wide text-slate-400; }
  .zone-label { @apply mb-1 text-[10px] font-medium; }
  .field-label { @apply mb-1 block text-xs font-medium text-slate-300; }
  .property-input { @apply box-border w-full rounded-md border border-slate-700 bg-slate-900 px-2.5 py-2 text-[12px] text-slate-200; }
  .node-link { @apply cursor-pointer border-0 bg-transparent p-0 text-[11px] font-medium text-blue-300 hover:text-blue-200 hover:underline; }
  .source-chip { @apply inline-flex cursor-pointer items-center gap-1.5 rounded border border-slate-700 bg-slate-900 px-2 py-0.5 text-[10px] text-slate-200 hover:border-blue-500; }
  .empty-note { @apply text-[10px] italic text-slate-500; }
  .status-pill { @apply rounded px-1.5 py-0.5 text-[9px] font-semibold uppercase tracking-wide; }
  .status-active { @apply bg-emerald-950/60 text-emerald-300; }
  .status-muted { @apply bg-amber-950/60 text-amber-300; }
  .status-off { @apply bg-slate-800 text-slate-500; }
</style>
