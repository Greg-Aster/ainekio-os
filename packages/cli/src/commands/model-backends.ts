import process from 'node:process'
import readline from 'node:readline'
import {
  audit,
  detectAvailableBackends,
  ensureBackendRunning,
  getBackendStatus,
  startAssignedModelServices,
  getCurrentlyActiveUser,
  getUserContext,
  loadBackendConfig,
  ollama,
  resolveModel,
  switchBackend,
  type BackendType,
} from '@metahuman/core'

function normalizeOllamaTag(name: string): string {
  const trimmed = name.trim();
  return trimmed.includes(':') ? trimmed : `${trimmed}:latest`;
}

function resolveConfiguredOllamaModel(role: 'persona' | 'orchestrator' | 'embedder', username?: string): string | null {
  try {
    const resolved = resolveModel(role, undefined, username);
    if (resolved.provider === 'ollama' && resolved.model?.trim()) {
      return resolved.model.trim();
    }
  } catch {
    // Role not configured or unavailable for this profile
  }
  return null;
}

export async function ollamaCommand(args: string[]): Promise<void> {
  const subcommand = args[0];

  if (!subcommand) {
    console.error('Usage: mh ollama <subcommand> [args]');
    console.error('\nSubcommands:');
    console.error('  status              Check if Ollama is running');
    console.error('  list                List installed models');
    console.error('  pull <model>        Install a model');
    console.error('  delete <model>      Remove a model');
    console.error('  info <model>        Show model details');
    console.error('  chat <model>        Interactive chat session');
    console.error('  ask <model> "text"  One-shot question');
    console.error('  doctor              Run Ollama connectivity and configured model checks');
    process.exit(1);
  }

  try {
    const backendConfig = loadBackendConfig();
    ollama.setEndpoint(backendConfig.ollama.endpoint);

    switch (subcommand) {
      case 'status': {
        const running = await ollama.isRunning();
        if (running) {
          const ver = await ollama.version();
          console.log(`✓ Ollama is running (v${ver.version})`);
          console.log(`  Endpoint: ${backendConfig.ollama.endpoint}`);
        } else {
          console.log('✗ Ollama is not running');
          console.log(`  Endpoint: ${backendConfig.ollama.endpoint}`);
          console.log('  Start with: ollama serve');
        }
        break;
      }

      case 'list': {
        const models = await ollama.listModels();
        if (models.length === 0) {
          console.log('No models installed');
          console.log(`\nInstall a model with: mh ollama pull ${backendConfig.ollama.defaultModel}`);
        } else {
          console.log(`Installed Models (${models.length}):\n`);
          models.forEach(m => {
            const size = (m.size / 1e9).toFixed(2);
            console.log(`  ${m.name}`);
            console.log(`    Size: ${size} GB`);
            console.log(`    Modified: ${new Date(m.modified_at).toLocaleString()}`);
            if (m.details) {
              console.log(`    Family: ${m.details.family}`);
              console.log(`    Parameters: ${m.details.parameter_size}`);
            }
            console.log('');
          });
        }
        break;
      }

      case 'pull': {
        const modelName = args[1];
        if (!modelName) {
          console.error('Usage: mh ollama pull <model-name>');
          console.error(`Example: mh ollama pull ${backendConfig.ollama.defaultModel}`);
          process.exit(1);
        }

        console.log(`Pulling model: ${modelName}...`);
        await ollama.pullModel(modelName, (status) => {
          process.stdout.write(`\r${status}              `);
        });
        console.log(`\n✓ Model ${modelName} installed`);
        break;
      }

      case 'delete': {
        const modelName = args[1];
        if (!modelName) {
          console.error('Usage: mh ollama delete <model-name>');
          process.exit(1);
        }

        console.log(`Deleting model: ${modelName}...`);
        await ollama.deleteModel(modelName);
        console.log(`✓ Model ${modelName} deleted`);
        break;
      }

      case 'info': {
        const modelName = args[1];
        if (!modelName) {
          console.error('Usage: mh ollama info <model-name>');
          process.exit(1);
        }

        const info = await ollama.showModel(modelName);
        console.log(`Model: ${modelName}\n`);
        console.log(JSON.stringify(info, null, 2));
        break;
      }

      case 'chat': {
        const modelName = args[1];
        if (!modelName) {
          console.error('Usage: mh ollama chat <model-name>');
          console.error(`Example: mh ollama chat ${backendConfig.ollama.defaultModel}`);
          process.exit(1);
        }

        console.log(`Starting chat with ${modelName}...`);
        console.log('Type "exit" or "quit" to end the session.\n');

        const rl = readline.createInterface({
          input: process.stdin,
          output: process.stdout,
        });

        const messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }> = [];

        try {
          while (true) {
            const input = await new Promise<string | null>((resolve) => {
              const onClose = () => resolve(null);
              rl.once('close', onClose);
              rl.question('You: ', (answer) => {
                rl.off('close', onClose);
                resolve(answer);
              });
            });

            if (input === null || input.trim().toLowerCase() === 'exit' || input.trim().toLowerCase() === 'quit') {
              console.log('Goodbye!');
              break;
            }

            messages.push({ role: 'user', content: input });

            try {
              const response = await ollama.chat(modelName, messages);
              console.log(`\n${modelName}: ${response.message.content}\n`);
              messages.push({ role: 'assistant', content: response.message.content });

              // Audit the chat
              audit({
                level: 'info',
                category: 'action',
                event: 'ollama_chat',
                details: { model: modelName, messageCount: messages.length },
                actor: 'human',
              });
            } catch (error) {
              messages.pop();
              console.error(`Error: ${(error as Error).message}`);
            }
          }
        } finally {
          rl.close();
        }
        break;
      }

      case 'ask': {
        const modelName = args[1];
        const question = args.slice(2).join(' ');

        if (!modelName || !question) {
          console.error('Usage: mh ollama ask <model> "your question"');
          console.error(`Example: mh ollama ask ${backendConfig.ollama.defaultModel} "What is TypeScript?"`);
          process.exit(1);
        }

        console.log(`Asking ${modelName}...\n`);
        const response = await ollama.generate(modelName, question);
        console.log(response.response);

        // Audit the query
        audit({
          level: 'info',
          category: 'action',
          event: 'ollama_ask',
          details: { model: modelName, questionLength: question.length },
          actor: 'human',
        });
        break;
      }

      case 'doctor': {
        try {
          console.log('Ollama diagnostics:\n');
          console.log(`- Endpoint: ${backendConfig.ollama.endpoint}`);
          const running = await ollama.isRunning();
          console.log(`- Running: ${running ? 'yes' : 'no'}`);
          if (!running) {
            console.log('  Start with: ollama serve');
            process.exit(1);
          }
          const ver = await ollama.version();
          console.log(`- Version: ${ver.version}`);
          const models = await ollama.listModels();
          console.log(`- Installed models: ${models.map(m => m.name).join(', ') || '(none)'}`);

          const username = getUserContext()?.username || getCurrentlyActiveUser()?.username;
          const preferred = resolveConfiguredOllamaModel('persona', username)
            || resolveConfiguredOllamaModel('orchestrator', username)
            || backendConfig.ollama.defaultModel;
          const embedModel = resolveConfiguredOllamaModel('embedder', username);

          console.log(`- Configured chat model: ${preferred || '(none)'}`);
          console.log(`- Configured Ollama embedding model: ${embedModel || '(none)'}`);

          const installedTags = new Set(models.map(m => normalizeOllamaTag(m.name)));
          const hasPreferred = Boolean(preferred && installedTags.has(normalizeOllamaTag(preferred)));
          const hasEmbed = Boolean(embedModel && installedTags.has(normalizeOllamaTag(embedModel)));

          if (preferred && !hasPreferred) {
            console.log(`  WARN: Chat model not installed. Install: mh ollama pull ${preferred}`);
          }
          if (embedModel && !hasEmbed) {
            console.log(`  WARN: Embedding model not installed. Install: mh ollama pull ${embedModel}`);
          }

          // Smoke test chat
          if (preferred) {
            try {
              const resp = await ollama.generate(preferred, 'Say "ok".', { temperature: 0 });
              console.log(`- Chat test: ok (${Math.min(resp.response.length, 20)} chars)`);
            } catch (e) {
              console.log(`- Chat test: FAILED (${(e as Error).message})`);
            }
          }

          // Smoke test embeddings when an Ollama embedder is configured
          if (embedModel) {
            try {
              const emb = await ollama.embeddings(embedModel, 'hello world');
              console.log(`- Embeddings test: ok (dim=${emb.embedding.length})`);
            } catch (e) {
              console.log(`- Embeddings test: FAILED (${(e as Error).message})`);
            }
          } else {
            console.log('- Embeddings test: skipped (embedder role is not assigned to an Ollama model)');
          }
        } catch (e) {
          console.error('Doctor failed:', (e as Error).message);
          process.exit(1);
        }
        break;
      }

      default:
        console.error(`Unknown subcommand: ${subcommand}`);
        console.error('Run: mh ollama (without args) for help');
        process.exit(1);
    }
  } catch (error) {
    console.error(`Error: ${(error as Error).message}`);
    process.exit(1);
  }
}

