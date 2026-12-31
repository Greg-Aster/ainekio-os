export interface VoiceVolumeSettings {
  masterPercent?: number;
  robotPercent?: number;
  kokoroPercent?: number;
  kiolecPercent?: number;
  piperPercent?: number;
  innerPercent?: number;
}

export interface VoiceProviderCache {
  provider?: string;
  innerProvider?: string;
  innerProviderKnown?: boolean;
  featureProviders?: Record<string, string>;
  volume?: VoiceVolumeSettings;
}

export interface TTSPlaybackRequestHandle {
  readonly requestId?: string;
}

const AUDIO_UNLOCK_TIMEOUT_MS = 500;

export async function resumeAudioContextWithTimeout(
  context: Pick<AudioContext, 'state' | 'resume'>,
  timeoutMs = AUDIO_UNLOCK_TIMEOUT_MS,
): Promise<boolean> {
  const isRunning = () => context.state === 'running';
  if (isRunning()) return true;

  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const outcome = await Promise.race([
      context.resume().then(() => 'resumed' as const),
      new Promise<'timed-out'>((resolve) => {
        timeout = setTimeout(() => resolve('timed-out'), timeoutMs);
      }),
    ]);
    return outcome === 'resumed' && isRunning();
  } catch {
    return false;
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

export function createTTSPlaybackRequestTracker() {
  let activeRequest: TTSPlaybackRequestHandle | null = null;

  return {
    begin(requestId?: string): TTSPlaybackRequestHandle {
      const request = { requestId };
      activeRequest = request;
      return request;
    },
    currentId(): string | undefined {
      return activeRequest?.requestId;
    },
    owns(requestId: string): boolean {
      return Boolean(requestId) && activeRequest?.requestId === requestId;
    },
    isActive(request: TTSPlaybackRequestHandle): boolean {
      return activeRequest === request;
    },
    interrupt(requestId: string): boolean {
      if (!requestId || activeRequest?.requestId !== requestId) return false;
      activeRequest = null;
      return true;
    },
    interruptActive(): void {
      activeRequest = null;
    },
    finish(request: TTSPlaybackRequestHandle): void {
      if (activeRequest === request) activeRequest = null;
    },
  };
}

const EMOJI_SEQUENCE_RE =
  /(?:[\u{1F1E6}-\u{1F1FF}]{2}|\p{Extended_Pictographic}(?:\p{Emoji_Modifier}|\uFE0F|\u200D\p{Extended_Pictographic})*|[#*0-9]\uFE0F?\u20E3|[\uFE0E\uFE0F\u200D])/gu;

export function normalizeTextForSpeech(text: string): string {
  if (!text) return '';
  return text
    .replace(/<think>[\s\S]*?<\/think>/gi, ' ')
    .replace(/<think>[\s\S]*$/gi, ' ')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!\[[^\]]*\]\([^)]+\)/g, ' ')
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '$1')
    .replace(/~~([^~]+)~~/g, '$1')
    .replace(/\*{1,3}([^*]+)\*{1,3}/g, '$1')
    .replace(/(^|[^\p{L}\p{N}])_{1,3}([^_\n]+?)_{1,3}(?=$|[^\p{L}\p{N}])/gu, '$1$2')
    .replace(/([\p{L}\p{N}])_+([\p{L}\p{N}])/gu, '$1 $2')
    .replace(/^#{1,6}\s*/gm, '')
    .replace(/^\s*[-+*]\s+/gm, '')
    .replace(/<\/?[^>]+>/g, ' ')
    .replace(/[*/]{2,}/g, ' ')
    .replace(/[`*]+/g, '')
    .replace(EMOJI_SEQUENCE_RE, ' ')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t\f\v]+/g, ' ')
    .replace(/ +([.,!?;:])/g, '$1')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function mapSourceToFeature(source?: string, mode?: 'conversation' | 'inner'): string {
  const s = typeof source === 'string' ? source.trim().toLowerCase() : '';
  if (s === 'environment-mode-inner') return 'embodiedInner';
  if (s === 'curiosity') return 'curiosity';
  if (s === 'inner-curiosity') return 'innerCuriosity';
  if (s === 'reflector') return 'reflector';
  if (s === 'dreamer' || s === 'daydreamer') return 'dreamer';
  if (s === 'train-of-thought') return 'trainOfThought';
  if (s === 'architecture-map' || s === 'read-aloud' || s === 'message-replay') return 'readAloud';
  return mode === 'inner' ? 'embodiedInner' : 'conversation';
}

export function isInnerFeature(feature: string, mode?: 'conversation' | 'inner'): boolean {
  return mode === 'inner'
    || feature === 'embodiedInner'
    || feature === 'innerCuriosity'
    || feature === 'reflector'
    || feature === 'dreamer'
    || feature === 'trainOfThought';
}

export function computeClientPlaybackGain(
  vol: VoiceVolumeSettings | undefined,
  provider?: string,
  mode?: 'conversation' | 'inner',
  source?: string,
): number {
  if (!vol) return 1;
  const master = typeof vol.masterPercent === 'number' && Number.isFinite(vol.masterPercent)
    ? Math.min(100, Math.max(0, vol.masterPercent)) / 100
    : 1;
  const rawProv = provider === 'kokoro'
    ? vol.kokoroPercent
    : provider === 'kiolec'
      ? vol.kiolecPercent
      : provider === 'piper'
        ? vol.piperPercent
        : 100;
  const provGain = typeof rawProv === 'number' && Number.isFinite(rawProv)
    ? Math.min(100, Math.max(10, rawProv)) / 100
    : 1;
  const feat = mapSourceToFeature(source, mode);
  const innerGain = isInnerFeature(feat, mode) && typeof vol.innerPercent === 'number' && Number.isFinite(vol.innerPercent)
    ? Math.min(100, Math.max(10, vol.innerPercent)) / 100
    : 1;
  return Math.min(1, Math.max(0, master * provGain * innerGain));
}

export function resolveCachedProviderFromSettings(
  cache: VoiceProviderCache | null,
  mode?: 'conversation' | 'inner',
  source?: string,
): string | undefined {
  if (!cache) return undefined;
  if (cache.featureProviders && (source || mode === 'conversation')) {
    const feat = mapSourceToFeature(source, mode);
    const explicit = cache.featureProviders[feat];
    if (explicit === 'muted') return 'muted';
    if (explicit === 'kokoro' || explicit === 'kiolec' || explicit === 'piper') return explicit;
  }
  if (mode === 'inner' && cache.innerProvider && cache.innerProvider !== 'same') {
    return cache.innerProvider;
  }
  return cache.provider;
}
