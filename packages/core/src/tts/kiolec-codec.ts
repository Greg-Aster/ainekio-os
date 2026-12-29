/**
 * Kiolec v2 ("KLC2") Bijective Melodic-Formant Wire Codec
 *
 * Canonical TypeScript mirror of `../Ainekio/Slave/software/core/src/kiolec.c`.
 *
 * Wire packet layout:
 *   Offset 0..3 : ASCII magic "KLC2" (0x4B, 0x4C, 0x43, 0x32)
 *   Offset 4    : version_flags (bits 7..4 = version 2; bit 0 = affect_active;
 *                 bit 1 = inner_mode; bits 3..2 = reserved 0)
 *   Offset 5    : root_midi_q2 (0..160 quarter-semitones above MIDI 36 C2;
 *                 default 88 -> MIDI 58.0 Bb3 = 233.08 Hz)
 *   Offset 6    : tempo_scale_q6 (32..128 -> 0.50x..2.00x; default 64 = 1.00x)
 *   Offset 7    : warmth_tilt_q7 (0..128 F2 brightness tilt; default 64)
 *   Offset 8..9 : cell_count (uint16 little-endian, 0..680)
 *   Offset 10   : preset (4 bits), valence (2), arousal (2)
 *   Offset 11   : tract scale Q6 (51..80)
 *   Offset 12.. : ceil(cell_count * 6 / 8) MSB-first bit-packed 6-bit cells
 *                 (unused trailing bits in the final byte MUST be 0).
 *
 * Cell coordinate convention for each 6-bit cell c in [0..63]:
 *   - row = (c >> 3) & 0x07 is the reversible token row ID (0..7) in the
 *     bijective 8x8 lookup table (NOT the sung pitch).
 *   - v   = c & 0x07 is the vowel/nasal formant affinity column (0..7).
 *   - Sung pentatonic pitch p (0..7, Major Pentatonic [0,2,4,7,9,12,14,16] st)
 *     comes EXCLUSIVELY from the deterministic syllable-prosody coalescer.
 */

import { KIOLEC_FACES, type KiolecConfig, type TTSAffectScalars } from './interface.js';

export const KIOLEC_VERSION = 2;
export const KIOLEC_HEADER_BYTES = 12;
export const KIOLEC_MAX_CELLS = 680;
export const KIOLEC_MAX_PACKED_BYTES = Math.floor((KIOLEC_MAX_CELLS * 6 + 7) / 8); // 510
export const KIOLEC_MAX_PACKET_BYTES = KIOLEC_HEADER_BYTES + KIOLEC_MAX_PACKED_BYTES; // 522
export const KIOLEC_MAX_BASE64_CHARS = Math.floor((KIOLEC_MAX_PACKET_BYTES + 2) / 3) * 4; // 696
export const KIOLEC_MAX_SYLLABLES = KIOLEC_MAX_CELLS;

export const KIOLEC_SAMPLE_RATE_HZ = 16_000;
export const KIOLEC_BLOCK_MS = 20;
export const KIOLEC_BLOCK_SAMPLES = 320;

export const KIOLEC_FLAG_AFFECT_ACTIVE = 1 << 0;
export const KIOLEC_FLAG_INNER_MODE = 1 << 1;
export const KIOLEC_KNOWN_FLAGS = KIOLEC_FLAG_AFFECT_ACTIVE | KIOLEC_FLAG_INNER_MODE;

export const KIOLEC_DEFAULT_ROOT_MIDI_Q2 = 88;
export const KIOLEC_MAX_ROOT_MIDI_Q2 = 160;
export const KIOLEC_DEFAULT_TEMPO_Q6 = 64;
export const KIOLEC_MIN_TEMPO_Q6 = 32;
export const KIOLEC_MAX_TEMPO_Q6 = 128;
export const KIOLEC_DEFAULT_WARMTH_Q7 = 64;
export const KIOLEC_MAX_WARMTH_Q7 = 128;

export const CELL_SHIFT_UP = 60;
export const CELL_CAPS_LK = 61;
export const CELL_SYM_ASC = 62;
export const CELL_UTF8_RAW = 63;

export type KiolecErrorCode = 'ERR_ARG' | 'ERR_CAPACITY' | 'ERR_UTF8' | 'ERR_HEADER' | 'ERR_CORRUPT';

export class KiolecCodecError extends Error {
  constructor(public readonly code: KiolecErrorCode, message: string) {
    super(message);
    this.name = 'KiolecCodecError';
  }
}

export interface KiolecHeaderOptions {
  expressiveState?: number;
  tractScaleQ6?: number;
  flags?: number;
  rootMidiQ2?: number;
  tempoScaleQ6?: number;
  warmthTiltQ7?: number;
}

