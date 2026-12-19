<script lang="ts">
  import type { EditorNode as Node } from '../../lib/client/flow-editor/template-converter';
  import { onMount, onDestroy, untrack } from 'svelte';
  import { readServerEvents } from '../../lib/client/sse';

  const componentLifetime = new AbortController();
  onDestroy(() => {
    componentLifetime.abort();
    savedGraphsRead?.abort();
    graphRead?.abort();
    endExecutionObservation();
    if (saveDialogTimer !== null) clearTimeout(saveDialogTimer);
  });
  import FlowEditor from './FlowEditor.svelte';
  import NodePalette from '../NodePalette.svelte';
  import PropertyInspector from './PropertyInspector.svelte';
  import GraphInspector from './GraphInspector.svelte';
  import EdgeInspector from './EdgeInspector.svelte';
  import ExecutionPanel from './ExecutionPanel.svelte';
  import { apiFetch, readJsonSafe } from '../../lib/client/api-config';
  import { isOwner } from '../../stores/security-policy';
  import type { SvelteFlowGraph } from '../../lib/client/flow-editor/template-converter';
  import type { Edge } from '@xyflow/svelte';
  import {
    enrichGraphWithSchemas,
    loadSchemas,
    getCachedSchema,
    materializeSchemaProperties,
    serializeGraphForPersistence,
  } from '../../lib/client/flow-editor/template-converter';
  import {
    inspectSchemaHealth,
    validateAuthoringGraph,
    type AuthoringIssue,
  } from '../../lib/client/flow-editor/graph-authoring';
  import {
    updateTimeline,
    type ExecutionTimelineEntry,
    type GraphRunStatus,
  } from '../../lib/client/flow-editor/execution-observability';
  import {
    cognitiveModeGraphName,
    normalizeGraphFileName,
    overwritesDifferentGraph,
    saveDialogFileName,
  } from '../../lib/client/flow-editor/graph-file-identity';
  import { groupWorkflows } from '../../lib/client/flow-editor/workflow-groups';

  type GraphScope = 'builtin' | 'custom' | 'backup';
  type GraphSummary = {
    name: string;
    title: string;
    description: string;
    scope: GraphScope;
    originalName?: string;
  };

  // Props
  let { cognitiveMode = null }: { cognitiveMode?: string | null } = $props();

  // State
  let flowEditorRef: FlowEditor | null = $state(null);
  let graphName = $state('Untitled Graph');
  let graphFileName = $state(''); // The filename (slug) for saving
  let isExecuting = $state(false);
  let executionOutcome = $state<GraphRunStatus>('idle');
  let executionError = $state('');
  let showSaveDialog = $state(false);
  let saveFileName = $state(''); // Filename to save as
  let isSaving = $state(false);
  let saveError = $state('');
  let saveSuccess = $state(false);
  let saveCreatedBackup = $state(false);
  let saveRequest: { graphIdentity: number } | null = null;
  let saveDialogTimer: ReturnType<typeof setTimeout> | null = null;
  let showLoadMenu = $state(false);
  let knownGraphFileNames = $state<string[]>([]);
  let savedGraphs = $state<GraphSummary[]>([]);
  let backupGraphs = $state<GraphSummary[]>([]);
  let graphsLoading = $state(false);
  let graphListError = $state('');
  let savedGraphsRead: AbortController | null = null;
  let savedGraphsRequestToken = 0;
  let savedGraphsLoadedForOwner = false;
  let hasAttemptedInitialLoad = false;
  let userTouchedDocument = false;
  let graphLoadError = $state('');
  let graphLoading = $state(false);
  let graphRead: AbortController | null = null;
  let graphLoadTarget: { name: string; scope?: GraphScope; saveTargetName?: string } | null = null;
  let executionRead: AbortController | null = null;
  let selectedNode = $state<Node | null>(null);
  let selectedEdge = $state<Edge | null>(null);
  let currentGraph = $state<SvelteFlowGraph | null>(null);
  let lastNodeOutputs = $state<Record<string, unknown>>({});
  let lastRunDurationMs = $state<number | null>(null);
  let waitingExecutionId = $state<string | null>(null);
  let showPropertyInspector = $state(true);
  let showExecutionPanel = $state(false);
  let executionTimeline = $state<ExecutionTimelineEntry[]>([]);
  let historyState = $state({ canUndo: false, canRedo: false, canPaste: false });
  let cleanGraphSignature = $state('');
  let isDirty = $state(false);
  const authoringIssues = $derived(currentGraph ? validateAuthoringGraph(currentGraph) : []);
  const schemaHealth = $derived(currentGraph ? inspectSchemaHealth(currentGraph.nodes) : null);
  const workflowGroups = $derived(groupWorkflows(savedGraphs));

  $effect(() => {
    const editor = flowEditorRef;
    const mode = cognitiveMode;
    const owner = $isOwner;
    if (!owner || !editor) return;
    untrack(() => {
      if (
        hasAttemptedInitialLoad
        || userTouchedDocument
        || isDirty
        || (currentGraph?.nodes.length ?? 0) > 0
      ) {
        return;
      }
      const targetGraph = cognitiveModeGraphName(mode);
      if (targetGraph) {
        hasAttemptedInitialLoad = true;
        void loadGraph(targetGraph);
      } else if (!currentGraph) {
        handleGraphChange(editor.getCurrentGraph());
      }
    });
  });

  $effect(() => {
    if ($isOwner) {
      untrack(() => {
        if (!savedGraphsLoadedForOwner) {
          savedGraphsLoadedForOwner = true;
          void refreshSavedGraphs();
        }
      });
    } else {
      untrack(() => {
        savedGraphsLoadedForOwner = false;
        savedGraphsRead?.abort();
        savedGraphsRead = null;
        graphsLoading = false;
        graphRead?.abort();
        graphRead = null;
        graphLoading = false;
        endExecutionObservation();
        closeSaveDialog();
        showLoadMenu = false;
      });
    }
  });

  function graphSignature(graph: SvelteFlowGraph): string {
    return JSON.stringify(serializeGraphForPersistence(graph));
  }

  function markGraphClean(graph: SvelteFlowGraph): void {
    cleanGraphSignature = graphSignature(graph);
    isDirty = false;
  }

  function mayDiscardChanges(): boolean {
    return !isDirty || window.confirm('Discard unsaved graph changes?');
  }

  // Load saved graphs list (including backups)
  async function refreshSavedGraphs() {
    if (componentLifetime.signal.aborted || !$isOwner) {
      savedGraphsRead?.abort();
      savedGraphsRead = null;
      graphsLoading = false;
      return;
    }
    savedGraphsRead?.abort();
    const request = new AbortController();
    savedGraphsRead = request;
    const requestToken = ++savedGraphsRequestToken;
    graphsLoading = true;
    graphListError = '';
    try {
      const res = await apiFetch('/api/cognitive-graphs?includeBackups=true', { signal: request.signal });
      const data = await readJsonSafe<{ error?: string; graphs?: GraphSummary[]; backups?: GraphSummary[] }>(res);
      if (request.signal.aborted || componentLifetime.signal.aborted || requestToken !== savedGraphsRequestToken) return;
      if (!res.ok) throw new Error(data?.error || `Failed to load saved workflows (${res.status})`);
      if (!data) throw new Error('Invalid response when loading saved workflows');
      // Show all graphs (builtin + custom), exclude the main modes already hardcoded
      const excludeHardcoded = ['dual-mode', 'environment-mode'];
      const availableGraphs: GraphSummary[] = Array.isArray(data.graphs) ? data.graphs : [];
      knownGraphFileNames = availableGraphs.map(graph => graph.name);
      savedGraphs = availableGraphs.filter(graph => !excludeHardcoded.includes(graph.name));
      backupGraphs = Array.isArray(data.backups) ? data.backups : [];
    } catch (e) {
      if (!request.signal.aborted && !componentLifetime.signal.aborted && requestToken === savedGraphsRequestToken) {
        graphListError = (e as Error).message;
      }
    } finally {
      if (requestToken === savedGraphsRequestToken) {
        if (savedGraphsRead === request) savedGraphsRead = null;
        graphsLoading = false;
      }
    }
  }

  onMount(() => {
    if ($isOwner && !savedGraphsLoadedForOwner) {
      savedGraphsLoadedForOwner = true;
      void refreshSavedGraphs();
    }

    // Keyboard shortcuts
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;

      if ((e.ctrlKey || e.metaKey) && e.key === 's') {
        if (!$isOwner) return;
        e.preventDefault();
        if (!isSaving) openSaveDialog();
      }
      if ((e.ctrlKey || e.metaKey) && e.key === 'e') {
        if (!$isOwner) return;
        e.preventDefault();
        void executeGraph();
      }
    };

    const handleBeforeUnload = (event: BeforeUnloadEvent) => {
      if (!isDirty) return;
      event.preventDefault();
      event.returnValue = '';
    };

    window.addEventListener('keydown', handleKeyDown);
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('beforeunload', handleBeforeUnload);
    };
  });

  function newGraph() {
    if (!$isOwner) return;
    if (!mayDiscardChanges()) return;
    hasAttemptedInitialLoad = true;
    userTouchedDocument = true;
    graphRead?.abort();
    graphRead = null;
    graphLoadTarget = null;
    graphLoading = false;
    graphLoadError = '';
    endExecutionObservation();
    saveRequest = null;
    closeSaveDialog();
    flowEditorRef?.clearGraph();
    graphName = 'Untitled Graph';
    graphFileName = '';
    currentGraph = flowEditorRef?.getCurrentGraph() || null;
    selectedNode = null;
    selectedEdge = null;
    lastNodeOutputs = {};
    lastRunDurationMs = null;
    waitingExecutionId = null;
    executionOutcome = 'idle';
    executionError = '';
    executionTimeline = [];
    if (currentGraph) markGraphClean(currentGraph);
  }

  function openSaveDialog() {
    if (!$isOwner || isSaving) return;
    closeSaveDialog();
    saveRequest = null;
    saveFileName = saveDialogFileName(graphFileName, graphName);
    saveError = '';
    saveSuccess = false;
    saveCreatedBackup = false;
    showSaveDialog = true;
  }

  function closeSaveDialog() {
    if (saveDialogTimer !== null) clearTimeout(saveDialogTimer);
    saveDialogTimer = null;
    showSaveDialog = false;
  }

  async function saveGraph() {
    if (!$isOwner || !flowEditorRef || !saveFileName.trim() || isSaving) return;

    saveError = '';
    saveSuccess = false;

    // Validate filename
    const validFileName = normalizeGraphFileName(saveFileName);
    if (!validFileName) {
      saveError = 'Invalid filename - use alphanumeric characters, hyphens, or underscores';
      return;
    }

    saveFileName = validFileName;
    if (
      overwritesDifferentGraph(graphFileName, validFileName, knownGraphFileNames)
      && !window.confirm(`A different graph named "${validFileName}.json" already exists. Overwrite it?`)
    ) {
      return;
    }

    const request = { graphIdentity: flowEditorRef.getGraphIdentity() };
    saveRequest = request;
    isSaving = true;
    try {
      const authoringGraph = flowEditorRef.getCurrentGraph();
      const blockingIssues = validateAuthoringGraph(authoringGraph).filter(issue => issue.level === 'error');
      if (blockingIssues.length > 0) {
        selectedNode = null;
        selectedEdge = null;
        showPropertyInspector = true;
        throw new Error(`Resolve ${blockingIssues.length} graph validation error${blockingIssues.length === 1 ? '' : 's'} before saving.`);
      }
      const graph = serializeGraphForPersistence(authoringGraph);

      const res = await apiFetch('/api/cognitive-graph', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: validFileName, graph }),
      });

      const result = await readJsonSafe<{ error?: string; backupCreated?: string | boolean }>(res);
      if (!res.ok) {
        throw new Error(result?.error || `Failed to save (${res.status})`);
      }
      if (componentLifetime.signal.aborted || saveRequest !== request || flowEditorRef?.getGraphIdentity() !== request.graphIdentity) {
        await refreshSavedGraphs();
        return;
      }
      graphFileName = validFileName;
      saveSuccess = true;
      saveCreatedBackup = Boolean(result?.backupCreated);
      currentGraph = flowEditorRef.getCurrentGraph();
      cleanGraphSignature = JSON.stringify(graph);
      isDirty = graphSignature(currentGraph) !== cleanGraphSignature;

      // Show backup info if one was created
      if (result?.backupCreated) {
        console.log(`[FlowEditorLayout] Backup created: ${result.backupCreated}`);
      }

      await refreshSavedGraphs();

      if (saveRequest === request) {
        saveDialogTimer = setTimeout(() => {
          if (saveRequest !== request) return;
          closeSaveDialog();
          saveSuccess = false;
          saveRequest = null;
        }, 1500);
      }
    } catch (e) {
      if (saveRequest === request) saveError = (e as Error).message;
    } finally {
      isSaving = false;
    }
  }

  async function loadGraph(name: string, scope?: GraphScope, saveTargetName?: string) {
    if (!$isOwner) return;
    if (!mayDiscardChanges()) return;
    hasAttemptedInitialLoad = true;
    userTouchedDocument = true;
    graphRead?.abort();
    const request = new AbortController();
    graphRead = request;
    graphLoadTarget = { name, scope, saveTargetName };
    graphLoading = true;
    graphLoadError = '';
    try {
      const url = scope
        ? `/api/cognitive-graph?name=${encodeURIComponent(name)}&scope=${scope}`
        : `/api/cognitive-graph?name=${encodeURIComponent(name)}`;
      const res = await apiFetch(url, { signal: request.signal });
      const data = await readJsonSafe<{ error?: string; graph?: unknown; name?: string; scope?: GraphScope }>(res);
      if (request.signal.aborted) return;
      if (!res.ok) throw new Error(data?.error || `Failed to load workflow (${res.status})`);
      if (!data?.graph) throw new Error('The response did not contain a graph to load.');
      await loadSchemas();
      if (request.signal.aborted || !flowEditorRef) return;
      saveRequest = null;
      closeSaveDialog();
      endExecutionObservation();
      const sfGraph = enrichGraphWithSchemas(data.graph);
      const resolvedGraphName = sfGraph.name || name || 'Untitled Graph';
      flowEditorRef.loadGraph({ ...sfGraph, name: resolvedGraphName });
      graphName = resolvedGraphName;
      const resolvedName = typeof data.name === 'string' ? data.name : name;
      const resolvedScope: GraphScope = data.scope || scope || 'custom';
      graphFileName = resolvedScope === 'backup' ? (saveTargetName || '') : resolvedName;
      currentGraph = flowEditorRef.getCurrentGraph();
      selectedNode = null;
      selectedEdge = null;
      lastNodeOutputs = {};
      lastRunDurationMs = null;
      waitingExecutionId = null;
      executionOutcome = 'idle';
      executionError = '';
      executionTimeline = [];
      markGraphClean(currentGraph);
      graphLoadTarget = null;
      showLoadMenu = false;
    } catch (e) {
      if (!request.signal.aborted) graphLoadError = (e as Error).message;
    } finally {
      if (graphRead === request) {
        graphRead = null;
        graphLoading = false;
      }
    }
  }

  function retryGraphLoad() {
    if (!$isOwner) return;
    if (graphLoadTarget) void loadGraph(graphLoadTarget.name, graphLoadTarget.scope, graphLoadTarget.saveTargetName);
  }

  async function loadBackup(backup: GraphSummary) {
    await loadGraph(backup.name, 'backup', backup.originalName);
  }

  async function loadTemplate(templateId: string) {
    await loadGraph(templateId);
  }

  async function executeGraph() {
    if (!$isOwner || !flowEditorRef || isExecuting) return;

    const graph = flowEditorRef.getCurrentGraph();
    const blockingIssues = validateAuthoringGraph(graph).filter(issue => issue.level === 'error');
    if (blockingIssues.length > 0) {
      executionError = `Resolve ${blockingIssues.length} graph validation error${blockingIssues.length === 1 ? '' : 's'} before execution.`;
      currentGraph = graph;
      selectedNode = null;
      selectedEdge = null;
      showPropertyInspector = true;
      return;
    }

    const request = new AbortController();
    executionRead = request;
    isExecuting = true;
    executionOutcome = 'running';
    executionError = '';
    lastNodeOutputs = {};
    lastRunDurationMs = null;
    waitingExecutionId = null;
    executionTimeline = [];
    showExecutionPanel = true;

    // Reset previous states - nodes will light up individually as they execute
    flowEditorRef.resetExecutionStates();

    try {
      // Send native Svelte Flow format directly - no conversion needed
      // Use streaming endpoint for real-time node status
      const res = await apiFetch('/api/execute-graph-stream', {
        method: 'POST',
        signal: request.signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          graph,
          sessionId: `editor-${Date.now()}`,
        }),
      });
      if (request.signal.aborted) return;

      if (!res.ok) {
        executionOutcome = 'failed';
        const data = await readJsonSafe<{ error?: string }>(res);
        if (request.signal.aborted) return;
        throw new Error(data?.error || `Execution failed (${res.status})`);
      }

      let finalResponse = '';
      let nodeOutputs: Record<string, any> | undefined;
      for await (const frame of readServerEvents(res, request.signal)) {
        const data = JSON.parse(frame.data);
        handleStreamEvent(frame.event, data);
        if (frame.event === 'graph_complete' || frame.event === 'graph_waiting') {
          if (data.response) finalResponse = data.response;
          if (data.nodeOutputs) {
            nodeOutputs = data.nodeOutputs;
            lastNodeOutputs = data.nodeOutputs;
            flowEditorRef.updateNodeOutputs(data.nodeOutputs);
          }
          lastRunDurationMs = typeof data.durationMs === 'number' ? data.durationMs : null;
        }
      }

      // Update display nodes with final response and node outputs
      if (!request.signal.aborted && finalResponse && flowEditorRef) {
        flowEditorRef.updateDisplayNodes(finalResponse, nodeOutputs);
      }
    } catch (e) {
      if (!request.signal.aborted) executionError = (e as Error).message;
    } finally {
      if (executionRead === request) {
        if (executionOutcome === 'running') {
          executionOutcome = 'interrupted';
          if (!executionError) {
            executionError = 'Execution stream ended without a graph outcome. The result is unconfirmed.';
          }
        }
        isExecuting = false;
        executionRead = null;
      }
    }
  }

  function endExecutionObservation() {
    executionRead?.abort();
    executionRead = null;
    isExecuting = false;
  }

  /**
   * Handle streaming SSE events to update node states
   */
  function handleStreamEvent(eventType: string, data: any) {
    if (!flowEditorRef) return;
    executionTimeline = updateTimeline(executionTimeline, eventType, data);

    switch (eventType) {
      case 'node_start':
        // Mark this node as running
        flowEditorRef.setNodeExecutionState(data.nodeId, 'running');
        if (selectedNode && selectedNode.id === data.nodeId) {
          selectedNode = { ...selectedNode, data: { ...selectedNode.data, executionState: 'running' } };
        }
        break;

      case 'node_complete':
        // Mark this node as completed
        flowEditorRef.setNodeExecutionState(data.nodeId, 'completed');
        if (selectedNode && selectedNode.id === data.nodeId) {
          selectedNode = { ...selectedNode, data: { ...selectedNode.data, executionState: 'completed' } };
        }
        break;

      case 'node_skip':
        flowEditorRef.setNodeExecutionState(data.nodeId, 'skipped', data.reason);
        if (selectedNode && selectedNode.id === data.nodeId) {
          selectedNode = {
            ...selectedNode,
            data: {
              ...selectedNode.data,
              executionState: 'skipped',
              executionSkipReason: data.reason,
            },
          };
        }
        break;

      case 'node_error':
        // Mark this node as failed
        flowEditorRef.setNodeExecutionState(data.nodeId, 'failed');
        if (selectedNode && selectedNode.id === data.nodeId) {
          selectedNode = { ...selectedNode, data: { ...selectedNode.data, executionState: 'failed' } };
        }
        break;

      case 'graph_error':
      case 'error':
        executionOutcome = 'failed';
        executionError = data.error || 'Execution failed';
        break;

      case 'graph_complete':
        executionOutcome = 'completed';
        waitingExecutionId = null;
        console.log('[FlowEditorLayout] Graph complete:', data.durationMs + 'ms');
        break;

      case 'graph_waiting':
        executionOutcome = 'waiting';
        waitingExecutionId = data.executionId;
        break;
    }
  }

  function handleGraphChange(graph: SvelteFlowGraph, change?: 'initial-view') {
    currentGraph = graph;
    if (selectedNode) {
      selectedNode = graph.nodes.find((node) => node.id === selectedNode?.id) || null;
    }
    if (selectedEdge) {
      selectedEdge = graph.edges.find((edge) => edge.id === selectedEdge?.id) || null;
    }
    graphName = graph.name || 'Untitled Graph';
    if (change === 'initial-view' && cleanGraphSignature) {
      const baseline = JSON.parse(cleanGraphSignature);
      cleanGraphSignature = JSON.stringify({ ...baseline, viewport: graph.viewport });
    }
    if (!cleanGraphSignature) markGraphClean(graph);
    else {
      isDirty = graphSignature(graph) !== cleanGraphSignature;
      if (isDirty) userTouchedDocument = true;
    }
  }

  function handleNodeSelected(nodeType: string) {
    if (!$isOwner || !flowEditorRef) return;
    userTouchedDocument = true;

    // Find schema for this node
    const schema = getCachedSchema(nodeType);
    if (!schema) {
      console.warn('[FlowEditorLayout] Schema not found for:', nodeType);
      return;
    }

    // Create new node
    const newNode: Node = {
      id: `node-${crypto.randomUUID()}`,
      type: 'genericNode',
      position: { x: 100 + Math.random() * 100, y: 100 + Math.random() * 100 },
      data: {
        nodeType: `cognitive/${schema.id}`,
        schema,
        properties: materializeSchemaProperties(schema),
        executionState: 'idle',
      },
    };

    flowEditorRef.addNode(newNode);
  }

  function handleSelectionChange(node: Node | null, edge: Edge | null) {
    selectedNode = node;
    selectedEdge = edge;
  }

  function handleUpdateNodeData(nodeId: string, data: Record<string, any>) {
    if (!$isOwner || !flowEditorRef) return;
    userTouchedDocument = true;
    flowEditorRef.updateNodeData(nodeId, data);
  }

  function handleUpdateNodeProperty(nodeId: string, propertyKey: string, value: unknown) {
    if (!$isOwner || !flowEditorRef) return;
    userTouchedDocument = true;
    flowEditorRef.updateNodeProperty(nodeId, propertyKey, value);
  }

  function handleSelectNode(nodeId: string) {
    flowEditorRef?.selectNode(nodeId);
  }

  function handleSelectIssue(issue: AuthoringIssue) {
    if (issue.nodeId) flowEditorRef?.selectNode(issue.nodeId);
    else if (issue.edgeId) flowEditorRef?.selectEdge(issue.edgeId);
  }

  function handleUpdateEdgeData(edgeId: string, patch: Record<string, unknown>) {
    if (!$isOwner || !flowEditorRef) return;
    userTouchedDocument = true;
    flowEditorRef.updateEdgeData(edgeId, patch);
  }

  function handleUpdateGraph(patch: { name?: string; description?: string; maxLoopIterations?: number; eventInputNodeId?: string; executionMode?: 'superstep-graph' | 'capability-loop' }) {
    if (!$isOwner || !flowEditorRef) return;
    userTouchedDocument = true;
    flowEditorRef.updateGraphMetadata(patch);
  }

  function showGraphInspector() {
    flowEditorRef?.clearSelection();
    showPropertyInspector = true;
  }

  function togglePropertyInspector() {
    showPropertyInspector = !showPropertyInspector;
  }
