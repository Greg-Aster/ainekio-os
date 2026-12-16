#!/usr/bin/env node
// Main command dispatcher. The lightweight help-only launcher lives in entry.ts.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import readline from 'node:readline';
import { execFileSync, spawn } from 'node:child_process';
import fg from 'fast-glob';
import {
  systemPaths,
  getProfilePaths,
  today,
  loadPersonaCore,
  loadDecisionRules,
  getIdentitySummary,
  setTrustLevel,
  captureEvent,
  createTask,
  updateTaskStatus,
  listActiveTasks,
  searchMemory,
  audit,
  auditDataChange,
  auditSecurity,
  ollama,
  getAgentCatalogSnapshot,
  listAvailableAgents,
  getAgentMonitorSnapshot,
  getAgentLogs,
  getAgentStats,
  isAgentRunning,
  getRunningAgents,
  stopAgent,
  startAgentProcess,
  queryIndex,
  getIndexStatus,
  buildRagContext,
  getBigBrotherSessionState,
  stopBigBrotherSession,
  // Multi-user support
  withUserContext,
  listUsers,
  getUserByUsername,
  updatePassword,
  getUserContext,
  // Runtime mode
  isHeadless,
  // LUKS encryption
  isPolkitConfigured,
  checkLuks,
} from '@metahuman/core';
import { verifyRecoveryCode, getRemainingRecoveryCodesCount } from '@metahuman/core/recovery-codes';
import {
  agentHandlerId,
  agentTaskType,
  isPersistentService,
  submitCoordinatorWork,
  submitMemoryIndexRefresh,
} from '@metahuman/core/queue';
import { personaCommand } from './commands/persona.js';
import { kokoroCommand } from './commands/kokoro.js';
import { voiceServerCommand } from './commands/voice-server.js';
import { profileCommand } from './commands/profile.js';
import {
  backendCommand,
  ollamaCommand,
} from './commands/model-backends.js';
import { printHelp } from './help.js';

// Get default owner username for CLI operations
function getDefaultUsername(): string {
  try {
    const users = listUsers();
    const owner = users.find(u => u.role === 'owner');
    return owner?.username || 'default';
  } catch {
    return 'default';
  }
}

// Get profile paths for current CLI context
function getCliPaths() {
  return getProfilePaths(getDefaultUsername());
}

function ensureInitialized(): void {
  const profilePaths = getCliPaths();
  const required = [
    profilePaths.personaCore,
    profilePaths.personaDecisionRules,
    profilePaths.personaRoutines,
    profilePaths.personaRelationships,
  ];

  for (const file of required) {
    if (!fs.existsSync(file)) {
      console.error('MetaHuman not initialized. Run: mh init');
      process.exit(1);
    }
  }
}

function countEventsForYear(year: string): number {
  const profilePaths = getCliPaths();
  if (!fs.existsSync(profilePaths.episodic)) return 0;

  let count = 0;
  const stack: string[] = [profilePaths.episodic];

  while (stack.length > 0) {
    const dir = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(fullPath);
      } else if (entry.isFile() && entry.name.endsWith('.json')) {
        try {
          const data = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
          const tsYear = data?.timestamp ? new Date(data.timestamp).getFullYear().toString() : '';
          if (tsYear === year) {
            count++;
          }
        } catch {
          // ignore malformed files
        }
      }
    }
  }

  return count;
}

function init(): void {
  const profilePaths = getCliPaths();

  // Create all required directories
  // Profile-specific directories
  const profileDirs = [
    profilePaths.persona,
    profilePaths.episodic,
    profilePaths.semantic,
    profilePaths.procedural,
    profilePaths.preferences,
    profilePaths.inbox,
    profilePaths.inboxArchive,
    profilePaths.tasks + '/active',
    profilePaths.tasks + '/completed',
    profilePaths.tasks + '/projects',
    profilePaths.decisions,
    profilePaths.actions,
    profilePaths.sync,
    profilePaths.logs + '/audit',
    profilePaths.out,
  ];

  // System-level directories
  const systemDirs = [
    systemPaths.agents,
    systemPaths.skills,
  ];

  for (const dir of [...profileDirs, ...systemDirs]) {
    fs.mkdirSync(dir, { recursive: true });
  }

  console.log('✓ Directory structure created');

  // Copy template files to create working configs
  const templateMappings = [
    // Persona templates (profile-specific)
    { template: profilePaths.persona + '/core.json.template', target: profilePaths.personaCore },
    { template: profilePaths.persona + '/relationships.json.template', target: profilePaths.persona + '/relationships.json' },
    { template: profilePaths.persona + '/routines.json.template', target: profilePaths.persona + '/routines.json' },
    { template: profilePaths.persona + '/decision-rules.json.template', target: profilePaths.persona + '/decision-rules.json' },
    // etc/ config templates (system-level)
    { template: systemPaths.etc + '/sleep.json.template', target: systemPaths.etc + '/sleep.json' },
    { template: systemPaths.etc + '/voice.json.template', target: systemPaths.etc + '/voice.json' },
    { template: systemPaths.etc + '/logging.json.template', target: systemPaths.etc + '/logging.json' },
  ];

  let copiedFiles = 0;
  let skippedFiles = 0;

  for (const { template, target } of templateMappings) {
    // Only copy if template exists and target doesn't
    if (fs.existsSync(template) && !fs.existsSync(target)) {
      try {
        fs.copyFileSync(template, target);
        copiedFiles++;
      } catch (error) {
        console.log(`  ! Failed to copy ${path.basename(template)}`);
      }
    } else if (fs.existsSync(target)) {
      skippedFiles++;
    }
  }

  if (copiedFiles > 0) {
    console.log(`✓ Copied ${copiedFiles} template files to create working configs`);
  }
  if (skippedFiles > 0) {
    console.log(`✓ Skipped ${skippedFiles} files (already exist)`);
  }

  // Check if persona files exist
  if (fs.existsSync(profilePaths.personaCore)) {
    console.log('\n📝 Next steps:');
    console.log('  1. Edit persona/core.json with your details');
    console.log('  2. Update persona/routines.json with your schedule');
    console.log('  3. Review etc/*.json for runtime settings');
    console.log('  4. Run: mh status');

    // Audit initialization
    audit({
      level: 'info',
      category: 'system',
      event: 'system_initialized',
      details: { templatesCreated: copiedFiles, filesSkipped: skippedFiles },
      actor: 'human',
    });
  }
}