export interface KiolecHeader {
  flags: number;
  rootMidiQ2: number;
  tempoScaleQ6: number;
  warmthTiltQ7: number;
  expressiveState: number;
  tractScaleQ6: number;
  cellCount: number;
}

export interface KiolecSyllable {
  pitchDegree: number;
  formant: number;
  cell: number;
  flags: number;
  ms: number;
  bend: number;
  pause: number;
}

export const DEFAULT_KIOLEC_CONFIG: Readonly<KiolecConfig> = Object.freeze({
  rootMidiQ2: KIOLEC_DEFAULT_ROOT_MIDI_Q2,
  tempoScaleQ6: KIOLEC_DEFAULT_TEMPO_Q6,
  warmthTiltQ7: KIOLEC_DEFAULT_WARMTH_Q7,
  tractScaleQ6: 64,
  affectModulation: true,
  outputFormat: 'wav',
});

const PRIMARY_TOKENS: readonly string[] = [
  'a', 'e', 'i', 'o', 'u', 'the', 'm', 'n',
  'an', 'er', 'in', 'on', 'ou', 'th', 'l', 'r',
  'b', 'ea', 'ing', 'or', 'to', 'he', 'w', 'y',
  'c', 'en', 'd', 'f', 'g', 're', 'h', 'j',
  'k', 'p', 'q', 's', 't', 'st', 'v', 'nd',
  'x', 'z', '0', '1', '2', '3', '4', '5',
  '6', '7', '8', '9', ' ', '.', ',', '?',
  '!', "'", '-', '\n',
];

const DIGRAPH_CELLS = new Uint8Array([8, 9, 10, 11, 12, 13, 17, 19, 20, 21, 25, 29, 37, 39]);

/** Sorted ASCII table for cell 62 (SYM_ASC): \t, \r, and 26 printable ASCII punctuation bytes not in 00..58. */
const SYM_ASCII = new Uint8Array([
  0x09, 0x0d, 0x22, 0x23, 0x24, 0x25, 0x26, 0x28, 0x29, 0x2a,
  0x2b, 0x2f, 0x3a, 0x3b, 0x3c, 0x3d, 0x3e, 0x40, 0x5b, 0x5c,
  0x5d, 0x5e, 0x5f, 0x60, 0x7b, 0x7c, 0x7d, 0x7e,
]);

const clampInt = (val: number, min: number, max: number) => Math.min(max, Math.max(min, Math.round(val)));
const clampFloat = (val: number, min: number, max: number) => Math.min(max, Math.max(min, val));
const isAsciiUpper = (b: number) => b >= 0x41 && b <= 0x5a;
const isAsciiLower = (b: number) => b >= 0x61 && b <= 0x7a;
const isSingleLowerCell = (cell: number) => cell < 42 && PRIMARY_TOKENS[cell]!.length === 1;

export function defaultKiolecHeader(): KiolecHeader {
  return {
    flags: 0,
    rootMidiQ2: KIOLEC_DEFAULT_ROOT_MIDI_Q2,
    tempoScaleQ6: KIOLEC_DEFAULT_TEMPO_Q6,
    warmthTiltQ7: KIOLEC_DEFAULT_WARMTH_Q7,
    expressiveState: 0,
    tractScaleQ6: 64,
    cellCount: 0,
  };
}