</script>

<div class="w-screen h-screen flex flex-col bg-[#0a0a0a]">
  <!-- Header -->
  <header class="h-[60px] bg-[#1a1a1a] border-b border-neutral-700 flex items-center justify-between px-6 gap-4 flex-shrink-0">
    <div class="flex items-center">
      <div class="flex items-center gap-2 text-white font-medium text-lg">
        <svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 8V4m0 0h4M4 4l5 5m11-1V4m0 0h-4m4 0l-5 5M4 16v4m0 0h4m-4 0l5-5m11 5l-5-5m5 5v-4m0 4h-4" />
        </svg>
        <span>{graphName}</span>
        <span class="text-[10px] px-1.5 py-0.5 bg-gradient-to-br from-orange-500 to-orange-600 text-white rounded font-semibold">Svelte Flow</span>
        {#if isDirty}<span class="rounded bg-amber-950 px-2 py-0.5 text-[10px] font-semibold text-amber-300">Unsaved</span>{/if}
      </div>
    </div>

    {#if $isOwner}
    <div class="flex items-center gap-3">
      <button
        class="flex items-center gap-2 px-4 py-2 bg-neutral-800 border border-neutral-600 text-neutral-300 rounded-md cursor-pointer transition-all text-sm hover:bg-neutral-700 hover:border-neutral-500 hover:text-white"
        onclick={newGraph}
      >
        <svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 4v16m8-8H4" />
        </svg>
        New
      </button>

      <div class="relative">
        <button
          class="flex items-center gap-2 px-4 py-2 bg-neutral-800 border border-neutral-600 text-neutral-300 rounded-md cursor-pointer transition-all text-sm hover:bg-neutral-700 hover:border-neutral-500 hover:text-white"
          onclick={() => (showLoadMenu = !showLoadMenu)}
          aria-expanded={showLoadMenu}
          aria-controls="workflow-load-menu"
        >
          <svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M5 19a2 2 0 01-2-2V7a2 2 0 012-2h4l2 2h4a2 2 0 012 2v1M5 19h14a2 2 0 002-2v-5a2 2 0 00-2-2H9a2 2 0 00-2 2v5a2 2 0 01-2 2z" />
          </svg>
          Load
        </button>
        {#if showLoadMenu}
          <div id="workflow-load-menu" class="absolute top-full right-0 mt-2 w-[340px] max-w-[calc(100vw-2rem)] max-h-[70vh] overflow-y-auto overscroll-contain bg-[#1a1a1a] border border-neutral-600 rounded-md shadow-2xl z-[1000]" aria-label="Load workflow">
            <div class="sticky top-0 z-10 px-4 py-3 text-xs font-semibold text-neutral-400 uppercase bg-[#151515] border-b border-neutral-700">Core Cognitive Modes</div>
            <button class="block w-full px-4 py-2.5 bg-transparent border-none border-b border-neutral-800 text-neutral-300 text-left cursor-pointer text-sm hover:bg-neutral-800" onclick={() => loadTemplate('dual-mode')}>
              Dual Mode (Unified Chat &amp; Card Replies)
            </button>
            <button class="block w-full px-4 py-2.5 bg-transparent border-none border-b border-neutral-800 text-neutral-300 text-left cursor-pointer text-sm hover:bg-neutral-800" onclick={() => loadTemplate('environment-mode')}>
              Environment Mode
            </button>

            {#if graphListError}
              <div class="px-4 py-3 text-sm text-red-400" role="alert">
                <p>{graphListError}</p>
                <button type="button" class="editor-tool" onclick={refreshSavedGraphs}>Retry saved workflows</button>
              </div>
            {/if}
            {#if graphsLoading}
              <div class="px-4 py-3 text-sm text-neutral-500">Loading workflows…</div>
            {:else}
              {#each workflowGroups as group}
                <details class="group border-t border-neutral-700" open={group.id === 'robot-autonomy' || group.id === 'desires-agency'}>
                  <summary class="flex cursor-pointer list-none items-center justify-between gap-3 bg-[#151515] px-4 py-3 text-xs font-semibold uppercase text-neutral-300 hover:bg-neutral-800">
                    <span>{group.label}</span>
                    <span class="flex items-center gap-2">
                      <span class="rounded-full bg-neutral-800 px-2 py-0.5 text-[10px] tabular-nums text-neutral-400">{group.workflows.length}</span>
                      <svg class="h-3.5 w-3.5 transition-transform group-open:rotate-90" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
                        <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="m9 5 7 7-7 7" />
                      </svg>
                    </span>
                  </summary>
                  {#each group.workflows as graph}
                    <button class="block w-full px-5 py-2.5 bg-transparent border-none border-t border-neutral-800 text-neutral-300 text-left cursor-pointer text-sm hover:bg-neutral-800" onclick={() => loadGraph(graph.name)}>
                      {graph.title || graph.name}
                    </button>
                  {/each}
                </details>
              {/each}
            {/if}

            {#if backupGraphs.length > 0}
              <details class="group border-t border-neutral-700">
                <summary class="flex cursor-pointer list-none items-center justify-between gap-3 bg-[#151515] px-4 py-3 text-xs font-semibold uppercase text-neutral-400 hover:bg-neutral-800">
                  <span>Recent Backups</span>
                  <span class="flex items-center gap-2">
                    <span class="rounded-full bg-neutral-800 px-2 py-0.5 text-[10px] tabular-nums text-neutral-500">{Math.min(backupGraphs.length, 10)}</span>
                    <svg class="h-3.5 w-3.5 transition-transform group-open:rotate-90" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
                      <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="m9 5 7 7-7 7" />
                    </svg>
                  </span>
                </summary>
                {#each backupGraphs.slice(0, 10) as backup}
                  <button class="block w-full px-5 py-2.5 bg-transparent border-none border-t border-neutral-800 text-neutral-400 text-left cursor-pointer text-[0.8rem] hover:bg-neutral-800" onclick={() => loadBackup(backup)}>
                    {backup.title}
                  </button>
                {/each}
              </details>
            {/if}
          </div>
        {/if}
      </div>

      <button
        class="flex items-center gap-2 px-4 py-2 bg-emerald-500 border border-emerald-500 text-white rounded-md cursor-pointer transition-all text-sm hover:bg-emerald-600 disabled:opacity-60 disabled:cursor-not-allowed"
        disabled={isExecuting}
        onclick={executeGraph}
      >
        {#if isExecuting}
          <svg class="w-5 h-5 animate-spin" fill="none" viewBox="0 0 24 24">
            <circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4"></circle>
            <path class="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"></path>
          </svg>
          Running...
        {:else}
          <svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M14.752 11.168l-3.197-2.132A1 1 0 0010 9.87v4.263a1 1 0 001.555.832l3.197-2.132a1 1 0 000-1.664z" />
            <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
          </svg>
          Execute
        {/if}
      </button>

      <button
        class="flex items-center gap-2 px-4 py-2 bg-blue-500 border border-blue-500 text-white rounded-md cursor-pointer transition-all text-sm hover:bg-blue-600 disabled:opacity-60 disabled:cursor-not-allowed"
        disabled={isSaving}
        onclick={openSaveDialog}
      >
        <svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M8 7H5a2 2 0 00-2 2v9a2 2 0 002 2h14a2 2 0 002-2V9a2 2 0 00-2-2h-3m-1 4l-3 3m0 0l-3-3m3 3V4" />
        </svg>
        {isSaving ? 'Saving...' : 'Save'}
      </button>

      <button
        class="flex items-center gap-2 px-4 py-2 rounded-md cursor-pointer transition-all text-sm {showPropertyInspector ? 'bg-blue-500 border border-blue-500 text-white' : 'bg-neutral-800 border border-neutral-600 text-neutral-300 hover:bg-neutral-700 hover:border-neutral-500 hover:text-white'}"
        onclick={togglePropertyInspector}
        title="Toggle Property Inspector"
      >
        <svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 6V4m0 2a2 2 0 100 4m0-4a2 2 0 110 4m-6 8a2 2 0 100-4m0 4a2 2 0 110-4m0 4v2m0-6V4m6 6v10m6-2a2 2 0 100-4m0 4a2 2 0 110-4m0 4v2m0-6V4" />
        </svg>
        Props
      </button>
    </div>
    {/if}
  </header>

  {#if !$isOwner}
    <div class="flex flex-1 items-center justify-center p-8 text-center" role="status">
      <div class="max-w-md rounded-lg border border-neutral-700 bg-[#1a1a1a] p-6">
        <h2 class="m-0 text-base font-semibold text-white">Owner Access Required</h2>
        <p class="mb-0 mt-2 text-sm text-neutral-400">
          Owner access is required to load, edit, save, or execute cognitive workflow graphs.
        </p>
      </div>
    </div>
  {:else}
  <!-- Error Banner -->
  {#if executionError}
    <div class="flex items-center justify-between px-6 py-3 bg-red-900 border-b border-red-800 text-red-200">
      <span>{executionOutcome === 'interrupted' ? 'Observation interrupted' : 'Execution error'}: {executionError}</span>
      <button class="px-3 py-1 bg-transparent border border-red-200 text-red-200 rounded cursor-pointer" onclick={() => (executionError = '')}>Dismiss</button>
    </div>
  {/if}

  {#if waitingExecutionId}
    <div class="px-6 py-3 bg-amber-950 border-b border-amber-800 text-amber-200">
      Execution saved and waiting: <code>{waitingExecutionId}</code>
    </div>
  {/if}

  {#if graphLoading}
    <div class="px-6 py-3 border-b border-neutral-800 text-neutral-300" role="status">Loading graph...</div>
  {:else if graphLoadError}
    <div class="px-6 py-3 bg-red-950 border-b border-red-800 text-red-300" role="alert">
      {graphLoadError}
      <button class="editor-tool" onclick={retryGraphLoad}>Retry</button>
    </div>
  {/if}

  <div class="flex h-10 flex-shrink-0 items-center gap-1.5 overflow-x-auto border-b border-neutral-800 bg-[#131313] px-4">
    <button class="editor-tool" title="Show workflow-wide settings and validation" onclick={showGraphInspector}>Graph</button>
    <span class="tool-divider"></span>
    <button class="editor-tool" disabled={!historyState.canUndo} title="Undo (Ctrl/Cmd+Z)" onclick={() => flowEditorRef?.undo()}>Undo</button>
    <button class="editor-tool" disabled={!historyState.canRedo} title="Redo (Ctrl/Cmd+Shift+Z)" onclick={() => flowEditorRef?.redo()}>Redo</button>
    <span class="tool-divider"></span>
    <button class="editor-tool" title="Copy selected nodes (Ctrl/Cmd+C)" onclick={() => flowEditorRef?.copySelected()}>Copy</button>
    <button class="editor-tool" disabled={!historyState.canPaste} title="Paste copied nodes (Ctrl/Cmd+V)" onclick={() => flowEditorRef?.paste()}>Paste</button>
    <button class="editor-tool" title="Duplicate selected nodes (Ctrl/Cmd+D)" onclick={() => flowEditorRef?.duplicateSelected()}>Duplicate</button>
    <span class="tool-divider"></span>
    <button class="editor-tool" title="Place selected top-level nodes in a movable frame (Ctrl/Cmd+G)" onclick={() => flowEditorRef?.groupSelected()}>Group</button>
    <button class="editor-tool" title="Remove the selected frame while keeping its nodes (Ctrl/Cmd+Shift+G)" onclick={() => flowEditorRef?.ungroupSelected()}>Ungroup</button>
    <button class="editor-tool" title="Arrange nodes by dependency order" onclick={() => flowEditorRef?.autoLayout()}>Auto layout</button>
    <span class="tool-divider"></span>
    <button class="editor-tool" class:active-tool={showExecutionPanel} title="Toggle execution timeline" onclick={() => (showExecutionPanel = !showExecutionPanel)}>Run log</button>
  </div>

  <!-- Main Content -->
  <div class="flex-1 flex overflow-hidden">
    <NodePalette onNodeSelected={handleNodeSelected} />

    <div class="flex min-w-0 flex-1 flex-col overflow-hidden">
      <div class="min-h-0 flex-1 overflow-hidden">
        <FlowEditor
          bind:this={flowEditorRef}
          {cognitiveMode}
          onGraphChange={handleGraphChange}
          onSelectionChange={handleSelectionChange}
          onHistoryChange={(state) => (historyState = state)}
        />
      </div>
      {#if showExecutionPanel}
        <div class="h-[230px] flex-shrink-0 overflow-hidden">
          <ExecutionPanel
            graph={currentGraph}
            entries={executionTimeline}
            nodeOutputs={lastNodeOutputs}
            status={executionOutcome}
            onSelectNode={handleSelectNode}
          />
        </div>
      {/if}
    </div>

    {#if showPropertyInspector}
      <div class="w-[360px] flex-shrink-0 overflow-hidden">
        {#if selectedNode}
          <PropertyInspector
            {selectedNode}
            graphNodes={currentGraph?.nodes || []}
            graphEdges={currentGraph?.edges || []}
            lastOutput={lastNodeOutputs[selectedNode.id]}
            {lastRunDurationMs}
            onUpdateNodeData={handleUpdateNodeData}
            onUpdateNodeProperty={handleUpdateNodeProperty}
            onSelectNode={handleSelectNode}
          />
        {:else if selectedEdge}
          <EdgeInspector
            {selectedEdge}
            graphNodes={currentGraph?.nodes || []}
            onUpdateEdgeData={handleUpdateEdgeData}
            onSelectNode={handleSelectNode}
          />
        {:else}
          <GraphInspector graph={currentGraph} issues={authoringIssues} {schemaHealth} {cleanGraphSignature}
            onUpdateGraph={handleUpdateGraph} onSelectIssue={handleSelectIssue} onSelectNode={handleSelectNode} />
        {/if}
      </div>
    {/if}
  </div>

  <!-- Save Dialog -->
  {#if showSaveDialog}
    <div class="fixed inset-0 bg-black/70 flex items-center justify-center z-[1000]">
      <div class="bg-[#1a1a1a] border border-neutral-700 rounded-lg p-8 min-w-[400px]" role="dialog" aria-modal="true" aria-labelledby="save-graph-title" tabindex="-1">
        <h3 id="save-graph-title" class="m-0 mb-6 text-white text-xl">Save Graph</h3>
        <div class="mb-4 space-y-2 rounded-md bg-[#0a0a0a] p-3">
          <div class="flex items-center gap-2">
            <span class="text-neutral-500 text-sm">Workflow:</span>
            <span class="text-white font-medium">{graphName}</span>
          </div>
          <div class="flex items-center gap-2">
            <span class="text-neutral-500 text-sm">Current file:</span>
            <span class="font-mono text-sm text-blue-300">{graphFileName ? `${graphFileName}.json` : 'New unsaved graph'}</span>
          </div>
        </div>
        <div class="mb-4">
          <label for="save-filename" class="block mb-2 text-neutral-500 text-sm">Filename:</label>
          <div class="flex items-center">
            <input
              id="save-filename"
              type="text"
              bind:value={saveFileName}
              placeholder="filename"
              class="flex-1 px-3 py-3 bg-[#0a0a0a] border border-neutral-600 rounded-l-md text-white text-base focus:outline-none focus:border-blue-500"
            />
            <span class="px-3 py-3 bg-neutral-700 border border-neutral-600 border-l-0 rounded-r-md text-neutral-500 text-sm">.json</span>
          </div>
          {#if normalizeGraphFileName(saveFileName) === graphFileName && graphFileName}
            <p class="mt-2 text-blue-300 text-xs leading-relaxed">This updates the graph currently loaded. A backup is created before overwriting it.</p>
          {:else if overwritesDifferentGraph(graphFileName, normalizeGraphFileName(saveFileName), knownGraphFileNames)}
            <p class="mt-2 text-amber-300 text-xs leading-relaxed">This filename belongs to a different graph. You will be asked to confirm before it is overwritten.</p>
          {:else}
            <p class="mt-2 text-neutral-500 text-xs leading-relaxed">This saves a new graph file. Change the filename only when you intend to use Save As.</p>
          {/if}
        </div>
        {#if saveError}
          <div class="p-2 mb-4 bg-red-500/10 border border-red-600 rounded text-red-300 text-sm">{saveError}</div>
        {/if}
        {#if saveSuccess}
          <div class="p-2 mb-4 bg-green-500/10 border border-green-600 rounded text-green-300 text-sm">{saveCreatedBackup ? 'Saved. Backup created.' : 'Saved as a new graph.'}</div>
        {/if}
        <div class="flex gap-3 justify-end">
          <button class="px-5 py-2.5 rounded-md cursor-pointer text-sm border-none bg-neutral-700 text-neutral-300 hover:bg-neutral-600" onclick={closeSaveDialog}>Cancel</button>
          <button class="px-5 py-2.5 rounded-md cursor-pointer text-sm border-none bg-blue-500 text-white hover:bg-blue-600 disabled:opacity-50 disabled:cursor-not-allowed" onclick={saveGraph} disabled={isSaving || saveSuccess}>
            {isSaving ? 'Saving...' : saveSuccess ? 'Saved!' : 'Save'}
          </button>
        </div>
      </div>
    </div>
  {/if}
  {/if}
</div>

<style>
  .editor-tool {
    @apply whitespace-nowrap rounded border border-neutral-700 bg-neutral-900 px-2.5 py-1 text-[11px] text-neutral-400 transition-colors hover:border-neutral-600 hover:text-white disabled:cursor-not-allowed disabled:opacity-35;
  }
  .editor-tool.active-tool { @apply border-blue-700 bg-blue-950/40 text-blue-300; }
  .tool-divider { @apply mx-1 h-5 w-px flex-shrink-0 bg-neutral-800; }
</style>