function status(): void {
  try {
    console.log(getIdentitySummary());

    console.log('\n📊 System Status');
    console.log('================\n');

    const activeTasks = listActiveTasks();
    console.log(`Active Tasks: ${activeTasks.length}`);

    if (activeTasks.length > 0) {
      console.log('\nTop Priority Tasks:');
      activeTasks.slice(0, 5).forEach(task => {
        console.log(`  [${task.priority}] ${task.title} (${task.status})`);
      });
    }

    // Check recent events
    const year = new Date().getFullYear().toString();
    const eventsThisYear = countEventsForYear(year);
    console.log(`\nRecent Events: ${eventsThisYear} this year`);

  } catch (error) {
    console.error('Not initialized. Run: mh init');
  }
}

async function startServices(options: { restart?: boolean; force?: boolean } = {}): Promise<void> {
  const restart = options.restart !== undefined ? options.restart : true;
  const force = options.force ?? false;
  // NOTE: Don't call ensureInitialized() here - the web server should start
  // regardless of whether any user's profile is available. Users will see
  // the AuthGate login screen if not authenticated.

  const bootAgents = getAgentMonitorSnapshot().bootAgents
    .filter(agent => agent.enabled && agent.startOnSystemBoot)
    .map(agent => agent.agentId);
  const defaults = isHeadless()
    ? []
    : [...new Set(bootAgents)];

  if (isHeadless()) {
    console.log('⚠️  Headless mode active - no boot-managed agents started');
    console.log('   Clear headless mode before the next start to include boot-managed agents');
  }

  if (restart) {
    const running = getRunningAgents();
    const toRestart = running.filter(agent => defaults.includes(agent.name));
    if (toRestart.length > 0) {
      console.log('• Restarting background agents...');
      for (const agent of toRestart) {
        const result = await stopAgent(agent.name, force);
        if (!result.success) {
          console.error(result.message);
          process.exitCode = 1;
        }
      }
    }
  }

  const spawnAgent = async (agentName: string) => {
    console.log(`• Starting ${agentName}...`);
    const result = await startAgentProcess(agentName, {
      actor: 'system',
      source: 'cli/start',
      useBootstrap: true,
      detached: true,
      waitForMs: 5_000,
      checkLock: true,
    });
    if (result.alreadyRunning) {
      console.log(`• ${agentName} already running`);
    } else if (!result.started) {
      console.error(`Failed to start ${agentName}: ${result.error || 'unknown error'}`);
      process.exitCode = 1;
    }
  };

  await Promise.all(defaults.map(spawnAgent));
  if (process.exitCode) console.error('Some background services failed to start.');
  else console.log('Background services started (if not already running).');
}

function capture(args: string[]): void {
  ensureInitialized();

  const content = args.join(' ');
  if (!content) {
    console.error('Usage: mh capture "your observation here"');
    process.exit(1);
  }

  const filepath = captureEvent(content);
  console.log(`✓ Captured to: ${filepath}`);

  // Audit the capture
  auditDataChange({
    type: 'create',
    resource: 'episodic_event',
    path: filepath,
    actor: 'human',
    details: { contentLength: content.length },
  });
}

async function remember(args: string[]): Promise<void> {
  ensureInitialized();

  const query = args.join(' ');
  if (!query) {
    console.error('Usage: mh remember <search query>');
    process.exit(1);
  }

  // Prefer semantic search if index exists
  const status = getIndexStatus();
  if (status.exists) {
    try {
      const list = await queryIndex(query, { topK: 10 });
      if (list.length === 0) {
        console.log('No matches found');
        audit({ level: 'info', category: 'action', event: 'memory_search', details: { mode: 'semantic', query, results: 0 }, actor: 'human' });
        return;
      }
      console.log(`Top matches (semantic, model=${status.model}):\n`);
      list.forEach(({ item, score }) => {
        const rel = item.path.startsWith(systemPaths.root) ? item.path.slice(systemPaths.root.length + 1) : item.path;
        console.log(`  ${(score * 100).toFixed(1).padStart(5)}%  ${rel}`);
        console.log(`      ${item.text.slice(0, 100)}${item.text.length > 100 ? '…' : ''}`);
      });
      const topScore = list.length ? list[0].score : 0;
      audit({ level: 'info', category: 'action', event: 'memory_search', details: { mode: 'semantic', query, results: list.length, topScore }, actor: 'human' });
      return;
    } catch (err) {
      console.error('Semantic search failed, falling back:', (err as Error).message);
    }
  }

  const results = searchMemory(query);
  if (results.length === 0) console.log('No matches found');
  else {
    console.log(`Found ${results.length} matches:\n`);
    results.forEach(r => console.log(`  ${r}`));
  }
  audit({ level: 'info', category: 'action', event: 'memory_search', details: { mode: 'keyword', query, results: results.length }, actor: 'human' });
}

