import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  KIOLEC_FLAG_AFFECT_ACTIVE,
  KIOLEC_FLAG_INNER_MODE,
  KiolecCodecError,
  KiolecSynth,
  coalesceKiolec,
  decodeKiolec,
  decodeKiolecBase64,
  encodeKiolec,
  encodeKiolecBase64,
  kiolecDurationMs,
  resolveKiolecHeaderOptions,
  synthesizeKiolecPcm,
  synthesizeKiolecSamples,
  synthesizeKiolecWav,
  validateKiolec,
} from './tts.js';
import { KiolecService } from './providers/kiolec-service.js';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const CORE_FIXTURE_PATH = path.join(THIS_DIR, 'fixtures', 'kiolec-v2-vectors.json');
const AINEKIO_ROOT = path.resolve(THIS_DIR, '../../../../../Ainekio');
const AINEKIO_FIXTURE_PATH = path.join(
  AINEKIO_ROOT,
  'Slave/software/protocol/fixtures/kiolec-v2-vectors.json',
);

interface GoldenSyllable {
  pitch_degree: number;
  formant: number;
  cell: number;
  flags: number;
  ms: number;
  bend: number;
  pause: number;
}

interface GoldenVector {
  name: string;
  text: string;
  header: {
    flags: number;
    root_midi_q2: number;
    tempo_scale_q6: number;
    warmth_tilt_q7: number;
    expressive_state: number;
    tract_scale_q6: number;
  };
  expected_packet_hex: string;
  expected_packet_base64: string;
  expected_packet_bytes: number;
  expected_cell_count: number;
  expected_duration_ms: number;
  expected_pcm_samples: number;
  expected_pcm_peak_abs: number;
  expected_syllables: GoldenSyllable[];
}

const fixtureDoc = JSON.parse(fs.readFileSync(CORE_FIXTURE_PATH, 'utf8')) as {
  version: number;
  vectors: GoldenVector[];
};

test('KLC2 Core fixture matches canonical Ainekio golden vector fixture byte-for-byte', () => {
  assert.equal(fixtureDoc.version, 2);
  assert.equal(fixtureDoc.vectors.length, 8);
  if (fs.existsSync(AINEKIO_FIXTURE_PATH)) {
    assert.equal(
      fs.readFileSync(CORE_FIXTURE_PATH, 'utf8'),
      fs.readFileSync(AINEKIO_FIXTURE_PATH, 'utf8'),
      'Core KLC2 fixture must stay byte-identical to Ainekio protocol fixture',
    );
  }
});

test('KLC2 TypeScript codec, coalescer, and float32 synth match all 8 golden vectors', () => {
  for (const vec of fixtureDoc.vectors) {
    const packet = encodeKiolec(vec.text, {
      flags: vec.header.flags,
      expressiveState: vec.header.expressive_state,
      tractScaleQ6: vec.header.tract_scale_q6,
      rootMidiQ2: vec.header.root_midi_q2,
      tempoScaleQ6: vec.header.tempo_scale_q6,
      warmthTiltQ7: vec.header.warmth_tilt_q7,
    });

    assert.equal(packet.length, vec.expected_packet_bytes, `${vec.name}: packet byte length`);
    assert.equal(packet.toString('hex'), vec.expected_packet_hex, `${vec.name}: bit-exact packet hex`);
    assert.equal(encodeKiolecBase64(packet), vec.expected_packet_base64, `${vec.name}: RFC 4648 base64`);
    assert.deepEqual(decodeKiolecBase64(vec.expected_packet_base64), packet, `${vec.name}: base64 round-trip`);

    const decoded = decodeKiolec(packet);
    assert.equal(decoded.text, vec.text, `${vec.name}: lossless UTF-8 round-trip`);
    assert.equal(decoded.header.cellCount, vec.expected_cell_count, `${vec.name}: cell_count`);
    assert.equal(decoded.header.flags, vec.header.flags);
    assert.equal(decoded.header.rootMidiQ2, vec.header.root_midi_q2);
    assert.equal(decoded.header.tempoScaleQ6, vec.header.tempo_scale_q6);
    assert.equal(decoded.header.warmthTiltQ7, vec.header.warmth_tilt_q7);

    const coalesced = coalesceKiolec(packet);
    assert.equal(coalesced.durationMs, vec.expected_duration_ms, `${vec.name}: deterministic durationMs`);
    assert.equal(kiolecDurationMs(packet), vec.expected_duration_ms);
    assert.deepEqual(
      coalesced.syllables.map(s => ({
        pitch_degree: s.pitchDegree,
        formant: s.formant,
        cell: s.cell,
        flags: s.flags,
        ms: s.ms,
        bend: s.bend,
        pause: s.pause,
      })),
      vec.expected_syllables,
      `${vec.name}: coalesced syllable frames`,
    );

    const samples = synthesizeKiolecSamples(packet);
    assert.equal(samples.length, vec.expected_pcm_samples, `${vec.name}: PCM sample count`);
    let peakAbs = 0;
    for (let i = 0; i < samples.length; i += 1) {
      const a = Math.abs(samples[i]!);
      if (a > peakAbs) peakAbs = a;
    }
    assert.ok(
      Math.abs(peakAbs - vec.expected_pcm_peak_abs) <= 1,
      `${vec.name}: peak_abs ${peakAbs} vs expected ${vec.expected_pcm_peak_abs} (> 1 LSB)`,
    );

    // Arbitrary 73-sample streaming chunk invariance vs full-buffer render
    const chunkedSynth = new KiolecSynth(packet);
    const chunkedOut = new Int16Array(samples.length);
    let offset = 0;
    while (!chunkedSynth.finished) {
      const n = chunkedSynth.renderInto(chunkedOut, offset, 73);
      if (n === 0) break;
      offset += n;
    }
    assert.equal(offset, samples.length, `${vec.name}: 73-sample chunked total length`);
    assert.deepEqual(chunkedOut, samples, `${vec.name}: 16-sample control-grid chunk invariance`);
  }
});

