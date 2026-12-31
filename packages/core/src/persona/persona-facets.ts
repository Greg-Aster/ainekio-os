import fs from 'node:fs';
import path from 'node:path';
import { audit } from '../system/audit.js';
import { getUserContext } from '../storage/context.js';
import { ENCRYPTED_EXTENSION } from '../security/encryption.js';
import { getDefaultProfilePath, systemPaths } from '../storage/path-builder.js';
import { storageClient } from '../storage/storage-client.js';
import { listUsers } from '../auth/users.js';

export interface PersonaFacetDefinition {
  name: string;
  description?: string;
  personaFile: string | null;
  enabled: boolean;
  color?: string;
  usageHints?: string[];
  [key: string]: unknown;
}

export interface PersonaFacetConfig {
  version: string;
  lastUpdated: string;
  activeFacet: string;
  description?: string;
  facets: Record<string, PersonaFacetDefinition>;
  [key: string]: unknown;
}

export type PersonaFacetConfigurationErrorCode =
  | 'missing'
  | 'empty'
  | 'invalid_json'
  | 'invalid_structure'
  | 'default_missing'
  | 'active_facet_invalid'
  | 'persona_file_invalid';

export class PersonaFacetConfigurationError extends Error {
  constructor(
    public readonly code: PersonaFacetConfigurationErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'PersonaFacetConfigurationError';
  }
}

const FACET_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/;
const FORBIDDEN_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function isValidFacetId(facetId: string): boolean {
  return FACET_ID_PATTERN.test(facetId) && !FORBIDDEN_OBJECT_KEYS.has(facetId);
}

function copySafeObjectFields(source: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(source)) {
    if (!FORBIDDEN_OBJECT_KEYS.has(key)) {
      result[key] = value;
    }
  }
  return result;
}

const INACTIVE_FACET: PersonaFacetDefinition = {
  name: 'Persona Off',
  description: 'Disable persona context and use raw model behavior',
  personaFile: null,
  enabled: true,
  color: 'gray',
  usageHints: ['Use when persona context should remain disabled.'],
};

export function createDefaultPersonaFacetConfig(): PersonaFacetConfig {
  return {
    version: '0.2.0',
    lastUpdated: new Date().toISOString(),
    activeFacet: 'default',
    description: 'Persona facets configuration',
    facets: {
      default: {
        name: 'Default',
        description: 'Balanced baseline persona',
        personaFile: 'core.json',
        enabled: true,
        color: 'violet',
        usageHints: [],
      },
      inactive: { ...INACTIVE_FACET },
    },
  };
}

function configurationError(
  code: PersonaFacetConfigurationErrorCode,
  subject: string,
  detail: string,
): PersonaFacetConfigurationError {
  return new PersonaFacetConfigurationError(
    code,
    `Persona facet configuration ${subject} ${detail}. Persona loading is blocked until facets.json is repaired.`,
  );
}

