<script lang="ts">
  import { onMount } from 'svelte';
  import { readable, type Readable } from 'svelte/store';
  import { MODEL_ROLE_OPTIONS } from '@metahuman/core/model-roles';
  import { apiFetch, getApiBaseUrl, isHostedUi, readJsonSafe } from '../lib/client/api-config';
  import { applyAssistantSpeechPreference, speechOutputSettings, speechOutputState } from '../lib/client/assistant-speech-preference';
  import { useTTS } from '../lib/client/composables/useTTS';
  import { buildBaseModelChoices, buildModelRoleSections } from '../lib/client/model-role-presentation';
  import { getRemoteSyncConfig } from '../lib/client/profile-sync';
  import { activeView, graphEditorHref, statusRefreshTrigger, statusStore } from '../stores/navigation';
  import { canWriteMemory, currentMode, isOwner } from '../stores/security-policy';
  import CognitiveRoutingSection from './server-status/CognitiveRoutingSection.svelte';
  import ComputeHostSection from './server-status/ComputeHostSection.svelte';
  import { executeApplyModelPreset, executeAssignModelToRole, fetchModelRegistryForMode } from './server-status/model-registry-api';
  import { buildSyncedModelRoles, detectActiveModelPreset, findAssignedModelInPools, resolveLocalPresetModel } from './server-status/model-routing';
  import {
    checkRemoteServerHealthRequest, fetchServerStatusBatch, fetchStatusEndpointWithTimeout, fetchVoiceServiceStatusItem,
    getRemoteServerTooltip as formatRemoteServerTooltip, getStatusIcon as formatStatusIcon,
    getStatusText as formatStatusText, isModelConfigurationMode,
    normalizeServerState as computeNormalizedServerState, readJsonWithFallback,
    reportStatusFetchFailure as logStatusFetchFailure,
  } from './server-status/status-helpers';
  import StorageAndTelemetrySection from './server-status/StorageAndTelemetrySection.svelte';
  import {
    createInitialBackendAvailability, SERVER_CONFIGS, STATUS_FETCH_TIMEOUT_MS,
    type AvailableModel, type BackendAvailability, type BaseModelChoice, type BigBrotherInfo, type EventBusInfo,
    type LLMBackendInfo, type ModelCategories, type ModelConfigurationMode, type ModelPresetId, type ModelRoleInfo,
    type ProfileStorageSummary, type RemoteSyncConfig, type ServerInfo, type SpeechOutputState, type StorageDeviceOption, type WorkflowModelSummary,
  } from './server-status/types';
  import {
    fetchProfileStorageSnapshot, fetchVoicePreferencesData, persistVoiceQuickPreference, postVoiceServiceControl,
    type QuickVoiceInnerProvider, type QuickVoiceProvider,
  } from './server-status/voice-and-storage';
  import VoiceServicesSection from './server-status/VoiceServicesSection.svelte';

  function optionalStore<T>(store: Readable<T> | undefined, fallback: T): Readable<T> {
    return store ?? (typeof readable === 'function' ? readable(fallback) : { subscribe: run => { run(fallback); return () => {}; } });
  }

  const safeCanWriteMemory = optionalStore(typeof canWriteMemory !== 'undefined' ? canWriteMemory : undefined, true);
  const CONFIGURABLE_MODEL_ROLES = MODEL_ROLE_OPTIONS.map(option => option.value);
  const serverConfigs = SERVER_CONFIGS,
    isClosed = () => typeof closed === 'boolean' && closed,
    readJson = <T = any>(res: Response): Promise<T | null> =>
      readJsonWithFallback<T>(res, typeof readJsonSafe === 'function' ? readJsonSafe : undefined);
  const ttsApi = typeof useTTS === 'function' ? useTTS() : null;

  let servers: ServerInfo[] = [], llmBackend: LLMBackendInfo | null = null;
  let bigBrother: BigBrotherInfo | null = null, eventBus: EventBusInfo | null = null, loading = true;
  let actionInProgress: string | null = null, actionNotice = '', actionError = '';
  let voiceActions: Record<string, boolean> = {}, voiceRemoteUrlInputs: Record<string, string> = {};
  let voiceOutputTarget: SpeechOutputState = 'browser';
  let voiceTtsProvider: QuickVoiceProvider = 'kokoro', voiceTtsInnerProvider: QuickVoiceInnerProvider = 'same';
  let voiceTtsFeatureProviders: Record<string, string> = {};
  let voicePrefsLoaded = false, savingVoicePref = false, ignoringSelfVoiceUpdate = false;
  let mounted = false, closed = false, isPageVisible = true, statusFetchInProgress = false;
  let statusErrors: Record<string, string> = {};
  let statusRead: AbortController | undefined, registryRead: AbortController | undefined;
  let remoteRead: AbortController | undefined, storageRead: AbortController | undefined, voicePrefRead: AbortController | undefined;
  let remoteHealthLoading = false, remoteHealthError = '', guiBrainNodeUrl = '';
  let modelRoles: Record<string, ModelRoleInfo> = {}, resolvedRoleModels: Record<string, ModelRoleInfo> = {};
  let workflowModels: WorkflowModelSummary[] = [], availableModels: AvailableModel[] = [];
  let hasModelRegistry = false, loadingModelRegistry = false, modelConfigurationMode: ModelConfigurationMode = 'dual';
  let roleAssignments: Record<string, string> = {}, defaultRoleAssignments: Record<string, string> = {};
  let cognitiveModeMappings: Record<string, Record<string, string | null | undefined>> = {}, loraEnabled: Record<string, boolean> = {};
  let modelConfigurationError = '', modelConfigurationNotice = '', savingModelRole: string | null = null;
  let modelCategories: ModelCategories = { local: [], remote: [], bigBrother: [] };
  let backendAvailability: BackendAvailability = createInitialBackendAvailability();
  let profileStorage: ProfileStorageSummary | null = null, storageDevices: StorageDeviceOption[] = [];
  let syncConfig: RemoteSyncConfig | null = null, storageError = '';

  function normalizeServerState(data: any): Pick<ServerInfo, 'status' | 'healthy'> { return computeNormalizedServerState(data); }
  function fetchStatusEndpoint(endpoint: string, parentSignal?: AbortSignal): Promise<Response> {
    return fetchStatusEndpointWithTimeout(apiFetch, endpoint, parentSignal, STATUS_FETCH_TIMEOUT_MS);
  }
  function reportStatusFetchFailure(label: string, error: unknown): string { return logStatusFetchFailure(label, error); }
  function getStatusIcon(server: ServerInfo): string { return formatStatusIcon(server); }
  function getStatusText(server: ServerInfo): string { return formatStatusText(server); }
  function getRemoteServerTooltip(ba: BackendAvailability['remoteServer'], pending: boolean, error: string, models: AvailableModel[]): string {
    return formatRemoteServerTooltip(ba, pending, error, models);
  }

  async function fetchVoiceServiceStatus(server: Pick<ServerInfo, 'name' | 'displayName' | 'endpoint'>, signal?: AbortSignal): Promise<ServerInfo> {
    return fetchVoiceServiceStatusItem({
      server, apiFetch, readJson, signal, isClosed,
      onRemoteUrl: (name, remoteUrl) => {
        if (voiceRemoteUrlInputs[name] === undefined) voiceRemoteUrlInputs = { ...voiceRemoteUrlInputs, [name]: remoteUrl };
      },
    });
  }

  async function fetchServerStatus() {
    if (isClosed()) return;
    if (statusFetchInProgress) {
      console.log('[ServerStatus] Skipping refresh; previous refresh still running');
      return;
    }
    if (typeof statusRead !== 'undefined') statusRead?.abort();
    const current = (statusRead = new AbortController());
    statusFetchInProgress = true;
    loading = servers.length === 0;
    let newServers: ServerInfo[] = [], errors: Record<string, string> = {};
    const ownerAccess = typeof $isOwner !== 'undefined'
      ? Boolean($isOwner)
      : (typeof isOwner !== 'undefined' && isOwner && typeof isOwner.subscribe === 'function'
          ? (() => { let value = false; isOwner.subscribe(v => { value = Boolean(v); })(); return value; })()
          : true);

    try {
      const batch = await fetchServerStatusBatch({
        apiFetch, readJson, signal: current.signal, ownerAccess, isClosed, serverConfigs,
        onRemoteUrl: (name, remoteUrl) => {
          if (voiceRemoteUrlInputs[name] === undefined) voiceRemoteUrlInputs = { ...voiceRemoteUrlInputs, [name]: remoteUrl };
        },
        onLlmBackend: value => { llmBackend = value; },
        onBigBrother: value => { bigBrother = value; },
        onEventBus: value => { eventBus = value; },
      });
      errors = batch.errors;
      if (current.signal.aborted || isClosed()) return;
      newServers = batch.servers;
      servers = newServers;
    } finally {
      if (!current.signal.aborted && !isClosed()) {
        statusErrors = errors;
        if (newServers.length > 0 || servers.length === 0) servers = newServers;
        loading = false;
      }
      if (typeof statusRead === 'undefined' || statusRead === current) statusFetchInProgress = false;
    }
  }

  function subscribeStatus() {
    return statusStore.subscribe(snapshot => {
      const remoteNext = snapshot?.data?.systemHealth?.backendAvailability;
      if (!remoteNext) return;
      remoteRead?.abort(); remoteHealthLoading = false; remoteHealthError = '';
      const wasConnected = Boolean(
        backendAvailability.remoteServer?.serverUrl === remoteNext.remoteServer?.serverUrl
        && backendAvailability.remoteServer?.connected,
      );
      backendAvailability = { ...remoteNext, remoteServer: { ...remoteNext.remoteServer, connected: wasConnected } };
      if (backendAvailability.remoteServer.configured && backendAvailability.remoteServer.serverUrl) {
        void checkRemoteServerConnection();
      }
    });
  }

  async function checkRemoteServerConnection() {
    const serverUrl = backendAvailability.remoteServer.serverUrl;
    if (!serverUrl) return;
    remoteRead?.abort();
    if (closed) return;
    const current = (remoteRead = new AbortController());
    remoteHealthLoading = true; remoteHealthError = '';
    try {
      const health = await checkRemoteServerHealthRequest({ apiFetch, readJson, serverUrl, signal: current.signal });
      if (current.signal.aborted || closed || backendAvailability.remoteServer.serverUrl !== serverUrl) return;
      backendAvailability.remoteServer.connected = health.connected;
      if (!health.connected) remoteHealthError = health.error;
    } catch (error) {
      if (current.signal.aborted || closed) return;
      backendAvailability.remoteServer.connected = false;
      remoteHealthError = error instanceof Error ? error.message : String(error);
    } finally {
      if (!current.signal.aborted && !closed) remoteHealthLoading = false;
    }
  }

  $: modelRoleSections = buildModelRoleSections(workflowModels, modelConfigurationMode);
  $: discoveredModels = ($statusStore?.data?.systemHealth?.cloudModels || []) as AvailableModel[];

  function syncModelRoleDisplay(assignments: Record<string, string>) {
    modelRoles = buildSyncedModelRoles({
      assignments, configurableRoles: CONFIGURABLE_MODEL_ROLES, resolvedRoleModels,
      modelConfigurationMode, availableModels, discoveredModels,
    });
    hasModelRegistry = Object.keys(modelRoles).length > 0;
  }

  async function selectBaseModel(role: string, key: string) {
    if (typeof $safeCanWriteMemory !== 'undefined' && !$safeCanWriteMemory) return;
    const choice = baseModelChoices.find(model => model.key === key);
    if (!choice) return;
    await assignModelToRole(role, choice.base.id, undefined, !choice.registeredBase && choice.provider === 'llama-cpp' ? choice.base : undefined);
  }

  async function toggleRoleLora(role: string, checked: boolean, choice: BaseModelChoice) {
    if (typeof $safeCanWriteMemory !== 'undefined' && !$safeCanWriteMemory) return;
    loraEnabled = { ...loraEnabled, [role]: checked };
    if (!checked) await selectBaseModel(role, choice.key);
  }

  async function loadModelRegistry(mode: ModelConfigurationMode = modelConfigurationMode) {
    registryRead?.abort();
    if (closed) return;
    const current = (registryRead = new AbortController());
    loadingModelRegistry = true; modelConfigurationError = ''; workflowModels = []; modelRoles = {};
    try {
      const snap = await fetchModelRegistryForMode({ apiFetch, readJson, mode, signal: current.signal });
      if (current.signal.aborted || closed || mode !== modelConfigurationMode) return;
      availableModels = snap.availableModels; resolvedRoleModels = snap.resolvedRoleModels;
      workflowModels = snap.workflowModels; roleAssignments = snap.roleAssignments;
      defaultRoleAssignments = snap.defaultRoleAssignments; cognitiveModeMappings = snap.cognitiveModeMappings;
      if (snap.modelCategories) modelCategories = snap.modelCategories;
      syncModelRoleDisplay(roleAssignments);
    } catch (error) {
      if (current.signal.aborted || closed) return;
      console.error('Error loading model registry:', error);
      modelConfigurationError = error instanceof Error ? error.message : String(error);
    } finally {
      if (!current.signal.aborted && !closed) loadingModelRegistry = false;
    }
  }

  function selectModelConfigurationMode(event: Event) {
    const mode = (event.currentTarget as HTMLSelectElement).value;
    if (!isModelConfigurationMode(mode)) return;
    modelConfigurationMode = mode; modelConfigurationNotice = ''; loraEnabled = {};
    void loadModelRegistry(mode);
  }

  function resolveLocalPresetModelId(role: string, targetMode: ModelConfigurationMode = modelConfigurationMode, localFamily?: '9b' | '35b'): string | undefined {
    return resolveLocalPresetModel({ role, targetMode, localFamily, availableModels, modelCategories, defaultRoleAssignments, cognitiveModeMappings });
  }

  async function applyModelPreset(preset: ModelPresetId) {
    if ((typeof $isOwner !== 'undefined' && !$isOwner) || savingModelRole || loadingModelRegistry) return;
    const mode = modelConfigurationMode;
    savingModelRole = `preset:${preset}`; modelConfigurationError = ''; modelConfigurationNotice = '';
    try {
      const notice = await executeApplyModelPreset({
        preset, mode, configurableRoles: CONFIGURABLE_MODEL_ROLES, modelRoleSections, availableModels, discoveredModels,
        modelCategories, roleAssignments, defaultRoleAssignments, cognitiveModeMappings, llmBackend, apiFetch, readJson,
      });
      if (closed) return;
      loraEnabled = {}; modelConfigurationNotice = notice;
      statusRefreshTrigger.update(n => n + 1);
      await Promise.all([fetchServerStatus(), loadModelRegistry(mode)]);
    } catch (error) {
      console.error('Error applying model preset:', error);
      const failureMessage = error instanceof Error ? error.message : String(error);
      if (!closed) { await loadModelRegistry(mode); if (!closed) modelConfigurationError = failureMessage; }
    } finally {
      if (!closed) { savingModelRole = null; loraEnabled = {}; }
    }
  }

  async function assignModelToRole(role: string, modelId: string, cognitiveModeOverride?: string, baseDefinition?: AvailableModel) {
    if ((typeof $safeCanWriteMemory !== 'undefined' && !$safeCanWriteMemory) || savingModelRole) return;
    const modeCandidate = cognitiveModeOverride || modelConfigurationMode;
    if (!isModelConfigurationMode(modeCandidate)) { modelConfigurationError = `Unsupported model configuration mode: ${modeCandidate}`; return; }
    savingModelRole = role; modelConfigurationError = ''; modelConfigurationNotice = '';
    try {
      const notice = await executeAssignModelToRole({ role, modelId, modeCandidate, baseDefinition, modelRoleSections, apiFetch, readJson });
      statusRefreshTrigger.update(n => n + 1);
      if (closed) return;
      loraEnabled = {}; modelConfigurationNotice = notice;
      await loadModelRegistry();
    } catch (error) {
      console.error('Error assigning model:', error);
      if (!closed) modelConfigurationError = error instanceof Error ? error.message : String(error);
    } finally {
      if (!closed) { if (savingModelRole === role) savingModelRole = null; loraEnabled = {}; }
    }
  }

  async function controlServer(server: ServerInfo, action: 'start' | 'stop') {
    if (typeof $isOwner !== 'undefined' && !$isOwner) return;
    const pending = `${server.name}-${action}`;
    voiceActions[pending] = true;
    try {
      const res = await postVoiceServiceControl({ apiFetch, readJson, server, body: { action }, failureVerb: `${action} ${server.displayName}` });
      if (isClosed()) return;
      if (!res.ok) alert(res.errorMsg);
      else {
        const updated = await fetchVoiceServiceStatus(server);
        if (!isClosed()) servers = servers.map(current => (current.name === server.name ? updated : current));
      }
    } catch (error) {
      if (!isClosed()) alert(`Error ${action}ing ${server.displayName}: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      if (!isClosed()) { const updated = { ...voiceActions }; delete updated[pending]; voiceActions = updated; }
    }
  }

  async function setVoiceServiceTarget(server: ServerInfo, target: 'local' | 'remote', customRemoteUrl?: string) {
    if (typeof $isOwner !== 'undefined' && !$isOwner) return;
    const pending = `${server.name}-target`;
    voiceActions = { ...voiceActions, [pending]: true };
    try {
      const remoteUrl = customRemoteUrl !== undefined ? customRemoteUrl : voiceRemoteUrlInputs[server.name];
      const res = await postVoiceServiceControl({
        apiFetch, readJson, server, body: { action: 'set-target', target, remoteUrl }, failureVerb: `switch ${server.displayName} target`,
      });
      if (isClosed()) return;
      if (!res.ok) alert(res.errorMsg);
      else {
        const updated = await fetchVoiceServiceStatus(server);
        if (!isClosed()) servers = servers.map(current => (current.name === server.name ? updated : current));
      }
    } catch (error) {
      if (!isClosed()) alert(`Error switching ${server.displayName} target: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      if (!isClosed()) { const updated = { ...voiceActions }; delete updated[pending]; voiceActions = updated; }
    }
  }

  async function loadVoicePreferences() {
    voicePrefRead?.abort();
    if (closed) return;
    const current = (voicePrefRead = new AbortController());
    try {
      const snap = await fetchVoicePreferencesData({
        apiFetch, readJson, signal: current.signal, speechOutputState,
        applyAssistantSpeechPreference: typeof applyAssistantSpeechPreference === 'function' ? applyAssistantSpeechPreference : undefined,
      });
      if (current.signal.aborted || closed || !snap) return;
      voiceOutputTarget = snap.target;
      if (snap.provider) voiceTtsProvider = snap.provider;
      if (snap.innerProvider) voiceTtsInnerProvider = snap.innerProvider;
      voiceTtsFeatureProviders = snap.featureProviders ?? {};
      voicePrefsLoaded = true;
    } catch {}
  }

  const handleVoiceSettingsUpdated = () => { if (!ignoringSelfVoiceUpdate) void loadVoicePreferences(); };

  async function saveVoiceQuickPref(patch: { outputTarget?: SpeechOutputState; provider?: QuickVoiceProvider; innerProvider?: QuickVoiceInnerProvider }) {
    if ((typeof $safeCanWriteMemory !== 'undefined' && !$safeCanWriteMemory) || savingVoicePref) return;
    savingVoicePref = true;
    try {
      const res = await persistVoiceQuickPreference({
        apiFetch, patch, previousTarget: voiceOutputTarget, speechOutputSettings,
        applyAssistantSpeechPreference: typeof applyAssistantSpeechPreference === 'function' ? applyAssistantSpeechPreference : undefined,
        ttsApi, storage: typeof localStorage !== 'undefined' ? localStorage : null,
      });
      if (res.ok) {
        if (patch.outputTarget) voiceOutputTarget = patch.outputTarget;
        if (patch.provider) voiceTtsProvider = patch.provider;
        if (patch.innerProvider) voiceTtsInnerProvider = patch.innerProvider;
        if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
          ignoringSelfVoiceUpdate = true;
          try {
            const evt = typeof CustomEvent === 'function' ? new CustomEvent('voice-settings-updated', { detail: res.payload }) : new Event('voice-settings-updated');
            window.dispatchEvent(evt);
          } finally { ignoringSelfVoiceUpdate = false; }
        }
      }
    } catch (error) {
      console.error('Failed to update voice preference:', error);
    } finally { savingVoicePref = false; }
  }

  async function loadProfileStorage() {
    storageRead?.abort();
    if (closed) return;
    const current = (storageRead = new AbortController());
    storageError = '';
    try {
      const snap = await fetchProfileStorageSnapshot({ apiFetch, readJson, getRemoteSyncConfig, signal: current.signal });
      if (current.signal.aborted || closed) return;
      if (snap.profileStorage) profileStorage = snap.profileStorage;
      if (snap.storageDevices) storageDevices = snap.storageDevices;
      if (snap.syncConfig !== undefined) syncConfig = snap.syncConfig;
    } catch (error) {
      if (!current.signal.aborted && !closed) storageError = error instanceof Error ? error.message : String(error);
    }
  }

  function refreshAll() {
    void fetchServerStatus(); void loadModelRegistry(); void loadProfileStorage(); void loadVoicePreferences();
  }

  let lastOwnerStatusFetch: boolean | undefined;
  function syncVisibleServerStatus(isMounted: boolean, pageVisible: boolean, ownerNow: boolean) {
    if (!isMounted) return;
    const ownerChanged = lastOwnerStatusFetch !== undefined && lastOwnerStatusFetch !== ownerNow;
    lastOwnerStatusFetch = ownerNow;
    if (!ownerNow) {
      bigBrother = null; eventBus = null;
      if ('Big Brother' in statusErrors || 'Event Bus' in statusErrors) {
        const nextErrors = { ...statusErrors };
        delete nextErrors['Big Brother']; delete nextErrors['Event Bus'];
        statusErrors = nextErrors;
      }
    }
    if (ownerChanged && statusFetchInProgress) { statusRead?.abort(); statusFetchInProgress = false; }
    if (!pageVisible) return;
    void fetchServerStatus();
  }

  $: syncVisibleServerStatus(mounted, isPageVisible, Boolean($isOwner));

  function handleVisibilityChange() {
    isPageVisible = !document.hidden;
    if (!document.hidden && mounted) void loadModelRegistry();
  }

  onMount(() => {
    closed = false; isPageVisible = !document.hidden; mounted = true;
    const unsubscribeStatus = subscribeStatus();
    void loadProfileStorage(); void loadVoicePreferences();
    let lastActiveMode: string | undefined;
    const modeUnsubscribe = currentMode.subscribe(activeMode => {
      if (!isModelConfigurationMode(activeMode) || activeMode === lastActiveMode) return;
      lastActiveMode = activeMode; modelConfigurationMode = activeMode; modelConfigurationNotice = ''; loraEnabled = {};
      void loadModelRegistry(activeMode);
    });
    document.addEventListener('visibilitychange', handleVisibilityChange);
    if (typeof getApiBaseUrl === 'function') guiBrainNodeUrl = getApiBaseUrl();
    if (typeof window !== 'undefined') {
      window.addEventListener('backend-changed', fetchServerStatus);
      window.addEventListener('voice-settings-updated', handleVoiceSettingsUpdated);
    }
    return () => {
      closed = true; mounted = false;
      statusRead?.abort(); registryRead?.abort(); remoteRead?.abort(); storageRead?.abort(); voicePrefRead?.abort();
      modeUnsubscribe(); unsubscribeStatus();
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      if (typeof window !== 'undefined') {
        window.removeEventListener('backend-changed', fetchServerStatus);
        window.removeEventListener('voice-settings-updated', handleVoiceSettingsUpdated);
      }
    };
  });

  $: isLocalOnlyBackend = llmBackend?.activeBackend === 'llama-cpp' || llmBackend?.activeBackend === 'ollama';
  $: bigBrotherDropdownModels = modelCategories.bigBrother.filter(m => m.id !== 'big-brother.configured' || Object.values(roleAssignments).includes('big-brother.configured'));
  $: baseModelChoices = buildBaseModelChoices([
    ...(isLocalOnlyBackend ? [] : discoveredModels), ...modelCategories.local, ...(isLocalOnlyBackend ? [] : modelCategories.remote),
    ...(isLocalOnlyBackend && !backendAvailability.bigBrother.enabled ? [] : bigBrotherDropdownModels),
    ...Object.values(roleAssignments).flatMap(id => { const m = findAssignedModelInPools(id, availableModels, discoveredModels); return m ? [m] : []; }),
  ]);
  $: activePreset = detectActiveModelPreset({
    configurableRoles: CONFIGURABLE_MODEL_ROLES, roleAssignments, defaultRoleAssignments, cognitiveModeMappings,
    availableModels, discoveredModels, modelCategories, backendAvailability, llmBackend,
  });
