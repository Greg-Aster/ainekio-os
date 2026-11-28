<script lang="ts">
  import { onDestroy, onMount } from 'svelte'
  import '@xyflow/svelte/dist/style.css'
  import { SvelteFlow, Controls, MiniMap, Background, BackgroundVariant, type Node, type Edge } from '@xyflow/svelte'
  import { apiFetch } from '../../lib/client/api-config'
  import MapNode from './MapNode.svelte'
  import GroupCard from './GroupCard.svelte'
  import GroupFrame from './GroupFrame.svelte'
  import ReadAloud from './ReadAloud.svelte'
  import architectureData from './architecture.json'
  import { buildCanvas, defaultExpandedGroups, type Architecture, type Position } from './canvas-model'

  type MappedFileChange = {
    repo: 'metahuman' | 'ainekio'
    path: string
    displayPath: string
    status: 'modified' | 'added' | 'deleted' | 'renamed' | 'untracked'
    additions: number
    deletions: number
    nodeIds: string[]
    groupIds: string[]
  }

  type ComponentChangeRollup = {
    changedCount: number
    modifiedCount: number
    addedCount: number
    deletedCount: number
    untrackedCount: number
    additions: number
    deletions: number
    files: MappedFileChange[]
  }

  type CommitLensEntry = {
    key: string
    repo: 'metahuman' | 'ainekio'
    sha: string
    shortSha: string
    timestamp: string
    author: string
    subject: string
    files: MappedFileChange[]
    byNode: Record<string, ComponentChangeRollup>
    byGroup: Record<string, ComponentChangeRollup>
    unmappedFiles: MappedFileChange[]
  }

  type LiveNodeFacts = {
    summaryBadges: string[]
    items?: Array<{ label: string; meta?: string; status?: 'ok' | 'warn' | 'error' | 'muted' }>
  }

  type GateViolation = { rule: string; target: string; message: string }

  type LiveSnapshot = {
    generatedAt: string
    repos: {
      metahuman: { available: boolean; branch: string | null; head: string | null; dirtyCount: number }
      ainekio: { available: boolean; branch: string | null; head: string | null; dirtyCount: number }
    }
    workingTree: {
      totalChangedFiles: number
      additions: number
      deletions: number
      files: MappedFileChange[]
      byNode: Record<string, ComponentChangeRollup>
      byGroup: Record<string, ComponentChangeRollup>
      unmappedFiles: MappedFileChange[]
    }
    commits: CommitLensEntry[]
    liveByNode: Record<string, LiveNodeFacts>
    gate: {
      healthy: boolean
      lockedQualificationFiles: number
      lockModifiedInWorkingTree: boolean
      violations: GateViolation[]
    }
  }

  const architecture = architectureData as unknown as Architecture
  const nodeTypes = { mapNode: MapNode, groupCard: GroupCard, groupFrame: GroupFrame }
  const storageKey = 'metahuman-architecture-canvas-v3'
  const layoutVersion = 'software-boundaries-2'
  const colors: Record<string, string> = {
    brain: '#8c73b9', engine: '#5f557b', execution: '#aa91ce', control: '#4da395',
    body: '#b88b48', sensor: '#b88b48', model: '#82749f', provider: '#6a7b93',
    ui: '#5e8cba', human: '#abb9cb', support: '#6a7b93', speech: '#518ba5',
  }
  const lineColors = ['#56d9f5', '#ffbf69', '#bc9cff', '#6ee7a0', '#ff87b2', '#80adff', '#e5dc71', '#ee9aff']

  let nodes = $state<Node[]>([])
  let edges = $state<Edge[]>([])
  let expanded = defaultExpandedGroups(architecture)
  let positions: Record<string, Position> = {}
  let viewport = $state({ x: 36, y: 72, zoom: 0.8 })
  let selected = $state<any>(null)
  let query = $state('')
  let ready = $state(false)
  let status = $state('')

  // Live code & git-diff overlay state
  let liveSnapshot = $state<LiveSnapshot | null>(null)
  let liveLoading = $state(false)
  let liveError = $state('')
  let lens = $state<string>('working') // 'off' | 'working' | commit.key
  let dimUntouched = $state(false)
  let drawerOpen = $state(false)
  let diffModal = $state<{
    open: boolean
    loading: boolean
    title: string
    diff: string
    truncated: boolean
    error: string
  }>({ open: false, loading: false, title: '', diff: '', truncated: false, error: '' })
  let pollTimer: ReturnType<typeof setInterval> | undefined

  let results = $derived(
    query.trim()
      ? architecture.nodes.filter(node =>
          `${node.title} ${node.description} ${JSON.stringify(node.details)} ${node.sourcePaths.join(' ')}`
            .toLowerCase()
            .includes(query.toLowerCase()),
        )
      : [],
  )

  let activeLensData = $derived.by(() => {
    if (!liveSnapshot || lens === 'off') return null
    if (lens === 'working') {
      return {
        label: 'Working tree (uncommitted)',
        commitArg: 'working',
        files: liveSnapshot.workingTree.files,
        byNode: liveSnapshot.workingTree.byNode,
        byGroup: liveSnapshot.workingTree.byGroup,
        unmappedFiles: liveSnapshot.workingTree.unmappedFiles,
      }
    }
    const commit = liveSnapshot.commits.find(item => item.key === lens)
    if (!commit) return null
    return {
      label: `${commit.repo} ${commit.shortSha}: ${commit.subject}`,
      commitArg: commit.sha,
      files: commit.files,
      byNode: commit.byNode,
      byGroup: commit.byGroup,
      unmappedFiles: commit.unmappedFiles,
    }
  })

  let rankedChangedNodes = $derived.by(() => {
    if (!activeLensData) return []
    return Object.entries(activeLensData.byNode)
      .map(([id, rollup]) => ({
        id,
        title: componentTitle(id),
        rollup,
      }))
      .sort((a, b) => b.rollup.deletedCount - a.rollup.deletedCount || b.rollup.changedCount - a.rollup.changedCount)
  })

  let deletedFilesInLens = $derived(activeLensData ? activeLensData.files.filter(f => f.status === 'deleted') : [])

  function redraw() {
    const view = buildCanvas(architecture, expanded, positions)
    const lensRollups = activeLensData
    const hasAnyLensChanges = Boolean(lensRollups && lensRollups.files.length > 0)

    nodes = view.nodes.map(node => {
      const isGroup = Boolean(node.data.isGroup)
      const changeRollup = lensRollups
        ? (isGroup ? lensRollups.byGroup[node.id] : lensRollups.byNode[node.id]) ?? null
        : null
      const liveFacts = !isGroup && liveSnapshot ? liveSnapshot.liveByNode[node.id] ?? null : null
      const dimmed = Boolean(dimUntouched && hasAnyLensChanges && (!changeRollup || changeRollup.changedCount === 0))
      return {
        ...node,
        data: {
          ...node.data,
          changeRollup,
          liveFacts,
          liveBadge: liveFacts?.summaryBadges?.[0] ?? null,
          dimmed,
          onToggle: toggleGroup,
        },
      }
    }) as Node[]

    edges = view.edges.map((edge, index) => ({
      ...edge,
      label: undefined,
      interactionWidth: 28,
      data: { ...edge.data, color: lineColors[index % lineColors.length], baseStyle: edge.style },
    })) as Edge[]

    if (selected?.id && !selected.isConnection) focusNode(selected.id)
  }

  async function refreshLive(initial = false) {
    liveLoading = true
    liveError = ''
    try {
      const response = await apiFetch('/api/architecture/live')
      const payload = await response.json()
      if (!response.ok) throw new Error(payload.error || `HTTP ${response.status}`)
      liveSnapshot = payload as LiveSnapshot
      if (initial) {
        if (liveSnapshot.workingTree.totalChangedFiles > 0) {
          lens = 'working'
        } else if (!liveSnapshot.gate.healthy) {
          drawerOpen = true
        }
      }
      redraw()
    } catch (error) {
      liveError = (error as Error).message || 'Live introspection unavailable'
    } finally {
      liveLoading = false
    }
  }

  async function openFileDiff(file: MappedFileChange) {
    const commitArg = activeLensData?.commitArg ?? 'working'
    diffModal = {
      open: true,
      loading: true,
      title: `${file.displayPath} (${file.status})`,
      diff: '',
      truncated: false,
      error: '',
    }
    try {
      const params = new URLSearchParams({
        repo: file.repo,
        path: file.path,
        commit: commitArg,
      })
      const response = await apiFetch(`/api/architecture/diff?${params}`)
      const payload = await response.json()
      if (!response.ok) throw new Error(payload.error || `HTTP ${response.status}`)
      diffModal = {
        open: true,
        loading: false,
        title: `${file.displayPath} · ${commitArg === 'working' ? 'working tree vs HEAD' : commitArg.slice(0, 8)}`,
        diff: payload.diff || '(No textual diff — file may be newly deleted or binary)',
        truncated: Boolean(payload.truncated),
        error: '',
      }
    } catch (error) {
      diffModal = {
        ...diffModal,
        loading: false,
        error: (error as Error).message || 'Could not load diff',
      }
    }
  }

  function closeDiffModal() {
    diffModal = { ...diffModal, open: false }
  }

  function handleKeydown(event: KeyboardEvent) {
    if (event.key === 'Escape' && diffModal.open) closeDiffModal()
  }

  function save() {
    try {
      localStorage.setItem(storageKey, JSON.stringify({ layoutVersion, expanded: [...expanded], positions, viewport }))
      status = ''
    } catch {
      status = 'Layout could not be saved in this browser.'
    }
  }
  function toggleGroup(id: string) {
    if (expanded.has(id)) expanded.delete(id)
    else expanded.add(id)
    selected = null
    redraw()
    save()
  }
  function expandAll() { expanded = defaultExpandedGroups(architecture); selected = null; redraw(); save() }
  function collapseAll() { expanded = new Set(); selected = null; redraw(); save() }
  function resetLayout() { positions = {}; expanded = defaultExpandedGroups(architecture); selected = null; viewport = { x: 36, y: 72, zoom: 0.8 }; redraw(); save() }
  function selectNode(event: any) { focusNode(event.node.id) }
  function connectionLabel(edge: Edge): string {
    const connections = edge.data?.connections as Architecture['edges'] | undefined
    return connections?.length === 1 ? connections[0].label : `${connections?.length ?? 0} connections`
  }
  function componentTitle(id: string): string {
    return architecture.nodes.find(node => node.id === id)?.title ?? architecture.groups.find(group => group.id === id)?.title ?? id
  }
  function presentEdge(edge: Edge, active: boolean, animate = false): Edge {
    const color = active ? String(edge.data?.color) : '#59687e'
    const bidirectional = Boolean(edge.markerStart)
    return {
      ...edge,
      label: active ? connectionLabel(edge) : undefined,
      class: active ? `connected${animate ? ' flowing' : ''}${animate && bidirectional ? ' flow-both' : ''}` : 'muted',
      zIndex: active ? 1 : 0,
      style: `${edge.data?.baseStyle ?? ''};--connection-color:${color}`,
      labelStyle: `color:${color};border-color:${color}`,
      markerEnd: typeof edge.markerEnd === 'object' ? { ...edge.markerEnd, color } : edge.markerEnd,
      markerStart: typeof edge.markerStart === 'object' ? { ...edge.markerStart, color } : edge.markerStart,
    }
  }
  function connectionDetails(edge: Edge) {
    return (edge.data?.connections as Architecture['edges'] ?? []).map(connection => ({ ...connection, color: edge.data?.color }))
  }
  function focusNode(id: string) {
    const node = nodes.find(node => node.id === id)
    if (!node) return
    let colorIndex = 0
    edges = edges.map(edge => edge.source === id || edge.target === id ? { ...edge, data: { ...edge.data, color: lineColors[colorIndex++ % lineColors.length] } } : edge)
    const connected = edges.filter(edge => edge.source === id || edge.target === id)
    selected = { ...node.data, id, connections: connected.flatMap(connectionDetails) }
    edges = edges.map(edge => presentEdge(edge, edge.source === id || edge.target === id))
  }
  function selectEdge(event: any) {
    const edge = event.edge as Edge
    selected = {
      title: `${componentTitle(edge.source)} ${edge.markerStart ? '↔' : '→'} ${componentTitle(edge.target)}`,
      isConnection: true,
      description: 'The animation illustrates direction, not live traffic.',
      connections: connectionDetails(edge),
    }
    edges = edges.map(item => presentEdge(item, item.id === edge.id, true))
  }
  function selectConnection(id: string) {
    const edge = edges.find(edge => (edge.data?.connections as Architecture['edges'])?.some(connection => connection.id === id))
    if (edge) selectEdge({ edge })
  }
  function clearSelection() { selected = null; redraw() }
  function saveDrag({ nodes: dragged }: { nodes: Node[] }) {
    for (const node of dragged) positions[node.id] = { ...node.position }
    redraw()
    save()
  }
  function detailLines(value: unknown): string[] {
    return Array.isArray(value) ? value : typeof value === 'string' ? value.split('\n').filter(Boolean) : []
  }
  function readingText(item: any): string {
    return [
      item.title,
      item.description,
      ...detailLines(item.details),
      ...(item.sourcePaths?.length ? ['Source locations.', ...item.sourcePaths] : []),
      ...(item.endpoints?.length ? ['Endpoints.', ...item.endpoints] : []),
      ...(item.connections ?? []).map((connection: any) => `${componentTitle(connection.source)} ${connection.bidirectional ? 'and' : 'to'} ${componentTitle(connection.target)}. ${connection.label}`),
    ].filter(Boolean).join('\n\n')
  }
  function findNode(id: string) {
    const source = architecture.nodes.find(node => node.id === id)
    let group = source?.group ?? (architecture.groups.some(g => g.id === id) ? id : null)
    while (group) {
      expanded.add(group)
      group = architecture.groups.find(item => item.id === group)?.parent ?? null
    }
    redraw()
    query = ''
    const node = nodes.find(node => node.id === id)
    if (!node) return
    let x = node.position.x, y = node.position.y, parent = node.parentId
    while (parent) {
      const frame = nodes.find(n => n.id === parent)
      if (!frame) break
      x += frame.position.x
      y += frame.position.y
      parent = frame.parentId
    }
    viewport = { x: 140 - x * 0.85, y: 110 - y * 0.85, zoom: 0.85 }
    focusNode(node.id)
    save()
  }
  function statusCodeBadge(st: MappedFileChange['status']): string {
    return st === 'deleted' ? 'D' : st === 'added' ? 'A' : st === 'untracked' ? '?' : st === 'renamed' ? 'R' : 'M'
  }

  onMount(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(storageKey) ?? 'null')
      if (saved?.layoutVersion === layoutVersion) {
        expanded = new Set(saved.expanded)
        positions = saved.positions ?? {}
        viewport = saved.viewport ?? viewport
      }
    } catch {}
    redraw()
    ready = true
    save()
    void refreshLive(true)
    pollTimer = setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
        void refreshLive(false)
      }
    }, 15_000)
  })

  onDestroy(() => {
    if (pollTimer) clearInterval(pollTimer)
  })