export function resolveKiolecHeaderOptions(
  config: Partial<KiolecConfig> | undefined,
  options?: { speakingRate?: number; innerMode?: boolean; affect?: TTSAffectScalars },
): Required<KiolecHeaderOptions> {
  let flags = 0;
  let expressiveState = KIOLEC_FACES.indexOf(config?.facePreset ?? 'auto') << 4;
  const tractScaleQ6 = config?.tractScaleQ6 ?? 64;
  let rootMidiQ2 = typeof config?.rootMidiQ2 === 'number' && Number.isFinite(config.rootMidiQ2)
    ? clampInt(config.rootMidiQ2, 0, KIOLEC_MAX_ROOT_MIDI_Q2) : KIOLEC_DEFAULT_ROOT_MIDI_Q2;
  let tempoScaleQ6 = typeof config?.tempoScaleQ6 === 'number' && Number.isFinite(config.tempoScaleQ6)
    ? clampInt(config.tempoScaleQ6, KIOLEC_MIN_TEMPO_Q6, KIOLEC_MAX_TEMPO_Q6) : KIOLEC_DEFAULT_TEMPO_Q6;
  let warmthTiltQ7 = typeof config?.warmthTiltQ7 === 'number' && Number.isFinite(config.warmthTiltQ7)
    ? clampInt(config.warmthTiltQ7, 0, KIOLEC_MAX_WARMTH_Q7) : KIOLEC_DEFAULT_WARMTH_Q7;

  if (typeof options?.speakingRate === 'number' && Number.isFinite(options.speakingRate) && options.speakingRate > 0) {
    tempoScaleQ6 = clampInt(tempoScaleQ6 * options.speakingRate, KIOLEC_MIN_TEMPO_Q6, KIOLEC_MAX_TEMPO_Q6);
  }

  const affect = config?.affectModulation !== false ? options?.affect : undefined;
  if (affect && [affect.valence, affect.arousal, affect.socialWarmth, affect.restlessness, affect.cognitiveLoad]
    .some(v => typeof v === 'number' && Number.isFinite(v))) {
    flags |= KIOLEC_FLAG_AFFECT_ACTIVE;
    const valence = typeof affect.valence === 'number' && Number.isFinite(affect.valence) ? clampFloat(affect.valence, -1, 1) : 0;
    const arousal = typeof affect.arousal === 'number' && Number.isFinite(affect.arousal) ? clampFloat(affect.arousal, 0, 1) : 0.35;
    const warmth = typeof affect.socialWarmth === 'number' && Number.isFinite(affect.socialWarmth) ? clampFloat(affect.socialWarmth, 0, 1) : 0.55;
    const restless = typeof affect.restlessness === 'number' && Number.isFinite(affect.restlessness) ? clampFloat(affect.restlessness, 0, 1) : 0.15;
    const load = typeof affect.cognitiveLoad === 'number' && Number.isFinite(affect.cognitiveLoad) ? clampFloat(affect.cognitiveLoad, 0, 1) : 0.20;

    expressiveState |= (Math.round((valence + 1) * 1.5) << 2) | Math.round(arousal * 3);
    rootMidiQ2 = clampInt(rootMidiQ2 + valence * 4 + (arousal - 0.35) * 4, 0, KIOLEC_MAX_ROOT_MIDI_Q2);
    tempoScaleQ6 = clampInt(tempoScaleQ6 + (arousal - 0.35) * 12 + (restless - 0.15) * 6 - (load - 0.20) * 6, KIOLEC_MIN_TEMPO_Q6, KIOLEC_MAX_TEMPO_Q6);
    warmthTiltQ7 = clampInt(warmthTiltQ7 + (warmth - 0.55) * 24 + valence * 12, 0, KIOLEC_MAX_WARMTH_Q7);
  }

  if (options?.innerMode === true) {
    flags |= KIOLEC_FLAG_INNER_MODE;
    rootMidiQ2 = clampInt(rootMidiQ2 - 4, 0, KIOLEC_MAX_ROOT_MIDI_Q2);
    tempoScaleQ6 = clampInt(Math.round(tempoScaleQ6 * 0.875), KIOLEC_MIN_TEMPO_Q6, KIOLEC_MAX_TEMPO_Q6);
    warmthTiltQ7 = clampInt(Math.round(warmthTiltQ7 * 0.75), 0, KIOLEC_MAX_WARMTH_Q7);
  }
  return { flags, rootMidiQ2, tempoScaleQ6, warmthTiltQ7, expressiveState, tractScaleQ6 };
}

function findSingleLowerCell(ch: number): number {
  for (let c = 0; c < 42; c += 1) {
    const tok = PRIMARY_TOKENS[c]!;
    if (tok.length === 1 && tok.charCodeAt(0) === ch) return c;
  }
  return -1;
}

function findDirectNonletterCell(b: number): number {
  for (let c = 42; c < 60; c += 1) {
    const tok = PRIMARY_TOKENS[c]!;
    if (tok.length === 1 && tok.charCodeAt(0) === b) return c;
  }
  return -1;
}

function findSymAsciiIndex(b: number): number {
  for (let i = 0; i < SYM_ASCII.length; i += 1) {
    if (SYM_ASCII[i] === b) return i;
  }
  return -1;
}

function matchLowercaseNgram(bytes: Uint8Array, offset: number): { cell: number; matchedLen: number } {
  const remaining = bytes.length - offset;
  if (remaining >= 3 && isAsciiLower(bytes[offset]!) && isAsciiLower(bytes[offset + 1]!) && isAsciiLower(bytes[offset + 2]!)) {
    if (bytes[offset] === 0x74 && bytes[offset + 1] === 0x68 && bytes[offset + 2] === 0x65) return { cell: 5, matchedLen: 3 };
    if (bytes[offset] === 0x69 && bytes[offset + 1] === 0x6e && bytes[offset + 2] === 0x67) return { cell: 18, matchedLen: 3 };
  }
  if (remaining >= 2 && isAsciiLower(bytes[offset]!) && isAsciiLower(bytes[offset + 1]!)) {
    for (let i = 0; i < DIGRAPH_CELLS.length; i += 1) {
      const c = DIGRAPH_CELLS[i]!;
      const tok = PRIMARY_TOKENS[c]!;
      if (tok.charCodeAt(0) === bytes[offset] && tok.charCodeAt(1) === bytes[offset + 1]) return { cell: c, matchedLen: 2 };
    }
  }
  return { cell: findSingleLowerCell(bytes[offset]!), matchedLen: 1 };
}

