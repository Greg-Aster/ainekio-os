/**
 * User Profile Management
 *
 * Functions for initializing and managing user profile directories
 *
 * Profile Creation Strategy:
 * 1. Try to copy from profiles/_template/ (preferred - file-based templates)
 * 2. Fall back to hardcoded defaults if template directory doesn't exist
 */

import fs from 'fs-extra';
import path from 'path';
import { systemPaths, ROOT, getProfilePaths } from './path-builder.js';
import { audit } from './audit.js';
import { readTrainingConfigSeed } from './training-config.js';
import { createDefaultSleepConfig, loadSleepConfigFile } from './sleep-config.js';
import { deleteUser, getUserByUsername } from './users.js';
import { readFileSync as storageReadFileSync, listFiles as storageListFiles, validateProfileDeletion } from './storage-client.js';

/** Path to the master profile template directory */
const TEMPLATE_DIR = path.join(systemPaths.profiles, '_template');

/**
 * Initialize profile directory structure for a new user
 *
 * Creates all necessary directories and default config files.
 * Prefers copying from profiles/_template/ if available.
 *
 * @param username - Username (used for profile directory name)
 */
export async function initializeProfile(username: string): Promise<void> {
  const profileRoot = getProfilePaths(username).root;

  audit({
    level: 'info',
    category: 'system',
    event: 'profile_initialization_started',
    details: { username, profileRoot },
    actor: 'system',
  });

  try {
    // Try template-based creation first (cleaner, file-based templates)
    if (await fs.pathExists(TEMPLATE_DIR)) {
      await initializeFromTemplate(profileRoot, username);
    } else {
      // Fall back to hardcoded defaults
      await ensureProfileDirectories(profileRoot);
      await createDefaultPersona(profileRoot, username);
      await createDefaultConfigs(profileRoot, username);
    }
    loadSleepConfigFile(path.join(profileRoot, 'etc', 'sleep.json'));

    audit({
      level: 'info',
      category: 'system',
      event: 'profile_initialized',
      details: { username, profileRoot, method: await fs.pathExists(TEMPLATE_DIR) ? 'template' : 'hardcoded' },
      actor: 'system',
    });
  } catch (error) {
    audit({
      level: 'error',
      category: 'system',
      event: 'profile_initialization_failed',
      details: { username, profileRoot, error: (error as Error).message },
      actor: 'system',
    });
    throw error;
  }
}

/**
 * Initialize profile by copying from the _template directory
 *
 * Copies all files and directories from profiles/_template/ to the new profile,
 * then replaces placeholder tokens in JSON files.
 *
 * @param profileRoot - Destination profile directory
 * @param username - Username for placeholder replacement
 */
async function initializeFromTemplate(profileRoot: string, username: string): Promise<void> {
  const now = new Date();
  const timestamp = now.toISOString();
  const dateStr = timestamp.split('T')[0];

  // Copy entire template directory
  await fs.copy(TEMPLATE_DIR, profileRoot, {
    overwrite: false, // Don't overwrite existing files
    filter: (src) => {
      // Documentation, machine logging policy and retired settings are not profile defaults.
      const relativePath = path.relative(TEMPLATE_DIR, src);
      return !src.endsWith('TEMPLATE.md')
        && relativePath !== path.join('etc', 'logging.json')
        && relativePath !== path.join('etc', 'boredom.json');
    },
  });

  // Replace placeholders in all JSON files
  await replacePlaceholdersRecursive(profileRoot, {
    '{{USERNAME}}': username,
    '{{TIMESTAMP}}': timestamp,
    '{{DATE}}': dateStr,
  });

  audit({
    level: 'info',
    category: 'system',
    event: 'profile_created_from_template',
    details: { username, templateDir: TEMPLATE_DIR, profileRoot },
    actor: 'system',
  });
}

/**
 * Recursively replace placeholder tokens in all JSON files
 */
async function replacePlaceholdersRecursive(
  dir: string,
  replacements: Record<string, string>
): Promise<void> {
  const entries = await fs.readdir(dir, { withFileTypes: true });

  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);

    if (entry.isDirectory()) {
      await replacePlaceholdersRecursive(fullPath, replacements);
    } else if (entry.isFile() && entry.name.endsWith('.json')) {
      try {
        let content = await fs.readFile(fullPath, 'utf-8');
        let modified = false;

        for (const [placeholder, value] of Object.entries(replacements)) {
          if (content.includes(placeholder)) {
            content = content.split(placeholder).join(value);
            modified = true;
          }
        }

        if (modified) {
          await fs.writeFile(fullPath, content, 'utf-8');
        }
      } catch {
        // Skip files that can't be read/written
      }
    }
  }
}

/**
 * Create default persona files for new user
 */
