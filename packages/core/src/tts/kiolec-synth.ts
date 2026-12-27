/**
 * Kiolec v1 ("KLC1") 16 kHz Single-Precision Melodic-Formant Synthesizer
 *
 * Canonical TypeScript single-precision (`Math.fround` / IEEE-754 float32) mirror of
 * `../Ainekio/Slave/software/core/src/kiolec.c` (`rv32imafc` hardware FPU).
 *
 * Voice architecture:
 *   - Osc 1: Band-limited PolyBLEP sawtooth glottal harmonic comb
 *   - Osc 2: Fundamental chest sine + detuned (+0.35%) triangle chorus warmth
 *   - Aspiration: Deterministic xorshift32 10 ms onset breath on unvoiced consonants
 *   - Filter: Parallel Direct Form II Transposed resonant formant biquads (F1 + F2)
 *   - Control rate: 32-sample (2 ms) biquad updates aligned to syllable sample grid
 */

import {
  KIOLEC_BLOCK_SAMPLES,
  KIOLEC_FLAG_INNER_MODE,
  KIOLEC_SAMPLE_RATE_HZ,
  KIOLEC_SYL_ASPIRATED,
  KIOLEC_SYL_BRIGHT,
  KIOLEC_SYL_HAS_ONSET,
  KIOLEC_SYL_REST,
  KIOLEC_SYL_STRESSED,
  KIOLEC_SYL_WORD_END,
  coalesceKiolec,
  type KiolecHeader,
  type KiolecSyllable,
} from './kiolec-codec.js';

const f32 = Math.fround;
const M_PI_F32 = f32(3.14159265358979323846);
const TWO_PI_F32 = f32(f32(2) * M_PI_F32);
const FS_F32 = f32(KIOLEC_SAMPLE_RATE_HZ);

interface FormantPreset {
  readonly f1Hz: number;
  readonly bw1Hz: number;
  readonly f2Hz: number;
  readonly bw2Hz: number;
  readonly g2Gain: number;
}

const FORMANTS: readonly FormantPreset[] = [
  /* 0: /a/ ("ah") */ { f1Hz: f32(730), bw1Hz: f32(90), f2Hz: f32(1090), bw2Hz: f32(110), g2Gain: f32(0.65) },
  /* 1: /e/ ("eh") */ { f1Hz: f32(530), bw1Hz: f32(80), f2Hz: f32(1840), bw2Hz: f32(120), g2Gain: f32(0.58) },
  /* 2: /i/ ("ee") */ { f1Hz: f32(290), bw1Hz: f32(70), f2Hz: f32(2250), bw2Hz: f32(130), g2Gain: f32(0.50) },
  /* 3: /o/ ("oh") */ { f1Hz: f32(450), bw1Hz: f32(80), f2Hz: f32(850),  bw2Hz: f32(100), g2Gain: f32(0.55) },
  /* 4: /u/ ("oo") */ { f1Hz: f32(320), bw1Hz: f32(75), f2Hz: f32(890),  bw2Hz: f32(100), g2Gain: f32(0.42) },
  /* 5: /@/ ("uh") */ { f1Hz: f32(500), bw1Hz: f32(85), f2Hz: f32(1500), bw2Hz: f32(120), g2Gain: f32(0.52) },
  /* 6: /m/ (hum)  */ { f1Hz: f32(280), bw1Hz: f32(65), f2Hz: f32(1150), bw2Hz: f32(140), g2Gain: f32(0.22) },
  /* 7: /n/ (glide)*/ { f1Hz: f32(320), bw1Hz: f32(70), f2Hz: f32(1620), bw2Hz: f32(140), g2Gain: f32(0.28) },
];

const PENTATONIC_RATIOS = new Float32Array([
  f32(1.00000000), // +0  st
  f32(1.12246205), // +2  st
  f32(1.25992105), // +4  st
  f32(1.49830708), // +7  st
  f32(1.68179283), // +9  st
  f32(2.00000000), // +12 st
  f32(2.24492410), // +14 st
  f32(2.51984210), // +16 st
]);

function computeBiquadCoeffs(fcHz: number, bwHz: number): { b0: number; a1: number; a2: number } {
  let fc = f32(fcHz);
  let bw = f32(bwHz);
  if (fc < f32(120)) fc = f32(120);
  if (fc > f32(3600)) fc = f32(3600);
  if (bw < f32(40)) bw = f32(40);
  const r = f32(Math.exp(f32(f32(-M_PI_F32 * bw) / FS_F32)));
  const r2 = f32(r * r);
  const theta = f32(f32(TWO_PI_F32 * fc) / FS_F32);
  const a1 = f32(f32(f32(-2) * r) * f32(Math.cos(theta)));
  const a2 = r2;
  const b0 = f32(f32(0.5) * f32(f32(1) - r2));
  return { b0, a1, a2 };
}