function validateUtf8Sequence(bytes: Uint8Array, offset: number): number {
  const remaining = bytes.length - offset;
  if (remaining <= 0) return 0;
  const b0 = bytes[offset]!;
  if (b0 < 0x80) return 1;
  if ((b0 & 0xe0) === 0xc0) {
    if (remaining < 2 || (bytes[offset + 1]! & 0xc0) !== 0x80) return 0;
    const cp = ((b0 & 0x1f) << 6) | (bytes[offset + 1]! & 0x3f);
    return cp >= 0x80 ? 2 : 0;
  }
  if ((b0 & 0xf0) === 0xe0) {
    if (remaining < 3 || (bytes[offset + 1]! & 0xc0) !== 0x80 || (bytes[offset + 2]! & 0xc0) !== 0x80) return 0;
    const cp = ((b0 & 0x0f) << 12) | ((bytes[offset + 1]! & 0x3f) << 6) | (bytes[offset + 2]! & 0x3f);
    return cp >= 0x800 && (cp < 0xd800 || cp > 0xdfff) ? 3 : 0;
  }
  if ((b0 & 0xf8) === 0xf0) {
    if (remaining < 4 || (bytes[offset + 1]! & 0xc0) !== 0x80 || (bytes[offset + 2]! & 0xc0) !== 0x80 || (bytes[offset + 3]! & 0xc0) !== 0x80) return 0;
    const cp = ((b0 & 0x07) << 18) | ((bytes[offset + 1]! & 0x3f) << 12) | ((bytes[offset + 2]! & 0x3f) << 6) | (bytes[offset + 3]! & 0x3f);
    return cp >= 0x10000 && cp <= 0x10ffff ? 4 : 0;
  }
  return 0;
}

function stringToValidatedUtf8(text: string): Uint8Array {
  for (let i = 0; i < text.length; i += 1) {
    const cu = text.charCodeAt(i);
    if (cu >= 0xd800 && cu <= 0xdbff) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) throw new KiolecCodecError('ERR_UTF8', 'Unpaired high UTF-16 surrogate');
      i += 1;
    } else if (cu >= 0xdc00 && cu <= 0xdfff) {
      throw new KiolecCodecError('ERR_UTF8', 'Unpaired low UTF-16 surrogate');
    }
  }
  return Buffer.from(text, 'utf8');
}

export function unpackKiolecCell(packed: Uint8Array, packedOffset: number, index: number): number {
  const bitOffset = index * 6;
  const byteIdx = packedOffset + (bitOffset >>> 3);
  const shift = bitOffset & 7;
  if (shift <= 2) return (packed[byteIdx]! >>> (2 - shift)) & 0x3f;
  const hiBits = 8 - shift;
  const loBits = 6 - hiBits;
  const hi = packed[byteIdx]! & ((1 << hiBits) - 1);
  const lo = packed[byteIdx + 1]! >>> (8 - loBits);
  return ((hi << loBits) | lo) & 0x3f;
}

function packCells(cells: Uint8Array, cellCount: number, out: Uint8Array, outOffset: number): void {
  const packedBytes = Math.floor((cellCount * 6 + 7) / 8);
  out.fill(0, outOffset, outOffset + packedBytes);
  for (let i = 0; i < cellCount; i += 1) {
    const val = cells[i]! & 0x3f;
    const bitOffset = i * 6;
    const byteIdx = outOffset + (bitOffset >>> 3);
    const shift = bitOffset & 7;
    if (shift <= 2) {
      out[byteIdx]! |= val << (2 - shift);
    } else {
      const loBits = 6 - (8 - shift);
      out[byteIdx]! |= val >>> loBits;
      out[byteIdx + 1]! |= (val << (8 - loBits)) & 0xff;
    }
  }
}

