import {
  KIOLEC_HEADER_BYTES,
  KIOLEC_MAX_PACKET_BYTES,
  kiolecDurationMs,
  robotSpeechAudioLimits,
  validateKiolec,
  type RobotSpeechArtifact,
  type RobotSpeechFormat,
} from '@metahuman/core';

export const ROBOT_SPEECH_MAGIC = Buffer.from('AIKSPK01', 'ascii');
const SPEECH_HEADER_BYTES = ROBOT_SPEECH_MAGIC.length + 4;
const MAX_METADATA_BYTES = 4 * 1024;
const SAFE_WIRE_IDENTIFIER_RE = /^[a-zA-Z0-9_-]{1,160}$/;

export interface ParsedRobotSpeechMessage {
  metadata: Record<string, unknown> & {
    type: 'audio.speech';
    version: 1;
    sessionId: string;
    actionId: string;
    speechId: string;
    format: RobotSpeechFormat;
    sampleRateHz: number;
    channels: number;
    durationMs: number;
    frameBytes?: number;
    pcmBytes?: number;
    kiolecBytes?: number;
    text?: string;
    utteranceId?: string;
    executionId?: string;
    beatIndex?: number;
    chunkIndex?: number;
    chunkCount?: number;
  };
  payload: Buffer;
}

function resolveWireSpeechId(artifactId: string, actionId: string): string {
  if (SAFE_WIRE_IDENTIFIER_RE.test(artifactId)) {
    return artifactId;
  }
  if (artifactId.startsWith('klc2:')) {
    const fallback = `speech-klc2-${actionId.replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 120)}`;
    if (SAFE_WIRE_IDENTIFIER_RE.test(fallback)) return fallback;
  }
  throw new Error('Robot speech transport requires a safe speech identifier');
}