test('KLC2 TypeScript float32 synth matches C11 libainekio_kiolec.so sample-by-sample within <= 1 LSB', (t) => {
  const nativePy = path.join(AINEKIO_ROOT, 'Slave/software/protocol/kiolec_native.py');
  if (!fs.existsSync(nativePy)) {
    t.skip('Sibling Ainekio kiolec_native.py is not present in this workspace');
    return;
  }

  const hexPackets = fixtureDoc.vectors.map(v => v.expected_packet_hex);
  const pyScript = [
    'import binascii, json, sys',
    'from protocol.kiolec_native import kiolec_synthesize_pcm',
    'packets = json.loads(sys.argv[1])',
    'out = [binascii.hexlify(kiolec_synthesize_pcm(bytes.fromhex(h))).decode("ascii") for h in packets]',
    'print(json.dumps(out))',
  ].join('; ');

  const rawOut = execFileSync(
    'python3',
    ['-c', pyScript, JSON.stringify(hexPackets)],
    {
      env: {
        ...process.env,
        PYTHONPATH: path.join(AINEKIO_ROOT, 'Slave/software'),
      },
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
    },
  );
  const cPcmHexList = JSON.parse(rawOut.trim()) as string[];
  assert.equal(cPcmHexList.length, fixtureDoc.vectors.length);

  for (let idx = 0; idx < fixtureDoc.vectors.length; idx += 1) {
    const vec = fixtureDoc.vectors[idx]!;
    const packet = Buffer.from(vec.expected_packet_hex, 'hex');
    const tsPcm = synthesizeKiolecPcm(packet);
    const cPcm = Buffer.from(cPcmHexList[idx]!, 'hex');
    assert.equal(tsPcm.length, cPcm.length, `${vec.name}: PCM byte length vs C11`);

    let maxDiff = 0;
    for (let byteOffset = 0; byteOffset < tsPcm.length; byteOffset += 2) {
      const tsSample = tsPcm.readInt16LE(byteOffset);
      const cSample = cPcm.readInt16LE(byteOffset);
      const diff = Math.abs(tsSample - cSample);
      if (diff > maxDiff) maxDiff = diff;
    }
    assert.ok(
      maxDiff <= 1,
      `${vec.name}: TS float32 vs C11 sample diff ${maxDiff} exceeds 1 LSB`,
    );
  }
});

test('KLC2 validator rejects corrupt magic, trailing padding bits, bad escapes, and invalid UTF-8', () => {
  const valid = encodeKiolec('Hello Kiolec!');
  assert.equal(decodeKiolec(valid).text, 'Hello Kiolec!');

  const badMagic = Buffer.from(valid);
  badMagic[0] = 0x58;
  assert.throws(() => validateKiolec(badMagic), (e: unknown) => e instanceof KiolecCodecError && e.code === 'ERR_HEADER');

  // Corrupt trailing padding bit on a 1-cell packet (6 bits -> 2 trailing bits must be 0)
  const oneCell = encodeKiolec('a');
  const badTail = Buffer.from(oneCell);
  badTail[badTail.length - 1]! |= 0x01;
  assert.throws(() => validateKiolec(badTail), (e: unknown) => e instanceof KiolecCodecError && e.code === 'ERR_CORRUPT');

  // Overlong UTF-8 raw bytes must be rejected by encodeKiolec
  assert.throws(
    () => encodeKiolec(new Uint8Array([0xc0, 0xaf])),
    (e: unknown) => e instanceof KiolecCodecError && e.code === 'ERR_UTF8',
  );
  // Unpaired UTF-16 surrogate in JS string must be rejected
  assert.throws(
    () => encodeKiolec('bad-\ud800-surrogate'),
    (e: unknown) => e instanceof KiolecCodecError && e.code === 'ERR_UTF8',
  );
  // Whitespace or bad padding in strict RFC 4648 base64 must be rejected
  assert.throws(() => decodeKiolecBase64('S0xD MRBYQEAAAA=='), KiolecCodecError);
});