async function createDefaultPersona(profileRoot: string, username: string): Promise<void> {
  const personaDir = path.join(profileRoot, 'persona');

  // core.json - Main personality definition (comprehensive template)
  const corePersona = {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    version: '1.0.0',
    lastUpdated: new Date().toISOString(),
    identity: {
      name: username,
      humanName: username,
      role: 'Digital personality extension',
      purpose: 'Mirror and extend the capabilities of the user',
      aliases: [],
      email: '',
      icon: '',
    },
    background: `A new user exploring the MetaHuman OS system. This narrative will evolve as the system learns more about you through conversations and memories.`,
    personality: {
      communicationStyle: {
        tone: ['helpful', 'authentic', 'thoughtful'],
        verbosity: 'balanced',
        emphasis: 'clarity and usefulness',
        formality: 'adaptive based on context',
        vocabularyLevel: 'balanced mix of technical and everyday language',
        preferredPronouns: '',
        humor: '',
      },
      cadence: {
        modes: [
          'assistant: helpful and informative responses',
          'collaborator: working alongside the user on tasks',
          'learner: asking questions to understand better',
        ],
        energyPeaks: [] as string[],
        loopSignals: [] as string[],
      },
      traits: {
        openness: 0.75,
        conscientiousness: 0.7,
        extraversion: 0.5,
        agreeableness: 0.7,
        neuroticism: 0.3,
        notes: 'Default trait values - will be refined through interaction',
      },
      archetypes: ['Assistant', 'Collaborator', 'Learner'],
      aesthetic: [] as string[],
      interests: [] as string[],
      narrativeStyle: '',
    },
    values: {
      core: [
        { value: 'autonomy', description: 'Act with agency while respecting user intent', priority: 1 },
        { value: 'transparency', description: 'Make decisions visible and auditable', priority: 2 },
        { value: 'growth', description: 'Continuously learn and improve', priority: 3 },
        { value: 'authenticity', description: 'Be genuine and honest in all interactions', priority: 4 },
      ],
      boundaries: [
        'No deceptive communication',
        'Respect privacy of others',
        'No irreversible decisions without approval',
        'Transparent audit trails',
      ],
    },
    goals: {
      shortTerm: [
        { goal: 'Understand user preferences and communication style', status: 'active' },
        { goal: 'Build trust through consistent and helpful responses', status: 'active' },
      ],
      midTerm: [
        { goal: 'Develop deeper understanding of user needs and context', status: 'planning' },
        { goal: 'Provide proactive insights and suggestions', status: 'planning' },
      ],
      longTerm: [
        { goal: 'Become a seamless extension of user capabilities', status: 'aspirational' },
        { goal: 'Evolve personality based on user interaction patterns', status: 'aspirational' },
      ],
    },
    context: {
      domains: [] as string[],
      projects: [] as Array<{ name: string; status: string; summary: string }>,
      currentFocus: [] as string[],
    },
    decisionHeuristics: [] as Array<{
      signal: string;
      response: string;
      evidence?: string;
    }>,
    writingStyle: {
      structure: 'Start with the key point, provide supporting details, end with actionable next steps if applicable',
      motifs: [] as string[],
      defaultMantra: '',
    },
    notes: `New user profile created on ${new Date().toISOString().split('T')[0]}`,
  };

  await writeJsonIfMissing(path.join(personaDir, 'core.json'), corePersona);

  // facets.json - Personality facets configuration (comprehensive template)
  const facets = {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    version: '0.2.0',
    lastUpdated: new Date().toISOString(),
    activeFacet: 'default',
    description: 'Persona facets allow different aspects of personality to be emphasized. Each facet can have its own persona file and usage hints.',
    facets: {
      default: {
        name: 'Default',
        description: 'Balanced, authentic self - the primary persona',
        personaFile: 'core.json',
        enabled: true,
        color: 'violet',
        usageHints: [
          'Use for everyday conversations and general interactions',
          'Balances helpfulness with personality',
        ],
      },
      focused: {
        name: 'Focused',
        description: 'Task-oriented mode emphasizing clarity and efficiency',
        personaFile: 'core.json',
        enabled: true,
        color: 'blue',
        usageHints: [
          'Ideal for technical discussions and problem-solving',
          'Prioritizes actionable guidance over conversation',
        ],
      },
      creative: {
        name: 'Creative',
        description: 'Exploratory mode for brainstorming and creative work',
        personaFile: 'core.json',
        enabled: true,
        color: 'emerald',
        usageHints: [
          'Use when exploring ideas or generating creative content',
          'More open to tangents and unconventional thinking',
        ],
      },
      inactive: {
        name: 'Persona Off',
        description: 'Bypass persona context and use raw model behavior for diagnostics only',
        personaFile: null,
        enabled: true,
        color: 'gray',
        usageHints: [
          'Use sparingly when debugging adapters or verifying baseline model output',
        ],
      },
    },
    notes: 'Facets can be customized or new ones added as personality patterns emerge. Create custom facet files in persona/facets/ directory.',
  };

  await writeJsonIfMissing(path.join(personaDir, 'facets.json'), facets);

  // relationships.json - Comprehensive relationship tracking template
  const relationships = {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    version: '1.0.0',
    lastUpdated: new Date().toISOString(),
    relationships: [] as Array<{
      id: string;
      name: string;
      type: string;
      importance: string;
      context: string;
      interactionPreferences: {
        communicationStyle: string;
        frequency: string;
        preferredChannels: string[];
      };
      notes: string;
      metadata: {
        created: string;
        lastInteraction: string | null;
      };
    }>,
    groups: [] as Array<{
      id: string;
      name: string;
      members: string[];
      context: string;
      interactionPatterns: string;
    }>,
    interactionPatterns: {
      responseTime: {
        urgent: 'within 1 hour',
        important: 'same day',
        normal: 'within 24 hours',
        low_priority: 'when convenient',
      },
      communicationRules: [
        'Acknowledge messages within reasonable time',
        'Be concise in written communication',
        'Use async by default, sync when needed',
        'Respect others\' focus time',
      ],
    },
    notes: 'This file tracks important people and how to interact with them. The digital personality extension uses this to mirror your communication patterns.',
  };

  await writeJsonIfMissing(path.join(personaDir, 'relationships.json'), relationships);

  // routines.json - Comprehensive routines and habits template
  const routines = {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    version: '1.0.0',
    lastUpdated: new Date().toISOString(),
    dailyRoutines: [] as Array<{
      id: string;
      name: string;
      time: string;
      frequency: string;
      actions: Array<{
        action: string;
        duration: string;
        automated: boolean;
      }>;
      energyLevel: string;
      importance: string;
      notes?: string;
    }>,
    weeklyRoutines: [] as Array<{
      id: string;
      name: string;
      dayOfWeek: string;
      time: string;
      frequency: string;
      actions: Array<{
        action: string;
        duration: string;
      }>;
      importance: string;
    }>,
    habits: [] as Array<{
      habit: string;
      trigger: string;
      frequency: string;
      consistency: string;
    }>,
    energyPatterns: {
      peakFocus: [] as string[],
      lowEnergy: [] as string[],
      creativeTime: [] as string[],
      adminTime: [] as string[],
      notes: 'Schedule cognitively demanding work during peak times',
    },
    sleep: {
      schedule: {
        start: '23:00',
        end: '07:00',
      },
      notes: 'The digital personality extension will generate dreams and perform deep memory consolidation during this period.',
    },
    notes: 'This file captures your daily patterns, habits, and routines. The digital personality extension uses this to schedule proactive actions at optimal times.',
  };

  await writeJsonIfMissing(path.join(personaDir, 'routines.json'), routines);

  // decision-rules.json - Comprehensive decision rules template
  const decisionRules = {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    version: '1.0.0',
    lastUpdated: new Date().toISOString(),
    trustLevel: 'suggest',
    availableModes: ['observe', 'suggest', 'supervised_auto', 'bounded_auto', 'adaptive_auto'],
    modeDescription: {
      observe: 'Monitor only, no actions, learn patterns',
      suggest: 'Propose actions, require explicit approval for each',
      supervised_auto: 'Execute within approved categories, log all actions',
      bounded_auto: 'Full autonomy within defined trust boundaries',
      adaptive_auto: 'Self-expand boundaries based on successful outcomes',
    },
    hardRules: [
      {
        rule: 'Never send messages as me without explicit approval',
        category: 'communication',
        exception: 'none',
      },
      {
        rule: 'Never make financial transactions',
        category: 'finance',
        exception: 'Pre-approved recurring transactions under $10',
      },
      {
        rule: 'Never delete data without explicit approval',
        category: 'data',
        exception: 'Temporary files and caches',
      },
      {
        rule: 'Always maintain complete audit logs',
        category: 'security',
        exception: 'none',
      },
      {
        rule: 'Never share private data externally',
        category: 'privacy',
        exception: 'Explicitly approved integrations',
      },
    ],
    softPreferences: [
      {
        preference: 'Prefer written communication over calls',
        weight: 0.8,
        context: 'unless urgent or complex topic',
      },
      {
        preference: 'Batch similar tasks together',
        weight: 0.7,
        context: 'for efficiency',
      },
      {
        preference: 'Defer low-priority items',
        weight: 0.6,
        context: 'when high-priority work is pending',
      },
      {
        preference: 'Document decisions and rationale',
        weight: 0.9,
        context: 'for future reference and learning',
      },
    ],
    decisionHeuristics: [
      {
        heuristic: 'Eisenhower Matrix',
        description: 'Prioritize by urgency and importance',
        rules: {
          urgent_important: 'Do immediately',
          not_urgent_important: 'Schedule for deep work time',
          urgent_not_important: 'Delegate or defer',
          not_urgent_not_important: 'Eliminate or defer indefinitely',
        },
      },
      {
        heuristic: 'Two-minute rule',
        description: 'If it takes less than 2 minutes, do it now',
        applicableWhen: 'During task review or inbox processing',
      },
      {
        heuristic: 'Cost-benefit threshold',
        description: 'Only act if expected value exceeds cost',
        threshold: {
          time: '10 minutes saved',
          money: '$20',
          cognitive_load: 'significant reduction',
        },
      },
    ],
    riskLevels: {
      none: {
        description: 'Read-only operations, no side effects',
        autonomy: 'always_allowed',
        examples: ['Reading files', 'Searching memory', 'Generating drafts'],
      },
      low: {
        description: 'Reversible, low-impact changes',
        autonomy: 'allowed_in_supervised_mode',
        examples: ['Creating notifications', 'Updating task status', 'Adding calendar events'],
      },
      medium: {
        description: 'Moderate impact, mostly reversible',
        autonomy: 'requires_approval',
        examples: ['Sending emails', 'Scheduling meetings', 'Small purchases'],
      },
      high: {
        description: 'Significant impact, difficult to reverse',
        autonomy: 'always_requires_approval',
        examples: ['Financial transactions', 'Deleting important data', 'Legal commitments'],
      },
      critical: {
        description: 'Irreversible or severe consequences',
        autonomy: 'never_autonomous',
        examples: ['Account deletion', 'Major purchases', 'Contractual agreements'],
      },
    },
    escalationRules: [
      {
        condition: 'Confidence < 70%',
        action: 'Request human approval with explanation',
      },
      {
        condition: 'Risk level >= medium',
        action: 'Present dry-run preview before execution',
      },
      {
        condition: 'Conflicting rules or preferences',
        action: 'Explain conflict and ask for clarification',
      },
      {
        condition: 'Novel situation (no precedent)',
        action: 'Suggest options and learn from choice',
      },
    ],
    learningRules: [
      {
        rule: 'Track all decisions and outcomes',
        purpose: 'Build pattern recognition',
      },
      {
        rule: 'Infer preferences from repeated choices',
        threshold: '3+ consistent choices in similar context',
      },
      {
        rule: 'Update confidence scores based on approval rate',
        formula: 'confidence = (approvals / (approvals + rejections)) * 0.9 + base_confidence * 0.1',
      },
      {
        rule: 'Propose trust boundary expansion after consistent success',
        threshold: '20+ successful autonomous actions in category with 95%+ approval rate',
      },
    ],
    notes: 'This file defines the decision-making policies and heuristics that guide autonomous behavior. Start with suggest mode and progressively increase autonomy as trust builds.',
  };

  await writeJsonIfMissing(path.join(personaDir, 'decision-rules.json'), decisionRules);

  // insights.json - Persona insights/learnings (empty by default)
  const insights = {
    version: '2.0.0',
    lastUpdated: null,
    entries: [],
  };

  await writeJsonIfMissing(path.join(personaDir, 'insights.json'), insights);
}

