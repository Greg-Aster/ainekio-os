/**
 * Cognitive Graph API Handlers
 *
 * GET/POST single cognitive graph operations (owner-only).
 * Works for both web (Astro) and mobile (nodejs-mobile).
 *
 * Save behavior:
 * - Creates atomic backup before overwriting existing graphs
 * - Resolves scope consistently between GET and POST (custom overrides builtin unless explicit scope is given)
 * - Saves new user graphs to the custom runtime directory
 * - Backups stored in etc/cognitive-graphs/backups/
 */

import type { UnifiedRequest, UnifiedResponse } from '../types.js';
import {
  badRequestResponse,
  errorResponse,
  forbiddenResponse,
  notFoundResponse,
  successResponse,
  unauthorizedResponse,
} from '../types.js';
import { randomBytes } from 'node:crypto';
import { existsSync, lstatSync, promises as fs, realpathSync } from 'node:fs';
import path from 'node:path';
import { systemPaths } from '../../paths.js';
import { audit } from '../../audit.js';
import { isProfileEncrypted, isProfileUnlocked } from '../../encryption.js';
import { clearGraphCache } from '../../graph-streaming.js';
import { isProfileLockedError } from '../../profile-sync.js';
import { storageClient } from '../../storage-client.js';
import { getNode, materializeNodeProperties } from '../../nodes/index.js';
import {
  DEFAULT_GRAPH_SCHEDULER,
  validateSvelteFlowGraph,
} from '../../cognitive-graph-schema.js';

const GRAPHS_DIR = path.join(systemPaths.etc, 'cognitive-graphs');
const CUSTOM_DIR = path.join(GRAPHS_DIR, 'custom');
const BACKUPS_DIR = path.join(GRAPHS_DIR, 'backups');
const NAME_REGEX = /^[a-z0-9_-]+$/i;
const BACKUP_TIMESTAMP_SUFFIX_RE = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}(?:-\d{3})?Z\.json$/;

type ReadGraphScope = 'builtin' | 'custom' | 'backup';
type WriteGraphScope = 'builtin' | 'custom';

class GraphPathContainmentError extends Error {
  constructor(message = 'Graph path escapes cognitive graphs directory') {
    super(message);
    this.name = 'GraphPathContainmentError';
  }
}

function getProfileLockReason(username: string): string | null {
  const status = storageClient.status(username);
  if (!status.available && status.error && isProfileLockedError(new Error(status.error))) {
    return status.error;
  }
  const resolved = storageClient.resolveProfileRoot(username);
  if (!resolved.success && resolved.error && isProfileLockedError(new Error(resolved.error))) {
    return resolved.error;
  }
  if (
    resolved.success
    && resolved.profileRoot
    && isProfileEncrypted(resolved.profileRoot)
    && !isProfileUnlocked(resolved.profileRoot)
  ) {
    return 'Profile is locked. Please unlock with your encryption password.';
  }
  return null;
}

function requireOwnerAccess(req: UnifiedRequest): UnifiedResponse | null {
  if (
    !req?.user?.isAuthenticated
    || (req.user.role as string) === 'anonymous'
    || typeof req.user.username !== 'string'
    || !req.user.username.trim()
    || req.user.username.trim() === 'anonymous'
  ) {
    return unauthorizedResponse('Authentication required');
  }
  if (req.user.role !== 'owner') {
    return forbiddenResponse('Owner permission required');
  }
  const lockReason = getProfileLockReason(req.user.username.trim());
  if (lockReason) {
    return errorResponse(lockReason, 423);
  }
  return null;
}

function isPathWithin(target: string, root: string): boolean {
  const normalizedTarget = path.resolve(target);
  const normalizedRoot = path.resolve(root);
  return normalizedTarget === normalizedRoot || normalizedTarget.startsWith(normalizedRoot + path.sep);
}

function assertContainedDirectory(dirPath: string): string {
  const realRoot = realpathSync(GRAPHS_DIR);
  const realDir = realpathSync(dirPath);
  if (!isPathWithin(realDir, realRoot)) {
    throw new GraphPathContainmentError();
  }
  return realDir;
}

