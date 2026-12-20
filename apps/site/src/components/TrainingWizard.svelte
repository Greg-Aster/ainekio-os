<script lang="ts">
  import { onMount, createEventDispatcher } from 'svelte';
  const dispatch = createEventDispatcher<{ history: void }>();
  import { apiFetch } from '../lib/client/api-config';
  import { currentUserStore } from '../stores/navigation';
  import {
    trainingStreamSnapshot, trainingStreamConnection, trainingStreamError,
    useTrainingStream, reconnectTrainingStream,
    type TrainingStreamConnectionState, type TrainingStreamSnapshot,
  } from '../lib/stores/training-stream';
  import { parseTrainingDataSettings, type TrainingDataSettings, type TrainingTarget } from '@metahuman/core/training-schema';
  import {
    FINE_TUNE_CONFIG_PRESET, LORA_CONFIG_PRESET, computeCanProceed, getNextWizardStep,
    getPrevWizardStep, getWizardStepTitle, isProgressLine,
    type BaseModelOption, type DatasetStats, type MonitoringRead, type RunpodConfig,
    type SystemCapabilities, type TrainingConfig, type TrainingEventLog, type TrainingMethod, type WizardStep,
  } from './training-wizard/types';
  import { writeCommandToClipboard } from './training-wizard/wizard-api';
  import {
    runCancelTraining, runDetectCapabilities, runLaunchTraining, runLoadDatasetStats,
    runLoadRunpodConfig, runLoadTrainingDataConfig, runLoadTrainingPreferences,
    runSaveTrainingDataConfig, runSaveTrainingPreferences, runValidateRunpod,
  } from './training-wizard/wizard-actions';
  import {
    fetchMonitoringJson, reconcileTrainingStreamSnapshot, runCheckRunningTraining,
    runRefreshMonitoring, scrollContainerIfNearBottom,
  } from './training-wizard/monitoring-helpers';
  import WizardProgressHeader from './training-wizard/WizardProgressHeader.svelte';
  import WizardMethodStep from './training-wizard/WizardMethodStep.svelte';
  import WizardRunpodStep from './training-wizard/WizardRunpodStep.svelte';
  import WizardDatasetStep from './training-wizard/WizardDatasetStep.svelte';
  import WizardConfigStep from './training-wizard/WizardConfigStep.svelte';
  import WizardLaunchPrecheckPanel from './training-wizard/WizardLaunchPrecheckPanel.svelte';
  import WizardMonitorPanel from './training-wizard/WizardMonitorPanel.svelte';

  let baseModelOptions: BaseModelOption[] = [];
  let currentStep: WizardStep = 1;
  let selectedMethod: TrainingMethod = null;
  let trainingTarget: TrainingTarget = 'llama-cpp';
  let trainingTargetEdited = false;
  let systemCapabilities: SystemCapabilities | null = null;
  let runpodConfig: RunpodConfig = { apiKey: '', templateId: 'metahuman-runpod-trainer', gpuType: 'NVIDIA H100 PCIe' };
  let customGpuType = '';
  let useCustomGpu = false;
  let datasetStats: DatasetStats | null = null;
  let trainingConfig: TrainingConfig = { ...LORA_CONFIG_PRESET };

  let detectingCapabilities = false;
  let loadingDataset = false;
  let launching = false;
  let savingPrefs = false;
  let validatingRunpod = false;
  let cancelling = false;
  let error = '';
  let copyNotice = '';
  let runpodValid = false;
  let runpodConfigLoaded = false;
  let savedRunpodKeyPreview = '';
  let runpodConfigRead: Set<keyof RunpodConfig> | null = null;
  let capabilityError = '';
  let runpodConfigError = '';

  let username = '';
  $: username = $currentUserStore?.username || '';

  let enableS3Upload = true;
  let enablePreprocessing = true;
  let hasS3Configured = false;

  let dataSettings = parseTrainingDataSettings();
  let trainingDataSaving: { submitted: string } | null = null;
  let preferencesRead: AbortController | null = null;
  let capabilitiesRead: AbortController | null = null;
  let runpodRead: AbortController | null = null;
  let runpodValidateRead: AbortController | null = null;
  let trainingDataRead: AbortController | null = null;
  let datasetRead: AbortController | null = null;
  let monitoringRead: AbortController | null = null;
  const observation = new AbortController();
  let trainingDataError = '';
  let trainingDataLoadAttempted = false;
  let trainingDataConfigLoaded = false;

  let trainingPid: number | null = null;
  let trainingRunLabel = '';
  let preferencesLoaded = false;
  let preferencesError = '';
  let settingsMessage = '';
  let monitoringErrors: Partial<Record<MonitoringRead, string>> = {};
  let streamError = '';
  let streamConnection: TrainingStreamConnectionState = 'idle';
  let streamVersion = 0;
  let trainingLogs: TrainingEventLog[] = [];
  let consoleLogs: string[] = [];
  let consoleScrollContainer: HTMLDivElement | null = null;
  let eventsScrollContainer: HTMLDivElement | null = null;
  let trainingComplete = false;
  let trainingFailed = false;
  let failureReason = '';

  $: canProceed = computeCanProceed({
    currentStep, selectedMethod, preferencesLoaded, runpodValid,
    datasetStats, trainingDataConfigLoaded, trainingDataSaving, trainingDataError,
  });
  $: stepTitle = getWizardStepTitle(currentStep);
  $: usesLoRA = selectedMethod === 'local-lora' || selectedMethod === 'remote-lora';

  function applyPreset() {
    trainingConfig = { ...(selectedMethod === 'fine-tune' ? FINE_TUNE_CONFIG_PRESET : LORA_CONFIG_PRESET) };
    settingsMessage = 'Preset applied. Save these settings to use them from the CLI.';
  }

  function loadTrainingPreferences() {
    return runLoadTrainingPreferences({
      fetchApi: apiFetch, observationSignal: observation.signal,
      slot: { get: () => preferencesRead, set: (c) => (preferencesRead = c) },
      getTrainingConfig: () => trainingConfig, getTargetEdited: () => trainingTargetEdited,
      setPreferencesError: (msg) => (preferencesError = msg),
      applyLoaded: (next) => {
        baseModelOptions = next.baseModelOptions;
        trainingConfig = next.trainingConfig;
        if (next.savedTarget) trainingTarget = next.savedTarget;
        preferencesLoaded = true;
      },
    });
  }

  function saveTrainingPreferences() {
    return runSaveTrainingPreferences({
      fetchApi: apiFetch, observationSignal: observation.signal,
      isSaving: () => savingPrefs, setSaving: (v) => (savingPrefs = v),
      setMessage: (msg) => (settingsMessage = msg), trainingConfig, trainingTarget,
    });
  }

  function detectCapabilities() {
    return runDetectCapabilities({
      fetchApi: apiFetch, observationSignal: observation.signal,
      slot: { get: () => capabilitiesRead, set: (c) => (capabilitiesRead = c) },
      logError: console.error, setDetecting: (v) => (detectingCapabilities = v),
      setCapabilityError: (msg) => (capabilityError = msg),
      applyCapabilities: (caps, hasS3) => { systemCapabilities = caps; hasS3Configured = hasS3; },
    });
  }

  function loadRunpodConfig() {
    return runLoadRunpodConfig({
      fetchApi: apiFetch, observationSignal: observation.signal,
      slot: { get: () => runpodRead, set: (c) => (runpodRead = c) },
      logError: console.error,
      getEdits: () => runpodConfigRead, setEdits: (e) => (runpodConfigRead = e),
      setRunpodConfigError: (msg) => (runpodConfigError = msg),
      getCurrentSnapshot: () => ({ runpodConfig, runpodConfigLoaded, runpodValid, savedRunpodKeyPreview, customGpuType, useCustomGpu }),
      applySnapshot: (next) => {
        runpodConfig = next.runpodConfig;
        runpodConfigLoaded = next.runpodConfigLoaded;
        runpodValid = next.runpodValid;
        savedRunpodKeyPreview = next.savedRunpodKeyPreview;
        customGpuType = next.customGpuType;
        useCustomGpu = next.useCustomGpu;
      },
    });
  }

  function nextStep() {
    if (canProceed) currentStep = getNextWizardStep(currentStep, selectedMethod);
  }

  function prevStep() {
    currentStep = getPrevWizardStep(currentStep, selectedMethod);
  }

  function selectMethod(method: TrainingMethod) {
    error = '';
    selectedMethod = method;
  }

  function selectTrainingTarget(target: TrainingTarget) {
    trainingTargetEdited = true;
    trainingTarget = target;
  }

  function loadDatasetStats() {
    return runLoadDatasetStats({
      fetchApi: apiFetch, observationSignal: observation.signal,
      slot: { get: () => datasetRead, set: (c) => (datasetRead = c) },
      logError: console.error, trainingConfig,
      setLoading: (v) => (loadingDataset = v), setError: (msg) => (error = msg),
      setDatasetStats: (stats) => (datasetStats = stats),
    });
  }

  function loadTrainingDataConfig() {
    return runLoadTrainingDataConfig({
      fetchApi: apiFetch, observationSignal: observation.signal,
      slot: { get: () => trainingDataRead, set: (c) => (trainingDataRead = c) },
      markAttempted: () => (trainingDataLoadAttempted = true),
      setError: (msg) => (trainingDataError = msg),
      setLoaded: (v) => (trainingDataConfigLoaded = v),
      setSettings: (s) => (dataSettings = s),
    });
  }

  function saveTrainingDataConfig() {
    return runSaveTrainingDataConfig({
      fetchApi: apiFetch, observationSignal: observation.signal,
      getSettings: () => dataSettings, setSettings: (s) => (dataSettings = s),
      getSaving: () => trainingDataSaving, setSaving: (s) => (trainingDataSaving = s),
      setError: (msg) => (trainingDataError = msg),
      setLoaded: (v) => (trainingDataConfigLoaded = v),
      refreshDatasetStats: loadDatasetStats,
    });
  }

  function handleDataSettingsChange(event: CustomEvent<TrainingDataSettings>) {
    trainingDataRead?.abort();
    dataSettings = event.detail;
    void saveTrainingDataConfig();
  }

  function handleRunpodApiKeyInput() {
    runpodConfigRead?.add('apiKey');
    runpodValid = false;
    runpodValidateRead?.abort();
    runpodValidateRead = null;
    validatingRunpod = false;
  }

  function handleTemplateIdInput() { runpodConfigRead?.add('templateId'); }
  function handleGpuTypeChange() { runpodConfigRead?.add('gpuType'); useCustomGpu = runpodConfig.gpuType === 'custom'; }
  function handleCustomGpuInput() { runpodConfigRead?.add('gpuType'); runpodConfig.gpuType = customGpuType; }

  function validateRunpod() {
    return runValidateRunpod({
      fetchApi: apiFetch, observationSignal: observation.signal,
      slot: { get: () => runpodValidateRead, set: (c) => (runpodValidateRead = c) },
      logError: console.error,
      isValidating: () => validatingRunpod, setValidating: (v) => (validatingRunpod = v),
      getApiKey: () => runpodConfig.apiKey, isRunpodConfigLoaded: () => runpodConfigLoaded,
      setError: (msg) => (error = msg), setRunpodValid: (v) => (runpodValid = v),
    });
  }

  function scrollLogsIfNeeded(type: 'console' | 'events') {
    scrollContainerIfNearBottom(type === 'console' ? consoleScrollContainer : eventsScrollContainer);
  }

  function applyTrainingStreamSnapshot(snapshot: TrainingStreamSnapshot) {
    if (observation.signal.aborted) return;
    streamVersion += 1;
    monitoringRead?.abort();
    monitoringRead = null;
    const next = reconcileTrainingStreamSnapshot(snapshot, {
      trainingPid, trainingRunLabel, trainingComplete, trainingFailed, failureReason, currentStep,
    });
    if (next.nextTrainingLogs) { trainingLogs = next.nextTrainingLogs; requestAnimationFrame(() => scrollLogsIfNeeded('events')); }
    if (next.nextConsoleLogs) { consoleLogs = next.nextConsoleLogs; requestAnimationFrame(() => scrollLogsIfNeeded('console')); }
    monitoringErrors = next.monitoringErrors;
    trainingPid = next.trainingPid;
    trainingRunLabel = next.trainingRunLabel;
    trainingComplete = next.trainingComplete;
    trainingFailed = next.trainingFailed;
    failureReason = next.failureReason;
    currentStep = next.currentStep;
  }

  async function readMonitoring<T extends { success: boolean }>(kind: MonitoringRead, url: string, signal = observation.signal): Promise<T | null> {
    if (signal.aborted) return null;
    const runLabel = trainingRunLabel;
    const versionAtStart = streamVersion;
    const result = await fetchMonitoringJson<T>(apiFetch, kind, url, signal);
    if (result.aborted || signal.aborted || streamVersion !== versionAtStart || trainingRunLabel !== runLabel) return null;
    if (result.data) {
      monitoringErrors = { ...monitoringErrors };
      delete monitoringErrors[kind];
      return result.data;
    }
    if (result.error) monitoringErrors = { ...monitoringErrors, [kind]: result.error };
    return null;
  }

  const monitoringCallbacks = () => ({
    observationSignal: observation.signal,
    getSlot: () => monitoringRead, setSlot: (c: AbortController | null) => (monitoringRead = c),
    getStreamVersion: () => streamVersion, getRunLabel: () => trainingRunLabel,
    readEndpoint: readMonitoring,
    applyRunningCheck: (pid: number | null, label: string) => { trainingPid = pid; trainingRunLabel = label; currentStep = 5; },
    applyEventsLogs: (logs: TrainingEventLog[]) => { trainingLogs = logs; requestAnimationFrame(() => scrollLogsIfNeeded('events')); },
    applyConsoleLogs: (lines: string[]) => { consoleLogs = lines; requestAnimationFrame(() => scrollLogsIfNeeded('console')); },
    setTrainingPid: (pid: number | null) => (trainingPid = pid),
    isTrainingComplete: () => trainingComplete,
    applyTerminalOutcome: (o: { trainingComplete: true; trainingFailed: boolean; failureReason: string }) => {
      trainingComplete = o.trainingComplete; trainingFailed = o.trainingFailed; failureReason = o.failureReason;
    },
  });

  function checkRunningTraining() { return runCheckRunningTraining(monitoringCallbacks()); }
  function refreshMonitoring() { return runRefreshMonitoring(monitoringCallbacks()); }
  function retryMonitoringReads() { return trainingRunLabel || trainingPid ? refreshMonitoring() : checkRunningTraining(); }

  async function copyTerminalCommand(command: string) {
    copyNotice = '';
    copyNotice = await writeCommandToClipboard(command, typeof navigator === 'undefined' ? undefined : navigator);
  }

  function cancelTraining() {
    return runCancelTraining({
      fetchApi: apiFetch, observationSignal: observation.signal, confirmFn: confirm,
      isCancelling: () => cancelling, setCancelling: (v) => (cancelling = v),
      setSettingsMessage: (msg) => (settingsMessage = msg), setError: (msg) => (error = msg),
    });
  }

  function launchTraining() {
    return runLaunchTraining({
      fetchApi: apiFetch, observationSignal: observation.signal, logError: console.error,
      isBlocked: () => Boolean(launching || trainingPid),
      isConfigReady: () => Boolean(trainingDataConfigLoaded && !trainingDataSaving && !trainingDataError),
      setLaunching: (v) => (launching = v), setError: (msg) => (error = msg),
      payloadInput: {
        selectedMethod, trainingTarget, trainingConfig, enableS3Upload, hasS3Configured,
        enablePreprocessing, runpodConfig, useCustomGpu, customGpuType,
      },
      applyLaunched: (pid, label) => {
        trainingComplete = false; trainingPid = pid; trainingRunLabel = label; trainingFailed = false; failureReason = '';
      },
    });
  }

  function resetTrainingResult() {
    monitoringRead?.abort();
    monitoringRead = null;
    trainingPid = null;
    trainingRunLabel = '';
    trainingComplete = false;
    trainingFailed = false;
    failureReason = '';
    consoleLogs = [];
    trainingLogs = [];
    monitoringErrors = {};
    settingsMessage = '';
    error = '';
  }

  function restartWizardSetup() { resetTrainingResult(); currentStep = 1; }
  async function retryTraining() { if (!launching && !trainingPid) { resetTrainingResult(); await launchTraining(); } }

  onMount(() => {
    void detectCapabilities();
    void loadTrainingPreferences();
    void loadTrainingDataConfig();
    void loadRunpodConfig();
    const releaseStream = useTrainingStream();
    const unsubSnapshot = trainingStreamSnapshot.subscribe((s) => { if (s) applyTrainingStreamSnapshot(s); });
    const unsubConnection = trainingStreamConnection.subscribe((s) => { if (!observation.signal.aborted) streamConnection = s; });
    const unsubError = trainingStreamError.subscribe((e) => { if (!observation.signal.aborted) streamError = e || ''; });
    return () => {
      observation.abort();
      preferencesRead?.abort(); capabilitiesRead?.abort(); runpodRead?.abort();
      runpodValidateRead?.abort(); trainingDataRead?.abort(); datasetRead?.abort(); monitoringRead?.abort();
      unsubSnapshot(); unsubConnection(); unsubError(); releaseStream();
    };
  });

  $: if (currentStep === 3 && datasetStats === null) loadDatasetStats();
  $: if (currentStep === 3 && !trainingDataConfigLoaded && !trainingDataLoadAttempted) void loadTrainingDataConfig();
