<script lang="ts">
  import { apiUrl } from '../lib/client/api-config';
  import type {
    EnvironmentBridgeDiagnosticsSession,
    EnvironmentBridgeDiagnosticsSnapshot,
  } from '../lib/client/environment-bridge-diagnostics-types';

  export let diagnostics: EnvironmentBridgeDiagnosticsSnapshot;

  let selectedSessionId = '';
  let imageError = false;
  let audioError = false;
  let lastImageKey = '';
  let lastAudioKey = '';

  $: sessions = diagnostics?.sessions ?? [];
  $: if (!selectedSessionId || !sessions.some(item => item.sessionId === selectedSessionId)) {
    selectedSessionId = sessions[0]?.sessionId ?? '';
  }
  $: session = sessions.find(item => item.sessionId === selectedSessionId);

  $: imageKey = session?.latestImage?.available
    ? `${session.sessionId}:${session.latestImage.id}`
    : '';
  $: if (lastImageKey && imageKey !== lastImageKey) {
    imageError = false;
  }
  $: lastImageKey = imageKey;

  $: audioKey = session?.latestAudio?.available
    ? `${session.sessionId}:${session.latestAudio.utteranceId}`
    : '';
  $: if (lastAudioKey && audioKey !== lastAudioKey) {
    audioError = false;
  }
  $: lastAudioKey = audioKey;

  $: micPercent = session
    ? clampPercent(
        typeof session.microphoneLevel === 'number' && Number.isFinite(session.microphoneLevel)
          ? session.microphoneLevel * 100
          : 0,
      )
    : 0;
  $: audioDuration = formatDurationSeconds(session?.latestAudio?.durationMs);
  $: movementDuration = formatDurationSeconds(session?.movementPlan?.durationMs);
  $: movementFrameCount = session?.movementPlan
    && typeof session.movementPlan.frameCount === 'number'
    && Number.isFinite(session.movementPlan.frameCount)
    && session.movementPlan.frameCount > 0
    ? Math.round(session.movementPlan.frameCount)
    : 0;
  $: movementActiveFrame = session?.movementPlan
    ? Math.round(safeFiniteNonNegative(session.movementPlan.activeFrame))
    : 0;
  $: movementClampedActiveFrame = movementFrameCount > 0
    ? Math.min(movementFrameCount, movementActiveFrame)
    : movementActiveFrame;
  $: movementProgressPercent = movementFrameCount > 0
    ? clampPercent((movementActiveFrame / movementFrameCount) * 100)
    : 0;

  function safeFiniteNonNegative(value: unknown, fallback = 0): number {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback;
  }

  function clampPercent(value: unknown): number {
    if (typeof value !== 'number' || !Number.isFinite(value)) return 0;
    return Math.max(0, Math.min(100, Math.round(value)));
  }

  function formatBytes(value: unknown): string {
    const safe = safeFiniteNonNegative(value);
    if (safe < 1024) return `${Math.round(safe)} B`;
    if (safe < 1024 * 1024) return `${(safe / 1024).toFixed(1)} KiB`;
    return `${(safe / (1024 * 1024)).toFixed(2)} MiB`;
  }

  function formatRate(value: unknown): string {
    return `${formatBytes(value)}/s`;
  }

  function formatDurationSeconds(durationMs: unknown): string | null {
    if (typeof durationMs !== 'number' || !Number.isFinite(durationMs)) return null;
    return `${(Math.max(0, durationMs) / 1000).toFixed(1)} s`;
  }

  function formatTimestamp(value?: string): string {
    if (!value) return 'Never';
    const date = new Date(value);
    return Number.isFinite(date.getTime()) ? date.toLocaleTimeString() : value;
  }

  function formatRobotField(value: unknown, suffix = '', numeric = false): string {
    if (value === undefined || value === null) return '—';
    if (typeof value === 'boolean') return numeric ? '—' : value ? 'yes' : 'no';
    if (typeof value === 'number') return Number.isFinite(value) ? `${value}${suffix}` : '—';
    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (!trimmed) return '—';
      if (numeric) {
        const parsed = Number(trimmed);
        return Number.isFinite(parsed) ? `${parsed}${suffix}` : '—';
      }
      return `${trimmed}${suffix}`;
    }
    return '—';
  }

  function mediaUrl(
    item: EnvironmentBridgeDiagnosticsSession,
    kind: 'image' | 'audio',
    version: string,
  ): string {
    return apiUrl(`/api/environment-bridge/diagnostics/media?sessionId=${encodeURIComponent(item.sessionId)}&kind=${kind}&v=${encodeURIComponent(version)}`);
  }

  const robotFields: Array<{ key: string; label: string; suffix?: string; numeric?: boolean }> = [
    { key: 'state', label: 'Body state' },
    { key: 'vbat', label: 'Battery', suffix: ' V', numeric: true },
    { key: 'rssi', label: 'Wi-Fi RSSI', suffix: ' dBm', numeric: true },
    { key: 'heap', label: 'Free heap', suffix: ' B', numeric: true },
    { key: 'uptime', label: 'Uptime', suffix: ' s', numeric: true },
    { key: 'sd', label: 'SD card' },
    { key: 'wake_ready', label: 'Wake ready' },
    { key: 'wake_enabled', label: 'Wake enabled' },
    { key: 'cam_drops', label: 'Camera drops', numeric: true },
    { key: 'mic_drops', label: 'Mic drops', numeric: true },
    { key: 'spk_underruns', label: 'Speaker underruns', numeric: true },
  ];
