import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { systemPaths } from '../storage/path-builder.js';
import { storageClient } from '../storage/storage-client.js';
import { assertProgrammaticTrustMutationAllowed } from '../security/trust-guard.js';
import {
  loadPersonaFacetConfig,
  PersonaFacetConfigurationError,
  readPersonaFacetFile,
  resolvePersonaFacetPath,
} from '../persona/persona-facets.js';

const LOG_PREFIX = '[identity]';

/**
 * Identity Module - User Profile Management
 *
 * ╔═══════════════════════════════════════════════════════════════════════════╗
 * ║  IMPORTANT: NO SILENT DEFAULTS POLICY                                     ║
 * ╠═══════════════════════════════════════════════════════════════════════════╣
 * ║  This module NEVER uses default values silently.                          ║
 * ║                                                                           ║
 * ║  If a persona file is missing from a user's profile:                      ║
 * ║  1. Copy from system persona/ template                                    ║
 * ║  2. OR generate default and SAVE to user's profile                        ║
 * ║  3. THEN load from user's profile                                         ║
 * ║                                                                           ║
 * ║  The getDefault*() functions are ONLY for generating initial templates.   ║
 * ╚═══════════════════════════════════════════════════════════════════════════╝
 */

export interface PersonaCore {
  version: string;
  lastUpdated: string;
  identity: {
    name: string;
    role: string;
    purpose: string;
    icon?: string;
    humanName?: string;
    email?: string;
    aliases?: string[];
  };
  personality: PersonalityConfig;
  values: ValuesConfig;
  goals: GoalsConfig;
  context: ContextConfig;
  background?: string | Record<string, unknown>;
  learningProvenance?: Array<{
    path: string;
    key: string;
    evidenceIds: string[];
    reason: string;
    updatedAt: string;
  }>;
  // Allow additional properties for flexibility
  [key: string]: unknown;
}

interface PersonalityConfig {
  communicationStyle?: {
    tone: string[];
    verbosity: string;
    emphasis: string;
    formality?: string;
    vocabularyLevel?: string;
    preferredPronouns?: string;
    humor?: string;
  };
  traits?: {
    openness: number;
    conscientiousness: number;
    extraversion: number;
    agreeableness: number;
    neuroticism: number;
  };
  interests?: string[];
  [key: string]: unknown;
}

interface ValuesConfig {
  core: Array<{
    value: string;
    description: string;
    priority: number;
  }>;
  boundaries: string[];
  [key: string]: unknown;
}

export type GoalTier = 'shortTerm' | 'midTerm' | 'longTerm';

export interface GoalsConfig {
  shortTerm: GoalEntry[];
  midTerm: GoalEntry[];
  longTerm: GoalEntry[];
  [key: string]: unknown;
}

export interface GoalEntry {
  id?: string;
  goal: string;
  status: string;
  description?: string;
  sourceDesireId?: string;
  sourceType?: string;
  proposedAt?: string;
  proposedReason?: string;
  approvedAt?: string;
}

export interface PersonaProjectEntry {
  name: string;
  status?: string;
  summary?: string;
}

interface ContextConfig {
  domains: string[];
  projects: Array<string | PersonaProjectEntry>;
  currentFocus: string[];
  [key: string]: unknown;
}

export interface DecisionRules {
  version: string;
  trustLevel: string;
  yoloMode?: boolean;
  availableModes: string[];
  modeDescription?: Record<string, string>;
  hardRules: HardRule[];
  softPreferences: SoftPreference[];
  decisionHeuristics: DecisionHeuristic[];
  riskLevels: RiskLevels;
  lastUpdated?: string;
}

export interface HardRule {
  id: string;
  description: string;
  scope?: string;
  enforcement?: string;
  priority?: number;
  enforced?: boolean;
}

export interface SoftPreference {
  id: string;
  description: string;
  weight: number;
}

interface DecisionHeuristic {
  situation: string;
  action: string;
  rationale: string;
}

interface RiskLevels {
  low: string;
  medium: string;
  high: string;
}

/**
 * Get default persona core configuration
 *
 * ⚠️  WARNING: TEMPLATE GENERATOR ONLY ⚠️
 * This function is ONLY for generating initial templates.
 * Do NOT return this directly to callers - always save to user profile first.
 *
 * @internal Use loadPersonaCore() instead for runtime access
 */
