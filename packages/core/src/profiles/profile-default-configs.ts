/**
 * Profile Default Directories & Configuration Templates
 *
 * Creates the profile directory tree and default etc/ & persona/ config files
 * when initializing a profile without _template/.
 */

import fs from 'fs-extra';
import path from 'path';
import { systemPaths, ROOT } from '../storage/path-builder.js';
import { readTrainingConfigSeed } from '../training/training-config.js';
import { createDefaultSleepConfig } from '../settings/sleep-config.js';

async function writeJsonIfMissing(filePath: string, data: unknown): Promise<void> {
  if (await fs.pathExists(filePath)) return;
  await fs.writeJson(filePath, data, { spaces: 2 });
}

async function ensureModelsRegistry(profileModelsPath: string, systemModelsPath: string): Promise<void> {
  const hasValidRegistry = await (async () => {
    if (!(await fs.pathExists(profileModelsPath))) return false;
    try {
      const data = await fs.readJson(profileModelsPath);
      return Boolean(data?.defaults && data?.models);
    } catch {
      return false;
    }
  })();

  if (hasValidRegistry) return;
  if (await fs.pathExists(profileModelsPath)) {
    throw new Error('Existing model registry is invalid; preserve it for repair: ' + profileModelsPath);
  }

  if (await fs.pathExists(systemModelsPath)) {
    await fs.copy(systemModelsPath, profileModelsPath);
    return;
  }

  throw new Error('Cannot initialize model roles: the system models.json seed is missing');
}

export async function ensureProfileDirectories(profileRoot: string): Promise<void> {
  const dirs = [
    // Memory directories
    path.join(profileRoot, 'memory', 'episodic'),
    path.join(profileRoot, 'memory', 'tasks', 'active'),
    path.join(profileRoot, 'memory', 'tasks', 'completed'),
    path.join(profileRoot, 'memory', 'tasks', 'projects'),
    path.join(profileRoot, 'memory', 'inbox'),
    path.join(profileRoot, 'memory', 'inbox', '_archive'),
    path.join(profileRoot, 'memory', 'index'),
    path.join(profileRoot, 'memory', 'calendar'),
    path.join(profileRoot, 'memory', 'audio'),
    path.join(profileRoot, 'memory', 'curated'),
    path.join(profileRoot, 'memory', 'curiosity'),
    path.join(profileRoot, 'memory', 'preferences'),
    path.join(profileRoot, 'memory', 'procedural'),
    path.join(profileRoot, 'memory', 'semantic'),
    path.join(profileRoot, 'memory', 'training'),
    // Persona directories
    path.join(profileRoot, 'persona'),
    path.join(profileRoot, 'persona', 'facets'),
    path.join(profileRoot, 'persona', 'capabilities'),
    path.join(profileRoot, 'persona', 'overrides'),
    // Agency desire lifecycle directories
    path.join(profileRoot, 'persona', 'desires'),
    path.join(profileRoot, 'persona', 'desires', 'nascent'),
    path.join(profileRoot, 'persona', 'desires', 'pending'),
    path.join(profileRoot, 'persona', 'desires', 'active'),
    path.join(profileRoot, 'persona', 'desires', 'completed'),
    path.join(profileRoot, 'persona', 'desires', 'rejected'),
    path.join(profileRoot, 'persona', 'desires', 'abandoned'),
    path.join(profileRoot, 'persona', 'desires', 'plans'),
    path.join(profileRoot, 'persona', 'desires', 'reviews'),
    path.join(profileRoot, 'persona', 'desires', 'metrics'),
    path.join(profileRoot, 'persona', 'desires', 'awaiting_approval'),
    path.join(profileRoot, 'persona', 'desires', 'folders'),
    // Output directories
    path.join(profileRoot, 'out', 'adapters'),
    path.join(profileRoot, 'out', 'datasets'),
    path.join(profileRoot, 'out', 'state'),
    path.join(profileRoot, 'out', 'voice-cache'),
    path.join(profileRoot, 'out', 'voices'),
    path.join(profileRoot, 'out', 'fine-tuned-models'),
    path.join(profileRoot, 'out', 'remote-training'),
    path.join(profileRoot, 'out', 'summaries'),
    path.join(profileRoot, 'out', 'progress'),
    // Log directories
    path.join(profileRoot, 'logs', 'audit'),
    path.join(profileRoot, 'logs', 'decisions'),
    path.join(profileRoot, 'logs', 'actions'),
    path.join(profileRoot, 'logs', 'run'),
    path.join(profileRoot, 'logs', 'run', 'agents'),
    // State directories (runtime state)
    path.join(profileRoot, 'state'),
    path.join(profileRoot, 'state', 'agency'),
    path.join(profileRoot, 'state', 'agency', 'desires'),
    path.join(profileRoot, 'state', 'agency', 'metrics'),
    path.join(profileRoot, 'state', 'agency', 'plans'),
    path.join(profileRoot, 'state', 'agency', 'reviews'),
    path.join(profileRoot, 'state', 'curiosity'),
    // Config directory
    path.join(profileRoot, 'etc'),
    // Training data directory
    path.join(profileRoot, 'training-data'),
  ];

  for (const dir of dirs) {
    await fs.ensureDir(dir);
  }
}