function polyblep(t: number, dt: number): number {
  if (dt <= 0) return 0;
  if (t < dt) {
    const x = f32(t / dt);
    return f32(f32(f32(x + x) - f32(x * x)) - f32(1));
  }
  const oneMinusDt = f32(f32(1) - dt);
  if (t > oneMinusDt) {
    const x = f32(f32(t - f32(1)) / dt);
    return f32(f32(f32(x * x) + x) + f32(x + f32(1)));
  }
  return 0;
}

/** C `lroundf` semantics: round halfway cases away from zero. */
function lroundf(x: number): number {
  return x >= 0 ? Math.floor(x + 0.5) : Math.ceil(x - 0.5);
}

export class KiolecSynth {
  readonly header: KiolecHeader;
  readonly syllables: readonly KiolecSyllable[];
  readonly durationMs: number;
  readonly totalSamples: number;

  private currentSyllable = 0;
  private syllableSamplePos = 0;
  private totalSamplesRendered = 0;
  private lfsr = 0xa1e410c1 >>> 0;
  private initializedVoice = false;
  private isFinished: boolean;

  private readonly rootHz: number;
  private readonly warmthScale: number;
  private readonly gainScale: number;

  private phase1 = 0;
  private phase2 = 0;
  private vibPhase = 0;
  private currentF0 = 0;
  private currentF1 = 0;
  private currentBw1 = 0;
  private currentF2 = 0;
  private currentBw2 = 0;
  private currentG2 = 0;
  private currentEnv = 0;

  private b0_1: number;
  private a1_1: number;
  private a2_1: number;
  private z1_1 = 0;
  private z2_1 = 0;

  private b0_2: number;
  private a1_2: number;
  private a2_2: number;
  private z1_2 = 0;
  private z2_2 = 0;

  constructor(packet: Uint8Array) {
    const coalesced = coalesceKiolec(packet);
    this.header = coalesced.header;
    this.syllables = coalesced.syllables;
    this.durationMs = coalesced.durationMs;
    this.totalSamples = (coalesced.durationMs / 20) * KIOLEC_BLOCK_SAMPLES;
    this.isFinished = this.syllables.length === 0;

    const expArg = f32(f32(f32(this.header.rootMidiQ2) - f32(84)) / f32(48));
    this.rootHz = f32(f32(220) * f32(Math.pow(f32(2), expArg)));
    let warmth = f32(f32(0.65) + f32(f32(0.70) * f32(f32(this.header.warmthTiltQ7) / f32(128))));
    if ((this.header.flags & KIOLEC_FLAG_INNER_MODE) !== 0) {
      warmth = f32(warmth * f32(0.80));
      this.gainScale = f32(0.72);
    } else {
      this.gainScale = f32(1.00);
    }
    this.warmthScale = warmth;

    const c1 = computeBiquadCoeffs(f32(500), f32(90));
    this.b0_1 = c1.b0;
    this.a1_1 = c1.a1;
    this.a2_1 = c1.a2;

    const c2 = computeBiquadCoeffs(f32(1500), f32(120));
    this.b0_2 = c2.b0;
    this.a1_2 = c2.a1;
    this.a2_2 = c2.a2;
  }

  get finished(): boolean {
    return this.isFinished;
  }

