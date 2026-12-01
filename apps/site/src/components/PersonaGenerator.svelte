<script lang="ts">
  import { onMount, onDestroy, tick } from 'svelte';
  import { readable, type Readable } from 'svelte/store';
  import ReviewApplyDialog from './ReviewApplyDialog.svelte';
  import { apiFetch } from '../lib/client/api-config';
  import { isOwner, policyStore } from '../stores/security-policy';
  import { currentUserStore } from '../stores/navigation';

  export let copyToTraining = true;
  export let onComplete: (() => void) | undefined = undefined;
  export let onBack: (() => void) | undefined = undefined;

  interface Question {
    id: string;
    prompt: string;
    category: string;
    generatedAt: string;
  }

  interface Answer {
    questionId: string;
    content: string;
    capturedAt?: string;
    answeredAt?: string;
    editedAt?: string;
  }

  interface Session {
    sessionId: string;
    status: 'active' | 'completed' | 'finalized' | 'applied' | 'aborted';
    questions: Question[];
    answers: Answer[];
    categoryCoverage: Record<string, number>;
  }

  function optionalStore<T>(store: Readable<T> | undefined): Readable<T | null> {
    return store ?? (typeof readable === 'function' ? readable(null) : { subscribe: () => () => {} });
  }

  const safeIsOwner = optionalStore(typeof isOwner !== 'undefined' ? isOwner : undefined);
  const safePolicyStore = optionalStore(typeof policyStore !== 'undefined' ? policyStore : undefined);
  const safeCurrentUserStore = optionalStore(typeof currentUserStore !== 'undefined' ? currentUserStore : undefined);

  let isGuestSession = false;
  let ownerAccess = false;
  $: {
    const role = (typeof $safePolicyStore !== 'undefined' ? $safePolicyStore?.role : undefined)
      ?? (typeof $safeCurrentUserStore !== 'undefined' ? $safeCurrentUserStore?.role : undefined);
    isGuestSession = role === 'guest' || role === 'anonymous';
    ownerAccess = !isGuestSession && Boolean(typeof $safeIsOwner !== 'undefined' ? $safeIsOwner : false);
  }

  let currentSession: Session | null = null;
  let active = true;
  let currentAnswer = '';
  let loading = false;
  let error = '';
  let showReviewDialog = false;
  let reviewData: any = null;
  let editingAnswerId: string | null = null;
  let editedAnswerText = '';
  let editLoading = false;

  // GET request cancellation & sequencing
  let historyReadController: AbortController | null = null;
  let historyReadSeq = 0;
  let resumeReadController: AbortController | null = null;
  let resumeReadSeq = 0;

  // Session history
  let sessions: any[] = [];
  let showHistory = false;

  // Auto-resume notification
  let showResumeNotification = false;
  let resumableSessionId = '';

  // Auto-scroll
  let messagesContainer: HTMLDivElement;

  // Owner actions
  let showPurgeConfirm = false;
  let showResetConfirm = false;
  let ownerActionLoading = false;
  let ownerActionError = '';
  let resetConfirmText = '';

  // Quick Add Notes
  let showQuickNotes = false;
  let quickNotesText = '';
  let quickNotesLoading = false;
  let quickNotesError = '';
  let quickNotesSuccess = '';

  // Fun loading messages
  let loadingMessageIndex = 0;
  let loadingInterval: ReturnType<typeof setInterval> | null = null;

  const THINKING_MESSAGES = [
    "🧠 Analyzing your psyche's WiFi password...",
    "🔮 Consulting the cosmic unconscious...",
    "📚 Cross-referencing with Freud's dream journal...",
    "🎭 Decoding your inner theater's stage directions...",
    "🌀 Untangling the threads of your subconscious tapestry...",
    "🎪 Interviewing your id, ego, and superego...",
    "🌙 Transcribing messages from your shadow self...",
    "🎨 Painting a portrait of your personality landscape...",
    "🧩 Assembling the puzzle pieces of your psyche...",
    "🎯 Calibrating the empathy resonance chamber...",
    "🌊 Navigating the depths of your mental ocean...",
    "🎼 Composing a symphony of your behavioral patterns...",
    "🔬 Examining your personality under a microscope...",
    "🌳 Growing a family tree of your thought processes...",
    "⚡ Charging the neural network with introspective energy...",
    "🎲 Rolling the dice of existential probability...",
    "🌌 Mapping the constellations of your character...",
    "🎪 Balancing on the tightrope between nature and nurture...",
    "🧘 Meditating on the meaning of your meanings...",
    "🎭 Rehearsing for the play of your life story...",
  ];

  async function readJson(response: Response): Promise<Record<string, any>> {
    try {
      const parsed = await response.json();
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  }

  function getAnswerTimestamp(answer: Answer): string | undefined {
    return answer.capturedAt || answer.answeredAt;
  }

  onMount(async () => {
    if (isGuestSession) return;
    await loadSessionHistory();
    if (!active || isGuestSession) return;
    // Check for active session to resume
    const savedSessionId = localStorage.getItem('persona-generator-session');
    if (savedSessionId && sessions.some(s => s.sessionId === savedSessionId && s.status !== 'aborted')) {
      showResumeNotification = true;
      resumableSessionId = savedSessionId;
    }
  });

  onDestroy(() => {
    active = false;
    historyReadController?.abort();
    historyReadController = null;
    resumeReadController?.abort();
    resumeReadController = null;
    stopLoadingMessages();
  });

  function startLoadingMessages() {
    stopLoadingMessages();
    loadingMessageIndex = 0;
    loadingInterval = setInterval(() => {
      loadingMessageIndex = (loadingMessageIndex + 1) % THINKING_MESSAGES.length;
    }, 3000);
  }

  function stopLoadingMessages() {
    if (loadingInterval) {
      clearInterval(loadingInterval);
      loadingInterval = null;
    }
  }

  async function loadSessionHistory() {
    if (!active || isGuestSession) return;
    historyReadController?.abort();
    const controller = new AbortController();
    historyReadController = controller;
    const seq = ++historyReadSeq;
    try {
      const response = await apiFetch('/api/persona/generator/load', { signal: controller.signal });
      const data = await readJson(response);
      if (!active || controller.signal.aborted || seq !== historyReadSeq) return;
      if (!response.ok) throw new Error(data.error || `Failed to load session history (${response.status})`);
      sessions = Array.isArray(data.sessions) ? data.sessions : [];
    } catch (err) {
      if (!active || controller.signal.aborted || seq !== historyReadSeq) return;
      error = (err as Error).message;
    } finally {
      if (historyReadController === controller) historyReadController = null;
    }
  }

  async function startNewSession() {
    if (!active || isGuestSession || loading) return;
    loading = true;
    error = '';

    try {
      const response = await apiFetch('/api/persona/generator/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      });
      const data = await readJson(response);
      if (!active) return;
      if (!response.ok) {
        throw new Error(data.error || `Failed to start session (${response.status})`);
      }

      currentSession = {
        sessionId: data.sessionId,
        status: 'active',
        questions: data.question ? [data.question] : [],
        answers: [],
        categoryCoverage: data.progress || {},
      };
      reviewData = null;
      showReviewDialog = false;
      editingAnswerId = null;
      editedAnswerText = '';

      localStorage.setItem('persona-generator-session', data.sessionId);
    } catch (err: any) {
      if (active) error = err.message;
    } finally {
      if (active) loading = false;
    }
  }

  async function resumeSession(sessionId: string, options?: { persist?: boolean }) {
    if (!active || isGuestSession) return false;
    resumeReadController?.abort();
    const controller = new AbortController();
    resumeReadController = controller;
    const seq = ++resumeReadSeq;
    loading = true;
    error = '';
    const shouldPersist = options?.persist ?? true;

    try {
      const response = await apiFetch(`/api/persona/generator/load?sessionId=${encodeURIComponent(sessionId)}`, {
        signal: controller.signal,
      });
      const data = await readJson(response);
      if (!active || controller.signal.aborted || seq !== resumeReadSeq) return false;
      if (!response.ok) {
        throw new Error(data.error || `Failed to load session (${response.status})`);
      }

      currentSession = data.session;
      reviewData = data.reviewData ?? null;
      showReviewDialog = currentSession?.status === 'finalized' && !!reviewData;
      editingAnswerId = null;
      editedAnswerText = '';
      if (currentSession?.status === 'applied') {
        if (localStorage.getItem('persona-generator-session') === sessionId) localStorage.removeItem('persona-generator-session');
      } else if (shouldPersist) {
        localStorage.setItem('persona-generator-session', sessionId);
      }
      return true;
    } catch (err: any) {
      if (!active || controller.signal.aborted || seq !== resumeReadSeq) return false;
      error = err.message;
      return false;
    } finally {
      if (resumeReadController === controller) resumeReadController = null;
      if (active && seq === resumeReadSeq) loading = false;
    }
  }

  async function retryFinalize() {
    if (!active || isGuestSession || loading || !currentSession) return;
    const loaded = await resumeSession(currentSession.sessionId);
    if (active && loaded && currentSession?.status === 'completed') await finalizeSession();
  }

  function reviewSession(sessionId: string) {
    if (loading || isGuestSession) return;
    void resumeSession(sessionId, { persist: false });
  }

  function startEditAnswer(questionId: string, content: string) {
    if (loading || editLoading || isGuestSession) return;
    editingAnswerId = questionId;
    editedAnswerText = content;
  }

  function cancelEditAnswer() {
    editingAnswerId = null;
    editedAnswerText = '';
  }

  async function saveEditedAnswer(questionId: string) {
    if (!active || isGuestSession || loading || editLoading) return;
    if (!currentSession) return;
    if (!editedAnswerText.trim()) {
      error = 'Answer cannot be empty';
      return;
    }

    const session = currentSession;
    editLoading = true;
    error = '';

    try {
      const response = await apiFetch('/api/persona/generator/update-answer', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sessionId: session.sessionId,
          questionId,
          content: editedAnswerText.trim(),
        }),
      });
      const data = await readJson(response);
      if (!active) return;
      if (!response.ok) {
        throw new Error(data.error || `Failed to update answer (${response.status})`);
      }

      const updatedAnswer = data.answer;
      if (currentSession === session && updatedAnswer) {
        const updatedAnswers = session.answers.map((answer) =>
          answer.questionId === questionId ? updatedAnswer : answer
        );
        currentSession = { ...session, answers: updatedAnswers };
        editingAnswerId = null;
        editedAnswerText = '';
      }
    } catch (err: any) {
      if (active) error = err.message;
    } finally {
      if (active) editLoading = false;
    }
  }

  async function submitAnswer() {
    if (!active || isGuestSession || loading || editLoading) return;
    if (!currentAnswer.trim() || !currentSession) return;

    const session = currentSession;
    const lastQuestion = session.questions[session.questions.length - 1];
    if (!lastQuestion) return;
    const answer = currentAnswer;

    loading = true;
    error = '';
    startLoadingMessages();

    try {
      const response = await apiFetch('/api/persona/generator/answer', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sessionId: session.sessionId,
          questionId: lastQuestion.id,
          answer,
        }),
      });
      const data = await readJson(response);
      if (!active) return;
      if (!response.ok) {
        throw new Error(data.error || `Failed to submit answer (${response.status})`);
      }
      if (currentSession !== session) return;

      const recordedAnswer: Answer = {
        questionId: lastQuestion.id,
        content: answer,
        capturedAt: new Date().toISOString(),
      };
      const existingIndex = session.answers.findIndex((entry) => entry.questionId === lastQuestion.id);
      session.answers = existingIndex >= 0
        ? session.answers.map((entry, idx) => idx === existingIndex ? recordedAnswer : entry)
        : [...session.answers, recordedAnswer];

      currentAnswer = '';

      if (data.progress && typeof data.progress === 'object') {
        session.categoryCoverage = data.progress;
      }

      if (data.isComplete) {
        session.status = 'completed';
        currentSession = session;
        await finalizeSession(true);
      } else if (data.nextQuestion) {
        if (!session.questions.some((question) => question.id === data.nextQuestion.id)) {
          session.questions = [...session.questions, data.nextQuestion];
        }
        currentSession = session;
      }

      await tick();
      if (active && messagesContainer) messagesContainer.scrollTop = messagesContainer.scrollHeight;
    } catch (err: any) {
      if (active) error = err.message;
    } finally {
      stopLoadingMessages();
      if (active) loading = false;
    }
  }

  async function finalizeSession(fromSubmit = false) {
    if (!active || isGuestSession) return;
    if (!fromSubmit && loading) return;
    if (!currentSession) return;

    const session = currentSession;
    loading = true;
    error = '';

    try {
      const response = await apiFetch('/api/persona/generator/finalize', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sessionId: session.sessionId,
          strategy: 'merge',
          copyToTraining,
        }),
      });
      const data = await readJson(response);
      if (!active) return;
      if (!response.ok) {
        throw new Error(data.error || `Failed to finalize session (${response.status})`);
      }
      if (currentSession !== session) return;

      reviewData = data;
      showReviewDialog = true;
      session.status = 'finalized';
      currentSession = session;
    } catch (err: any) {
      if (active) error = err.message;
    } finally {
      if (active && !fromSubmit) loading = false;
    }
  }

  async function handleApply(strategy: 'replace' | 'merge' | 'append') {
    if (!active || isGuestSession || loading) return;
    if (!currentSession) return;

    const session = currentSession;
    loading = true;
    error = '';
    try {
      const response = await apiFetch('/api/persona/generator/apply', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sessionId: session.sessionId,
          strategy,
        }),
      });
      const data = await readJson(response);
      if (!active) return;
      if (!response.ok) {
        throw new Error(data.error || `Failed to apply persona (${response.status})`);
      }

      localStorage.removeItem('persona-generator-session');
      if (currentSession === session) {
        session.status = 'applied';
        currentSession = session;
        showReviewDialog = false;
        reviewData = null;
      }
      if (active) await loadSessionHistory();
    } catch (err: any) {
      if (active) error = 'Failed to apply persona: ' + err.message;
    } finally {
      if (active) loading = false;
    }
  }

  function handleDiscard() {
    showReviewDialog = false;
    reviewData = null;
    editingAnswerId = null;
    editedAnswerText = '';
    localStorage.removeItem('persona-generator-session');
    currentSession = null;
    if (active && !isGuestSession) void loadSessionHistory();
  }

  async function discardSession() {
    if (!active || isGuestSession || loading) return;
    if (!currentSession) return;
    if (!confirm('Are you sure you want to discard this interview session?')) return;

    const session = currentSession;
    loading = true;
    error = '';
    try {
      const response = await apiFetch('/api/persona/generator/discard', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: session.sessionId }),
      });
      const data = await readJson(response);
      if (!active) return;
      if (!response.ok) throw new Error(data.error || `Failed to discard session (${response.status})`);
      localStorage.removeItem('persona-generator-session');
      if (currentSession === session) {
        currentSession = null;
        reviewData = null;
        showReviewDialog = false;
        editingAnswerId = null;
        editedAnswerText = '';
      }
      if (active) await loadSessionHistory();
    } catch (err) {
      if (active) error = (err as Error).message;
    } finally {
      if (active) loading = false;
    }
  }

  function pauseSession() {
    currentSession = null;
    reviewData = null;
    showReviewDialog = false;
    editingAnswerId = null;
    editedAnswerText = '';
    if (active && !isGuestSession) void loadSessionHistory();
  }

  function getCategoryColor(percentage: number): string {
    if (percentage >= 80) return '#10b981';
    if (percentage >= 60) return '#f59e0b';
    return '#6b7280';
  }

  async function handleQuickNotes() {
    if (!active || isGuestSession || quickNotesLoading) return;
    if (!quickNotesText.trim()) {
      quickNotesError = 'Please enter some notes or observations';
      return;
    }

    quickNotesLoading = true;
    quickNotesError = '';
    quickNotesSuccess = '';

    try {
      const response = await apiFetch('/api/persona/generator/add-notes', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ notes: quickNotesText }),
      });
      const data = await readJson(response);
      if (!active) return;
      if (!response.ok) {
        throw new Error(data.error || `Failed to add notes (${response.status})`);
      }

      quickNotesSuccess = 'Notes processed and merged with your persona!';
      quickNotesText = '';
    } catch (err: any) {
      if (active) quickNotesError = err.message;
    } finally {
      if (active) quickNotesLoading = false;
    }
  }

  async function handlePurgeSessions() {
    if (!active || isGuestSession || !ownerAccess || ownerActionLoading) return;
    ownerActionLoading = true;
    ownerActionError = '';

    try {
      const response = await apiFetch('/api/persona/generator/purge-sessions', {
        method: 'POST',
      });
      const data = await readJson(response);
      if (!active) return;
      if (!response.ok) {
        throw new Error(data.error || `Failed to purge sessions (${response.status})`);
      }

      showPurgeConfirm = false;
      showResumeNotification = false;
      resumableSessionId = '';
      localStorage.removeItem('persona-generator-session');
      if (active) await loadSessionHistory();
      alert(`Successfully purged ${data.deletedCount ?? 0} session(s)`);
    } catch (err: any) {
      if (active) ownerActionError = err.message;
    } finally {
      if (active) ownerActionLoading = false;
    }
  }

  async function handleResetPersona() {
    if (!active || isGuestSession || !ownerAccess || ownerActionLoading) return;
    if (resetConfirmText !== 'RESET') {
      ownerActionError = 'Please type "RESET" to confirm';
      return;
    }

    ownerActionLoading = true;
    ownerActionError = '';

    try {
      const response = await apiFetch('/api/persona/generator/reset-persona', {
        method: 'POST',
      });
      const data = await readJson(response);
      if (!active) return;
      if (!response.ok) {
        throw new Error(data.error || `Failed to reset persona (${response.status})`);
      }

      showResetConfirm = false;
      resetConfirmText = '';
      const backupRef = data.backupFile || data.backupFilename || data.backupPath;
      alert(backupRef
        ? `Persona file reset successfully. Backup saved: ${backupRef}`
        : (data.message || 'Persona file reset successfully. A backup was created.'));
    } catch (err: any) {
      if (active) ownerActionError = err.message;
    } finally {
      if (active) ownerActionLoading = false;
    }
  }
