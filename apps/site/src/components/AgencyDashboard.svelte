<script lang="ts">
  import { onMount, onDestroy } from 'svelte';
  import type { AgencyConfig, AgencyMetrics, Desire, DesirePlan, DesireScratchpadEntry } from '@metahuman/core/agency/types';
  import { apiFetch, readJsonSafe } from '../lib/client/api-config';
  import { readServerEvents } from '../lib/client/sse';
  import { coordinatorConnection, coordinatorError, coordinatorSnapshot, useWorkCoordinator } from '../lib/stores/work-coordinator';
  import { isOwner } from '../stores/security-policy';
  import AgencyOverviewAndSettings from './agency-dashboard/AgencyOverviewAndSettings.svelte';
  import AgencyWorkflowOverlay from './agency-dashboard/AgencyWorkflowOverlay.svelte';
  import DesireListSection from './agency-dashboard/DesireListSection.svelte';
  import NewDesireFormPanel from './agency-dashboard/NewDesireFormPanel.svelte';
  import { fetchAgencyOverviewBatch, fetchExecutionDataRequest, fetchPlanVersionRequest, fetchPlanVersionsRequest, fetchScratchpadEntriesRequest, fetchScratchpadFileRequest, runAbortableRead, saveAgencyConfigRequest } from './agency-dashboard/agency-data-loaders';
  import { executeCheckinMutation, executeCreateDesireMutation, executeReviseMutation, interpretExecutionStreamEvent, interpretPlanStreamEvent, postDesireMutation, runExecuteDesireStream, runGeneratePlanStream, runOutcomeReviewStream, validateClarifyingAnswers } from './agency-dashboard/desire-mutations';
  import { applyRiskPolicyListChange, applySourceConfigChange, buildInitialQuestionAnswers, clampPercent as computeClampedPercent, stripLegacyDecayFields } from './agency-dashboard/presentation-helpers';
  import { createEmptyDesireDraft, STATUS_FILTERS, type AgencySummary, type AgentOperation, type NewDesireDraft, type RiskPolicyList } from './agency-dashboard/types';

  let desires: Desire[] = [], metrics: AgencyMetrics | null = null, summary: AgencySummary | null = null;
  let agencyConfig: AgencyConfig | null = null, activationThreshold: number | null = null;
  let savingAgencyConfig = false, agencyConfigDirty = false, dataError = '';
  let listRead: AbortController | null = null, executionRead: AbortController | null = null;
  let loading = true, error = '', statusFilter = 'open', processingId: string | null = null;
  $: sortedDesires = [...desires].sort((a, b) => (b.strength || 0) - (a.strength || 0));
  $: statusFilterLabel = STATUS_FILTERS.find(filter => filter.value === statusFilter)?.label;

  let showNewDesire = false, creatingDesire = false, showAdvancedOptions = false;
  let newDesire: NewDesireDraft = createEmptyDesireDraft();
  let expandedCardId: string | null = null, expandedPlanId: string | null = null;
  let critiqueText: Record<string, string> = {}, questionAnswers: Record<string, Record<string, string>> = {};
  let showHistoryFor: string | null = null, revisingId: string | null = null, showScratchpadFor: string | null = null;

  let scratchpadEntries: DesireScratchpadEntry[] = [], scratchpadFiles: string[] = [];
  let scratchpadTotal = 0, scratchpadLoading = false, scratchpadOffset = 0, expandedEntryIndex: number | null = null;
  const scratchpadLimit = 10;
  let selectedFileName: string | null = null, selectedFileContent: DesireScratchpadEntry | null = null, fileViewLoading = false;
  let scratchpadRead: AbortController | null = null, fileRead: AbortController | null = null;
  let planListRead: AbortController | null = null, planRead: AbortController | null = null;
  let scratchpadError = '', fileError = '', planListError = '', planError = '';
  let planVersions: string[] = [], selectedPlanVersion: number | null = null, viewingPlan: DesirePlan | null = null;
  let executionData: Record<string, any[]> = {}, executionLoading: Record<string, boolean> = {}, executionErrors: Record<string, string> = {};

  let agentProcessingId: string | null = null, agentOperation: AgentOperation | null = null;
  let currentLoadingMessage = '', streamingPhase = '', streamingOutput = '', streamingSteps = 0;
  const streamObservation = new AbortController();
  let operationRead: AbortController | null = null;

  function hasOwnerAccess(): boolean { return typeof $isOwner === 'undefined' ? true : Boolean($isOwner); }
  function isDisposed(): boolean { return streamObservation.signal.aborted; }
  function canMutate(): boolean { return hasOwnerAccess() && processingId === null && !isDisposed(); }
  function clampPercent(value: unknown): number { return computeClampedPercent(value); }

  function beginOperation(id: string, operation: AgentOperation, message: string): AbortController {
    finishOperation();
    operationRead = new AbortController();
    agentProcessingId = processingId = id;
    agentOperation = operation;
    streamingPhase = currentLoadingMessage = message;
    return operationRead;
  }

  function finishOperation(read?: AbortController) {
    if (read && read !== operationRead) return;
    operationRead?.abort();
    operationRead = processingId = agentProcessingId = agentOperation = null;
    currentLoadingMessage = streamingPhase = streamingOutput = '';
    streamingSteps = 0;
  }

  function updateSourceConfig(source: string, field: 'enabled' | 'weight', value: boolean | number) {
    if (agencyConfig) agencyConfig = applySourceConfigChange(agencyConfig, source, field, value);
  }
  function updateRiskPolicyList(field: RiskPolicyList, risk: string, checked: boolean) {
    if (agencyConfig) agencyConfig = applyRiskPolicyListChange(agencyConfig, field, risk, checked);
  }

  async function saveAgencySettings() {
    if (!hasOwnerAccess() || !agencyConfig || savingAgencyConfig || isDisposed()) return;
    const submittedSnapshot = JSON.stringify(agencyConfig);
    savingAgencyConfig = true;
    try {
      const saved = await saveAgencyConfigRequest({ apiFetch, readJsonSafe, config: agencyConfig, isAborted: isDisposed });
      if (!saved || isDisposed()) return;
      activationThreshold = saved.activationThreshold;
      if (JSON.stringify(agencyConfig) === submittedSnapshot) {
        agencyConfigDirty = false;
        agencyConfig = saved.config ?? agencyConfig;
      }
    } catch (e) {
      if (!isDisposed()) error = (e as Error).message;
    } finally {
      if (!isDisposed()) savingAgencyConfig = false;
    }
  }

  async function loadScratchpadEntries(desireId: string, offset = 0) {
    await runAbortableRead({
      canStart: hasOwnerAccess, isDisposed,
      replaceController: next => { scratchpadRead?.abort(); scratchpadRead = next; scratchpadLoading = true; scratchpadError = ''; expandedEntryIndex = null; },
      clearIfCurrent: cur => { if (scratchpadRead === cur) { scratchpadRead = null; if (!isDisposed()) scratchpadLoading = false; } },
      run: (signal, isAborted) => fetchScratchpadEntriesRequest({ apiFetch, readJsonSafe, desireId, offset, limit: scratchpadLimit, signal, isAborted }),
      onSuccess: data => { scratchpadEntries = data.entries; scratchpadFiles = data.files; scratchpadTotal = data.total; scratchpadOffset = offset; },
      onError: msg => { scratchpadError = msg; },
    });
  }

  async function loadScratchpadFile(desireId: string, filename: string) {
    await runAbortableRead({
      canStart: hasOwnerAccess, isDisposed,
      replaceController: next => { fileRead?.abort(); fileRead = next; selectedFileName = filename; selectedFileContent = null; fileViewLoading = true; fileError = ''; },
      clearIfCurrent: cur => { if (fileRead === cur) { fileRead = null; if (!isDisposed()) fileViewLoading = false; } },
      run: (signal, isAborted) => fetchScratchpadFileRequest({ apiFetch, readJsonSafe, desireId, filename, signal, isAborted }),
      onSuccess: data => { selectedFileContent = data.entry; },
      onError: msg => { fileError = msg; },
    });
  }

  function toggleScratchpadFile(desireId: string, filename: string) {
    if (selectedFileName !== filename) { void loadScratchpadFile(desireId, filename); return; }
    fileRead?.abort(); fileRead = null; fileViewLoading = false;
    selectedFileName = selectedFileContent = null; fileError = '';
  }

  async function loadPlanVersions(desireId: string) {
    await runAbortableRead({
      canStart: hasOwnerAccess, isDisposed,
      replaceController: next => { planListRead?.abort(); planListRead = next; planListError = ''; },
      clearIfCurrent: cur => { if (planListRead === cur) planListRead = null; },
      run: (signal, isAborted) => fetchPlanVersionsRequest({ apiFetch, readJsonSafe, desireId, signal, isAborted }),
      onSuccess: versions => { planVersions = versions; },
      onError: msg => { planListError = msg; },
    });
  }

  async function loadPlanVersion(desireId: string, version: number) {
    await runAbortableRead({
      canStart: hasOwnerAccess, isDisposed,
      replaceController: next => { planRead?.abort(); planRead = next; selectedPlanVersion = version; viewingPlan = null; planError = ''; },
      clearIfCurrent: cur => { if (planRead === cur) planRead = null; },
      run: (signal, isAborted) => fetchPlanVersionRequest({ apiFetch, readJsonSafe, desireId, version, signal, isAborted }),
      onSuccess: data => { viewingPlan = data.plan; },
      onError: msg => { planError = msg; },
    });
  }

  function showCurrentPlan(plan: DesirePlan | undefined) {
    planRead?.abort(); planRead = selectedPlanVersion = null; viewingPlan = plan || null; planError = '';
  }

  async function loadExecutionData(desireId: string) {
    await runAbortableRead({
      canStart: hasOwnerAccess, isDisposed,
      replaceController: next => { executionRead?.abort(); executionRead = next; executionLoading = { [desireId]: true }; executionErrors = { ...executionErrors, [desireId]: '' }; },
      clearIfCurrent: cur => { if (executionRead === cur) { executionRead = null; if (!isDisposed()) executionLoading = {}; } },
      run: (signal, isAborted) => fetchExecutionDataRequest({ apiFetch, readJsonSafe, desireId, signal, isAborted }),
      onSuccess: executions => { executionData = { ...executionData, [desireId]: executions }; },
      onError: msg => { executionErrors = { ...executionErrors, [desireId]: msg }; },
    });
  }

  function closeScratchpadView() {
    scratchpadRead?.abort(); fileRead?.abort(); planListRead?.abort(); planRead?.abort();
    scratchpadRead = fileRead = planListRead = planRead = null;
    scratchpadLoading = fileViewLoading = false;
    scratchpadError = fileError = planListError = planError = '';
    showScratchpadFor = selectedFileName = selectedFileContent = selectedPlanVersion = viewingPlan = expandedEntryIndex = null;
    scratchpadEntries = []; scratchpadFiles = []; planVersions = [];
    scratchpadTotal = scratchpadOffset = 0;
  }

  async function toggleScratchpadWithLoad(desireId: string) {
    const opening = showScratchpadFor !== desireId;
    closeScratchpadView();
    if (opening) { showScratchpadFor = desireId; await Promise.all([loadScratchpadEntries(desireId), loadPlanVersions(desireId)]); }
  }

  async function loadAll(showLoading = true) {
    await runAbortableRead({
      canStart: hasOwnerAccess, isDisposed,
      replaceController: next => { listRead?.abort(); listRead = next; if (showLoading) loading = true; },
      clearIfCurrent: cur => { if (listRead === cur) { listRead = null; if (!isDisposed()) loading = false; } },
      run: (signal, isAborted) => fetchAgencyOverviewBatch({ apiFetch, readJsonSafe, statusFilter, signal, isAborted }),
      onSuccess: snap => {
        desires = snap.desires; metrics = snap.metrics; summary = snap.summary;
        activationThreshold = snap.activationThreshold;
        if (!agencyConfigDirty) agencyConfig = stripLegacyDecayFields(snap.config);
        dataError = ''; executionData = {};
        if (expandedCardId) void loadExecutionData(expandedCardId);
        if (showScratchpadFor) { void loadScratchpadEntries(showScratchpadFor, scratchpadOffset); void loadPlanVersions(showScratchpadFor); }
      },
      onError: msg => { dataError = msg; },
    });
  }

  async function runTrackedMutation(
    id: string, url: string, fallbackError: string,
    options: { method?: string; body?: unknown; onSuccess?: (data: any) => void } = {},
  ) {
    processingId = id;
    try {
      const result = await postDesireMutation({ apiFetch, readJsonSafe, url, method: options.method, body: options.body, fallbackError, isAborted: isDisposed });
      if (result.aborted) return;
      options.onSuccess?.(result.data);
      await loadAll();
    } catch (e) {
      if (!isDisposed()) error = (e as Error).message;
    } finally {
      if (!isDisposed() && processingId === id) processingId = null;
    }
  }

  async function handleApprove(id: string) {
    if (!canMutate() || !confirm('Approve this desire for execution?') || !canMutate()) return;
    await runTrackedMutation(id, `/api/agency/desires/${encodeURIComponent(id)}/approve`, 'Failed to approve desire');
  }

  async function handleReject(id: string) {
    if (!canMutate()) return;
    const reason = prompt('Reason for rejection (optional):');
    if (reason === null || !canMutate()) return;
    await runTrackedMutation(id, `/api/agency/desires/${encodeURIComponent(id)}/reject`, 'Failed to reject desire', { body: { reason: reason || 'User rejected' } });
  }

  async function requestCheckin(id: string) {
    if (!canMutate()) return;
    processingId = id;
    try {
      await executeCheckinMutation({
        apiFetch, readJsonSafe, id, isAborted: isDisposed,
        onAlert: msg => alert(msg), onError: msg => { error = msg; }, onReload: () => loadAll(),
      });
    } finally {
      if (!isDisposed() && processingId === id) processingId = null;
    }
  }

  async function handleReset(id: string) {
    const msg = 'Reset this desire back to planning?\n\nThis clears clarifying questions and queues a fresh planning pass. Active executions must be cancelled from the queue first.';
    if (!canMutate() || !confirm(msg) || !canMutate()) return;
    await runTrackedMutation(id, `/api/agency/desires/${encodeURIComponent(id)}/reset?target=planning`, 'Failed to reset desire', {
      onSuccess: data => console.log(`[AgencyDashboard] 🔄 ${data?.message || 'Desire reset'}`),
    });
  }

  async function handleArchive(id: string) {
    if (!canMutate() || !confirm('Archive this desire? It will become dormant but can be revived later.') || !canMutate()) return;
    await runTrackedMutation(id, `/api/agency/desires/${encodeURIComponent(id)}/advance`, 'Failed to archive desire', { body: { newStatus: 'archived', reason: 'Archived by owner' } });
  }

  async function handlePause(id: string) {
    if (!canMutate()) return;
    await runTrackedMutation(id, `/api/agency/desires/${encodeURIComponent(id)}/advance`, 'Failed to pause desire', { body: { newStatus: 'paused', reason: 'Paused by owner' } });
  }
  async function handleRevive(id: string) {
    if (!canMutate()) return;
    await runTrackedMutation(id, `/api/agency/desires/${encodeURIComponent(id)}/advance`, 'Failed to revive desire', { body: { newStatus: 'pending' } });
  }
  async function handleDelete(id: string) {
    if (!canMutate() || !confirm('Delete this desire permanently?') || !canMutate()) return;
    await runTrackedMutation(id, `/api/agency/desires/${encodeURIComponent(id)}`, 'Failed to delete desire', { method: 'DELETE' });
  }
  async function handleAdvanceStage(id: string, newStatus: string) {
    if (!canMutate()) return;
    await runTrackedMutation(id, `/api/agency/desires/${encodeURIComponent(id)}/advance`, 'Failed to advance desire', { body: { newStatus } });
  }
  function setQuestionAnswer(desireId: string, questionId: string, answer: string) {
    questionAnswers = { ...questionAnswers, [desireId]: { ...(questionAnswers[desireId] || {}), [questionId]: answer } };
  }
  async function handleAnswerQuestions(desire: Desire) {
    if (!canMutate()) return;
    const values = questionAnswers[desire.id] || {};
    const validated = validateClarifyingAnswers(desire, values);
    if (validated.error) { error = validated.error; return; }
    await runTrackedMutation(desire.id, `/api/agency/desires/${encodeURIComponent(desire.id)}/answer`, 'Failed to submit clarifying answers', {
      body: { answers: validated.answers },
      onSuccess: () => { if (questionAnswers[desire.id] === values) { delete questionAnswers[desire.id]; questionAnswers = { ...questionAnswers }; } },
    });
  }

  function handleStreamEvent(eventType: string, data: any) {
    const next = interpretPlanStreamEvent(eventType, data);
    if (next.phase !== undefined) streamingPhase = next.phase;
    if (next.steps !== undefined) streamingSteps = next.steps;
    if (next.error !== undefined) error = next.error;
  }

  async function handleGeneratePlan(id: string) {
    if (!canMutate()) return;
    const read = beginOperation(id, 'planning', 'Requesting a plan…');
    try {
      const outcome = await runGeneratePlanStream({
        apiFetch, readJsonSafe, readServerEvents, id, signal: read.signal,
        isAborted: () => read.signal.aborted || isDisposed(), onEvent: handleStreamEvent,
      });
      if (outcome !== 'complete') return;
      if (expandedCardId === id) expandedCardId = null;
      if (!read.signal.aborted && !isDisposed()) await loadAll();
    } catch (e) {
      if (!read.signal.aborted && !isDisposed()) error = (e as Error).message;
    } finally {
      finishOperation(read);
    }
  }

  function handleExecutionEvent(eventType: string, data: any) {
    console.log(`[AgencyDashboard] Execution event: ${eventType}`, data);
    const next = interpretExecutionStreamEvent(eventType, data);
    if (next.phase !== undefined) streamingPhase = next.phase;
    if (next.loadingMessage !== undefined) currentLoadingMessage = next.loadingMessage;
    if (next.steps !== undefined) streamingSteps = next.steps;
    if (next.appendOutput !== undefined) streamingOutput += (streamingOutput ? '\n' : '') + next.appendOutput;
    if (next.error !== undefined) error = next.error;
  }

  async function handleExecute(id: string) {
    if (!canMutate() || !confirm('Execute this desire now? This will run the plan through Big Brother.') || !canMutate()) return;
    const read = beginOperation(id, 'executing', 'Requesting execution…');
    try {
      const outcome = await runExecuteDesireStream({
        apiFetch, readJsonSafe, readServerEvents, id, signal: read.signal,
        isAborted: () => read.signal.aborted || isDisposed(), onEvent: handleExecutionEvent,
      });
      if (outcome === 'complete') await loadAll();
    } catch (e) {
      if (!read.signal.aborted && !isDisposed()) { error = (e as Error).message; streamingPhase = `Error: ${error}`; }
    } finally {
      finishOperation(read);
    }
  }

  async function handleOutcomeReview(id: string) {
    if (!canMutate()) return;
    const read = beginOperation(id, 'reviewing', 'Requesting outcome review…');
    try {
      const outcome = await runOutcomeReviewStream({
        apiFetch, readJsonSafe, readServerEvents, id, signal: read.signal,
        isAborted: () => read.signal.aborted || isDisposed(),
        onPhase: phase => { streamingPhase = phase; currentLoadingMessage = phase || currentLoadingMessage; },
        onLog: line => { streamingOutput += (streamingOutput ? '\n' : '') + line; },
        onResult: verdict => console.log(`[AgencyDashboard] ✅ Outcome review complete: ${verdict}`),
        onError: msg => { streamingPhase = 'Error'; error = msg; console.log(`[AgencyDashboard] ❌ Outcome review error: ${error}`); },
      });
      if (outcome !== 'complete') return;
      finishOperation(read);
      await loadAll();
    } catch (e) {
      if (!read.signal.aborted && !isDisposed()) error = (e as Error).message;
    } finally {
      finishOperation(read);
    }
  }

  async function handleRevise(id: string) {
    if (!hasOwnerAccess() || revisingId !== null || processingId !== null || isDisposed()) return;
    const critique = critiqueText[id];
    if (!critique || !critique.trim()) { error = 'Please enter your critique/feedback before requesting revision'; return; }
    revisingId = id;
    try {
      await executeReviseMutation({
        apiFetch, readJsonSafe, id, critique, isAborted: isDisposed,
        onCommittedIfUnchanged: () => { if (critiqueText[id] === critique) { critiqueText[id] = ''; if (expandedCardId === id) expandedCardId = null; } },
        onReload: () => loadAll(), onError: msg => { error = msg; },
      });
    } finally {
      if (!isDisposed() && revisingId === id) revisingId = null;
    }
  }

  function toggleCardExpand(id: string) {
    closeScratchpadView();
    expandedCardId = expandedCardId === id ? null : id;
    if (expandedCardId !== id) {
      expandedPlanId = showHistoryFor = showScratchpadFor = null;
    } else {
      void loadExecutionData(id);
      const initialAnswers = buildInitialQuestionAnswers(desires.find(item => item.id === id), questionAnswers[id]);
      if (initialAnswers) questionAnswers = { ...questionAnswers, [id]: initialAnswers };
    }
  }

  function togglePlanDetail(id: string) { expandedPlanId = expandedPlanId === id ? null : id; }
  function togglePlanHistory(id: string) { showHistoryFor = showHistoryFor === id ? null : id; }

  async function handleCreateDesire() {
    if (!hasOwnerAccess() || creatingDesire || isDisposed()) return;
    if (!newDesire.title.trim() || !newDesire.description.trim()) { error = 'Title and description are required'; return; }
    const submitted = JSON.stringify(newDesire);
    creatingDesire = true;
    try {
      await executeCreateDesireMutation({
        apiFetch, readJsonSafe, draft: newDesire, isAborted: isDisposed,
        onCommitted: () => { if (JSON.stringify(newDesire) === submitted) { newDesire = createEmptyDesireDraft(); showNewDesire = showAdvancedOptions = false; } },
        onReload: () => loadAll(), onError: msg => { error = msg; },
      });
    } finally {
      if (!isDisposed()) creatingDesire = false;
    }
  }

  $: if (!$isOwner) { listRead?.abort(); executionRead?.abort(); closeScratchpadView(); finishOperation(); loading = false; }

  onMount(() => {
    if (!$isOwner) { loading = false; return; }
    void loadAll();
    let revision = $coordinatorSnapshot?.agencyChange?.revision, reconnecting = false;
    const unsubscribe = coordinatorSnapshot.subscribe(snapshot => {
      const change = snapshot?.agencyChange;
      if (change && change.revision !== revision) { revision = change.revision; void loadAll(false); }
    });
    const unsubscribeConnection = coordinatorConnection.subscribe(state => {
      if (state === 'reconnecting') reconnecting = true;
      else if (state === 'live' && reconnecting) { reconnecting = false; void loadAll(false); }
    });
    const release = useWorkCoordinator();
    return () => { unsubscribe(); unsubscribeConnection(); release(); };
  });

  onDestroy(() => { listRead?.abort(); executionRead?.abort(); streamObservation.abort(); closeScratchpadView(); finishOperation(); });
