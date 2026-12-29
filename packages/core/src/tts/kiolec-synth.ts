import { KIOLEC_SAMPLE_RATE_HZ } from './kiolec-codec.js';
import { kiolecNative, openKiolec } from './kiolec-coalescer.js';

export class KiolecSynth {
  readonly header;
  readonly syllables;
  readonly durationMs;
  readonly totalSamples;
  private readonly state;
  private rendered = 0;

  constructor(packet: Uint8Array, face?: string) {
    const plan = openKiolec(packet, face);
    this.header = plan.header;
    this.syllables = plan.syllables;
    this.durationMs = plan.durationMs;
    this.totalSamples = plan.durationMs * 16;
    this.state = plan.state;
  }

  get finished(): boolean {
    return this.rendered === this.totalSamples;
  }

  renderInto(out: Int16Array, offset: number, maxSamples: number): number {
    if (maxSamples <= 0 || this.finished) return 0;
    const written = kiolecNative().render(this.state, out.subarray(offset, offset + maxSamples));
    this.rendered += written;
    return written;
  }
}

export function synthesizeKiolecSamples(packet: Uint8Array, face?: string): Int16Array {
  const synth = new KiolecSynth(packet, face);
  if (synth.totalSamples === 0) return new Int16Array(0);
  const samples = new Int16Array(synth.totalSamples);
  const written = synth.renderInto(samples, 0, synth.totalSamples);
  return written === samples.length ? samples : samples.subarray(0, written);
}

export function synthesizeKiolecPcm(packet: Uint8Array, face?: string): Buffer {
  const samples = synthesizeKiolecSamples(packet, face);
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

export function synthesizeKiolecWav(packet: Uint8Array, face?: string): Buffer {
  return pcm16leToWav(synthesizeKiolecPcm(packet, face), KIOLEC_SAMPLE_RATE_HZ);
}
