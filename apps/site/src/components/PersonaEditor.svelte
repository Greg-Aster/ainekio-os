<script lang="ts">
  import { onDestroy, onMount } from 'svelte';
  import { readable, type Readable } from 'svelte/store';
  import { apiFetch } from '../lib/client/api-config';
  import { policyStore } from '../stores/security-policy';
  import { currentUserStore } from '../stores/navigation';

  type PersonaProject = { name: string; status: string; summary?: string };

  type PersonaCore = {
    $schema?: string;
    version?: string;
    lastUpdated?: string;
    identity: {
      name: string;
      role: string;
      purpose: string;
      humanName: string;
      email: string;
      icon: string;
      aliases: string[];
    };
    personality: {
      communicationStyle: {
        tone: string[];
        humor: string;
        formality: string;
        verbosity: string;
        vocabularyLevel: string;
        preferredPronouns: string;
      };
      cadence?: {
        modes: string[];
        energyPeaks: string[];
        loopSignals: string[];
      };
      traits?: {
        openness: number;
        conscientiousness: number;
        extraversion: number;
        agreeableness: number;
        neuroticism: number;
        notes: string;
      };
      archetypes?: string[];
      aesthetic?: string[];
      narrativeStyle: string;
      interests?: string[];
    };
    values: {
      core?: Array<{ value: string; description: string; priority: number }>;
      boundaries: string[];
    };
    decisionHeuristics?: Array<{ signal: string; response: string; evidence?: string }>;
    writingStyle?: {
      structure: string;
      motifs: string[];
      defaultMantra: string;
    };
    goals?: {
      shortTerm: Array<{ goal: string; status: string; notes?: string }>;
      midTerm: Array<{ goal: string; status: string; notes?: string }>;
      longTerm: Array<{ goal: string; status: string; notes?: string }>;
    };
    context?: {
      domains: string[];
      projects: PersonaProject[];
      currentFocus: string[];
    };
    notes?: string;
    background?: string;
  };

  type Facet = {
    name: string;
    description: string;
    personaFile: string | null;
    enabled: boolean;
    color: string;
    usageHints: string[];
  };

  type FacetsConfig = {
    $schema?: string;
    version?: string;
    lastUpdated?: string;
    activeFacet: string;
    description: string;
    facets: Record<string, Facet>;
  };

  function optionalStore<T>(store: Readable<T> | undefined): Readable<T | null> {
    return store ?? (typeof readable === 'function' ? readable(null) : { subscribe: () => () => {} });
  }

  const safePolicyStore = optionalStore(typeof policyStore !== 'undefined' ? policyStore : undefined);
  const safeCurrentUserStore = optionalStore(typeof currentUserStore !== 'undefined' ? currentUserStore : undefined);

  let isReadOnly = false;
  $: {
    const role = (typeof $safePolicyStore !== 'undefined' ? $safePolicyStore?.role : undefined)
      ?? (typeof $safeCurrentUserStore !== 'undefined' ? $safeCurrentUserStore?.role : undefined);
    isReadOnly = role === 'guest' || role === 'anonymous';
  }

  let editorTab: 'core' | 'facets' | 'insights' | 'archives' = 'core';
  let coreTab: 'identity' | 'personality' | 'values' | 'goals' | 'context' | 'advanced' = 'identity';

  let personaCore: PersonaCore | null = null;
  let facetsConfig: FacetsConfig | null = null;

  let loading = false;
  let reloadingFacets = false;
  let loadingArchiveView = false;
  let saving = false;
  let error: string | null = null;
  let success: string | null = null;
  let mounted = true;

  let coreRead: AbortController | undefined;
  let coreReadSeq = 0;
  let facetsRead: AbortController | undefined;
  let facetsReadSeq = 0;
  let insightsRead: AbortController | undefined;
  let insightsReadSeq = 0;
  let archivesRead: AbortController | undefined;
  let archivesReadSeq = 0;
  let archiveViewRead: AbortController | undefined;
  let archiveViewSeq = 0;
  let successTimer: ReturnType<typeof setTimeout> | null = null;

  // Archive management state
  type Archive = {
    filename: string;
    createdAt: string;
    version: string;
    identity: { name: string; role: string };
    size: number;
  };
  let archives: Archive[] = [];
  let loadingArchives = false;
  let archivesLoaded = false;
  let selectedArchive: PersonaCore | null = null;

  // Insights state
  type InsightEntry = {
    timestamp: string;
    type: 'addition' | 'removal' | 'update';
    category: string;
    section?: string;
    items: string[];
    memoriesAnalyzed: number;
    confidence: number;
    reasoning?: string;
    archiveCompared?: string;
    sessionId?: string;
  };
  type InsightsData = {
    version: string;
    lastUpdated: string | null;
    entries: InsightEntry[];
  };
  let insights: InsightsData | null = null;
  let loadingInsights = false;
  let insightsLoaded = false;
  const insightPresentation = {
    addition: { icon: '+', background: 'bg-emerald-500', text: 'text-emerald-500' },
    removal: { icon: '−', background: 'bg-red-500', text: 'text-red-500' },
    update: { icon: '↻', background: 'bg-amber-500', text: 'text-amber-500' },
  };

  function normalizeProjectEntry(project: unknown): PersonaProject {
    if (typeof project === 'string') {
      return { name: project, status: 'active', summary: '' };
    }
    if (project && typeof project === 'object') {
      const entry = project as Record<string, any>;
      return {
        ...entry,
        name: typeof entry.name === 'string' ? entry.name : '',
        status: typeof entry.status === 'string' ? entry.status : 'active',
        summary: typeof entry.summary === 'string' ? entry.summary : '',
      };
    }
    return { name: '', status: 'active', summary: '' };
  }

  function normalizePersonaCore(raw: any): PersonaCore {
    const source = raw && typeof raw === 'object' ? raw : {};
    const identity = source.identity && typeof source.identity === 'object' ? source.identity : {};
    const personality = source.personality && typeof source.personality === 'object' ? source.personality : {};
    const communicationStyle = personality.communicationStyle && typeof personality.communicationStyle === 'object'
      ? personality.communicationStyle
      : {};
    const values = source.values && typeof source.values === 'object' ? source.values : {};
    const context = source.context && typeof source.context === 'object'
      ? {
          ...source.context,
          domains: Array.isArray(source.context.domains) ? source.context.domains : [],
          projects: Array.isArray(source.context.projects)
            ? source.context.projects.map(normalizeProjectEntry)
            : [],
          currentFocus: Array.isArray(source.context.currentFocus) ? source.context.currentFocus : [],
        }
      : source.context;

    return {
      ...source,
      identity: {
        name: '',
        role: '',
        purpose: '',
        humanName: '',
        email: '',
        icon: '',
        ...identity,
        aliases: Array.isArray(identity.aliases) ? identity.aliases : [],
      },
      personality: {
        narrativeStyle: '',
        ...personality,
        communicationStyle: {
          humor: '',
          formality: '',
          verbosity: '',
          vocabularyLevel: '',
          preferredPronouns: '',
          ...communicationStyle,
          tone: Array.isArray(communicationStyle.tone) ? communicationStyle.tone : [],
        },
      },
      values: {
        ...values,
        boundaries: Array.isArray(values.boundaries) ? values.boundaries : [],
      },
      ...(context !== undefined ? { context } : {}),
    };
  }

  function normalizeFacetsConfig(raw: any): FacetsConfig {
    const source = raw && typeof raw === 'object' ? raw : { activeFacet: 'default', description: '', facets: {} };
    const rawFacets = source.facets && typeof source.facets === 'object' ? source.facets : {};
    const facets: Record<string, Facet> = {};
    for (const [id, value] of Object.entries(rawFacets)) {
      const facet = value && typeof value === 'object' ? (value as Record<string, any>) : {};
      facets[id] = {
        name: '',
        description: '',
        color: 'blue',
        enabled: true,
        ...facet,
        personaFile: id === 'inactive'
          ? null
          : (typeof facet.personaFile === 'string' ? facet.personaFile : null),
        usageHints: Array.isArray(facet.usageHints) ? facet.usageHints : [],
      };
    }
    return {
      ...source,
      activeFacet: typeof source.activeFacet === 'string' ? source.activeFacet : 'default',
      description: typeof source.description === 'string' ? source.description : '',
      facets,
    };
  }

  function clearSuccessTimer() {
    if (successTimer !== null) {
      clearTimeout(successTimer);
      successTimer = null;
    }
  }

  function showSuccessMessage(message: string, durationMs = 3000) {
    clearSuccessTimer();
    success = message;
    successTimer = setTimeout(() => {
      successTimer = null;
      if (mounted) success = null;
    }, durationMs);
  }

  function cleanup() {
    mounted = false;
    coreRead?.abort();
    coreRead = undefined;
    facetsRead?.abort();
    facetsRead = undefined;
    insightsRead?.abort();
    insightsRead = undefined;
    archivesRead?.abort();
    archivesRead = undefined;
    archiveViewRead?.abort();
    archiveViewRead = undefined;
    clearSuccessTimer();
  }

  onMount(() => {
    mounted = true;
    void loadPersonaData();
    return cleanup;
  });

  if (typeof onDestroy === 'function') {
    onDestroy(cleanup);
  }

  $: if (personaCore && (
    !personaCore.identity
    || !Array.isArray(personaCore.identity.aliases)
    || !personaCore.personality?.communicationStyle
    || !Array.isArray(personaCore.personality.communicationStyle.tone)
    || !personaCore.values
    || !Array.isArray(personaCore.values.boundaries)
    || personaCore.context?.projects?.some((project: unknown) => typeof project === 'string')
  )) {
    personaCore = normalizePersonaCore(personaCore);
  }

  async function readJson(res: Response): Promise<Record<string, any>> {
    try {
      const parsed = await res.json();
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  }

  async function loadPersonaData() {
    coreRead?.abort();
    const current = new AbortController();
    coreRead = current;
    const seq = ++coreReadSeq;
    loading = true;
    error = null;
    try {
      const coreRes = await apiFetch('/api/persona-core-manage', { signal: current.signal });
      const coreData = await readJson(coreRes);
      if (!mounted || current.signal.aborted || seq !== coreReadSeq) return;
      if (!coreRes.ok || !coreData.success) throw new Error(coreData.error || `Failed to load persona core (${coreRes.status})`);
      personaCore = normalizePersonaCore(coreData.persona);

      if (!facetsConfig && mounted && seq === coreReadSeq) await reloadFacets();
    } catch (e) {
      if (!mounted || current.signal.aborted || seq !== coreReadSeq) return;
      console.error('Failed to load persona data:', e);
      error = (e as Error).message;
    } finally {
      if (coreRead === current) coreRead = undefined;
      if (mounted && seq === coreReadSeq) loading = false;
    }
  }

  async function savePersonaCore() {
    if (!personaCore || isReadOnly || saving || !mounted) return;
    saving = true;
    error = null;
    clearSuccessTimer();
    success = null;
    try {
      const res = await apiFetch('/api/persona-core-manage', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ persona: personaCore }),
      });
      const data = await readJson(res);
      if (!mounted) return;
      if (!res.ok || !data.success) throw new Error(data.error || `Failed to save persona core (${res.status})`);
      showSuccessMessage('Persona core saved successfully!', 3000);
    } catch (e) {
      if (!mounted) return;
      console.error('Failed to save persona core:', e);
      error = (e as Error).message;
    } finally {
      if (mounted) saving = false;
    }
  }

  async function reloadFacets() {
    facetsRead?.abort();
    const current = new AbortController();
    facetsRead = current;
    const seq = ++facetsReadSeq;
    reloadingFacets = true;
    error = null;
    try {
      const facetsRes = await apiFetch('/api/persona-facets-manage', { signal: current.signal });
      const facetsData = await readJson(facetsRes);
      if (!mounted || current.signal.aborted || seq !== facetsReadSeq) return;
      if (!facetsRes.ok || !facetsData.success) throw new Error(facetsData.error || `Failed to load facets (${facetsRes.status})`);
      facetsConfig = normalizeFacetsConfig(facetsData.facets);
    } catch (e) {
      if (!mounted || current.signal.aborted || seq !== facetsReadSeq) return;
      console.error('Failed to reload persona facets:', e);
      error = (e as Error).message;
    } finally {
      if (facetsRead === current) facetsRead = undefined;
      if (mounted && seq === facetsReadSeq) reloadingFacets = false;
    }
  }

  async function saveFacets() {
    if (!facetsConfig || isReadOnly || saving || !mounted) return;
    saving = true;
    error = null;
    clearSuccessTimer();
    success = null;
    const sanitizedFacets = normalizeFacetsConfig(facetsConfig);
    facetsConfig = sanitizedFacets;
    try {
      const res = await apiFetch('/api/persona-facets-manage', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ facets: sanitizedFacets }),
      });
      const data = await readJson(res);
      if (!mounted) return;
      if (!res.ok || !data.success) throw new Error(data.error || `Failed to save facets (${res.status})`);
      showSuccessMessage('Facets saved successfully!', 3000);
    } catch (e) {
      if (!mounted) return;
      console.error('Failed to save facets:', e);
      error = (e as Error).message;
    } finally {
      if (mounted) saving = false;
    }
  }

  function addCoreValue() {
    if (!personaCore || isReadOnly) return;
    if (!personaCore.values) personaCore.values = { core: [], boundaries: [] };
    if (!personaCore.values.core) personaCore.values.core = [];
    personaCore.values.core.push({ value: '', description: '', priority: personaCore.values.core.length + 1 });
    personaCore = personaCore;
  }

  function removeCoreValue(index: number) {
    if (!personaCore || !personaCore.values?.core || isReadOnly) return;
    personaCore.values.core.splice(index, 1);
    personaCore = personaCore;
  }

  function addDecisionHeuristic() {
    if (!personaCore || isReadOnly) return;
    if (!personaCore.decisionHeuristics) personaCore.decisionHeuristics = [];
    personaCore.decisionHeuristics.push({ signal: '', response: '', evidence: '' });
    personaCore = personaCore;
  }

  function removeDecisionHeuristic(index: number) {
    if (!personaCore || !personaCore.decisionHeuristics || isReadOnly) return;
    personaCore.decisionHeuristics.splice(index, 1);
    personaCore = personaCore;
  }

  function addGoal(type: 'shortTerm' | 'midTerm' | 'longTerm') {
    if (!personaCore || isReadOnly) return;
    if (!personaCore.goals) {
      personaCore.goals = { shortTerm: [], midTerm: [], longTerm: [] };
    }
    if (!Array.isArray(personaCore.goals[type])) {
      personaCore.goals[type] = [];
    }
    personaCore.goals[type].push({ goal: '', status: 'pending', notes: '' });
    personaCore = personaCore;
  }

  function removeGoal(type: 'shortTerm' | 'midTerm' | 'longTerm', index: number) {
    if (!personaCore || !personaCore.goals?.[type] || isReadOnly) return;
    personaCore.goals[type].splice(index, 1);
    personaCore = personaCore;
  }

  function addProject() {
    if (!personaCore || isReadOnly) return;
    if (!personaCore.context) personaCore.context = { domains: [], projects: [], currentFocus: [] };
    if (!Array.isArray(personaCore.context.projects)) personaCore.context.projects = [];
    personaCore.context.projects.push({ name: '', status: 'active', summary: '' });
    personaCore = personaCore;
  }

  function removeProject(index: number) {
    if (!personaCore || !personaCore.context?.projects || isReadOnly) return;
    personaCore.context.projects.splice(index, 1);
    personaCore = personaCore;
  }

  function addFacet() {
    if (!facetsConfig || isReadOnly) return;
    const facetId = `facet_${Date.now()}`;
    facetsConfig.facets[facetId] = {
      name: 'New Facet',
      description: '',
      personaFile: 'core.json',
      enabled: true,
      color: 'blue',
      usageHints: []
    };
    facetsConfig = facetsConfig;
  }

  function removeFacet(facetId: string) {
    if (!facetsConfig || isReadOnly) return;
    if (facetId === 'default') {
      alert('Cannot remove the default facet');
      return;
    }
    delete facetsConfig.facets[facetId];
    if (facetsConfig.activeFacet === facetId) {
      facetsConfig.activeFacet = 'default';
    }
    facetsConfig = facetsConfig;
  }

  async function loadInsights() {
    insightsRead?.abort();
    const current = new AbortController();
    insightsRead = current;
    const seq = ++insightsReadSeq;
    loadingInsights = true;
    error = null;
    try {
      const res = await apiFetch('/api/persona-insights', { signal: current.signal });
      const text = await res.text();
      if (!mounted || current.signal.aborted || seq !== insightsReadSeq) return;
      if (!res.ok) {
        let message = `HTTP ${res.status}: ${text}`;
        try {
          const parsed = JSON.parse(text);
          if (parsed?.error) message = parsed.error;
        } catch {}
        throw new Error(message);
      }
      const data = text ? JSON.parse(text) : { version: '2.0.0', lastUpdated: null, entries: [] };
      insights = data;
      insightsLoaded = true;
    } catch (e) {
      if (!mounted || current.signal.aborted || seq !== insightsReadSeq) return;
      console.error('[PersonaEditor] Failed to load insights:', e);
      error = (e as Error).message;
      insightsLoaded = true;
    } finally {
      if (insightsRead === current) insightsRead = undefined;
      if (mounted && seq === insightsReadSeq) loadingInsights = false;
    }
  }

  function formatDate(timestamp: string): string {
    const date = new Date(timestamp);
    return date.toLocaleDateString('en-US', {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  }

  async function loadArchives() {
    archivesRead?.abort();
    const current = new AbortController();
    archivesRead = current;
    const seq = ++archivesReadSeq;
    loadingArchives = true;
    error = null;
    try {
      const res = await apiFetch('/api/persona-archives', { signal: current.signal });
      const text = await res.text();
      if (!mounted || current.signal.aborted || seq !== archivesReadSeq) return;
      if (!res.ok) {
        let message = `HTTP ${res.status}: ${text}`;
        try {
          const parsed = JSON.parse(text);
          if (parsed?.error) message = parsed.error;
        } catch {}
        throw new Error(message);
      }
      const data = text ? JSON.parse(text) : {};
      if (!data.success) throw new Error(data.error || 'Failed to load archives');
      archives = Array.isArray(data.archives) ? data.archives : [];
      archivesLoaded = true;
    } catch (e) {
      if (!mounted || current.signal.aborted || seq !== archivesReadSeq) return;
      console.error('[PersonaEditor] Failed to load archives:', e);
      error = (e as Error).message;
      archivesLoaded = true;
    } finally {
      if (archivesRead === current) archivesRead = undefined;
      if (mounted && seq === archivesReadSeq) loadingArchives = false;
    }
  }

  async function viewArchive(filename: string) {
    archiveViewRead?.abort();
    const current = new AbortController();
    archiveViewRead = current;
    const seq = ++archiveViewSeq;
    loadingArchiveView = true;
    error = null;
    try {
      const res = await apiFetch('/api/persona-archives', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'view', filename }),
        signal: current.signal,
      });
      const data = await readJson(res);
      if (!mounted || current.signal.aborted || seq !== archiveViewSeq) return;
      if (!res.ok || !data.success) throw new Error(data.error || `Failed to view archive (${res.status})`);
      selectedArchive = data.persona;
    } catch (e) {
      if (!mounted || current.signal.aborted || seq !== archiveViewSeq) return;
      console.error('Failed to view archive:', e);
      error = (e as Error).message;
    } finally {
      if (archiveViewRead === current) archiveViewRead = undefined;
      if (mounted && seq === archiveViewSeq) loadingArchiveView = false;
    }
  }

  async function restoreArchive(filename: string) {
    if (isReadOnly || saving || !mounted) return;
    if (!confirm(`Are you sure you want to restore this archive? Your current persona will be backed up first.`)) {
      return;
    }

    saving = true;
    error = null;
    clearSuccessTimer();
    success = null;
    try {
      const res = await apiFetch('/api/persona-archives', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'restore', filename }),
      });
      const data = await readJson(res);
      if (!mounted) return;
      if (!res.ok || !data.success) throw new Error(data.error || `Failed to restore archive (${res.status})`);
      showSuccessMessage(
        data.backupFile
          ? `Persona restored successfully! Current version backed up as ${data.backupFile}`
          : 'Persona restored successfully!',
        5000,
      );
      await loadPersonaData();
      if (mounted) await loadArchives();
    } catch (e) {
      if (!mounted) return;
      console.error('Failed to restore archive:', e);
      error = (e as Error).message;
    } finally {
      if (mounted) saving = false;
    }
  }

  async function deleteArchive(filename: string) {
    if (isReadOnly || saving || !mounted) return;
    if (!confirm(`Are you sure you want to delete this archive? This cannot be undone.`)) {
      return;
    }

    saving = true;
    error = null;
    clearSuccessTimer();
    success = null;
    try {
      const res = await apiFetch('/api/persona-archives', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'delete', filename }),
      });
      const data = await readJson(res);
      if (!mounted) return;
      if (!res.ok || !data.success) throw new Error(data.error || `Failed to delete archive (${res.status})`);
      showSuccessMessage('Archive deleted successfully!', 3000);
      await loadArchives();
    } catch (e) {
      if (!mounted) return;
      console.error('Failed to delete archive:', e);
      error = (e as Error).message;
    } finally {
      if (mounted) saving = false;
    }
  }

  function closeArchiveViewer() {
    selectedArchive = null;
  }

  function formatFileSize(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  }

  $: if (editorTab === 'insights' && !insightsLoaded && !loadingInsights) {
    loadInsights();
  }

  $: if (editorTab === 'archives' && !archivesLoaded && !loadingArchives) {
    loadArchives();
  }
