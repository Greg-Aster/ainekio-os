import {
  robotSpeechAudioLimits,
  type RobotSpeechArtifact,
} from '@metahuman/core';

export const ROBOT_SPEECH_MAGIC = Buffer.from('AIKSPK01', 'ascii');
const MAX_METADATA_BYTES = 4 * 1024;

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
  const baseMetadata = {
    type: 'audio.speech',
    version: 1,
    sessionId: params.sessionId,
    actionId: params.actionId,
    speechId: params.artifact.id,
    format: 'pcm_s16le',
    sampleRateHz: robotSpeechAudioLimits.sampleRateHz,
    channels: 1,
    frameBytes: robotSpeechAudioLimits.frameBytes,
    durationMs: Math.round(params.durationMs),
    pcmBytes: params.artifact.pcm.length,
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
    params.artifact.pcm,
  ]);
}