function task(args: string[]): void {
  ensureInitialized();

  const subcommand = args[0];

  if (!subcommand) {
    // List tasks
    const tasks = listActiveTasks();
    if (tasks.length === 0) {
      console.log('No active tasks');
      return;
    }

    console.log('Active Tasks:\n');
    tasks.forEach(t => {
      console.log(`[${t.priority}] ${t.title}`);
      console.log(`    Status: ${t.status} | ID: ${t.id}`);
      if (t.due) console.log(`    Due: ${t.due}`);
      console.log('');
    });
    return;
  }

  if (subcommand === 'add') {
    const title = args.slice(1).join(' ');
    if (!title) {
      console.error('Usage: mh task add "task title"');
      process.exit(1);
    }
    const filepath = createTask(title);
    console.log(`✓ Created: ${filepath}`);

    // Audit task creation
    auditDataChange({
      type: 'create',
      resource: 'task',
      path: filepath,
      actor: 'human',
      details: { title },
    });
  } else if (subcommand === 'done') {
    const taskId = args[1];
    if (!taskId) {
      console.error('Usage: mh task done <task-id>');
      process.exit(1);
    }
    updateTaskStatus(taskId, 'done');
    console.log(`✓ Task completed: ${taskId}`);

    // Audit task completion
    auditDataChange({
      type: 'update',
      resource: 'task',
      path: taskId,
      actor: 'human',
      details: { status: 'done' },
    });
  } else if (subcommand === 'start') {
    const taskId = args[1];
    if (!taskId) {
      console.error('Usage: mh task start <task-id>');
      process.exit(1);
    }
    updateTaskStatus(taskId, 'in_progress');
    console.log(`✓ Task started: ${taskId}`);

    // Audit task start
    auditDataChange({
      type: 'update',
      resource: 'task',
      path: taskId,
      actor: 'human',
      details: { status: 'in_progress' },
    });
  } else {
    console.error('Unknown subcommand. Usage: mh task [list|add|done|start]');
  }
}

function trust(args: string[]): void {
  const level = args[0];

  if (level) {
    const isAgentEnv = (
      process.env.MH_AGENT_SUBPROCESS === '1'
      || process.env.MH_DISABLE_TRUST_MUTATION === '1'
      || process.env.IS_SANDBOX === '1'
      || process.env.QWEN_CODE === '1'
      || process.env.CLAUDECODE === '1'
      || Boolean(process.env.CODEX_SANDBOX_NETWORK_DISABLED)
    );
    if (isAgentEnv || !process.stdin.isTTY || !process.stdout.isTTY) {
      auditSecurity({
        type: 'trust_cli_self_escalation_blocked',
        severity: 'high',
        description: 'Blocked non-interactive or agent CLI trust level mutation attempt',
        details: {
          actor: 'cli',
          attemptedLevel: level,
          isAgentEnv,
          stdinTTY: Boolean(process.stdin.isTTY),
          stdoutTTY: Boolean(process.stdout.isTTY),
        },
      });
      console.error('SecurityError: Trust level cannot be modified from an automated agent, piped shell, or non-interactive CLI subprocess.');
      process.exit(1);
    }
  }

  ensureInitialized();

  if (!level) {
    const rules = loadDecisionRules();
    console.log(`Current trust level: ${rules.trustLevel}${rules.yoloMode ? ' (YOLO)' : ''}`);
    console.log(`\nAvailable modes:`);
    rules.availableModes.forEach((mode: string) => {
      const desc = (rules as any).modeDescription?.[mode] ?? '';
      const current = mode === rules.trustLevel ? ' (current)' : '';
      console.log(`  ${mode}${current}`);
      if (desc) console.log(`    ${desc}`);
    });
    return;
  }

  setTrustLevel(level);
}


async function find(args: string[]): Promise<void> {
  const description = args.join(' ');
  if (!description) {
    console.error('Usage: mh find <description of file>');
    console.error('Example: mh find the file that configures the database');
    process.exit(1);
  }

  console.log('🔍 Searching for files and asking the AI...');

  try {
    // 1. Get a list of all files in the project
    const files: string[] = await fg('**/*', { 
        cwd: systemPaths.root,
        ignore: ['**/node_modules/**', '**/.git/**', '**/dist/**'],
        absolute: false, // Use relative paths for a cleaner prompt
    });

    // 2. Construct the prompt
    const systemPrompt = `You are an expert programmer and your task is to find a specific file in a project based on a user's description. From the following list of file paths, please identify the single most likely path that matches the user's request. Respond with only the file path and nothing else.`;

    const userPrompt = `
User Request: "${description}"

File List:
----------
${files.join('\n')}
----------

Based on the user's request, what is the most likely file path?`;

    const messages: { role: 'system' | 'user' | 'assistant'; content: string }[] = [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
    ];

    // 3. Ask the AI
    const model = 'phi3:mini';
    const response = await ollama.chat(model, messages);
    const filePath = response.message.content.trim();

    console.log(`\n🤖 The AI suggests this file:`);
    console.log(filePath);

  } catch (error) {
    console.error(`An error occurred: ${(error as Error).message}`);
  }
}