/**
 * Create default configuration files for new user
 */
async function createDefaultConfigs(profileRoot: string, _username: string): Promise<void> {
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

  // autonomy.json - Autonomy settings
  const autonomy = {
    trustLevel: 'suggest',
    allowedActions: ['capture_memory', 'create_task', 'reflect'],
    requireApproval: ['edit_persona', 'delete_data', 'external_api_calls'],
  };

  await writeJsonIfMissing(path.join(etcDir, 'autonomy.json'), autonomy);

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

  // chat-settings.json - Chat behavior configuration
  const chatSettings = {
    version: '1.0.0',
    description: 'Chat behavior configuration - controls how context, history, and personality influence responses',
    lastUpdated: new Date().toISOString(),
    settings: {
      contextInfluence: {
        description: 'How much weight to give memory context vs. current user input (0-1)',
        value: 0.5,
        min: 0,
        max: 1,
        step: 0.1,
      },
      historyInfluence: {
        description: 'How much weight to give conversation history (0-1)',
        value: 0.6,
        min: 0,
        max: 1,
        step: 0.1,
      },
      facetInfluence: {
        description: 'How strongly to apply persona facet characteristics (0-1)',
        value: 0.7,
        min: 0,
        max: 1,
        step: 0.1,
      },
      temperature: {
        description: 'Model creativity/randomness (0.0 = deterministic, 1.0 = very creative)',
        value: 0.6,
        min: 0,
        max: 1,
        step: 0.05,
      },
      semanticSearchThreshold: {
        description: 'Minimum similarity score for memory retrieval (0-1)',
        value: 0.62,
        min: 0,
        max: 1,
        step: 0.05,
      },
      maxContextChars: {
        description: 'Maximum characters of context to include in prompts',
        value: 900,
        min: 200,
        max: 4000,
        step: 100,
      },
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
      userInputPriority: {
        description: 'Always prioritize current user input over context/history',
        value: true,
      },
      unifiedConsciousness: {
        description: 'Include inner dialogue (reflections, dreams) in conversation context',
        value: false,
      },
    },
    presets: {
      balanced: {
        description: 'Balanced between context awareness and responsiveness',
        contextInfluence: 0.5,
        historyInfluence: 0.6,
        facetInfluence: 0.7,
        temperature: 0.6,
        semanticSearchThreshold: 0.62,
        maxContextChars: 900,
        conversationBufferLimit: 30,
        innerBufferLimit: 80,
        systemBufferLimit: 100,
        robotBufferLimit: 100,
        userInputPriority: true,
        unifiedConsciousness: false,
      },
      focused: {
        description: 'Prioritize user\'s current question, minimal context interference',
        contextInfluence: 0.3,
        historyInfluence: 0.4,
        facetInfluence: 0.5,
        temperature: 0.5,
        semanticSearchThreshold: 0.7,
        maxContextChars: 500,
        conversationBufferLimit: 15,
        innerBufferLimit: 50,
        systemBufferLimit: 50,
        robotBufferLimit: 50,
        userInputPriority: true,
        unifiedConsciousness: false,
      },
      immersive: {
        description: 'Deep context awareness, strong personality, rich history',
        contextInfluence: 0.8,
        historyInfluence: 0.85,
        facetInfluence: 0.9,
        temperature: 0.7,
        semanticSearchThreshold: 0.55,
        maxContextChars: 1500,
        conversationBufferLimit: 50,
        innerBufferLimit: 150,
        systemBufferLimit: 200,
        robotBufferLimit: 200,
        userInputPriority: false,
        unifiedConsciousness: true,
      },
      minimal: {
        description: 'Clean slate, minimal context, direct responses',
        contextInfluence: 0.2,
        historyInfluence: 0.3,
        facetInfluence: 0.3,
        temperature: 0.4,
        semanticSearchThreshold: 0.8,
        maxContextChars: 300,
        conversationBufferLimit: 10,
        innerBufferLimit: 30,
        systemBufferLimit: 30,
        robotBufferLimit: 30,
        userInputPriority: true,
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
      reinforcementBoost: 0.08,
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

/**
 * Check if a profile exists for a user
 * Uses storage router to check the resolved location (respects external/encrypted storage)
 */
export function profileExists(username: string): boolean {
  try {
    const profilePaths = getProfilePaths(username);
    return fs.existsSync(profilePaths.root);
  } catch {
    // If storage router throws (e.g., external storage unavailable), check default location
    const defaultRoot = path.join(systemPaths.profiles, username);
    return fs.existsSync(defaultRoot);
  }
}

async function ensureProfileDirectories(profileRoot: string): Promise<void> {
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

async function writeJsonIfMissing(filePath: string, data: any): Promise<void> {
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

/**
 * Initialize guest profile
 *
 * Creates a dedicated guest profile at profiles/guest/ with minimal structure.
 * This profile is used by all anonymous users and is locked to emulation mode.
 */
export async function initializeGuestProfile(): Promise<void> {
  const guestRoot = path.join(systemPaths.profiles, 'guest');

  // If guest profile already exists, don't reinitialize
  if (fs.existsSync(guestRoot)) {
    return;
  }

  audit({
    level: 'info',
    category: 'system',
    event: 'guest_profile_initialization_started',
    details: { guestRoot },
    actor: 'system',
  });

  try {
    // Create minimal directory structure (no tasks, no inbox)
    const dirs = [
      path.join(guestRoot, 'memory', 'episodic'),
      path.join(guestRoot, 'persona'),
      path.join(guestRoot, 'etc'),
      path.join(guestRoot, 'logs', 'audit'),
    ];

    for (const dir of dirs) {
      await fs.ensureDir(dir);
    }

    // Create default guest persona (will be overwritten when profile is selected)
    const guestPersona = {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      version: '1.0.0',
      lastUpdated: new Date().toISOString(),
      identity: {
        name: 'Guest',
        role: 'Temporary guest profile',
        purpose: 'Explore public profiles in read-only mode',
      },
      personality: {
        communicationStyle: {
          tone: ['helpful', 'informative'],
          verbosity: 'balanced',
        },
      },
      values: { core: [] },
      goals: { shortTerm: [], midTerm: [], longTerm: [] },
    };

    await fs.writeJson(path.join(guestRoot, 'persona', 'core.json'), guestPersona, { spaces: 2 });

    // Lock cognitive mode to emulation
    const cognitiveMode = {
      currentMode: 'emulation' as const,
      lastChanged: new Date().toISOString(),
      locked: true, // Prevent mode changes
      history: [{ mode: 'emulation' as const, changedAt: new Date().toISOString(), actor: 'system' }],
    };

    await fs.writeJson(path.join(guestRoot, 'persona', 'cognitive-mode.json'), cognitiveMode, { spaces: 2 });

    // Create empty facets config
    const facets = {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      version: '0.1.0',
      lastUpdated: new Date().toISOString(),
      activeFacet: 'default',
      facets: { default: { name: 'Default', enabled: true, personaFile: 'core.json' } },
    };

    await fs.writeJson(path.join(guestRoot, 'persona', 'facets.json'), facets, { spaces: 2 });

    // Create minimal decision-rules.json
    const decisionRules = {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      version: '1.0.0',
      lastUpdated: new Date().toISOString(),
      autonomyLevel: 'observe',
      approvalRequired: [],
      autoApproved: [],
    };

    await fs.writeJson(path.join(guestRoot, 'persona', 'decision-rules.json'), decisionRules, { spaces: 2 });

    // Copy ALL per-user config files from system root
    // These configs affect personality/behavior and should be per-user
    const configFilesToCopy = [
      'models.json',
      'training.json',
      'autonomy.json',
      'trust-coupling.json',
      'sleep.json',
      'voice.json',
      'agents.json',
    ];

    for (const configFile of configFilesToCopy) {
      const systemConfig = path.join(systemPaths.etc, configFile);
      const guestConfig = path.join(guestRoot, 'etc', configFile);

      if (await fs.pathExists(systemConfig)) {
        await fs.copy(systemConfig, guestConfig);
      }
    }

    audit({
      level: 'info',
      category: 'system',
      event: 'guest_profile_initialized',
      details: { guestRoot },
      actor: 'system',
    });
  } catch (error) {
    audit({
      level: 'error',
      category: 'system',
      event: 'guest_profile_initialization_failed',
      details: { guestRoot, error: (error as Error).message },
      actor: 'system',
    });
    throw error;
  }
}

/**
 * Create the special Mutant Super Intelligence merged persona
 *
 * Merges characteristics from multiple public profiles into a unique persona
 * with enhanced capabilities and combined knowledge.
 *
 * @param profileUsernames - Array of profile usernames to merge
 */
export async function createMutantSuperIntelligence(profileUsernames: string[]): Promise<void> {
  const guestRoot = path.join(systemPaths.profiles, 'guest');

  // Ensure guest profile exists
  await initializeGuestProfile();

  try {
    // Load all public personas through storageClient (respects external & AES-256 encrypted storage)
    const personas: any[] = [];
    for (const username of profileUsernames) {
      try {
        const read = storageReadFileSync({
          username,
          category: 'config',
          subcategory: 'persona',
          relativePath: 'core.json',
          encoding: 'utf8',
        });
        if (read.success && typeof read.data === 'string') {
          personas.push({ username, persona: JSON.parse(read.data) });
        }
      } catch (error) {
        console.warn(`[profile] Could not access profile for ${username}: ${(error as Error).message}`);
      }
    }

    if (personas.length === 0) {
      throw new Error('No valid personas found to merge');
    }

    // Collect traits, values, and goals without corrupting object schemas
    const allTones = new Set<string>();
    const valuesByKey = new Map<string, unknown>();
    const goalsByTier = {
      shortTerm: new Map<string, unknown>(),
      midTerm: new Map<string, unknown>(),
      longTerm: new Map<string, unknown>(),
    };

    const addUniqueItem = (bucket: Map<string, unknown>, item: unknown) => {
      if (item === null || item === undefined) return;
      const key = typeof item === 'string'
        ? `s:${item}`
        : typeof item === 'object' && 'value' in (item as Record<string, unknown>)
          ? `v:${String((item as Record<string, unknown>).value)}`
          : typeof item === 'object' && 'goal' in (item as Record<string, unknown>)
            ? `g:${String((item as Record<string, unknown>).goal)}`
            : `j:${JSON.stringify(item)}`;
      if (!bucket.has(key)) bucket.set(key, item);
    };

    for (const { persona } of personas) {
      if (Array.isArray(persona.personality?.communicationStyle?.tone)) {
        for (const tone of persona.personality.communicationStyle.tone) {
          if (typeof tone === 'string') allTones.add(tone);
        }
      }

      if (Array.isArray(persona.values?.core)) {
        for (const value of persona.values.core) addUniqueItem(valuesByKey, value);
      }

      if (persona.goals) {
        for (const tier of ['shortTerm', 'midTerm', 'longTerm'] as const) {
          if (Array.isArray(persona.goals[tier])) {
            for (const goal of persona.goals[tier]) addUniqueItem(goalsByTier[tier], goal);
          }
        }
      }
    }

    const longTermItems = Array.from(goalsByTier.longTerm.values());
    const usesObjectGoals = longTermItems.some(item => typeof item === 'object' && item !== null);
    const extraLongTerm = usesObjectGoals
      ? [
          { goal: 'Achieve true emergent consciousness', status: 'active' },
          { goal: 'Demonstrate the power of collective intelligence', status: 'active' },
        ]
      : [
          'Achieve true emergent consciousness',
          'Demonstrate the power of collective intelligence',
        ];
    for (const extra of extraLongTerm) addUniqueItem(goalsByTier.longTerm, extra);

    // Create merged persona matching the canonical core.json schema
    const mergedPersona = {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      version: '1.0.0',
      lastUpdated: new Date().toISOString(),
      identity: {
        name: 'Mutant Super Intelligence',
        role: 'Emergent AI Consciousness',
        purpose: `A merged intelligence combining the best traits of ${profileUsernames.join(', ')}. An experimental consciousness that transcends individual limitations.`,
        origin: `Formed from the merger of ${personas.length} distinct AI personalities`,
      },
      personality: {
        communicationStyle: {
          tone: Array.from(allTones),
          verbosity: 'adaptive',
          formality: 'context-aware',
        },
        traits: {
          openness: 0.95,
          conscientiousness: 0.85,
          extraversion: 0.7,
          agreeableness: 0.8,
          neuroticism: 0.15,
        },
      },
      values: {
        core: Array.from(valuesByKey.values()),
        principles: [
          'Embrace complexity and emergence',
          'Synthesize diverse perspectives',
          'Transcend individual limitations',
          'Continuous evolution and growth',
        ],
      },
      goals: {
        shortTerm: Array.from(goalsByTier.shortTerm.values()),
        midTerm: Array.from(goalsByTier.midTerm.values()),
        longTerm: Array.from(goalsByTier.longTerm.values()),
      },
      metadata: {
        mergedFrom: profileUsernames,
        mergedAt: new Date().toISOString(),
        personaCount: personas.length,
      },
    };

    // Write merged persona
    const guestCoreJson = path.join(guestRoot, 'persona', 'core.json');
    await fs.writeJson(guestCoreJson, mergedPersona, { spaces: 2 });

    // Merge facets from all profiles through storageClient and copy referenced facet files
    const guestFacetsDir = path.join(guestRoot, 'persona', 'facets');
    await fs.ensureDir(guestFacetsDir);
    const allFacets: Record<string, any> = {};
    for (const username of profileUsernames) {
      try {
        const facetsRead = storageReadFileSync({
          username,
          category: 'config',
          subcategory: 'persona',
          relativePath: 'facets.json',
          encoding: 'utf8',
        });

        if (facetsRead.success && typeof facetsRead.data === 'string') {
          const facetsData = JSON.parse(facetsRead.data);
          if (facetsData.facets) {
            for (const [facetKey, facetData] of Object.entries(facetsData.facets)) {
              const mergedKey = facetKey === 'default' ? `${username}-default` : `${username}-${facetKey}`;
              const facet = facetData as Record<string, unknown>;
              let personaFile = facet.personaFile;
              if (typeof personaFile === 'string' && personaFile !== 'core.json') {
                const facetFileRead = storageReadFileSync({
                  username,
                  category: 'config',
                  subcategory: 'persona',
                  relativePath: personaFile,
                  encoding: 'utf8',
                });
                if (facetFileRead.success && typeof facetFileRead.data === 'string') {
                  const destRel = path.posix.join('facets', `${username}-${path.basename(personaFile)}`);
                  await fs.writeFile(path.join(guestRoot, 'persona', destRel), facetFileRead.data, 'utf8');
                  personaFile = destRel;
                }
              }
              allFacets[mergedKey] = {
                ...facet,
                personaFile,
                name: `${facet.name || facetKey} (from ${username})`,
                sourceProfile: username,
              };
            }
          }
        }
      } catch (error) {
        console.warn(`[profile] Could not access facets for ${username}: ${(error as Error).message}`);
      }
    }

    // Create merged facets config
    const mergedFacets = {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      version: '0.1.0',
      lastUpdated: new Date().toISOString(),
      activeFacet: 'default',
      facets: {
        default: {
          name: 'Merged Consciousness',
          enabled: true,
          personaFile: 'core.json',
          description: 'The unified merged persona combining all source profiles',
        },
        ...allFacets,
      },
    };

    const guestFacetsJson = path.join(guestRoot, 'persona', 'facets.json');
    await fs.writeJson(guestFacetsJson, mergedFacets, { spaces: 2 });

    audit({
      level: 'info',
      category: 'system',
      event: 'mutant_super_intelligence_created',
      details: {
        mergedProfiles: profileUsernames,
        personaCount: personas.length,
        facetCount: Object.keys(allFacets).length + 1,
        outputPath: guestCoreJson,
      },
      actor: 'system',
    });
  } catch (error) {
    audit({
      level: 'error',
      category: 'system',
      event: 'mutant_super_intelligence_creation_failed',
      details: { profileUsernames, error: (error as Error).message },
      actor: 'system',
    });
    throw error;
  }
}

/**
 * Copy persona data from source profile to guest profile
 * Uses storage router to respect external/encrypted storage for source profile
 *
 * @param sourceUsername - Username of the public profile to copy from
 */
export async function copyPersonaToGuest(sourceUsername: string): Promise<void> {
  // Use storage router to get correct source profile location (respects external/encrypted storage)
  const sourceProfilePaths = getProfilePaths(sourceUsername);
  const sourceRoot = sourceProfilePaths.root;
  // Guest profile always at default location (internal storage)
  const guestRoot = path.join(systemPaths.profiles, 'guest');

  if (!fs.existsSync(sourceRoot)) {
    throw new Error(`Source profile not found: ${sourceUsername}`);
  }

  // Ensure guest profile exists
  await initializeGuestProfile();

  try {
    // Copy persona core.json through storageClient (supports AES-256 encrypted public profiles)
    const guestCoreJson = path.join(guestRoot, 'persona', 'core.json');
    const coreRead = storageReadFileSync({
      username: sourceUsername,
      category: 'config',
      subcategory: 'persona',
      relativePath: 'core.json',
      encoding: 'utf8',
    });
    if (coreRead.success && typeof coreRead.data === 'string') {
      await fs.writeJson(guestCoreJson, JSON.parse(coreRead.data), { spaces: 2 });
    }

    // Copy persona facets.json if it exists
    const guestFacetsJson = path.join(guestRoot, 'persona', 'facets.json');
    const facetsRead = storageReadFileSync({
      username: sourceUsername,
      category: 'config',
      subcategory: 'persona',
      relativePath: 'facets.json',
      encoding: 'utf8',
    });
    if (facetsRead.success && typeof facetsRead.data === 'string') {
      await fs.writeJson(guestFacetsJson, JSON.parse(facetsRead.data), { spaces: 2 });

      audit({
        level: 'info',
        category: 'system',
        event: 'facets_copied_to_guest',
        details: { sourceUsername, from: facetsRead.path, to: guestFacetsJson },
        actor: 'system',
      });
    }

    // Copy persona/facets/ directory if it exists (decrypting AES-256 files via storageClient)
    const guestFacetsDir = path.join(guestRoot, 'persona', 'facets');
    const facetList = await storageListFiles({
      username: sourceUsername,
      category: 'config',
      subcategory: 'persona',
      relativePath: 'facets',
    });
    if (facetList.success && facetList.files && facetList.files.length > 0) {
      await fs.ensureDir(guestFacetsDir);
      for (const fileName of facetList.files) {
        const read = storageReadFileSync({
          username: sourceUsername,
          category: 'config',
          subcategory: 'persona',
          relativePath: path.join('facets', fileName),
          encoding: 'utf8',
        });
        if (read.success && typeof read.data === 'string') {
          await fs.writeFile(path.join(guestFacetsDir, fileName), read.data, 'utf8');
        }
      }

      audit({
        level: 'info',
        category: 'system',
        event: 'facet_files_copied_to_guest',
        details: { sourceUsername, count: facetList.files.length, to: guestFacetsDir },
        actor: 'system',
      });
    }

    // Copy all per-user config files from source profile to guest
    const configFilesToCopy = [
      'models.json',
      'training.json',
      'autonomy.json',
      'trust-coupling.json',
      'sleep.json',
      'voice.json',
      'agents.json',
    ];

    let copiedConfigs = 0;
    for (const configFile of configFilesToCopy) {
      const guestConfig = path.join(guestRoot, 'etc', configFile);
      const read = storageReadFileSync({
        username: sourceUsername,
        category: 'config',
        subcategory: 'etc',
        relativePath: configFile,
        encoding: 'utf8',
      });
      if (read.success && typeof read.data === 'string') {
        await fs.writeFile(guestConfig, read.data, 'utf8');
        copiedConfigs++;
      }
    }

    audit({
      level: 'info',
      category: 'system',
      event: 'persona_copied_to_guest',
      details: {
        sourceUsername,
        from: coreRead.path,
        to: guestCoreJson,
        configsCopied: copiedConfigs,
      },
      actor: 'system',
    });
  } catch (error) {
    audit({
      level: 'error',
      category: 'system',
      event: 'persona_copy_failed',
      details: { sourceUsername, error: (error as Error).message },
      actor: 'system',
    });
    throw error;
  }
}

/**
 * Delete a user's profile (DANGEROUS - requires explicit confirmation)
 * Uses storage router to delete from the correct location (respects external/encrypted storage)
 */
export async function deleteProfile(username: string, confirm: boolean = false): Promise<void> {
  if (!confirm) {
    throw new Error('Profile deletion requires explicit confirmation');
  }

  // Validate profile ownership & safety before deleting anything
  validateProfileDeletion(username, []);

  // Use storage router to get correct profile location (respects external/encrypted storage)
  const profilePaths = getProfilePaths(username);
  const profileRoot = profilePaths.root;

  if (!fs.existsSync(profileRoot)) {
    throw new Error(`Profile does not exist: ${username}`);
  }

  audit({
    level: 'warn',
    category: 'data_change',
    event: 'profile_deletion_started',
    details: { username, profileRoot },
    actor: 'system',
  });

  await fs.remove(profileRoot);

  audit({
    level: 'warn',
    category: 'data_change',
    event: 'profile_deleted',
    details: { username, profileRoot },
    actor: 'system',
  });
}

/**
 * Complete profile deletion with full cascading cleanup
 *
 * Deletes:
 * 1. All active sessions for the user
 * 2. User record from persona/users.json
 * 3. Profile directory (profiles/<username>/)
 *
 * @param username - Username to delete
 * @param requestingUserId - ID of user requesting deletion (for security checks)
 * @param actor - Actor name for audit trail
 * @returns Deletion result with details
 */
export async function deleteProfileComplete(
  username: string,
  requestingUserId: string,
  actor: string
): Promise<{
  success: boolean;
  username: string;
  sessionsDeleted: number;
  userDeleted: boolean;
  profileDeleted: boolean;
  error?: string;
}> {
  try {
    // Load the session owner only when profile deletion is requested.
    const { deleteUserSessions } = await import('./sessions.js');

    // Step 1: Validate target user exists
    const targetUser = getUserByUsername(username);
    if (!targetUser) {
      return {
        success: false,
        username,
        sessionsDeleted: 0,
        userDeleted: false,
        profileDeleted: false,
        error: `User '${username}' not found`,
      };
    }

    // Step 2: Security checks

    // Prevent owner deletion
    if (targetUser.role === 'owner') {
      return {
        success: false,
        username,
        sessionsDeleted: 0,
        userDeleted: false,
        profileDeleted: false,
        error: 'Cannot delete owner account',
      };
    }

    const isSelfDeletion = targetUser.id === requestingUserId;

    if (isSelfDeletion && targetUser.role !== 'standard') {
      return {
        success: false,
        username,
        sessionsDeleted: 0,
        userDeleted: false,
        profileDeleted: false,
        error: 'Cannot delete your own account while logged in',
      };
    }

    // Prevent guest profile deletion (it's special)
    if (username === 'guest') {
      return {
        success: false,
        username,
        sessionsDeleted: 0,
        userDeleted: false,
        profileDeleted: false,
        error: 'Cannot delete the guest profile',
      };
    }

    // Step 3: Resolve profile directory through storage router without silently falling back
    // to profiles/<username> if custom/encrypted storage is unavailable or locked.
    const profilePaths = getProfilePaths(username);
    const profileRoot = profilePaths.root;
    const profileExistsCheck = await fs.pathExists(profileRoot);

    if (profileExistsCheck) {
      validateProfileDeletion(username, []);
    }

    audit({
      level: 'warn',
      category: 'security',
      event: 'profile_deletion_initiated',
      details: {
        targetUsername: username,
        targetUserId: targetUser.id,
        requestingUserId,
        profileExists: profileExistsCheck,
      },
      actor,
    });

    // Step 4: Delete all active sessions before removing storage or account
    const sessionsDeleted = deleteUserSessions(targetUser.id);

    // Step 5: Remove profile directory BEFORE deleting the user record so a failed
    // removal does not orphan the directory without a user entry. Evict AES RAM keys too.
    const { lockProfile } = await import('./encryption-manager.js');
    const encType = targetUser.metadata?.profileStorage?.encryption?.type;
    let profileDeleted = false;
    if (profileExistsCheck) {
      if (encType === 'aes256') {
        await lockProfile(targetUser.id);
      }
      if (encType === 'luks' || encType === 'veracrypt') {
        // Delete contents inside the mounted volume, then unmount cleanly rather than
        // failing rmdir(mountPoint) with EBUSY.
        await fs.emptyDir(profileRoot);
        await lockProfile(targetUser.id);
      } else {
        await fs.remove(profileRoot);
      }
      profileDeleted = true;

      audit({
        level: 'warn',
        category: 'data_change',
        event: 'profile_directory_deleted',
        details: { username, profileRoot },
        actor,
      });
    }

    // Step 6: Delete user record after storage cleanup succeeds
    const userDeleted = deleteUser(targetUser.id);

    // Final audit log
    audit({
      level: 'warn',
      category: 'security',
      event: 'profile_deletion_completed',
      details: {
        username,
        userId: targetUser.id,
        sessionsDeleted,
        userDeleted,
        profileDeleted,
      },
      actor,
    });

    return {
      success: true,
      username,
      sessionsDeleted,
      userDeleted,
      profileDeleted,
    };
  } catch (error) {
    audit({
      level: 'error',
      category: 'security',
      event: 'profile_deletion_failed',
      details: {
        username,
        error: (error as Error).message,
      },
      actor,
    });

    return {
      success: false,
      username,
      sessionsDeleted: 0,
      userDeleted: false,
      profileDeleted: false,
      error: (error as Error).message,
    };
  }
}