</script>

<svelte:window onkeydown={handleKeydown} />
<svelte:head><title>System architecture · Ainekio OS</title></svelte:head>

<main aria-label="System architecture canvas" style:--label-scale={1 / viewport.zoom}>
  {#if ready}
    <SvelteFlow
      bind:nodes
      bind:edges
      bind:viewport
      {nodeTypes}
      colorMode="dark"
      minZoom={0.1}
      maxZoom={2.5}
      nodesConnectable={false}
      elementsSelectable
      deleteKey={null}
      panOnScroll
      zoomOnScroll={false}
      zoomOnPinch
      panOnDrag
      onnodeclick={selectNode}
      onedgeclick={selectEdge}
      onpaneclick={clearSelection}
      onnodedragstop={saveDrag}
      onmoveend={save}
    >
      <Background variant={BackgroundVariant.Dots} gap={24} size={1} patternColor="#202a37" />
      <Controls showLock={false} position="bottom-left" />
      <MiniMap
        position="bottom-right"
        pannable
        zoomable
        nodeColor={(node) => (node.data?.changeRollup ? '#f59e0b' : colors[String(node.data?.kind)] ?? '#64748b')}
        nodeStrokeColor="#a2b1c3"
        maskColor="rgba(6,11,18,0.68)"
        ariaLabel="Canvas overview map"
      />
    </SvelteFlow>
  {/if}

  <div class="map-tools">
    <div class="search">
      <input aria-label="Find component" bind:value={query} placeholder="Find a component…" autocomplete="off" />
      {#if query}
        <div class="results">
          {#each results as result}<button onclick={() => findNode(result.id)}>{result.title}</button>{/each}
          {#if !results.length}<p>No matching components</p>{/if}
        </div>
      {/if}
    </div>
    <button class="map-action" onclick={expandAll} disabled={nodes.filter(node => node.type === 'groupFrame').length === architecture.groups.length}>Expand all</button>
    <button class="map-action" onclick={collapseAll} disabled={!nodes.some(node => node.type === 'groupFrame')}>Collapse all</button>
    <button class="map-action" onclick={resetLayout}>Reset layout</button>

    {#if liveSnapshot}
      <select
        class="lens-select"
        aria-label="Git diff lens"
        bind:value={lens}
        onchange={() => redraw()}
      >
        <option value="working">Working tree ({liveSnapshot.workingTree.totalChangedFiles} files)</option>
        <option value="off">Clean map (hide diffs)</option>
        {#if liveSnapshot.commits.length > 0}
          <optgroup label="Recent commits">
            {#each liveSnapshot.commits as commit}
              <option value={commit.key}>[{commit.repo}] {commit.shortSha} · {commit.subject.slice(0, 44)}</option>
            {/each}
          </optgroup>
        {/if}
      </select>

      {#if lens !== 'off'}
        <button
          class="map-action"
          class:active-toggle={dimUntouched}
          onclick={() => { dimUntouched = !dimUntouched; redraw() }}
          title="Dim components with zero changes in the selected lens"
        >
          {dimUntouched ? 'Showing changed' : 'Focus changed'}
        </button>
      {/if}

      <button
        class={`gate-pill ${liveSnapshot.gate.healthy ? 'gate-ok' : 'gate-fail'}`}
        onclick={() => { drawerOpen = !drawerOpen }}
        title="Open live changes, unmapped files, and qualification gate status"
      >
        {liveSnapshot.gate.healthy ? `Gate Locked (${liveSnapshot.gate.lockedQualificationFiles})` : `Gate: ${liveSnapshot.gate.violations.length} Violation(s)`}
        {#if activeLensData} · Δ {activeLensData.files.length}{/if}
      </button>
    {/if}

    <button class="map-action" onclick={() => refreshLive(false)} disabled={liveLoading} title="Refresh live code introspection and git diff">
      {liveLoading ? '…' : '↻'}
    </button>
  </div>

  {#if liveError}
    <div class="live-error" role="status">Live code sync: {liveError}</div>
  {/if}

  {#if drawerOpen && liveSnapshot}
    <aside class="changes-drawer" aria-label="Changes and qualification gate">
      <div class="drawer-header">
        <h2>Live Changes & Gate</h2>
        <button class="close" aria-label="Close drawer" onclick={() => { drawerOpen = false }}>×</button>
      </div>

      <div class={`gate-card ${liveSnapshot.gate.healthy ? 'ok' : 'fail'}`}>
        <strong>
          {liveSnapshot.gate.healthy
            ? `Qualification Gate Passing · ${liveSnapshot.gate.lockedQualificationFiles} locked suite(s)`
            : `${liveSnapshot.gate.violations.length} Architecture / Gate Violation(s)`}
        </strong>
        {#if liveSnapshot.gate.lockModifiedInWorkingTree}
          <p class="warn-line">Notice: qualification-lock.json has uncommitted changes in working tree.</p>
        {/if}
        {#each liveSnapshot.gate.violations as violation}
          <div class="violation-row">
            <code>[{violation.rule}] {violation.target}</code>
            <span>{violation.message}</span>
          </div>
        {/each}
      </div>

      <div class="repo-strip">
        <span>metahuman ({liveSnapshot.repos.metahuman.branch ?? 'detached'}@{liveSnapshot.repos.metahuman.head ?? '?'}) · {liveSnapshot.repos.metahuman.dirtyCount} dirty</span>
        {#if liveSnapshot.repos.ainekio.available}
          <span>Ainekio ({liveSnapshot.repos.ainekio.branch ?? 'detached'}@{liveSnapshot.repos.ainekio.head ?? '?'}) · {liveSnapshot.repos.ainekio.dirtyCount} dirty</span>
        {/if}
      </div>

      {#if activeLensData}
        {#if deletedFilesInLens.length > 0}
          <h3>Deleted Files ({deletedFilesInLens.length})</h3>
          {#each deletedFilesInLens as file}
            <button class="file-row deleted" onclick={() => openFileDiff(file)}>
              <span class="st st-deleted">D</span>
              <span class="fp">{file.displayPath}</span>
            </button>
          {/each}
        {/if}

        {#if activeLensData.unmappedFiles.length > 0}
          <h3>Unmapped Files ({activeLensData.unmappedFiles.length})</h3>
          {#each activeLensData.unmappedFiles as file}
            <button class="file-row" onclick={() => openFileDiff(file)}>
              <span class={`st st-${file.status}`}>{statusCodeBadge(file.status)}</span>
              <span class="fp">{file.displayPath}</span>
            </button>
          {/each}
        {/if}

        <h3>Changed Components ({rankedChangedNodes.length})</h3>
        {#if rankedChangedNodes.length === 0}
          <p class="muted-note">No component changes in this lens.</p>
        {/if}
        {#each rankedChangedNodes as entry}
          <button class="comp-row" onclick={() => findNode(entry.id)}>
            <span>{entry.title}</span>
            <small>
              Δ {entry.rollup.changedCount}
              {#if entry.rollup.deletedCount} · {entry.rollup.deletedCount} del{/if}
              {#if entry.rollup.additions || entry.rollup.deletions} (+{entry.rollup.additions} −{entry.rollup.deletions}){/if}
            </small>
          </button>
        {/each}
      {/if}
    </aside>
  {/if}

  {#if status}<div class="save-error" role="status">{status}</div>{/if}

  {#if selected}
    <aside class="details">
      <button class="close" aria-label="Close details" onclick={clearSelection}>×</button>
      <h2>{selected.title}</h2>
      {#key selected}<ReadAloud text={readingText(selected)} />{/key}
      {#if selected.description}<p>{selected.description}</p>{/if}
      {#if selected.isGroup}
        <button class="toggle" onclick={() => toggleGroup(selected.groupId ?? selected.id)}>
          {selected.expanded ? 'Collapse group' : 'Expand group'}
        </button>
      {/if}

      {#if selected.changeRollup?.files?.length}
        <h3>Git Changes ({selected.changeRollup.changedCount} file{selected.changeRollup.changedCount === 1 ? '' : 's'})</h3>
        <p>Click any file below to inspect the exact lines modified or deleted.</p>
        <div class="live-list">
          {#each selected.changeRollup.files as file}
            <button class="file-row" onclick={() => openFileDiff(file)}>
              <span class={`st st-${file.status}`}>{statusCodeBadge(file.status)}</span>
              <span class="fp">{file.displayPath}</span>
              {#if file.additions || file.deletions}
                <small class="stat">+{file.additions} −{file.deletions}</small>
              {/if}
            </button>
          {/each}
        </div>
      {/if}

      {#if selected.liveFacts}
        <h3>Live Code & Configuration</h3>
        <div class="badge-row">
          {#each selected.liveFacts.summaryBadges ?? [] as badge}
            <span class="live-badge">{badge}</span>
          {/each}
        </div>
        {#if selected.liveFacts.items?.length}
          <div class="live-list">
            {#each selected.liveFacts.items as item}
              <div class={`live-item live-${item.status ?? 'ok'}`}>
                <strong>{item.label}</strong>
                {#if item.meta}<span>{item.meta}</span>{/if}
              </div>
            {/each}
          </div>
        {/if}
      {/if}

      {#if selected.connections?.length}
        <h3>{selected.isConnection ? 'Data sent' : 'Connected lines'}</h3>
        {#if !selected.isConnection}<p>Click a line or an entry below to inspect its data flow.</p>{/if}
        {#each selected.connections as connection}
          <button class="connection" style:--line-color={connection.color} onclick={() => selectConnection(connection.id)}>
            <strong>{componentTitle(connection.source)} {connection.bidirectional ? '↔' : '→'} {componentTitle(connection.target)}</strong>
            <span>{connection.label}</span>
            {#if selected.isConnection}<small>{connection.bidirectional ? 'Two-way connection' : 'One-way connection'}</small>{/if}
          </button>
        {/each}
      {/if}

      {#if detailLines(selected.details).length}
        <h3>Details</h3>
        {#each detailLines(selected.details) as detail}<p>{detail}</p>{/each}
      {/if}
      {#if selected.sourcePaths?.length}
        <h3>Source</h3>
        {#each selected.sourcePaths as srcPath}<code>{srcPath}</code>{/each}
      {/if}
      {#if selected.endpoints?.length}
        <h3>Endpoint</h3>
        {#each selected.endpoints as endpoint}<code class="endpoint">{endpoint}</code>{/each}
      {/if}
    </aside>
  {/if}

  {#if diffModal.open}
    <div class="diff-backdrop" role="presentation" onclick={closeDiffModal}>
      <div class="diff-dialog" role="dialog" aria-modal="true" aria-label={diffModal.title} tabindex="-1" onclick={(e) => e.stopPropagation()} onkeydown={() => {}}>
        <header class="diff-header">
          <strong>{diffModal.title}</strong>
          <button class="close" aria-label="Close diff" onclick={closeDiffModal}>×</button>
        </header>
        <div class="diff-body">
          {#if diffModal.loading}
            <p>Loading git diff…</p>
          {:else if diffModal.error}
            <p class="err-text">{diffModal.error}</p>
          {:else}
            <pre>{#each diffModal.diff.split('\n') as line}<span class={line.startsWith('+') && !line.startsWith('+++') ? 'dl-add' : line.startsWith('-') && !line.startsWith('---') ? 'dl-del' : line.startsWith('@@') ? 'dl-hunk' : 'dl-ctx'}>{line}{'\n'}</span>{/each}</pre>
            {#if diffModal.truncated}
              <p class="muted-note">Diff truncated to 350 lines.</p>
            {/if}
          {/if}
        </div>
      </div>
    </div>
  {/if}
</main>

<style>
  :global(body){margin:0;background:#0d131c;color:#dce5ef;font-family:ui-sans-serif,system-ui,-apple-system,sans-serif}
  :global(*){box-sizing:border-box}
  :global(button),:global(input),:global(select){font:inherit}
  :global(button){cursor:pointer}
  :global(button:focus-visible),:global(input:focus-visible),:global(select:focus-visible){outline:2px solid #829fc5;outline-offset:3px}
  main{height:100dvh;width:100%;position:relative;overflow:hidden}
  :global(.svelte-flow){background:#0d131c}
  :global(.svelte-flow__controls){box-shadow:none;border:1px solid #394556;border-radius:6px;overflow:hidden}
  :global(.svelte-flow__controls-button){background:#1b2634;color:#cbd5e1;border-color:#394556;fill:currentColor}
  :global(.svelte-flow__minimap){background:#131e2b;border:1px solid #405066;border-radius:7px;overflow:hidden}
  :global(.svelte-flow__edge.connected .svelte-flow__edge-path){stroke:var(--connection-color)!important;stroke-width:3!important;vector-effect:non-scaling-stroke}
  :global(.svelte-flow__edge.muted){opacity:.18}
  :global(.svelte-flow__edge-label){font-size:calc(14px * var(--label-scale))!important;font-weight:650;line-height:1.4;max-width:calc(250px * var(--label-scale));white-space:normal;text-align:center;padding:calc(6px * var(--label-scale)) calc(10px * var(--label-scale));border:calc(1px * var(--label-scale)) solid;border-radius:calc(6px * var(--label-scale));background:#101b2a!important;box-shadow:0 2px 12px #0009}
  .map-tools{position:absolute;top:16px;left:16px;right:340px;display:flex;flex-wrap:wrap;gap:8px;z-index:5;align-items:center}
  .search{position:relative}
  .search input{width:210px;border:1px solid #394759;background:#16212eee;border-radius:6px;padding:8px 12px;color:#e1e9f4;font-size:12px}
  .search input::placeholder{color:#8b9cb1}
  .map-action,.lens-select{border:1px solid #394759;background:#16212eee;color:#c2d0e0;padding:8px 11px;border-radius:6px;font-size:12px}
  .lens-select{max-width:270px}
  .map-action.active-toggle{border-color:#f59e0b;color:#fde68a;background:#3a280bee}
  .map-action:disabled{opacity:.4;cursor:default}
  .gate-pill{border-radius:6px;padding:8px 12px;font-size:12px;font-weight:650;border:1px solid}
  .gate-ok{background:#0f2e24ee;border-color:#10b981;color:#a7f3d0}
  .gate-fail{background:#3b1319ee;border-color:#ef4444;color:#fecaca}
  .live-error{position:absolute;top:62px;left:16px;z-index:5;padding:6px 10px;border-radius:6px;background:#3b1d1d;border:1px solid #ef4444;color:#fecaca;font-size:11px}
  .results{position:absolute;left:0;right:0;top:41px;max-height:360px;overflow:auto;background:#172331;border:1px solid #405168;border-radius:6px;box-shadow:0 12px 30px #0005;z-index:10}
  .results button{display:block;text-align:left;background:none;border:0;padding:10px 12px;color:#d1deed;width:100%;font-size:12px}
  .results button:hover{background:#26374c}
  .results p{padding:10px;font-size:12px;color:#94a9c3}
  .changes-drawer{position:absolute;left:16px;top:64px;bottom:84px;width:330px;z-index:8;overflow:auto;padding:16px;background:#141e2bf7;border:1px solid #43536a;border-radius:9px;box-shadow:0 12px 36px #0008}
  .drawer-header{display:flex;align-items:center;justify-content:space-between;margin-bottom:12px}
  .drawer-header h2{margin:0;font-size:16px;font-weight:650}
  .gate-card{padding:10px 12px;border-radius:7px;border:1px solid;font-size:12px;margin-bottom:10px}
  .gate-card.ok{background:#0d2920;border-color:#10b981;color:#d1fae5}
  .gate-card.fail{background:#341318;border-color:#ef4444;color:#fee2e2}
  .warn-line{margin:6px 0 0;color:#fde68a;font-size:11px}
  .violation-row{margin-top:8px;padding-top:8px;border-top:1px solid #ffffff1f}
  .violation-row code{display:block;font-size:10px;color:#fca5a5}
  .violation-row span{display:block;font-size:11px;margin-top:2px;color:#ffe4e6}
  .repo-strip{display:flex;flex-direction:column;gap:4px;font-size:11px;color:#94a9c3;padding:8px 10px;background:#0f1722;border-radius:6px;border:1px solid #2b384b}
  .changes-drawer h3{font-size:11px;font-weight:650;text-transform:uppercase;letter-spacing:.05em;color:#8da4c1;margin:16px 0 8px}
  .comp-row{display:flex;justify-content:space-between;align-items:center;gap:8px;width:100%;padding:8px 10px;margin:4px 0;background:#192536;border:1px solid #2f3e53;border-radius:5px;color:#e2ecf7;font-size:12px;text-align:left}
  .comp-row:hover{background:#24354d;border-color:#f59e0b}
  .comp-row small{color:#fcd34d;font-weight:600;white-space:nowrap}
  .file-row{display:flex;align-items:center;gap:7px;width:100%;padding:6px 8px;margin:4px 0;background:#111a27;border:1px solid #2a384b;border-radius:5px;color:#d5e2f2;font-size:11px;text-align:left}
  .file-row:hover{background:#1d2c40;border-color:#60a5fa}
  .file-row.deleted{border-color:#7f1d1d;background:#261216}
  .st{flex:0 0 auto;width:18px;height:18px;display:inline-flex;align-items:center;justify-content:center;border-radius:4px;font-size:10px;font-weight:700}
  .st-modified,.st-renamed{background:#422c09;color:#fde68a}
  .st-added,.st-untracked{background:#0f2f24;color:#86efac}
  .st-deleted{background:#451218;color:#fca5a5}
  .fp{flex:1;min-width:0;overflow-wrap:anywhere;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:10.5px}
  .stat{flex:0 0 auto;color:#9fb2c9;font-size:10px}
  .details{position:absolute;right:16px;top:16px;bottom:190px;width:320px;z-index:8;overflow:auto;padding:20px;background:#172230f5;border:1px solid #43536a;border-radius:9px;box-shadow:0 10px 35px #0005}
  .close{float:right;line-height:1;border:0;background:none;font-size:23px;color:#a8bbd4}
  .details h2{font-size:19px;font-weight:600;margin:6px 25px 14px 0;line-height:1.4}
  .details p{font-size:12px;line-height:1.65;color:#aebfd2}
  .details h3{font-size:11px;font-weight:600;color:#8da4c1;margin:20px 0 8px;text-transform:uppercase;letter-spacing:.04em}
  .details code{display:block;color:#a5cdb9;font-size:10px;line-height:1.8;overflow-wrap:anywhere;margin-bottom:8px}
  .details .endpoint{color:#d5c496}
  .badge-row{display:flex;flex-wrap:wrap;gap:6px;margin-bottom:8px}
  .live-badge{padding:2px 7px;border-radius:4px;font-size:10.5px;font-weight:600;color:#a7f3d0;background:#0f2e24;border:1px solid #10b98155}
  .live-list{max-height:220px;overflow:auto;padding-right:2px}
  .live-item{padding:6px 8px;margin:4px 0;border-radius:5px;background:#101926;border-left:3px solid #34d399;font-size:11px}
  .live-item.live-warn{border-left-color:#f59e0b}
  .live-item.live-error{border-left-color:#ef4444;background:#281317}
  .live-item.live-muted{border-left-color:#64748b;opacity:.8}
  .live-item strong{display:block;color:#e5eef9;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:10.5px}
  .live-item span{display:block;color:#9cb0c9;font-size:10.5px;margin-top:2px}
  .toggle{border:1px solid #4b607d;background:#263b53;color:#d5e4f8;border-radius:5px;padding:8px 12px;font-size:12px}
  .connection{display:block;width:100%;text-align:left;padding:10px 12px;margin:8px 0;border:1px solid #354257;border-left:4px solid var(--line-color);border-radius:5px;background:#101b2a;color:#e1eaf6;cursor:pointer}
  .connection:hover{background:#223249}
  .connection strong{display:block;font-size:13px;line-height:1.5;color:var(--line-color)}
  .connection span{display:block;margin-top:6px;font-size:13px;line-height:1.5}
  .connection small{display:block;margin-top:6px;font-size:11px;color:#aebfd2}
  .save-error{position:absolute;bottom:18px;left:65px;color:#e9bd81;background:#25211b;padding:8px;border-radius:5px;font-size:11px;z-index:4}
  .muted-note{font-size:11px;color:#8fa3bd}
  .err-text{color:#fca5a5;font-size:12px}
  .diff-backdrop{position:fixed;inset:0;z-index:30;background:rgba(4,9,16,.75);display:flex;align-items:center;justify-content:center;padding:24px}
  .diff-dialog{width:min(920px,94vw);max-height:86vh;display:flex;flex-direction:column;background:#0f1722;border:1px solid #465870;border-radius:10px;box-shadow:0 24px 60px #000b}
  .diff-header{display:flex;align-items:center;justify-content:space-between;padding:12px 16px;border-bottom:1px solid #2b394c;font-size:13px}
  .diff-body{padding:14px 16px;overflow:auto;font-size:12px}
  .diff-body pre{margin:0;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11.5px;line-height:1.55;white-space:pre-wrap;overflow-wrap:anywhere}
  .dl-add{color:#86efac;background:rgba(22,163,74,.14);display:inline-block;width:100%}
  .dl-del{color:#fca5a5;background:rgba(220,38,38,.16);display:inline-block;width:100%}
  .dl-hunk{color:#7dd3fc;display:inline-block;width:100%}
  .dl-ctx{color:#cbd5e1}
  @media(max-width:750px){.map-tools{top:10px;left:10px;right:10px}.search input{width:170px}.details{width:280px;right:10px;top:96px;bottom:170px}.changes-drawer{width:290px;top:96px}}
  :global(.svelte-flow__edge.flowing .svelte-flow__edge-path){stroke-dasharray:10 7!important;animation:connection-flow 1s linear infinite}
  :global(.svelte-flow__edge.flow-both .svelte-flow__edge-path){animation:connection-flow 1s linear infinite alternate}
  @keyframes -global-connection-flow{from{stroke-dashoffset:34}to{stroke-dashoffset:0}}
</style>
