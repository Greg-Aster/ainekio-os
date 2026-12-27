/**
 * Kiolec v1 ("KLC1") Deterministic Syllable-Prosody Coalescer
 *
 * Pure-integer TypeScript mirror of `ainekio_kiolec_coalesce` in
 * `../Ainekio/Slave/software/core/src/kiolec.c`.
 *
 * Sung pentatonic pitch `pitchDegree` (0..7, Major Pentatonic [0,2,4,7,9,12,14,16] st)
 * comes EXCLUSIVELY from this syllable-prosody coalescer (never from raw 6-bit cell row IDs).
 */

import {
  CELL_CAPS_LK,
  CELL_SHIFT_UP,
  CELL_SYM_ASC,
  KIOLEC_BLOCK_MS,
  KIOLEC_HEADER_BYTES,
  KIOLEC_MAX_SYLLABLES,
  KIOLEC_SYL_ASPIRATED,
  KIOLEC_SYL_BRIGHT,
  KIOLEC_SYL_HAS_ONSET,
  KIOLEC_SYL_REST,
  KIOLEC_SYL_STRESSED,
  KIOLEC_SYL_WORD_END,
  KiolecCodecError,
  unpackKiolecCell,
  validateKiolec,
  type KiolecHeader,
  type KiolecSyllable,
} from './kiolec-codec.js';

const NUCLEUS_TABLE: Readonly<Record<number, readonly [number, number]>> = {
  0: [0, 4],  // "a"
  1: [1, 4],  // "e"
  2: [2, 4],  // "i"
  3: [3, 4],  // "o"
  4: [4, 4],  // "u"
  5: [5, 3],  // "the"
  8: [0, 5],  // "an"
  9: [1, 5],  // "er"
  10: [2, 5], // "in"
  11: [3, 5], // "on"
  12: [4, 5], // "ou"
  17: [1, 5], // "ea"
  18: [2, 5], // "ing"
  19: [3, 5], // "or"
  20: [4, 3], // "to"
  21: [5, 4], // "he"
  23: [2, 4], // "y"
  25: [1, 5], // "en"
  29: [5, 4], // "re"
};

const UNVOICED_CELLS = new Set<number>([13, 24, 27, 30, 32, 33, 34, 35, 36, 37, 40]);

function scaleTempoBlocks(baseBlocks: number, tempoQ6: number, minBlocks: number): number {
  const scaled = Math.floor((64 * baseBlocks + (tempoQ6 >>> 1)) / tempoQ6);
  return Math.min(24, Math.max(minBlocks, scaled));
}

type CadenceKind = 'fall' | 'half' | 'rise' | 'exclam';