export function encodeKiolec(input: string | Uint8Array, options?: KiolecHeaderOptions): Buffer {
  const bytes = typeof input === 'string' ? stringToValidatedUtf8(input) : input;
  const expressiveState = options?.expressiveState ?? 0;
  const tractScaleQ6 = options?.tractScaleQ6 ?? 64;
  const flags = options?.flags ?? 0;
  const rootMidiQ2 = options?.rootMidiQ2 ?? KIOLEC_DEFAULT_ROOT_MIDI_Q2;
  const tempoScaleQ6 = options?.tempoScaleQ6 ?? KIOLEC_DEFAULT_TEMPO_Q6;
  const warmthTiltQ7 = options?.warmthTiltQ7 ?? KIOLEC_DEFAULT_WARMTH_Q7;

  if (
    !Number.isInteger(expressiveState) || expressiveState < 0 || expressiveState > 0x8f
    || !Number.isInteger(tractScaleQ6) || tractScaleQ6 < 51 || tractScaleQ6 > 80
    || !Number.isInteger(flags) || flags < 0 || (flags & ~KIOLEC_KNOWN_FLAGS) !== 0
    || !Number.isInteger(rootMidiQ2) || rootMidiQ2 < 0 || rootMidiQ2 > KIOLEC_MAX_ROOT_MIDI_Q2
    || !Number.isInteger(tempoScaleQ6) || tempoScaleQ6 < KIOLEC_MIN_TEMPO_Q6 || tempoScaleQ6 > KIOLEC_MAX_TEMPO_Q6
    || !Number.isInteger(warmthTiltQ7) || warmthTiltQ7 < 0 || warmthTiltQ7 > KIOLEC_MAX_WARMTH_Q7
  ) {
    throw new KiolecCodecError('ERR_HEADER', 'Invalid KLC2 header options');
  }

  const cells = new Uint8Array(KIOLEC_MAX_CELLS);
  let cellCount = 0;
  const push = (cell: number) => {
    if (cellCount >= KIOLEC_MAX_CELLS) throw new KiolecCodecError('ERR_CAPACITY', 'Text exceeds KLC2 680-cell capacity');
    cells[cellCount++] = cell & 0x3f;
  };

  let i = 0;
  while (i < bytes.length) {
    const b = bytes[i]!;
    if (isAsciiUpper(b)) {
      let run = 1;
      while (i + run < bytes.length && isAsciiUpper(bytes[i + run]!)) run += 1;
      if (run >= 2) {
        push(CELL_CAPS_LK);
        for (let k = 0; k < run; k += 1) {
          const lc = findSingleLowerCell(bytes[i + k]! + 32);
          if (lc < 0) throw new KiolecCodecError('ERR_CAPACITY', 'Unmapped uppercase letter');
          push(lc);
        }
        i += run;
        if (i < bytes.length && isAsciiLower(bytes[i]!)) push(CELL_CAPS_LK);
      } else {
        const lc = findSingleLowerCell(b + 32);
        if (lc < 0) throw new KiolecCodecError('ERR_CAPACITY', 'Unmapped uppercase letter');
        push(CELL_SHIFT_UP);
        push(lc);
        i += 1;
      }
      continue;
    }
    if (isAsciiLower(b)) {
      const { cell, matchedLen } = matchLowercaseNgram(bytes, i);
      if (cell < 0) throw new KiolecCodecError('ERR_CAPACITY', 'Unmapped lowercase letter');
      push(cell);
      i += matchedLen;
      continue;
    }
    const direct = findDirectNonletterCell(b);
    if (direct >= 0) { push(direct); i += 1; continue; }
    const symIdx = findSymAsciiIndex(b);
    if (symIdx >= 0) { push(CELL_SYM_ASC); push(symIdx); i += 1; continue; }

    const utf8Len = validateUtf8Sequence(bytes, i);
    if (utf8Len === 0) throw new KiolecCodecError('ERR_UTF8', 'Invalid UTF-8 byte sequence');
    push(CELL_UTF8_RAW);
    if (utf8Len === 1) {
      const b0 = bytes[i]!;
      push(b0 >>> 2); push((b0 & 0x03) << 4);
    } else if (utf8Len === 2) {
      const b0 = bytes[i]!, b1 = bytes[i + 1]!;
      push(b0 >>> 2); push(((b0 & 0x03) << 4) | (b1 >>> 4)); push((b1 & 0x0f) << 2);
    } else if (utf8Len === 3) {
      const b0 = bytes[i]!, b1 = bytes[i + 1]!, b2 = bytes[i + 2]!;
      push(b0 >>> 2); push(((b0 & 0x03) << 4) | (b1 >>> 4)); push(((b1 & 0x0f) << 2) | (b2 >>> 6)); push(b2 & 0x3f);
    } else {
      const b0 = bytes[i]!, b1 = bytes[i + 1]!, b2 = bytes[i + 2]!, b3 = bytes[i + 3]!;
      push(b0 >>> 2); push(((b0 & 0x03) << 4) | (b1 >>> 4)); push(((b1 & 0x0f) << 2) | (b2 >>> 6)); push(b2 & 0x3f);
      push(b3 >>> 2); push((b3 & 0x03) << 4);
    }
    i += utf8Len;
  }

  const packedBytes = Math.floor((cellCount * 6 + 7) / 8);
  const packet = Buffer.alloc(KIOLEC_HEADER_BYTES + packedBytes);
  packet[0] = 0x4b; packet[1] = 0x4c; packet[2] = 0x43; packet[3] = 0x32;
  packet[4] = (KIOLEC_VERSION << 4) | (flags & KIOLEC_KNOWN_FLAGS);
  packet[5] = rootMidiQ2; packet[6] = tempoScaleQ6; packet[7] = warmthTiltQ7;
  packet[8] = cellCount & 0xff; packet[9] = (cellCount >>> 8) & 0xff;
  packet[10] = expressiveState; packet[11] = tractScaleQ6;
  packCells(cells, cellCount, packet, KIOLEC_HEADER_BYTES);
  return packet;
}