function isSafeContainedFilePath(personaDir: string, resolved: string): boolean {
  const normalizedPersonaDir = path.resolve(personaDir);
  const prefix = `${normalizedPersonaDir}${path.sep}`;
  if (!resolved.startsWith(prefix)) return false;

  const relative = path.relative(normalizedPersonaDir, resolved);
  const segments = relative.split(path.sep);
  if (segments.length === 0 || segments.some(segment => !segment || segment === '.' || segment === '..')) {
    return false;
  }

  let current = normalizedPersonaDir;
  for (let i = 0; i < segments.length - 1; i++) {
    current = path.join(current, segments[i]);
    try {
      const stat = fs.lstatSync(current);
      if (stat.isSymbolicLink() || !stat.isDirectory()) return false;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') break;
      return false;
    }
  }

  const leafCandidates = resolved.endsWith(ENCRYPTED_EXTENSION)
    ? [resolved]
    : [resolved, `${resolved}${ENCRYPTED_EXTENSION}`];

  const existingTargets: string[] = [];
  for (const candidate of leafCandidates) {
    try {
      const stat = fs.lstatSync(candidate);
      if (stat.isSymbolicLink()) return false;
      existingTargets.push(candidate);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false;
    }
  }

  try {
    const realPersonaDir = fs.realpathSync(normalizedPersonaDir);
    const realPrefix = `${realPersonaDir}${path.sep}`;
    for (const candidate of existingTargets) {
      const realCandidate = fs.realpathSync(candidate);
      if (!realCandidate.startsWith(realPrefix)) return false;
    }
    let ancestor = path.dirname(resolved);
    while (ancestor.startsWith(prefix) || ancestor === normalizedPersonaDir) {
      if (fs.existsSync(ancestor)) {
        const realAncestor = fs.realpathSync(ancestor);
        if (realAncestor !== realPersonaDir && !realAncestor.startsWith(realPrefix)) {
          return false;
        }
        break;
      }
      const parent = path.dirname(ancestor);
      if (parent === ancestor) break;
      ancestor = parent;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false;
  }

  return true;
}

function resolveSafePersonaFile(
  personaDir: string,
  personaFile: string,
): { absolutePath: string; relativePath: string } | null {
  if (
    typeof personaFile !== 'string'
    || !personaFile.trim()
    || personaFile.includes('\0')
    || path.isAbsolute(personaFile)
  ) {
    return null;
  }
  const normalizedPersonaDir = path.resolve(personaDir);
  const resolved = path.resolve(normalizedPersonaDir, personaFile);
  if (!isSafeContainedFilePath(normalizedPersonaDir, resolved)) return null;
  const relativePath = path.relative(normalizedPersonaDir, resolved).split(path.sep).join('/');
  return { absolutePath: resolved, relativePath };
}

function isRegularPersonaFile(absolutePath: string): boolean {
  const candidates = absolutePath.endsWith(ENCRYPTED_EXTENSION)
    ? [absolutePath]
    : [absolutePath, `${absolutePath}${ENCRYPTED_EXTENSION}`];
  for (const candidate of candidates) {
    try {
      const stat = fs.lstatSync(candidate);
      if (!stat.isSymbolicLink() && stat.isFile()) return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false;
    }
  }
  return false;
}

function validateConfig(
  raw: unknown,
  personaDir: string,
  subject: string,
  storageUsername?: string,
): PersonaFacetConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw configurationError('invalid_structure', subject, 'must be a JSON object');
  }

  const candidate = raw as Record<string, unknown>;
  if (typeof candidate.version !== 'string' || !candidate.version.trim()) {
    throw configurationError('invalid_structure', subject, 'is missing a valid version');
  }
  if (typeof candidate.lastUpdated !== 'string' || !candidate.lastUpdated.trim()) {
    throw configurationError('invalid_structure', subject, 'is missing a valid lastUpdated timestamp');
  }
  if (!candidate.facets || typeof candidate.facets !== 'object' || Array.isArray(candidate.facets)) {
    throw configurationError('invalid_structure', subject, 'is missing the facets object');
  }

  const rawFacets = candidate.facets as Record<string, unknown>;
  if (!Object.hasOwn(rawFacets, 'default')) {
    throw configurationError('default_missing', subject, 'does not define the required default facet');
  }

  const facets: Record<string, PersonaFacetDefinition> = Object.create(null);
  for (const [facetId, rawFacet] of Object.entries(rawFacets)) {
    if (!isValidFacetId(facetId)) {
      throw configurationError('invalid_structure', subject, `contains an invalid facet id: "${facetId}"`);
    }
    if (!rawFacet || typeof rawFacet !== 'object' || Array.isArray(rawFacet)) {
      throw configurationError('invalid_structure', subject, `contains an invalid "${facetId}" facet`);
    }
    const facet = rawFacet as Record<string, unknown>;
    if (typeof facet.name !== 'string' || !facet.name.trim()) {
      throw configurationError('invalid_structure', subject, `contains a "${facetId}" facet without a name`);
    }
    if (typeof facet.enabled !== 'boolean') {
      throw configurationError('invalid_structure', subject, `contains a "${facetId}" facet without an enabled flag`);
    }
    if (facet.personaFile !== null && (typeof facet.personaFile !== 'string' || !facet.personaFile.trim())) {
      throw configurationError('invalid_structure', subject, `contains a "${facetId}" facet without a valid personaFile`);
    }
    if (facetId === 'default' && (facet.enabled !== true || typeof facet.personaFile !== 'string')) {
      throw configurationError('default_missing', subject, 'does not define an enabled default persona file');
    }

    if (typeof facet.personaFile === 'string') {
      const safe = resolveSafePersonaFile(personaDir, facet.personaFile);
      if (!safe) {
        throw configurationError('persona_file_invalid', subject, `contains an unsafe personaFile for "${facetId}"`);
      }
      if (facet.enabled) {
        const exists = storageUsername !== undefined
          ? storageClient.exists({
              username: storageUsername,
              category: 'config',
              subcategory: 'persona',
              relativePath: safe.relativePath,
            }) && isRegularPersonaFile(safe.absolutePath)
          : isRegularPersonaFile(safe.absolutePath);
        if (!exists) {
          throw configurationError('persona_file_invalid', subject, `references a missing persona file for "${facetId}"`);
        }
      }
    }

    facets[facetId] = copySafeObjectFields(facet) as PersonaFacetDefinition;
  }

  if (
    typeof candidate.activeFacet !== 'string'
    || !candidate.activeFacet.trim()
    || !isValidFacetId(candidate.activeFacet)
  ) {
    throw configurationError('active_facet_invalid', subject, 'is missing a valid activeFacet');
  }
  const activeFacet = Object.hasOwn(facets, candidate.activeFacet)
    ? facets[candidate.activeFacet]
    : undefined;
  if (!activeFacet || !activeFacet.enabled) {
    throw configurationError('active_facet_invalid', subject, `selects an unavailable active facet: "${candidate.activeFacet}"`);
  }
  if (candidate.activeFacet !== 'inactive' && !activeFacet.personaFile) {
    throw configurationError('active_facet_invalid', subject, `selects a facet without a persona file: "${candidate.activeFacet}"`);
  }

  return {
    ...copySafeObjectFields(candidate),
    version: candidate.version,
    lastUpdated: candidate.lastUpdated,
    activeFacet: candidate.activeFacet,
    facets,
  } as PersonaFacetConfig;
}

