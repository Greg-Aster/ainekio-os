<script lang="ts">
  import { activeView, dashboardSection, systemSection, agencySection, currentUserStore } from '../stores/navigation';
  import { onDestroy, onMount } from 'svelte';
  import { readable, type Readable } from 'svelte/store';
  import type { SvelteComponent } from 'svelte';
  import { apiFetch, readJsonSafe } from '../lib/client/api-config';
  import { canWriteMemory, isOwner, policyStore } from '../stores/security-policy';
  
  // Chat and speech delivery are mounted with the application.
  import ChatInterface from './ChatInterface.svelte';
  import TTSQueueConsumer from './TTSQueueConsumer.svelte';
  import { sanitizeCssColor } from './chat/message-discriminator';

  function optionalStore<T>(store: Readable<T> | undefined): Readable<T | null> {
    return store ?? (typeof readable === 'function' ? readable(null) : { subscribe: () => () => {} });
  }

  const safePolicyStore = optionalStore(typeof policyStore !== 'undefined' ? policyStore : undefined);
  const safeCurrentUserStore = optionalStore(typeof currentUserStore !== 'undefined' ? currentUserStore : undefined);
  const safeCanWriteMemory = optionalStore(typeof canWriteMemory !== 'undefined' ? canWriteMemory : undefined);

  let isGuestSession = false;
  let canMutateMemory = false;
  $: {
    const role = (typeof $safePolicyStore !== 'undefined' ? $safePolicyStore?.role : undefined)
      ?? (typeof $safeCurrentUserStore !== 'undefined' ? $safeCurrentUserStore?.role : undefined);
    isGuestSession = role === 'guest' || role === 'anonymous';
    const explicitWrite = typeof $safeCanWriteMemory !== 'undefined' ? $safeCanWriteMemory : null;
    canMutateMemory = typeof explicitWrite === 'boolean' ? explicitWrite : !isGuestSession;
  }

  function hasMemoryWriteAccess(): boolean {
    if (typeof $safeCanWriteMemory === 'boolean') return $safeCanWriteMemory;
    if (typeof canWriteMemory !== 'undefined' && canWriteMemory && typeof canWriteMemory.subscribe === 'function') {
      let value = false;
      canWriteMemory.subscribe(v => { value = Boolean(v); })();
      return value;
    }
    return !isGuestSession;
  }

  function readJson<T = any>(response: Response): Promise<T | null> {
    return typeof readJsonSafe === 'function'
      ? readJsonSafe<T>(response)
      : response.json().catch(() => null);
  }

  const ownerDashboardSections = new Set([
    'agent-catalog',
    'trigger-manager',
  ]);

  $: if (!$isOwner && ownerDashboardSections.has($dashboardSection)) {
    dashboardSection.set('overview');
  }

  const ownerSystemSections = new Set([
    'settings',
    'backend',
    'network',
    'addons',
    'agent-catalog',
    'trigger-manager',
  ]);

  $: if (!$isOwner && ownerSystemSections.has($systemSection)) {
    systemSection.set('chat');
  }

  // Load the selected view through the module loader.
  async function loadComponent(name: string): Promise<typeof SvelteComponent> {
    let module;
    switch (name) {
      case 'Dashboard':
        module = await import('./Dashboard.svelte');
        break;
      case 'TaskManager':
        module = await import('./TaskManager.svelte');
        break;
      case 'ProjectDashboard':
        module = await import('./ProjectDashboard.svelte');
        break;
      case 'MemoryControls':
        module = await import('./MemoryControls.svelte');
        break;
      case 'VoiceSettings':
        module = await import('./VoiceSettings.svelte');
        break;
      case 'TrainingMonitor':
        module = await import('./TrainingMonitor.svelte');
        break;
      case 'TrainingWizard':
        module = await import('./TrainingWizard.svelte');
        break;
      case 'TrainingHistory':
        module = await import('./TrainingHistory.svelte');
        break;
      case 'AutomaticTraining':
        module = await import('./AutomaticTraining.svelte');
        break;
      case 'SystemSettings':
        module = await import('./SystemSettings.svelte');
        break;
      case 'BackendSettings':
        module = await import('./BackendSettings.svelte');
        break;
      case 'SecuritySettings':
        module = await import('./SecuritySettings.svelte');
        break;
      case 'NetworkServerSettings':
        module = await import('./NetworkServerSettings.svelte');
        break;
      case 'ChatSettings':
        module = await import('./ChatSettings.svelte');
        break;
      case 'MemoryEditor':
        module = await import('./MemoryEditor.svelte');
        break;
      case 'EnvironmentTrainingMemory':
        module = await import('./EnvironmentTrainingMemory.svelte');
        break;
      case 'PersonaGenerator':
        module = await import('./PersonaGenerator.svelte');
        break;
      case 'PersonaEditor':
        module = await import('./PersonaEditor.svelte');
        break;
      case 'AddonsManager':
        module = await import('./AddonsManager.svelte');
        break;
      case 'TriggerManagerSettings':
        module = await import('./TriggerManagerSettings.svelte');
        break;
      case 'AgentCatalogSettings':
        module = await import('./AgentCatalogSettings.svelte');
        break;
      case 'ProfileLocation':
        module = await import('./ProfileLocation.svelte');
        break;
      case 'AgencyDashboard':
        module = await import('./AgencyDashboard.svelte');
        break;
      case 'ActiveOperatorDashboard':
        module = await import('./ActiveOperatorDashboard.svelte');
        break;
      case 'SleepDashboard':
        module = await import('./SleepDashboard.svelte');
        break;
      case 'TriggerManagerDashboard':
        module = await import('./TriggerManagerDashboard.svelte');
        break;
      case 'AgentCatalogDashboard':
        module = await import('./AgentCatalogDashboard.svelte');
        break;
      default:
        throw new Error(`Unknown component: ${name}`);
    }

    return module.default as unknown as typeof SvelteComponent;
  }

  // Memory/Events (loaded from /api/memories_all)
  type EventItem = {
    id: string
    timestamp: string
    content: string
    tags?: string[]
    entities?: string[]
    links?: Array<{ type: string; target: string }>
    relPath: string
    validation?: { status?: 'correct' | 'incorrect'; by?: string; timestamp?: string }
    type?: string
    metadata?: Record<string, any>
  }

let events: EventItem[] = []
let tasksTab: Array<{ id: string; title: string; status: string; priority?: string; updated?: string; relPath: string }> = []
let curatedTab: Array<{ name: string; relPath: string }> = []
let aiIngestorMemories: EventItem[] = []
let audioTranscriptMemories: EventItem[] = []
let dreamMemories: EventItem[] = [];
let reflectionMemories: EventItem[] = [];
let curiosityQuestionsTab: Array<{ id: string; question: string; status: string; askedAt: string; relPath: string; seedMemories?: string[]; resolvedAt?: string; answeredAt?: string; skippedAt?: string }> = []
let eventsRead: AbortController | undefined;
let loadingEvents = false
let eventsError: string | null = null

// Pagination and search state
let searchQuery = ''
let currentPage = 1
const itemsPerPage = 50

let personaTab: 'editor' | 'memory' | 'generator' = 'editor'
let memoryTab: 'episodic' | 'reflections' | 'tasks' | 'curated' | 'ai-ingestor' | 'audio' | 'dreams' | 'curiosity' | 'environment-training' = 'episodic'
let trainingTab: 'wizard' | 'automatic' | 'datasets' | 'monitor' = 'datasets'


// Expansion and lazily loaded memory-content state
let expanded: Record<string, boolean> = {}
type MemoryContentState = { status: 'loading' | 'ready' | 'error'; content?: string; error?: string }
let memoryContent: Record<string, MemoryContentState> = {}

// Memory Editor state
let editorOpen = false
let editorRelPath = ''
let editorMemoryType = 'Memory'

function handleOpenSystemTab(event: Event) {
  const tab = (event as CustomEvent<{ tab?: string }>).detail?.tab;
  if (tab === 'backend') {
    systemSection.set('backend');
  }
  activeView.set('system');
}

onMount(() => {
  window.addEventListener('mh-open-system-tab', handleOpenSystemTab as EventListener);
  return () => window.removeEventListener('mh-open-system-tab', handleOpenSystemTab as EventListener);
});


function cancelEventsRead() {
  eventsRead?.abort();
  eventsRead = undefined;
  loadingEvents = false;
}

onDestroy(cancelEventsRead);