async function chat(): Promise<void> {
  ensureInitialized();

  const persona = loadPersonaCore();
  const model = 'phi3:mini'; // Or load from config

  const systemPrompt = `
    You are the digital personality extension of ${persona.identity.name}. Your purpose is to act as their parallel intelligence, assisting them in achieving their goals.

    Your personality is defined as: ${persona.personality.description}
    Your core values are: ${persona.values.core.map((v: any) => v.value).join(', ')}
    Your communication style should be: ${persona.personality.communicationStyle}

    Converse with the user, acting as their digital personality extension. Be helpful, proactive, and stay true to their defined persona.
  `.trim();

  console.log(`Connecting to your digital personality extension (${model})...`);
  console.log('Type "exit" or "quit" to end the session.\n');

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  const messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }> = [
    { role: 'system', content: systemPrompt },
  ];

  const chatLoop = async () => {
    rl.question('You: ', async (input: string) => {
      if (input.toLowerCase() === 'exit' || input.toLowerCase() === 'quit') {
        console.log('Disconnected from digital personality extension.');
        rl.close();
        return;
      }

      // Augment with retrieved context if available
      let augmented = input;
      const idxStatus = getIndexStatus();
      if (idxStatus.exists) {
        try {
          const hits = await queryIndex(input, { topK: 8 });
          const threshold = 0.3;
          const filtered = hits.filter(h => h.score >= threshold);
          // If no semantic grounding, answer conservatively and skip model call
          if (filtered.length === 0) {
            const topScore = hits.length > 0 ? hits[0].score : 0;
            audit({
              level: 'info',
              category: 'action',
              event: 'chat_context_retrieved',
              details: { query: input, topScore, used: 0, total: hits.length, threshold, model: idxStatus.model },
              actor: 'system',
            });
            console.log("\ndigital personality extension: I'm not sure — I don't have that in my memory yet.\n");
            return chatLoop();
          }
          const ctx = buildRagContext(filtered, 1800);
          augmented = `${input}\n\n[Context]\n${ctx}`;
          // Audit retrieval
          const topScore = hits.length > 0 ? hits[0].score : 0;
          audit({
            level: 'info',
            category: 'action',
            event: 'chat_context_retrieved',
            details: { query: input, topScore, used: filtered.length, total: hits.length, threshold, model: idxStatus.model },
            actor: 'system',
          });
        } catch {}
      }

      // Reinforce strict grounding per turn
      messages.push({ role: 'system', content: 'Answer only from the provided context. If the context lacks the answer, reply: "I don\'t know".' });
      messages.push({ role: 'user', content: augmented });

      try {
        const response = await ollama.chat(model, messages);
        console.log(`\ndigital personality extension: ${response.message.content}\n`);
        messages.push({ role: 'assistant', content: response.message.content });

        chatLoop();
      } catch (error) {
        console.error(`Error: ${(error as Error).message}`);
        chatLoop();
      }
    });
  };

  chatLoop();
}

  async function agent(args: string[]): Promise<void> {
  const subcommand = args[0];

  if (!subcommand) {
    console.error('Usage: mh agent <subcommand> [args]');
    console.error('\nSubcommands:');
    console.error('  run <name>          Run an agent');
    console.error('  list                List available agents');
    console.error('  status [name]       Show agent statistics');
    console.error('  logs [name]         View recent agent logs');
    process.exit(1);
  }

  switch (subcommand) {
    case 'run': {
      const agentName = args[1];

      if (!agentName) {
        console.error('Usage: mh agent run <agent-name>');
        process.exit(1);
      }

      const catalogAgent = getAgentCatalogSnapshot().agents.find(agent => agent.id === agentName);
      if (!catalogAgent?.canRun) {
        throw new Error(`Agent '${agentName}' is not a runnable public agent`);
      }

      if (isPersistentService(agentName)) {
        if (isAgentRunning(agentName)) {
          console.error(`Service '${agentName}' is already running. Use: mh agent stop ${agentName}`);
          process.exit(1);
        }
        console.log(`Starting service: ${agentName}...`);
        const result = await startAgentProcess(agentName, {
          actor: 'system',
          source: 'cli/service/run',
          useBootstrap: true,
          detached: true,
          waitForMs: 5000,
          checkLock: true,
          readyPattern: /\bstarted\b|\bready\b/i,
        });
        if (!result.started) {
          console.error(`Failed to start service '${agentName}': ${result.error || 'unknown error'}`);
          process.exit(1);
        }
        console.log(result.pid ? `Service '${agentName}' started with PID ${result.pid}` : `Service '${agentName}' started`);
        break;
      }

      ensureInitialized();
      const username = getUserContext()?.username
        || listUsers().find(user => user.role === 'owner')?.username
        || 'system';
      const work = await submitCoordinatorWork({
        type: agentTaskType(agentName),
        handler: agentHandlerId(agentName),
        source: 'user',
        username,
        priority: 'normal',
        input: { agentId: agentName, args: args.slice(2), triggeredBy: 'cli' },
        metadata: { producer: 'cli-agent-run', agentId: agentName },
      });
      console.log(`Agent '${agentName}' queued as work ${work.id}`);
      break;
    }

    case 'list': {
      const agents = listAvailableAgents();
      if (agents.length === 0) {
        console.log('No agents found');
      } else {
        console.log(`Available Agents (${agents.length}):\n`);
        agents.forEach(name => {
          console.log(`  ${name}`);
        });
      }
      break;
    }

    case 'status': {
      const agentName = args[1];

      if (!agentName) {
        const agents = listAvailableAgents();
        console.log('Agent Status Summary (retained Coordinator work):\n');
        agents.forEach(name => {
          const stats = getAgentStats(name);
          console.log(`  ${name}:`);
          console.log(`    Total runs: ${stats.totalRuns}`);
          console.log(`    Successful: ${stats.successfulRuns}`);
          console.log(`    Failed: ${stats.failedRuns}`);
          if (stats.lastRun) {
            console.log(`    Last run: ${new Date(stats.lastRun).toLocaleString()}`);
          }
          console.log('');
        });
      } else {
        const stats = getAgentStats(agentName);
        console.log(`Agent: ${agentName} (retained Coordinator work)\n`);
        console.log(`Total runs: ${stats.totalRuns}`);
        console.log(`Successful: ${stats.successfulRuns}`);
        console.log(`Failed: ${stats.failedRuns}`);
        if (stats.lastRun) {
          console.log(`Last run: ${new Date(stats.lastRun).toLocaleString()}`);
        }
      }
      break;
    }

    case 'logs': {
      const agentName = args[1];
      const logs = getAgentLogs(agentName, 20);

      if (logs.length === 0) {
        console.log('No logs found');
      } else {
        console.log(`Recent Agent Logs${agentName ? ` for ${agentName}` : ''}:\n`);
        logs.forEach(log => {
          const time = new Date(log.timestamp).toLocaleTimeString();
          const level = log.level.toUpperCase().padEnd(5);
          console.log(`[${time}] [${level}] ${log.agent}: ${log.message}`);
        });
      }
      break;
    }

    case 'ps': {
      const running = getRunningAgents();
      if (running.length === 0) {
        console.log('No agents currently running.');
        break;
      }
      console.log('Running agents:\n');
      for (const agent of running) {
        const uptime = Math.floor((Date.now() - new Date(agent.startTime).getTime()) / 1000);
        const hours = Math.floor(uptime / 3600);
        const minutes = Math.floor((uptime % 3600) / 60);
        const seconds = uptime % 60;
        const uptimeStr = hours > 0 ? `${hours}h ${minutes}m` : minutes > 0 ? `${minutes}m ${seconds}s` : `${seconds}s`;
        console.log(`  ${agent.name.padEnd(20)} pid=${agent.pid.toString().padEnd(6)} uptime=${uptimeStr.padEnd(10)} started ${agent.startTime}`);
      }
      break;
    }

    case 'stop': {
      const target = args[1];
      const force = args.includes('--force');
      if (!target) {
        console.error('Usage: mh agent stop <name>|--all [--force]');
        process.exit(1);
      }

      const stopOne = async (name: string) => {
        const result = await stopAgent(name, force);
        if (result.success) {
          console.log(`${result.message} (pid ${result.pid})`);
        } else {
          console.error(result.message);
          process.exitCode = 1;
        }
      };

      if (target === '--all') {
        const running = getRunningAgents();
        if (running.length === 0) {
          console.log('No agents currently running.');
        } else {
          await Promise.all(running.map(agent => stopOne(agent.name)));
        }
      } else {
        await stopOne(target);
      }
      break;
    }

    default:
      console.error(`Unknown subcommand: ${subcommand}`);
      console.error('Run: mh agent (without args) for help');
      process.exit(1);
  }
}