test('KiolecService synthesizes valid 16 kHz mono WAV and compact robot frames with affect & innerMode', async () => {
  const service = new KiolecService();
  assert.equal(service.getStatus().available, true);
  assert.equal(service.capabilities.requiresExternalDaemon, false);
  assert.equal(service.capabilities.robotSpeechFormat, 'kiolec_v2');

  const wav = await service.synthesize('<think>internal</think> **Hello**, `world`!');
  assert.equal(wav.toString('ascii', 0, 4), 'RIFF');
  assert.equal(wav.toString('ascii', 8, 12), 'WAVE');
  assert.equal(wav.readUInt16LE(22), 1); // mono
  assert.equal(wav.readUInt32LE(24), 16_000); // 16 kHz
  assert.equal(wav.readUInt16LE(34), 16); // s16le

  // Inner mode header resolution matches canonical golden vector #8 defaults (88,64,64 -> flags=2, 84,56,48)
  const innerHdr = resolveKiolecHeaderOptions(undefined, { innerMode: true });
  assert.deepEqual(innerHdr, {
    flags: KIOLEC_FLAG_INNER_MODE,
    rootMidiQ2: 84,
    tempoScaleQ6: 56,
    warmthTiltQ7: 48,
    tractScaleQ6: 64,
    expressiveState: 0,
  });

  const robotFrames = [];
  for await (const frame of service.synthesizeRobotFrames('<think>skip</think> *Warm* greeting!', {
    innerMode: true,
    affect: { valence: 0.5, arousal: 0.7, socialWarmth: 0.8 },
  })) {
    robotFrames.push(frame);
  }
  assert.equal(robotFrames.length, 1);
  const first = robotFrames[0]!;
  assert.equal(first.format, 'kiolec_v2');
  if (first.format === 'kiolec_v2') {
    const decoded = decodeKiolec(first.kiolec);
    assert.equal(decoded.text, 'Warm greeting!');
    assert.equal(
      decoded.header.flags,
      KIOLEC_FLAG_AFFECT_ACTIVE | KIOLEC_FLAG_INNER_MODE,
    );
    assert.equal(first.durationMs, kiolecDurationMs(first.kiolec));
    assert.ok(synthesizeKiolecWav(first.kiolec).length > 44);
  }
});

test('KLC2 auto follows display aliases while explicit previews remain pinned', () => {
  for (const innerMode of [false, true]) {
    const packet = (facePreset: 'auto' | 'happy' | 'neutral') => encodeKiolec(
      'Hey Greg!', resolveKiolecHeaderOptions({ facePreset }, { innerMode }),
    );
    assert.deepEqual(synthesizeKiolecPcm(packet('auto'), 'talk_happy'), synthesizeKiolecPcm(packet('happy')));
    assert.deepEqual(synthesizeKiolecPcm(packet('neutral'), 'angry'), synthesizeKiolecPcm(packet('auto')));
    assert.notDeepEqual(synthesizeKiolecPcm(packet('auto'), 'angry'), synthesizeKiolecPcm(packet('happy')));
  }
});