async function loadEvents() {
  if ($activeView !== 'persona' || personaTab !== 'memory') return;

  cancelEventsRead();
  const current = new AbortController();
  eventsRead = current;
  loadingEvents = true;
  eventsError = null;
    try {
      // Load all memories (limit=0 means no limit, client-side pagination handles display)
      const res = await apiFetch('/api/memories_all?limit=0', { signal: current.signal });
      const data = await readJson<Record<string, any>>(res);
      if (current.signal.aborted) return;
      if (!res.ok || !data) throw new Error(data?.error || `HTTP ${res.status}`);
      const episodicEvents = Array.isArray(data.episodic) ? data.episodic : [];
      const reflections = Array.isArray(data.reflections) ? data.reflections : [];
      const dreams = Array.isArray(data.dreams) ? data.dreams : [];
      const aiIngestor = Array.isArray(data.aiIngestor) ? data.aiIngestor : [];
      const audio = Array.isArray(data.audio) ? data.audio : [];
      tasksTab = Array.isArray(data.tasks) ? data.tasks : [];
      curatedTab = Array.isArray(data.curated) ? data.curated : [];
      curiosityQuestionsTab = Array.isArray(data.curiosityQuestions) ? data.curiosityQuestions : [];

      events = episodicEvents;
      reflectionMemories = reflections;
      dreamMemories = dreams;
      aiIngestorMemories = aiIngestor;
      audioTranscriptMemories = audio;
      const visibleItems = [
        ...events,
        ...reflectionMemories,
        ...aiIngestorMemories,
        ...audioTranscriptMemories,
        ...dreamMemories,
        ...tasksTab,
        ...curatedTab,
      ];
      const validKeys = new Set(
        visibleItems
          .map((item) => getEventKey(item))
          .filter((key): key is string => Boolean(key))
      );
      expanded = Object.fromEntries(
        Object.entries(expanded).filter(([key]) => validKeys.has(key))
      );
      memoryContent = Object.fromEntries(
        Object.entries(memoryContent).filter(([key]) => validKeys.has(key))
      );
      
    } catch (err) {
      if (!current.signal.aborted) eventsError = (err as Error).message;
    } finally {
      if (eventsRead === current) {
        eventsRead = undefined;
        loadingEvents = false;
      }
  }
}

$: if ($activeView === 'persona' && personaTab === 'memory') {
  if (typeof window !== 'undefined') loadEvents();
} else {
  cancelEventsRead();
}



// Reset sub-tabs when navigating away from parent views
$: if ($activeView !== 'persona') {
  personaTab = 'editor';
}

$: if (isGuestSession && personaTab === 'generator') {
  personaTab = 'editor';
}


$: if (!$isOwner && $activeView === 'training') {
  activeView.set('chat');
}

$: if (!$isOwner && $activeView === 'agency') {
  activeView.set('chat');
}

$: if (!$isOwner && memoryTab === 'environment-training') {
  memoryTab = 'episodic';
}

$: if ($activeView !== 'training') {
  trainingTab = 'datasets';
}

// Reset pagination when switching tabs or searching
$: if (memoryTab || searchQuery !== undefined) {
  currentPage = 1;
}

// Filter function for memories
function filterMemories<T extends { content?: string; tags?: string[]; timestamp?: string }>(items: T[], query: string): T[] {
  if (!query.trim()) return items;
  const q = query.toLowerCase();
  return items.filter(item => {
    const content = (item.content || '').toLowerCase();
    const tags = (item.tags || []).join(' ').toLowerCase();
    return content.includes(q) || tags.includes(q);
  });
}

// Paginate function
function paginate<T>(items: T[], page: number, perPage: number): T[] {
  const start = (page - 1) * perPage;
  return items.slice(start, start + perPage);
}

// Filtered and paginated episodic events
$: filteredEvents = filterMemories(events, searchQuery);
$: paginatedEvents = paginate(filteredEvents, currentPage, itemsPerPage);
$: totalEpisodicPages = Math.ceil(filteredEvents.length / itemsPerPage);

// Filtered and paginated reflections
$: filteredReflections = filterMemories(reflectionMemories, searchQuery);
$: paginatedReflections = paginate(filteredReflections, currentPage, itemsPerPage);
$: totalReflectionPages = Math.ceil(filteredReflections.length / itemsPerPage);

// Filtered and paginated dreams
$: filteredDreams = filterMemories(dreamMemories, searchQuery);
$: paginatedDreams = paginate(filteredDreams, currentPage, itemsPerPage);
$: totalDreamPages = Math.ceil(filteredDreams.length / itemsPerPage);

// Filtered and paginated AI ingestor
$: filteredAiIngestor = filterMemories(aiIngestorMemories, searchQuery);
$: paginatedAiIngestor = paginate(filteredAiIngestor, currentPage, itemsPerPage);
$: totalAiIngestorPages = Math.ceil(filteredAiIngestor.length / itemsPerPage);

// Filtered and paginated audio
$: filteredAudio = filterMemories(audioTranscriptMemories, searchQuery);
$: paginatedAudio = paginate(filteredAudio, currentPage, itemsPerPage);
$: totalAudioPages = Math.ceil(filteredAudio.length / itemsPerPage);

// Get current page info based on active memory tab
$: currentTotalPages = (() => {
  switch (memoryTab) {
    case 'episodic': return totalEpisodicPages;
    case 'reflections': return totalReflectionPages;
    case 'dreams': return totalDreamPages;
    case 'ai-ingestor': return totalAiIngestorPages;
    case 'audio': return totalAudioPages;
    default: return 1;
  }
})();

$: currentTotalItems = (() => {
  switch (memoryTab) {
    case 'episodic': return filteredEvents.length;
    case 'reflections': return filteredReflections.length;
    case 'dreams': return filteredDreams.length;
    case 'ai-ingestor': return filteredAiIngestor.length;
    case 'audio': return filteredAudio.length;
    default: return 0;
  }
})();

function getEventKey(item: { relPath?: string; id?: string; name?: string }): string | null {
  if (item.relPath) return item.relPath;
  if (item.id) return item.id;
  if ('name' in item && typeof item.name === 'string') return item.name;
  return null;
}

function toggleExpanded(item: { relPath?: string; id?: string; name?: string }) {
  const key = getEventKey(item);
  if (!key) return;
  const next = !expanded[key];
  expanded = { ...expanded, [key]: next };
  if (next && item.relPath) {
    loadMemoryContent(item.relPath);
  }
}

function getPreview(content = '', limit = 160): string {
  if (!content) return '';
  return content.length > limit ? `${content.slice(0, limit)}…` : content;
}

// Map dialogueSource identifiers to friendly display labels
function formatDialogueSource(source: string): string {
  const labels: Record<string, string> = {
    'agency-system': '📋 Agency',
    'reflector': '💭 Reflection',
    'curiosity': '❓ Curiosity',
    'dreamer': '🌙 Dream',
    'boredom-observer': '👀 Boredom Observer',
    'boredom-reflection': '💭 Boredom Reflection',
  };
  return labels[source] || source;
}

function openMemoryEditor(relPath: string, type: string = 'Memory') {
  if (!hasMemoryWriteAccess()) return;
  editorRelPath = relPath
  editorMemoryType = type
  editorOpen = true
}

async function handleEditorSaved(event: CustomEvent<{ relPath: string }>) {
  const { relPath } = event.detail;
  delete memoryContent[relPath];
  memoryContent = { ...memoryContent };
  await Promise.all([
    loadEvents(),
    expanded[relPath] ? loadMemoryContent(relPath) : undefined,
  ]);
}

