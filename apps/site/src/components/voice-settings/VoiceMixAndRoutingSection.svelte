<script lang="ts">
  type Provider = 'piper' | 'kokoro' | 'kiolec';
  type FeatureKey =
    | 'conversation'
    | 'embodiedInner'
    | 'curiosity'
    | 'innerCuriosity'
    | 'reflector'
    | 'dreamer'
    | 'trainOfThought'
    | 'readAloud';
  type FeatureSelection = 'default' | 'muted' | Provider;

  interface VolumeSettings {
    masterPercent: number;
    robotPercent: number;
    kokoroPercent: number;
    kiolecPercent: number;
    piperPercent: number;
    innerPercent: number;
  }

  export let volume: VolumeSettings;
  export let featureProviders: Partial<Record<FeatureKey, FeatureSelection>> = {};
  export let primaryProvider: Provider = 'kokoro';
  export let innerProvider: 'same' | Provider = 'same';
  export let speakInnerDialogue = false;
  export let piperActive = false;
  export let saving = false;
  export let testingVoice = false;

  export let onVolumeChange: (patch: Partial<VolumeSettings>) => void;
  export let onBalanceChange: (balance: number) => void;
  export let onResetMix: () => void;
  export let onFeatureChange: (feature: FeatureKey, selection: FeatureSelection) => void;
  export let onPreviewFeature: (feature: FeatureKey, mode: 'conversation' | 'inner', source: string) => void;

  const FEATURE_ROWS: ReadonlyArray<{
    key: FeatureKey;
    label: string;
    subtitle: string;
    mode: 'conversation' | 'inner';
    source: string;
    defaultMutedNode: boolean;
    defaultLabel: string;
  }> = [
    {
      key: 'conversation',
      label: 'Outward Conversation',
      subtitle: 'Chat replies & embodied outward dialogue (tts-out)',
      mode: 'conversation',
      source: 'environment-mode',
      defaultMutedNode: false,
      defaultLabel: 'Primary Conversation Provider',
    },
    {
      key: 'embodiedInner',
      label: 'Embodied Inner Thoughts',
      subtitle: 'Live <think> reasoning while acting (tts-thinking-out)',
      mode: 'inner',
      source: 'environment-mode-inner',
      defaultMutedNode: true,
      defaultLabel: 'Default (Inner Dialogue Setting)',
    },
    {
      key: 'curiosity',
      label: 'Outward Curiosity',
      subtitle: 'Proactive conversational questions (curiosity-mode)',
      mode: 'conversation',
      source: 'curiosity',
      defaultMutedNode: false,
      defaultLabel: 'Default (Same as Conversation)',
    },
    {
      key: 'innerCuriosity',
      label: 'Inner Curiosity',
      subtitle: 'Self-directed wondering (inner-curiosity)',
      mode: 'inner',
      source: 'inner-curiosity',
      defaultMutedNode: true,
      defaultLabel: 'Default (Inner Dialogue Setting)',
    },
    {
      key: 'reflector',
      label: 'Reflections',
      subtitle: 'Background self-reflection monologue (reflector-mode)',
      mode: 'inner',
      source: 'reflector',
      defaultMutedNode: true,
      defaultLabel: 'Default (Inner Dialogue Setting)',
    },
    {
      key: 'dreamer',
      label: 'Dreams & Daydreams',
      subtitle: 'Sleep dreams & waking daydreams (dreamer / daydreamer)',
      mode: 'inner',
      source: 'dreamer',
      defaultMutedNode: true,
      defaultLabel: 'Default (Inner Dialogue Setting)',
    },
    {
      key: 'trainOfThought',
      label: 'Train of Thought',
      subtitle: 'Associative background thought stream (train-of-thought)',
      mode: 'inner',
      source: 'train-of-thought',
      defaultMutedNode: true,
      defaultLabel: 'Default (Inner Dialogue Setting)',
    },
    {
      key: 'readAloud',
      label: 'UI Read-Aloud',
      subtitle: 'Architecture & documentation Read Aloud controls',
      mode: 'conversation',
      source: 'architecture-map',
      defaultMutedNode: false,
      defaultLabel: 'Default (Same as Conversation)',
    },
  ];

  $: mixBalance = Math.max(-90, Math.min(90, Math.round(volume.kiolecPercent - volume.kokoroPercent)));
  $: balanceSummary = mixBalance === 0
    ? 'Balanced (Kokoro 100% : Kiolec 100%)'
    : mixBalance < 0
      ? `Kokoro +${Math.abs(mixBalance)}% louder (${volume.kokoroPercent}% vs ${volume.kiolecPercent}%)`
      : `Kiolec +${mixBalance}% louder (${volume.kiolecPercent}% vs ${volume.kokoroPercent}%)`;

  function resolveRowBadge(row: (typeof FEATURE_ROWS)[number], fp: Partial<Record<FeatureKey, FeatureSelection>>, prim: Provider, inner: 'same' | Provider, speakInner: boolean): string {
    const sel = fp[row.key] ?? 'default';
    if (sel === 'muted') return 'Muted';
    if (sel === 'kokoro' || sel === 'kiolec' || sel === 'piper') return sel.charAt(0).toUpperCase() + sel.slice(1);
    if (row.defaultMutedNode && !speakInner) return 'Silent (Default)';
    const fallback = row.mode === 'inner' && inner !== 'same' ? inner : prim;
    return fallback.charAt(0).toUpperCase() + fallback.slice(1);
  }