function decodeInternal(packet: Uint8Array, writeOutput: boolean): { header: KiolecHeader; text: string } {
  if (!packet || packet.length < KIOLEC_HEADER_BYTES) throw new KiolecCodecError('ERR_HEADER', 'KLC2 packet too short');
  if (packet[0] !== 0x4b || packet[1] !== 0x4c || packet[2] !== 0x43 || packet[3] !== 0x32) {
    throw new KiolecCodecError('ERR_HEADER', 'Invalid KLC2 magic');
  }
  const ver = packet[4]! >>> 4;
  const flags = packet[4]! & 0x0f;
  if (ver !== KIOLEC_VERSION || (flags & ~KIOLEC_KNOWN_FLAGS) !== 0) {
    throw new KiolecCodecError('ERR_HEADER', 'Unsupported KLC2 version or flags');
  }
  const rootMidiQ2 = packet[5]!;
  const tempoScaleQ6 = packet[6]!;
  const warmthTiltQ7 = packet[7]!;
  const expressiveState = packet[10]!;
  const tractScaleQ6 = packet[11]!;
  if (expressiveState > 0x8f || tractScaleQ6 < 51 || tractScaleQ6 > 80
    || rootMidiQ2 > KIOLEC_MAX_ROOT_MIDI_Q2 || tempoScaleQ6 < KIOLEC_MIN_TEMPO_Q6
    || tempoScaleQ6 > KIOLEC_MAX_TEMPO_Q6 || warmthTiltQ7 > KIOLEC_MAX_WARMTH_Q7) {
    throw new KiolecCodecError('ERR_HEADER', 'KLC2 header parameter out of range');
  }
  const cellCount = packet[8]! | (packet[9]! << 8);
  if (cellCount > KIOLEC_MAX_CELLS) throw new KiolecCodecError('ERR_HEADER', 'KLC2 cell_count exceeds 680');
  const packedBytes = Math.floor((cellCount * 6 + 7) / 8);
  if (packet.length !== KIOLEC_HEADER_BYTES + packedBytes) {
    throw new KiolecCodecError('ERR_HEADER', 'KLC2 packet byte length does not match cell_count');
  }
  const tailBits = packedBytes * 8 - cellCount * 6;
  if (tailBits > 0 && packedBytes > 0 && (packet[KIOLEC_HEADER_BYTES + packedBytes - 1]! & ((1 << tailBits) - 1)) !== 0) {
    throw new KiolecCodecError('ERR_CORRUPT', 'Non-zero KLC2 trailing padding bits');
  }

  let shiftNext = false;
  let capsLock = false;
  const outBytes: number[] = [];
  const rawScratch = new Uint8Array(4);
  let idx = 0;

  while (idx < cellCount) {
    const cell = unpackKiolecCell(packet, KIOLEC_HEADER_BYTES, idx++);
    if (shiftNext) {
      if (!isSingleLowerCell(cell)) throw new KiolecCodecError('ERR_CORRUPT', 'SHIFT_UP must precede single letter');
      if (writeOutput) outBytes.push(PRIMARY_TOKENS[cell]!.charCodeAt(0) - 32);
      shiftNext = false;
      continue;
    }
    if (cell === CELL_SHIFT_UP) {
      if (capsLock) throw new KiolecCodecError('ERR_CORRUPT', 'SHIFT_UP inside CAPS_LK');
      shiftNext = true;
      continue;
    }
    if (cell === CELL_CAPS_LK) { capsLock = !capsLock; continue; }
    if (cell < 42) {
      if (capsLock) {
        if (!isSingleLowerCell(cell)) throw new KiolecCodecError('ERR_CORRUPT', 'Multi-letter ngram inside CAPS_LK');
        if (writeOutput) outBytes.push(PRIMARY_TOKENS[cell]!.charCodeAt(0) - 32);
      } else if (writeOutput) {
        const tok = PRIMARY_TOKENS[cell]!;
        for (let k = 0; k < tok.length; k += 1) outBytes.push(tok.charCodeAt(k));
      }
      continue;
    }
    if (cell < 60) {
      capsLock = false;
      if (writeOutput) outBytes.push(PRIMARY_TOKENS[cell]!.charCodeAt(0));
      continue;
    }
    if (cell === CELL_SYM_ASC) {
      capsLock = false;
      if (idx >= cellCount) throw new KiolecCodecError('ERR_CORRUPT', 'Truncated SYM_ASC');
      const sym = unpackKiolecCell(packet, KIOLEC_HEADER_BYTES, idx++);
      if (sym >= SYM_ASCII.length) throw new KiolecCodecError('ERR_CORRUPT', 'SYM_ASC index out of range');
      if (writeOutput) outBytes.push(SYM_ASCII[sym]!);
      continue;
    }

    capsLock = false;
    if (idx + 2 > cellCount) throw new KiolecCodecError('ERR_CORRUPT', 'Truncated UTF8_RAW');
    const s0 = unpackKiolecCell(packet, KIOLEC_HEADER_BYTES, idx++);
    const s1 = unpackKiolecCell(packet, KIOLEC_HEADER_BYTES, idx++);
    const b0 = ((s0 << 2) | (s1 >>> 4)) & 0xff;
    let rawLen = 0;
    if (b0 < 0x80) {
      if ((s1 & 0x0f) !== 0) throw new KiolecCodecError('ERR_CORRUPT', 'Non-zero UTF8_RAW 1-byte pad');
      rawScratch[0] = b0; rawLen = 1;
    } else if ((b0 & 0xe0) === 0xc0) {
      if (idx + 1 > cellCount) throw new KiolecCodecError('ERR_CORRUPT', 'Truncated 2-byte UTF8_RAW');
      const s2 = unpackKiolecCell(packet, KIOLEC_HEADER_BYTES, idx++);
      if ((s2 & 0x03) !== 0) throw new KiolecCodecError('ERR_CORRUPT', 'Non-zero UTF8_RAW 2-byte pad');
      rawScratch[0] = b0; rawScratch[1] = (((s1 & 0x0f) << 4) | (s2 >>> 2)) & 0xff; rawLen = 2;
    } else if ((b0 & 0xf0) === 0xe0) {
      if (idx + 2 > cellCount) throw new KiolecCodecError('ERR_CORRUPT', 'Truncated 3-byte UTF8_RAW');
      const s2 = unpackKiolecCell(packet, KIOLEC_HEADER_BYTES, idx++);
      const s3 = unpackKiolecCell(packet, KIOLEC_HEADER_BYTES, idx++);
      rawScratch[0] = b0; rawScratch[1] = (((s1 & 0x0f) << 4) | (s2 >>> 2)) & 0xff;
      rawScratch[2] = (((s2 & 0x03) << 6) | s3) & 0xff; rawLen = 3;
    } else if ((b0 & 0xf8) === 0xf0) {
      if (idx + 4 > cellCount) throw new KiolecCodecError('ERR_CORRUPT', 'Truncated 4-byte UTF8_RAW');
      const s2 = unpackKiolecCell(packet, KIOLEC_HEADER_BYTES, idx++);
      const s3 = unpackKiolecCell(packet, KIOLEC_HEADER_BYTES, idx++);
      const s4 = unpackKiolecCell(packet, KIOLEC_HEADER_BYTES, idx++);
      const s5 = unpackKiolecCell(packet, KIOLEC_HEADER_BYTES, idx++);
      if ((s5 & 0x0f) !== 0) throw new KiolecCodecError('ERR_CORRUPT', 'Non-zero UTF8_RAW 4-byte pad');
      rawScratch[0] = b0; rawScratch[1] = (((s1 & 0x0f) << 4) | (s2 >>> 2)) & 0xff;
      rawScratch[2] = (((s2 & 0x03) << 6) | s3) & 0xff; rawScratch[3] = ((s4 << 2) | (s5 >>> 4)) & 0xff; rawLen = 4;
    } else {
      throw new KiolecCodecError('ERR_CORRUPT', 'Invalid UTF8_RAW lead byte');
    }

    if (validateUtf8Sequence(rawScratch.subarray(0, rawLen), 0) !== rawLen) {
      throw new KiolecCodecError('ERR_CORRUPT', 'Invalid decoded UTF-8 sequence in UTF8_RAW');
    }
    if (writeOutput) for (let k = 0; k < rawLen; k += 1) outBytes.push(rawScratch[k]!);
  }

  if (shiftNext) throw new KiolecCodecError('ERR_CORRUPT', 'Dangling trailing SHIFT_UP');
  return {
    header: { flags, rootMidiQ2, tempoScaleQ6, warmthTiltQ7, expressiveState, tractScaleQ6, cellCount },
    text: writeOutput ? Buffer.from(outBytes).toString('utf8') : '',
  };
}