function parseAndValidateConfig(
  contents: string,
  personaDir: string,
  subject: string,
  storageUsername?: string,
): PersonaFacetConfig {
  if (!contents.trim()) {
    throw configurationError('empty', subject, 'is empty');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(contents);
  } catch (error) {
    throw configurationError('invalid_json', subject, `contains invalid JSON: ${(error as Error).message}`);
  }
  return validateConfig(parsed, personaDir, subject, storageUsername);
}

function inferProfileUsernameForPersonaFile(filePath: string): { username: string; relativePath: string } | null {
  const resolvedFile = path.resolve(filePath);
  const personaDir = path.dirname(resolvedFile);

  const ctxUsername = getUserContext()?.username;
  if (ctxUsername && ctxUsername !== 'anonymous') {
    const ctxPersona = storageClient.resolvePath({
      username: ctxUsername,
      category: 'config',
      subcategory: 'persona',
    });
    if (ctxPersona.success && ctxPersona.path && path.resolve(ctxPersona.path) === personaDir) {
      return { username: ctxUsername, relativePath: path.basename(resolvedFile) };
    }
  }

  try {
    for (const user of listUsers()) {
      const configuredRoot = user.metadata?.profileStorage?.path || getDefaultProfilePath(user.username);
      if (path.resolve(configuredRoot, 'persona') === personaDir) {
        return { username: user.username, relativePath: path.basename(resolvedFile) };
      }
    }
  } catch {
    // Fall through to default profiles directory matching when users registry is unavailable
  }

  const profilesRoot = path.resolve(systemPaths.profiles);
  const profilesPrefix = `${profilesRoot}${path.sep}`;
  if (personaDir.startsWith(profilesPrefix)) {
    const rel = path.relative(profilesRoot, personaDir);
    const parts = rel.split(path.sep);
    if (parts.length === 2 && parts[1] === 'persona' && parts[0]) {
      return { username: parts[0], relativePath: path.basename(resolvedFile) };
    }
  }

  return null;
}

