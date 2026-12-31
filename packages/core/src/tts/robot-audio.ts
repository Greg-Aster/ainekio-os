import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { systemPaths } from '../storage/paths.js';
import { readPendingSpeechArtifacts } from '../queue/queue-persister.js';
import {
  decodeKiolecBase64,
  encodeKiolecBase64,
  kiolecDurationMs,
  validateKiolec,
} from './kiolec-codec.js';

const TARGET_SAMPLE_RATE = 16_000;
const FRAME_BYTES = 640;
const ARTIFACT_TTL_MS = 2 * 60_000;
const ARTIFACT_ID = /^speech-[a-zA-Z0-9-]{1,96}$/;
const KIOLEC_ID_PREFIX = 'speech-klc2-';
const INLINE_KIOLEC_PREFIX = 'klc2:';
const MAX_IN_MEMORY_KIOLEC_ARTIFACTS = 64;

export type RobotSpeechFormat = 'pcm_s16le' | 'kiolec_v2';

export interface RobotSpeechAudio {
  format?: RobotSpeechFormat;
  pcm?: Buffer;
  kiolec?: Buffer;
  durationMs: number;
}

export interface RobotSpeechArtifact {
  id: string;
  format?: RobotSpeechFormat;
  pcm: Buffer;
  kiolec?: Buffer;
  kiolecBase64?: string;
  durationMs: number;
}

interface StagedKiolecEntry {
  kiolec: Buffer;
  kiolecBase64: string;
  durationMs: number;
  stagedAt: number;
}

/**
 * Bounded in-process claim-once cache for `kiolec_v2` utterances so compact
 * 40..120 B `KLC2` packets write ZERO `.klc` files to `logs/run/environment-speech/`.
 * Cross-process `environment-bridge` claims decode `kiolecBase64` statelessly.
 */
const stagedKiolecMemory = new Map<string, StagedKiolecEntry>();

function pruneStagedKiolecMemory(now = Date.now()): void {
  for (const [key, entry] of stagedKiolecMemory) {
    if (now - entry.stagedAt > ARTIFACT_TTL_MS) {
      stagedKiolecMemory.delete(key);
    }
  }
  while (stagedKiolecMemory.size >= MAX_IN_MEMORY_KIOLEC_ARTIFACTS) {
    const oldestKey = stagedKiolecMemory.keys().next().value;
    if (!oldestKey) break;
    stagedKiolecMemory.delete(oldestKey);
  }
}

function spoolDir(): string {
  return process.env.MH_ENVIRONMENT_SPEECH_SPOOL?.trim()
    || path.join(systemPaths.run, 'environment-speech');
}

function artifactPath(id: string): string {
  if (!ARTIFACT_ID.test(id)) throw new Error('Invalid robot speech artifact ID');
  return path.join(spoolDir(), `${id}.pcm`);
}

function cleanupSpool(now = Date.now()): void {
  const dir = spoolDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  // Preserve audio referenced by active Coordinator work; completed receipts
  // and browsing history do not own pending audio files.
  const expired = fs.readdirSync(dir)
    .filter(name => /^speech-[a-zA-Z0-9-]{1,96}\.(?:pcm(?:\.tmp-[^.]+)?|claim-\d+)$/.test(name))
    .flatMap(name => {
      const file = path.join(dir, name);
      try {
        const mtimeMs = fs.statSync(file).mtimeMs;
        const isTemp = /\.pcm\.tmp-[^.]+$/.test(name);
        return [{
          file,
          id: name.replace(/\.(?:pcm(?:\.tmp-[^.]+)?|claim-\d+)$/, ''),
          isTemp,
          mtimeMs,
        }];
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
        throw error;
      }
    })
    .filter(artifact => now - artifact.mtimeMs > ARTIFACT_TTL_MS);

  if (expired.length === 0) return;
  const pending = readPendingSpeechArtifacts();
  for (const artifact of expired) {
    if (artifact.isTemp || !pending.has(artifact.id)) {
      try { fs.unlinkSync(artifact.file); } catch {}
    }
  }
}