export function validateKiolec(packet: Uint8Array): KiolecHeader {
  return decodeInternal(packet, false).header;
}

export function decodeKiolec(packet: Uint8Array): { text: string; header: KiolecHeader } {
  return decodeInternal(packet, true);
}

const B64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function b64Val(code: number): number {
  if (code >= 0x41 && code <= 0x5a) return code - 0x41;
  if (code >= 0x61 && code <= 0x7a) return code - 0x61 + 26;
  if (code >= 0x30 && code <= 0x39) return code - 0x30 + 52;
  if (code === 0x2b) return 62;
  if (code === 0x2f) return 63;
  return -1;
}

export function encodeKiolecBase64(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i]!;
    const b1 = i + 1 < bytes.length ? bytes[i + 1]! : 0;
    const b2 = i + 2 < bytes.length ? bytes[i + 2]! : 0;
    const triple = (b0 << 16) | (b1 << 8) | b2;
    out += B64_ALPHABET[(triple >>> 18) & 0x3f];
    out += B64_ALPHABET[(triple >>> 12) & 0x3f];
    out += i + 1 < bytes.length ? B64_ALPHABET[(triple >>> 6) & 0x3f] : '=';
    out += i + 2 < bytes.length ? B64_ALPHABET[triple & 0x3f] : '=';
  }
  return out;
}