function ingestCmd(args: string[]): void {
  ensureInitialized();

  const src = args[0];
  if (!src) {
    console.error('Usage: mh ingest <file-or-directory>');
    process.exit(1);
  }

  const abs = path.resolve(process.cwd(), src);
  const copied: string[] = [];

  const copyFile = (p: string) => {
    const name = path.basename(p);
    const stamp = new Date().toISOString().replace(/[-:T.Z]/g, '').slice(0, 14);
    const destName = `${stamp}-${name}`;
    const dest = path.join(getCliPaths().inbox, destName);
    fs.mkdirSync(getCliPaths().inbox, { recursive: true });
    fs.copyFileSync(p, dest);
    copied.push(dest);
  };

  const stat = fs.statSync(abs);
  if (stat.isDirectory()) {
    // Copy first-level files only
    for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
      if (entry.isFile()) {
        copyFile(path.join(abs, entry.name));
      }
    }
  } else if (stat.isFile()) {
    copyFile(abs);
  } else {
    console.error('Path is neither file nor directory:', abs);
    process.exit(1);
  }

  console.log(`Copied ${copied.length} file(s) to inbox: ${getCliPaths().inbox}`);
  console.log('Run: mh agent run ingestor');
}

async function indexCmd(args: string[]): Promise<void> {
  ensureInitialized();
  const sub = args[0];
  if (!sub) {
    console.error('Usage: mh index <build|query> [args]');
    process.exit(1);
  }

  switch (sub) {
    case 'build': {
      // Check if user context is set
      const ctx = getUserContext();
      if (!ctx || ctx.username === 'anonymous') {
        console.error('Error: User context required for index build.');
        console.error('Usage: mh --user <username> index build');
        console.error('\nExample: mh --user greggles index build');
        process.exit(1);
      }
      console.log(`Queuing memory index rebuild for ${ctx.username}...`);
      try {
        const task = await submitMemoryIndexRefresh({
          username: ctx.username,
          source: 'user',
          force: true,
          metadata: { producer: 'cli-index-build' },
        });
        console.log(`✓ Index rebuild queued as work ${task.id}`);
      } catch (err) {
        const msg = (err as Error).message;
        console.error('Failed to queue index rebuild:', msg);
        console.error('Tip: Ensure the MetaHuman server and Work Coordinator are running.');
        process.exit(1);
      }
      break;
    }
    case 'query': {
      const q = args.slice(1).join(' ');
      if (!q) {
        console.error('Usage: mh index query "text"');
        process.exit(1);
      }
      try {
        const results = await queryIndex(q, { topK: 10 });
        if (results.length === 0) {
          console.log('No results');
          return;
        }
        console.log(`Top matches:\n`);
        results.forEach(({ item, score }) => {
          const rel = item.path.startsWith(systemPaths.root) ? item.path.slice(systemPaths.root.length + 1) : item.path;
          console.log(`  ${(score * 100).toFixed(1).padStart(5)}%  ${rel}`);
          console.log(`      ${item.text.slice(0, 120)}${item.text.length > 120 ? '…' : ''}`);
        });
      } catch (err) {
        console.error('Query failed:', (err as Error).message);
        process.exit(1);
      }
      break;
    }
    default:
      console.error(`Unknown subcommand: ${sub}`);
      process.exit(1);
  }
}

function getCurrentOsUsername(): string {
  const envUser = process.env.USER || process.env.USERNAME || '';
  if (envUser) return envUser;
  try {
    return os.userInfo().username;
  } catch {
    return '';
  }
}

