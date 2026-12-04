<script context="module" lang="ts">
  export interface CameraDetectionBox {
    label: string;
    score: number;
    box: { x: number; y: number; width: number; height: number };
    trackId?: string;
    status?: 'candidate' | 'confirmed' | 'detected';
    identity?: {
      state: 'face_match' | 'tracked';
      name: string;
      similarity?: number;
    };
  }

  export interface CameraDepthOverlay {
    rows: number;
    columns: number;
    values: number[];
    valid: boolean[];
    clearanceM?: number;
    rangeMetres?: number;
    groundContact?: { x: number; y: number };
  }

  export interface CameraObservationItem {
    executionId: string;
    frameId: string;
    timestamp: string;
    mimeType?: string;
    detections?: CameraDetectionBox[];
    depth?: CameraDepthOverlay;
  }
</script>

<script lang="ts">
  import { apiUrl } from '../../../lib/client/api-config';

  const MAX_DEPTH_GRID_DIM = 64;

  export let observations: CameraObservationItem[] = [];

  let activeModalIndex: number | null = null;
  let showDetections = true;
  let showDepth = false;
  let failedFrames: Record<string, boolean> = {};

  function isFiniteNumber(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value);
  }

  function clampUnit(value: number): number {
    return Math.max(0, Math.min(1, value));
  }

  function clampedBox(det: CameraDetectionBox): { x: number; y: number; width: number; height: number } {
    const x = clampUnit(det.box.x);
    const y = clampUnit(det.box.y);
    const maxWidth = Math.round((1 - x) * 1e6) / 1e6;
    const maxHeight = Math.round((1 - y) * 1e6) / 1e6;
    return {
      x,
      y,
      width: Math.min(clampUnit(det.box.width), maxWidth),
      height: Math.min(clampUnit(det.box.height), maxHeight),
    };
  }

  function hasValidBox(det: CameraDetectionBox | null | undefined): boolean {
    return Boolean(
      det?.box
        && isFiniteNumber(det.box.x)
        && isFiniteNumber(det.box.y)
        && isFiniteNumber(det.box.width)
        && isFiniteNumber(det.box.height),
    );
  }

  function hasValidGroundContact(depth?: CameraDepthOverlay | null): boolean {
    return Boolean(
      depth?.groundContact
        && isFiniteNumber(depth.groundContact.x)
        && isFiniteNumber(depth.groundContact.y),
    );
  }

  function hasValidFrameIds(item: CameraObservationItem | null | undefined): boolean {
    return Boolean(
      item
        && typeof item.executionId === 'string'
        && item.executionId.trim()
        && typeof item.frameId === 'string'
        && item.frameId.trim(),
    );
  }

  function frameIdentity(item: CameraObservationItem): string {
    return `${typeof item.executionId === 'string' ? item.executionId.trim() : ''}:${typeof item.frameId === 'string' ? item.frameId.trim() : ''}`;
  }

  function markFrameFailed(item: CameraObservationItem) {
    const key = frameIdentity(item);
    if (!failedFrames[key]) {
      failedFrames = { ...failedFrames, [key]: true };
    }
  }

  function clearFrameFailed(item: CameraObservationItem) {
    const key = frameIdentity(item);
    if (failedFrames[key]) {
      const { [key]: _removed, ...rest } = failedFrames;
      failedFrames = rest;
    }
  }

  $: activeItem = activeModalIndex !== null ? observations[activeModalIndex] ?? null : null;
  $: activeUrl = activeItem ? frameUrl(activeItem) : null;
  $: activeFailed = !activeUrl || Boolean(activeItem && failedFrames[frameIdentity(activeItem)]);
  $: hasActiveDetections = Boolean(activeItem?.detections && activeItem.detections.length > 0);
  $: hasActiveDepthGrid = Boolean(
    activeItem?.depth
      && Number.isInteger(activeItem.depth.rows)
      && activeItem.depth.rows > 0
      && activeItem.depth.rows <= MAX_DEPTH_GRID_DIM
      && Number.isInteger(activeItem.depth.columns)
      && activeItem.depth.columns > 0
      && activeItem.depth.columns <= MAX_DEPTH_GRID_DIM
      && Array.isArray(activeItem.depth.values)
      && Array.isArray(activeItem.depth.valid)
      && activeItem.depth.values.length >= activeItem.depth.rows * activeItem.depth.columns,
  );
  $: hasActiveDepthOverlay = Boolean(
    hasActiveDepthGrid
      || hasValidGroundContact(activeItem?.depth)
      || isFiniteNumber(activeItem?.depth?.rangeMetres),
  );

  function frameUrl(item: CameraObservationItem): string | null {
    if (!hasValidFrameIds(item)) return null;
    return apiUrl(
      `/api/executions/${encodeURIComponent(item.executionId.trim())}/frames/${encodeURIComponent(item.frameId.trim())}`,
    );
  }

  function openModal(idx: number, event: MouseEvent | KeyboardEvent) {
    event.stopPropagation();
    activeModalIndex = idx;
    const item = observations[idx];
    showDetections = Boolean(item?.detections && item.detections.length > 0);
    showDepth = false;
  }

  function closeModal(event?: Event) {
    event?.stopPropagation();
    activeModalIndex = null;
  }

  function handleWindowKeydown(event: KeyboardEvent) {
    if (activeModalIndex !== null && event.key === 'Escape') {
      event.preventDefault();
      closeModal();
    }
  }

  function primaryBadge(item: CameraObservationItem): { text: string; tone: 'confirmed' | 'candidate' | 'detected' } | null {
    const dets = item.detections ?? [];
    if (!dets.length) return null;
    const confirmed = dets.find(d => d.status === 'confirmed');
    if (confirmed) {
      const name = confirmed.identity?.name ? `${confirmed.identity.name}` : confirmed.label;
      return { text: `Confirmed · ${name}`, tone: 'confirmed' };
    }
    const candidate = dets.find(d => d.status === 'candidate');
    if (candidate) {
      const scoreText = isFiniteNumber(candidate.score) ? ` (${Math.round(candidate.score * 100)}%)` : '';
      return { text: `Candidate · ${candidate.label}${scoreText}`, tone: 'candidate' };
    }
    const first = dets[0]!;
    const label = first.identity?.name ? `${first.identity.name}` : first.label;
    const scoreText = isFiniteNumber(first.score) ? ` (${Math.round(first.score * 100)}%)` : '';
    return {
      text: dets.length > 1 ? `${label} +${dets.length - 1}` : `${label}${scoreText}`,
      tone: 'detected',
    };
  }

  function detColor(status?: 'candidate' | 'confirmed' | 'detected'): string {
    if (status === 'confirmed') return '#22c55e';
    if (status === 'candidate') return '#f59e0b';
    return '#38bdf8';
  }

  function detCaption(det: CameraDetectionBox): string {
    const prefix = det.status === 'confirmed'
      ? 'Confirmed · '
      : det.status === 'candidate'
        ? 'Candidate · '
        : '';
    const who = det.identity?.name ? `${det.identity.name} (${det.label})` : det.label;
    const pct = isFiniteNumber(det.score) && det.score > 0 ? ` · ${Math.round(det.score * 100)}%` : '';
    return `${prefix}${who}${pct}`;
  }

  function depthCellColor(metres: number): string {
    if (!isFiniteNumber(metres)) return 'transparent';
    const clamped = Math.max(0.25, Math.min(3.0, metres));
    const t = (clamped - 0.25) / 2.75;
    const hue = Math.round(10 + t * 195);
    return `hsla(${hue}, 85%, 52%, 0.34)`;
  }

  function formatFrameTime(iso: string): string {
    if (typeof iso !== 'string') return '';
    const d = new Date(iso);
    return Number.isFinite(d.getTime()) ? d.toLocaleTimeString() : iso;
  }