export function coalesceKiolec(packet: Uint8Array): {
  header: KiolecHeader;
  syllables: KiolecSyllable[];
  durationMs: number;
} {
  const header = validateKiolec(packet);
  const syllables: KiolecSyllable[] = [];
  const tempoQ6 = header.tempoScaleQ6;

  let phraseSylIdx = 0;
  let prevPitch = 1;
  let lastVoicedInPhrase = -1;
  let prevVoicedInPhrase = -1;
  let hasPendingOnset = false;
  let onsetAspirated = false;
  let onsetStressed = false;
  let onsetFormant = 6;
  let onsetHash = 5381;

  const emitVoicedSyllable = (
    formant: number,
    baseBlocks: number,
    hashMix: number,
    extraStressed: boolean,
  ) => {
    if (syllables.length >= KIOLEC_MAX_SYLLABLES) {
      throw new KiolecCodecError('ERR_CAPACITY', 'Utterance exceeds 512 KLC1 syllables');
    }
    const h = (onsetHash * 33 + hashMix) & 0xffff;
    const stressed = onsetStressed || extraStressed;
    let pitch = 1;
    if (phraseSylIdx === 0) {
      pitch = 1 + (h & 1);
    } else {
      const arch = phraseSylIdx <= 3 ? 2 : 1;
      pitch = arch + (h % 4);
      if (pitch === prevPitch && (h & 4) !== 0) {
        pitch = pitch < 5 ? pitch + 1 : pitch - 1;
      }
    }
    let blocks = baseBlocks;
    if (stressed) {
      pitch = pitch < 6 ? pitch + 1 : 6;
      blocks += 1;
    }

    let flags = 0;
    if (onsetAspirated) flags |= KIOLEC_SYL_ASPIRATED;
    if (stressed) flags |= KIOLEC_SYL_STRESSED;
    if (hasPendingOnset) flags |= KIOLEC_SYL_HAS_ONSET;

    syllables.push({
      pitchDegree: pitch,
      formant,
      onsetFormant: hasPendingOnset ? onsetFormant : formant,
      flags,
      blocks20ms: scaleTempoBlocks(blocks, tempoQ6, 2),
    });
    prevVoicedInPhrase = lastVoicedInPhrase;
    lastVoicedInPhrase = syllables.length - 1;
    prevPitch = pitch;
    phraseSylIdx += 1;

    hasPendingOnset = false;
    onsetAspirated = false;
    onsetStressed = false;
    onsetFormant = 6;
    onsetHash = 5381;
  };

  const flushPendingConsonants = (markWordEnd: boolean) => {
    if (hasPendingOnset) {
      if (
        lastVoicedInPhrase >= 0
        && (syllables[lastVoicedInPhrase]!.flags & KIOLEC_SYL_WORD_END) === 0
      ) {
        const prev = syllables[lastVoicedInPhrase]!;
        const add = scaleTempoBlocks(1, tempoQ6, 1);
        if (prev.blocks20ms + add <= 16) {
          prev.blocks20ms += add;
        }
        hasPendingOnset = false;
        onsetAspirated = false;
        onsetStressed = false;
        onsetHash = 5381;
      } else {
        emitVoicedSyllable(onsetAspirated ? 5 : 6, 3, 7, false);
      }
    }
    if (markWordEnd && lastVoicedInPhrase >= 0) {
      syllables[lastVoicedInPhrase]!.flags |= KIOLEC_SYL_WORD_END;
    }
  };

  const applyPunctuationCadence = (kind: CadenceKind, restBaseBlocks: number) => {
    flushPendingConsonants(true);
    if (lastVoicedInPhrase >= 0) {
      const fin = syllables[lastVoicedInPhrase]!;
      if (kind === 'fall') {
        fin.pitchDegree = 0;
        fin.blocks20ms += scaleTempoBlocks(2, tempoQ6, 1);
      } else if (kind === 'half') {
        fin.pitchDegree = fin.pitchDegree < 2 ? 2 : 3;
        fin.blocks20ms += scaleTempoBlocks(1, tempoQ6, 1);
      } else if (kind === 'rise') {
        if (prevVoicedInPhrase >= 0) {
          syllables[prevVoicedInPhrase]!.pitchDegree = 3;
        }
        fin.pitchDegree = (fin.flags & KIOLEC_SYL_STRESSED) !== 0 ? 6 : 5;
        fin.blocks20ms += scaleTempoBlocks(2, tempoQ6, 1);
      } else {
        fin.pitchDegree = Math.min(7, fin.pitchDegree + 2);
        fin.flags |= KIOLEC_SYL_BRIGHT;
        fin.blocks20ms += scaleTempoBlocks(1, tempoQ6, 1);
      }
    }

    const restBlocks = scaleTempoBlocks(restBaseBlocks, tempoQ6, 2);
    if (syllables.length > 0 && (syllables[syllables.length - 1]!.flags & KIOLEC_SYL_REST) !== 0) {
      const prevRest = syllables[syllables.length - 1]!;
      if (restBlocks > prevRest.blocks20ms) prevRest.blocks20ms = restBlocks;
    } else if (syllables.length > 0) {
      if (syllables.length >= KIOLEC_MAX_SYLLABLES) {
        throw new KiolecCodecError('ERR_CAPACITY', 'Utterance exceeds 512 KLC1 syllables');
      }
      syllables.push({
        pitchDegree: 0,
        formant: 5,
        onsetFormant: 5,
        flags: KIOLEC_SYL_REST | KIOLEC_SYL_WORD_END,
        blocks20ms: restBlocks,
      });
    }

    phraseSylIdx = 0;
    lastVoicedInPhrase = -1;
    prevVoicedInPhrase = -1;
  };

  let capsLock = false;
  let shiftNext = false;
  let idx = 0;

  while (idx < header.cellCount) {
    const cell = unpackKiolecCell(packet, KIOLEC_HEADER_BYTES, idx);
    idx += 1;

    if (cell === CELL_SHIFT_UP) {
      shiftNext = true;
      onsetStressed = true;
      continue;
    }
    if (cell === CELL_CAPS_LK) {
      capsLock = !capsLock;
      if (capsLock) onsetStressed = true;
      continue;
    }
    const upperStress = shiftNext || capsLock;
    shiftNext = false;

    if (cell < 42) {
      if (cell === 23 && idx < header.cellCount) {
        const peek = unpackKiolecCell(packet, KIOLEC_HEADER_BYTES, idx);
        if (peek !== 23 && NUCLEUS_TABLE[peek] !== undefined) {
          hasPendingOnset = true;
          onsetFormant = 2;
          if (upperStress) onsetStressed = true;
          onsetHash = (onsetHash * 33 + cell) & 0xffff;
          continue;
        }
      }
      const nuc = NUCLEUS_TABLE[cell];
      if (nuc !== undefined) {
        emitVoicedSyllable(nuc[0], nuc[1], cell, upperStress);
      } else {
        if (!hasPendingOnset) {
          onsetFormant = cell === 22 ? 4 : 6 + (cell & 1);
        }
        hasPendingOnset = true;
        if (UNVOICED_CELLS.has(cell)) onsetAspirated = true;
        if (upperStress) onsetStressed = true;
        onsetHash = (onsetHash * 33 + cell) & 0xffff;
      }
      continue;
    }

    capsLock = false;

    if (cell >= 42 && cell <= 51) {
      flushPendingConsonants(false);
      const d = cell - 42;
      emitVoicedSyllable(d % 6, 4, d * 7 + 3, true);
      continue;
    }
    if (cell === 52 || cell === 58) {
      flushPendingConsonants(true);
      continue;
    }
    if (cell === 57) continue;
    if (cell === 53) {
      applyPunctuationCadence('fall', 9);
      continue;
    }
    if (cell === 59) {
      applyPunctuationCadence('fall', 11);
      continue;
    }
    if (cell === 54) {
      applyPunctuationCadence('half', 5);
      continue;
    }
    if (cell === 55) {
      applyPunctuationCadence('rise', 9);
      continue;
    }
    if (cell === 56) {
      applyPunctuationCadence('exclam', 8);
      continue;
    }
    if (cell === CELL_SYM_ASC) {
      const sym = unpackKiolecCell(packet, KIOLEC_HEADER_BYTES, idx);
      idx += 1;
      if (sym === 12 || sym === 13) applyPunctuationCadence('half', 5);
      else flushPendingConsonants(true);
      continue;
    }

    /* CELL_UTF8_RAW */
    const s0 = unpackKiolecCell(packet, KIOLEC_HEADER_BYTES, idx);
    const s1 = unpackKiolecCell(packet, KIOLEC_HEADER_BYTES, idx + 1);
    idx += 2;
    const b0 = ((s0 << 2) | (s1 >>> 4)) & 0xff;
    let tailCell = s1;
    if ((b0 & 0xe0) === 0xc0) {
      tailCell = unpackKiolecCell(packet, KIOLEC_HEADER_BYTES, idx);
      idx += 1;
    } else if ((b0 & 0xf0) === 0xe0) {
      tailCell = unpackKiolecCell(packet, KIOLEC_HEADER_BYTES, idx + 1);
      idx += 2;
    } else if ((b0 & 0xf8) === 0xf0) {
      tailCell = unpackKiolecCell(packet, KIOLEC_HEADER_BYTES, idx + 3);
      idx += 4;
    }
    if (b0 >= 0x80) {
      emitVoicedSyllable((b0 + tailCell) % 5, 4, b0 ^ tailCell, true);
    }
  }

  flushPendingConsonants(true);

  if (syllables.length > 0 && (syllables[syllables.length - 1]!.flags & KIOLEC_SYL_REST) !== 0) {
    syllables[syllables.length - 1]!.blocks20ms = 2;
  }

  let totalBlocks = 0;
  for (let k = 0; k < syllables.length; k += 1) {
    totalBlocks += syllables[k]!.blocks20ms;
  }
  return {
    header,
    syllables,
    durationMs: totalBlocks * KIOLEC_BLOCK_MS,
  };
}

export function kiolecDurationMs(packet: Uint8Array): number {
  return coalesceKiolec(packet).durationMs;
}