  /**
   * Render up to `maxSamples` of 16 kHz mono s16le PCM into `outPcm` at `outOffset`.
   * Returns exact sample count written (`0` when synthesis is complete).
   */
  renderInto(outPcm: Int16Array, outOffset: number, maxSamples: number): number {
    if (maxSamples <= 0 || this.isFinished) return 0;

    const alphaPitch = f32(0.0048);
    const alphaFormant = f32(0.0056);
    const alphaEnvUp = f32(0.0140);
    const alphaEnvDown = f32(0.0090);
    const vibInc = f32(f32(5.4) / FS_F32);

    let written = 0;
    while (written < maxSamples && this.currentSyllable < this.syllables.length) {
      const syl = this.syllables[this.currentSyllable]!;
      const sylTotalSamples = syl.blocks20ms * KIOLEC_BLOCK_SAMPLES;
      const isRest = (syl.flags & KIOLEC_SYL_REST) !== 0;

      let targetF0 = this.currentF0;
      let fp = FORMANTS[syl.formant & 7]!;
      if (!isRest) {
        targetF0 = f32(this.rootHz * PENTATONIC_RATIOS[syl.pitchDegree & 7]!);
        if ((syl.flags & KIOLEC_SYL_HAS_ONSET) !== 0 && this.syllableSamplePos < 256) {
          fp = FORMANTS[syl.onsetFormant & 7]!;
        }
        if (!this.initializedVoice) {
          this.currentF0 = targetF0;
          this.currentF1 = fp.f1Hz;
          this.currentBw1 = fp.bw1Hz;
          this.currentF2 = fp.f2Hz;
          this.currentBw2 = fp.bw2Hz;
          this.currentG2 = fp.g2Gain;
          this.initializedVoice = true;
        }
      }

      const subOffset = this.syllableSamplePos & 31;
      let chunk = 32 - subOffset;
      if (chunk > sylTotalSamples - this.syllableSamplePos) {
        chunk = sylTotalSamples - this.syllableSamplePos;
      }
      if (chunk > maxSamples - written) {
        chunk = maxSamples - written;
      }

      let targetG2 = f32(fp.g2Gain * this.warmthScale);
      if ((syl.flags & KIOLEC_SYL_BRIGHT) !== 0) {
        targetG2 = f32(targetG2 * f32(1.18));
      }

      if (subOffset === 0) {
        const c1 = computeBiquadCoeffs(this.currentF1, this.currentBw1);
        this.b0_1 = c1.b0;
        this.a1_1 = c1.a1;
        this.a2_1 = c1.a2;

        const c2 = computeBiquadCoeffs(this.currentF2, this.currentBw2);
        this.b0_2 = c2.b0;
        this.a1_2 = c2.a1;
        this.a2_2 = c2.a2;
      }

      for (let n = 0; n < chunk; n += 1) {
        const pos = this.syllableSamplePos + n;
        const rem = sylTotalSamples - pos;

        let targetEnv = 0;
        if (!isRest) {
          targetEnv = (syl.flags & KIOLEC_SYL_STRESSED) !== 0 ? f32(0.96) : f32(0.84);
          if (pos < 192) {
            targetEnv = f32(targetEnv * f32(f32(pos) / f32(192)));
          } else if ((syl.flags & KIOLEC_SYL_WORD_END) !== 0 && rem < 288) {
            const w = f32(f32(rem) / f32(288));
            targetEnv = f32(targetEnv * f32(f32(0.16) + f32(f32(0.84) * w)));
          } else if (rem < 128) {
            const w = f32(f32(rem) / f32(128));
            targetEnv = f32(targetEnv * f32(f32(0.62) + f32(f32(0.38) * w)));
          }
        }

        if (!isRest) {
          this.currentF0 = f32(this.currentF0 + f32(alphaPitch * f32(targetF0 - this.currentF0)));
          this.currentF1 = f32(this.currentF1 + f32(alphaFormant * f32(fp.f1Hz - this.currentF1)));
          this.currentBw1 = f32(this.currentBw1 + f32(alphaFormant * f32(fp.bw1Hz - this.currentBw1)));
          this.currentF2 = f32(this.currentF2 + f32(alphaFormant * f32(fp.f2Hz - this.currentF2)));
          this.currentBw2 = f32(this.currentBw2 + f32(alphaFormant * f32(fp.bw2Hz - this.currentBw2)));
          this.currentG2 = f32(this.currentG2 + f32(alphaFormant * f32(targetG2 - this.currentG2)));
        }
        const envAlpha = targetEnv > this.currentEnv ? alphaEnvUp : alphaEnvDown;
        this.currentEnv = f32(this.currentEnv + f32(envAlpha * f32(targetEnv - this.currentEnv)));

        let vibDepth = 0;
        if (!isRest && pos > 1440) {
          const ramp = f32(f32(pos - 1440) / f32(800));
          vibDepth = f32(f32(0.007) * (ramp > f32(1) ? f32(1) : ramp));
        }
        this.vibPhase = f32(this.vibPhase + vibInc);
        if (this.vibPhase >= f32(1)) this.vibPhase = f32(this.vibPhase - f32(1));
        const vibSin = f32(Math.sin(f32(TWO_PI_F32 * this.vibPhase)));
        const baseF0 = this.currentF0 > f32(60) ? this.currentF0 : f32(220);
        const fInst = f32(baseF0 * f32(f32(1) + f32(vibDepth * vibSin)));

        const dt1 = f32(fInst / FS_F32);
        const dt2 = f32(f32(fInst * f32(1.0035)) / FS_F32);
        this.phase1 = f32(this.phase1 + dt1);
        if (this.phase1 >= f32(1)) this.phase1 = f32(this.phase1 - f32(1));
        this.phase2 = f32(this.phase2 + dt2);
        if (this.phase2 >= f32(1)) this.phase2 = f32(this.phase2 - f32(1));

        const oscSaw = f32(f32(f32(f32(2) * this.phase1) - f32(1)) - polyblep(this.phase1, dt1));
        const fundSin = f32(Math.sin(f32(TWO_PI_F32 * this.phase1)));
        const tri2 = f32(f32(f32(4) * Math.abs(f32(this.phase2 - f32(0.5)))) - f32(1));
        const oscWarm = f32(fundSin + f32(f32(0.35) * tri2));

        let l = this.lfsr;
        l = (l ^ (l << 13)) >>> 0;
        l = (l ^ (l >>> 17)) >>> 0;
        l = (l ^ (l << 5)) >>> 0;
        this.lfsr = l;
        let asp = 0;
        if (!isRest && (syl.flags & KIOLEC_SYL_ASPIRATED) !== 0 && pos < 160) {
          const noise = f32(f32(f32(l & 0xffff) / f32(32768)) - f32(1));
          const decay = f32(f32(1) - f32(f32(pos) / f32(160)));
          asp = f32(f32(f32(0.075) * decay) * noise);
        }

        const excitation = f32(f32(f32(0.55) * oscSaw) + f32(f32(0.45) * oscWarm) + asp);

        const y1 = f32(f32(this.b0_1 * excitation) + this.z1_1);
        this.z1_1 = f32(f32(-this.a1_1 * y1) + this.z2_1);
        this.z2_1 = f32(f32(-this.b0_1 * excitation) - f32(this.a2_1 * y1));

        const y2 = f32(f32(this.b0_2 * excitation) + this.z1_2);
        this.z1_2 = f32(f32(-this.a1_2 * y2) + this.z2_2);
        this.z2_2 = f32(f32(-this.b0_2 * excitation) - f32(this.a2_2 * y2));

        const formantsSum = f32(
          f32(f32(1.15) * y1) + f32(this.currentG2 * y2) + f32(f32(0.20) * fundSin),
        );
        const voicedMix = f32(f32(this.currentEnv * this.gainScale) * formantsSum);
        const preClip = f32(voicedMix * f32(1.45));
        const clipped = f32(preClip / f32(f32(1) + f32(f32(0.45) * Math.abs(preClip))));
        let pcm = lroundf(f32(clipped * f32(28000)));
        if (pcm > 32767) pcm = 32767;
        if (pcm < -32768) pcm = -32768;
        outPcm[outOffset + written + n] = pcm;
      }

      written += chunk;
      this.syllableSamplePos += chunk;
      this.totalSamplesRendered += chunk;
      if (this.syllableSamplePos >= sylTotalSamples) {
        this.syllableSamplePos = 0;
        this.currentSyllable += 1;
      }
    }

    if (this.currentSyllable >= this.syllables.length) {
      this.isFinished = true;
    }
    return written;
  }
}

export function synthesizeKiolecSamples(packet: Uint8Array): Int16Array {
  const synth = new KiolecSynth(packet);
  if (synth.totalSamples === 0) return new Int16Array(0);
  const samples = new Int16Array(synth.totalSamples);
  const written = synth.renderInto(samples, 0, synth.totalSamples);
  return written === samples.length ? samples : samples.subarray(0, written);
}

export function synthesizeKiolecPcm(packet: Uint8Array): Buffer {
  const samples = synthesizeKiolecSamples(packet);
  const pcm = Buffer.allocUnsafe(samples.length * 2);
  for (let i = 0; i < samples.length; i += 1) {
    pcm.writeInt16LE(samples[i]!, i * 2);
  }
  return pcm;
}

export function pcm16leToWav(pcm: Buffer, sampleRateHz = KIOLEC_SAMPLE_RATE_HZ): Buffer {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // Mono
  header.writeUInt32LE(sampleRateHz, 24);
  header.writeUInt32LE(sampleRateHz * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

export function synthesizeKiolecWav(packet: Uint8Array): Buffer {
  return pcm16leToWav(synthesizeKiolecPcm(packet), KIOLEC_SAMPLE_RATE_HZ);
}
