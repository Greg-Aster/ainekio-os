import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { ROOT } from '../storage/paths.js'
import { resolveEffectiveTTSProvider, ttsSettingsRequireExternalDaemon } from './interface.js'

const read = (relative: string) => fs.readFileSync(path.join(ROOT, relative), 'utf8')

const voiceConfig = JSON.parse(read('etc/voice-servers.json')).servers
const agentServices = JSON.parse(read('etc/services.json')).services
const launcher = read('bin/start-voice-server')
const bootLauncher = read('bin/start-services')
const manager = read('packages/core/src/tts/voice-service-manager.ts')
const voiceSettings = read('packages/core/src/api/handlers/voice-settings.ts')
const voiceSettingsUi = read('apps/site/src/components/VoiceSettings.svelte')
const kokoroServer = read('external/kokoro/kokoro_server.py')
const whisperServer = read('external/whisper/whisper_server.py')
const addonsHandler = read('packages/core/src/api/handlers/addons.ts')
const stopLauncher = read('bin/stop-voice-server')

for (const id of ['kokoro', 'whisper']) {
  assert.equal(voiceConfig[id]?.enabled, true, `${id} must be enabled in the voice server configuration`)
  assert.equal(typeof voiceConfig[id]?.startOnSystemBoot, 'boolean', `${id} must have an explicit system boot selection`)
  assert.equal(agentServices[id], undefined, `${id} must never be registered as an Agent Monitor service`)
}
assert.equal(voiceConfig.kiolec, undefined, 'kiolec runs 100% in-process and must never register an external voice daemon')
assert.equal(agentServices.kiolec, undefined, 'kiolec must never register as an Agent Monitor service')

const agentMonitorOwners = [
  'packages/core/src/agents/agent-monitor.ts',
  'packages/core/src/agents/agent-monitor-types.ts',
  'packages/core/src/agents/agent-monitor-descriptors.ts',
  'packages/core/src/agents/agent-monitor-registry.ts',
  'packages/core/src/agents/agent-catalog-definitions.ts',
  'scripts/validate-agent-monitor.ts',
]
const forbiddenVoiceServerKnowledge = /voice[- ]server|server status|kokoro server|whisper server|services\/(?:kokoro|whisper)\.ts/i

for (const file of agentMonitorOwners) {
  assert.doesNotMatch(
    read(file),
    forbiddenVoiceServerKnowledge,
    `${file} must not contain voice server lifecycle or status code`,
  )
}

const voiceServerOwners = [
  'packages/core/src/tts/voice-service-manager.ts',
  'packages/core/src/api/handlers/tts-service-routes.ts',
  'packages/cli/src/commands/voice-server.ts',
  'apps/site/src/components/ServerStatus.svelte',
  'bin/start-voice-server',
]
const forbiddenAgentMonitorKnowledge = /agent-monitor|startAgentProcess|registerAgent|unregisterAgent|stopAgent|isAgentRunning|readRegistry/i

for (const file of voiceServerOwners) {
  assert.doesNotMatch(
    read(file),
    forbiddenAgentMonitorKnowledge,
    `${file} must not import or control Agent Monitor`,
  )
}