</script>

<svelte:window on:keydown={handleWindowKeydown} />

{#if observations.length > 0}
  <div class="obs-strip" role="group" aria-label="Robot camera observations">
    {#each observations as item, idx (`${item.executionId ?? ''}:${item.frameId ?? ''}:${idx}`)}
      {@const badge = primaryBadge(item)}
      {@const url = frameUrl(item)}
      {@const frameFailed = !url || Boolean(failedFrames[frameIdentity(item)])}
      <button
        type="button"
        class="obs-thumb-btn"
        title="Open camera observation at full size"
        on:click={(e) => openModal(idx, e)}
      >
        <div class="obs-thumb-wrap">
          {#if url && !frameFailed}
            <img
              class="obs-thumb-img"
              src={url}
              alt={`Robot camera observation ${item.frameId || idx + 1}`}
              loading="lazy"
              on:load={() => clearFrameFailed(item)}
              on:error={() => markFrameFailed(item)}
            />
          {:else}
            <div class="obs-frame-fallback" role="status">
              {url ? 'Frame unavailable' : 'Missing frame reference'}
            </div>
          {/if}
          {#if url && !frameFailed && item.detections && item.detections.length > 0}
            <svg class="obs-overlay-svg" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
              {#each item.detections as det}
                {#if hasValidBox(det)}
                  {@const box = clampedBox(det)}
                  <rect
                    x={box.x * 100}
                    y={box.y * 100}
                    width={box.width * 100}
                    height={box.height * 100}
                    fill="none"
                    stroke={detColor(det.status)}
                    stroke-width="1.2"
                    vector-effect="non-scaling-stroke"
                  />
                {/if}
              {/each}
            </svg>
          {/if}
          <div class="obs-thumb-badges">
            {#if badge}
              <span class="obs-pill tone-{badge.tone}">{badge.text}</span>
            {/if}
            {#if isFiniteNumber(item.depth?.rangeMetres)}
              <span class="obs-pill tone-metric">{item.depth.rangeMetres.toFixed(2)} m</span>
            {:else if isFiniteNumber(item.depth?.clearanceM)}
              <span class="obs-pill tone-metric">{item.depth.clearanceM.toFixed(2)} m clear</span>
            {/if}
          </div>
        </div>
      </button>
    {/each}
  </div>
{/if}

{#if activeItem}
  <!-- svelte-ignore a11y_click_events_have_key_events -->
  <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
  <div
    class="obs-modal-backdrop"
    role="dialog"
    aria-modal="true"
    aria-label="Full-size robot camera observation"
    tabindex="-1"
    on:click={closeModal}
  >
    <!-- svelte-ignore a11y_click_events_have_key_events -->
    <!-- svelte-ignore a11y_no_static_element_interactions -->
    <div class="obs-modal-panel" on:click|stopPropagation>
      <div class="obs-modal-header">
        <div class="obs-modal-meta">
          <span class="font-semibold text-gray-100">Camera Observation</span>
          <span class="font-mono text-xs text-gray-400">{activeItem.frameId}</span>
          <span class="text-xs text-gray-400">{formatFrameTime(activeItem.timestamp)}</span>
        </div>
        <div class="obs-modal-controls">
          {#if hasActiveDetections}
            <button
              type="button"
              class="obs-toggle-btn"
              class:active={showDetections}
              on:click={() => (showDetections = !showDetections)}
            >
              Detections ({activeItem.detections?.length ?? 0})
            </button>
          {/if}
          {#if hasActiveDepthOverlay}
            <button
              type="button"
              class="obs-toggle-btn"
              class:active={showDepth}
              on:click={() => (showDepth = !showDepth)}
            >
              Depth Overlay
            </button>
          {/if}
          <button type="button" class="obs-close-btn" aria-label="Close full-size image" on:click={closeModal}>
            ✕
          </button>
        </div>
      </div>

      <div class="obs-stage">
        <div class="obs-figure">
          {#if activeUrl && !activeFailed}
            <img
              class="obs-full-img"
              src={activeUrl}
              alt={`Full-size camera frame ${activeItem.frameId}`}
              on:load={() => clearFrameFailed(activeItem)}
              on:error={() => markFrameFailed(activeItem)}
            />
          {:else}
            <div class="obs-frame-fallback obs-frame-fallback-full" role="status">
              {activeUrl ? 'Camera frame is unavailable (retired or profile locked).' : 'Camera frame reference is missing.'}
            </div>
          {/if}

          {#if activeUrl && !activeFailed && showDepth && hasActiveDepthOverlay && activeItem.depth}
            <svg class="obs-overlay-svg" viewBox="0 0 100 100" preserveAspectRatio="none">
              {#if hasActiveDepthGrid}
                {#each Array(activeItem.depth.rows) as _, r}
                  {#each Array(activeItem.depth.columns) as __, c}
                    {@const idx = r * activeItem.depth.columns + c}
                    {@const val = activeItem.depth.values[idx]}
                    {#if activeItem.depth.valid[idx] && isFiniteNumber(val)}
                      {@const cw = 100 / activeItem.depth.columns}
                      {@const ch = 100 / activeItem.depth.rows}
                      <rect
                        x={c * cw}
                        y={r * ch}
                        width={cw}
                        height={ch}
                        fill={depthCellColor(val)}
                        stroke="rgba(255,255,255,0.12)"
                        stroke-width="0.15"
                      />
                      <text
                        x={(c + 0.5) * cw}
                        y={(r + 0.58) * ch}
                        text-anchor="middle"
                        font-size="2.3"
                        fill="#f8fafc"
                      >
                        {val.toFixed(1)}m
                      </text>
                    {/if}
                  {/each}
                {/each}
              {/if}
              {#if hasValidGroundContact(activeItem.depth) && activeItem.depth.groundContact}
                {@const gx = clampUnit(activeItem.depth.groundContact.x) * 100}
                {@const gy = clampUnit(activeItem.depth.groundContact.y) * 100}
                <circle cx={gx} cy={gy} r="1.4" fill="#38bdf8" stroke="#0f172a" stroke-width="0.4" />
                {#if isFiniteNumber(activeItem.depth.rangeMetres)}
                  <text x={Math.min(92, gx + 2)} y={Math.max(5, gy - 1.5)} font-size="3" fill="#e0f2fe" font-weight="600">
                    {activeItem.depth.rangeMetres.toFixed(2)} m
                  </text>
                {/if}
              {/if}
            </svg>
          {/if}

          {#if activeUrl && !activeFailed && showDetections && activeItem.detections}
            <div class="obs-det-layer">
              {#each activeItem.detections as det}
                {#if hasValidBox(det)}
                  {@const box = clampedBox(det)}
                  <div
                    class="obs-det-box"
                    style={`left:${box.x * 100}%;top:${box.y * 100}%;width:${box.width * 100}%;height:${box.height * 100}%;--det-color:${detColor(det.status)};`}
                  >
                    <span class="obs-det-label">{detCaption(det)}</span>
                  </div>
                {/if}
              {/each}
            </div>
          {/if}
        </div>
      </div>

      {#if observations.length > 1}
        <div class="obs-modal-footer">
          {#each observations as item, idx (`${item.executionId ?? ''}:${item.frameId ?? ''}:${idx}`)}
            <button
              type="button"
              class="obs-toggle-btn"
              class:active={activeModalIndex === idx}
              on:click={() => (activeModalIndex = idx)}
            >
              Frame {idx + 1}
            </button>
          {/each}
        </div>
      {/if}
    </div>
  </div>
{/if}

<style>
  .obs-strip {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem;
    margin-top: 0.625rem;
  }

  .obs-thumb-btn {
    padding: 0;
    border: 1px solid rgba(148, 163, 184, 0.35);
    border-radius: 0.625rem;
    background: #090d16;
    cursor: zoom-in;
    overflow: hidden;
    transition: transform 0.12s ease, border-color 0.12s ease;
    max-width: 15.5rem;
  }

  .obs-thumb-btn:hover,
  .obs-thumb-btn:focus-visible {
    border-color: #38bdf8;
    transform: translateY(-1px);
    outline: none;
  }

  .obs-thumb-wrap {
    position: relative;
    display: block;
    line-height: 0;
  }

  .obs-thumb-img {
    display: block;
    width: 100%;
    max-height: 10.5rem;
    object-fit: cover;
  }

  .obs-frame-fallback {
    display: flex;
    align-items: center;
    justify-content: center;
    min-width: 11rem;
    min-height: 6.5rem;
    padding: 0.75rem;
    line-height: 1.3;
    font-size: 0.75rem;
    color: #cbd5e1;
    background: #0f172a;
    text-align: center;
  }

  .obs-frame-fallback-full {
    min-width: 18rem;
    min-height: 12rem;
    border-radius: 0.375rem;
    border: 1px solid rgba(148, 163, 184, 0.25);
  }

  .obs-overlay-svg {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    pointer-events: none;
  }

  .obs-thumb-badges {
    position: absolute;
    left: 0.375rem;
    right: 0.375rem;
    bottom: 0.375rem;
    display: flex;
    flex-wrap: wrap;
    gap: 0.25rem;
    line-height: 1.2;
    pointer-events: none;
  }

  .obs-pill {
    font-size: 0.6875rem;
    font-weight: 600;
    padding: 0.125rem 0.425rem;
    border-radius: 9999px;
    backdrop-filter: blur(6px);
    color: #f8fafc;
    background: rgba(15, 23, 42, 0.78);
    border: 1px solid rgba(148, 163, 184, 0.35);
  }

  .obs-pill.tone-confirmed {
    background: rgba(20, 83, 45, 0.88);
    border-color: rgba(34, 197, 94, 0.7);
    color: #dcfce7;
  }

  .obs-pill.tone-candidate {
    background: rgba(120, 53, 15, 0.88);
    border-color: rgba(245, 158, 11, 0.7);
    color: #fef3c7;
  }

  .obs-pill.tone-detected {
    background: rgba(12, 74, 110, 0.86);
    border-color: rgba(56, 189, 248, 0.65);
    color: #e0f2fe;
  }

  .obs-pill.tone-metric {
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  }

  .obs-modal-backdrop {
    position: fixed;
    inset: 0;
    z-index: 10000;
    background: rgba(2, 6, 23, 0.82);
    backdrop-filter: blur(4px);
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 1.25rem;
    cursor: default;
  }

  .obs-modal-panel {
    background: #0f172a;
    border: 1px solid rgba(148, 163, 184, 0.28);
    border-radius: 0.875rem;
    max-width: min(92vw, 68rem);
    max-height: 90vh;
    display: flex;
    flex-direction: column;
    overflow: hidden;
    box-shadow: 0 24px 60px rgba(0, 0, 0, 0.55);
  }

  .obs-modal-header {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 0.75rem;
    padding: 0.75rem 1rem;
    border-bottom: 1px solid rgba(148, 163, 184, 0.18);
  }

  .obs-modal-meta {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: 0.625rem;
  }

  .obs-modal-controls {
    display: flex;
    align-items: center;
    gap: 0.5rem;
  }

  .obs-toggle-btn {
    padding: 0.25rem 0.625rem;
    border-radius: 0.425rem;
    font-size: 0.75rem;
    font-weight: 600;
    border: 1px solid rgba(148, 163, 184, 0.32);
    background: rgba(30, 41, 59, 0.75);
    color: #cbd5e1;
    cursor: pointer;
  }

  .obs-toggle-btn.active {
    background: rgba(14, 116, 144, 0.55);
    border-color: #38bdf8;
    color: #f0f9ff;
  }

  .obs-close-btn {
    width: 1.875rem;
    height: 1.875rem;
    border-radius: 0.425rem;
    border: 1px solid rgba(148, 163, 184, 0.28);
    background: rgba(30, 41, 59, 0.75);
    color: #e2e8f0;
    cursor: pointer;
    font-size: 0.875rem;
  }

  .obs-stage {
    padding: 0.875rem;
    display: flex;
    align-items: center;
    justify-content: center;
    overflow: auto;
    background: #020617;
  }

  .obs-figure {
    position: relative;
    display: inline-block;
    line-height: 0;
  }

  .obs-full-img {
    display: block;
    max-width: min(88vw, 64rem);
    max-height: 74vh;
    width: auto;
    height: auto;
    border-radius: 0.375rem;
  }

  .obs-det-layer {
    position: absolute;
    inset: 0;
    pointer-events: none;
  }

  .obs-det-box {
    position: absolute;
    border: 2px solid var(--det-color, #38bdf8);
    border-radius: 0.25rem;
    box-shadow: 0 0 0 1px rgba(2, 6, 23, 0.55);
  }

  .obs-det-label {
    position: absolute;
    left: -2px;
    top: -1.4rem;
    white-space: nowrap;
    font-size: 0.6875rem;
    font-weight: 600;
    line-height: 1.2;
    padding: 0.125rem 0.375rem;
    border-radius: 0.25rem;
    background: var(--det-color, #38bdf8);
    color: #020617;
  }

  .obs-modal-footer {
    display: flex;
    gap: 0.5rem;
    padding: 0.625rem 1rem;
    border-top: 1px solid rgba(148, 163, 184, 0.18);
  }
</style>