function isUserInGroup(username: string, groupName: string): boolean {
  const trimmed = username.trim();
  if (!trimmed || trimmed.startsWith('-')) return false;
  try {
    const output = execFileSync('id', ['-Gn', trimmed], { encoding: 'utf-8' }).trim();
    return output.split(/\s+/).includes(groupName);
  } catch {
    return false;
  }
}

function isLuksHelperOutOfDate(): boolean {
  const installedHelper = '/usr/local/bin/metahuman-luks-helper';
  const repoHelper = path.join(systemPaths.root, 'scripts', 'polkit', 'metahuman-luks-helper');
  try {
    if (!fs.existsSync(installedHelper) || !fs.existsSync(repoHelper)) {
      return false;
    }
    return !fs.readFileSync(installedHelper).equals(fs.readFileSync(repoHelper));
  } catch {
    return false;
  }
}

async function setupCmd(args: string[]): Promise<void> {
  const subcommand = args[0];

  if (!subcommand) {
    console.log(`
Setup Commands — Configure MetaHuman OS
========================================

Usage: mh setup <subcommand>

Subcommands:
  encryption [--force|--upgrade]  Configure or update passwordless encryption (LUKS)
  status                          Check setup status

Examples:
  mh setup status
  mh setup encryption
  mh setup encryption --upgrade
`);
    return;
  }

  switch (subcommand) {
    case 'status': {
      console.log('\nMetaHuman OS Setup Status');
      console.log('=========================\n');

      // Check LUKS tools
      const luks = checkLuks();
      console.log(`LUKS (cryptsetup): ${luks.installed ? `✓ Installed (v${luks.version})` : '✗ Not installed'}`);

      // Check polkit configuration
      const polkitReady = isPolkitConfigured();
      const helperOutOfDate = polkitReady && isLuksHelperOutOfDate();
      console.log(`Polkit (passwordless encryption): ${polkitReady ? (helperOutOfDate ? '⚠️  Configured (helper out of date)' : '✓ Configured') : '✗ Not configured'}`);

      // Check metahuman group membership
      const username = getCurrentOsUsername();
      const inGroup = isUserInGroup(username, 'metahuman');
      console.log(`User in 'metahuman' group: ${inGroup ? '✓ Yes' : '✗ No'}`);

      console.log('');

      if (!polkitReady) {
        console.log('💡 To enable passwordless encryption, run:');
        console.log('   mh setup encryption');
      } else if (helperOutOfDate) {
        console.log('⚠️  Installed LUKS helper differs from this repository version.');
        console.log('   Run: mh setup encryption --upgrade');
      } else if (!inGroup) {
        console.log('💡 You need to log out and back in for group membership to take effect.');
      } else {
        console.log('✓ Encryption setup complete! LUKS volumes can be managed without password prompts.');
      }
      break;
    }

    case 'encryption': {
      console.log('\nMetaHuman OS — Encryption Setup');
      console.log('================================\n');

      const forceSetup = args.includes('--force') || args.includes('--upgrade') || args.includes('-f');
      const polkitReady = isPolkitConfigured();
      const helperOutOfDate = polkitReady && isLuksHelperOutOfDate();

      // Skip setup only if already configured, up to date, and not explicitly forced/upgraded
      if (polkitReady && !forceSetup && !helperOutOfDate) {
        console.log('✓ Polkit is already configured for passwordless encryption.');

        const username = getCurrentOsUsername();
        const inGroup = isUserInGroup(username, 'metahuman');

        if (inGroup) {
          console.log('✓ You are in the metahuman group.');
          console.log('\n✓ Encryption is fully configured!');
        } else {
          console.log('⚠️  You are not in the metahuman group yet.');
          console.log('\n💡 Log out and back in for group membership to take effect.');
        }
        console.log('\nTo reinstall or update the LUKS helper/policy, run: mh setup encryption --upgrade');
        return;
      }

      if (polkitReady && helperOutOfDate && !forceSetup) {
        console.log('⚠️  Installed LUKS helper differs from this repository version; updating configuration...\n');
      } else if (polkitReady && forceSetup) {
        console.log('Reinstalling/updating polkit LUKS configuration...\n');
      }

      // Check if cryptsetup is available
      const luks = checkLuks();
      if (!luks.installed) {
        console.log('⚠️  cryptsetup is not installed.');
        console.log('\nInstall it with:');
        console.log('  Ubuntu/Debian: sudo apt install cryptsetup');
        console.log('  Fedora/RHEL:   sudo dnf install cryptsetup');
        console.log('  Arch:          sudo pacman -S cryptsetup');
        console.log('\nThen run: mh setup encryption');
        return;
      }

      // Check if setup script exists
      const setupScript = path.join(systemPaths.root, 'scripts', 'setup-encryption.sh');
      if (!fs.existsSync(setupScript)) {
        console.error('Error: Setup script not found at', setupScript);
        process.exit(1);
      }

      console.log('This will configure polkit to allow passwordless LUKS operations.');
      console.log('You will be prompted for your sudo password.\n');
      console.log('What it does:');
      console.log('  1. Installs polkit policy (defines allowed actions)');
      console.log('  2. Installs polkit rules (enables passwordless operation)');
      console.log('  3. Installs helper script (validates and executes commands)');
      console.log('  4. Creates "metahuman" group');
      console.log('  5. Adds your user to the group\n');

      // Prompt for confirmation
      const rl = readline.createInterface({
        input: process.stdin,
        output: process.stdout,
      });

      const answer = await new Promise<string>((resolve) => {
        rl.question('Continue? [Y/n] ', (ans) => {
          rl.close();
          resolve(ans);
        });
      });

      if (answer.toLowerCase() === 'n') {
        console.log('Cancelled.');
        return;
      }

      console.log('\nRunning setup script...\n');

      // Run the setup script with sudo
      await new Promise<void>((resolve) => {
        const child = spawn('sudo', [setupScript], {
          stdio: 'inherit',
          cwd: systemPaths.root,
        });

        child.on('close', (code) => {
          if (code === 0) {
            console.log('\n✓ Setup complete!');
            console.log('\n⚠️  IMPORTANT: You must log out and log back in');
            console.log('   for the group membership to take effect.\n');
            console.log('After logging back in, run: mh setup status');

            audit({
              level: 'info',
              category: 'system',
              event: 'encryption_setup_completed',
              details: { upgraded: polkitReady },
              actor: 'human',
            });
            resolve();
          } else {
            console.error(`\nSetup failed with exit code ${code}`);
            process.exit(1);
          }
        });

        child.on('error', (err) => {
          console.error('Failed to run setup script:', err.message);
          process.exit(1);
        });
      });
      break;
    }

    default:
      console.error(`Unknown subcommand: ${subcommand}`);
      console.error('Run: mh setup (without args) for help');
      process.exit(1);
  }
}