function readPcmFrame(wav: Buffer, dataOffset: number, channels: number, frame: number): number {
  const byteOffset = dataOffset + frame * channels * 2;
  if (channels === 1) return wav.readInt16LE(byteOffset);
  return Math.trunc(
    (wav.readInt16LE(byteOffset) + wav.readInt16LE(byteOffset + 2)) / 2,
  );
}

export function wavToRobotPcm(wav: Buffer): Buffer {
  if (wav.length < 44) {
    throw new Error('WAV chunk is truncated');
  }
  if (wav.toString('ascii', 0, 4) !== 'RIFF' || wav.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('Invalid WAV chunk');
  }

  let format: { channels: number; sampleRate: number; bits: number; encoding: number } | undefined;
  let dataOffset = -1;
  let dataBytes = 0;
  for (let offset = 12; offset + 8 <= wav.length;) {
    const id = wav.toString('ascii', offset, offset + 4);
    const size = wav.readUInt32LE(offset + 4);
    const start = offset + 8;
    const end = start + size;
    if (end > wav.length) throw new Error('WAV chunk is truncated');
    if (id === 'fmt ' && size >= 16) {
      format = {
        encoding: wav.readUInt16LE(start),
        channels: wav.readUInt16LE(start + 2),
        sampleRate: wav.readUInt32LE(start + 4),
        bits: wav.readUInt16LE(start + 14),
      };
    } else if (id === 'data') {
      dataOffset = start;
      dataBytes = size;
    }
    offset = end + (size & 1);
  }

  if (
    !format
    || format.encoding !== 1
    || ![1, 2].includes(format.channels)
    || format.bits !== 16
    || format.sampleRate < 8_000
    || format.sampleRate > 48_000
    || dataOffset < 0
  ) {
    throw new Error('WAV must be mono or stereo 16-bit PCM');
  }

  const sourceFrames = Math.floor(dataBytes / (format.channels * 2));
  if (sourceFrames < 1) return Buffer.alloc(0);
  const outputFrames = Math.max(
    1,
    Math.round(sourceFrames * TARGET_SAMPLE_RATE / format.sampleRate),
  );
  const output = Buffer.allocUnsafe(outputFrames * 2);
  for (let index = 0; index < outputFrames; index += 1) {
    const position = index * format.sampleRate / TARGET_SAMPLE_RATE;
    const left = Math.min(sourceFrames - 1, Math.floor(position));
    const right = Math.min(sourceFrames - 1, left + 1);
    const fraction = position - left;
    const leftValue = readPcmFrame(wav, dataOffset, format.channels, left);
    const rightValue = readPcmFrame(wav, dataOffset, format.channels, right);
    const sample = Math.max(
      -32_768,
      Math.min(32_767, Math.round(leftValue + (rightValue - leftValue) * fraction)),
    );
    output.writeInt16LE(sample, index * 2);
  }
  return output;
}

export function normalizeRobotSpeechVolume(
  pcm: Buffer,
  volumePercent: number,
): Buffer {
  if (
    !Number.isFinite(volumePercent)
    || volumePercent < 1
    || volumePercent > 100
  ) {
    throw new Error('Robot speech volume must be between 1 and 100 percent');
  }
  if (pcm.length % 2 !== 0) {
    throw new Error('Robot speech PCM must contain complete 16-bit samples');
  }

  let sourcePeak = 0;
  for (let offset = 0; offset < pcm.length; offset += 2) {
    sourcePeak = Math.max(sourcePeak, Math.abs(pcm.readInt16LE(offset)));
  }
  if (sourcePeak === 0) return Buffer.from(pcm);

  const targetPeak = Math.round(32_767 * volumePercent / 100);
  const gain = targetPeak / sourcePeak;
  const normalized = Buffer.allocUnsafe(pcm.length);
  for (let offset = 0; offset < pcm.length; offset += 2) {
    const sample = Math.round(pcm.readInt16LE(offset) * gain);
    normalized.writeInt16LE(Math.max(-32_768, Math.min(32_767, sample)), offset);
  }
  return normalized;
}

