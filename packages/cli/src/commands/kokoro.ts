/**
 * Kokoro TTS Management Commands
 * Install, configure, and manage Kokoro ONNX voice synthesis
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  ROOT,
  createTTSService,
  ensureVoiceServiceRunning,
  getVoiceServiceStatus,
  stopVoiceService,
} from '@metahuman/core';

const KOKORO_DIR = path.join(ROOT, 'external', 'kokoro');

export async function kokoroCommand(args: string[]): Promise<void> {
  const subcommand = args[0];

  switch (subcommand) {
    case 'install':
      await installKokoro(args.slice(1));
      break;
    case 'status':
      await checkStatus();
      break;
    case 'serve':
      await manageServer(args.slice(1));
      break;
    case 'voices':
      await listVoices();
      break;
    case 'test':
      await testSynthesis(args.slice(1));
      break;
    case 'uninstall':
      await uninstallKokoro();
      break;
    default:
      showHelp();
  }
}

function showHelp(): void {
  console.log(`
Kokoro TTS Management

Usage: mh kokoro <command> [options]

Commands:
  install [--device cpu|cuda] [--yes]   Install Kokoro ONNX TTS and dependencies
  status                                Check Kokoro installation and server status
  serve <start|stop>                    Start or stop the Kokoro FastAPI server
  voices                                List available built-in voices
  test [--text TEXT] [--voice VOICE]    Test synthesis with sample text
  uninstall                             Remove Kokoro installation

Examples:
  mh kokoro install --device cpu --yes  # Install Kokoro (CPU)
  mh kokoro install --device cuda       # Install Kokoro (CUDA)
  mh kokoro serve start                 # Start FastAPI server
  mh kokoro voices                      # List all voices
  mh kokoro test --text "Hello world"   # Test synthesis
  mh kokoro status                      # Check status

Voice preferences are configured per profile in profiles/<user>/etc/voice.json
or via the Voice Settings UI.
`);
}

function parseInstallArgs(args: string[]): string[] {
  const forwarded: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--yes' || arg === '-y') {
      forwarded.push('--yes');
      continue;
    }
    if (arg === '--device') {
      const value = args[i + 1];
      if (!value || (value !== 'cpu' && value !== 'cuda')) {
        throw new Error('--device requires cpu or cuda');
      }
      forwarded.push('--device', value);
      i++;
      continue;
    }
    if (arg.startsWith('--device=')) {
      const value = arg.slice('--device='.length);
      if (value !== 'cpu' && value !== 'cuda') {
        throw new Error('--device requires cpu or cuda');
      }
      forwarded.push('--device', value);
      continue;
    }
    throw new Error(`Unknown install option: ${arg}`);
  }
  return forwarded;
}

async function installKokoro(args: string[]): Promise<void> {
  const installArgs = parseInstallArgs(args);
  console.log('Starting Kokoro TTS installation...\n');

  const scriptPath = path.join(ROOT, 'bin', 'install-kokoro.sh');

  if (!fs.existsSync(scriptPath)) {
    throw new Error(`Installation script not found: ${scriptPath}`);
  }

  return new Promise((resolve, reject) => {
    const install = spawn('bash', [scriptPath, ...installArgs], {
      cwd: ROOT,
      stdio: 'inherit',
    });

    install.on('close', (code) => {
      if (code === 0) {
        console.log('\n✓ Kokoro installation completed successfully!');
        console.log('\nNext steps:');
        console.log('  1. Enable Kokoro in Voice Settings UI (profiles/<user>/etc/voice.json)');
        console.log('  2. Test synthesis: mh kokoro test');
        console.log('  3. Start server: mh kokoro serve start');
        resolve();
      } else {
        console.error(`\n✗ Installation failed with code ${code}`);
        reject(new Error(`Installation failed with code ${code}`));
      }
    });

    install.on('error', (err) => {
      console.error('✗ Failed to run installation script:', err.message);
      reject(err);
    });
  });
}

async function checkStatus(): Promise<void> {
  console.log('Kokoro TTS Status\n');
  console.log('─'.repeat(50));

  const status = await getVoiceServiceStatus('kokoro');
  const isRemote = status.target === 'remote';

  if (isRemote) {
    console.log(`Target:           remote`);
    console.log(`Server URL:       ${status.url}`);
    console.log(`Server:           ${status.running ? '✓ Reachable' : '✗ Unreachable'}`);
    console.log(`Server Health:    ${status.healthy ? '✓ Healthy' : status.running ? `⚠ ${status.readiness}` : '✗ Stopped'}`);
    if (status.health?.device) console.log(`Device:           ${status.health.device}`);
    if (status.health?.lang) console.log(`Language:         ${status.health.lang}`);
    if (status.error) console.log(`Error:            ${status.error}`);
    console.log('\n─'.repeat(50));
    return;
  }

  console.log(`Target:           local`);
  console.log(`Installation:     ${status.installed ? '✓ Installed' : '✗ Not installed'}`);

  if (!status.installed) {
    if (status.error) console.log(`Details:          ${status.error}`);
    console.log('\nRun: mh kokoro install');
    return;
  }

  console.log(`Directory:        ${KOKORO_DIR}`);
  console.log(`Server:           ${status.running ? `✓ Running${status.pid ? ` (PID ${status.pid})` : ''}` : '✗ Not running'}`);
  console.log(`Server Health:    ${status.healthy ? '✓ Healthy' : status.running ? `⚠ ${status.readiness}` : '✗ Stopped'}`);
  console.log(`Server URL:       ${status.url}`);
  if (status.health?.device) console.log(`Device:           ${status.health.device}`);
  if (status.health?.lang) console.log(`Language:         ${status.health.lang}`);

  const voicesFile = path.join(KOKORO_DIR, 'VOICES.md');
  if (fs.existsSync(voicesFile)) {
    console.log(`Voices Catalog:   ✓ Available`);
  } else {
    console.log(`Voices Catalog:   ⚠ Not found`);
  }

  console.log('\n─'.repeat(50));
}

async function manageServer(args: string[]): Promise<void> {
  const action = args[0];

  if (action === 'start') {
    await startServer(args.slice(1));
  } else if (action === 'stop') {
    await stopServer();
  } else {
    throw new Error('Usage: mh kokoro serve <start|stop>');
  }
}

async function startServer(args: string[]): Promise<void> {
  if (args.length > 0) {
    console.warn('Port, language, and device are system service settings; configure them in etc/voice-servers.json.');
  }
  const status = await ensureVoiceServiceRunning('kokoro');
  console.log(`✓ Kokoro server start accepted${status.pid ? ` (PID ${status.pid})` : ''}`);
  console.log(`  URL: ${status.url}`);
}

async function stopServer(): Promise<void> {
  const result = await stopVoiceService('kokoro');
  if (!result.success) {
    console.error(`✗ ${result.message}`);
    throw new Error(result.message);
  }
  console.log(`✓ ${result.message}`);
}

async function listVoices(): Promise<void> {
  const voicesFile = path.join(KOKORO_DIR, 'VOICES.md');

  if (!fs.existsSync(voicesFile)) {
    throw new Error('Voice catalog not found. Run: mh kokoro install');
  }

  console.log('Kokoro Built-in Voices\n');
  console.log('─'.repeat(70));

  const content = fs.readFileSync(voicesFile, 'utf-8');
  const lines = content.split('\n');
  const voices: { name: string; lang: string; gender: string; quality: string }[] = [];

  for (const line of lines) {
    const match = line.match(/`([a-z_]+)`.*?([A-Z][a-z]+).*?(Male|Female).*?(High|Medium|Low)/i);
    if (match) {
      voices.push({
        name: match[1]!,
        lang: match[2]!,
        gender: match[3]!,
        quality: match[4]!,
      });
    }
  }

  if (voices.length === 0) {
    console.log('No voices parsed. Showing raw catalog:\n');
    console.log(content);
    return;
  }

  const byLang: Record<string, typeof voices> = {};
  for (const voice of voices) {
    if (!byLang[voice.lang]) byLang[voice.lang] = [];
    byLang[voice.lang]!.push(voice);
  }

  for (const [lang, voiceList] of Object.entries(byLang)) {
    console.log(`\n${lang}:`);
    for (const voice of voiceList) {
      console.log(`  ${voice.name.padEnd(20)} ${voice.gender.padEnd(8)} ${voice.quality}`);
    }
  }

  console.log('\n─'.repeat(70));
  console.log(`Total: ${voices.length} voices`);
  console.log('\nUsage: Configure voice in profiles/<user>/etc/voice.json or Voice Settings UI');
}

function parseTestArgs(args: string[]): { text: string; voice: string } {
  let text = 'Hello! This is a test of Kokoro text to speech synthesis.';
  let voice = 'af_heart';

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--text') {
      const value = args[i + 1];
      if (!value || value === '--voice' || value === '--text') {
        throw new Error('--text requires a non-empty value');
      }
      text = value;
      i++;
      continue;
    }
    if (arg.startsWith('--text=')) {
      const value = arg.slice('--text='.length);
      if (!value.trim()) throw new Error('--text requires a non-empty value');
      text = value;
      continue;
    }
    if (arg === '--voice') {
      const value = args[i + 1];
      if (!value || value.startsWith('-')) {
        throw new Error('--voice requires a valid voice name');
      }
      voice = value;
      i++;
      continue;
    }
    if (arg.startsWith('--voice=')) {
      const value = arg.slice('--voice='.length);
      if (!value.trim() || value.startsWith('-')) {
        throw new Error('--voice requires a valid voice name');
      }
      voice = value;
      continue;
    }
    throw new Error(`Unknown test option: ${arg}`);
  }

  if (!text.trim()) throw new Error('--text requires a non-empty value');
  return { text, voice };
}

async function testSynthesis(args: string[]): Promise<void> {
  const { text, voice } = parseTestArgs(args);

  console.log(`Testing Kokoro synthesis...`);
  console.log(`  Voice: ${voice}`);
  console.log(`  Text: "${text}"\n`);

  const service = createTTSService('kokoro');
  const audioBuffer = await service.synthesize(text, { voice });

  const outDir = path.join(ROOT, 'out', 'test-audio');
  if (!fs.existsSync(outDir)) {
    fs.mkdirSync(outDir, { recursive: true });
  }

  const outputFile = path.join(outDir, `kokoro-test-${Date.now()}.wav`);
  fs.writeFileSync(outputFile, audioBuffer);

  console.log(`✓ Synthesis successful!`);
  console.log(`  Output: ${outputFile}`);
  console.log(`  Size: ${(audioBuffer.length / 1024).toFixed(1)} KB`);
  console.log(`\nPlay with: aplay ${outputFile}`);
  console.log(`       or: ffplay ${outputFile}`);
}

async function uninstallKokoro(): Promise<void> {
  console.log('⚠ Uninstalling Kokoro TTS...\n');

  // Stop the shared voice server before removing its installation.
  // Throws and aborts uninstall if stopVoiceService fails.
  await stopServer();

  const venvDir = path.join(KOKORO_DIR, 'venv');
  if (!fs.existsSync(venvDir)) {
    console.log('⚠ Kokoro is not installed');
    return;
  }

  console.log(`This will delete the Kokoro runtime environment: ${venvDir}`);
  console.log('Press Ctrl+C to cancel, or Enter to continue...');

  await new Promise<void>((resolve) => {
    process.stdin.once('data', () => resolve());
  });

  fs.rmSync(venvDir, { recursive: true, force: true });
  fs.rmSync(path.join(KOKORO_DIR, '__pycache__'), { recursive: true, force: true });
  console.log('\n✓ Kokoro uninstalled successfully');
}