</script>

<div class="flex flex-col h-full p-4 gap-3 overflow-hidden">
  <div class="flex justify-between items-center">
    <div>
      <h3 class="text-base font-semibold text-gray-900 dark:text-gray-100 m-0">Servers & Placement</h3>
      <p class="text-[0.6875rem] text-gray-500 dark:text-gray-400 m-0">Local Q6A, Remote Host & Cloud Routing</p>
    </div>
    <button
      class="bg-transparent border border-black/10 dark:border-white/20 rounded-md px-2 py-1 cursor-pointer text-base transition-all hover:bg-black/5 dark:hover:bg-white/5 disabled:opacity-50 disabled:cursor-not-allowed"
      on:click={refreshAll} disabled={loading} title="Refresh server statuses and routing"
    >{loading ? '⏳' : '🔄'}</button>
  </div>

  {#if Object.keys(statusErrors).length}
    <div class="banner banner-error">{#each Object.values(statusErrors) as error}<p>{error}</p>{/each}</div>
  {/if}
  {#if actionError}
    <div class="rounded border border-red-500/30 bg-red-500/10 px-2.5 py-1.5 text-xs text-red-600 dark:text-red-300" role="alert">{actionError}</div>
  {:else if actionNotice}
    <div class="rounded border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-1.5 text-xs text-emerald-700 dark:text-emerald-300" role="status">{actionNotice}</div>
  {/if}

  {#if loading && servers.length === 0 && !llmBackend && !bigBrother && !eventBus}
    <div class="text-center py-8 text-gray-500 dark:text-gray-400 text-sm">Loading server status...</div>
  {:else}
    <div class="flex flex-col gap-3 overflow-y-auto pr-0.5">
      <ComputeHostSection
        {llmBackend} {bigBrother} {backendAvailability} {statusErrors} bind:actionInProgress
        isOwnerAccess={Boolean($isOwner)} hostedUi={typeof isHostedUi === 'function' && isHostedUi()}
        {discoveredModels} {remoteHealthLoading} {remoteHealthError} bind:guiBrainNodeUrl {apiFetch} {readJson}
        onCheckRemoteConnection={checkRemoteServerConnection}
        onRefreshStatusAndRegistry={async () => { await Promise.all([fetchServerStatus(), loadModelRegistry()]); }}
        onRefreshStatus={fetchServerStatus} onRefreshAll={refreshAll}
        onActionFeedback={(notice, err) => { actionNotice = notice; actionError = err; }}
        onRemoteServerChanged={next => { backendAvailability.remoteServer = next; }}
      />
      <CognitiveRoutingSection
        {hasModelRegistry} {loadingModelRegistry} {savingModelRole} {modelConfigurationMode}
        {modelConfigurationError} {modelConfigurationNotice} {activePreset} {modelRoleSections}
        {modelRoles} {roleAssignments} {loraEnabled} {baseModelChoices} {workflowModels}
        isOwnerAccess={Boolean($isOwner)} canWriteAccess={Boolean($safeCanWriteMemory)}
        graphEditorUrl={graphEditorHref()} onApplyModelPreset={applyModelPreset}
        onSelectMode={selectModelConfigurationMode} onSelectBaseModel={selectBaseModel}
        onToggleRoleLora={toggleRoleLora} onAssignModelToRole={(role, modelId) => assignModelToRole(role, modelId)}
        onRefreshRegistry={() => loadModelRegistry()}
      />
      <VoiceServicesSection
        {servers} {voicePrefsLoaded} {savingVoicePref} {voiceOutputTarget} {voiceTtsProvider} {voiceTtsInnerProvider}
        {voiceTtsFeatureProviders} {voiceActions} {voiceRemoteUrlInputs} isOwnerAccess={Boolean($isOwner)} canWriteAccess={Boolean($safeCanWriteMemory)}
        onOpenVoiceSettings={() => activeView.set('voice')} onSaveVoiceQuickPref={saveVoiceQuickPref}
        onControlServer={controlServer} onSetVoiceServiceTarget={setVoiceServiceTarget}
        onUpdateVoiceRemoteUrlInput={(name, val) => { voiceRemoteUrlInputs = { ...voiceRemoteUrlInputs, [name]: val }; }}
      />
      <StorageAndTelemetrySection
        {profileStorage} {storageDevices} {syncConfig} bind:storageError {eventBus} bind:actionInProgress
        isOwnerAccess={Boolean($isOwner)} canWriteAccess={Boolean($safeCanWriteMemory)} {apiFetch} {readJson}
        onReloadStorage={loadProfileStorage} onRefreshStatus={fetchServerStatus}
      />
    </div>
  {/if}
</div>