export function encodeRobotSpeechMessage(params: {
  sessionId: string;
  actionId: string;
  durationMs: number;
  artifact: RobotSpeechArtifact;
  text?: string;
  utteranceId?: string;
  executionId?: string;
  beatIndex?: number;
  chunkIndex?: number;
  chunkCount?: number;
}): Buffer {
  if (!params.sessionId.trim() || !params.actionId.trim()) {
    throw new Error('Robot speech transport requires session and action IDs');
  }
  if (
    !Number.isFinite(params.durationMs)
    || params.durationMs <= 0
  ) {
    throw new Error('Robot speech duration is outside the supported range');
  }

  const isKiolec = params.artifact.format === 'kiolec_v2'
    || (params.artifact.kiolec !== undefined
      && params.artifact.kiolec.length > 0
      && (!params.artifact.pcm || params.artifact.pcm.length === 0));

  const correlationFields = {
    ...(typeof params.utteranceId === 'string' && params.utteranceId.trim()
      ? { utteranceId: params.utteranceId.trim() }
      : {}),
    ...(typeof params.executionId === 'string' && params.executionId.trim()
      ? { executionId: params.executionId.trim() }
      : {}),
    ...(typeof params.beatIndex === 'number' && Number.isInteger(params.beatIndex) && params.beatIndex >= 0
      ? { beatIndex: params.beatIndex }
      : {}),
    ...(typeof params.chunkIndex === 'number' && Number.isInteger(params.chunkIndex) && params.chunkIndex >= 0
      ? { chunkIndex: params.chunkIndex }
      : {}),
    ...(typeof params.chunkCount === 'number' && Number.isInteger(params.chunkCount) && params.chunkCount >= 1
      ? { chunkCount: params.chunkCount }
      : {}),
  };

  let baseMetadata: Record<string, unknown>;
  let binaryPayload: Buffer;

  if (isKiolec) {
    const rawKiolec = params.artifact.kiolec;
    if (
      !rawKiolec
      || rawKiolec.length <= KIOLEC_HEADER_BYTES
      || rawKiolec.length > KIOLEC_MAX_PACKET_BYTES
    ) {
      throw new Error('Robot kiolec_v2 speech payload size is outside KLC2 bounds');
    }
    const header = validateKiolec(rawKiolec);
    if (header.cellCount < 1) {
      throw new Error('Robot kiolec_v2 speech packet must contain at least one cell');
    }
    const computedDurationMs = kiolecDurationMs(rawKiolec);
    const roundedDurationMs = Math.round(params.durationMs);
    if (computedDurationMs <= 0 || roundedDurationMs !== computedDurationMs) {
      throw new Error(`Robot kiolec_v2 speech duration mismatch (${roundedDurationMs} != ${computedDurationMs})`);
    }
    binaryPayload = Buffer.isBuffer(rawKiolec) ? rawKiolec : Buffer.from(rawKiolec);
    baseMetadata = {
      type: 'audio.speech',
      version: 1,
      sessionId: params.sessionId,
      actionId: params.actionId,
      speechId: resolveWireSpeechId(params.artifact.id, params.actionId),
      format: 'kiolec_v2',
      sampleRateHz: robotSpeechAudioLimits.sampleRateHz,
      channels: 1,
      durationMs: computedDurationMs,
      kiolecBytes: binaryPayload.length,
      ...correlationFields,
    };
  } else {
    const pcm = params.artifact.pcm;
    if (!pcm || pcm.length === 0 || pcm.length % robotSpeechAudioLimits.frameBytes !== 0) {
      throw new Error('Robot pcm_s16le speech payload must contain complete 640-byte frames');
    }
    binaryPayload = pcm;
    baseMetadata = {
      type: 'audio.speech',
      version: 1,
      sessionId: params.sessionId,
      actionId: params.actionId,
      speechId: resolveWireSpeechId(params.artifact.id, params.actionId),
      format: 'pcm_s16le',
      sampleRateHz: robotSpeechAudioLimits.sampleRateHz,
      channels: 1,
      frameBytes: robotSpeechAudioLimits.frameBytes,
      durationMs: Math.round(params.durationMs),
      pcmBytes: binaryPayload.length,
      ...correlationFields,
    };
  }

  const baseBuffer = Buffer.from(JSON.stringify(baseMetadata), 'utf8');
  if (baseBuffer.length > MAX_METADATA_BYTES) {
    throw new Error('Robot speech metadata exceeds its size limit');
  }
  const encodeWithText = (text: string): Buffer => Buffer.from(
    JSON.stringify({ ...baseMetadata, text }),
    'utf8',
  );
  let metadata: Buffer = baseBuffer;
  const trimmedText = typeof params.text === 'string' ? params.text.trim() : '';
  if (trimmedText) {
    const full = encodeWithText(trimmedText);
    if (full.length <= MAX_METADATA_BYTES) {
      metadata = full;
    } else {
      const codePoints = Array.from(trimmedText);
      let low = 0;
      let high = codePoints.length;
      while (low < high) {
        const mid = Math.ceil((low + high) / 2);
        const candidate = encodeWithText(codePoints.slice(0, mid).join(''));
        if (candidate.length <= MAX_METADATA_BYTES) {
          low = mid;
        } else {
          high = mid - 1;
        }
      }
      metadata = low > 0 ? encodeWithText(codePoints.slice(0, low).join('')) : baseBuffer;
    }
  }
  const length = Buffer.allocUnsafe(4);
  length.writeUInt32LE(metadata.length);
  return Buffer.concat([
    ROBOT_SPEECH_MAGIC,
    length,
    metadata,
    binaryPayload,
  ]);
}

export function decodeRobotSpeechMessage(raw: Buffer): ParsedRobotSpeechMessage {
  if (raw.length < SPEECH_HEADER_BYTES || !raw.subarray(0, 8).equals(ROBOT_SPEECH_MAGIC)) {
    throw new Error('Invalid robot speech frame');
  }
  const metadataBytes = raw.readUInt32LE(8);
  if (metadataBytes < 2 || metadataBytes > MAX_METADATA_BYTES || SPEECH_HEADER_BYTES + metadataBytes > raw.length) {
    throw new Error('Invalid robot speech metadata size');
  }
  const metadata = JSON.parse(raw.toString('utf8', SPEECH_HEADER_BYTES, SPEECH_HEADER_BYTES + metadataBytes));
  const payload = raw.subarray(SPEECH_HEADER_BYTES + metadataBytes);
  return { metadata, payload };
}