</script>

<div class="p-4">
  {#if !$isOwner}
    <div class="panel p-6 text-center space-y-2">
      <h2 class="text-lg font-semibold">Agency Access Restricted</h2>
      <p class="muted text-sm">Log in as the owner to manage autonomous desires.</p>
    </div>
  {:else if loading}
    <div class="text-center py-8">
      <div class="inline-block animate-spin rounded-full h-8 w-8 border-b-2 border-blue-600"></div>
      <p class="mt-2 muted">Loading agency data...</p>
    </div>
  {:else}
    <AgencyOverviewAndSettings
      {summary} {metrics} bind:agencyConfig {savingAgencyConfig}
      onMarkDirty={() => { agencyConfigDirty = true; }}
      onUpdateSourceConfig={updateSourceConfig} onUpdateRiskPolicyList={updateRiskPolicyList} onSaveSettings={saveAgencySettings}
    />
    <NewDesireFormPanel
      {error} {dataError} coordinatorErrorMessage={$coordinatorError} coordinatorConnectionState={$coordinatorConnection}
      bind:statusFilter bind:showNewDesire bind:showAdvancedOptions {creatingDesire} bind:newDesire {activationThreshold}
      onDismissError={() => { error = ''; }} onFilterChange={() => loadAll(false)} onRefresh={() => loadAll()} onCreateDesire={handleCreateDesire}
    />
    <DesireListSection
      {desires} {sortedDesires} {dataError} {statusFilter} {statusFilterLabel} {activationThreshold}
      {expandedCardId} {expandedPlanId} {showHistoryFor} {showScratchpadFor} {critiqueText} {questionAnswers}
      {processingId} {agentProcessingId} {agentOperation} {currentLoadingMessage} {revisingId}
      {executionData} {executionLoading} {executionErrors}
      {planVersions} {planListError} {planError} planLoading={Boolean(planRead)} {selectedPlanVersion} {viewingPlan}
      {scratchpadError} {scratchpadLoading} {scratchpadEntries} {scratchpadFiles}
      {scratchpadTotal} {scratchpadOffset} {scratchpadLimit} {expandedEntryIndex}
      {selectedFileName} {selectedFileContent} {fileViewLoading} {fileError}
      onToggleCardExpand={toggleCardExpand} onSetQuestionAnswer={setQuestionAnswer} onAnswerQuestions={handleAnswerQuestions}
      onRetryExecutions={loadExecutionData} onRequestCheckin={requestCheckin}
      onTogglePlanDetail={togglePlanDetail} onTogglePlanHistory={togglePlanHistory}
      onCritiqueInput={(id, val) => { critiqueText = { ...critiqueText, [id]: val }; }} onRevise={handleRevise}
      onToggleScratchpad={toggleScratchpadWithLoad} onRetryPlanVersions={loadPlanVersions}
      onSelectPlanVersion={loadPlanVersion} onShowCurrentPlan={showCurrentPlan}
      onLoadScratchpadOffset={loadScratchpadEntries}
      onToggleEntryExpand={idx => { expandedEntryIndex = expandedEntryIndex === idx ? null : idx; }}
      onToggleScratchpadFile={toggleScratchpadFile} onRetryScratchpadFile={loadScratchpadFile}
      onAdvanceStage={handleAdvanceStage} onGeneratePlan={handleGeneratePlan}
      onApprove={handleApprove} onExecute={handleExecute} onReset={handleReset} onOutcomeReview={handleOutcomeReview}
      onReject={handleReject} onArchive={handleArchive} onPause={handlePause} onRevive={handleRevive} onDelete={handleDelete}
    />
  {/if}

  <AgencyWorkflowOverlay
    visible={Boolean($isOwner && agentProcessingId && currentLoadingMessage)}
    {currentLoadingMessage} {streamingPhase} {streamingSteps} {streamingOutput}
    onClose={() => finishOperation()}
  />
</div>