assert.doesNotMatch(manager, /etc\/services\.json/, 'voice server configuration must not use Agent Monitor service config')
assert.match(
  manager,
  /updateVoiceServiceDevice[\s\S]*?writeVoiceServerConfig[\s\S]*?stopVoiceService[\s\S]*?ensureVoiceServiceRunning/,
  'device updates must atomically persist and restart through the voice service lifecycle owner',
)
assert.match(
  voiceSettings,
  /user\.role !== 'owner'[\s\S]*?updateVoiceServiceDevice\('kokoro'[\s\S]*?updateVoiceServiceDevice\('whisper'/,
  'Voice Settings must owner-guard and delegate both device updates to the lifecycle owner',
)
assert.doesNotMatch(
  voiceSettings,
  /kokoroConfig\.device\s*=|config\.stt\.whisper\.device\s*=/,
  'system service devices must not be persisted in a user voice profile',
)
for (const control of [
  'config.outputTarget',
  'config.piper.currentVoice',
  'config.piper.speakingRate',
  'config.kokoro.voice',
  'config.kokoro.speed',
  'config.kokoro.normalizeCustomVoicepacks',
  'config.stt.language',
  'config.stt.useServer',
  'config.stt.vad.voiceThreshold',
]) {
  assert.match(voiceSettingsUi, new RegExp(control.replaceAll('.', '\\.')), `${control} must remain exposed in Voice Settings`)
}
assert.match(
  voiceSettingsUi,
  /id="kokoro-device"[\s\S]{0,300}canConfigureDevices/,
  'Kokoro CPU/CUDA selection must be editable for the installation owner',
)
assert.match(
  voiceSettingsUi,
  /id="stt-device"[\s\S]{0,300}canConfigureDevices/,
  'Whisper CPU/CUDA selection must be editable for the installation owner',
)
assert.match(kokoroServer, /"device": processing_device/, 'Kokoro health must report its applied processing device')
assert.doesNotMatch(kokoroServer, /server_defaults|\/synthesize-default/, 'Kokoro server must not retain retired server_defaults or /synthesize-default')
assert.equal(fs.existsSync(path.join(ROOT, 'external/kokoro/server_defaults.py')), false, 'external/kokoro/server_defaults.py must remain removed')
assert.doesNotMatch(whisperServer, /@app\.get\(["']\/config["']\)/, 'Whisper server must not expose retired GET /config endpoint')
assert.match(addonsHandler, /isKokoroRuntimeInstalled/, 'addons handler must delegate Kokoro runtime checks to the canonical voice service manager')
assert.doesNotMatch(addonsHandler, /server_defaults\.py/, 'addons handler must not check for retired server_defaults.py')

const voiceTemplate = JSON.parse(read('etc/voice.json.template'))
assert.equal(voiceTemplate.tts?.provider, 'kokoro', 'voice template must default tts.provider to kokoro')
assert.equal(voiceTemplate.tts?.innerProvider, 'kiolec', 'voice template must default tts.innerProvider to kiolec')
assert.equal(voiceTemplate.tts?.speakInnerDialogue, false, 'voice template must default tts.speakInnerDialogue to false')
assert.match(
  voiceSettings,
  /ttsSettingsRequireExternalDaemon\(next,\s*'kokoro'\)/,
  'Voice Settings must start the external Kokoro daemon iff either conversation or effective innerProvider uses kokoro',
)
assert.equal(resolveEffectiveTTSProvider({ provider: 'kokoro', innerProvider: 'same' }, 'inner'), 'kokoro')
assert.equal(resolveEffectiveTTSProvider({ provider: 'kokoro', innerProvider: 'kiolec' }, 'inner'), 'kiolec')
assert.equal(resolveEffectiveTTSProvider({ provider: 'kokoro', innerProvider: 'kiolec' }, 'conversation'), 'kokoro')
assert.equal(ttsSettingsRequireExternalDaemon({ provider: 'kokoro', innerProvider: 'kiolec' }, 'kokoro'), true)
assert.equal(ttsSettingsRequireExternalDaemon({ provider: 'kiolec', innerProvider: 'kokoro' }, 'kokoro'), true)
assert.equal(ttsSettingsRequireExternalDaemon({ provider: 'kiolec', innerProvider: 'same' }, 'kokoro'), false)
assert.equal(ttsSettingsRequireExternalDaemon({ provider: 'kiolec', innerProvider: 'piper' }, 'kokoro'), false)
assert.deepEqual(voiceTemplate.tts?.kiolec, {
  rootMidiQ2: 100,
  tempoScaleQ6: 46,
  warmthTiltQ7: 70,
  tractScaleQ6: 64,
  affectModulation: true,
  outputFormat: 'wav',
}, 'voice template must document canonical tts.kiolec defaults while keeping kokoro as template default')
assert.equal(voiceTemplate.cache?.directory, '{PROFILE_DIR}/out/voice-cache', 'voice template cache directory must be profile-scoped')
assert.deepEqual(voiceTemplate.stt?.whisper?.server, { useServer: true, autoStart: true }, 'voice template must include Whisper server preferences')
assert.equal(voiceTemplate.stt?.whisper?.model, undefined, 'voice template must not carry machine-level Whisper model')
assert.equal(voiceTemplate.stt?.whisper?.device, undefined, 'voice template must not carry machine-level Whisper device')
assert.equal(voiceTemplate.stt?.whisper?.computeType, undefined, 'voice template must not carry machine-level Whisper computeType')

const loggingConfig = JSON.parse(read('etc/logging.json'))
assert.equal(loggingConfig.levels?.rvc, undefined, 'logging config must not retain retired rvc level')

const installKokoro = read('bin/install-kokoro.sh')
assert.doesNotMatch(installKokoro, /server_defaults\.py/, 'Kokoro installer must not check for retired server_defaults.py')
assert.match(installKokoro, /pip uninstall -y onnxruntime onnxruntime-gpu/, 'Kokoro installer must uninstall conflicting onnxruntime packages before device install')
assert.doesNotMatch(bootLauncher, /--background/, 'bin/start-services must not retain the dead --background flag')
assert.match(launcher, /voice-server start --all --boot/, 'the voice launcher must use the standalone voice server command')
assert.doesNotMatch(launcher, /default-user\.txt|profile path|mh" agent/, 'the voice launcher must not resolve a user or call Agent Monitor')
assert.match(bootLauncher, /start_task voice-server/, 'system startup must launch the independent voice server owner')
assert.doesNotMatch(
  voiceSettings,
  /Auto-starting Whisper server|Running start-voice-server/,
  'reading user voice settings must not spawn system processes',
)

for (const retiredPath of [
  'brain/agents/transcriber',
  'packages/core/src/transcription.ts',
  'packages/core/src/connectors/voice-memo-ingestor.ts',
  'packages/core/src/api/handlers/voice-memo-ingestion.ts',
]) {
  assert.equal(
    fs.existsSync(path.join(ROOT, retiredPath)),
    false,
    `${retiredPath} must remain retired in favor of the canonical STT owner`,
  )
}

const apiRouter = read('packages/core/src/api/router.ts')
const coreExports = read('packages/core/src/index.ts')
assert.doesNotMatch(apiRouter, /\/api\/(?:audio\/upload|voice-memos\/)/, 'retired file-transcription routes must not be registered')
assert.doesNotMatch(coreExports, /\.\/transcription|voice-memo-ingestor/, 'retired file-transcription owners must not be exported')

console.log('voice-service-ownership.spec.ts passed')