/**
 * Apply consistent fixed linear gain scaling (1..100%) without boosting quiet
 * chunks independently.
 */
export function scaleRobotSpeechVolume(
  pcm: Buffer,
  volumePercent: number,
): Buffer {
  if (
    !Number.isFinite(volumePercent)
    || volumePercent < 1
    || volumePercent > 100
  ) {
    throw new Error('Robot speech volume must be between 1 and 100 percent');
  }
  if (pcm.length % 2 !== 0) {
    throw new Error('Robot speech PCM must contain complete 16-bit samples');
  }

  const gain = volumePercent / 100;
  if (gain === 1) return Buffer.from(pcm);

  const scaled = Buffer.allocUnsafe(pcm.length);
  for (let offset = 0; offset < pcm.length; offset += 2) {
    const sample = Math.round(pcm.readInt16LE(offset) * gain);
    scaled.writeInt16LE(Math.max(-32_768, Math.min(32_767, sample)), offset);
  }
  return scaled;
}

export function combineRobotSpeechWavChunks(
  chunks: Buffer[],
  volumePercent?: number,
): { format: 'pcm_s16le'; pcm: Buffer; durationMs: number } {
  const converted: Buffer[] = [];
  let pcmBytes = 0;
  for (const chunk of chunks) {
    const pcm = wavToRobotPcm(chunk);
    pcmBytes += pcm.length;
    if (pcm.length) converted.push(pcm);
  }
  if (pcmBytes === 0) throw new Error('TTS produced no playable robot audio');

  const combined = Buffer.concat(converted);
  const leveled = volumePercent === undefined
    ? combined
    : normalizeRobotSpeechVolume(combined, volumePercent);
  const durationMs = Math.ceil(pcmBytes / 32);
  const padding = (FRAME_BYTES - (pcmBytes % FRAME_BYTES)) % FRAME_BYTES;
  return {
    format: 'pcm_s16le',
    pcm: Buffer.concat([leveled, Buffer.alloc(padding)]),
    durationMs,
  };
}

function validatePlayableKiolecPacket(packet: Uint8Array, expectedDurationMs?: number): {
  kiolec: Buffer;
  kiolecBase64: string;
  durationMs: number;
} {
  const header = validateKiolec(packet);
  if (header.cellCount < 1) {
    throw new Error('Robot speech KLC2 packet must contain at least one cell');
  }
  const durationMs = kiolecDurationMs(packet);
  if (durationMs <= 0) {
    throw new Error('Robot speech KLC2 packet produced zero duration');
  }
  if (expectedDurationMs !== undefined && Math.round(expectedDurationMs) !== durationMs) {
    throw new Error(`Robot speech KLC2 duration mismatch: expected ${durationMs} ms`);
  }
  const kiolec = Buffer.from(packet);
  return {
    kiolec,
    kiolecBase64: encodeKiolecBase64(kiolec),
    durationMs,
  };
}