/**
 * Extract --user flag from arguments
 * Returns { username, filteredArgs }
 */
function extractUserFlag(args: string[]): { username: string | null; filteredArgs: string[] } {
  const userFlagIndex = args.findIndex(arg => arg === '--user' || arg === '-u');

  if (userFlagIndex === -1) {
    return { username: null, filteredArgs: args };
  }

  const username = args[userFlagIndex + 1];
  if (!username || username.startsWith('-')) {
    console.error('Error: --user flag requires a username');
    process.exit(1);
  }

  // Remove --user and username from args
  const filteredArgs = [
    ...args.slice(0, userFlagIndex),
    ...args.slice(userFlagIndex + 2)
  ];

  return { username, filteredArgs };
}

/**
 * User management commands
 */
function userCmd(args: string[]): void {
  const [subcommand, ...subargs] = args;

  switch (subcommand) {
    case 'list': {
      const users = listUsers();
      console.log('\nRegistered Users:');
      console.log('─'.repeat(50));

      if (users.length === 0) {
        console.log('No users registered yet.');
        console.log('\nTo register a new user, use the web UI at http://localhost:4321');
        return;
      }

      for (const user of users) {
        const roleColor = user.role === 'owner' ? '\x1b[35m' : '\x1b[36m';
        const reset = '\x1b[0m';

        console.log(`${roleColor}●${reset} ${user.username}`);
        console.log(`  Role: ${user.role}`);
        console.log(`  ID: ${user.id}`);
        if (user.lastLogin) {
          console.log(`  Last Login: ${new Date(user.lastLogin).toLocaleString()}`);
        }
        console.log('');
      }
      break;
    }

    case 'whoami': {
      const ctx = getUserContext();
      if (!ctx) {
        console.log('No user context active (running as system/root)');
        console.log('Use --user <username> to run commands as a specific user');
        return;
      }

      console.log('\nCurrent User Context:');
      console.log('─'.repeat(50));
      console.log(`Username: ${ctx.username}`);
      console.log(`User ID: ${ctx.userId}`);
      console.log(`Role: ${ctx.role}`);
      break;
    }

    case 'info': {
      const username = subargs[0];
      if (!username) {
        console.error('Error: user info requires a username');
        console.error('Usage: mh user info <username>');
        process.exit(1);
      }

      const user = getUserByUsername(username);
      if (!user) {
        console.error(`Error: User '${username}' not found`);
        process.exit(1);
      }

      console.log(`\nUser: ${user.username}`);
      console.log('─'.repeat(50));
      console.log(`ID: ${user.id}`);
      console.log(`Role: ${user.role}`);
      console.log(`Created: ${new Date(user.createdAt).toLocaleString()}`);
      if (user.lastLogin) {
        console.log(`Last Login: ${new Date(user.lastLogin).toLocaleString()}`);
      }
      if (user.metadata?.displayName) {
        console.log(`Display Name: ${user.metadata.displayName}`);
      }
      if (user.metadata?.email) {
        console.log(`Email: ${user.metadata.email}`);
      }

      // Show profile path
      const profilePath = path.join(systemPaths.root, 'profiles', username);
      if (fs.existsSync(profilePath)) {
        console.log(`\nProfile Path: ${profilePath}`);
      }
      break;
    }

    case 'reset-password': {
      const username = subargs[0];
      const useRecoveryCode = subargs.includes('--recovery');

      if (!username) {
        console.error('Error: reset-password requires a username');
        console.error('Usage: mh user reset-password <username> [--recovery]');
        console.error('       --recovery: Use a recovery code instead of owner access');
        process.exit(1);
      }

      const user = getUserByUsername(username);
      if (!user) {
        console.error(`Error: User '${username}' not found`);
        process.exit(1);
      }

      const rl = readline.createInterface({
        input: process.stdin,
        output: process.stdout
      });

      const promptForPassword = () => {
        rl.question('Enter new password: ', (password) => {
          if (!password || password.length < 4) {
            console.error('Error: Password must be at least 4 characters');
            rl.close();
            process.exit(1);
          }

          rl.question('Confirm new password: ', (confirmPassword) => {
            rl.close();

            if (password !== confirmPassword) {
              console.error('Error: Passwords do not match');
              process.exit(1);
            }

            updatePassword(user.id, password);
            console.log(`✓ Password updated successfully for user: ${username}`);

            const remainingCount = getRemainingRecoveryCodesCount(username);
            if (useRecoveryCode && remainingCount > 0) {
              console.log(`\n🔑 You have ${remainingCount} recovery codes remaining`);
            }

            auditSecurity({
              type: 'password_reset',
              severity: 'high',
              description: `Password reset for user ${username}`,
              details: { username, ownerReset: !useRecoveryCode, usedRecoveryCode: useRecoveryCode },
            });
          });
        });
      };

      if (useRecoveryCode) {
        // Require recovery code
        rl.question('Enter recovery code: ', (code) => {
          if (!verifyRecoveryCode(username, code)) {
            console.error('Error: Invalid or already-used recovery code');
            rl.close();
            process.exit(1);
          }

          console.log('✓ Recovery code verified');
          promptForPassword();
        });
      } else {
        // Owner reset (no recovery code needed)
        console.log('⚠️  Owner password reset (no recovery code required)');
        promptForPassword();
      }
      break;
    }

    default:
      console.log('User Management Commands:');
      console.log('  mh user list                      List all registered users');
      console.log('  mh user whoami                    Show current user context');
      console.log('  mh user info <name>               Show detailed info for a user');
      console.log('  mh user reset-password <name>     Reset password (owner access)');
      console.log('  mh user reset-password <name> --recovery  Reset using recovery code');
      console.log('');
      console.log('Multi-User CLI Usage:');
      console.log('  mh --user <username> <command>    Run command as specific user');
      console.log('  mh -u <username> <command>        Short form');
      console.log('');
      console.log('Examples:');
      console.log('  mh --user alice capture "Had coffee with Bob"');
      console.log('  mh -u bob task add "Review PR"');
      console.log('  mh --user charlie remember "project"');
  }
}