function loadPersonaFacetConfigViaStorage(
  username: string | undefined,
  relativePath: string,
  subject: string,
): PersonaFacetConfig {
  const dirResult = storageClient.resolvePath({
    username,
    category: 'config',
    subcategory: 'persona',
  });
  if (!dirResult.success || !dirResult.path) {
    throw new Error(dirResult.error || `Cannot resolve persona directory ${subject}`);
  }
  const personaDir = dirResult.path;
  const safe = resolveSafePersonaFile(personaDir, relativePath);
  if (!safe) {
    throw configurationError('persona_file_invalid', subject, 'points outside the persona directory');
  }

  const read = storageClient.readSync({
    username,
    category: 'config',
    subcategory: 'persona',
    relativePath: safe.relativePath,
    encoding: 'utf8',
  });
  if (!read.success) {
    if (read.error?.startsWith('File not found:')) {
      throw configurationError('missing', subject, 'is missing');
    }
    throw new Error(read.error || `Cannot read persona facet configuration ${subject}`);
  }

  const contents = typeof read.data === 'string' ? read.data : read.data?.toString('utf8') ?? '';
  const effectiveUsername = username ?? getUserContext()?.username;
  return parseAndValidateConfig(contents, personaDir, subject, effectiveUsername);
}

export function loadPersonaFacetConfig(username?: string): PersonaFacetConfig {
  const subject = username ? `for "${username}"` : 'for the active profile';
  return loadPersonaFacetConfigViaStorage(username, 'facets.json', subject);
}

export function loadPersonaFacetConfigFile(
  filePath: string,
  subject = `at "${filePath}"`,
  username?: string,
): PersonaFacetConfig {
  const resolvedFile = path.resolve(filePath);
  if (username) {
    const dirResult = storageClient.resolvePath({
      username,
      category: 'config',
      subcategory: 'persona',
    });
    if (!dirResult.success || !dirResult.path) {
      throw new Error(dirResult.error || `Cannot resolve persona directory ${subject}`);
    }
    const relativePath = path.relative(path.resolve(dirResult.path), resolvedFile);
    return loadPersonaFacetConfigViaStorage(username, relativePath, subject);
  }

  const inferred = inferProfileUsernameForPersonaFile(resolvedFile);
  if (inferred) {
    return loadPersonaFacetConfigViaStorage(inferred.username, inferred.relativePath, subject);
  }

  const personaDir = path.dirname(resolvedFile);
  if (!isSafeContainedFilePath(personaDir, resolvedFile)) {
    throw configurationError('persona_file_invalid', subject, 'points outside the persona directory');
  }

  let contents: string;
  try {
    contents = fs.readFileSync(resolvedFile, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw configurationError('missing', subject, 'is missing');
    }
    throw error;
  }
  return parseAndValidateConfig(contents, personaDir, subject);
}

/**
 * Canonical encryption-aware reader for a persona facet JSON file inside a
 * profile's persona directory. Enforces symlink/containment checks and reads
 * through storageClient so AES-256 profiles decrypt cleanly and locked profiles fail.
 */
