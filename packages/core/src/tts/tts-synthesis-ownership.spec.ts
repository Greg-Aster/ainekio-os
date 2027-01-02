import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from '../storage/paths.js';

const read = (relative: string) => fs.readFileSync(path.join(ROOT, relative), 'utf8');

const tts = read('packages/core/src/tts/tts.ts');
const ttsInterface = read('packages/core/src/tts/interface.ts');
const kokoroService = read('packages/core/src/tts/providers/kokoro-service.ts');
const kiolecService = read('packages/core/src/tts/providers/kiolec-service.ts');
const piperService = read('packages/core/src/tts/providers/piper-service.ts');
const batchHandler = read('packages/core/src/api/handlers/tts.ts');
const streamHandler = read('packages/core/src/api/handlers/tts-stream.ts');
const robotSpeech = read('packages/core/src/tts/robot-speech.ts');
const ttsNode = read('packages/core/src/nodes/output/tts.node.ts');
const browserPlayback = read('apps/site/src/lib/client/composables/useTTS.ts');
const kokoroServer = read('external/kokoro/kokoro_server.py');
const voiceTemplate = read('etc/voice.json.template');

assert.match(
  tts,
  /export function createTTSService[\s\S]*?KiolecService[\s\S]*?buildKokoroService[\s\S]*?PiperService/,
  'batch, browser, and robot adapters must construct providers through the unified profile-resolved createTTSService owner',
);
assert.doesNotMatch(
  `${tts}\n${streamHandler}\n${robotSpeech}\n${ttsNode}`,
  /createKokoroTTSService|Robot speech currently requires Kokoro/,
  'TTS routing must dispatch through capability-driven ITTSService rather than hardcoded Kokoro factories or gates',
);
assert.match(
  ttsInterface,
  /TTS_PROVIDER_CAPABILITIES[\s\S]*?kiolec:[\s\S]*?robotSpeechFormat:\s*'kiolec_v2'[\s\S]*?requiresExternalDaemon:\s*false/,
  'ITTSService capability registry must declare kiolec as in-process kiolec_v2 with zero external daemon',
);
assert.match(
  kokoroService,
  /splitSpeechText[\s\S]*?async \*synthesizeStream[\s\S]*?async \*synthesizeRobotFrames/,
  'KokoroService must implement unified streaming WAV and robot frame synthesis',
);
assert.match(
  kiolecService,
  /normalizeSpeechText[\s\S]*?async \*synthesizeStream[\s\S]*?async \*synthesizeRobotFrames/,
  'KiolecService must normalize speech text and implement unified streaming WAV and kiolec_v2 robot frame synthesis',
);
assert.match(
  piperService,
  /normalizeSpeechText[\s\S]*?async \*synthesizeStream[\s\S]*?async \*synthesizeRobotFrames/,
  'PiperService must normalize speech text and implement unified streaming WAV and robot frame synthesis',
);
assert.doesNotMatch(
  kokoroService,
  /synthesizeViaCLI|config\.server|spawn\(/,
  'KokoroService must use the managed voice server rather than a private CLI lifecycle',
);
assert.match(
  batchHandler,
  /normalizeSpeechText\(text\)/,
  'POST /api/tts must sanitize text through the single canonical speech text normalizer',
);
assert.match(
  streamHandler,
  /normalizeSpeechText\(text\)[\s\S]*?createTTSService[\s\S]*?service\.synthesizeStream/,
  'POST /api/tts-stream must normalize text once and remain a thin adapter over ITTSService.synthesizeStream',
);
assert.match(
  robotSpeech,
  /createTTSService[\s\S]*?service\.synthesizeRobotFrames/,
  'robot delivery must use the unified ITTSService.synthesizeRobotFrames owner',
);
assert.doesNotMatch(
  `${streamHandler}\n${robotSpeech}`,
  /fetch\([^)]*synthesize-stream|KOKORO_SERVER_URL/,
  'delivery adapters must not implement a direct Kokoro transport',
);

// Enforce strict Layer-2 isolation: packages/core/src/tts/ must never import subconscious-governor
const ttsRoot = path.join(ROOT, 'packages/core/src/tts');
function walkTsFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) results.push(...walkTsFiles(full));
    else if (entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.spec.ts')) results.push(full);
  }
  return results;
}
for (const file of walkTsFiles(ttsRoot)) {
  const rel = path.relative(ROOT, file).split(path.sep).join('/');
  assert.doesNotMatch(
    fs.readFileSync(file, 'utf8'),
    /subconscious-governor/,
    `${rel} is Layer 2 and must never import Layer-2 peer subconscious-governor`,
  );
}

assert.doesNotMatch(
  kokoroServer,
  /synthesize-stream|StreamingResponse|ThreadPoolExecutor|audio_base64/,
  'the Python inference server must not retain a second streaming and chunking owner',
);
assert.doesNotMatch(
  voiceTemplate,
  /splitPattern|voice-stream|audioChunkMs/,
  'maintained voice defaults must not advertise settings with no runtime consumer',
);
assert.doesNotMatch(
  browserPlayback,
  /BUFFER_THRESHOLD|new Audio\(|Falling back to non-streaming TTS/,
  'browser streaming must start on the first Web Audio phrase without retrying through a second synthesis path',
);
assert.match(
  browserPlayback,
  /decodeAudioData[\s\S]*?scheduleStreamingChunks[\s\S]*?source\.start/,
  'browser streaming must decode and schedule received phrases on the Web Audio clock',
);
assert.equal(
  fs.existsSync(path.join(ROOT, 'packages/core/src/voice/tts-integration.ts')),
  false,
  'the simulated post-synthesis streaming integration must remain removed',
);
assert.equal(
  fs.existsSync(path.join(ROOT, 'packages/core/src/voice')),
  false,
  'the retired voice wrapper directory must remain removed',
);
assert.doesNotMatch(
  kokoroService,
  /writeFileSync|writeFile\(|readdirSync/,
  'KokoroService must delegate audio cache persistence to the canonical TTS cache owner',
);

console.log('tts-synthesis-ownership.spec.ts passed');