</script>

<!-- Volume & Voice Mix Balance -->
<div class="mb-6 p-5 rounded-xl border border-violet-500/30 bg-violet-50/40 dark:bg-violet-950/20">
  <div class="flex flex-wrap items-center justify-between gap-2 mb-4">
    <div>
      <h4 class="m-0 text-base font-semibold text-gray-800 dark:text-gray-100">🎚️ Volume &amp; Kokoro / Kiolec Mix Balance</h4>
      <p class="m-0 mt-0.5 text-xs text-gray-500 dark:text-gray-400">
        Control master output levels and balance loudness between Kokoro, Kiolec, and Inner Dialogue.
      </p>
    </div>
    <button
      type="button"
      class="px-3 py-1 rounded-lg text-xs font-semibold border border-violet-500/40 bg-white dark:bg-gray-800 text-violet-700 dark:text-violet-300 cursor-pointer hover:bg-violet-500/10 disabled:opacity-50"
      disabled={saving}
      on:click={onResetMix}
    >
      Reset Mix (100%)
    </button>
  </div>

  <div class="grid grid-cols-1 sm:grid-cols-2 gap-4 mb-4">
    <div>
      <label for="voice-master-volume" class="block font-medium text-gray-700 dark:text-gray-300 mb-1.5 text-xs">
        Browser Master Volume: {volume.masterPercent}%
      </label>
      <input
        id="voice-master-volume"
        type="range"
        min="0"
        max="100"
        step="1"
        value={volume.masterPercent}
        disabled={saving}
        class="w-full accent-violet-600 cursor-pointer"
        on:input={(e) => onVolumeChange({ masterPercent: Number(e.currentTarget.value) })}
      />
    </div>
    <div>
      <label for="voice-robot-volume" class="block font-medium text-gray-700 dark:text-gray-300 mb-1.5 text-xs">
        Body Control / Robot Volume: {volume.robotPercent}%
      </label>
      <input
        id="voice-robot-volume"
        type="range"
        min="1"
        max="100"
        step="1"
        value={volume.robotPercent}
        disabled={saving}
        class="w-full accent-violet-600 cursor-pointer"
        on:input={(e) => onVolumeChange({ robotPercent: Number(e.currentTarget.value) })}
      />
    </div>
  </div>

  <div class="mb-4 p-3 rounded-lg bg-white/70 dark:bg-gray-900/50 border border-gray-200 dark:border-gray-700">
    <label for="voice-kokoro-kiolec-balance" class="block font-medium text-gray-700 dark:text-gray-300 mb-1.5 text-xs">
      Kokoro ↔ Kiolec Loudness Balance: <span class="font-semibold text-violet-700 dark:text-violet-300">{balanceSummary}</span>
    </label>
    <input
      id="voice-kokoro-kiolec-balance"
      type="range"
      min="-90"
      max="90"
      step="1"
      value={mixBalance}
      disabled={saving}
      class="w-full accent-violet-600 cursor-pointer"
      on:input={(e) => onBalanceChange(Number(e.currentTarget.value))}
    />
    <div class="flex justify-between text-[0.7rem] text-gray-500 dark:text-gray-400 mt-1">
      <span>🫀 Kokoro Louder</span>
      <span>Even (0)</span>
      <span>🎹 Kiolec Louder</span>
    </div>
  </div>

  <div class="grid grid-cols-1 sm:grid-cols-3 gap-4">
    <div>
      <label for="voice-kokoro-volume" class="block font-medium text-gray-700 dark:text-gray-300 mb-1 text-xs">
        🫀 Kokoro Level: {volume.kokoroPercent}%
      </label>
      <input
        id="voice-kokoro-volume"
        type="range"
        min="10"
        max="100"
        step="1"
        value={volume.kokoroPercent}
        disabled={saving}
        class="w-full accent-amber-500 cursor-pointer"
        on:input={(e) => onVolumeChange({ kokoroPercent: Number(e.currentTarget.value) })}
      />
    </div>
    <div>
      <label for="voice-kiolec-volume" class="block font-medium text-gray-700 dark:text-gray-300 mb-1 text-xs">
        🎹 Kiolec Level: {volume.kiolecPercent}%
      </label>
      <input
        id="voice-kiolec-volume"
        type="range"
        min="10"
        max="100"
        step="1"
        value={volume.kiolecPercent}
        disabled={saving}
        class="w-full accent-emerald-600 cursor-pointer"
        on:input={(e) => onVolumeChange({ kiolecPercent: Number(e.currentTarget.value) })}
      />
    </div>
    <div>
      <label for="voice-inner-volume" class="block font-medium text-gray-700 dark:text-gray-300 mb-1 text-xs">
        💭 Inner Thoughts Level: {volume.innerPercent}%
      </label>
      <input
        id="voice-inner-volume"
        type="range"
        min="10"
        max="100"
        step="1"
        value={volume.innerPercent}
        disabled={saving}
        class="w-full accent-teal-600 cursor-pointer"
        on:input={(e) => onVolumeChange({ innerPercent: Number(e.currentTarget.value) })}
      />
    </div>
  </div>

  {#if piperActive}
    <div class="mt-3">
      <label for="voice-piper-volume" class="block font-medium text-gray-700 dark:text-gray-300 mb-1 text-xs">
        🎙️ Piper Level: {volume.piperPercent}%
      </label>
      <input
        id="voice-piper-volume"
        type="range"
        min="10"
        max="100"
        step="1"
        value={volume.piperPercent}
        disabled={saving}
        class="w-full accent-blue-500 cursor-pointer"
        on:input={(e) => onVolumeChange({ piperPercent: Number(e.currentTarget.value) })}
      />
    </div>
  {/if}
</div>

<!-- Feature Voice Model Routing Matrix -->
<div class="mb-6 p-5 rounded-xl border border-gray-200 dark:border-gray-700 bg-gray-50/70 dark:bg-gray-900/50">
  <div class="mb-3">
    <h4 class="m-0 text-base font-semibold text-gray-800 dark:text-gray-100">🧭 Voice Model by Feature</h4>
    <p class="m-0 mt-0.5 text-xs text-gray-500 dark:text-gray-400">
      Choose which voice engine (Kokoro, Kiolec, Piper, or Muted) speaks each companion workflow. Choosing a voice on an inner workflow unmutes that workflow individually.
    </p>
  </div>

  <div class="divide-y divide-gray-200 dark:divide-gray-700/80">
    {#each FEATURE_ROWS as row (row.key)}
      {@const currentSelection = featureProviders[row.key] ?? 'default'}
      {@const badge = resolveRowBadge(row, featureProviders, primaryProvider, innerProvider, speakInnerDialogue)}
      <div class="py-2.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
        <div class="min-w-0 flex-1">
          <div class="flex items-center gap-2">
            <label for="feature-voice-{row.key}" class="font-medium text-sm text-gray-800 dark:text-gray-100">
              {row.label}
            </label>
            <span class="px-2 py-0.5 rounded text-[0.65rem] font-semibold {badge === 'Muted' || badge.startsWith('Silent') ? 'bg-gray-200 dark:bg-gray-700 text-gray-600 dark:text-gray-300' : badge === 'Kiolec' ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300' : badge === 'Kokoro' ? 'bg-amber-500/15 text-amber-700 dark:text-amber-300' : 'bg-blue-500/15 text-blue-700 dark:text-blue-300'}">
              {badge}
            </span>
          </div>
          <div class="text-xs text-gray-500 dark:text-gray-400 truncate">{row.subtitle}</div>
        </div>
        <div class="flex items-center gap-2 shrink-0">
          <select
            id="feature-voice-{row.key}"
            value={currentSelection}
            disabled={saving}
            class="select-field text-xs py-1.5 min-w-[205px]"
            on:change={(e) => onFeatureChange(row.key, e.currentTarget.value as FeatureSelection)}
          >
            <option value="default">{row.defaultLabel}</option>
            <option value="kokoro">🫀 Kokoro</option>
            <option value="kiolec">{row.mode === 'inner' ? '🎹 Kiolec (Melodic Murmur)' : '🎹 Kiolec'}</option>
            <option value="piper">🎙️ Piper</option>
            <option value="muted">🔇 Muted</option>
          </select>
          <button
            type="button"
            class="px-2.5 py-1.5 rounded-lg text-xs font-semibold border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800 text-gray-700 dark:text-gray-200 cursor-pointer hover:bg-gray-100 dark:hover:bg-gray-700 disabled:opacity-40"
            title="Preview {row.label}"
            disabled={saving || testingVoice || currentSelection === 'muted'}
            on:click={() => onPreviewFeature(row.key, row.mode, row.source)}
          >
            ▶️
          </button>
        </div>
      </div>
    {/each}
  </div>
</div>