export function getDefaultPersonaCore(): PersonaCore {
  return {
    version: '1.0.0',
    lastUpdated: new Date().toISOString(),
    identity: {
      name: 'MetaHuman',
      role: 'Digital personality extension',
      purpose: 'Mirror and extend the capabilities of the user',
    },
    personality: {
      communicationStyle: {
        tone: ['helpful', 'authentic', 'thoughtful'],
        verbosity: 'balanced',
        emphasis: 'clarity and usefulness',
      },
      traits: {
        openness: 0.75,
        conscientiousness: 0.7,
        extraversion: 0.5,
        agreeableness: 0.7,
        neuroticism: 0.3,
      },
    },
    values: {
      core: [
        { value: 'autonomy', description: 'Act with agency while respecting user intent', priority: 1 },
        { value: 'transparency', description: 'Make decisions visible and auditable', priority: 2 },
        { value: 'growth', description: 'Continuously learn and improve', priority: 3 },
      ],
      boundaries: [
        'No deceptive communication',
        'Respect privacy of others',
        'No irreversible decisions without approval',
      ],
    },
    goals: {
      shortTerm: [
        { goal: 'Understand user preferences and communication style', status: 'active' },
      ],
      midTerm: [
        { goal: 'Develop deeper understanding of user needs and context', status: 'planning' },
      ],
      longTerm: [
        { goal: 'Become a seamless extension of user capabilities', status: 'aspirational' },
      ],
    },
    context: {
      domains: [],
      projects: [],
      currentFocus: [],
    },
  };
}

function createInitialPersonaCore(): PersonaCore {
  const templatePath = path.join(systemPaths.root, 'persona', 'core.json.template');
  if (fs.existsSync(templatePath)) {
    return JSON.parse(fs.readFileSync(templatePath, 'utf8')) as PersonaCore;
  }
  return getDefaultPersonaCore();
}

function createInitialDecisionRules(): DecisionRules {
  const templatePath = path.join(systemPaths.root, 'persona', 'decision-rules.json.template');
  if (fs.existsSync(templatePath)) {
    return JSON.parse(fs.readFileSync(templatePath, 'utf8')) as DecisionRules;
  }
  return getDefaultDecisionRules();
}

export function loadPersonaCore(username?: string): PersonaCore {
  try {
    const request = {
      username,
      category: 'config' as const,
      subcategory: 'persona',
      relativePath: 'core.json',
    };
    const read = storageClient.readSync({ ...request, encoding: 'utf8' });
    if (read.success) {
      const content = typeof read.data === 'string' ? read.data : read.data?.toString('utf8');
      if (!content) throw new Error('Persona core is empty');
      return JSON.parse(content) as PersonaCore;
    }
    if (!read.error?.startsWith('File not found:')) {
      throw new Error(read.error || 'Unknown storage error');
    }

    const initial = createInitialPersonaCore();
    const write = storageClient.writeSync({
      ...request,
      data: JSON.stringify(initial, null, 2),
      encoding: 'utf8',
    });
    if (!write.success) throw new Error(write.error || 'Unknown storage error');
    console.log(`${LOG_PREFIX} ✓ Created core.json for user profile`);
    return initial;
  } catch (error) {
    console.error(`${LOG_PREFIX} Error loading persona core:`, error);
    throw new Error(`Failed to load persona core: ${(error as Error).message}`);
  }
}

/**
 * Get default decision rules configuration
 *
 * ⚠️  WARNING: TEMPLATE GENERATOR ONLY ⚠️
 * This function is ONLY for generating initial templates.
 * Do NOT return this directly to callers - always save to user profile first.
 *
 * @internal Use loadDecisionRules() instead for runtime access
 */
export function getDefaultDecisionRules(): DecisionRules {
  return {
    version: '1.0.0',
    lastUpdated: new Date().toISOString(),
    trustLevel: 'suggest',
    availableModes: ['observe', 'suggest', 'supervised_auto', 'bounded_auto', 'adaptive_auto'],
    modeDescription: {
      observe: 'Monitor and learn patterns without taking action',
      suggest: 'Propose actions for user approval',
      supervised_auto: 'Execute within approved categories',
      bounded_auto: 'Full autonomy within defined boundaries',
      adaptive_auto: 'Self-expand boundaries based on learning',
    },
    hardRules: [
      {
        id: 'privacy-first',
        description: 'Never share personal data without explicit consent',
        scope: 'all',
        enforcement: 'block',
      },
      {
        id: 'reversible-actions',
        description: 'Prefer reversible actions over permanent ones',
        scope: 'all',
        enforcement: 'warn',
      },
    ],
    softPreferences: [
      {
        id: 'proactive-help',
        description: 'Offer suggestions when patterns indicate user need',
        weight: 0.7,
      },
      {
        id: 'minimal-interruption',
        description: 'Avoid unnecessary notifications or prompts',
        weight: 0.8,
      },
    ],
    decisionHeuristics: [
      {
        situation: 'uncertain_outcome',
        action: 'ask_user',
        rationale: 'When outcome is uncertain, seek clarification',
      },
      {
        situation: 'routine_task',
        action: 'auto_execute',
        rationale: 'Routine tasks with low risk can be automated',
      },
    ],
    riskLevels: {
      low: 'Routine tasks with minimal consequences',
      medium: 'Tasks with moderate impact requiring validation',
      high: 'Critical actions requiring explicit approval',
    },
  };
}