export function readPersonaFacetFile(
  personaFile: string,
  username?: string,
): Record<string, unknown> {
  const subject = username ? `for "${username}"` : 'for the active profile';
  const dirResult = storageClient.resolvePath({
    username,
    category: 'config',
    subcategory: 'persona',
  });
  if (!dirResult.success || !dirResult.path) {
    throw new Error(dirResult.error || `Cannot resolve persona directory ${subject}`);
  }
  const safe = resolveSafePersonaFile(dirResult.path, personaFile);
  if (!safe) {
    throw configurationError('persona_file_invalid', subject, `contains an unsafe personaFile: "${personaFile}"`);
  }

  const read = storageClient.readSync({
    username,
    category: 'config',
    subcategory: 'persona',
    relativePath: safe.relativePath,
    encoding: 'utf8',
  });
  if (!read.success) {
    if (read.error?.startsWith('File not found:')) {
      throw configurationError('persona_file_invalid', subject, `references a missing persona file: "${personaFile}"`);
    }
    throw new Error(read.error || `Cannot read persona facet file "${personaFile}"`);
  }

  const contents = typeof read.data === 'string' ? read.data : read.data?.toString('utf8') ?? '';
  if (!contents.trim()) {
    throw new Error(`Persona facet file "${personaFile}" is empty`);
  }

  const parsed = JSON.parse(contents) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Persona facet file "${personaFile}" must contain a JSON object`);
  }
  return parsed as Record<string, unknown>;
}

function assertWritablePersonaStorage(username: string): string {
  const dirResult = storageClient.resolvePath({
    username,
    category: 'config',
    subcategory: 'persona',
  });
  if (!dirResult.success || !dirResult.path) {
    throw new Error(dirResult.error || `Cannot resolve persona directory for "${username}"`);
  }
  if (dirResult.usingFallback) {
    throw new Error(`Write blocked: profile is in read-only fallback mode (${dirResult.error || 'primary storage unavailable'})`);
  }
  const status = storageClient.status(username);
  if (!status.available) {
    throw new Error(status.error || `Profile storage is unavailable for "${username}"`);
  }
  return dirResult.path;
}

export function savePersonaFacetConfig(
  username: string,
  raw: unknown,
  actor: string,
): PersonaFacetConfig {
  const personaDir = assertWritablePersonaStorage(username);
  const candidate = raw && typeof raw === 'object' && !Array.isArray(raw)
    ? { ...(raw as Record<string, unknown>), lastUpdated: new Date().toISOString() }
    : raw;
  const config = validateConfig(candidate, personaDir, `for "${username}"`, username);
  const write = storageClient.writeSync({
    username,
    category: 'config',
    subcategory: 'persona',
    relativePath: 'facets.json',
    data: `${JSON.stringify(config, null, 2)}\n`,
    encoding: 'utf8',
  });
  if (!write.success) {
    throw new Error(write.error || `Cannot persist persona facets for "${username}"`);
  }
  audit({
    level: 'info',
    category: 'data_change',
    event: 'persona_facets_updated',
    actor,
    details: {
      username,
      activeFacet: config.activeFacet,
      facetCount: Object.keys(config.facets).length,
    },
  });
  return config;
}

export interface PersonaFacetChange {
  changed: boolean;
  previousFacet: string;
  activeFacet: string;
  facet: PersonaFacetDefinition;
}

export function setActivePersonaFacet(
  username: string,
  facetId: string,
  actor: string,
  reason = 'Explicit persona facet selection',
): PersonaFacetChange {
  if (!isValidFacetId(facetId)) throw new Error('Invalid persona facet id');
  const config = loadPersonaFacetConfig(username);
  const facet = Object.hasOwn(config.facets, facetId) ? config.facets[facetId] : undefined;
  if (!facet) throw new Error(`Persona facet not found: ${facetId}`);
  if (!facet.enabled) throw new Error(`Persona facet is disabled: ${facetId}`);

  const previousFacet = config.activeFacet;
  if (previousFacet === facetId) {
    return { changed: false, previousFacet, activeFacet: facetId, facet };
  }

  config.activeFacet = facetId;
  config.lastUpdated = new Date().toISOString();
  const write = storageClient.writeSync({
    username,
    category: 'config',
    subcategory: 'persona',
    relativePath: 'facets.json',
    data: `${JSON.stringify(config, null, 2)}\n`,
    encoding: 'utf8',
  });
  if (!write.success) {
    throw new Error(write.error || `Cannot persist active persona facet for "${username}"`);
  }
  audit({
    level: 'info',
    category: 'system',
    event: 'persona_facet_changed',
    actor,
    details: {
      username,
      previousFacet,
      newFacet: facetId,
      facetName: facet.name,
      reason,
    },
  });
  return { changed: true, previousFacet, activeFacet: facetId, facet };
}

export function personaFacetResolvedPath(username: string, facet: PersonaFacetDefinition): string | null {
  const dirResult = storageClient.resolvePath({
    username,
    category: 'config',
    subcategory: 'persona',
  });
  if (!dirResult.success || !dirResult.path) return null;
  return resolvePersonaFacetPath(dirResult.path, facet);
}

export function resolvePersonaFacetPath(
  personaDir: string,
  facet: PersonaFacetDefinition,
): string | null {
  if (!facet.personaFile) return null;
  return resolveSafePersonaFile(personaDir, facet.personaFile)?.absolutePath ?? null;
}