</script>

<div class="h-full flex flex-col p-6 text-gray-200">
  <div class="mb-6">
    {#if onBack}
      <button class="btn-secondary mb-4" on:click={onBack}>← Back to options</button>
    {/if}
    <h2 class="m-0 mb-2 text-gray-50">Persona Generator</h2>
    <p class="m-0 text-gray-400 text-sm">
      Interactive personality interview to build your digital persona
    </p>
  </div>

  {#if error}
    <div class="bg-red-900 border border-red-800 p-4 rounded-md mb-4">
      <strong>Error:</strong> {error}
    </div>
  {/if}

  {#if isGuestSession}
    <div class="bg-amber-900/40 border border-amber-600/50 rounded-lg p-6 text-amber-200 text-sm" role="status">
      Guest sessions are read-only. Persona Generator cannot create sessions or modify persona data.
    </div>
  {:else}
  {#if showResumeNotification && !currentSession}
    <div class="bg-blue-900 border border-blue-500 rounded-lg p-6 mb-6 flex flex-col gap-4">
      <div class="flex items-start gap-4">
        <span class="text-3xl leading-none">💭</span>
        <div class="flex-1">
          <strong class="block mb-2 text-gray-50">You have an unfinished interview</strong>
          <p class="m-0 text-gray-200">Would you like to continue where you left off?</p>
        </div>
      </div>
      <div class="flex gap-3">
        <button class="btn-primary" disabled={loading} on:click={() => {
          void resumeSession(resumableSessionId);
          showResumeNotification = false;
        }}>
          Resume Interview
        </button>
        <button class="btn-secondary" disabled={loading} on:click={() => {
          localStorage.removeItem('persona-generator-session');
          showResumeNotification = false;
        }}>
          Start Fresh
        </button>
      </div>
    </div>
  {/if}

  {#if !currentSession}
    <div class="flex flex-col gap-6">
      <div>
        <h3 class="m-0 mb-4 text-gray-50">Welcome to the Persona Generator</h3>
        <p class="m-0 mb-4 leading-relaxed">
          This guided interview uses motivational interviewing techniques to understand
          your authentic personality, values, goals, and communication style.
        </p>
        <ul class="m-0 pl-6 leading-loose">
          <li>7-15 thoughtful questions adapted to your answers</li>
          <li>Tracks coverage across 5 personality categories</li>
          <li>Generates structured persona data from your responses</li>
          <li>Review and customize before applying changes</li>
          <li><strong>New sessions merge with existing persona</strong> - more data improves accuracy</li>
        </ul>
      </div>

      <!-- Quick Add Notes Section -->
      <div class="bg-gray-800 border-2 border-blue-500 rounded-lg p-6 mt-6">
        <div>
          <h4 class="m-0 mb-2 text-blue-400 text-base">📝 Quick Add Notes</h4>
          <p class="m-0 mb-4 text-gray-400 text-sm leading-relaxed">
            Add observations, thoughts, or details about yourself. The system will extract personality traits and merge them with your existing persona.
          </p>
        </div>

        {#if !showQuickNotes}
          <button class="btn-secondary" on:click={() => { showQuickNotes = true; quickNotesSuccess = ''; }}>
            Add Notes to Persona
          </button>
        {:else}
          <div class="mt-4">
            <textarea
              bind:value={quickNotesText}
              placeholder="Example: I've realized I'm more introverted than I thought. I prefer deep one-on-one conversations over group settings. I value authenticity and directness in communication..."
              rows="5"
              disabled={quickNotesLoading}
              class="w-full bg-gray-900 border border-gray-700 rounded-md p-3 text-gray-200 text-sm resize-y mb-3 min-h-[120px] focus:outline-none focus:border-blue-500 placeholder:text-gray-500"
            ></textarea>

            {#if quickNotesError}
              <div class="p-3 bg-red-900 border border-red-800 rounded-md text-red-200 text-sm mb-3">{quickNotesError}</div>
            {/if}

            {#if quickNotesSuccess}
              <div class="p-3 bg-emerald-900 border border-emerald-700 rounded-md text-emerald-200 text-sm mb-3">{quickNotesSuccess}</div>
            {/if}

            <div class="flex gap-3 justify-end">
              <button
                class="btn-secondary"
                on:click={() => {
                  showQuickNotes = false;
                  quickNotesText = '';
                  quickNotesError = '';
                  quickNotesSuccess = '';
                }}
                disabled={quickNotesLoading}
              >
                Cancel
              </button>
              <button
                class="btn-primary"
                on:click={handleQuickNotes}
                disabled={quickNotesLoading || !quickNotesText.trim()}
              >
                {quickNotesLoading ? 'Processing...' : 'Add to Persona'}
              </button>
            </div>
          </div>
        {/if}
      </div>

      <div class="flex gap-4 flex-wrap">
        <button class="btn-primary" on:click={startNewSession} disabled={loading}>
          {loading ? 'Starting...' : 'Start New Interview'}
        </button>

        {#if sessions.length > 0}
          <button class="btn-secondary" on:click={() => (showHistory = !showHistory)}>
            {showHistory ? 'Hide' : 'Show'} Session History ({sessions.length})
          </button>
        {/if}
      </div>

      {#if showHistory && sessions.length > 0}
        <div class="bg-gray-800 rounded-lg p-6">
          <h4 class="m-0 mb-4 text-gray-50">Previous Sessions</h4>
          <div class="flex flex-col gap-3">
            {#each sessions as session}
              <div class="bg-gray-900 p-4 rounded-md flex flex-col gap-2">
                <div class="flex justify-between items-center">
                  <span class="font-mono text-gray-400 text-sm">{session.sessionId.slice(0, 8)}...</span>
                  <span class="px-3 py-1 rounded-full text-xs font-semibold
                    {session.status === 'active' ? 'bg-emerald-900 text-emerald-300' : ''}
                    {session.status === 'completed' ? 'bg-blue-900 text-blue-300' : ''}
                    {session.status === 'finalized' ? 'bg-amber-900 text-amber-200' : ''}
                    {session.status === 'applied' ? 'bg-green-900 text-green-300' : ''}
                    {session.status === 'aborted' ? 'bg-gray-700 text-gray-400' : ''}
                  ">{session.status}</span>
                </div>
                <div class="flex gap-4 text-sm text-gray-400">
                  <span>{session.questionCount} questions</span>
                  <span>{session.answerCount} answers</span>
                  <span>{new Date(session.createdAt).toLocaleDateString()}</span>
                </div>
                {#if session.status === 'active'}
                  <button class="btn-primary btn-sm" disabled={loading} on:click={() => resumeSession(session.sessionId)}>
                    Resume
                  </button>
                {:else if session.status === 'completed'}
                  <button class="btn-primary btn-sm" disabled={loading} on:click={() => reviewSession(session.sessionId)}>
                    Edit Session
                  </button>
                {:else if session.status === 'finalized' || session.status === 'applied'}
                  <button class="btn-secondary btn-sm" disabled={loading} on:click={() => reviewSession(session.sessionId)}>
                    View
                  </button>
                {/if}
              </div>
            {/each}
          </div>
        </div>
      {/if}

      <!-- Owner Section -->
      {#if ownerAccess}
        <div class="bg-gray-800 border-2 border-red-900 rounded-lg p-6 mt-6">
          <h4 class="m-0 mb-3 text-red-300 text-base">⚠️ Owner Actions</h4>
          <p class="m-0 mb-4 text-red-300 text-sm">
            These actions are irreversible. Use with caution.
          </p>
          <div class="flex gap-3 flex-wrap">
            <button class="btn-danger" on:click={() => showPurgeConfirm = true}>
              Purge All Sessions
            </button>
            <button class="btn-danger" on:click={() => showResetConfirm = true}>
              Reset Persona File
            </button>
          </div>
        </div>
      {/if}
    </div>
  {:else}
    {@const lastQuestion = currentSession?.questions?.[currentSession.questions.length - 1]}
    {@const hasPendingQuestion = Boolean(lastQuestion && !(currentSession?.answers || []).some((entry) => entry.questionId === lastQuestion.id))}
    <div class="flex flex-col gap-4 flex-1 min-h-0">
      <!-- Compact Progress Meter -->
      <div class="bg-gray-800 rounded-lg px-4 py-3 shrink-0">
        <div class="flex items-center gap-4 flex-wrap">
          <span class="text-sm text-gray-400 font-semibold">Progress:</span>
          {#each Object.entries(currentSession?.categoryCoverage || {}) as [category, percentage]}
            <div class="flex items-center gap-2 bg-gray-700 px-3 py-1.5 rounded-full text-sm">
              <span class="text-gray-400 uppercase font-semibold tracking-wide">{category.charAt(0).toUpperCase() + category.slice(1, 4)}</span>
              <span class="font-bold tabular-nums" style="color: {getCategoryColor(percentage)}">{percentage}%</span>
            </div>
          {/each}
        </div>
      </div>

      <!-- Conversation -->
      <div class="flex-1 overflow-y-auto bg-gray-800 rounded-lg p-4 flex flex-col gap-4 min-h-0" bind:this={messagesContainer}>
        {#each currentSession?.questions || [] as question (question.id)}
          {@const answer = (currentSession?.answers || []).find((entry) => entry.questionId === question.id)}
          <div class="flex justify-start">
            <div class="max-w-[75%] p-4 rounded-lg leading-relaxed bg-gray-700">
              <strong class="block mb-2 text-gray-50">Psychotherapist:</strong>
              <p class="m-0 text-gray-200">{question.prompt}</p>
              <span class="block mt-2 text-xs text-gray-400 italic">{question.category}</span>
            </div>
          </div>

          {#if answer}
            {@const answerTimestamp = getAnswerTimestamp(answer)}
            <div class="flex justify-end">
              <div class="max-w-[75%] p-4 rounded-lg leading-relaxed bg-blue-900">
                <strong class="block mb-2 text-gray-50">You:</strong>
                {#if editingAnswerId === question.id}
                  <textarea
                    class="w-full mt-2 bg-gray-900 border border-gray-600 text-gray-50 rounded-md p-3 font-inherit resize-y"
                    bind:value={editedAnswerText}
                    rows="4"
                    disabled={editLoading || loading}
                  ></textarea>
                  <div class="flex gap-3 mt-3">
                    <button
                      class="btn-primary"
                      on:click={() => saveEditedAnswer(question.id)}
                      disabled={editLoading || loading}
                    >
                      {editLoading ? 'Saving...' : 'Save Changes'}
                    </button>
                    <button class="btn-secondary" on:click={cancelEditAnswer} disabled={editLoading || loading}>
                      Cancel
                    </button>
                  </div>
                {:else}
                  <p class="m-0 text-gray-200">{answer.content}</p>
                  <div class="mt-3 flex justify-between items-center gap-2 flex-wrap">
                    {#if answer.editedAt}
                      <span class="text-xs text-gray-400 italic">
                        Edited {new Date(answer.editedAt).toLocaleString()}
                      </span>
                    {:else if answerTimestamp}
                      <span class="text-xs text-gray-400 italic">
                        Answered {new Date(answerTimestamp).toLocaleString()}
                      </span>
                    {/if}
                    {#if currentSession.status === 'active' || currentSession.status === 'completed'}
                    <button
                      class="bg-transparent border-none text-blue-300 p-0 text-sm underline cursor-pointer hover:text-blue-200 disabled:opacity-50 disabled:cursor-not-allowed"
                      disabled={loading || editLoading}
                      on:click={() => startEditAnswer(question.id, answer.content)}
                    >
                      Edit Response
                    </button>
                    {/if}
                  </div>
                {/if}
              </div>
            </div>
          {/if}
        {/each}

        {#if loading}
          <div class="flex justify-start">
            <div class="flex items-center gap-4 p-6 bg-gray-700 rounded-lg">
              <div class="text-3xl animate-pulse">🤔</div>
              <em class="flex-1 text-sm italic text-gray-400 leading-relaxed">{THINKING_MESSAGES[loadingMessageIndex]}</em>
            </div>
          </div>
        {/if}
      </div>

      <!-- Input Area -->
      {#if currentSession?.status === 'active' && hasPendingQuestion}
        <div class="bg-gray-800 rounded-lg p-4 shrink-0">
          <textarea
            bind:value={currentAnswer}
            placeholder="Type your answer here..."
            rows="4"
            disabled={loading || editLoading}
            on:keydown={(e) => {
              if (e.key === 'Enter' && e.ctrlKey) {
                submitAnswer();
              }
            }}
            class="w-full bg-gray-900 border border-gray-700 rounded-md p-3 text-gray-200 text-sm resize-y mb-3 focus:outline-none focus:border-blue-500 placeholder:text-gray-500"
          ></textarea>
          <div class="flex gap-3">
            <button class="btn-primary" on:click={submitAnswer} disabled={loading || editLoading || !currentAnswer.trim()}>
              {loading ? 'Submitting...' : 'Submit Answer'}
            </button>
            <button class="btn-secondary" on:click={pauseSession} disabled={loading}>
              Pause
            </button>
            <button class="btn-danger" on:click={discardSession} disabled={loading}>
              Discard
            </button>
          </div>
          <p class="mt-2 text-xs text-gray-500">Press Ctrl+Enter to submit</p>
        </div>
      {/if}

      {#if currentSession?.status === 'completed'}
        <div class="bg-gray-800 rounded-lg p-8 text-center">
          <h3 class="m-0 mb-2 text-gray-50">Interview Complete!</h3>
          {#if loading}
            <p class="m-0 text-gray-400">Finalizing your persona data...</p>
          {:else}
            <p class="m-0 text-gray-400">You can finalize again if the previous attempt failed.</p>
            <button class="btn-primary mt-4" on:click={retryFinalize}>
              Retry Finalize
            </button>
          {/if}
        </div>
      {/if}

      {#if currentSession?.status === 'applied'}
        <div class="bg-gray-800 rounded-lg p-8 text-center">
          <h3 class="m-0 mb-2 text-emerald-500">✓ Persona Applied Successfully</h3>
          <p class="m-0 text-gray-400">Your personality profile has been updated.</p>
          {#if onComplete}
            <button class="btn-primary mt-4" on:click={onComplete}>Continue →</button>
          {:else}
            <button class="btn-secondary mt-4" on:click={pauseSession}>Back to Generator</button>
          {/if}
        </div>
      {/if}
    </div>
  {/if}
  {/if}
</div>

{#if !isGuestSession && showReviewDialog && reviewData}
  <ReviewApplyDialog
    {reviewData}
    pending={loading}
    {error}
    onReload={() => { if (currentSession) void resumeSession(currentSession.sessionId); }}
    onApply={handleApply}
    onDiscard={handleDiscard}
  />
{/if}

<!-- Purge Confirmation Modal -->
{#if ownerAccess && showPurgeConfirm}
  <div class="fixed inset-0 bg-black/75 flex items-center justify-center z-[10000] p-4">
    <div class="bg-gray-800 border border-gray-700 rounded-lg max-w-[500px] w-full p-8 shadow-2xl" role="dialog" aria-modal="true" tabindex="-1">
      <h3 class="m-0 mb-4 text-red-300">⚠️ Purge All Sessions</h3>
      <p class="m-0 mb-4 text-gray-200 leading-relaxed">
        This will permanently delete <strong class="text-gray-50">all interview sessions</strong> ({sessions.length} total)
        from your profile directory.
      </p>
      <p class="m-0 mb-6 p-3 bg-red-900 border border-red-800 rounded-md text-red-200 text-sm leading-relaxed">
        This action cannot be undone. Session transcripts will be lost forever.
      </p>

      {#if ownerActionError}
        <div class="m-0 mb-4 p-3 bg-red-900 border border-red-800 rounded-md text-red-200 text-sm">{ownerActionError}</div>
      {/if}

      <div class="flex gap-3 justify-end">
        <button class="btn-secondary" on:click={() => { showPurgeConfirm = false; ownerActionError = ''; }} disabled={ownerActionLoading}>
          Cancel
        </button>
        <button class="btn-danger" on:click={handlePurgeSessions} disabled={ownerActionLoading}>
          {ownerActionLoading ? 'Purging...' : 'Purge All Sessions'}
        </button>
      </div>
    </div>
  </div>
{/if}

<!-- Reset Persona Confirmation Modal -->
{#if ownerAccess && showResetConfirm}
  <div class="fixed inset-0 bg-black/75 flex items-center justify-center z-[10000] p-4">
    <div class="bg-gray-800 border border-gray-700 rounded-lg max-w-[500px] w-full p-8 shadow-2xl" role="dialog" aria-modal="true" tabindex="-1">
      <h3 class="m-0 mb-4 text-red-300">⚠️ Reset Persona File</h3>
      <p class="m-0 mb-4 text-gray-200 leading-relaxed">
        This will reset your <code class="bg-gray-900 px-1.5 py-0.5 rounded text-gray-50 font-mono text-sm">persona/core.json</code> file to default settings.
      </p>
      <p class="m-0 mb-6 p-3 bg-red-900 border border-red-800 rounded-md text-red-200 text-sm leading-relaxed">
        All personality traits, values, goals, and preferences will be lost.
        A backup will be created before resetting.
      </p>

      <div class="mb-6">
        <label for="reset-confirm" class="block mb-2 text-gray-200 text-sm">Type <strong class="text-red-300 font-mono">RESET</strong> to confirm:</label>
        <input
          id="reset-confirm"
          type="text"
          bind:value={resetConfirmText}
          placeholder="RESET"
          disabled={ownerActionLoading}
          class="w-full p-3 bg-gray-900 border border-gray-700 rounded-md text-gray-200 font-mono focus:outline-none focus:border-red-900"
        />
      </div>

      {#if ownerActionError}
        <div class="m-0 mb-4 p-3 bg-red-900 border border-red-800 rounded-md text-red-200 text-sm">{ownerActionError}</div>
      {/if}

      <div class="flex gap-3 justify-end">
        <button class="btn-secondary" on:click={() => { showResetConfirm = false; resetConfirmText = ''; ownerActionError = ''; }} disabled={ownerActionLoading}>
          Cancel
        </button>
        <button class="btn-danger" on:click={handleResetPersona} disabled={ownerActionLoading || resetConfirmText !== 'RESET'}>
          {ownerActionLoading ? 'Resetting...' : 'Reset Persona'}
        </button>
      </div>
    </div>
  </div>
{/if}

<style>
  @keyframes pulse {
    0%, 100% { transform: scale(1); }
    50% { transform: scale(1.1); }
  }
  .animate-pulse {
    animation: pulse 2s ease-in-out infinite;
  }
</style>