/**
 * Create default configuration files for new user
 */
export async function createDefaultConfigs(profileRoot: string, _username: string): Promise<void> {
  const etcDir = path.join(profileRoot, 'etc');
  const personaDir = path.join(profileRoot, 'persona');

  // cognitive-mode.json (in persona directory, not etc)
  const cognitiveMode = {
    currentMode: 'dual' as const,
    lastChanged: new Date().toISOString(),
    history: [{ mode: 'dual' as const, changedAt: new Date().toISOString(), actor: 'system' }],
  };

  await writeJsonIfMissing(path.join(personaDir, 'cognitive-mode.json'), cognitiveMode);

  // models.json - Copy system-level registry so updates can be managed centrally
  const systemModelsPath = path.join(systemPaths.etc, 'models.json');
  const profileModelsPath = path.join(etcDir, 'models.json');

  await ensureModelsRegistry(profileModelsPath, systemModelsPath);

  // The training owner supplies one seed for all new profiles.
  await writeJsonIfMissing(path.join(etcDir, 'training.json'), readTrainingConfigSeed());

  // sleep.json - Sleep schedule configuration
  const sleep = createDefaultSleepConfig();
  await writeJsonIfMissing(path.join(etcDir, 'sleep.json'), sleep);

  // voice.json - Voice and audio configuration
  // Note: Voice models are system-wide shared resources (not profile-specific)
  const systemVoicesDir = path.join(systemPaths.out, 'voices');
  const defaultVoiceModel = path.join(systemVoicesDir, 'en_US-lessac-medium.onnx');
  const defaultVoiceConfig = `${defaultVoiceModel}.json`;
  const piperBinary = path.join(ROOT, 'bin', 'piper', 'piper');
  const voice = {
    tts: {
      provider: 'kokoro',
      piper: {
        binary: piperBinary,
        model: defaultVoiceModel,
        config: defaultVoiceConfig,
        speakingRate: 1.0,
        outputFormat: 'wav',
      },
      kokoro: {
        langCode: 'a',
        voice: 'af_heart',
        speed: 1,
        useCustomVoicepack: false,
        customVoicepackPath: '{PROFILE_DIR}/out/voices/kokoro-voicepacks/default.pt',
        normalizeCustomVoicepacks: true,
        outputFormat: 'wav',
        autoFallbackToPiper: true,
      },
    },
    stt: {
      provider: 'whisper',
      whisper: {
        language: 'en',
        vad: {
          voiceThreshold: 12,
          silenceDelay: 5000,
          minDuration: 500,
        },
        server: {
          useServer: true,
          autoStart: true,
        },
      },
    },
    cache: {
      enabled: true,
      directory: '{PROFILE_DIR}/out/voice-cache',
      maxSizeMB: 500,
    },
  };

  await writeJsonIfMissing(path.join(etcDir, 'voice.json'), voice);

  // agents.json - Agent scheduler configuration
  const agents = {
    version: '1.1.0',
    revision: 0,
    description: 'Finite-work Trigger Manager configuration',
    globalSettings: {
      pauseAll: false,
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
      quietHours: {
        enabled: false,
        start: '22:00',
        end: '08:00',
      },
    },
    agents: {
      organizer: {
        id: 'organizer',
        enabled: true,
        type: 'manual',
        priority: 'high',
        agentPath: 'organizer/cli.ts',
        usesLLM: true,
        startupPolicy: 'skip',
        maxRetries: 3,
        lifecycle: 'scheduled-work',
        handler: 'agent.organizer',
        allowedModes: ['reactive', 'semi', 'full'],
        comment: 'Sleep Workflow child. It can still be run manually, but has no independent Semi or Full autonomy timer.',
      },
      curator: {
        id: 'curator',
        enabled: true,
        type: 'manual',
        priority: 'normal',
        agentPath: 'curator/cli.ts',
        usesLLM: true,
        startupPolicy: 'skip',
        maxRetries: 2,
        lifecycle: 'scheduled-work',
        handler: 'agent.curator',
        allowedModes: ['reactive', 'semi', 'full'],
        comment: 'Sleep Workflow child. It can still be run manually, but has no independent Semi or Full autonomy timer.',
      },
      'sleep-workflow': {
        id: 'sleep-workflow',
        enabled: true,
        type: 'time-of-day',
        priority: 'low',
        agentPath: 'coordinator:workflow.sleep',
        usesLLM: true,
        schedule: '02:00',
        startupPolicy: 'skip',
        maxRetries: 1,
        comment: 'Queues bounded dream and persona-review children through the work coordinator.',
      },
      curiosity: {
        id: 'curiosity',
        enabled: true,
        type: 'activity',
        priority: 'low',
        agentPath: 'curiosity-service/cli.ts',
        usesLLM: true,
        inactivityThreshold: 900,
        startupPolicy: 'skip',
        maxRetries: 2,
        comment: 'Triggers only after conversation inactivity',
      },
      'curiosity-researcher': {
        id: 'curiosity-researcher',
        enabled: true,
        type: 'interval',
        priority: 'low',
        agentPath: 'curiosity-researcher/cli.ts',
        usesLLM: true,
        interval: 3600,
        startupPolicy: 'skip',
        maxRetries: 2,
        lifecycle: 'scheduled-work',
        handler: 'agent.curiosity-researcher',
        allowedModes: ['semi'],
        comment: 'Independently researches one pending user-facing curiosity question per cycle using local memory',
      },
      'inner-curiosity': {
        id: 'inner-curiosity',
        enabled: true,
        type: 'interval',
        priority: 'low',
        agentPath: 'inner-curiosity/cli.ts',
        usesLLM: true,
        interval: 3600,
        startupPolicy: 'skip',
        maxRetries: 2,
        comment: 'Generates self-directed questions and answers them using local memory',
      },
      psychoanalyzer: {
        id: 'psychoanalyzer',
        enabled: true,
        type: 'manual',
        priority: 'normal',
        agentPath: 'psychoanalyzer/cli.ts',
        usesLLM: true,
        startupPolicy: 'skip',
        maxRetries: 1,
        comment: 'Manual-run agent that reviews recent memories with psychotherapist model',
      },
    },
  };

  await writeJsonIfMissing(path.join(etcDir, 'agents.json'), agents);

  // chat-settings.json - Buffer retention and Unified Consciousness configuration
  const chatSettings = {
    version: '1.1.0',
    description: 'Buffer retention and Unified Consciousness configuration',
    lastUpdated: new Date().toISOString(),
    settings: {
      conversationBufferLimit: {
        description: 'Maximum spoken conversation messages to retain',
        value: 30,
        min: 5,
        max: 500,
        step: 5,
      },
      innerBufferLimit: {
        description: 'Maximum unvoiced thoughts and generated inner-dialogue messages to retain',
        value: 80,
        min: 20,
        max: 500,
        step: 10,
      },
      systemBufferLimit: {
        description: 'Maximum durable system events to retain',
        value: 100,
        min: 20,
        max: 500,
        step: 10,
      },
      robotBufferLimit: {
        description: 'Maximum outbound robot bridge records to retain',
        value: 100,
        min: 20,
        max: 500,
        step: 10,
      },
      unifiedConsciousness: {
        description: 'Include inner dialogue (reflections, dreams) in conversation context',
        value: false,
      },
    },
    presets: {
      balanced: {
        description: 'Balanced buffer retention without inner-thought bleed',
        conversationBufferLimit: 30,
        innerBufferLimit: 80,
        systemBufferLimit: 100,
        robotBufferLimit: 100,
        unifiedConsciousness: false,
      },
      focused: {
        description: 'Prioritize recent conversation with tighter buffer windows',
        conversationBufferLimit: 15,
        innerBufferLimit: 50,
        systemBufferLimit: 50,
        robotBufferLimit: 50,
        unifiedConsciousness: false,
      },
      immersive: {
        description: 'Deep buffer retention with Unified Consciousness enabled',
        conversationBufferLimit: 50,
        innerBufferLimit: 150,
        systemBufferLimit: 200,
        robotBufferLimit: 200,
        unifiedConsciousness: true,
      },
      minimal: {
        description: 'Compact rolling buffer windows',
        conversationBufferLimit: 10,
        innerBufferLimit: 30,
        systemBufferLimit: 30,
        robotBufferLimit: 30,
        unifiedConsciousness: false,
      },
    },
    activePreset: 'balanced',
  };

  await writeJsonIfMissing(path.join(etcDir, 'chat-settings.json'), chatSettings);

  // runtime.json - Runtime settings
  const runtime = {
    headless: false,
    lastChangedBy: 'system',
    changedAt: new Date().toISOString(),
    claimedBy: null,
  };

  await writeJsonIfMissing(path.join(etcDir, 'runtime.json'), runtime);

  // operator.json - Operator configuration
  const operator = {
    version: '2.0',
    scratchpad: {
      maxSteps: 10,
      trimToLastN: 10,
      enableVerbatimMode: true,
      enableErrorRetry: true,
    },
    models: {
      useSingleModel: false,
      planningModel: 'default.coder',
      responseModel: 'persona',
    },
    logging: {
      enableScratchpadDump: false,
      logDirectory: 'logs/run/agents',
      verboseErrors: true,
    },
    bigBrotherMode: {
      enabled: false,
      provider: 'claude-code',
      escalateOnStuck: true,
      escalateOnRepeatedFailures: true,
      maxRetries: 1,
      includeFullScratchpad: true,
      autoApplySuggestions: false,
    },
  };

  await writeJsonIfMissing(path.join(etcDir, 'operator.json'), operator);

  // curiosity.json - Curiosity service configuration
  const curiosity = {
    maxOpenQuestions: 5,
    researchMode: 'local',
    innerQuestionMode: 'local',
    minTrustLevel: 'observe',
  };

  await writeJsonIfMissing(path.join(etcDir, 'curiosity.json'), curiosity);

  // trust-coupling.json - Trust level coupling with cognitive modes
  const trustCoupling = {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    version: '1.0.0',
    description: 'Trust level coupling with cognitive modes',
    coupled: true,
    mappings: {
      dual: 'adaptive_auto',
      agent: 'suggest',
      emulation: 'observe',
    },
    description_text: {
      dual: 'Full cognitive mirroring with supervised autonomy',
      agent: 'Assistant mode with suggestion-based trust',
      emulation: 'Read-only demonstration mode with observe-only trust',
    },
  };

  await writeJsonIfMissing(path.join(etcDir, 'trust-coupling.json'), trustCoupling);

  // embeddings.json - Embedding model configuration
  const embeddings = {
    enabled: true,
    model: 'nomic-embed-text',
    provider: 'ollama',
    description: 'Embedding model configuration for semantic memory search',
  };

  await writeJsonIfMissing(path.join(etcDir, 'embeddings.json'), embeddings);

  // agency.json - Agency system configuration
  const agency = {
    version: '1.0.0',
    description: 'Agency system configuration for autonomous goal-directed behavior',
    enabled: true,
    desireGeneration: {
      enabled: true,
      sources: {
        persona_goal: { enabled: true, weight: 1.0 },
        urgent_task: { enabled: true, weight: 0.85 },
        task: { enabled: true, weight: 0.7 },
        memory_pattern: { enabled: true, weight: 0.5 },
        curiosity: { enabled: true, weight: 0.4 },
        reflection: { enabled: true, weight: 0.35 },
        dream: { enabled: true, weight: 0.3 },
      },
      scheduling: {
        intervalMinutes: 60,
        maxDesiresPerRun: 5,
      },
    },
    strengthThresholds: {
      initial: 0.15,
      activation: 0.7,
      decayRate: 0.03,
    },
    riskPolicy: {
      autoApprove: ['none', 'low'],
      requireApproval: ['medium', 'high'],
      blocked: ['critical'],
    },
    execution: {
      maxConcurrentDesires: 1,
      timeoutMinutes: 30,
      retryOnFailure: true,
      maxRetries: 2,
    },
  };

  await writeJsonIfMissing(path.join(etcDir, 'agency.json'), agency);

  // Copy additional system config files if they exist
  const systemConfigsToCopy = [
    'persona-generator.json',
    'psychoanalyzer.json',
    'runpod.json',
    'training.json', // Unified training config (v2.0)
  ];

  for (const configFile of systemConfigsToCopy) {
    const systemConfig = path.join(systemPaths.etc, configFile);
    const profileConfig = path.join(etcDir, configFile);

    if (await fs.pathExists(systemConfig) && !(await fs.pathExists(profileConfig))) {
      await fs.copy(systemConfig, profileConfig);
    }
  }
}