export function decodeKiolecBase64(b64: string): Buffer {
  if (typeof b64 !== 'string' || b64.length === 0 || (b64.length & 3) !== 0) {
    throw new KiolecCodecError('ERR_CORRUPT', 'Invalid base64 length');
  }
  let pad = 0;
  if (b64.charCodeAt(b64.length - 1) === 0x3d) pad += 1;
  if (b64.charCodeAt(b64.length - 2) === 0x3d) pad += 1;
  const out = Buffer.allocUnsafe((b64.length / 4) * 3 - pad);
  let outIdx = 0;

  for (let i = 0; i < b64.length; i += 4) {
    const last = i + 4 === b64.length;
    const v0 = b64Val(b64.charCodeAt(i));
    const v1 = b64Val(b64.charCodeAt(i + 1));
    if (v0 < 0 || v1 < 0) throw new KiolecCodecError('ERR_CORRUPT', 'Invalid base64 character');
    if (last && pad === 2) {
      if (b64.charCodeAt(i + 2) !== 0x3d || b64.charCodeAt(i + 3) !== 0x3d || (v1 & 0x0f) !== 0) {
        throw new KiolecCodecError('ERR_CORRUPT', 'Invalid 2-char base64 padding');
      }
      out[outIdx++] = (v0 << 2) | (v1 >>> 4);
    } else if (last && pad === 1) {
      const v2 = b64Val(b64.charCodeAt(i + 2));
      if (v2 < 0 || b64.charCodeAt(i + 3) !== 0x3d || (v2 & 0x03) !== 0) {
        throw new KiolecCodecError('ERR_CORRUPT', 'Invalid 1-char base64 padding');
      }
      out[outIdx++] = (v0 << 2) | (v1 >>> 4);
      out[outIdx++] = ((v1 & 0x0f) << 4) | (v2 >>> 2);
    } else {
      if (b64.charCodeAt(i + 2) === 0x3d || b64.charCodeAt(i + 3) === 0x3d) {
        throw new KiolecCodecError('ERR_CORRUPT', 'Unexpected mid-stream base64 padding');
      }
      const v2 = b64Val(b64.charCodeAt(i + 2));
      const v3 = b64Val(b64.charCodeAt(i + 3));
      if (v2 < 0 || v3 < 0) throw new KiolecCodecError('ERR_CORRUPT', 'Invalid base64 character');
      out[outIdx++] = (v0 << 2) | (v1 >>> 4);
      out[outIdx++] = ((v1 & 0x0f) << 4) | (v2 >>> 2);
      out[outIdx++] = ((v2 & 0x03) << 6) | v3;
    }
  }
  return out;
}

export { coalesceKiolec, kiolecDurationMs } from './kiolec-coalescer.js';