async function loadMemoryContent(relPath: string) {
  let current = memoryContent[relPath];
  if (current && (current.status === 'loading' || current.status === 'ready')) return;

  if (!current) {
    current = { status: 'loading' };
    memoryContent = { ...memoryContent, [relPath]: current };
  } else {
    current.status = 'loading';
    delete current.error;
    delete current.content;
    memoryContent = { ...memoryContent };
  }

  try {
    const res = await apiFetch(`/api/memory-content?relPath=${encodeURIComponent(relPath)}`);
    const data = await readJson<{ success?: boolean; content?: string; error?: string }>(res);
    if (!res.ok || !data?.success) {
      throw new Error(data?.error || `Failed to load memory content (${res.status})`);
    }

    current.status = 'ready';
    current.content = data.content;
    memoryContent = { ...memoryContent };
  } catch (error) {
    current.status = 'error';
    current.error = (error as Error).message;
    delete current.content;
    memoryContent = { ...memoryContent };
  }
}

  // Memory validation
  let saving: Record<string, boolean> = {}
  let deleting: Record<string, boolean> = {}
  async function setValidation(item: EventItem, status: 'correct' | 'incorrect') {
    if (!hasMemoryWriteAccess() || saving[item.relPath]) return
    saving = { ...saving, [item.relPath]: true }
    try {
      const res = await apiFetch('/api/memories/validate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ relPath: item.relPath, status })
      })
      const data = await readJson<{ success?: boolean; error?: string }>(res)
      if (!res.ok || !data?.success) throw new Error(data?.error || `Failed to set validation (${res.status})`)
      cancelEventsRead()
      const validated = (memory: EventItem) => memory.relPath === item.relPath
        ? { ...memory, validation: { status } } : memory
      events = events.map(validated)
      reflectionMemories = reflectionMemories.map(validated)
      dreamMemories = dreamMemories.map(validated)
      aiIngestorMemories = aiIngestorMemories.map(validated)
      audioTranscriptMemories = audioTranscriptMemories.map(validated)
    } catch (e) {
      console.error(e)
      alert((e as Error).message)
    } finally {
      delete saving[item.relPath]
      saving = { ...saving }
    }
  }

  async function deleteMemory(item: EventItem) {
    if (!hasMemoryWriteAccess() || deleting[item.relPath]) return
    deleting = { ...deleting, [item.relPath]: true }
    try {
      const res = await apiFetch('/api/memories/delete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ relPath: item.relPath })
      })
      const data = await readJson<{ success?: boolean; error?: string }>(res)
      if (!res.ok || !data?.success) throw new Error(data?.error || `Failed to delete memory (${res.status})`)
      cancelEventsRead()
      events = events.filter(e => e.relPath !== item.relPath)
      reflectionMemories = reflectionMemories.filter(e => e.relPath !== item.relPath)
      dreamMemories = dreamMemories.filter(e => e.relPath !== item.relPath)
      aiIngestorMemories = aiIngestorMemories.filter(e => e.relPath !== item.relPath)
      audioTranscriptMemories = audioTranscriptMemories.filter(e => e.relPath !== item.relPath)
      delete expanded[item.relPath]
      expanded = { ...expanded }
      delete memoryContent[item.relPath]
      memoryContent = { ...memoryContent }
    } catch (e) {
      console.error(e)
      alert((e as Error).message)
    } finally {
      delete deleting[item.relPath]
      deleting = { ...deleting }
    }
  }

  function onMinusClick(item: EventItem) {
    // Fast delete without confirmation per user request
    void deleteMemory(item)
  }

</script>