function assertContainedExistingFile(filePath: string, expectedDir: string): string {
  const realDir = assertContainedDirectory(expectedDir);
  const lstat = lstatSync(filePath);
  if (lstat.isSymbolicLink() || !lstat.isFile()) {
    throw new GraphPathContainmentError();
  }
  const realFile = realpathSync(filePath);
  if (!isPathWithin(realFile, realDir) || path.dirname(realFile) !== realDir) {
    throw new GraphPathContainmentError();
  }
  return realFile;
}

function assertContainedWriteTarget(filePath: string, expectedDir: string): string {
  const realDir = assertContainedDirectory(expectedDir);
  const resolvedTarget = path.resolve(realDir, path.basename(filePath));
  if (!isPathWithin(resolvedTarget, realDir) || path.dirname(resolvedTarget) !== realDir) {
    throw new GraphPathContainmentError();
  }
  if (existsSync(filePath)) {
    const lstat = lstatSync(filePath);
    if (lstat.isSymbolicLink() || !lstat.isFile()) {
      throw new GraphPathContainmentError();
    }
    const realFile = realpathSync(filePath);
    if (!isPathWithin(realFile, realDir) || path.dirname(realFile) !== realDir) {
      throw new GraphPathContainmentError();
    }
  }
  return resolvedTarget;
}

async function ensureGraphsDir(): Promise<void> {
  await fs.mkdir(GRAPHS_DIR, { recursive: true });
}

async function ensureCustomDir(): Promise<void> {
  await ensureGraphsDir();
  if (!existsSync(CUSTOM_DIR)) {
    await fs.mkdir(CUSTOM_DIR, { recursive: true, mode: 0o700 });
    try { await fs.chmod(CUSTOM_DIR, 0o700); } catch {}
  }
  assertContainedDirectory(CUSTOM_DIR);
}

async function ensureBackupsDir(): Promise<void> {
  await ensureGraphsDir();
  if (!existsSync(BACKUPS_DIR)) {
    await fs.mkdir(BACKUPS_DIR, { recursive: true, mode: 0o700 });
    try { await fs.chmod(BACKUPS_DIR, 0o700); } catch {}
  }
  assertContainedDirectory(BACKUPS_DIR);
}

async function writeFileAtomically(filePath: string, content: string): Promise<void> {
  const tempPath = `${filePath}.tmp.${process.pid}.${Date.now()}.${randomBytes(6).toString('hex')}`;
  try {
    await fs.writeFile(tempPath, content, { encoding: 'utf-8', mode: 0o600 });
    try { await fs.chmod(tempPath, 0o600); } catch {}
    await fs.rename(tempPath, filePath);
  } catch (error) {
    await fs.unlink(tempPath).catch(() => {});
    throw error;
  }
}

function isBackupEntryForGraph(entry: string, graphName: string): boolean {
  if (!entry.startsWith(graphName)) return false;
  const remainder = entry.slice(graphName.length);
  if (remainder.length === 0 || (remainder[0] !== '_' && remainder[0] !== '-')) {
    return false;
  }
  return BACKUP_TIMESTAMP_SUFFIX_RE.test(remainder.slice(1));
}

/**
 * Check if a backup already exists for this exact graph name
 */
async function backupExists(graphName: string): Promise<boolean> {
  try {
    if (!existsSync(BACKUPS_DIR)) return false;
    assertContainedDirectory(BACKUPS_DIR);
    const entries = await fs.readdir(BACKUPS_DIR);
    return entries.some(entry => isBackupEntryForGraph(entry, graphName));
  } catch (error) {
    if (error instanceof GraphPathContainmentError) throw error;
    return false;
  }
}

/**
 * Create a backup of an existing graph before overwriting
 * Only creates ONE backup per graph (the original) - subsequent saves don't create new backups
 */