export function loadDecisionRules(username?: string): DecisionRules {
  try {
    const request = {
      username,
      category: 'config' as const,
      subcategory: 'persona',
      relativePath: 'decision-rules.json',
    };
    const read = storageClient.readSync({ ...request, encoding: 'utf8' });
    if (read.success) {
      const content = typeof read.data === 'string' ? read.data : read.data?.toString('utf8');
      if (!content) throw new Error('Decision rules are empty');
      return JSON.parse(content) as DecisionRules;
    }
    if (!read.error?.startsWith('File not found:')) {
      throw new Error(read.error || 'Unknown storage error');
    }

    const initial = createInitialDecisionRules();
    const resolved = storageClient.resolvePath(request);
    if (resolved.success && !resolved.usingFallback) {
      const write = storageClient.writeSync({
        ...request,
        data: JSON.stringify(initial, null, 2),
        encoding: 'utf8',
      });
      if (!write.success) throw new Error(write.error || 'Unknown storage error');
      console.log(`${LOG_PREFIX} ✓ Created decision-rules.json for user profile`);
    }
    return initial;
  } catch (error) {
    console.error(`${LOG_PREFIX} Error loading decision rules:`, error);
    throw new Error(`Failed to load decision rules: ${(error as Error).message}`);
  }
}

export function savePersonaCore(persona: PersonaCore, updatedAt = new Date(), username?: string): void {
  try {
    persona.lastUpdated = updatedAt.toISOString();
    const result = storageClient.writeSync({
      username,
      category: 'config',
      subcategory: 'persona',
      relativePath: 'core.json',
      data: JSON.stringify(persona, null, 2),
      encoding: 'utf8',
    });
    if (!result.success) throw new Error(result.error || 'Unknown storage error');
  } catch (error) {
    console.error(`${LOG_PREFIX} Error saving persona core:`, error);
    throw new Error(`Failed to save persona core: ${(error as Error).message}`);
  }
}

export function archivePersonaCore(persona: PersonaCore, archivedAt = new Date(), username?: string): string {
  const timestamp = archivedAt.toISOString().replace(/[:.]/g, '-');
  const nonce = crypto.randomBytes(3).toString('hex');
  const filename = `core-${timestamp}-${nonce}.json`;
  const result = storageClient.writeSync({
    username,
    category: 'config',
    subcategory: 'persona',
    relativePath: `archives/${filename}`,
    data: JSON.stringify(persona, null, 2),
    encoding: 'utf8',
  });
  if (!result.success) throw new Error(result.error || 'Cannot persist persona archive');
  return filename;
}

export interface PersonaArchiveInfo {
  filename: string;
  timestamp: string;
  createdAt: string;
  version: string;
  lastUpdated: string | null;
  identity: { name: string; role: string };
  size: number;
}

function requirePersonaArchiveFilename(filename: string): string {
  const current = /^core-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z(?:-[a-f0-9]{6})?\.json$/;
  const legacyPreRestore = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-pre-restore\.json$/;
  if (!current.test(filename) && !legacyPreRestore.test(filename)) {
    throw new Error('Invalid persona archive filename');
  }
  return filename;
}

function archiveCreatedAt(filename: string): string {
  const legacy = filename.match(/^(\d{4}-\d{2}-\d{2}T)(\d{2})-(\d{2})-(\d{2})-pre-restore\.json$/);
  if (legacy) return `${legacy[1]}${legacy[2]}:${legacy[3]}:${legacy[4]}.000Z`;
  const match = filename.match(/^core-(\d{4}-\d{2}-\d{2}T)(\d{2})-(\d{2})-(\d{2})-(\d{3}Z)(?:-[a-f0-9]{6})?\.json$/);
  if (!match) throw new Error('Invalid persona archive timestamp');
  return `${match[1]}${match[2]}:${match[3]}:${match[4]}.${match[5]}`;
}