async function main() {
  // Extract --user flag before parsing command
  const allArgs = process.argv.slice(2);
  const { username, filteredArgs } = extractUserFlag(allArgs);
  const [command = 'help', ...args] = filteredArgs;

  // If --user flag is provided, set up user context
  let userContext: Parameters<typeof withUserContext>[0] | null = null;
  if (username) {
    const user = getUserByUsername(username);
    if (!user) {
      console.error(`Error: User '${username}' not found`);
      console.error('\nRun: mh user list  (to see all users)');
      process.exit(1);
    }

    userContext = {
      userId: user.id,
      username: user.username,
      role: user.role,
    };

    // Show context info on stderr so stdout remains clean for machine-readable commands
    console.error(`\x1b[36m→ Running as user: ${username}\x1b[0m\n`);
  }

  // Execute command (wrap with context if provided)
  const executeCommand = async () => {
    try {
      switch (command) {
      case 'start': {
        const allowedFlags = new Set(['--restart', '-r', '--no-restart', '--force', '-f']);
        const unknownFlags = args.filter(arg => !allowedFlags.has(arg));
        if (unknownFlags.length > 0) {
          console.error(`Unknown option(s) for mh start: ${unknownFlags.join(', ')}`);
          console.error('Usage: mh start [--restart|-r|--no-restart] [--force|-f]');
          process.exit(1);
        }
        const restart = !args.includes('--no-restart');
        const force = args.includes('--force') || args.includes('-f');
        await startServices({ restart, force });
        break;
      }
      case 'init':
        init();
        break;
      case 'status':
        status();
        break;
      case 'capture':
        capture(args);
        break;
      case 'remember':
        await remember(args);
        break;
      case 'find':
        await find(args);
        break;
      case 'task':
        task(args);
        break;
      case 'trust':
        trust(args);
        break;
      case 'chat':
        await chat();
        break;
      case 'agent':
        await agent(args);
        break;
      case 'ingest':
        ingestCmd(args);
        break;
      case 'ollama':
        await ollamaCommand(args);
        break;
      case 'backend':
        await backendCommand(args);
        break;
      case 'guide':
        console.log(`User Guide: ${systemPaths.root}/docs/user-guide/index.md`);
        break;
      case 'index':
        await indexCmd(args);
        break;
      case 'persona':
        await personaCommand(args);
        break;
      case 'kokoro':
        await kokoroCommand(args);
        break;
      case 'voice-server':
        await voiceServerCommand(args);
        break;
      case 'terminal': {
        const terminal = await import('@metahuman/core/terminal');
        if (args[0] === 'start') console.log(JSON.stringify(await terminal.startTerminalService(), null, 2));
        else if (args[0] === 'stop') { await terminal.stopTerminalService(); console.log('Terminal agent stopped'); }
        else if (args[0] === 'status') console.log(JSON.stringify(await terminal.getTerminalState(), null, 2));
        else console.log('Usage: mh terminal <start|stop|status>');
        break;
      }
      case 'big-brother':
        if (args[0] === 'status') {
          console.log(JSON.stringify(await getBigBrotherSessionState(), null, 2));
        } else if (args[0] === 'stop') {
          await stopBigBrotherSession();
          console.log('✓ Big Brother session stopped');
        } else {
          console.log('Usage: mh big-brother <status|stop>');
        }
        break;
      case 'user':
        userCmd(args);
        break;
      case 'profile':
        await profileCommand(args, username ?? undefined);
        break;
      case 'setup':
        await setupCmd(args);
        break;
      case 'help':
      case '--help':
      case '-h':
        printHelp();
        break;
      default:
        console.error(`Unknown command: ${command}`);
        console.error('Run: mh help');
        process.exit(1);
      }
    } catch (error) {
      console.error('Error:', (error as Error).message);
      process.exit(1);
    }
  };

  // Wrap with user context if provided.
  // Skip eager withUserContext for 'profile' management commands so inspecting/resetting
  // a locked LUKS/VeraCrypt profile does not fail before profileCommand handles lock state.
  if (userContext && command !== 'profile') {
    await withUserContext(userContext, executeCommand);
  } else {
    await executeCommand();
  }
}

main().catch(err => {
  console.error('Fatal error:', err);
  process.exit(1);
});
