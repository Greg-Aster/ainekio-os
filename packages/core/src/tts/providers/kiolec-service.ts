/**
 * Kiolec TTS Provider (`'kiolec'`)
 *
 * In-process deterministic melodic-formant voice synthesizer (< 0.2 ms per utterance,
 * zero external daemon in `etc/voice-servers.json`).
 * - Local / Browser (`/api/tts`, `/api/tts-stream`): returns standard 16 kHz mono s16le WAV.
 * - Robot (`synthesizeRobotFrames`): yields compact `KLC2` (`format: 'kiolec_v2'`) packets.
 */

import { audit } from '../../system/audit.js';
import { generateRequestId } from '../../infrastructure/event-bus/index.js';
import {
  TTS_PROVIDER_CAPABILITIES,
  type ITextToSpeechService,
  type KiolecConfig,
  type TTSRobotSpeechChunk,
  type TTSStatus,
  type TTSStreamChunk,
  type TTSSynthesizeOptions,
} from '../interface.js';
import {
  DEFAULT_KIOLEC_CONFIG,
  KiolecCodecError,
  encodeKiolec,
  kiolecDurationMs,
  resolveKiolecHeaderOptions,
} from '../kiolec-codec.js';
import { pcm16leToWav, synthesizeKiolecPcm } from '../kiolec-synth.js';
import { ROBOT_SPEECH_CHUNK_POLICY, splitSpeechText, type SpeechChunkPolicy } from '../speech-chunks.js';
import { normalizeSpeechText } from '../text-normalizer.js';

/**
 * Split normalized phrase chunks further only if a single phrase's UTF-8 characters
 * would exceed KLC2's 680-cell single-packet ceiling, splitting strictly on word
 * or Unicode codepoint boundaries so every packet remains 100% lossless.
 */
function encodeBoundedKiolecChunks(
  chunks: string[],
  headerOptions: ReturnType<typeof resolveKiolecHeaderOptions>,
): Array<{ text: string; packet: Buffer; durationMs: number }> {
  const out: Array<{ text: string; packet: Buffer; durationMs: number }> = [];

  const emitChunk = (segment: string) => {
    const trimmed = segment.trim();
    if (!trimmed) return;
    try {
      const packet = encodeKiolec(trimmed, headerOptions);
      const durationMs = kiolecDurationMs(packet);
      if (durationMs > 0) {
        out.push({ text: trimmed, packet, durationMs });
      }
      return;
    } catch (error) {
      if (!(error instanceof KiolecCodecError) || error.code !== 'ERR_CAPACITY') {
        throw error;
      }
    }
    const codepoints = Array.from(trimmed);
    if (codepoints.length <= 1) {
      throw new Error('Single codepoint exceeds KLC2 packet capacity');
    }
    const mid = Math.floor(codepoints.length / 2);
    let splitAt = -1;
    for (let offset = 0; offset < mid; offset += 1) {
      if (mid - offset > 0 && /\s/.test(codepoints[mid - offset]!)) {
        splitAt = mid - offset;
        break;
      }
      if (mid + offset < codepoints.length && /\s/.test(codepoints[mid + offset]!)) {
        splitAt = mid + offset;
        break;
      }
    }
    if (splitAt > 0) {
      emitChunk(codepoints.slice(0, splitAt).join(''));
      emitChunk(codepoints.slice(splitAt + 1).join(''));
    } else {
      emitChunk(codepoints.slice(0, mid).join(''));
      emitChunk(codepoints.slice(mid).join(''));
    }
  };

  for (const chunk of chunks) {
    emitChunk(chunk);
  }
  return out;
}

export class KiolecService implements ITextToSpeechService {
  readonly provider = 'kiolec' as const;
  readonly capabilities = TTS_PROVIDER_CAPABILITIES.kiolec;
  private readonly config: KiolecConfig;

  constructor(config?: Partial<KiolecConfig>) {
    this.config = {
      ...DEFAULT_KIOLEC_CONFIG,
      ...config,
    };
  }