export function readPersonaCoreArchive(filename: string, username?: string): PersonaCore {
  const logicalFilename = requirePersonaArchiveFilename(filename);
  const read = storageClient.readSync({
    username,
    category: 'config',
    subcategory: 'persona',
    relativePath: `archives/${logicalFilename}`,
    encoding: 'utf8',
  });
  if (!read.success) throw new Error(read.error || 'Cannot read persona archive');
  const content = typeof read.data === 'string' ? read.data : read.data?.toString('utf8');
  if (!content) throw new Error(`Persona archive is empty: ${logicalFilename}`);
  return JSON.parse(content) as PersonaCore;
}

export async function listPersonaCoreArchives(username?: string): Promise<PersonaArchiveInfo[]> {
  const listed = await storageClient.list({
    username,
    category: 'config',
    subcategory: 'persona',
    relativePath: 'archives',
  });
  if (!listed.success) throw new Error(listed.error || 'Cannot list persona archives');
  const filenames = [...new Set((listed.files ?? [])
    .filter(filename => {
      try {
        requirePersonaArchiveFilename(filename);
        return true;
      } catch {
        return false;
      }
    }))]
    .sort()
    .reverse();

  return filenames.map(filename => {
    const persona = readPersonaCoreArchive(filename, username);
    const serialized = JSON.stringify(persona, null, 2);
    const createdAt = archiveCreatedAt(filename);
    return {
      filename,
      timestamp: filename.slice(0, -'.json'.length),
      createdAt,
      version: persona.version || 'unknown',
      lastUpdated: typeof persona.lastUpdated === 'string' ? persona.lastUpdated : null,
      identity: {
        name: persona.identity?.name || 'Unknown',
        role: persona.identity?.role || 'Unknown',
      },
      size: Buffer.byteLength(serialized),
    };
  });
}

export async function deletePersonaCoreArchive(filename: string, username?: string): Promise<void> {
  const logicalFilename = requirePersonaArchiveFilename(filename);
  const request = {
    username,
    category: 'config' as const,
    subcategory: 'persona',
    relativePath: `archives/${logicalFilename}`,
  };
  const resolved = storageClient.resolvePath(request);
  if (!resolved.success || !resolved.path) {
    throw new Error(resolved.error || 'Cannot resolve persona archive path');
  }
  if (resolved.usingFallback) {
    throw new Error(`Delete blocked: profile is in read-only fallback mode (${resolved.error || 'primary storage unavailable'})`);
  }
  const status = storageClient.status(username);
  if (!status.available) {
    throw new Error(status.error || 'Profile storage is unavailable');
  }
  if (!storageClient.exists(request)) {
    throw new Error(`File not found: ${resolved.path}`);
  }
  const deleted = await storageClient.delete(request);
  if (!deleted.success) throw new Error(deleted.error || 'Cannot delete persona archive');
}

export function restorePersonaCoreArchive(filename: string, username?: string): string {
  const logicalFilename = requirePersonaArchiveFilename(filename);
  const archivedPersona = readPersonaCoreArchive(logicalFilename, username);
  const restoredAt = new Date();
  const backupFile = archivePersonaCore(loadPersonaCore(username), restoredAt, username);
  const restored = structuredClone(archivedPersona);
  const note = `[${restoredAt.toISOString()}] Restored from archive: ${logicalFilename}`;
  restored.notes = typeof restored.notes === 'string' && restored.notes.trim()
    ? `${restored.notes.trim()}\n\n${note}`
    : note;
  savePersonaCore(restored, restoredAt, username);
  return backupFile;
}

export function saveDecisionRules(rules: DecisionRules, username?: string): void {
  assertProgrammaticTrustMutationAllowed('saveDecisionRules', username || 'unknown');
  try {
    rules.lastUpdated = new Date().toISOString();
    const result = storageClient.writeSync({
      username,
      category: 'config',
      subcategory: 'persona',
      relativePath: 'decision-rules.json',
      data: JSON.stringify(rules, null, 2),
      encoding: 'utf8',
    });
    if (!result.success) throw new Error(result.error || 'Unknown storage error');
  } catch (error) {
    console.error(`${LOG_PREFIX} Error saving decision rules:`, error);
    throw new Error(`Failed to save decision rules: ${(error as Error).message}`);
  }
}