<div class="flex flex-col h-full w-full overflow-hidden">
  <TTSQueueConsumer />
  {#if $activeView === 'chat' || $activeView === 'terminal'}
    <ChatInterface terminalSelected={$activeView === 'terminal'} />
  {:else if $activeView === 'dashboard'}
    <div class="view-container">
      <div class="view-header">
        <h2 class="view-title">📊 Dashboard</h2>
        <p class="view-subtitle">Overview and tasks</p>
      </div>
      <div class="view-content">
        <div class="tab-group">
          <button class="tab-button {$dashboardSection === 'overview' ? 'active' : ''}" on:click={() => dashboardSection.set('overview')}>Overview</button>
          <button class="tab-button {$dashboardSection === 'tasks' ? 'active' : ''}" on:click={() => dashboardSection.set('tasks')}>Tasks</button>
          <button class="tab-button {$dashboardSection === 'sleep' ? 'active' : ''}" on:click={() => dashboardSection.set('sleep')}>Sleep</button>
          {#if $isOwner}
            <button class="tab-button {$dashboardSection === 'agent-catalog' ? 'active' : ''}" on:click={() => dashboardSection.set('agent-catalog')}>Agent Catalog</button>
            <button class="tab-button {$dashboardSection === 'trigger-manager' ? 'active' : ''}" on:click={() => dashboardSection.set('trigger-manager')}>Trigger Manager</button>
          {/if}
        </div>
        {#if $dashboardSection === 'overview'}
          {#await loadComponent('Dashboard')}
            <div class="flex items-center justify-center p-8 text-gray-400 dark:text-gray-500 text-sm animate-pulse">Loading dashboard...</div>
          {:then Component}
            <svelte:component this={Component} />
          {:catch error}
            <p class="view-error" role="alert">Could not load this view: {error.message}</p>
          {/await}
        {:else if $dashboardSection === 'tasks'}
          {#await loadComponent('TaskManager')}
            <div class="flex items-center justify-center p-8 text-gray-400 dark:text-gray-500 text-sm animate-pulse">Loading tasks...</div>
          {:then Component}
            <svelte:component this={Component} />
          {:catch error}
            <p class="view-error" role="alert">Could not load this view: {error.message}</p>
          {/await}
        {:else if $dashboardSection === 'sleep'}
          {#await loadComponent('SleepDashboard')}
            <div class="flex items-center justify-center p-8 text-gray-400 dark:text-gray-500 text-sm animate-pulse">Loading Sleep…</div>
          {:then Component}
            <svelte:component this={Component} />
          {:catch error}
            <p class="view-error" role="alert">Could not load this view: {error.message}</p>
          {/await}
        {:else if $dashboardSection === 'agent-catalog' && $isOwner}
          {#await loadComponent('AgentCatalogDashboard')}
            <div class="flex items-center justify-center p-8 text-gray-400 dark:text-gray-500 text-sm animate-pulse">Loading Agent Catalog…</div>
          {:then Component}
            <svelte:component this={Component} />
          {:catch error}
            <p class="view-error" role="alert">Could not load this view: {error.message}</p>
          {/await}
        {:else if $dashboardSection === 'trigger-manager' && $isOwner}
          {#await loadComponent('TriggerManagerDashboard')}
            <div class="flex items-center justify-center p-8 text-gray-400 dark:text-gray-500 text-sm animate-pulse">Loading Trigger Manager…</div>
          {:then Component}
            <svelte:component this={Component} />
          {:catch error}
            <p class="view-error" role="alert">Could not load this view: {error.message}</p>
          {/await}
        {/if}
      </div>
    </div>
  {:else if $activeView === 'voice'}
    <div class="view-container">
      <div class="view-header">
        <h2 class="view-title">🎤 Voice</h2>
        <p class="view-subtitle">Speech settings</p>
      </div>
      <div class="view-content">
          {#await loadComponent('VoiceSettings')}
            <div class="flex items-center justify-center p-8 text-gray-400 dark:text-gray-500 text-sm animate-pulse">Loading settings...</div>
          {:then Component}
            <svelte:component this={Component} />
          {:catch error}
            <p class="view-error" role="alert">Could not load this view: {error.message}</p>
          {/await}
      </div>
    </div>
  {:else if $activeView === 'training' && $isOwner}
    <div class="view-container">
      <div class="view-header">
        <h2 class="view-title">🧠 AI Training</h2>
        <p class="view-subtitle">Build, run, and monitor model training</p>
      </div>
      <div class="view-content">
        <div class="tab-group">
          <button class="tab-button {trainingTab === 'wizard' ? 'active' : ''}" on:click={() => trainingTab = 'wizard'}>🧙 Training Wizard</button>
          <button class="tab-button {trainingTab === 'automatic' ? 'active' : ''}" on:click={() => trainingTab = 'automatic'}>⚙️ Automatic Training</button>
          <button class="tab-button {trainingTab === 'datasets' ? 'active' : ''}" on:click={() => trainingTab = 'datasets'}>📜 Training History</button>
          <button class="tab-button {trainingTab === 'monitor' ? 'active' : ''}" on:click={() => trainingTab = 'monitor'}>📡 Training Monitor</button>
        </div>
        {#if trainingTab === 'wizard'}
          {#await loadComponent('TrainingWizard')}
            <div class="flex items-center justify-center p-8 text-gray-400 dark:text-gray-500 text-sm animate-pulse">Loading training wizard...</div>
          {:then Component}
            <svelte:component this={Component} on:history={() => trainingTab = 'datasets'} />
          {:catch error}
            <p class="view-error" role="alert">Could not load this view: {error.message}</p>
          {/await}
        {:else if trainingTab === 'automatic'}
          {#await loadComponent('AutomaticTraining')}
            <div class="flex items-center justify-center p-8 text-gray-400 dark:text-gray-500 text-sm animate-pulse">Loading automatic training settings...</div>
          {:then Component}
            <svelte:component this={Component} />
          {:catch error}
            <p class="view-error" role="alert">Could not load this view: {error.message}</p>
          {/await}
        {:else if trainingTab === 'datasets'}
          {#await loadComponent('TrainingHistory')}
            <div class="flex items-center justify-center p-8 text-gray-400 dark:text-gray-500 text-sm animate-pulse">Loading training history...</div>
          {:then Component}
            <svelte:component this={Component} />
          {:catch error}
            <p class="view-error" role="alert">Could not load this view: {error.message}</p>
          {/await}
        {:else if trainingTab === 'monitor'}
          {#await loadComponent('TrainingMonitor')}
            <div class="flex items-center justify-center p-8 text-gray-400 dark:text-gray-500 text-sm animate-pulse">Loading training monitor...</div>
          {:then Component}
            <svelte:component this={Component} />
          {:catch error}
            <p class="view-error" role="alert">Could not load this view: {error.message}</p>
          {/await}
        {/if}
      </div>
    </div>
  {:else if $activeView === 'persona'}
    <div class="view-container">
      <div class="view-header">
        <h2 class="view-title">👤 Persona</h2>
        <p class="view-subtitle">Identity, personality & memory</p>
      </div>
      <div class="view-content">
        <div class="tab-group">
          <button class="tab-button {personaTab==='editor' ? 'active' : ''}" on:click={() => personaTab='editor'}>Editor</button>
          <button class="tab-button {personaTab==='memory' ? 'active' : ''}" on:click={() => personaTab='memory'}>Memory</button>
          {#if !isGuestSession}
            <button class="tab-button {personaTab==='generator' ? 'active' : ''}" on:click={() => personaTab='generator'}>Generator</button>
          {/if}
        </div>
        {#if personaTab === 'editor'}
          <div class="h-[calc(100vh-200px)] min-h-[500px] overflow-hidden">
            {#await loadComponent('PersonaEditor')}
              <div class="flex items-center justify-center p-8 text-gray-400 dark:text-gray-500 text-sm animate-pulse">Loading persona editor...</div>
            {:then Component}
              <svelte:component this={Component} />
            {:catch error}
              <p class="view-error" role="alert">Could not load this view: {error.message}</p>
            {/await}
          </div>
        {:else if personaTab === 'memory'}
          <div class="memory-section">
            {#await loadComponent('MemoryControls')}
              <div class="flex items-center justify-center p-8 text-gray-400 dark:text-gray-500 text-sm animate-pulse">Loading memory controls...</div>
            {:then Component}
              <svelte:component this={Component} />
            {:catch error}
              <p class="view-error" role="alert">Could not load this view: {error.message}</p>
            {/await}
          </div>
          <div class="tab-group">
            <button class="tab-button {memoryTab==='episodic' ? 'active' : ''}" on:click={() => memoryTab='episodic'}>Episodic</button>
            <button class="tab-button {memoryTab==='reflections' ? 'active' : ''}" on:click={() => memoryTab='reflections'}>Reflections</button>
            <button class="tab-button {memoryTab==='tasks' ? 'active' : ''}" on:click={() => memoryTab='tasks'}>Tasks</button>
            <button class="tab-button {memoryTab==='curated' ? 'active' : ''}" on:click={() => memoryTab='curated'}>Curated</button>
            <button class="tab-button {memoryTab==='ai-ingestor' ? 'active' : ''}" on:click={() => memoryTab='ai-ingestor'}>Inbox Imports</button>
            <button class="tab-button {memoryTab==='audio' ? 'active' : ''}" on:click={() => memoryTab='audio'}>Audio</button>
            <button class="tab-button {memoryTab==='dreams' ? 'active' : ''}" on:click={() => memoryTab='dreams'}>Dreams 💭</button>
            <button class="tab-button {memoryTab==='curiosity' ? 'active' : ''}" on:click={() => memoryTab='curiosity'}>Curiosity ❓</button>
            {#if $isOwner}
              <button class="tab-button {memoryTab==='environment-training' ? 'active' : ''}" on:click={() => memoryTab='environment-training'}>Environment Training</button>
            {/if}
          </div>

          <!-- Search and Pagination Controls -->
          {#if !['tasks', 'curated', 'curiosity', 'environment-training'].includes(memoryTab)}
            <div class="flex justify-between items-center gap-4 mb-4 p-3 bg-black/[0.02] dark:bg-white/[0.03] rounded-lg border border-black/[0.06] dark:border-white/[0.08]">
              <div class="relative flex-1 max-w-[400px]">
                <svg class="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400 pointer-events-none" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                  <circle cx="11" cy="11" r="8"/>
                  <path d="m21 21-4.35-4.35"/>
                </svg>
                <input
                  type="text"
                  placeholder="Search memories..."
                  bind:value={searchQuery}
                  class="w-full py-2 pl-9 pr-8 border border-gray-300 dark:border-gray-600 rounded-md text-sm bg-white dark:bg-gray-800 text-gray-900 dark:text-gray-100 transition-all focus:outline-none focus:border-violet-600 focus:ring-[3px] focus:ring-violet-600/10"
                />
                {#if searchQuery}
                  <button class="absolute right-2 top-1/2 -translate-y-1/2 w-5 h-5 border-none bg-gray-200 dark:bg-gray-600 rounded-full cursor-pointer text-sm text-gray-500 dark:text-gray-400 flex items-center justify-center hover:bg-gray-300 dark:hover:bg-gray-500" on:click={() => searchQuery = ''}>×</button>
                {/if}
              </div>
              <div class="flex items-center gap-2">
                {#if currentTotalItems > 0}
                  <span class="text-xs text-gray-500 dark:text-gray-400 whitespace-nowrap">
                    {currentTotalItems} {currentTotalItems === 1 ? 'memory' : 'memories'}
                    {#if searchQuery}(filtered){/if}
                  </span>
                {/if}
              </div>
            </div>

            {#if currentTotalPages > 1}
              <div class="flex justify-center items-center gap-2 mb-4 p-2 bg-black/[0.02] dark:bg-white/[0.03] rounded-lg">
                <button
                  class="px-3 py-1.5 border border-gray-300 dark:border-gray-600 rounded-md bg-white dark:bg-gray-800 text-gray-700 dark:text-gray-300 text-sm font-medium cursor-pointer transition-all hover:enabled:bg-gray-100 dark:hover:enabled:bg-gray-700 hover:enabled:border-gray-400 dark:hover:enabled:border-gray-500 disabled:opacity-50 disabled:cursor-not-allowed"
                  on:click={() => currentPage = 1}
                  disabled={currentPage === 1}
                  title="First page"
                >««</button>
                <button
                  class="px-3 py-1.5 border border-gray-300 dark:border-gray-600 rounded-md bg-white dark:bg-gray-800 text-gray-700 dark:text-gray-300 text-sm font-medium cursor-pointer transition-all hover:enabled:bg-gray-100 dark:hover:enabled:bg-gray-700 hover:enabled:border-gray-400 dark:hover:enabled:border-gray-500 disabled:opacity-50 disabled:cursor-not-allowed"
                  on:click={() => currentPage = Math.max(1, currentPage - 1)}
                  disabled={currentPage === 1}
                  title="Previous page"
                >«</button>

                <span class="px-3 text-sm text-gray-600 dark:text-gray-400 font-medium">
                  Page {currentPage} of {currentTotalPages}
                </span>

                <button
                  class="px-3 py-1.5 border border-gray-300 dark:border-gray-600 rounded-md bg-white dark:bg-gray-800 text-gray-700 dark:text-gray-300 text-sm font-medium cursor-pointer transition-all hover:enabled:bg-gray-100 dark:hover:enabled:bg-gray-700 hover:enabled:border-gray-400 dark:hover:enabled:border-gray-500 disabled:opacity-50 disabled:cursor-not-allowed"
                  on:click={() => currentPage = Math.min(currentTotalPages, currentPage + 1)}
                  disabled={currentPage === currentTotalPages}
                  title="Next page"
                >»</button>
                <button
                  class="px-3 py-1.5 border border-gray-300 dark:border-gray-600 rounded-md bg-white dark:bg-gray-800 text-gray-700 dark:text-gray-300 text-sm font-medium cursor-pointer transition-all hover:enabled:bg-gray-100 dark:hover:enabled:bg-gray-700 hover:enabled:border-gray-400 dark:hover:enabled:border-gray-500 disabled:opacity-50 disabled:cursor-not-allowed"
                  on:click={() => currentPage = currentTotalPages}
                  disabled={currentPage === currentTotalPages}
                  title="Last page"
                >»»</button>
              </div>
            {/if}
          {/if}

          {#if memoryTab==='environment-training' && $isOwner}
            {#await loadComponent('EnvironmentTrainingMemory')}
              <div class="loading-state">Loading environment decisions...</div>
            {:then Component}
              <svelte:component this={Component} />
            {:catch error}
              <p class="view-error" role="alert">Could not load this view: {error.message}</p>
            {/await}
          {:else if loadingEvents}
          <div class="loading-state">Loading memories...</div>
        {:else if eventsError}
          <div class="empty-state">
            <div class="empty-icon">⚠️</div>
            <div class="empty-title">Failed to load memories</div>
            <div class="empty-description">{eventsError}</div>
            <button class="tab-button" on:click={loadEvents}>Retry loading memories</button>
          </div>
        {:else if memoryTab==='episodic' && events.length === 0}
          <div class="empty-state">
            <div class="empty-icon">🧩</div>
            <div class="empty-title">No memories yet</div>
            <div class="empty-description">
              Capture observations using the <code>mh capture</code> command
            </div>
          </div>
        {:else if memoryTab==='episodic'}
          <div class="flex flex-col gap-4">
            {#each paginatedEvents as event}
              {@const key = getEventKey(event)}
              {@const isOpen = key ? !!expanded[key] : false}
              <div class="event-card">
                <div class="event-card-header">
                  <button
                    class="flex-1 flex items-center gap-2 bg-transparent border-0 p-0 m-0 cursor-pointer text-left font-[inherit] focus-visible:outline-2 focus-visible:outline-blue-500/60 focus-visible:outline-offset-2"
                    type="button"
                    on:click={() => toggleExpanded(event)}
                    aria-expanded={isOpen}
                  >
                    <span class="event-card-title">{getPreview(event.content)}</span>
                    <span class="text-xs text-gray-500 dark:text-gray-400" aria-hidden="true">{isOpen ? '▲' : '▼'}</span>
                    <span class="sr-only">{isOpen ? 'Collapse memory' : 'Expand memory'}</span>
                  </button>
                  {#if canMutateMemory}
                    <div class="flex gap-1">
                      <button class="w-7 h-7 rounded-md border border-blue-600/30 bg-white dark:bg-white/5 font-bold cursor-pointer transition-all hover:scale-105 hover:bg-blue-50 dark:hover:bg-blue-900/20 text-blue-600 disabled:opacity-50 disabled:cursor-not-allowed" title="Edit memory" on:click|stopPropagation={() => openMemoryEditor(event.relPath, 'Memory')}>
                        <svg class="w-3 h-3 mx-auto" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                          <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z"/>
                        </svg>
                      </button>
                      <button class="w-7 h-7 rounded-md border border-green-600/30 bg-white dark:bg-white/5 font-bold cursor-pointer transition-all hover:scale-105 hover:bg-green-50 dark:hover:bg-green-900/20 text-green-600 disabled:opacity-50 disabled:cursor-not-allowed" title="Mark as correct" on:click={() => setValidation(event, 'correct')} disabled={saving[event.relPath] || event.validation?.status === 'correct'}>+
                      </button>
                      <button class="w-7 h-7 rounded-md border border-red-600/30 bg-white dark:bg-white/5 font-bold cursor-pointer transition-all hover:scale-105 hover:bg-red-50 dark:hover:bg-red-900/20 text-red-600 disabled:opacity-50 disabled:cursor-not-allowed" title="Delete memory" on:click={() => onMinusClick(event)} disabled={deleting[event.relPath]}>−
                      </button>
                    </div>
                  {/if}
                </div>
                {#if isOpen}
                  {#if event.relPath}
                    {#if memoryContent[event.relPath]?.status === 'loading'}
                      <div class="event-body loading">Loading full memory…</div>
                    {:else if memoryContent[event.relPath]?.status === 'error'}
                      <div class="event-body error">Failed to load memory: {memoryContent[event.relPath]?.error}</div>
                    {:else}
                      <div class="event-body">
                        <pre>{memoryContent[event.relPath]?.content ?? event.content}</pre>
                      </div>
                    {/if}
                  {:else}
                    <div class="event-body">
                      <pre>{event.content}</pre>
                    </div>
                  {/if}
                {/if}
                <div class="event-card-meta">
                  <div class="event-card-time">{new Date(event.timestamp).toLocaleString()}</div>
                  {#if event.validation?.status}
                    <div class="event-valid {event.validation.status}">{event.validation.status}</div>
                  {/if}
                </div>
              </div>
            {/each}
          </div>
        {:else if memoryTab==='reflections'}
          <div class="events-list">
            {#if reflectionMemories.length === 0}
              <div class="empty-state">
                <div class="empty-icon">🪞</div>
                <div class="empty-title">No reflections yet</div>
                <div class="empty-description">
                  Reflections are generated by Mind Wandering and other inner-dialogue agents. Manage Mind Wandering in System → Agent Catalog.
                </div>
              </div>
            {:else}
              {#each paginatedReflections as event}
                {@const key = getEventKey(event)}
                {@const isOpen = key ? !!expanded[key] : false}
                {@const displayColor = sanitizeCssColor(event.metadata?.displayColor)}
                {@const dialogueSource = event.metadata?.dialogueSource || ''}
                <div class="event-card">
                  <div class="event-card-header">
                    <button
                      class="event-title-button"
                      type="button"
                      on:click={() => toggleExpanded(event)}
                      aria-expanded={isOpen}
                    >
                      {#if dialogueSource}
                        <span class="dialogue-source-badge" style={displayColor ? `background-color: ${displayColor}` : ''}>{formatDialogueSource(dialogueSource)}</span>
                      {/if}
                      <span class="event-card-title" style={displayColor ? `color: ${displayColor}` : ''}>{getPreview(event.content)}</span>
                      <span class="event-toggle-icon" aria-hidden="true">{isOpen ? '▲' : '▼'}</span>
                      <span class="sr-only">{isOpen ? 'Collapse memory' : 'Expand memory'}</span>
                    </button>
                    {#if canMutateMemory}
                      <div class="validation-controls">
                        <button class="val-btn edit" title="Edit reflection" on:click|stopPropagation={() => openMemoryEditor(event.relPath, 'Reflection')}>
                          <svg class="w-3 h-3" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                            <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z"/>
                          </svg>
                        </button>
                        <button class="val-btn good" title="Mark as correct" on:click={() => setValidation(event, 'correct')} disabled={saving[event.relPath] || event.validation?.status === 'correct'}>+
                        </button>
                        <button class="val-btn bad" title="Delete memory" on:click={() => onMinusClick(event)} disabled={deleting[event.relPath]}>−
                        </button>
                      </div>
                    {/if}
                  </div>
                  {#if isOpen}
                    {#if event.relPath}
                      {#if memoryContent[event.relPath]?.status === 'loading'}
                        <div class="event-body loading">Loading reflection…</div>
                      {:else if memoryContent[event.relPath]?.status === 'error'}
                        <div class="event-body error">Failed to load reflection: {memoryContent[event.relPath]?.error}</div>
                      {:else}
                        <div class="event-body">
                          <pre>{memoryContent[event.relPath]?.content ?? event.content}</pre>
                        </div>
                      {/if}
                    {:else}
                      <div class="event-body">
                        <pre>{event.content}</pre>
                      </div>
                    {/if}
                  {/if}
                  <div class="event-card-meta">
                    <div class="event-card-time">{new Date(event.timestamp).toLocaleString()}</div>
                    {#if event.validation?.status}
                      <div class="event-valid {event.validation.status}">{event.validation.status}</div>
                    {/if}
                  </div>
                </div>
              {/each}
            {/if}
          </div>
        {:else if memoryTab==='tasks'}
          <div class="events-list">
            {#each tasksTab as t}
              {@const key = getEventKey(t)}
              {@const isOpen = key ? !!expanded[key] : false}
              <div class="event-card">
                <div class="event-card-header">
                  <button
                    class="event-title-button"
                    type="button"
                    on:click={() => toggleExpanded(t)}
                    aria-expanded={isOpen}
                  >
                    <span class="event-card-title">{getPreview(t.title, 200)}</span>
                    <span class="event-toggle-icon" aria-hidden="true">{isOpen ? '▲' : '▼'}</span>
                    <span class="sr-only">{isOpen ? 'Collapse memory' : 'Expand memory'}</span>
                  </button>
                </div>
                {#if isOpen}
                  {#if t.relPath}
                    {#if memoryContent[t.relPath]?.status === 'loading'}
                      <div class="event-body loading">Loading task content…</div>
                    {:else if memoryContent[t.relPath]?.status === 'error'}
                      <div class="event-body error">Failed to load task: {memoryContent[t.relPath]?.error}</div>
                    {:else}
                      <div class="event-body">
                        <pre>{memoryContent[t.relPath]?.content ?? JSON.stringify(t, null, 2)}</pre>
                      </div>
                    {/if}
                  {:else}
                    <div class="event-body">
                      <pre>{JSON.stringify(t, null, 2)}</pre>
                    </div>
                  {/if}
                {/if}
                <div class="event-card-meta">
                  <div class="event-card-time">{t.updated ? new Date(t.updated).toLocaleString() : ''}</div>
                  <div class="event-valid">{t.status}{t.priority ? ` • ${t.priority}` : ''}</div>
                </div>
              </div>
            {/each}
            {#if tasksTab.length === 0}
              <div class="empty-state"><div class="empty-title">No active tasks</div></div>
            {/if}
          </div>
        {:else if memoryTab==='curated'}
          <div class="events-list">
            {#each curatedTab as c}
              {@const key = getEventKey(c)}
              {@const isOpen = key ? !!expanded[key] : false}
              <div class="event-card">
                <div class="event-card-header">
                  <button
                    class="event-title-button"
                    type="button"
                    on:click={() => toggleExpanded(c)}
                    aria-expanded={isOpen}
                  >
                    <span class="event-card-title">{c.name}</span>
                    <span class="event-toggle-icon" aria-hidden="true">{isOpen ? '▲' : '▼'}</span>
                    <span class="sr-only">{isOpen ? 'Collapse memory' : 'Expand memory'}</span>
                  </button>
                </div>
                {#if isOpen}
                  {#if c.relPath}
                    {#if memoryContent[c.relPath]?.status === 'loading'}
                      <div class="event-body loading">Loading curated content…</div>
                    {:else if memoryContent[c.relPath]?.status === 'error'}
                      <div class="event-body error">Failed to load file: {memoryContent[c.relPath]?.error}</div>
                    {:else}
                      <div class="event-body">
                        <pre>{memoryContent[c.relPath]?.content ?? ''}</pre>
                      </div>
                    {/if}
                  {:else}
                    <div class="event-body">
                      <pre>No file path available for this entry.</pre>
                    </div>
                  {/if}
                {/if}
                <div class="event-card-meta">
                  <div class="event-card-time">{c.relPath}</div>
                </div>
              </div>
            {/each}
            {#if curatedTab.length === 0}
              <div class="empty-state"><div class="empty-title">No curated files</div></div>
            {/if}
          </div>
        {:else if memoryTab==='ai-ingestor'}
          <div class="events-list">
            {#if aiIngestorMemories.length === 0}
              <div class="empty-state">
                <div class="empty-icon">🤖</div>
                <div class="empty-title">No inbox imports</div>
                <div class="empty-description">
                  Imported memories are created when supported text files are processed through the Inbox Ingestor agent.
                  Run Inbox Ingestor from the Agent Catalog after placing files in the profile inbox.
                </div>
              </div>
            {:else}
              {#each paginatedAiIngestor as event}
                {@const key = getEventKey(event)}
                {@const isOpen = key ? !!expanded[key] : false}
                <div class="event-card border-l-4 border-l-violet-600 dark:border-l-violet-400">
                  <div class="event-card-header">
                    <button
                      class="event-title-button"
                      type="button"
                      on:click={() => toggleExpanded(event)}
                      aria-expanded={isOpen}
                    >
                      <span class="event-card-title">{getPreview(event.content)}</span>
                      <span class="event-toggle-icon" aria-hidden="true">{isOpen ? '▲' : '▼'}</span>
                      <span class="sr-only">{isOpen ? 'Collapse memory' : 'Expand memory'}</span>
                    </button>
                    {#if canMutateMemory}
                      <div class="validation-controls">
                        <button class="val-btn good" title="Mark as correct" on:click={() => setValidation(event, 'correct')} disabled={saving[event.relPath] || event.validation?.status === 'correct'}>+
                        </button>
                        <button class="val-btn bad" title="Delete memory" on:click={() => onMinusClick(event)} disabled={deleting[event.relPath]}>−
                        </button>
                      </div>
                    {/if}
                  </div>
                  {#if isOpen}
                    {#if event.relPath}
                      {#if memoryContent[event.relPath]?.status === 'loading'}
                        <div class="event-body loading">Loading AI ingestor memory…</div>
                      {:else if memoryContent[event.relPath]?.status === 'error'}
                        <div class="event-body error">Failed to load memory: {memoryContent[event.relPath]?.error}</div>
                      {:else}
                        <div class="event-body">
                          <pre>{memoryContent[event.relPath]?.content ?? event.content}</pre>
                        </div>
                      {/if}
                    {:else}
                      <div class="event-body">
                        <pre>{event.content}</pre>
                      </div>
                    {/if}
                  {/if}
                  <div class="event-card-meta">
                    <div class="event-card-time">{new Date(event.timestamp).toLocaleString()}</div>
                    {#if event.validation?.status}
                      <div class="event-valid {event.validation.status}">{event.validation.status}</div>
                    {/if}
                    {#if event.tags && event.tags.length > 0}
                      <div class="event-tags">
                        {#each event.tags as tag}
                          <span class="event-tag">{tag}</span>
                        {/each}
                      </div>
                    {/if}
                    {#if event.links && event.links.length > 0}
                      <div class="event-links">
                        {#each event.links as link}
                          <span class="event-link">{link.type}: {link.target}</span>
                        {/each}
                      </div>
                    {/if}
                  </div>
                </div>
              {/each}
            {/if}
          </div>
        {:else if memoryTab==='audio'}
          <div class="events-list">
            {#if audioTranscriptMemories.length === 0}
              <div class="empty-state">
                <div class="empty-icon">🎵</div>
                <div class="empty-title">No Audio Transcript memories</div>
                <div class="empty-description">
                  Audio transcript memories are created when audio files are processed and transcribed.
                  Upload audio files to create transcript memories.
                </div>
              </div>
            {:else}
              {#each paginatedAudio as event}
                {@const key = getEventKey(event)}
                {@const isOpen = key ? !!expanded[key] : false}
                <div class="event-card audio-transcript-card">
                  <div class="event-card-header">
                    <button
                      class="event-title-button"
                      type="button"
                      on:click={() => toggleExpanded(event)}
                      aria-expanded={isOpen}
                    >
                      <span class="event-card-title">{getPreview(event.content)}</span>
                      <span class="event-toggle-icon" aria-hidden="true">{isOpen ? '▲' : '▼'}</span>
                      <span class="sr-only">{isOpen ? 'Collapse memory' : 'Expand memory'}</span>
                    </button>
                    {#if canMutateMemory}
                      <div class="validation-controls">
                        <button class="val-btn good" title="Mark as correct" on:click={() => setValidation(event, 'correct')} disabled={saving[event.relPath] || event.validation?.status === 'correct'}>+
                        </button>
                        <button class="val-btn bad" title="Delete memory" on:click={() => onMinusClick(event)} disabled={deleting[event.relPath]}>−
                        </button>
                      </div>
                    {/if}
                  </div>
                  {#if isOpen}
                    {#if event.relPath}
                      {#if memoryContent[event.relPath]?.status === 'loading'}
                        <div class="event-body loading">Loading audio transcript…</div>
                      {:else if memoryContent[event.relPath]?.status === 'error'}
                        <div class="event-body error">Failed to load transcript: {memoryContent[event.relPath]?.error}</div>
                      {:else}
                        <div class="event-body">
                          <pre>{memoryContent[event.relPath]?.content ?? event.content}</pre>
                        </div>
                      {/if}
                    {:else}
                      <div class="event-body">
                        <pre>{event.content}</pre>
                      </div>
                    {/if}
                  {/if}
                  <div class="event-card-meta">
                    <div class="event-card-time">{new Date(event.timestamp).toLocaleString()}</div>
                    {#if event.validation?.status}
                      <div class="event-valid {event.validation.status}">{event.validation.status}</div>
                    {/if}
                    {#if event.tags && event.tags.length > 0}
                      <div class="event-tags">
                        {#each event.tags as tag}
                          <span class="event-tag">{tag}</span>
                        {/each}
                      </div>
                    {/if}
                    {#if event.links && event.links.length > 0}
                      <div class="event-links">
                        {#each event.links as link}
                          <span class="event-link">{link.type}: {link.target}</span>
                        {/each}
                      </div>
                    {/if}
                  </div>
                </div>
              {/each}
            {/if}
          </div>
        {:else if memoryTab === 'dreams'}
        <div class="events-list">

            {#if paginatedDreams.length > 0}
              {#each paginatedDreams as event (event.id)}
                {@const key = getEventKey(event)}
                {@const isOpen = key ? !!expanded[key] : false}
                <div class="event-card dream-card">
                  <div class="event-card-header">
                    <button
                      class="event-title-button"
                      type="button"
                      on:click={() => toggleExpanded(event)}
                      aria-expanded={isOpen}
                    >
                      <span class="dialogue-source-badge">{event.type === 'daydream' ? '☀️ Daydream' : '🌙 Dream'}</span>
                      <span class="event-card-title">{getPreview(event.content)}</span>
                      <span class="event-toggle-icon" aria-hidden="true">{isOpen ? '▲' : '▼'}</span>
                      <span class="sr-only">{isOpen ? 'Collapse memory' : 'Expand memory'}</span>
                    </button>
                    {#if canMutateMemory}
                      <div class="validation-controls">
                        <button class="val-btn edit" title="Edit dream" on:click|stopPropagation={() => openMemoryEditor(event.relPath, event.type === 'daydream' ? 'Daydream' : 'Dream')}>
                          <svg class="w-3 h-3" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                            <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z"/>
                          </svg>
                        </button>
                      </div>
                    {/if}
                  </div>
                  {#if isOpen}
                    {#if event.relPath}
                      {#if memoryContent[event.relPath]?.status === 'loading'}
                        <div class="event-body loading">Loading dream memory…</div>
                    {:else if memoryContent[event.relPath]?.status === 'error'}
                      <div class="event-body error">Failed to load dream: {memoryContent[event.relPath]?.error}</div>
                    {:else}
                      <div class="event-body">
                        <pre>{memoryContent[event.relPath]?.content ?? event.content}</pre>
                      </div>
                    {/if}
                  {:else}
                    <div class="event-body">
                      <pre>{event.content}</pre>
                    </div>
                  {/if}
                {/if}
                <div class="event-card-meta">
                  <div class="event-card-time">{new Date(event.timestamp).toLocaleString()}</div>
                  {#if event.metadata?.sources && event.metadata.sources.length > 0}
                     <div class="event-links">
                       Sources:
                       {#each event.metadata.sources as sourceId}
                         <span class="event-link">{sourceId.slice(0, 10)}...</span>
                       {/each}
                     </div>
                  {/if}
                </div>
              </div>
            {/each}
          {:else}
            <p class="empty-state">No dreams recorded recently. Dreamer creates dreams in Sleep Workflow; Daydreamer creates idle daydreams. Manage these agents in System → Agent Catalog.</p>
          {/if}
        </div>
        {:else if memoryTab === 'curiosity'}
        <div class="memory-list">
          {#if curiosityQuestionsTab.length > 0}
            {#each curiosityQuestionsTab as question}
              <div class="event-card curiosity-question" class:pending={question.status === 'pending'} class:answered={question.status === 'answered'}>
                <div class="event-card-header">
                  <span class="event-icon">{question.status === 'pending' ? '❓' : question.status === 'answered' ? '✅' : question.status === 'skipped' ? '⏭️' : '💭'}</span>
                  <div class="event-card-meta">
                    <span class="event-card-type">{question.status}</span>
                    <span class="event-card-time">{new Date(question.askedAt).toLocaleString()}</span>
                  </div>
                </div>
                <div class="event-card-content question-text">
                  {question.question}
                </div>
                <div class="event-card-footer">
                  {#if canMutateMemory}
                    <button class="btn-view" on:click={() => openMemoryEditor(question.relPath, 'Question')}>
                      View Details
                    </button>
                    {#if question.status === 'pending'}
                      <button class="btn-reply" on:click={() => {
                        activeView.set('chat');
                      }}>
                        Reply in Chat
                      </button>
                    {/if}
                  {/if}
                  {#if question.answeredAt}
                    <span class="answered-badge">Answered {new Date(question.answeredAt).toLocaleDateString()}</span>
                  {:else if question.skippedAt}
                    <span class="answered-badge">Skipped {new Date(question.skippedAt).toLocaleDateString()}</span>
                  {/if}
                </div>
              </div>
            {/each}
          {:else}
            <div class="empty-state">
              <div class="empty-icon">❓</div>
              <div class="empty-title">No curiosity records yet</div>
              <div class="empty-description">
                Curiosity generates questions after conversation inactivity.
                Manage Curiosity in System → Agent Catalog.
              </div>
            </div>
          {/if}
        </div>
        {/if}
        {:else if personaTab === 'generator'}
          {#if isGuestSession}
            <div class="p-6 text-sm text-gray-500 dark:text-gray-400" role="status">
              Persona Generator is unavailable in read-only guest sessions.
            </div>
          {:else}
            {#await loadComponent('PersonaGenerator')}
              <div class="loading-placeholder">Loading persona generator...</div>
            {:then Component}
              <svelte:component this={Component} />
            {:catch error}
              <p class="view-error" role="alert">Could not load this view: {error.message}</p>
            {/await}
          {/if}
        {/if}
      </div>
    </div>
  {:else if $activeView === 'system'}
    <div class="view-container">
      <div class="view-header">
        <h2 class="view-title">⚙️ System</h2>
        <p class="view-subtitle">Tools & settings</p>
      </div>
      <div class="view-content">
        <div class="tab-group">
          <button class="tab-button" class:active={$systemSection==='chat'} on:click={() => systemSection.set('chat')}>Chat</button>
          {#if $isOwner}
            <button class="tab-button" class:active={$systemSection==='settings'} on:click={() => systemSection.set('settings')}>Settings</button>
            <button class="tab-button" class:active={$systemSection==='backend'} on:click={() => systemSection.set('backend')}>Backend</button>
          {/if}
          <button class="tab-button" class:active={$systemSection==='security'} on:click={() => systemSection.set('security')}>Security</button>
          <button class="tab-button" class:active={$systemSection==='storage'} on:click={() => systemSection.set('storage')}>Storage</button>
          {#if $isOwner}
            <button class="tab-button" class:active={$systemSection==='network'} on:click={() => systemSection.set('network')}>🌐 Network</button>
            <button class="tab-button" class:active={$systemSection==='addons'} on:click={() => systemSection.set('addons')}>Addons</button>
            <button class="tab-button" class:active={$systemSection==='agent-catalog'} on:click={() => systemSection.set('agent-catalog')}>Agent Catalog</button>
            <button class="tab-button" class:active={$systemSection==='trigger-manager'} on:click={() => systemSection.set('trigger-manager')}>Trigger Manager</button>
          {/if}
        </div>
        {#if $systemSection === 'chat'}
          {#await loadComponent('ChatSettings')}
            <div class="loading-placeholder">Loading chat settings...</div>
          {:then Component}
            <svelte:component this={Component} />
          {:catch error}
            <p class="view-error" role="alert">Could not load this view: {error.message}</p>
          {/await}
        {:else if $systemSection === 'settings'}
          {#await loadComponent('SystemSettings')}
            <div class="loading-placeholder">Loading system settings...</div>
          {:then Component}
            <svelte:component this={Component} />
          {:catch error}
            <p class="view-error" role="alert">Could not load this view: {error.message}</p>
          {/await}
        {:else if $systemSection === 'backend'}
          {#await loadComponent('BackendSettings')}
            <div class="loading-placeholder">Loading backend settings...</div>
          {:then Component}
            <svelte:component this={Component} />
          {:catch error}
            <p class="view-error" role="alert">Could not load this view: {error.message}</p>
          {/await}
        {:else if $systemSection === 'security'}
          {#await loadComponent('SecuritySettings')}
            <div class="loading-placeholder">Loading security settings...</div>
          {:then Component}
            <svelte:component this={Component} />
          {:catch error}
            <p class="view-error" role="alert">Could not load this view: {error.message}</p>
          {/await}
        {:else if $systemSection === 'storage'}
          {#await loadComponent('ProfileLocation')}
            <div class="loading-placeholder">Loading storage settings...</div>
          {:then Component}
            <svelte:component this={Component} />
          {:catch error}
            <p class="view-error" role="alert">Could not load this view: {error.message}</p>
          {/await}
        {:else if $systemSection === 'network'}
          {#await loadComponent('NetworkServerSettings')}
            <div class="loading-placeholder">Loading network settings...</div>
          {:then Component}
            <svelte:component this={Component} />
          {:catch error}
            <p class="view-error" role="alert">Could not load this view: {error.message}</p>
          {/await}
        {:else if $systemSection === 'addons'}
          {#await loadComponent('AddonsManager')}
            <div class="loading-placeholder">Loading addons manager...</div>
          {:then Component}
            <svelte:component this={Component} />
          {:catch error}
            <p class="view-error" role="alert">Could not load this view: {error.message}</p>
          {/await}
        {:else if $systemSection === 'agent-catalog'}
          {#await loadComponent('AgentCatalogSettings')}
            <div class="loading-placeholder">Loading Agent Catalog…</div>
          {:then Component}
            <svelte:component this={Component} />
          {:catch error}
            <p class="view-error" role="alert">Could not load this view: {error.message}</p>
          {/await}
        {:else if $systemSection === 'trigger-manager'}
          {#await loadComponent('TriggerManagerSettings')}
            <div class="loading-placeholder">Loading Trigger Manager settings…</div>
          {:then Component}
            <svelte:component this={Component} />
          {:catch error}
            <p class="view-error" role="alert">Could not load this view: {error.message}</p>
          {/await}
        {/if}
      </div>
    </div>
  {:else if $activeView === 'projects'}
    <div class="view-container">
      {#await loadComponent('ProjectDashboard')}
        <div class="loading-placeholder">Loading projects...</div>
      {:then Component}
        <svelte:component this={Component} />
      {:catch error}
        <p class="view-error" role="alert">Could not load this view: {error.message}</p>
      {/await}
    </div>
  {:else if $activeView === 'agency' && $isOwner}
    <div class="view-container">
      <div class="view-header">
        <h2 class="view-title">🎯 Agency</h2>
        <p class="view-subtitle">Desires and self-directed activity</p>
      </div>
      <div class="view-content">
        <div class="flex gap-2 border-b border-gray-200 px-4 dark:border-gray-800">
          <button class="tab-button {$agencySection === 'desires' ? 'active' : ''}" on:click={() => agencySection.set('desires')}>Desires</button>
          <button class="tab-button {$agencySection === 'operator' ? 'active' : ''}" on:click={() => agencySection.set('operator')}>Active Operator</button>
        </div>
        {#if $agencySection === 'operator'}
          {#await loadComponent('ActiveOperatorDashboard')}
            <div class="loading-placeholder">Loading Active Operator...</div>
          {:then Component}
            <svelte:component this={Component} />
          {:catch error}
            <p class="view-error" role="alert">Could not load this view: {error.message}</p>
          {/await}
        {:else}
          {#await loadComponent('AgencyDashboard')}
            <div class="loading-placeholder">Loading desires...</div>
          {:then Component}
            <svelte:component this={Component} />
          {:catch error}
            <p class="view-error" role="alert">Could not load this view: {error.message}</p>
          {/await}
        {/if}
      </div>
    </div>
  {/if}
</div>

<style>
  .view-error {
    @apply text-red-600 dark:text-red-400;
  }

  .view-container {
    @apply flex flex-col h-full overflow-hidden;
  }

  .view-header {
    @apply px-8 pt-6 pb-4 border-b border-black/10 flex-shrink-0;
  }

  :global(.dark) .view-header {
    @apply border-white/10;
  }

  .view-title {
    @apply text-2xl font-bold text-gray-900 m-0 mb-1;
  }

  :global(.dark) .view-title {
    @apply text-gray-100;
  }

  .view-subtitle {
    @apply text-sm text-gray-500 m-0;
  }

  :global(.dark) .view-subtitle {
    @apply text-gray-400;
  }

  .view-content {
    @apply flex-1 overflow-y-auto overflow-x-hidden p-8;
  }

  .tab-group {
    @apply flex flex-wrap gap-2 mb-3;
  }

  .tab-button {
    @apply px-3 py-1.5 rounded-full border border-black/15 bg-white text-gray-700 cursor-pointer font-semibold
           text-sm transition-all hover:bg-gray-50;
  }

  :global(.dark) .tab-button {
    @apply border-white/20 bg-white/5 text-gray-300 hover:bg-white/10;
  }

  .tab-button.active {
    @apply bg-violet-600 text-white border-transparent;
  }

  :global(.dark) .tab-button.active {
    @apply bg-violet-400 text-gray-900;
  }

  .event-card {
    @apply p-4 rounded-lg border border-black/10 bg-white;
  }

  :global(.dark) .event-card {
    @apply border-white/10 bg-white/5;
  }

  .event-card-header {
    @apply flex items-center justify-between gap-3;
  }

  .event-card-title {
    @apply font-semibold text-gray-900 m-0;
  }

  :global(.dark) .event-card-title {
    @apply text-gray-100;
  }

  .event-card-meta {
    @apply flex items-center justify-between gap-2 mt-1;
  }

  .event-card-time {
    @apply text-sm text-gray-500;
  }

  :global(.dark) .event-card-time {
    @apply text-gray-400;
  }

  .event-card-content {
    @apply mt-3 text-gray-700 whitespace-pre-wrap break-words;
  }

  :global(.dark) .event-card-content {
    @apply text-gray-300;
  }

  .empty-icon {
    @apply text-6xl mb-4 opacity-50;
  }

  .empty-title {
    @apply text-xl font-semibold mb-2 text-gray-900;
  }

  :global(.dark) .empty-title {
    @apply text-gray-100;
  }

  .empty-description {
    @apply text-sm text-center max-w-md;
  }

  .empty-description code {
    @apply px-1.5 py-0.5 rounded bg-black/10 font-mono text-sm;
  }

  :global(.dark) .empty-description code {
    @apply bg-white/10;
  }

  /* Minimal custom styles for CenterContent - essential styles only */

  /* Event body content */

  .event-body {
    @apply mt-3 text-base leading-relaxed text-gray-700 dark:text-gray-300 border-t border-black/10
           dark:border-white/10 pt-3;
  }

  .event-body pre {
    @apply m-0 whitespace-pre-wrap break-words font-[inherit];
  }

  .event-body.loading,
  .event-body.error {
    @apply font-medium;
  }

  .event-body.error {
    @apply text-red-600;
  }

  /* Event status badges */

  .event-valid {
    @apply text-xs uppercase tracking-wide px-1.5 py-0.5 rounded;
  }

  .event-valid.correct {
    @apply text-green-600 bg-green-600/10;
  }

  .event-valid.incorrect {
    @apply text-red-600 bg-red-600/10;
  }

  /* Card type indicators */

  .audio-transcript-card {
    @apply border-l-4 border-l-blue-500 dark:border-l-blue-400;
  }

  .dream-card {
    @apply border-l-4 border-l-yellow-500 dark:border-l-yellow-400;
  }

  /* Tags and links */

  .event-tags,
  .event-links {
    @apply flex flex-wrap gap-1 mt-1;
  }

  .event-tag {
    @apply text-xs px-1.5 py-0.5 rounded bg-violet-600/10 dark:bg-violet-400/20 text-violet-700
           dark:text-violet-300 font-medium;
  }

  .event-link {
    @apply text-xs px-1.5 py-0.5 rounded bg-blue-500/10 dark:bg-blue-400/20 text-blue-600 dark:text-blue-400
           font-medium;
  }

  /* Curiosity questions */

  .curiosity-question {
    @apply border-l-[3px] border-l-violet-600;
  }

  .curiosity-question.pending {
    @apply bg-violet-600/5 dark:bg-violet-400/[0.08];
  }

  .curiosity-question.answered {
    @apply bg-emerald-500/5 dark:bg-emerald-400/[0.08] border-l-emerald-500 dark:border-l-emerald-400;
  }

  .question-text {
    @apply italic text-gray-600 dark:text-gray-300 leading-relaxed;
  }

  .btn-view, .btn-reply {
    @apply px-3 py-1.5 text-sm font-medium rounded-md transition-colors;
  }

  .btn-view {
    @apply bg-gray-100 hover:bg-gray-200 text-gray-700 dark:bg-gray-700 dark:hover:bg-gray-600
           dark:text-gray-200;
  }

  .btn-reply {
    @apply bg-purple-600 hover:bg-purple-700 text-white dark:bg-purple-700 dark:hover:bg-purple-600;
  }

  .answered-badge {
    @apply text-xs px-2 py-1 rounded-full bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-400;
  }

  /* Dialogue source badge */

  .dialogue-source-badge {
    @apply text-xs px-2 py-0.5 rounded-full font-medium mr-2 text-white lowercase flex-shrink-0 bg-gray-500;
  }

  /* Scrollbar styling - can't be done with Tailwind */

  .view-content::-webkit-scrollbar {
    width: 8px;
  }

  .view-content::-webkit-scrollbar-track {
    background: transparent;
  }

  .view-content::-webkit-scrollbar-thumb {
    @apply bg-black/20 dark:bg-white/20 rounded;
  }

  .view-content::-webkit-scrollbar-thumb:hover {
    @apply bg-black/30 dark:bg-white/30;
  }
</style>

<!-- Memory Editor Modal (lazy-loaded when opened) -->
{#if editorOpen && canMutateMemory}
  {#await loadComponent('MemoryEditor')}
    <!-- Modal loading state -->
  {:then Component}
    <svelte:component
      this={Component}
      bind:isOpen={editorOpen}
      relPath={editorRelPath}
      memoryType={editorMemoryType}
      on:saved={handleEditorSaved}
      on:close={() => editorOpen = false}
    />
  {:catch error}
    <p class="view-error fixed bottom-4 left-4 z-50" role="alert">Could not load this view: {error.message}</p>
  {/await}
{/if}