  private encodePhrases(
    text: string,
    options?: TTSSynthesizeOptions,
    fallbackPolicy?: SpeechChunkPolicy,
  ): Array<{ text: string; packet: Buffer; durationMs: number }> {
    const cleaned = normalizeSpeechText(text);
    const chunks = splitSpeechText(cleaned, options?.chunkPolicy ?? fallbackPolicy);
    if (chunks.length === 0) {
      throw new Error('No speakable text to synthesize');
    }
    const effectiveConfig = options?.kiolec
      ? { ...this.config, ...options.kiolec }
      : this.config;
    const innerMode = options?.innerMode ?? (options?.mode === 'inner');
    const headerOptions = resolveKiolecHeaderOptions(effectiveConfig, {
      speakingRate: options?.speakingRate,
      innerMode,
      affect: options?.affect,
    });
    const encoded = encodeBoundedKiolecChunks(chunks, headerOptions);
    if (encoded.length === 0) {
      throw new Error('No speakable text to synthesize');
    }
    return encoded;
  }

  async synthesize(text: string, options?: TTSSynthesizeOptions): Promise<Buffer> {
    if (options?.signal?.aborted) {
      throw new DOMException('TTS generation aborted', 'AbortError');
    }
    const startedAt = performance.now();
    const phrases = this.encodePhrases(text, options);
    const pcmChunks: Buffer[] = [];
    for (const phrase of phrases) {
      if (options?.signal?.aborted) {
        throw new DOMException('TTS generation aborted', 'AbortError');
      }
      pcmChunks.push(synthesizeKiolecPcm(phrase.packet, options?.displayFace?.()));
    }
    const wav = pcm16leToWav(Buffer.concat(pcmChunks));
    const durationMs = Math.round((performance.now() - startedAt) * 1000) / 1000;

    audit({
      level: 'info',
      category: 'action',
      event: 'tts_generated',
      details: {
        provider: 'kiolec',
        textLength: text.length,
        audioSize: wav.length,
        kiolecBytes: phrases.reduce((sum, item) => sum + item.packet.length, 0),
        durationMs,
        mode: 'in-process',
        innerMode: options?.innerMode === true || options?.mode === 'inner',
        requestId: options?.requestId,
      },
      actor: 'system',
    });

    return wav;
  }

  async *synthesizeStream(
    text: string,
    options: TTSSynthesizeOptions = {},
  ): AsyncGenerator<TTSStreamChunk> {
    if (options.signal?.aborted) {
      throw new DOMException('TTS generation aborted', 'AbortError');
    }
    const phrases = this.encodePhrases(text, options);
    const requestId = options.requestId || generateRequestId();
    const startedAt = Date.now();
    let audioBytes = 0;

    audit({
      level: 'info',
      category: 'action',
      event: 'tts_stream_started',
      details: {
        provider: 'kiolec',
        requestId,
        textLength: text.length,
        totalChunks: phrases.length,
      },
      actor: 'system',
    });

    for (let index = 0; index < phrases.length; index += 1) {
      if (options.signal?.aborted) {
        throw new DOMException('TTS generation aborted', 'AbortError');
      }
      const chunkStarted = performance.now();
      const phrase = phrases[index]!;
      const audio = pcm16leToWav(synthesizeKiolecPcm(phrase.packet, options?.displayFace?.()));
      const synthesisMs = Math.round((performance.now() - chunkStarted) * 1000) / 1000;
      audioBytes += audio.length;

      yield {
        index,
        total: phrases.length,
        text: phrase.text,
        audio,
        isFinal: index === phrases.length - 1,
        synthesisMs,
        cacheHit: false,
      };
    }

    audit({
      level: 'info',
      category: 'action',
      event: 'tts_stream_completed',
      details: {
        provider: 'kiolec',
        requestId,
        textLength: text.length,
        totalChunks: phrases.length,
        audioBytes,
        durationMs: Date.now() - startedAt,
      },
      actor: 'system',
    });
  }

  async *synthesizeRobotFrames(
    text: string,
    options: TTSSynthesizeOptions = {},
  ): AsyncGenerator<TTSRobotSpeechChunk> {
    if (options.signal?.aborted) {
      throw new DOMException('TTS generation aborted', 'AbortError');
    }
    const phrases = this.encodePhrases(text, options, ROBOT_SPEECH_CHUNK_POLICY);
    for (let index = 0; index < phrases.length; index += 1) {
      if (options.signal?.aborted) {
        throw new DOMException('TTS generation aborted', 'AbortError');
      }
      const phrase = phrases[index]!;
      yield {
        format: 'kiolec_v2',
        index,
        total: phrases.length,
        text: phrase.text,
        kiolec: phrase.packet,
        durationMs: phrase.durationMs,
      };
    }
  }

  getStatus(): TTSStatus {
    return {
      provider: 'kiolec',
      available: true,
      cacheEnabled: false,
      cacheSize: 0,
      cacheFiles: 0,
    };
  }
}