async function createBackup(filePath: string, expectedDir: string, graphName: string): Promise<string | null> {
  if (!(await fileExists(filePath))) {
    return null;
  }
  const safeSourcePath = assertContainedExistingFile(filePath, expectedDir);

  // Only create backup if one doesn't already exist for this graph
  if (await backupExists(graphName)) {
    console.log(`[cognitive-graph] Backup already exists for ${graphName}, skipping`);
    return null;
  }

  await ensureBackupsDir();
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupName = `${graphName}_${timestamp}.json`;
  const backupPath = assertContainedWriteTarget(path.join(BACKUPS_DIR, backupName), BACKUPS_DIR);

  const existingContent = await fs.readFile(safeSourcePath, 'utf-8');
  await writeFileAtomically(backupPath, existingContent);
  console.log(`[cognitive-graph] Created backup: ${backupName}`);
  return backupName;
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await fs.lstat(filePath);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

function sanitizeName(name: string | null | undefined): string | null {
  if (typeof name !== 'string' || !name) return null;
  if (!NAME_REGEX.test(name)) return null;
  return name;
}

function parseReadScope(scope: string | undefined): { valid: boolean; value?: ReadGraphScope } {
  if (scope === undefined || scope === '') return { valid: true };
  if (scope === 'builtin' || scope === 'custom' || scope === 'backup') {
    return { valid: true, value: scope };
  }
  return { valid: false };
}

function parseWriteScope(scope: unknown): { valid: boolean; value?: WriteGraphScope } {
  if (scope === undefined || scope === null || scope === '') return { valid: true };
  if (scope === 'builtin' || scope === 'custom') {
    return { valid: true, value: scope };
  }
  return { valid: false };
}

function sanitizeNodeProperties(nodeType: string, properties: Record<string, any> | undefined): Record<string, any> {
  const nodeDefinition = getNode(nodeType);
  return nodeDefinition
    ? materializeNodeProperties(nodeDefinition, properties)
    : (properties || {});
}

function sanitizeGraphForPersistence(graph: any, rawName: string): any {
  const isSvelteFlow = Array.isArray(graph.nodes) && (
    graph.format === 'svelte-flow' ||
    graph.nodes.some((node: any) => node?.position || node?.data?.nodeType)
  );

  if (!isSvelteFlow) {
    const { last_modified: _ignoredLastModified, ...rest } = graph;
    return rest;
  }

  return {
    version: graph.version || '1.0',
    format: 'svelte-flow',
    name: graph.name || rawName,
    description: graph.description || '',
    cognitiveMode: graph.cognitiveMode || null,
    scheduler: graph.scheduler || { ...DEFAULT_GRAPH_SCHEDULER },
    nodes: graph.nodes.map((node: any) => {
      const nodeType = node.data?.nodeType || node.type;
      const label = node.data?.label || node.data?.title;
      return {
        id: String(node.id),
        type: node.type,
        position: node.position,
        width: node.width,
        height: node.height,
        ...(node.parentId !== undefined ? { parentId: node.parentId } : {}),
        ...(node.extent !== undefined ? { extent: node.extent } : {}),
        ...(node.expandParent !== undefined ? { expandParent: node.expandParent } : {}),
        ...(node.zIndex !== undefined ? { zIndex: node.zIndex } : {}),
        data: {
          label,
          nodeType,
          properties: sanitizeNodeProperties(nodeType, node.data?.properties || node.properties),
          muted: node.data?.muted,
          comment: node.data?.comment,
          activation: node.data?.activation,
        },
      };
    }),
    edges: (graph.edges || []).map((edge: any) => ({
      id: String(edge.id),
      source: String(edge.source),
      target: String(edge.target),
      sourceHandle: edge.sourceHandle,
      targetHandle: edge.targetHandle,
      type: edge.type,
      data: edge.data || {},
    })),
    viewport: graph.viewport,
  };
}

async function resolveGraphPath(
  name: string,
  scope?: ReadGraphScope,
): Promise<{ filePath: string; scope: ReadGraphScope } | null> {
  if (!existsSync(GRAPHS_DIR)) return null;
  const fileName = `${name}.json`;

  if (scope === 'backup') {
    if (!existsSync(BACKUPS_DIR)) return null;
    const backupPath = path.join(BACKUPS_DIR, fileName);
    if (await fileExists(backupPath)) {
      return { filePath: assertContainedExistingFile(backupPath, BACKUPS_DIR), scope: 'backup' };
    }
    return null;
  }

  if (scope === 'custom') {
    if (!existsSync(CUSTOM_DIR)) return null;
    const customPath = path.join(CUSTOM_DIR, fileName);
    if (await fileExists(customPath)) {
      return { filePath: assertContainedExistingFile(customPath, CUSTOM_DIR), scope: 'custom' };
    }
    return null;
  }

  if (scope === 'builtin') {
    const builtinPath = path.join(GRAPHS_DIR, fileName);
    if (await fileExists(builtinPath)) {
      return { filePath: assertContainedExistingFile(builtinPath, GRAPHS_DIR), scope: 'builtin' };
    }
    return null;
  }

  // Unscoped resolution: custom overrides builtin (matching loadGraphForMode and POST)
  if (existsSync(CUSTOM_DIR)) {
    const customPath = path.join(CUSTOM_DIR, fileName);
    if (await fileExists(customPath)) {
      return { filePath: assertContainedExistingFile(customPath, CUSTOM_DIR), scope: 'custom' };
    }
  }
  const builtinPath = path.join(GRAPHS_DIR, fileName);
  if (await fileExists(builtinPath)) {
    return { filePath: assertContainedExistingFile(builtinPath, GRAPHS_DIR), scope: 'builtin' };
  }
  return null;
}

/**
 * GET /api/cognitive-graph - Get a single cognitive graph by name
 * Query params:
 *   - name: string (required) - Graph name (filename without .json)
 *   - scope: string (optional) - 'builtin' | 'custom' | 'backup'
 */
export async function handleGetCognitiveGraph(req: UnifiedRequest): Promise<UnifiedResponse> {
  const denied = requireOwnerAccess(req);
  if (denied) return denied;

  try {
    const rawName = sanitizeName(req.query?.name);
    if (!rawName) {
      return badRequestResponse('Missing or invalid graph name');
    }

    const parsedScope = parseReadScope(req.query?.scope);
    if (!parsedScope.valid) {
      return badRequestResponse('Invalid graph scope');
    }

    const resolved = await resolveGraphPath(rawName, parsedScope.value);
    if (!resolved) {
      return notFoundResponse('Graph not found');
    }

    const raw = await fs.readFile(resolved.filePath, 'utf-8');
    const graph = JSON.parse(raw);
    return successResponse({ name: rawName, scope: resolved.scope, graph });
  } catch (error) {
    if (error instanceof GraphPathContainmentError) {
      return forbiddenResponse('Invalid graph path');
    }
    if (isProfileLockedError(error)) {
      return errorResponse((error as Error).message, 423);
    }
    console.error('[cognitive-graph] GET failed:', error);
    return errorResponse('Failed to load graph', 500);
  }
}

/**
 * POST /api/cognitive-graph - Create/update a cognitive graph
 *
 * Behavior:
 * - Respects explicit scope ('custom' | 'builtin') when provided
 * - When scope is omitted, resolves consistently with GET/loadGraphForMode (custom first, then builtin, else new custom)
 * - Always creates an atomic backup before overwriting an existing file
 * - Authors last_modified server-side, clears the runtime graph cache, and emits a security audit event
 */
export async function handleCreateCognitiveGraph(req: UnifiedRequest): Promise<UnifiedResponse> {
  const denied = requireOwnerAccess(req);
  if (denied) return denied;

  try {
    const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : null;
    const rawName = sanitizeName(body?.name);
    const graph = body?.graph;

    if (!rawName || !graph || typeof graph !== 'object' || Array.isArray(graph)) {
      return badRequestResponse('Invalid payload');
    }

    const parsedScope = parseWriteScope(body?.scope);
    if (!parsedScope.valid) {
      return badRequestResponse('Invalid graph scope');
    }

    const cleanGraph = sanitizeGraphForPersistence(graph, rawName);
    try {
      validateSvelteFlowGraph(cleanGraph);
    } catch (error) {
      return badRequestResponse(
        error instanceof Error ? error.message : 'Invalid graph scheduler contract',
      );
    }

    await ensureGraphsDir();
    const builtinPath = path.join(GRAPHS_DIR, `${rawName}.json`);
    const customPath = path.join(CUSTOM_DIR, `${rawName}.json`);

    let targetPath: string;
    let targetDir: string;
    let scope: WriteGraphScope;
    let backupCreated: string | null = null;

    if (parsedScope.value === 'custom') {
      await ensureCustomDir();
      targetDir = CUSTOM_DIR;
      scope = 'custom';
      if (await fileExists(customPath)) {
        backupCreated = await createBackup(customPath, CUSTOM_DIR, rawName);
      }
      targetPath = assertContainedWriteTarget(customPath, CUSTOM_DIR);
    } else if (parsedScope.value === 'builtin') {
      assertContainedDirectory(GRAPHS_DIR);
      targetDir = GRAPHS_DIR;
      scope = 'builtin';
      if (await fileExists(builtinPath)) {
        backupCreated = await createBackup(builtinPath, GRAPHS_DIR, rawName);
      }
      targetPath = assertContainedWriteTarget(builtinPath, GRAPHS_DIR);
    } else if (existsSync(CUSTOM_DIR) && await fileExists(customPath)) {
      assertContainedDirectory(CUSTOM_DIR);
      targetDir = CUSTOM_DIR;
      scope = 'custom';
      backupCreated = await createBackup(customPath, CUSTOM_DIR, rawName);
      targetPath = assertContainedWriteTarget(customPath, CUSTOM_DIR);
    } else if (await fileExists(builtinPath)) {
      assertContainedDirectory(GRAPHS_DIR);
      targetDir = GRAPHS_DIR;
      scope = 'builtin';
      backupCreated = await createBackup(builtinPath, GRAPHS_DIR, rawName);
      targetPath = assertContainedWriteTarget(builtinPath, GRAPHS_DIR);
    } else {
      await ensureCustomDir();
      targetDir = CUSTOM_DIR;
      scope = 'custom';
      targetPath = assertContainedWriteTarget(customPath, CUSTOM_DIR);
    }

    assertContainedDirectory(targetDir);

    const now = new Date().toISOString();
    const graphPayload = {
      version: cleanGraph.version || '1.0',
      format: cleanGraph.format || 'svelte-flow',
      name: cleanGraph.name || rawName,
      description: cleanGraph.description || '',
      cognitiveMode: cleanGraph.cognitiveMode || null,
      scheduler: cleanGraph.scheduler || { ...DEFAULT_GRAPH_SCHEDULER },
      ...cleanGraph,
      last_modified: now,
    };

    await writeFileAtomically(targetPath, JSON.stringify(graphPayload, null, 2));
    clearGraphCache();

    audit({
      level: 'info',
      category: 'security',
      event: 'cognitive_graph_saved',
      actor: req.user.username.trim(),
      details: {
        name: rawName,
        scope,
        backupCreated,
        updatedAt: now,
      },
    });

    console.log(`[cognitive-graph] Saved ${rawName} to ${scope} (backup: ${backupCreated || 'none'})`);

    return successResponse({
      status: 'ok',
      name: rawName,
      scope,
      updatedAt: now,
      backupCreated,
    });
  } catch (error) {
    if (error instanceof GraphPathContainmentError) {
      return forbiddenResponse('Invalid graph path');
    }
    if (isProfileLockedError(error)) {
      return errorResponse((error as Error).message, 423);
    }
    console.error('[cognitive-graph] POST failed:', error);
    return errorResponse('Failed to save graph', 500);
  }
}