test('KiolecService synthesizeRobotFrames and synthesize resolve native C sources when relocated to a deep server/chunks bundle directory', () => {
  const repoRoot = path.resolve(THIS_DIR, '../../../..');
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-kiolec-bundle-'));
  try {
    fs.writeFileSync(path.join(tmpRoot, 'package.json'), JSON.stringify({ type: 'module' }), 'utf8');
    const chunkDir = path.join(tmpRoot, 'apps/site/build/releases/bf071541-test/server/chunks');
    fs.mkdirSync(chunkDir, { recursive: true });

    const toUrl = (relFromTts: string) => pathToFileURL(path.join(THIS_DIR, relFromTts)).href;
    const pathBuilderUrl = pathToFileURL(path.join(repoRoot, 'packages/core/src/storage/path-builder.ts')).href;
    const auditUrl = pathToFileURL(path.join(repoRoot, 'packages/core/src/system/audit.ts')).href;
    const eventBusUrl = pathToFileURL(path.join(repoRoot, 'packages/core/src/infrastructure/event-bus/index.ts')).href;

    const coalescerSrc = fs.readFileSync(path.join(THIS_DIR, 'kiolec-coalescer.ts'), 'utf8')
      .replace("'../storage/path-builder.js'", JSON.stringify(pathBuilderUrl))
      .replace("'./kiolec-codec.js'", JSON.stringify(toUrl('kiolec-codec.ts')));
    fs.writeFileSync(path.join(chunkDir, 'kiolec-coalescer.ts'), coalescerSrc, 'utf8');

    const synthSrc = fs.readFileSync(path.join(THIS_DIR, 'kiolec-synth.ts'), 'utf8')
      .replace("'./kiolec-codec.js'", JSON.stringify(toUrl('kiolec-codec.ts')))
      .replace("'./kiolec-coalescer.js'", "'./kiolec-coalescer.ts'");
    fs.writeFileSync(path.join(chunkDir, 'kiolec-synth.ts'), synthSrc, 'utf8');

    const serviceSrc = fs.readFileSync(path.join(THIS_DIR, 'providers/kiolec-service.ts'), 'utf8')
      .replace("'../../system/audit.js'", JSON.stringify(auditUrl))
      .replace("'../../infrastructure/event-bus/index.js'", JSON.stringify(eventBusUrl))
      .replace("'../interface.js'", JSON.stringify(toUrl('interface.ts')))
      .replace("'../kiolec-codec.js'", JSON.stringify(toUrl('kiolec-codec.ts')))
      .replace("'../kiolec-synth.js'", "'./kiolec-synth.ts'")
      .replace("'../speech-chunks.js'", JSON.stringify(toUrl('speech-chunks.ts')))
      .replace("'../text-normalizer.js'", JSON.stringify(toUrl('text-normalizer.ts')));
    const relocatedServicePath = path.join(chunkDir, 'kiolec-service.ts');
    fs.writeFileSync(relocatedServicePath, serviceSrc, 'utf8');

    assert.equal(
      fs.existsSync(path.join(chunkDir, 'kiolec-native.c')),
      false,
      'Bundled server/chunks directory does not contain kiolec-native.c',
    );

    const runnerPath = path.join(chunkDir, 'run-check.ts');
    fs.writeFileSync(
      runnerPath,
      [
        `import { KiolecService } from ${JSON.stringify(pathToFileURL(relocatedServicePath).href)};`,
        `import { decodeKiolec, KIOLEC_FLAG_INNER_MODE } from ${JSON.stringify(toUrl('kiolec-codec.ts'))};`,
        'const svc = new KiolecService();',
        'const frames = [];',
        'for await (const f of svc.synthesizeRobotFrames("Thinking quietly in Kiolec.", { mode: "inner", innerMode: true })) frames.push(f);',
        'if (frames.length !== 1 || frames[0].format !== "kiolec_v2") throw new Error("Expected 1 kiolec_v2 frame");',
        'const dec = decodeKiolec(frames[0].kiolec);',
        'if ((dec.header.flags & KIOLEC_FLAG_INNER_MODE) === 0) throw new Error("Missing INNER_MODE flag");',
        'const wav = await svc.synthesize("Thinking quietly in Kiolec.", { mode: "inner", innerMode: true });',
        'if (wav.toString("ascii", 0, 4) !== "RIFF" || wav.length <= 44) throw new Error("Invalid WAV output");',
        'console.log(JSON.stringify({ ok: true, format: frames[0].format, durationMs: frames[0].durationMs, wavBytes: wav.length }));',
        'process.exit(0);',
      ].join('\n'),
      'utf8',
    );

    const tsxCli = path.join(repoRoot, 'node_modules/tsx/dist/cli.mjs');
    for (const [cwd, metahumanRoot] of [
      [chunkDir, repoRoot],
      [repoRoot, tmpRoot],
    ] as const) {
      const raw = execFileSync(process.execPath, [tsxCli, runnerPath], {
        cwd,
        env: {
          ...process.env,
          METAHUMAN_ROOT: metahumanRoot,
          ...(fs.existsSync(AINEKIO_ROOT) ? { AINEKIO_ROOT } : {}),
        },
        encoding: 'utf8',
      });
      const parsed = JSON.parse(raw.trim().split('\n').at(-1) ?? '{}') as {
        ok?: boolean;
        format?: string;
        durationMs?: number;
        wavBytes?: number;
      };
      assert.equal(parsed.ok, true);
      assert.equal(parsed.format, 'kiolec_v2');
      assert.ok((parsed.durationMs ?? 0) > 0);
      assert.ok((parsed.wavBytes ?? 0) > 44);
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