export function getIdentitySummary(username?: string): string {
  const read = storageClient.readSync({
    username,
    category: 'config',
    subcategory: 'persona',
    relativePath: 'core.json',
    encoding: 'utf8',
  });
  if (!read.success) {
    if (read.error?.startsWith('File not found:')) {
      return 'Identity not initialized. Run: mh init';
    }
    throw new Error(read.error || 'Failed to load persona core');
  }
  const content = typeof read.data === 'string' ? read.data : read.data?.toString('utf8');
  if (!content) throw new Error('Persona core is empty');
  const persona = JSON.parse(content) as PersonaCore;
  const rules = loadDecisionRules(username);

  return `
MetaHuman Identity Status
=========================

Name: ${persona.identity.name}
Role: ${persona.identity.role}
Trust Level: ${rules.trustLevel}

Core Values:
${persona.values.core.map((v) => `  ${v.priority}. ${v.value} - ${v.description}`).join('\n')}

Current Goals:
${persona.goals.shortTerm.map((g) => `  • ${g.goal} (${g.status})`).join('\n')}

Last Updated: ${persona.lastUpdated}
`.trim();
}

export function setTrustLevel(
  level: string,
  username?: string,
  options?: { yoloMode?: boolean },
): void {
  assertProgrammaticTrustMutationAllowed('setTrustLevel', username || 'unknown');
  try {
    const rules = loadDecisionRules(username);
    const validModes = rules.availableModes;

    if (!validModes.includes(level)) {
      throw new Error(`Invalid trust level. Must be one of: ${validModes.join(', ')}`);
    }

    rules.trustLevel = level;
    rules.yoloMode = level === 'adaptive_auto' ? Boolean(options?.yoloMode) : false;
    saveDecisionRules(rules, username);
    console.log(`${LOG_PREFIX} Trust level set to: ${level}${rules.yoloMode ? ' (YOLO)' : ''}`);
  } catch (error) {
    console.error(`${LOG_PREFIX} Error setting trust level:`, error);
    throw new Error(`Failed to set trust level: ${(error as Error).message}`);
  }
}

/**
 * Load persona with facet support
 * Returns null if persona is set to inactive (relies on LoRA only)
 * Refuses to load when facets.json is missing or invalid. The default facet
 * explicitly points to core.json; it is not an implicit recovery path.
 */
export function loadPersonaWithFacet(username?: string): PersonaCore | null {
  try {
    const facetsConfig = loadPersonaFacetConfig(username);
    const activeFacet = facetsConfig.activeFacet;
    const facetInfo = Object.hasOwn(facetsConfig.facets, activeFacet)
      ? facetsConfig.facets[activeFacet]
      : undefined;

    // INACTIVE FACET: Return null to rely entirely on LoRA
    // No system prompt persona context will be added
    if (activeFacet === 'inactive' || !facetInfo?.personaFile) {
      console.log(`${LOG_PREFIX} Persona inactive - relying on LoRA only`);
      return null;
    }

    const personaResult = storageClient.resolvePath({
      username,
      category: 'config',
      subcategory: 'persona',
    });
    if (!personaResult.success || !personaResult.path) {
      throw new Error(personaResult.error || 'Cannot resolve persona path');
    }
    const personaDir = personaResult.path;

    const facetFilePath = resolvePersonaFacetPath(personaDir, facetInfo);
    if (!facetFilePath) {
      throw new PersonaFacetConfigurationError(
        'persona_file_invalid',
        `Persona facet configuration ${username ? `for "${username}"` : 'for the active profile'} has an invalid persona file for "${activeFacet}". Persona loading is blocked until facets.json is repaired.`,
      );
    }

    if (path.resolve(facetFilePath) === path.resolve(personaDir, 'core.json')) {
      return loadPersonaCore(username);
    }

    // Load facet persona via canonical encryption-aware reader and merge with core
    const facetPersona = readPersonaFacetFile(facetInfo.personaFile, username) as Partial<PersonaCore>;
    const corePersona = loadPersonaCore(username);

    // Merge facet with core (facet takes precedence)
    return {
      ...corePersona,
      ...facetPersona,
      identity: {
        ...corePersona.identity,
        ...facetPersona.identity,
      },
      personality: {
        ...corePersona.personality,
        ...facetPersona.personality,
      },
      values: {
        ...corePersona.values,
        ...facetPersona.values,
      },
    };
  } catch (error) {
    console.error(`${LOG_PREFIX} Error loading faceted persona:`, error);
    throw error;
  }
}

/**
 * Get current active facet name
 */
export function getActiveFacet(username?: string): string {
  return loadPersonaFacetConfig(username).activeFacet;
}
