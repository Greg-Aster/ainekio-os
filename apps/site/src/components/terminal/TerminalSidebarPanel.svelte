<script lang="ts">
  import { onMount, tick } from 'svelte';
  import { apiEventSource, apiFetch, readJsonSafe } from '../../lib/client/api-config';
  import type {
    DiagnosticReceipt,
    TerminalEvent,
    TerminalProcessStreamDescriptor,
    TerminalProcessStreamEvent,
    TerminalProvider,
    TerminalSession,
    TerminalState,
  } from '@metahuman/core/terminal/types';

  const MAX_BUFFER_CHARS = 200_000;
  const EVENT_SOURCE_CLOSED = 2;

  type SubTabKind = 'big-brother' | 'extra-session' | 'process';

  interface SubTabItem {
    key: string;
    kind: SubTabKind;
    label: string;
    badge?: string;
    status: 'running' | 'ready' | 'stopped' | 'failed';
    acceptsInput: boolean;
    sessionId?: string;
    processId?: string;
    session?: TerminalSession;
    processInfo?: TerminalProcessStreamDescriptor;
  }

  let terminalState: TerminalState = { status: 'stopped', sessions: [] };
  let processes: TerminalProcessStreamDescriptor[] = [
    {
      id: 'node-server',
      label: 'Node.js App',
      source: 'log',
      status: 'running',
      detail: 'MetaHuman OS web & graph server (logs/server.log)',
    },
  ];
  let selectedKey = 'process:node-server';
  let userChoseTab = false;
  let outputText = '';
  let error = '';
  let inputDraft = '';
  let busy = false;
  let wrapLines = true;
  let followLive = true;
  let viewportEl: HTMLPreElement | undefined;

  let mounted = false;
  let abortController: AbortController | undefined;
  let activeStream: EventSource | undefined;
  let streamGeneration = 0;
  let refreshTimer: ReturnType<typeof setInterval> | undefined;

  function formatProviderShort(provider?: TerminalProvider): string {
    if (provider === 'qwen-code') return 'Qwen';
    if (provider === 'claude-code') return 'Claude';
    if (provider === 'gemini') return 'Gemini';
    if (provider === 'codex') return 'Codex';
    return '';
  }

  function mapSessionStatus(session?: TerminalSession): SubTabItem['status'] {
    if (!session) return 'stopped';
    if (session.phase === 'running') return 'running';
    if (session.phase === 'failed') return 'failed';
    if (session.phase === 'stopping') return 'stopped';
    return 'ready';
  }

  $: primaryToolSession = terminalState.sessions.find(s => s.mode === 'tool');
  $: extraSessions = terminalState.sessions.filter(
    s => s.id !== primaryToolSession?.id,
  );

  $: subTabs = [
    {
      key: 'big-brother',
      kind: 'big-brother' as const,
      label: 'Big Brother',
      badge: primaryToolSession?.provider ? formatProviderShort(primaryToolSession.provider) : undefined,
      status: mapSessionStatus(primaryToolSession),
      acceptsInput: true,
      sessionId: primaryToolSession?.id,
      session: primaryToolSession,
    },
    ...extraSessions.map((s): SubTabItem => ({
      key: `session:${s.id}`,
      kind: 'extra-session',
      label: s.title || 'Session',
      badge: s.provider ? formatProviderShort(s.provider) : undefined,
      status: mapSessionStatus(s),
      acceptsInput: s.mode === 'tool',
      sessionId: s.id,
      session: s,
    })),
    ...processes.map((proc): SubTabItem => ({
      key: `process:${proc.id}`,
      kind: 'process',
      label: proc.label,
      badge: proc.pid ? `PID ${proc.pid}` : undefined,
      status: proc.status === 'running' ? 'running' : 'stopped',
      acceptsInput: false,
      processId: proc.id,
      processInfo: proc,
    })),
  ];

  $: activeTab = subTabs.find(t => t.key === selectedKey) ?? subTabs[0];
  $: streamTargetKey = activeTab
    ? `${activeTab.kind}:${activeTab.sessionId || activeTab.processId || 'idle'}:${terminalState.status}`
    : '';
  $: if (mounted && streamTargetKey) {
    attachActiveStream(activeTab);
  }

  function clipOutput(text: string): string {
    if (text.length <= MAX_BUFFER_CHARS) return text;
    const sliced = text.slice(text.length - MAX_BUFFER_CHARS);
    const nl = sliced.indexOf('\n');
    return nl >= 0 ? sliced.slice(nl + 1) : sliced;
  }

  async function scrollToBottomIfFollowing() {
    if (!followLive) return;
    await tick();
    if (viewportEl && followLive) {
      viewportEl.scrollTop = viewportEl.scrollHeight;
    }
  }

  function handleViewportScroll() {
    if (!viewportEl) return;
    const distanceFromBottom =
      viewportEl.scrollHeight - viewportEl.scrollTop - viewportEl.clientHeight;
    followLive = distanceFromBottom <= 32;
  }

  function jumpToBottom() {
    followLive = true;
    if (viewportEl) {
      viewportEl.scrollTop = viewportEl.scrollHeight;
    }
  }

  function disconnectStream() {
    streamGeneration += 1;
    if (activeStream) {
      activeStream.onmessage = null;
      activeStream.onerror = null;
      activeStream.close();
      activeStream = undefined;
    }
  }

  let currentStreamSignature = '';

  function attachActiveStream(tab: SubTabItem | undefined) {
    if (!mounted || !tab) return;
    const signature =
      tab.kind === 'process'
        ? `process:${tab.processId}`
        : tab.sessionId
          ? `session:${tab.sessionId}`
          : `idle:${tab.key}:${terminalState.status}`;
    if (signature === currentStreamSignature && activeStream) return;
    currentStreamSignature = signature;
    disconnectStream();
    error = '';

    const gen = streamGeneration;

    if (tab.kind === 'process' && tab.processId) {
      outputText = '';
      const stream = apiEventSource(
        `/api/terminal/process-stream?id=${encodeURIComponent(tab.processId)}&lines=250`,
      );
      activeStream = stream;
      stream.onmessage = msg => {
        if (gen !== streamGeneration || !mounted) return;
        try {
          const ev = JSON.parse(msg.data) as TerminalProcessStreamEvent;
          if (ev.type === 'snapshot') {
            outputText = clipOutput(ev.text);
            error = '';
            void scrollToBottomIfFollowing();
          } else if (ev.type === 'append') {
            outputText = clipOutput(outputText + ev.text);
            void scrollToBottomIfFollowing();
          } else if (ev.type === 'error') {
            error = ev.error;
          }
        } catch (err) {
          error = (err as Error).message;
        }
      };
      stream.onerror = () => {
        if (gen !== streamGeneration || !mounted) return;
        const closed =
          typeof EventSource !== 'undefined' && typeof EventSource.CLOSED === 'number'
            ? EventSource.CLOSED
            : EVENT_SOURCE_CLOSED;
        if (stream.readyState === closed) {
          disconnectStream();
          currentStreamSignature = '';
          error = 'Process stream closed. Click Refresh to reconnect.';
        }
      };
      return;
    }

    if (tab.sessionId) {
      outputText = '';
      const stream = apiEventSource(
        `/api/terminal/events?id=${encodeURIComponent(tab.sessionId)}`,
      );
      activeStream = stream;
      stream.onmessage = msg => {
        if (gen !== streamGeneration || !mounted) return;
        try {
          const ev = JSON.parse(msg.data) as TerminalEvent;
          if (ev.type === 'state') {
            terminalState = ev.state;
          } else if (
            (ev.type === 'screen' || ev.type === 'output') &&
            ev.id === tab.sessionId &&
            ev.text !== undefined
          ) {
            outputText = clipOutput(ev.text);
            error = '';
            void scrollToBottomIfFollowing();
          } else if (ev.type === 'error') {
            error = ev.error;
          }
        } catch (err) {
          error = (err as Error).message;
        }
      };
      stream.onerror = () => {
        if (gen !== streamGeneration || !mounted) return;
        const closed =
          typeof EventSource !== 'undefined' && typeof EventSource.CLOSED === 'number'
            ? EventSource.CLOSED
            : EVENT_SOURCE_CLOSED;
        if (stream.readyState === closed) {
          disconnectStream();
          currentStreamSignature = '';
          void loadOverview(false);
        }
      };
      return;
    }

    // Idle Big Brother tab before a session is started:
    outputText =
      '[Big Brother] No active coding agent session right now.\nSend a message below (or select ⌨️ Terminal in Chat) to run the Big Brother coding agent.';

    if (terminalState.status === 'running') {
      // Listen to lightweight state events so we auto-attach the instant Big Brother opens a session
      const stream = apiEventSource('/api/terminal/events');
      activeStream = stream;
      stream.onmessage = msg => {
        if (gen !== streamGeneration || !mounted) return;
        try {
          const ev = JSON.parse(msg.data) as TerminalEvent;
          if (ev.type === 'state') {
            terminalState = ev.state;
          }
        } catch {}
      };
      stream.onerror = () => {
        if (gen !== streamGeneration || !mounted) return;
        disconnectStream();
        currentStreamSignature = '';
      };
    }
  }

  async function loadOverview(autoSelectRunningTool = false) {
    if (!mounted) return;
    try {
      const [stateRes, procRes] = await Promise.all([
        apiFetch('/api/terminal/state', { signal: abortController?.signal }).catch(() => null),
        apiFetch('/api/terminal/processes', { signal: abortController?.signal }).catch(() => null),
      ]);
      if (!mounted || abortController?.signal.aborted) return;

      if (stateRes && stateRes.ok) {
        const nextState = await readJsonSafe<TerminalState>(stateRes);
        if (nextState && Array.isArray(nextState.sessions)) {
          terminalState = nextState;
          if (autoSelectRunningTool && !userChoseTab) {
            const runningTool = nextState.sessions.find(
              s => s.mode === 'tool' && s.phase === 'running',
            );
            if (runningTool) {
              selectedKey = 'big-brother';
            }
          }
        }
      }

      if (procRes && procRes.ok) {
        const nextProc = await readJsonSafe<{ processes?: TerminalProcessStreamDescriptor[] }>(
          procRes,
        );
        if (nextProc && Array.isArray(nextProc.processes) && nextProc.processes.length > 0) {
          processes = nextProc.processes;
        }
      }
    } catch (err) {
      if ((err as Error)?.name !== 'AbortError' && mounted) {
        error = (err as Error).message;
      }
    }
  }

  function selectSubTab(key: string) {
    userChoseTab = true;
    followLive = true;
    if (selectedKey === key) return;
    currentStreamSignature = '';
    selectedKey = key;
  }

  async function refreshCurrent() {
    if (busy || !mounted) return;
    busy = true;
    error = '';
    disconnectStream();
    currentStreamSignature = '';
    try {
      await loadOverview(false);
      if (mounted && activeTab) {
        attachActiveStream(activeTab);
      }
    } finally {
      busy = false;
    }
  }

  async function submitInput() {
    const message = inputDraft.trim();
    const tab = activeTab;
    if (!message || !tab || !tab.acceptsInput || busy || !mounted) return;

    busy = true;
    error = '';
    const savedSignature = currentStreamSignature;
    // Release active SSE stream before control POST so local HTTP/1.1 connection pool cannot saturate
    disconnectStream();
    currentStreamSignature = '';

    try {
      let targetEndpoint = '/api/terminal/message';
      let payload: Record<string, unknown> = { message };
      if (tab.sessionId && tab.status === 'running') {
        targetEndpoint = '/api/terminal/input';
        payload = { id: tab.sessionId, message };
      }

      const res = await apiFetch(targetEndpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: abortController?.signal,
      });
      const data = await readJsonSafe<DiagnosticReceipt & { error?: string }>(res);
      if (!res.ok) {
        throw new Error(data?.error || `Failed to send input (${res.status})`);
      }

      inputDraft = '';
      followLive = true;
      await loadOverview(false);
    } catch (err) {
      if ((err as Error)?.name !== 'AbortError' && mounted) {
        error = (err as Error).message;
      }
      currentStreamSignature = '';
      if (mounted && activeTab && savedSignature) {
        attachActiveStream(activeTab);
      }
    } finally {
      busy = false;
      if (mounted && activeTab && !activeStream) {
        attachActiveStream(activeTab);
      }
    }
  }

  async function closeActiveSession() {
    const tab = activeTab;
    if (!tab?.sessionId || busy || !mounted) return;
    busy = true;
    error = '';
    disconnectStream();
    currentStreamSignature = '';
    try {
      const res = await apiFetch('/api/terminal/sessions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'close', id: tab.sessionId }),
        signal: abortController?.signal,
      });
      const data = await readJsonSafe<{ error?: string }>(res);
      if (!res.ok) {
        throw new Error(data?.error || `Failed to close session (${res.status})`);
      }
      outputText = '';
      await loadOverview(false);
    } catch (err) {
      if ((err as Error)?.name !== 'AbortError' && mounted) {
        error = (err as Error).message;
      }
    } finally {
      busy = false;
      if (mounted && activeTab && !activeStream) {
        attachActiveStream(activeTab);
      }
    }
  }

  function handleInputKeydown(event: KeyboardEvent) {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      void submitInput();
    }
  }

  onMount(() => {
    mounted = true;
    abortController = new AbortController();
    void loadOverview(true);
    // Periodically refresh session/process list metadata so newly started services or Big Brother windows appear even while viewing a server log tab
    refreshTimer = setInterval(() => {
      if (mounted && !busy) {
        void loadOverview(false);
      }
    }, 8000);
    return () => {
      mounted = false;
      if (refreshTimer) clearInterval(refreshTimer);
      abortController?.abort();
      disconnectStream();
    };
  });