export function stageRobotSpeech(audio: RobotSpeechAudio): RobotSpeechArtifact {
  if (audio.format === 'kiolec_v2' || audio.kiolec !== undefined) {
    if (!audio.kiolec) {
      throw new Error('Robot speech kiolec_v2 requires KLC2 payload bytes');
    }
    const validated = validatePlayableKiolecPacket(audio.kiolec, audio.durationMs);
    const now = Date.now();
    pruneStagedKiolecMemory(now);
    const id = `${KIOLEC_ID_PREFIX}${now}-${randomBytes(6).toString('hex')}`;
    stagedKiolecMemory.set(id, {
      kiolec: validated.kiolec,
      kiolecBase64: validated.kiolecBase64,
      durationMs: validated.durationMs,
      stagedAt: now,
    });
    return {
      id,
      format: 'kiolec_v2',
      pcm: Buffer.alloc(0),
      kiolec: validated.kiolec,
      kiolecBase64: validated.kiolecBase64,
      durationMs: validated.durationMs,
    };
  }

  const pcm = audio.pcm;
  if (!pcm || pcm.length === 0 || pcm.length % FRAME_BYTES !== 0) {
    throw new Error('Robot speech PCM must contain complete 640-byte frames');
  }
  cleanupSpool();
  const id = `speech-${Date.now()}-${randomBytes(6).toString('hex')}`;
  const file = artifactPath(id);
  const temporary = `${file}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
  try {
    fs.writeFileSync(temporary, pcm, { flag: 'wx', mode: 0o600 });
    fs.renameSync(temporary, file);
  } catch (error) {
    try { fs.unlinkSync(temporary); } catch {}
    throw error;
  }
  return { id, format: 'pcm_s16le', pcm, durationMs: audio.durationMs };
}

export function claimRobotSpeech(id: string, inlineKiolecBase64?: string): RobotSpeechArtifact | null {
  if (id.startsWith(INLINE_KIOLEC_PREFIX)) {
    try {
      const decoded = decodeKiolecBase64(id.slice(INLINE_KIOLEC_PREFIX.length));
      const validated = validatePlayableKiolecPacket(decoded);
      return {
        id,
        format: 'kiolec_v2',
        pcm: Buffer.alloc(0),
        kiolec: validated.kiolec,
        kiolecBase64: validated.kiolecBase64,
        durationMs: validated.durationMs,
      };
    } catch {
      return null;
    }
  }

  if (typeof inlineKiolecBase64 === 'string' && inlineKiolecBase64.length > 0) {
    stagedKiolecMemory.delete(id);
    try {
      const decoded = decodeKiolecBase64(inlineKiolecBase64);
      const validated = validatePlayableKiolecPacket(decoded);
      return {
        id,
        format: 'kiolec_v2',
        pcm: Buffer.alloc(0),
        kiolec: validated.kiolec,
        kiolecBase64: validated.kiolecBase64,
        durationMs: validated.durationMs,
      };
    } catch {
      return null;
    }
  }

  if (id.startsWith(KIOLEC_ID_PREFIX)) {
    const entry = stagedKiolecMemory.get(id);
    if (!entry) return null;
    stagedKiolecMemory.delete(id);
    if (Date.now() - entry.stagedAt > ARTIFACT_TTL_MS) return null;
    return {
      id,
      format: 'kiolec_v2',
      pcm: Buffer.alloc(0),
      kiolec: entry.kiolec,
      kiolecBase64: entry.kiolecBase64,
      durationMs: entry.durationMs,
    };
  }

  const file = artifactPath(id);
  const claimed = `${file.slice(0, -4)}.claim-${process.pid}`;
  try {
    fs.renameSync(file, claimed);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  try {
    const pcm = fs.readFileSync(claimed);
    if (pcm.length === 0 || pcm.length % FRAME_BYTES !== 0) {
      throw new Error('Claimed robot speech artifact is invalid');
    }
    return { id, format: 'pcm_s16le', pcm, durationMs: Math.ceil(pcm.length / 32) };
  } finally {
    try { fs.unlinkSync(claimed); } catch {}
  }
}

export function discardRobotSpeech(id: string): void {
  if (id.startsWith(INLINE_KIOLEC_PREFIX) || id.startsWith(KIOLEC_ID_PREFIX)) {
    stagedKiolecMemory.delete(id);
    return;
  }
  try { fs.unlinkSync(artifactPath(id)); } catch {}
}

export const robotSpeechAudioLimits = {
  frameBytes: FRAME_BYTES,
  sampleRateHz: TARGET_SAMPLE_RATE,
};