</script>

<div class="max-w-[900px] mx-auto p-8">
  <WizardProgressHeader
    {currentStep} {stepTitle} {error} {streamError} {streamConnection} {monitoringErrors}
    clearError={() => (error = '')} {reconnectTrainingStream} {retryMonitoringReads}
  />

  <div class="min-h-[400px] mb-8">
    {#if currentStep === 1}
      <WizardMethodStep
        {trainingTarget} {selectedMethod} {systemCapabilities} {capabilityError} {preferencesError}
        {detectCapabilities} {loadTrainingPreferences} {selectTrainingTarget} {selectMethod}
      />
    {:else if currentStep === 2}
      <WizardRunpodStep
        bind:runpodConfig bind:customGpuType bind:useCustomGpu
        {runpodConfigError} {runpodConfigLoaded} {savedRunpodKeyPreview} {validatingRunpod} {runpodValid}
        {loadRunpodConfig} {validateRunpod} {handleRunpodApiKeyInput}
        {handleTemplateIdInput} {handleGpuTypeChange} {handleCustomGpuInput}
      />
    {:else if currentStep === 3}
      <WizardDatasetStep
        bind:trainingConfig
        {loadingDataset} {datasetStats} {dataSettings} {trainingDataSaving} {trainingDataError}
        {loadDatasetStats} {loadTrainingDataConfig} {handleDataSettingsChange}
      />
    {:else if currentStep === 4}
      <WizardConfigStep
        bind:trainingConfig bind:enablePreprocessing bind:enableS3Upload
        {baseModelOptions} {usesLoRA} {trainingTarget} {selectedMethod}
        {savingPrefs} {settingsMessage} {hasS3Configured} {systemCapabilities}
        {applyPreset} {saveTrainingPreferences}
      />
    {:else if currentStep === 5}
      <div class="w-full">
        {#if !trainingPid && !trainingComplete && !monitoringErrors.history}
          <WizardLaunchPrecheckPanel
            {selectedMethod} {trainingTarget} {trainingConfig} {datasetStats}
            {useCustomGpu} {customGpuType} {runpodConfig} {launching} {trainingPid}
            {username} {copyNotice} {prevStep} {launchTraining} {copyTerminalCommand}
          />
        {:else}
          <WizardMonitorPanel
            bind:consoleScrollContainer bind:eventsScrollContainer
            {trainingPid} {trainingComplete} {trainingFailed} {failureReason}
            {settingsMessage} {cancelling} {launching} {consoleLogs} {trainingLogs}
            {cancelTraining} {retryTraining} {restartWizardSetup}
            openHistory={() => dispatch('history')}
          />
        {/if}
      </div>
    {/if}
  </div>

  {#if currentStep < 5}
    <div class="flex justify-between gap-4 pt-8 border-t border-gray-700">
      <button class="btn-secondary px-8 py-3" on:click={prevStep} disabled={currentStep === 1}>
        ← Back
      </button>
      <button class="btn-primary px-8 py-3 bg-emerald-600 hover:bg-emerald-700" on:click={nextStep} disabled={!canProceed || (currentStep === 3 && loadingDataset)}>
        {#if currentStep === 3 && loadingDataset}
          Loading...
        {:else}
          {currentStep === 4 ? 'Review' : 'Continue'} →
        {/if}
      </button>
    </div>
  {/if}
</div>