</script>

<div class="space-y-3 rounded border border-cyan-200 bg-cyan-50/40 p-3 dark:border-cyan-900/70 dark:bg-cyan-950/10">
  <div class="flex items-start justify-between gap-3">
    <div>
      <div class="text-[0.68rem] font-semibold uppercase text-cyan-800 dark:text-cyan-300">Bridge Diagnostics</div>
      <div class="mt-1 text-xs text-gray-600 dark:text-gray-400">Live counters and bounded, in-memory media inspection. Nothing here starts continuous recording.</div>
    </div>
    {#if sessions.length > 1}
      <select
        bind:value={selectedSessionId}
        class="max-w-44 rounded border border-cyan-300 bg-white px-2 py-1 text-xs dark:border-cyan-800 dark:bg-gray-950"
        aria-label="Diagnostic robot session"
      >
        {#each sessions as item (item.sessionId)}
          <option value={item.sessionId}>{item.robotId || item.sessionId}</option>
        {/each}
      </select>
    {/if}
  </div>

  {#if !session}
    <div class="rounded border border-dashed border-cyan-300 px-3 py-4 text-xs text-gray-500 dark:border-cyan-800 dark:text-gray-400">
      Waiting for diagnostic telemetry from a connected environment adapter.
    </div>
  {:else}
    <div class="flex flex-wrap items-center gap-x-3 gap-y-1 text-[0.68rem] text-gray-600 dark:text-gray-400">
      <span class="font-mono text-gray-800 dark:text-gray-200">{session.robotId || session.sessionId}</span>
      <span>session {session.sessionId}</span>
      <span>updated {formatTimestamp(session.updatedAt)}</span>
    </div>

    <div class="grid grid-cols-2 gap-2 text-xs">
      <div class="rounded bg-white p-2 dark:bg-gray-950">
        <div class="text-[0.62rem] uppercase text-gray-500">Inbound</div>
        <div class="mt-0.5 font-mono font-semibold">{formatRate(session.transport.inboundBytesPerSecond)}</div>
        <div class="mt-0.5 text-[0.62rem] text-gray-500">{formatBytes(session.transport.inboundBytes)} / {Math.round(safeFiniteNonNegative(session.transport.inboundMessages))} messages</div>
      </div>
      <div class="rounded bg-white p-2 dark:bg-gray-950">
        <div class="text-[0.62rem] uppercase text-gray-500">Outbound</div>
        <div class="mt-0.5 font-mono font-semibold">{formatRate(session.transport.outboundBytesPerSecond)}</div>
        <div class="mt-0.5 text-[0.62rem] text-gray-500">{formatBytes(session.transport.outboundBytes)} / {Math.round(safeFiniteNonNegative(session.transport.outboundMessages))} messages</div>
      </div>
      <div class="rounded bg-white p-2 dark:bg-gray-950">
        <div class="text-[0.62rem] uppercase text-gray-500">Camera</div>
        <div class="mt-0.5 font-mono font-semibold">{Math.round(safeFiniteNonNegative(session.media.imageFrames))} frames</div>
        <div class="mt-0.5 text-[0.62rem] text-gray-500">{formatBytes(session.media.imageBytes)}</div>
      </div>
      <div class="rounded bg-white p-2 dark:bg-gray-950">
        <div class="text-[0.62rem] uppercase text-gray-500">Microphone</div>
        <div class="mt-0.5 font-mono font-semibold">{Math.round(safeFiniteNonNegative(session.media.audioUtterances))} utterances</div>
        <div class="mt-0.5 text-[0.62rem] text-gray-500">{formatBytes(session.media.audioBytes)} / queue {Math.round(safeFiniteNonNegative(session.pendingAudioUtterances))}</div>
      </div>
    </div>

    <section class="space-y-2">
      <div class="flex items-center justify-between text-[0.68rem] font-semibold uppercase text-gray-500">
        <span>Microphone monitor</span>
        <span>{micPercent}%</span>
      </div>
      <div class="h-3 overflow-hidden rounded-full bg-gray-200 dark:bg-gray-800" role="meter" aria-label="Robot microphone level" aria-valuemin="0" aria-valuemax="100" aria-valuenow={micPercent}>
        <div class="h-full rounded-full bg-cyan-500 transition-[width] duration-100" style={`width:${micPercent}%`}></div>
      </div>
      <div class="flex flex-wrap gap-2 text-[0.68rem] text-gray-600 dark:text-gray-400">
        <span>STT: {session.lastTranscriptionStatus || 'idle'}</span>
        {#if audioDuration}
          <span>{audioDuration}</span>
        {/if}
        {#if session.latestAudio?.wakeTriggered}<span>wake-triggered</span>{/if}
        {#if session.latestAudio?.truncated}<span class="text-amber-700 dark:text-amber-300">truncated</span>{/if}
      </div>
      {#if session.latestAudio?.available}
        {#key session.latestAudio.utteranceId}
          <audio
            class="h-9 w-full"
            controls
            preload="none"
            src={mediaUrl(session, 'audio', session.latestAudio.utteranceId)}
            on:loadedmetadata={() => { audioError = false; }}
            on:error={() => { audioError = true; }}
          >
            <track kind="captions" />
          </audio>
        {/key}
        {#if audioError}
          <div class="rounded border border-amber-300 bg-amber-50 px-2 py-1.5 text-xs text-amber-800 dark:border-amber-800 dark:bg-amber-950/30 dark:text-amber-200" role="status">
            Latest diagnostic audio could not be loaded (media unavailable or session locked).
          </div>
        {/if}
        <div class="text-[0.62rem] text-gray-500">Playback is manual and contains only the latest VAD-bounded utterance held in memory.</div>
      {:else}
        <div class="rounded bg-white px-2 py-2 text-xs text-gray-500 dark:bg-gray-950 dark:text-gray-400">No microphone utterance has reached the bridge yet.</div>
      {/if}
      {#if session.lastTranscript}
        <div class="rounded bg-white px-2 py-2 text-xs dark:bg-gray-950">
          <span class="text-[0.62rem] font-semibold uppercase text-gray-500">Last transcript</span>
          <div class="mt-1 break-words">{session.lastTranscript}</div>
        </div>
      {/if}
    </section>

    <section class="space-y-2">
      <div class="text-[0.68rem] font-semibold uppercase text-gray-500">Freestyle movement</div>
      <div class="grid grid-cols-3 gap-2 text-xs">
        <div class="rounded bg-white p-2 dark:bg-gray-950">
          <div class="text-[0.62rem] uppercase text-gray-500">Body support</div>
          <div class="mt-0.5 font-mono font-semibold">{session.freestyleMovement ? (session.freestyleMovement.supported ? 'supported' : 'unsupported') : 'unknown'}</div>
        </div>
        <div class="rounded bg-white p-2 dark:bg-gray-950">
          <div class="text-[0.62rem] uppercase text-gray-500">Owner policy</div>
          <div class="mt-0.5 font-mono font-semibold">{session.freestyleMovement ? (session.freestyleMovement.enabled ? 'enabled' : 'disabled') : 'unknown'}</div>
        </div>
        <div class="rounded bg-white p-2 dark:bg-gray-950">
          <div class="text-[0.62rem] uppercase text-gray-500">Route</div>
          <div class="mt-0.5 font-mono font-semibold">{session.freestyleMovement ? (session.freestyleMovement.available ? 'available' : 'closed') : 'unknown'}</div>
        </div>
      </div>
      {#if session.movementPlan}
        <div class="rounded bg-white p-2 text-xs dark:bg-gray-950">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <span class="font-mono font-semibold">{session.movementPlan.actionId || 'unidentified plan'}</span>
            <span class="rounded bg-cyan-100 px-1.5 py-0.5 font-mono text-cyan-900 dark:bg-cyan-950 dark:text-cyan-200">{session.movementPlan.status}</span>
          </div>
          <div class="mt-2 grid grid-cols-3 gap-2 text-[0.68rem] text-gray-600 dark:text-gray-400">
            <span>frame {movementActiveFrame}/{movementFrameCount}</span>
            <span>{movementDuration ?? 'duration —'}</span>
            <span>{typeof session.movementPlan.sequence === 'number' && Number.isFinite(session.movementPlan.sequence) ? `seq ${Math.round(safeFiniteNonNegative(session.movementPlan.sequence))}` : 'seq —'}</span>
          </div>
          {#if movementFrameCount > 0}
            <div class="mt-2 h-2 overflow-hidden rounded-full bg-gray-200 dark:bg-gray-800" role="progressbar" aria-label="Generated movement frame progress" aria-valuemin="0" aria-valuemax={movementFrameCount} aria-valuenow={movementClampedActiveFrame}>
              <div class="h-full rounded-full bg-violet-500 transition-[width] duration-150" style={`width:${movementProgressPercent}%`}></div>
            </div>
          {/if}
          {#if session.movementPlan.message}<div class="mt-1 text-[0.68rem] text-gray-500">{session.movementPlan.message}</div>{/if}
        </div>
      {:else}
        <div class="rounded bg-white px-2 py-2 text-xs text-gray-500 dark:bg-gray-950 dark:text-gray-400">No generated movement has been dispatched in this session.</div>
      {/if}
      <div class="text-[0.62rem] text-gray-500">Frame progress is commanded progress reported by the adapter, not measured joint feedback.</div>
    </section>

    <section class="space-y-2">
      <div class="flex items-center justify-between text-[0.68rem] font-semibold uppercase text-gray-500">
        <span>Camera / frame feed</span>
        <span>{session.latestImage ? formatBytes(session.latestImage.bytes) : 'No frame'}</span>
      </div>
      {#if session.latestImage?.available}
        {#if imageError}
          <div class="rounded border border-amber-300 bg-amber-50 px-2 py-3 text-center text-xs text-amber-800 dark:border-amber-800 dark:bg-amber-950/30 dark:text-amber-200" role="status">
            <div>Latest diagnostic frame could not be loaded (media unavailable or session locked).</div>
            <button
              type="button"
              class="mt-2 rounded border border-amber-400 px-2 py-0.5 text-[0.68rem] font-semibold hover:bg-amber-100 dark:border-amber-700 dark:hover:bg-amber-900/40"
              on:click={() => { imageError = false; }}
            >
              Retry frame
            </button>
          </div>
        {:else}
          {#key session.latestImage.id}
            <img
              class="max-h-64 w-full rounded border border-gray-200 bg-black object-contain dark:border-gray-800"
              src={mediaUrl(session, 'image', session.latestImage.id)}
              alt={`Latest diagnostic frame from ${session.robotId || session.sessionId}`}
              on:load={() => { imageError = false; }}
              on:error={() => { imageError = true; }}
            />
          {/key}
        {/if}
        <div class="flex justify-between gap-2 text-[0.62rem] text-gray-500">
          <span>{session.latestImage.mimeType}</span>
          <span>{formatTimestamp(session.latestImage.timestamp)}</span>
        </div>
      {:else}
        <div class="rounded bg-white px-2 py-4 text-center text-xs text-gray-500 dark:bg-gray-950 dark:text-gray-400">No still image has reached the bridge.</div>
      {/if}
      <div class="text-[0.62rem] text-gray-500">This updates whenever the robot sends a bounded still frame. Continuous video is not currently part of the Ainekio cognition transport.</div>
    </section>

    {#if session.robotStatus}
      <section>
        <div class="mb-2 text-[0.68rem] font-semibold uppercase text-gray-500">Robot status</div>
        <div class="grid grid-cols-2 gap-x-3 gap-y-1 text-xs">
          {#each robotFields as field (field.key)}
            <div class="flex items-center justify-between gap-2 border-b border-gray-200 py-1 dark:border-gray-800">
              <span class="text-gray-500">{field.label}</span>
              <span class="truncate font-mono">{formatRobotField(session.robotStatus[field.key], field.suffix, field.numeric)}</span>
            </div>
          {/each}
        </div>
      </section>
    {/if}

    <section>
      <div class="mb-1 flex items-center justify-between text-[0.68rem] font-semibold uppercase text-gray-500">
        <span>Recent transport events</span>
        <span>{session.recentEvents.length}</span>
      </div>
      {#if session.recentEvents.length === 0}
        <div class="rounded bg-white px-2 py-2 text-xs text-gray-500 dark:bg-gray-950">No media or action events recorded.</div>
      {:else}
        <div class="max-h-40 overflow-y-auto rounded bg-white px-2 dark:bg-gray-950">
          {#each session.recentEvents.slice().reverse() as event}
            <div class="grid grid-cols-[auto_minmax(0,1fr)_auto] gap-2 border-b border-gray-200 py-1.5 text-[0.65rem] last:border-0 dark:border-gray-800">
              <span class="text-gray-500">{formatTimestamp(event.timestamp)}</span>
              <span class="min-w-0 truncate"><span class="font-mono">{event.kind}</span>{event.status ? ` · ${event.status}` : ''}{event.message ? ` · ${event.message}` : ''}</span>
              <span class="text-gray-500">{typeof event.bytes === 'number' && Number.isFinite(event.bytes) && event.bytes > 0 ? formatBytes(event.bytes) : ''}</span>
            </div>
          {/each}
        </div>
      {/if}
    </section>
  {/if}
</div>