</script>

<div class="flex flex-col h-full bg-slate-950 text-slate-200 select-text" aria-label="System and session terminals">
  <!-- Sub-tabs Bar -->
  <div
    class="flex items-center gap-1 px-2 py-1.5 border-b border-slate-800 bg-slate-900/90 overflow-x-auto shrink-0"
    role="tablist"
    aria-label="Open terminal sessions and running processes"
  >
    {#each subTabs as tab (tab.key)}
      <button
        type="button"
        role="tab"
        aria-selected={activeTab?.key === tab.key}
        on:click={() => selectSubTab(tab.key)}
        class="flex items-center gap-1.5 px-2.5 py-1 rounded text-xs font-medium whitespace-nowrap transition-colors cursor-pointer border
               {activeTab?.key === tab.key
                 ? 'bg-violet-600/20 text-violet-300 border-violet-500/50'
                 : 'bg-slate-800/50 text-slate-400 border-transparent hover:bg-slate-800 hover:text-slate-200'}"
      >
        <span
          class="inline-block w-2 h-2 rounded-full shrink-0
                 {tab.status === 'running'
                   ? 'bg-emerald-400 animate-pulse'
                   : tab.status === 'ready'
                     ? 'bg-sky-400'
                     : tab.status === 'failed'
                       ? 'bg-rose-400'
                       : 'bg-slate-600'}"
        ></span>
        <span>{tab.label}</span>
        {#if tab.badge}
          <span class="text-[0.65rem] px-1 py-0.2 rounded bg-slate-950/70 text-slate-400">
            {tab.badge}
          </span>
        {/if}
      </button>
    {/each}
  </div>

  <!-- Active Session / Process Status Toolbar -->
  <div class="flex flex-wrap items-center justify-between gap-1.5 px-2.5 py-1.5 text-[0.7rem] border-b border-slate-800/80 bg-slate-900/50 text-slate-400 shrink-0">
    <div class="flex items-center gap-1.5 min-w-0 truncate">
      {#if activeTab?.session}
        <span class="font-medium text-slate-300 truncate">
          {activeTab.session.phase === 'completed' ? 'ready' : activeTab.session.phase}
          {#if activeTab.session.diagnostic}
            · {activeTab.session.diagnostic.pending} queued
          {/if}
        </span>
        {#if activeTab.session.trust}
          <span
            class="px-1.5 py-0.5 rounded-full border text-[0.65rem] truncate
                   {activeTab.session.trust.onlineExposed
                     ? 'border-amber-500/60 text-amber-300 bg-amber-950/40'
                     : 'border-slate-700 text-slate-300 bg-slate-800/70'}"
            title={activeTab.session.trust.summary}
          >
            {activeTab.session.trust.summary}
          </span>
        {/if}
      {:else if activeTab?.processInfo}
        <span class="truncate" title={activeTab.processInfo.detail}>
          {activeTab.processInfo.detail || activeTab.processInfo.label}
        </span>
      {:else}
        <span>Idle · waiting for session</span>
      {/if}
    </div>

    <div class="flex items-center gap-1 shrink-0">
      <button
        type="button"
        on:click={() => { wrapLines = !wrapLines; }}
        class="px-1.5 py-0.5 rounded border border-slate-700 bg-slate-800/60 hover:bg-slate-800 text-slate-300 cursor-pointer"
        title="Toggle line wrapping"
      >
        {wrapLines ? 'Wrap' : 'No-wrap'}
      </button>
      <button
        type="button"
        disabled={busy}
        on:click={() => refreshCurrent()}
        class="px-1.5 py-0.5 rounded border border-slate-700 bg-slate-800/60 hover:bg-slate-800 text-slate-300 disabled:opacity-50 cursor-pointer"
        title="Reconnect and refresh terminal list"
      >
        Refresh
      </button>
      {#if activeTab?.sessionId}
        <button
          type="button"
          disabled={busy}
          on:click={() => closeActiveSession()}
          class="px-1.5 py-0.5 rounded border border-rose-800/70 bg-rose-950/40 hover:bg-rose-900/50 text-rose-300 disabled:opacity-50 cursor-pointer"
          title="Stop and close this session"
        >
          Close
        </button>
      {/if}
    </div>
  </div>

  {#if error || activeTab?.session?.error}
    <div role="alert" class="px-2.5 py-1.5 text-xs bg-rose-950/60 border-b border-rose-800/60 text-rose-300 shrink-0">
      {error || activeTab?.session?.error}
    </div>
  {/if}

  <!-- Live Terminal Output Viewport -->
  <div class="relative flex-1 min-h-0 overflow-hidden">
    <pre
      bind:this={viewportEl}
      on:scroll={handleViewportScroll}
      aria-label="Live terminal output"
      class="h-full w-full overflow-auto p-2.5 m-0 font-mono text-[0.74rem] leading-relaxed text-slate-200
             {wrapLines ? 'whitespace-pre-wrap break-words' : 'whitespace-pre'}"
    >{outputText || 'Waiting for terminal output…'}</pre>

    {#if !followLive}
      <button
        type="button"
        on:click={jumpToBottom}
        class="absolute bottom-2 right-3 px-2.5 py-1 rounded-full text-xs font-medium bg-violet-600 text-white shadow-lg hover:bg-violet-500 cursor-pointer"
      >
        ↓ Follow live
      </button>
    {/if}
  </div>

  <!-- Interactive Input Bar (for Big Brother & CLI Terminal sessions) -->
  {#if activeTab?.kind !== 'process'}
    <form
      on:submit|preventDefault={() => submitInput()}
      class="flex items-end gap-1.5 p-2 border-t border-slate-800 bg-slate-900/90 shrink-0"
    >
      <textarea
        rows="1"
        bind:value={inputDraft}
        on:keydown={handleInputKeydown}
        disabled={busy || !activeTab?.acceptsInput}
        placeholder={activeTab?.status === 'running'
          ? 'Queue follow-up instruction to running Big Brother session (Enter)…'
          : 'Send coding request directly to Big Brother (Enter)…'}
        class="flex-1 resize-none rounded border border-slate-700 bg-slate-950 px-2.5 py-1.5 font-mono text-xs text-slate-100 placeholder-slate-500 focus:outline-none focus:border-violet-500 disabled:opacity-50"
      ></textarea>
      <button
        type="submit"
        disabled={busy || !activeTab?.acceptsInput || !inputDraft.trim()}
        class="px-2.5 py-1.5 rounded text-xs font-medium bg-violet-600 hover:bg-violet-500 text-white disabled:opacity-40 cursor-pointer shrink-0"
      >
        Send
      </button>
    </form>
  {:else}
    <div class="px-2.5 py-1.5 border-t border-slate-800 bg-slate-900/70 text-[0.68rem] text-slate-500 shrink-0">
      Read-only live process stream · Switch to Big Brother to send coding instructions
    </div>
  {/if}
</div>