</script>

<div class="flex flex-col h-full overflow-hidden">
  {#if loading && !personaCore}
    <div class="flex flex-col items-center justify-center p-12 gap-4">Loading persona data...</div>
  {:else if error && !personaCore}
    <div class="flex flex-col items-center justify-center p-12 gap-4">
      <div class="text-xl font-semibold text-red-600">Failed to load persona data</div>
      <div class="text-red-800 dark:text-red-400">{error}</div>
      <button class="btn-danger" on:click={loadPersonaData}>Retry</button>
    </div>
  {:else if personaCore}
    {@const core = personaCore}
    <div class="border-b border-gray-200 dark:border-gray-700 p-4">
      <div class="flex gap-2 mb-3 flex-wrap">
        <button
          class="px-4 py-2 rounded-lg font-medium border transition-all
                 {editorTab === 'core' ? 'bg-purple-600 text-white border-purple-600' : 'bg-transparent border-gray-300 dark:border-gray-600 dark:text-gray-300'}"
          on:click={() => editorTab = 'core'}
        >
          Core Identity
        </button>
        <button
          class="px-4 py-2 rounded-lg font-medium border transition-all
                 {editorTab === 'facets' ? 'bg-purple-600 text-white border-purple-600' : 'bg-transparent border-gray-300 dark:border-gray-600 dark:text-gray-300'}"
          on:click={() => editorTab = 'facets'}
        >
          Facets
        </button>
        <button
          class="px-4 py-2 rounded-lg font-medium border transition-all
                 {editorTab === 'insights' ? 'bg-purple-600 text-white border-purple-600' : 'bg-transparent border-gray-300 dark:border-gray-600 dark:text-gray-300'}"
          on:click={() => editorTab = 'insights'}
        >
          Insights
        </button>
        <button
          class="px-4 py-2 rounded-lg font-medium border transition-all
                 {editorTab === 'archives' ? 'bg-purple-600 text-white border-purple-600' : 'bg-transparent border-gray-300 dark:border-gray-600 dark:text-gray-300'}"
          on:click={() => editorTab = 'archives'}
        >
          Archives
        </button>
      </div>

      {#if isReadOnly}
        <div class="mb-2 p-3 bg-amber-100 dark:bg-amber-900/40 text-amber-800 dark:text-amber-200 rounded-lg text-sm" role="status">
          Guest sessions are read-only. Persona settings cannot be modified.
        </div>
      {/if}
      {#if success}
        <div class="p-3 bg-green-100 dark:bg-green-900 text-green-800 dark:text-green-300 rounded-lg font-medium">{success}</div>
      {/if}
      {#if error}
        <div class="p-3 bg-red-100 dark:bg-red-900/50 text-red-800 dark:text-red-300 rounded-lg font-medium">{error}</div>
      {/if}
    </div>

    {#if editorTab === 'core'}
      <div class="flex-1 overflow-y-auto p-4">
        <div class="flex gap-2 flex-wrap mb-6">
          {#each ['identity', 'personality', 'values', 'goals', 'context', 'advanced'] as const as tab}
            <button
              class="px-3 py-1.5 rounded-md text-sm font-medium transition-all
                     {coreTab === tab ? 'bg-indigo-500 text-white' : 'bg-gray-100 dark:bg-gray-700 dark:text-gray-300'}"
              on:click={() => coreTab = tab}
            >
              {tab.charAt(0).toUpperCase() + tab.slice(1)}
            </button>
          {/each}
        </div>

        <div class="max-w-4xl">
          <fieldset disabled={isReadOnly} class="border-0 m-0 p-0 min-w-0">
          {#if coreTab === 'identity'}
            <section class="mb-8 p-6 bg-gray-50 dark:bg-gray-800 rounded-lg">
              <h3 class="m-0 mb-4 text-lg font-semibold">Identity</h3>
              <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
                <label class="flex flex-col gap-1.5">
                  <span class="font-medium text-sm text-gray-700 dark:text-gray-300">AI Name</span>
                  <input type="text" bind:value={personaCore.identity.name} class="input-field" />
                </label>
                <label class="flex flex-col gap-1.5">
                  <span class="font-medium text-sm text-gray-700 dark:text-gray-300">Human Name</span>
                  <input type="text" bind:value={personaCore.identity.humanName} class="input-field" />
                </label>
                <label class="flex flex-col gap-1.5">
                  <span class="font-medium text-sm text-gray-700 dark:text-gray-300">Email</span>
                  <input type="email" bind:value={personaCore.identity.email} class="input-field" />
                </label>
                <label class="flex flex-col gap-1.5">
                  <span class="font-medium text-sm text-gray-700 dark:text-gray-300">Icon Path</span>
                  <input type="text" bind:value={personaCore.identity.icon} class="input-field" />
                </label>
              </div>
              <label class="flex flex-col gap-1.5 mt-4">
                <span class="font-medium text-sm text-gray-700 dark:text-gray-300">Role</span>
                <input type="text" bind:value={personaCore.identity.role} class="input-field" />
              </label>
              <label class="flex flex-col gap-1.5 mt-4">
                <span class="font-medium text-sm text-gray-700 dark:text-gray-300">Purpose</span>
                <textarea rows="3" bind:value={personaCore.identity.purpose} class="input-field"></textarea>
              </label>
              <label class="flex flex-col gap-1.5 mt-4">
                <span class="font-medium text-sm text-gray-700 dark:text-gray-300">Aliases (one per line)</span>
                <textarea rows="3" value={(personaCore.identity?.aliases ?? []).join('\n')} on:input={(e) => {
                  if (!core.identity) core.identity = { name: '', role: '', purpose: '', humanName: '', email: '', icon: '', aliases: [] };
                  core.identity.aliases = e.currentTarget.value.split('\n').map(s => s.trim()).filter(Boolean);
                  personaCore = core;
                }} class="input-field"></textarea>
              </label>
            </section>

          {:else if coreTab === 'personality'}
            <section class="mb-8 p-6 bg-gray-50 dark:bg-gray-800 rounded-lg">
              <h3 class="m-0 mb-4 text-lg font-semibold">Communication Style</h3>
              <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
                <label class="flex flex-col gap-1.5">
                  <span class="font-medium text-sm text-gray-700 dark:text-gray-300">Tone (one per line)</span>
                  <textarea rows="3" value={(personaCore.personality?.communicationStyle?.tone ?? []).join('\n')} on:input={(e) => {
                    if (!core.personality) core.personality = { narrativeStyle: '', communicationStyle: { tone: [], humor: '', formality: '', verbosity: '', vocabularyLevel: '', preferredPronouns: '' } };
                    if (!core.personality.communicationStyle) core.personality.communicationStyle = { tone: [], humor: '', formality: '', verbosity: '', vocabularyLevel: '', preferredPronouns: '' };
                    core.personality.communicationStyle.tone = e.currentTarget.value.split('\n').map(s => s.trim()).filter(Boolean);
                    personaCore = core;
                  }} class="input-field"></textarea>
                </label>
                <label class="flex flex-col gap-1.5">
                  <span class="font-medium text-sm text-gray-700 dark:text-gray-300">Humor</span>
                  <input type="text" bind:value={personaCore.personality.communicationStyle.humor} class="input-field" />
                </label>
                <label class="flex flex-col gap-1.5">
                  <span class="font-medium text-sm text-gray-700 dark:text-gray-300">Formality</span>
                  <input type="text" bind:value={personaCore.personality.communicationStyle.formality} class="input-field" />
                </label>
                <label class="flex flex-col gap-1.5">
                  <span class="font-medium text-sm text-gray-700 dark:text-gray-300">Verbosity</span>
                  <input type="text" bind:value={personaCore.personality.communicationStyle.verbosity} class="input-field" />
                </label>
                <label class="flex flex-col gap-1.5">
                  <span class="font-medium text-sm text-gray-700 dark:text-gray-300">Vocabulary Level</span>
                  <input type="text" bind:value={personaCore.personality.communicationStyle.vocabularyLevel} class="input-field" />
                </label>
                <label class="flex flex-col gap-1.5">
                  <span class="font-medium text-sm text-gray-700 dark:text-gray-300">Preferred Pronouns</span>
                  <input type="text" bind:value={personaCore.personality.communicationStyle.preferredPronouns} class="input-field" />
                </label>
              </div>
              <label class="flex flex-col gap-1.5 mt-4">
                <span class="font-medium text-sm text-gray-700 dark:text-gray-300">Narrative Style</span>
                <textarea rows="3" bind:value={personaCore.personality.narrativeStyle} class="input-field"></textarea>
              </label>
            </section>

            {#if personaCore.personality?.traits}
              <section class="mb-8 p-6 bg-gray-50 dark:bg-gray-800 rounded-lg">
                <h3 class="m-0 mb-4 text-lg font-semibold">Personality Traits (Big Five)</h3>
                <div class="flex flex-col gap-4">
                  {#each [
                    { key: 'openness', label: 'Openness' },
                    { key: 'conscientiousness', label: 'Conscientiousness' },
                    { key: 'extraversion', label: 'Extraversion' },
                    { key: 'agreeableness', label: 'Agreeableness' },
                    { key: 'neuroticism', label: 'Neuroticism' }
                  ] as const as trait}
                    <label class="flex flex-col gap-1.5">
                      <span class="font-medium text-sm text-gray-700 dark:text-gray-300">{trait.label} ({personaCore.personality.traits[trait.key]})</span>
                      <input type="range" min="0" max="1" step="0.05" bind:value={personaCore.personality.traits[trait.key]} class="w-full" />
                    </label>
                  {/each}
                </div>
                <label class="flex flex-col gap-1.5 mt-4">
                  <span class="font-medium text-sm text-gray-700 dark:text-gray-300">Traits Notes</span>
                  <textarea rows="2" bind:value={personaCore.personality.traits.notes} class="input-field"></textarea>
                </label>
              </section>
            {/if}

            <section class="mb-8 p-6 bg-gray-50 dark:bg-gray-800 rounded-lg">
              <h3 class="m-0 mb-4 text-lg font-semibold">Other Personality Traits</h3>
              <label class="flex flex-col gap-1.5">
                <span class="font-medium text-sm text-gray-700 dark:text-gray-300">Archetypes (one per line)</span>
                <textarea rows="3" value={(personaCore.personality?.archetypes ?? []).join('\n')} on:input={(e) => {
                  if (!core.personality) core.personality = { narrativeStyle: '', communicationStyle: { tone: [], humor: '', formality: '', verbosity: '', vocabularyLevel: '', preferredPronouns: '' } };
                  core.personality.archetypes = e.currentTarget.value.split('\n').map(s => s.trim()).filter(Boolean);
                  personaCore = core;
                }} class="input-field"></textarea>
              </label>
              <label class="flex flex-col gap-1.5 mt-4">
                <span class="font-medium text-sm text-gray-700 dark:text-gray-300">Aesthetic (one per line)</span>
                <textarea rows="3" value={(personaCore.personality?.aesthetic ?? []).join('\n')} on:input={(e) => {
                  if (!core.personality) core.personality = { narrativeStyle: '', communicationStyle: { tone: [], humor: '', formality: '', verbosity: '', vocabularyLevel: '', preferredPronouns: '' } };
                  core.personality.aesthetic = e.currentTarget.value.split('\n').map(s => s.trim()).filter(Boolean);
                  personaCore = core;
                }} class="input-field"></textarea>
              </label>
              <label class="flex flex-col gap-1.5 mt-4">
                <span class="font-medium text-sm text-gray-700 dark:text-gray-300">Interests (one per line)</span>
                <textarea rows="3" value={(personaCore.personality?.interests ?? []).join('\n')} on:input={(e) => {
                  if (!core.personality) core.personality = { narrativeStyle: '', communicationStyle: { tone: [], humor: '', formality: '', verbosity: '', vocabularyLevel: '', preferredPronouns: '' } };
                  core.personality.interests = e.currentTarget.value.split('\n').map(s => s.trim()).filter(Boolean);
                  personaCore = core;
                }} class="input-field"></textarea>
              </label>
            </section>

          {:else if coreTab === 'values'}
            <section class="mb-8 p-6 bg-gray-50 dark:bg-gray-800 rounded-lg">
              <h3 class="m-0 mb-4 text-lg font-semibold">Core Values</h3>
              {#if personaCore.values?.core}
                {#each personaCore.values.core as coreValue, i}
                  <div class="p-4 bg-white dark:bg-gray-900 border border-gray-200 dark:border-gray-700 rounded-lg mb-4">
                    <div class="flex justify-between items-center mb-3">
                      <span class="font-semibold text-purple-600">#{coreValue.priority}</span>
                      {#if !isReadOnly}
                        <button class="btn-danger btn-sm" on:click={() => removeCoreValue(i)}>Remove</button>
                      {/if}
                    </div>
                    <label class="flex flex-col gap-1.5">
                      <span class="font-medium text-sm text-gray-700 dark:text-gray-300">Value</span>
                      <input type="text" bind:value={coreValue.value} class="input-field" />
                    </label>
                    <label class="flex flex-col gap-1.5 mt-3">
                      <span class="font-medium text-sm text-gray-700 dark:text-gray-300">Description</span>
                      <textarea rows="2" bind:value={coreValue.description} class="input-field"></textarea>
                    </label>
                    <label class="flex flex-col gap-1.5 mt-3">
                      <span class="font-medium text-sm text-gray-700 dark:text-gray-300">Priority</span>
                      <input type="number" min="1" bind:value={coreValue.priority} class="input-field" />
                    </label>
                  </div>
                {/each}
              {/if}
              {#if !isReadOnly}
                <button class="btn-primary" on:click={addCoreValue}>+ Add Core Value</button>
              {/if}
            </section>

            <section class="mb-8 p-6 bg-gray-50 dark:bg-gray-800 rounded-lg">
              <h3 class="m-0 mb-4 text-lg font-semibold">Boundaries</h3>
              <label class="flex flex-col gap-1.5">
                <span class="font-medium text-sm text-gray-700 dark:text-gray-300">Boundaries (one per line)</span>
                <textarea rows="5" value={(personaCore.values?.boundaries ?? []).join('\n')} on:input={(e) => {
                  if (!core.values) core.values = { boundaries: [] };
                  core.values.boundaries = e.currentTarget.value.split('\n').map(s => s.trim()).filter(Boolean);
                  personaCore = core;
                }} class="input-field"></textarea>
              </label>
            </section>

          {:else if coreTab === 'goals'}
            {#each [
              { key: 'shortTerm', label: 'Short-Term Goals', statuses: ['pending', 'active', 'completed', 'paused'] },
              { key: 'midTerm', label: 'Mid-Term Goals', statuses: ['pending', 'active', 'design', 'planning', 'completed'] },
              { key: 'longTerm', label: 'Long-Term Goals', statuses: ['aspirational', 'ongoing', 'active', 'completed'] }
            ] as const as goalType}
              <section class="mb-8 p-6 bg-gray-50 dark:bg-gray-800 rounded-lg">
                <h3 class="m-0 mb-4 text-lg font-semibold">{goalType.label}</h3>
                {#if personaCore.goals?.[goalType.key]}
                  {#each personaCore.goals[goalType.key] as goal, i}
                    <div class="p-4 bg-white dark:bg-gray-900 border border-gray-200 dark:border-gray-700 rounded-lg mb-4">
                      {#if !isReadOnly}
                        <button class="btn-danger btn-sm float-right" on:click={() => removeGoal(goalType.key, i)}>Remove</button>
                      {/if}
                      <label class="flex flex-col gap-1.5">
                        <span class="font-medium text-sm text-gray-700 dark:text-gray-300">Goal</span>
                        <input type="text" bind:value={goal.goal} class="input-field" />
                      </label>
                      <label class="flex flex-col gap-1.5 mt-3">
                        <span class="font-medium text-sm text-gray-700 dark:text-gray-300">Status</span>
                        <select bind:value={goal.status} class="select-field">
                          {#each goalType.statuses as status}
                            <option value={status}>{status.charAt(0).toUpperCase() + status.slice(1)}</option>
                          {/each}
                        </select>
                      </label>
                      <label class="flex flex-col gap-1.5 mt-3">
                        <span class="font-medium text-sm text-gray-700 dark:text-gray-300">Notes</span>
                        <textarea rows="2" bind:value={goal.notes} class="input-field"></textarea>
                      </label>
                    </div>
                  {/each}
                {/if}
                {#if !isReadOnly}
                  <button class="btn-primary" on:click={() => addGoal(goalType.key)}>+ Add {goalType.label.replace(' Goals', '')} Goal</button>
                {/if}
              </section>
            {/each}

          {:else if coreTab === 'context'}
            <section class="mb-8 p-6 bg-gray-50 dark:bg-gray-800 rounded-lg">
              <h3 class="m-0 mb-4 text-lg font-semibold">Domains</h3>
              <label class="flex flex-col gap-1.5">
                <span class="font-medium text-sm text-gray-700 dark:text-gray-300">Domains of Expertise (one per line)</span>
                <textarea rows="4" value={(personaCore.context?.domains ?? []).join('\n')} on:input={(e) => {
                  if (!core.context) core.context = { domains: [], projects: [], currentFocus: [] };
                  core.context.domains = e.currentTarget.value.split('\n').map(s => s.trim()).filter(Boolean);
                  personaCore = core;
                }} class="input-field"></textarea>
              </label>
            </section>

            <section class="mb-8 p-6 bg-gray-50 dark:bg-gray-800 rounded-lg">
              <h3 class="m-0 mb-4 text-lg font-semibold">Projects</h3>
              {#if personaCore.context?.projects}
                {#each personaCore.context.projects as project, i}
                  <div class="p-4 bg-white dark:bg-gray-900 border border-gray-200 dark:border-gray-700 rounded-lg mb-4">
                    {#if !isReadOnly}
                      <button class="btn-danger btn-sm float-right" on:click={() => removeProject(i)}>Remove</button>
                    {/if}
                    <label class="flex flex-col gap-1.5">
                      <span class="font-medium text-sm text-gray-700 dark:text-gray-300">Project Name</span>
                      <input type="text" bind:value={project.name} class="input-field" />
                    </label>
                    <label class="flex flex-col gap-1.5 mt-3">
                      <span class="font-medium text-sm text-gray-700 dark:text-gray-300">Status</span>
                      <select bind:value={project.status} class="select-field">
                        <option value="active">Active</option>
                        <option value="paused">Paused</option>
                        <option value="completed">Completed</option>
                        <option value="planning">Planning</option>
                      </select>
                    </label>
                    <label class="flex flex-col gap-1.5 mt-3">
                      <span class="font-medium text-sm text-gray-700 dark:text-gray-300">Summary</span>
                      <textarea rows="2" bind:value={project.summary} class="input-field"></textarea>
                    </label>
                  </div>
                {/each}
              {/if}
              {#if !isReadOnly}
                <button class="btn-primary" on:click={addProject}>+ Add Project</button>
              {/if}
            </section>

            <section class="mb-8 p-6 bg-gray-50 dark:bg-gray-800 rounded-lg">
              <h3 class="m-0 mb-4 text-lg font-semibold">Current Focus</h3>
              <label class="flex flex-col gap-1.5">
                <span class="font-medium text-sm text-gray-700 dark:text-gray-300">Current Focus Areas (one per line)</span>
                <textarea rows="4" value={(personaCore.context?.currentFocus ?? []).join('\n')} on:input={(e) => {
                  if (!core.context) core.context = { domains: [], projects: [], currentFocus: [] };
                  core.context.currentFocus = e.currentTarget.value.split('\n').map(s => s.trim()).filter(Boolean);
                  personaCore = core;
                }} class="input-field"></textarea>
              </label>
            </section>

          {:else if coreTab === 'advanced'}
            <section class="mb-8 p-6 bg-gray-50 dark:bg-gray-800 rounded-lg">
              <h3 class="m-0 mb-4 text-lg font-semibold">Decision Heuristics</h3>
              {#if personaCore.decisionHeuristics}
                {#each personaCore.decisionHeuristics as heuristic, i}
                  <div class="p-4 bg-white dark:bg-gray-900 border border-gray-200 dark:border-gray-700 rounded-lg mb-4">
                    {#if !isReadOnly}
                      <button class="btn-danger btn-sm float-right" on:click={() => removeDecisionHeuristic(i)}>Remove</button>
                    {/if}
                    <label class="flex flex-col gap-1.5">
                      <span class="font-medium text-sm text-gray-700 dark:text-gray-300">Signal</span>
                      <input type="text" bind:value={heuristic.signal} class="input-field" />
                    </label>
                    <label class="flex flex-col gap-1.5 mt-3">
                      <span class="font-medium text-sm text-gray-700 dark:text-gray-300">Response</span>
                      <textarea rows="2" bind:value={heuristic.response} class="input-field"></textarea>
                    </label>
                    <label class="flex flex-col gap-1.5 mt-3">
                      <span class="font-medium text-sm text-gray-700 dark:text-gray-300">Evidence (optional)</span>
                      <input type="text" bind:value={heuristic.evidence} class="input-field" />
                    </label>
                  </div>
                {/each}
              {/if}
              {#if !isReadOnly}
                <button class="btn-primary" on:click={addDecisionHeuristic}>+ Add Decision Heuristic</button>
              {/if}
            </section>

            <section class="mb-8 p-6 bg-gray-50 dark:bg-gray-800 rounded-lg">
              <h3 class="m-0 mb-4 text-lg font-semibold">Writing Style</h3>
              {#if personaCore.writingStyle}
                <label class="flex flex-col gap-1.5">
                  <span class="font-medium text-sm text-gray-700 dark:text-gray-300">Structure</span>
                  <textarea rows="2" bind:value={personaCore.writingStyle.structure} class="input-field"></textarea>
                </label>
                <label class="flex flex-col gap-1.5 mt-4">
                  <span class="font-medium text-sm text-gray-700 dark:text-gray-300">Motifs (one per line)</span>
                  <textarea rows="3" value={(personaCore.writingStyle.motifs ?? []).join('\n')} on:input={(e) => {
                    if (!core.writingStyle) core.writingStyle = { structure: '', motifs: [], defaultMantra: '' };
                    core.writingStyle.motifs = e.currentTarget.value.split('\n').map(s => s.trim()).filter(Boolean);
                    personaCore = core;
                  }} class="input-field"></textarea>
                </label>
                <label class="flex flex-col gap-1.5 mt-4">
                  <span class="font-medium text-sm text-gray-700 dark:text-gray-300">Default Mantra</span>
                  <input type="text" bind:value={personaCore.writingStyle.defaultMantra} class="input-field" />
                </label>
              {/if}
            </section>

            <section class="mb-8 p-6 bg-gray-50 dark:bg-gray-800 rounded-lg">
              <h3 class="m-0 mb-4 text-lg font-semibold">Background & Notes</h3>
              <label class="flex flex-col gap-1.5">
                <span class="font-medium text-sm text-gray-700 dark:text-gray-300">Background</span>
                <textarea rows="4" bind:value={personaCore.background} class="input-field"></textarea>
              </label>
              <label class="flex flex-col gap-1.5 mt-4">
                <span class="font-medium text-sm text-gray-700 dark:text-gray-300">Notes</span>
                <textarea rows="4" bind:value={personaCore.notes} class="input-field"></textarea>
              </label>
            </section>
          {/if}
          </fieldset>

          {#if !isReadOnly}
            <div class="mt-8 flex justify-end">
              <button class="btn-primary px-6 py-3" on:click={savePersonaCore} disabled={saving}>
                {saving ? 'Saving...' : 'Save Core Identity'}
              </button>
            </div>
          {/if}
        </div>
      </div>

    {:else if editorTab === 'facets' && facetsConfig}
      <div class="flex-1 overflow-y-auto p-4">
        <div class="flex justify-between items-center mb-6">
          <h3 class="m-0 text-xl font-semibold">Persona Facets</h3>
          <div class="flex gap-2">
            <button class="btn-secondary" on:click={reloadFacets} disabled={reloadingFacets}>
              {reloadingFacets ? 'Loading...' : 'Refresh'}
            </button>
            {#if !isReadOnly}
              <button class="btn-primary" on:click={addFacet}>+ Add Facet</button>
            {/if}
          </div>
        </div>

        {#if Object.keys(facetsConfig.facets).length === 0}
          <div class="p-6 mb-8 rounded-lg border border-red-300 bg-red-50 text-red-800 dark:border-red-700 dark:bg-red-900/30 dark:text-red-300">
            No persona facets were returned. Persona loading is blocked until the configuration is repaired.
          </div>
        {:else}
          <fieldset disabled={isReadOnly} class="border-0 m-0 p-0 min-w-0">
          <div class="flex flex-col gap-4 mb-8">
            {#each Object.entries(facetsConfig.facets) as [facetId, facet]}
            <div class="p-6 bg-gray-50 dark:bg-gray-800 border border-gray-200 dark:border-gray-700 rounded-lg">
              <div class="flex justify-between items-center mb-4">
                <h4 class="m-0 text-lg font-semibold">{facet.name}</h4>
                {#if facetId !== 'default' && !isReadOnly}
                  <button class="btn-danger btn-sm" on:click={() => removeFacet(facetId)}>Remove</button>
                {/if}
              </div>
              <div class="flex flex-col gap-4">
                <label class="flex flex-col gap-1.5">
                  <span class="font-medium text-sm text-gray-700 dark:text-gray-300">Name</span>
                  <input type="text" bind:value={facet.name} class="input-field" />
                </label>
                <label class="flex flex-col gap-1.5">
                  <span class="font-medium text-sm text-gray-700 dark:text-gray-300">Description</span>
                  <textarea rows="2" bind:value={facet.description} class="input-field"></textarea>
                </label>
                <div class="grid grid-cols-1 md:grid-cols-3 gap-4 items-end">
                  <label class="flex flex-col gap-1.5">
                    <span class="font-medium text-sm text-gray-700 dark:text-gray-300">Persona File</span>
                    {#if facetId === 'inactive'}
                      <input type="text" value="(none — Persona Off)" disabled class="input-field opacity-60 cursor-not-allowed" />
                    {:else}
                      <input type="text" bind:value={facet.personaFile} class="input-field" />
                    {/if}
                  </label>
                  <label class="flex flex-col gap-1.5">
                    <span class="font-medium text-sm text-gray-700 dark:text-gray-300">Color</span>
                    <input type="text" bind:value={facet.color} class="input-field" />
                  </label>
                  <label class="flex items-center gap-2">
                    <input type="checkbox" bind:checked={facet.enabled} />
                    <span class="font-medium text-sm text-gray-700 dark:text-gray-300">Enabled</span>
                  </label>
                </div>
                <label class="flex flex-col gap-1.5">
                  <span class="font-medium text-sm text-gray-700 dark:text-gray-300">Usage Hints (one per line)</span>
                  <textarea rows="2" value={(facet.usageHints ?? []).join('\n')} on:input={(e) => {
                    facet.usageHints = e.currentTarget.value.split('\n').map(s => s.trim()).filter(Boolean);
                  }} class="input-field"></textarea>
                </label>
              </div>
            </div>
            {/each}
          </div>
          </fieldset>
        {/if}

        {#if !isReadOnly}
          <div class="flex justify-end">
            <button class="btn-primary px-6 py-3" on:click={saveFacets} disabled={saving}>
              {saving ? 'Saving...' : 'Save Facets'}
            </button>
          </div>
        {/if}
      </div>

    {:else if editorTab === 'facets'}
      <div class="flex-1 overflow-y-auto p-6">
        <div class="p-6 rounded-lg border border-red-300 bg-red-50 text-red-800 dark:border-red-700 dark:bg-red-900/30 dark:text-red-300">
          <h3 class="m-0 mb-2 text-lg font-semibold">Persona facets unavailable</h3>
          <p class="m-0 mb-4">{reloadingFacets ? 'Loading persona facets...' : (error || 'No persona facet configuration was returned.')}</p>
          <button class="btn-danger" on:click={reloadFacets} disabled={reloadingFacets}>
            {reloadingFacets ? 'Loading...' : 'Retry'}
          </button>
        </div>
      </div>

    {:else if editorTab === 'insights'}
      <div class="flex-1 overflow-y-auto p-4">
        <div class="flex justify-between items-start mb-6">
          <div>
            <h3 class="m-0 mb-2 text-xl font-semibold">Persona Insights</h3>
            <p class="m-0 text-sm text-gray-500 dark:text-gray-400 max-w-xl">
              Track evidence-backed persona changes. Psychotherapist records the supporting memories, confidence, and reason for every applied update.
            </p>
          </div>
          <button class="btn-secondary" on:click={loadInsights} disabled={loadingInsights}>
            {loadingInsights ? 'Loading...' : 'Refresh'}
          </button>
        </div>

        {#if loadingInsights && !insights}
          <div class="text-center py-12">Loading insights...</div>
        {:else if insights && insights.entries.length === 0}
          <div class="text-center py-12 text-gray-500 dark:text-gray-400">
            <p>No insights yet. Run Psychotherapist to review recent conversations for durable, evidence-backed persona changes.</p>
            <p class="text-sm mt-2 text-gray-400">Go to Agent Catalog → Run Psychotherapist to get started.</p>
          </div>
        {:else if insights && insights.entries.length > 0}
          <div class="flex flex-col gap-4">
            {#each insights.entries as entry}
              <div class="flex gap-4 p-4 bg-gray-50 dark:bg-gray-800 rounded-lg border border-gray-200 dark:border-gray-700">
                <div class="flex items-center justify-center w-8 h-8 rounded-full flex-shrink-0 {insightPresentation[entry.type].background}">
                  <span class="text-white font-bold">{insightPresentation[entry.type].icon}</span>
                </div>
                <div class="flex-1">
                  <div class="flex items-center gap-3 mb-2">
                    <span class="font-semibold capitalize">{entry.category}</span>
                    <span class="text-xs uppercase font-medium {insightPresentation[entry.type].text}">{entry.type}</span>
                  </div>
                  <div class="flex flex-wrap gap-2 mb-3">
                    {#each entry.items as item}
                      <span class="inline-block px-3 py-1 bg-gray-200 dark:bg-gray-700 rounded-full text-sm text-gray-700 dark:text-gray-300">{item}</span>
                    {/each}
                  </div>
                  {#if entry.reasoning}
                    <div class="my-3 p-3 bg-gray-100 dark:bg-gray-900 rounded border-l-3 border-purple-500">
                      <span class="block text-xs font-semibold text-purple-600 dark:text-purple-400 uppercase tracking-wide mb-1">Reasoning:</span>
                      <span class="text-sm text-gray-700 dark:text-gray-300 leading-relaxed">{entry.reasoning}</span>
                    </div>
                  {/if}
                  <div class="flex items-center gap-4 text-xs text-gray-500 dark:text-gray-400">
                    <span>{formatDate(entry.timestamp)}</span>
                    <span>{entry.memoriesAnalyzed} memories · {Math.round(entry.confidence * 100)}% confidence
                      {#if entry.sessionId}
                        · Session: {entry.sessionId.slice(-8)}
                      {/if}
                    </span>
                  </div>
                </div>
              </div>
            {/each}
          </div>
          {#if insights.lastUpdated}
            <div class="mt-6 pt-4 border-t border-gray-200 dark:border-gray-700 text-xs text-gray-500 dark:text-gray-400 text-center">
              Last updated: {formatDate(insights.lastUpdated)}
            </div>
          {/if}
        {/if}
      </div>

    {:else if editorTab === 'archives'}
      <div class="flex-1 overflow-y-auto p-4">
        <div class="flex justify-between items-start mb-6">
          <div>
            <h3 class="m-0 mb-2 text-xl font-semibold">Persona Archives</h3>
            <p class="m-0 text-sm text-gray-500 dark:text-gray-400 max-w-xl">
              View and restore previous versions of your persona profile. Archives are automatically created by the Psychotherapist agent before updates.
            </p>
          </div>
          <button class="btn-secondary" on:click={loadArchives} disabled={loadingArchives}>
            {loadingArchives ? 'Loading...' : 'Refresh'}
          </button>
        </div>

        {#if loadingArchives && archives.length === 0}
          <div class="text-center py-12">Loading archives...</div>
        {:else if archives.length === 0 && !error}
          <div class="text-center py-12 text-gray-500 dark:text-gray-400">
            <p>No archives found. Archives are created automatically when the Psychotherapist agent updates your persona.</p>
          </div>
        {:else}
          <div class="flex flex-col gap-4">
            {#each archives as archive}
              <div class="p-5 bg-gray-50 dark:bg-gray-800 border border-gray-200 dark:border-gray-700 rounded-lg transition-all hover:border-purple-500 dark:hover:border-purple-400">
                <div class="flex justify-between items-start mb-3">
                  <div>
                    <h4 class="m-0 mb-1 text-lg font-semibold">{archive.identity?.name ?? archive.filename}</h4>
                    <span class="text-sm text-gray-500 dark:text-gray-400 font-mono">{formatDate(archive.createdAt)}</span>
                  </div>
                  <div class="flex gap-2">
                    <button class="btn-secondary btn-sm" on:click={() => viewArchive(archive.filename)} disabled={loadingArchiveView}>View</button>
                    {#if !isReadOnly}
                      <button class="btn-primary btn-sm" on:click={() => restoreArchive(archive.filename)} disabled={saving}>Restore</button>
                      <button class="btn-danger btn-sm" on:click={() => deleteArchive(archive.filename)} disabled={saving}>Delete</button>
                    {/if}
                  </div>
                </div>
                <div class="flex gap-6 text-sm text-gray-500 dark:text-gray-400">
                  <span>Role: {archive.identity?.role ?? ''}</span>
                  <span>Version: {archive.version}</span>
                  <span>Size: {formatFileSize(archive.size)}</span>
                </div>
              </div>
            {/each}
          </div>
        {/if}

        {#if selectedArchive}
          <div class="fixed inset-0 bg-black/60 flex items-center justify-center z-[1000]">
            <div class="bg-white dark:bg-gray-800 rounded-lg w-[90%] max-w-4xl max-h-[85vh] flex flex-col shadow-2xl" on:keydown={(e) => e.key === 'Escape' && closeArchiveViewer()} role="dialog" aria-modal="true" aria-labelledby="archive-viewer-title" tabindex="-1">
              <div class="flex justify-between items-center p-5 border-b border-gray-200 dark:border-gray-700">
                <h3 id="archive-viewer-title" class="m-0 text-xl font-semibold">Archive Viewer</h3>
                <button class="w-8 h-8 flex items-center justify-center rounded text-2xl text-gray-500 hover:bg-gray-100 dark:hover:bg-gray-700 transition-all" aria-label="Close archive viewer" on:click={closeArchiveViewer}>×</button>
              </div>
              <div class="flex-1 overflow-y-auto p-6">
                <pre class="m-0 p-4 bg-gray-50 dark:bg-gray-900 border border-gray-200 dark:border-gray-700 rounded text-sm overflow-x-auto">{JSON.stringify(selectedArchive, null, 2)}</pre>
              </div>
              <div class="p-4 border-t border-gray-200 dark:border-gray-700 flex justify-end">
                <button class="btn-secondary" on:click={closeArchiveViewer}>Close</button>
              </div>
            </div>
          </div>
        {/if}
      </div>
    {/if}
  {/if}
</div>

<style>
  .border-l-3 {
    border-left-width: 3px;
  }
</style>