export async function backendCommand(args: string[]): Promise<void> {
  const subcommand = args[0] || '';
  const validBackends: BackendType[] = ['llama-cpp', 'ollama', 'remote', 'auto'];

  if (!subcommand) {
    console.log(`
LLM Backend Management — Configure local and remote inference
=============================================================

Usage: mh backend <subcommand> [options]

Subcommands:
  status              Show current backend status and configuration
  start [--assigned]  Start the configured backend (or --assigned for active profile models)
  switch <backend>    Switch to a different backend (${validBackends.join('|')})
  detect              Detect available backends on the system

Examples:
  mh backend status
  mh backend start
  mh backend start --assigned
  mh backend switch llama-cpp
  mh backend switch ollama
  mh backend switch remote
  mh backend switch auto
  mh backend detect
`);
    return;
  }

  try {
    switch (subcommand) {
      case 'status': {
        const [available, status] = await Promise.all([
          detectAvailableBackends(),
          getBackendStatus(),
        ]);
        const config = loadBackendConfig();

        console.log(`\nLLM Backend Status`);
        console.log(`==================`);
        console.log(`Active Backend:   ${config.activeBackend.toUpperCase()}`);
        console.log(`Resolved Backend: ${status.resolvedBackend.toUpperCase()} (${status.health})`);
        if (status.reason) {
          console.log(`Status Note:      ${status.reason}`);
        }

        if (available.llamaCpp.configured || config.activeBackend === 'llama-cpp') {
          console.log(`\nllama.cpp: ${available.llamaCpp.running ? 'Running' : 'Offline'} at ${config.llamaCpp.endpoint}`);
          if (config.llamaCpp.model) console.log(`  - Model: ${config.llamaCpp.model}`);
          if (available.llamaCpp.error) console.log(`  - ${available.llamaCpp.error}`);
          if (config.activeBackend === 'llama-cpp' || status.resolvedBackend === 'llama-cpp') {
            console.log(`  - [ACTIVE]`);
          }
        }

        console.log(`\nOllama:`);
        console.log(`  - Status: ${available.ollama.running ? '✅ Running' : available.ollama.installed ? '⚪ Stopped' : '❌ Not installed'}`);
        console.log(`  - Endpoint: ${config.ollama.endpoint}`);
        if (available.ollama.model) {
          console.log(`  - Model: ${available.ollama.model}`);
        }
        if (config.activeBackend === 'ollama' || status.resolvedBackend === 'ollama') {
          console.log(`  - [ACTIVE]`);
        }

        if (available.remote.configured || config.activeBackend === 'remote') {
          console.log(`\nRemote:`);
          console.log(`  - Provider: ${available.remote.provider || '(not configured)'}`);
          console.log(`  - Credentials: ${available.remote.hasCredentials ? 'Configured' : 'Not configured'}`);
          if (config.remote?.model) {
            console.log(`  - Model: ${config.remote.model}`);
          }
          if (config.remote?.provider === 'server' && config.remote.serverUrl) {
            console.log(`  - Endpoint: ${config.remote.serverUrl}`);
          }
          if (config.activeBackend === 'remote' || status.resolvedBackend === 'remote') {
            console.log(`  - [ACTIVE]`);
          }
        }

        break;
      }

      case 'start': {
        if (args.includes('--assigned')) {
          const username = getUserContext()?.username || getCurrentlyActiveUser()?.username;
          if (!username) throw new Error('Authenticate and unlock a profile before starting its assigned model services');
          await startAssignedModelServices(username);
          console.log('Started model services selected in Status for ' + username);
          break;
        }
        const config = loadBackendConfig();
        console.log(`Starting configured backend: ${config.activeBackend}...`);
        const result = await ensureBackendRunning({
          forceStart: true,
        });

        if (!result.running) {
          console.error(`❌ Failed to start ${config.activeBackend}: ${result.error || 'unknown error'}`);
          process.exit(1);
        }

        console.log(`✅ Configured backend is running: ${config.activeBackend}`);
        break;
      }

      case 'switch': {
        const backend = args[1] as BackendType;
        if (!backend || !validBackends.includes(backend)) {
          console.error(`Usage: mh backend switch <${validBackends.join('|')}>`);
          process.exit(1);
        }

        console.log(`Switching to ${backend}...`);
        const result = await switchBackend(backend, { actor: 'cli' });

        if (result.success) {
          console.log(`✅ Switched to ${backend}`);
        } else {
          console.error(`❌ Failed to switch: ${result.error}`);
          process.exit(1);
        }
        break;
      }

      case 'detect': {
        console.log('Detecting available backends...');
        const available = await detectAvailableBackends();

        console.log(`\nAvailable Backends:`);
        console.log(`  llama.cpp: ${available.llamaCpp.running ? 'Running' : available.llamaCpp.configured ? 'Offline' : 'Not configured'}`);
        if (available.llamaCpp.model) console.log(`    - Model: ${available.llamaCpp.model}`);
        console.log(`  Ollama: ${available.ollama.installed ? '✅ Available' : '❌ Not available'}`);
        if (available.ollama.installed) {
          console.log(`    - Running: ${available.ollama.running ? 'Yes' : 'No'}`);
          if (available.ollama.model) {
            console.log(`    - Model: ${available.ollama.model}`);
          }
        }
        console.log(`  Remote: ${available.remote.configured ? `${available.remote.provider} (${available.remote.hasCredentials ? 'credentials available' : 'no credentials'})` : 'Not configured'}`);

        break;
      }

      default:
        console.error(`Unknown subcommand: ${subcommand}`);
        console.error('Run: mh backend (without args) for help');
        process.exit(1);
    }
  } catch (error) {
    console.error(`Error: ${(error as Error).message}`);
    process.exit(1);
  }
}
