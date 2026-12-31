/**
 * Live Code-Introspected Architecture & Multi-Repo Git Diff Handler
 *
 * Enriches the /architecture canvas with live registrations from code and
 * configuration (Agent Catalog, Trigger Manager, ExecutionEngine handlers,
 * cognitive graphs, API routes, model/voice presets, qualification gate lock)
 * plus working-tree and recent-commit diffs mapped directly onto components.
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AGENT_CATALOG_DEFINITIONS } from '../../agents/agent-catalog-definitions.js';
import type { SvelteFlowGraph } from '../../graph/cognitive-graph-schema.js';
import { findMissingExecutors } from '../../graph/graph-runtime.js';
import { ROOT } from '../../storage/paths.js';
import { errorResponse, successResponse, type UnifiedHandler, type UnifiedRequest, type UnifiedResponse } from '../types.js';

const MODULE_REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../..');
const ARCHITECTURE_MAP_REL = 'apps/site/src/components/architecture-map/architecture.json';
const QUALIFICATION_LOCK_REL = 'docs/technical/qualification-lock.json';
const QUALIFICATION_DIR_REL = 'tests/qualification';

export type ChangeStatus = 'modified' | 'added' | 'deleted' | 'renamed' | 'untracked';

export interface MappedFileChange {
  repo: 'metahuman' | 'ainekio';
  path: string;
  displayPath: string;
  status: ChangeStatus;
  additions: number;
  deletions: number;
  nodeIds: string[];
  groupIds: string[];
}

export interface ComponentChangeRollup {
  changedCount: number;
  modifiedCount: number;
  addedCount: number;
  deletedCount: number;
  untrackedCount: number;
  additions: number;
  deletions: number;
  files: MappedFileChange[];
}

export interface CommitLensEntry {
  key: string;
  repo: 'metahuman' | 'ainekio';
  sha: string;
  shortSha: string;
  timestamp: string;
  author: string;
  subject: string;
  files: MappedFileChange[];
  byNode: Record<string, ComponentChangeRollup>;
  byGroup: Record<string, ComponentChangeRollup>;
  unmappedFiles: MappedFileChange[];
}

export interface GateViolation {
  rule: string;
  target: string;
  message: string;
}

export interface LiveNodeFacts {
  summaryBadges: string[];
  items?: Array<{
    label: string;
    meta?: string;
    status?: 'ok' | 'warn' | 'error' | 'muted';
  }>;
}

export interface LiveArchitectureSnapshot {
  generatedAt: string;
  repos: {
    metahuman: { available: boolean; branch: string | null; head: string | null; dirtyCount: number };
    ainekio: { available: boolean; branch: string | null; head: string | null; dirtyCount: number };
  };
  workingTree: {
    totalChangedFiles: number;
    additions: number;
    deletions: number;
    files: MappedFileChange[];
    byNode: Record<string, ComponentChangeRollup>;
    byGroup: Record<string, ComponentChangeRollup>;
    unmappedFiles: MappedFileChange[];
  };
  commits: CommitLensEntry[];
  liveByNode: Record<string, LiveNodeFacts>;
  gate: {
    healthy: boolean;
    lockedQualificationFiles: number;
    lockModifiedInWorkingTree: boolean;
    violations: GateViolation[];
  };
}

interface RawArchitectureMap {
  groups: Array<{ id: string; title: string; parent: string | null; sourcePaths?: string[] }>;
  nodes: Array<{ id: string; title: string; group: string | null; sourcePaths?: string[] }>;
}

const SENSITIVE_OR_RUNTIME_PREFIXES = [
  '.agents/',
  '.astro/',
  '.cache/',
  '.claude/',
  '.codex/',
  '.gemini/',
  '.obsidian/',
  'apps/code-oss/',
  'apps/mobile/',
  'apps/site/build/',
  'apps/site/dist/',
  'apps/site/logs/',
  'backups/',
  'brain/journal/',
  'brain/state/',
  'build/',
  'coverage/',
  'data/user-data/',
  'dist/',
  'downloads/',
  'etc/.backups/',
  'logs/',
  'memory/',
  'metahuman-runs/',
  'models/',
  'node_modules/',
  'out/',
  'persona/',
  'tmp/',
  'vendor/',
  'venv/',
];

const BINARY_OR_SECRET_EXTENSIONS = [
  '.apk',
  '.db',
  '.enc',
  '.ggml',
  '.gguf',
  '.keystore',
  '.log',
  '.onnx',
  '.pem',
  '.pid',
  '.pt',
  '.pth',
  '.pyc',
  '.safetensors',
  '.sqlite',
  '.sqlite3',
  '.tar.gz',
  '.tsbuildinfo',
];

export function isSafeInspectableRepoPath(relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, '/').trim();
  if (!normalized || normalized.startsWith('/') || normalized.includes('\0')) return false;
  const parts = normalized.split('/');
  if (parts.some(segment => segment === '..' || segment === '.git')) return false;
  if (
    normalized === 'AGENTS.md'
    || normalized === 'CLAUDE.md'
    || normalized === 'GEMINI.md'
    || normalized === 'QWEN.md'
    || normalized === '.env'
    || normalized.startsWith('.env.')
    || normalized.includes('credentials')
    || normalized === 'audit-state.json'
    || normalized === 'report.json'
  ) {
    return false;
  }
  if (normalized.startsWith('profiles/') && normalized !== 'profiles/README.md') return false;
  if (SENSITIVE_OR_RUNTIME_PREFIXES.some(prefix => normalized.startsWith(prefix))) return false;
  if (normalized.includes('/__pycache__/') || normalized.includes('/node_modules/') || normalized.includes('/venv/')) return false;
  const lower = normalized.toLowerCase();
  if (BINARY_OR_SECRET_EXTENSIONS.some(ext => lower.endsWith(ext))) return false;
  return true;
}

function readJsonSafe<T>(filePath: string): T | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, 'utf8')) as T;
  } catch {
    return null;
  }
}

function loadArchitectureMap(rootDir: string): RawArchitectureMap {
  const candidate = path.join(rootDir, ARCHITECTURE_MAP_REL);
  const fallback = path.join(MODULE_REPO_ROOT, ARCHITECTURE_MAP_REL);
  return (
    readJsonSafe<RawArchitectureMap>(candidate)
    ?? readJsonSafe<RawArchitectureMap>(fallback)
    ?? { groups: [], nodes: [] }
  );
}

function ancestorGroupChain(groupId: string | null, groupById: Map<string, { parent: string | null }>): string[] {
  const chain: string[] = [];
  let current = groupId;
  const seen = new Set<string>();
  while (current && !seen.has(current)) {
    seen.add(current);
    chain.push(current);
    current = groupById.get(current)?.parent ?? null;
  }
  return chain;
}

function matchPathScore(targetPath: string, sourcePath: string): number {
  const cleanSource = sourcePath.replace(/\\/g, '/').trim();
  if (!cleanSource) return 0;
  if (targetPath === cleanSource) return cleanSource.length + 1000;
  const dirPrefix = cleanSource.endsWith('/') ? cleanSource : `${cleanSource}/`;
  if (targetPath.startsWith(dirPrefix)) return dirPrefix.length;
  return 0;
}

function mapFileToArchitecture(
  repo: 'metahuman' | 'ainekio',
  relPath: string,
  map: RawArchitectureMap,
  groupById: Map<string, { parent: string | null }>,
): { nodeIds: string[]; groupIds: string[]; displayPath: string } {
  const lookupPath = repo === 'ainekio' ? `../Ainekio/${relPath}` : relPath;
  let bestNodeScore = 0;
  let bestNodes: string[] = [];

  for (const node of map.nodes) {
    let nodeScore = 0;
    for (const sp of node.sourcePaths ?? []) {
      const score = matchPathScore(lookupPath, sp);
      if (score > nodeScore) nodeScore = score;
    }
    if (nodeScore > bestNodeScore) {
      bestNodeScore = nodeScore;
      bestNodes = [node.id];
    } else if (nodeScore > 0 && nodeScore === bestNodeScore) {
      bestNodes.push(node.id);
    }
  }

  const groupSet = new Set<string>();
  if (bestNodes.length > 0) {
    const nodeById = new Map(map.nodes.map(n => [n.id, n]));
    for (const nodeId of bestNodes) {
      const group = nodeById.get(nodeId)?.group ?? null;
      for (const ancestor of ancestorGroupChain(group, groupById)) groupSet.add(ancestor);
    }
  } else {
    let bestGroupScore = 0;
    let matchedGroups: string[] = [];
    for (const group of map.groups) {
      let score = 0;
      for (const sp of group.sourcePaths ?? []) {
        const candidateScore = matchPathScore(lookupPath, sp);
        if (candidateScore > score) score = candidateScore;
      }
      if (score > bestGroupScore) {
        bestGroupScore = score;
        matchedGroups = [group.id];
      } else if (score > 0 && score === bestGroupScore) {
        matchedGroups.push(group.id);
      }
    }
    for (const gid of matchedGroups) {
      for (const ancestor of ancestorGroupChain(gid, groupById)) groupSet.add(ancestor);
    }
  }

  return {
    nodeIds: bestNodes,
    groupIds: [...groupSet],
    displayPath: repo === 'ainekio' ? `../Ainekio/${relPath}` : relPath,
  };
}

function emptyRollup(): ComponentChangeRollup {
  return {
    changedCount: 0,
    modifiedCount: 0,
    addedCount: 0,
    deletedCount: 0,
    untrackedCount: 0,
    additions: 0,
    deletions: 0,
    files: [],
  };
}

function addFileToRollup(rollup: ComponentChangeRollup, file: MappedFileChange): void {
  rollup.changedCount += 1;
  if (file.status === 'modified' || file.status === 'renamed') rollup.modifiedCount += 1;
  else if (file.status === 'added') rollup.addedCount += 1;
  else if (file.status === 'deleted') rollup.deletedCount += 1;
  else if (file.status === 'untracked') rollup.untrackedCount += 1;
  rollup.additions += file.additions;
  rollup.deletions += file.deletions;
  rollup.files.push(file);
}

function buildRollups(files: MappedFileChange[]): {
  byNode: Record<string, ComponentChangeRollup>;
  byGroup: Record<string, ComponentChangeRollup>;
  unmappedFiles: MappedFileChange[];
} {
  const byNode: Record<string, ComponentChangeRollup> = {};
  const byGroup: Record<string, ComponentChangeRollup> = {};
  const unmappedFiles: MappedFileChange[] = [];

  for (const file of files) {
    if (file.nodeIds.length === 0 && file.groupIds.length === 0) {
      unmappedFiles.push(file);
      continue;
    }
    for (const nodeId of file.nodeIds) {
      byNode[nodeId] ??= emptyRollup();
      addFileToRollup(byNode[nodeId], file);
    }
    for (const groupId of file.groupIds) {
      byGroup[groupId] ??= emptyRollup();
      addFileToRollup(byGroup[groupId], file);
    }
  }

  return { byNode, byGroup, unmappedFiles };
}

function statusFromPorcelain(xy: string): ChangeStatus {
  if (xy === '??') return 'untracked';
  if (xy.includes('D')) return 'deleted';
  if (xy.includes('A')) return 'added';
  if (xy.includes('R')) return 'renamed';
  return 'modified';
}

function statusFromNameStatus(code: string): ChangeStatus {
  if (code.startsWith('D')) return 'deleted';
  if (code.startsWith('A')) return 'added';
  if (code.startsWith('R')) return 'renamed';
  return 'modified';
}

function inspectGitRepo(
  repo: 'metahuman' | 'ainekio',
  repoDir: string,
  map: RawArchitectureMap,
  groupById: Map<string, { parent: string | null }>,
): {
  available: boolean;
  branch: string | null;
  head: string | null;
  workingFiles: MappedFileChange[];
  commits: CommitLensEntry[];
  rawDirtyPaths: Set<string>;
} {
  if (!fs.existsSync(path.join(repoDir, '.git'))) {
    return { available: false, branch: null, head: null, workingFiles: [], commits: [], rawDirtyPaths: new Set() };
  }

  let branch: string | null = null;
  let head: string | null = null;
  try {
    branch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim();
    head = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim();
  } catch {
    // Ignore detached/unborn HEAD errors.
  }

  const numstatByPath = new Map<string, { additions: number; deletions: number }>();
  try {
    const numstat = execFileSync('git', ['diff', '--numstat', 'HEAD'], {
      cwd: repoDir,
      encoding: 'utf8',
      maxBuffer: 8 * 1024 * 1024,
    });
    for (const line of numstat.split('\n')) {
      if (!line.trim()) continue;
      const [addStr, delStr, ...rest] = line.split('\t');
      const filePath = rest.join('\t').trim();
      if (!filePath) continue;
      numstatByPath.set(filePath, {
        additions: Number.isFinite(Number(addStr)) ? Number(addStr) : 0,
        deletions: Number.isFinite(Number(delStr)) ? Number(delStr) : 0,
      });
    }
  } catch {
    // Ignore numstat errors on empty repos.
  }

  const workingFiles: MappedFileChange[] = [];
  const rawDirtyPaths = new Set<string>();
  try {
    const rawStatus = execFileSync('git', ['status', '--porcelain=v1', '-z', '-uall'], {
      cwd: repoDir,
      encoding: 'utf8',
      maxBuffer: 8 * 1024 * 1024,
    });
    const parts = rawStatus.split('\0');
    for (let index = 0; index < parts.length; index += 1) {
      const entry = parts[index];
      if (!entry || entry.length < 4) continue;
      const xy = entry.slice(0, 2);
      const relPath = entry.slice(3);
      if (xy[0] === 'R' || xy[0] === 'C') index += 1;
      rawDirtyPaths.add(relPath);
      if (!isSafeInspectableRepoPath(relPath)) continue;
      const mapped = mapFileToArchitecture(repo, relPath, map, groupById);
      const stats = numstatByPath.get(relPath) ?? { additions: 0, deletions: 0 };
      workingFiles.push({
        repo,
        path: relPath,
        displayPath: mapped.displayPath,
        status: statusFromPorcelain(xy),
        additions: stats.additions,
        deletions: stats.deletions,
        nodeIds: mapped.nodeIds,
        groupIds: mapped.groupIds,
      });
    }
  } catch {
    // Ignore status errors.
  }

  const commits: CommitLensEntry[] = [];
  try {
    const rawLog = execFileSync(
      'git',
      ['log', '-n', '8', '--date=iso-strict', '--pretty=format:__MH_COMMIT__%H\t%h\t%ad\t%an\t%s', '--name-status'],
      { cwd: repoDir, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 },
    );
    const blocks = rawLog.split('__MH_COMMIT__').filter(Boolean);
    for (const block of blocks) {
      const lines = block.split('\n').filter(Boolean);
      if (lines.length === 0) continue;
      const [sha, shortSha, timestamp, author, ...subjectParts] = lines[0].split('\t');
      const subject = subjectParts.join('\t').trim();
      const files: MappedFileChange[] = [];
      for (const fileLine of lines.slice(1)) {
        const cols = fileLine.split('\t');
        if (cols.length < 2) continue;
        const code = cols[0].trim();
        const relPath = (code.startsWith('R') || code.startsWith('C') ? cols[2] : cols[1])?.trim();
        if (!relPath || !isSafeInspectableRepoPath(relPath)) continue;
        const mapped = mapFileToArchitecture(repo, relPath, map, groupById);
        files.push({
          repo,
          path: relPath,
          displayPath: mapped.displayPath,
          status: statusFromNameStatus(code),
          additions: 0,
          deletions: 0,
          nodeIds: mapped.nodeIds,
          groupIds: mapped.groupIds,
        });
      }
      const rollups = buildRollups(files);
      commits.push({
        key: `${repo}:${shortSha}`,
        repo,
        sha,
        shortSha,
        timestamp,
        author,
        subject,
        files,
        ...rollups,
      });
    }
  } catch {
    // Ignore git log errors.
  }

  return { available: true, branch, head, workingFiles, commits, rawDirtyPaths };
}

function parseLlamaModelsIni(): Record<string, { ctxSize?: string; parallel?: string; gpuLayers?: string }> {
  const result: Record<string, { ctxSize?: string; parallel?: string; gpuLayers?: string }> = {};
  try {
    const iniPath = path.join(os.homedir(), '.config', 'llama.cpp', 'models.ini');
    if (!fs.existsSync(iniPath)) return result;
    const raw = fs.readFileSync(iniPath, 'utf8');
    let section = '';
    for (const rawLine of raw.split('\n')) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#') || line.startsWith(';')) continue;
      const secMatch = line.match(/^\[([^\]]+)\]$/);
      if (secMatch) {
        section = secMatch[1].trim();
        result[section] ??= {};
        continue;
      }
      if (!section) continue;
      const eq = line.indexOf('=');
      if (eq === -1) continue;
      const key = line.slice(0, eq).trim();
      const value = line.slice(eq + 1).trim();
      if (key === 'ctx-size') result[section].ctxSize = value;
      else if (key === 'parallel') result[section].parallel = value;
      else if (key === 'n-gpu-layers' || key === 'gpu-layers') result[section].gpuLayers = value;
    }
  } catch {
    // Host preset inspection is best-effort.
  }
  return result;
}

function extractRegisteredRoutes(rootDir: string): Array<{ method: string; pattern: string }> {
  const routerFile = path.join(rootDir, 'packages/core/src/api/router.ts');
  const fallbackFile = path.join(MODULE_REPO_ROOT, 'packages/core/src/api/router.ts');
  const target = fs.existsSync(routerFile) ? routerFile : fallbackFile;
  const results: Array<{ method: string; pattern: string }> = [];
  try {
    const content = fs.readFileSync(target, 'utf8');
    for (const rawLine of content.split('\n')) {
      const line = rawLine.trim();
      if (!line.startsWith('{ method:')) continue;
      const methodMatch = line.match(/method:\s*('[^']+'|\[[^\]]+\])/);
      const patternMatch = line.match(/pattern:\s*('[^']+'|\/[^,}]+\/)/);
      if (methodMatch && patternMatch) {
        results.push({
          method: methodMatch[1].replace(/'/g, ''),
          pattern: patternMatch[1].replace(/^'|'$/g, ''),
        });
      }
    }
  } catch {
    // Best-effort static route extraction without circular router import.
  }
  return results;
}

function extractExecutionHandlers(rootDir: string): string[] {
  const handlers = new Set<string>();
  const handlerSourceRelPaths = [
    'packages/core/src/queue/execution-engine.ts',
    'packages/core/src/coordinator/register-domain-handlers.ts',
    'packages/core/src/environment-interface/work-handlers.ts',
    'packages/core/src/nodes/environment/work-handlers.ts',
  ];
  for (const relPath of handlerSourceRelPaths) {
    const candidate = path.join(rootDir, relPath);
    const fallback = path.join(MODULE_REPO_ROOT, relPath);
    const target = fs.existsSync(candidate) ? candidate : fallback;
    try {
      const content = fs.readFileSync(target, 'utf8');
      for (const match of content.matchAll(/(?:this\.registerHandler|registerDefaultWorkHandler)\(\s*['"]([^'"]+)['"]/g)) {
        handlers.add(match[1]);
      }
      for (const match of content.matchAll(/'(workflow\.robot-[^']+)'/g)) {
        handlers.add(match[1]);
      }
    } catch {
      // Ignore missing source in isolated environments.
    }
  }
  for (const def of Object.values(AGENT_CATALOG_DEFINITIONS)) {
    if (def.lifecycle === 'scheduled-work' && (!def.handler || def.handler.startsWith('agent.'))) {
      handlers.add(def.handler ?? `agent.${def.id}`);
    }
  }
  return [...handlers].sort();
}

export function evaluateArchitectureGate(options?: { rootDir?: string; ainekioDir?: string }): {
  healthy: boolean;
  lockedQualificationFiles: number;
  lockModifiedInWorkingTree: boolean;
  violations: GateViolation[];
} {
  const rootDir = options?.rootDir ?? ROOT;
  const ainekioDir = options?.ainekioDir ?? path.resolve(rootDir, '../Ainekio');
  const ainekioPresent = fs.existsSync(ainekioDir);
  const violations: GateViolation[] = [];
  const map = loadArchitectureMap(rootDir);

  // 1. Every sourcePath in architecture.json must exist on disk.
  for (const item of [...map.groups, ...map.nodes]) {
    for (const sp of item.sourcePaths ?? []) {
      if (sp.startsWith('../Ainekio/')) {
        if (!ainekioPresent) continue;
        const target = path.join(ainekioDir, sp.slice('../Ainekio/'.length));
        if (!fs.existsSync(target)) {
          violations.push({
            rule: 'architecture-map-stale-path',
            target: `${item.id}:${sp}`,
            message: `Architecture map node/group ${item.id} references missing Ainekio path ${sp}`,
          });
        }
      } else {
        const target = path.join(rootDir, sp);
        if (!fs.existsSync(target)) {
          violations.push({
            rule: 'architecture-map-stale-path',
            target: `${item.id}:${sp}`,
            message: `Architecture map node/group ${item.id} references missing path ${sp}`,
          });
        }
      }
    }
  }

  // 2. Every maintained brain/agents/<dir> and brain/services/<file>.ts must be mapped to a specific AGENTS node.
  const agentNodes = map.nodes.filter(node => node.group === 'AGENTS' && node.id !== 'BRAIN');
  const agentNodePaths = agentNodes.flatMap(node => node.sourcePaths ?? []);
  const agentsDir = path.join(rootDir, 'brain/agents');
  if (fs.existsSync(agentsDir)) {
    for (const entry of fs.readdirSync(agentsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const rel = `brain/agents/${entry.name}/`;
      const mapped = agentNodePaths.some(sp => sp === rel || rel.startsWith(sp.endsWith('/') ? sp : `${sp}/`) || sp.startsWith(rel));
      if (!mapped) {
        violations.push({
          rule: 'architecture-map-unmapped-agent',
          target: rel,
          message: `Agent directory ${rel} is not assigned to any specific component in architecture.json`,
        });
      }
    }
  }

  const servicesDir = path.join(rootDir, 'brain/services');
  if (fs.existsSync(servicesDir)) {
    for (const entry of fs.readdirSync(servicesDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.ts') || entry.name.endsWith('.spec.ts')) continue;
      const rel = `brain/services/${entry.name}`;
      const mapped = agentNodePaths.some(sp => sp === rel || (sp !== 'brain/services/' && rel.startsWith(sp)));
      if (!mapped) {
        violations.push({
          rule: 'architecture-map-unmapped-agent',
          target: rel,
          message: `Service entrypoint ${rel} is not assigned to any specific component in architecture.json`,
        });
      }
    }
  }

  // 3. Enforce core autonomy trigger invariants in etc/agents.json.
  const agentsConfig = readJsonSafe<{
    agents?: Record<string, { type?: string; enabled?: boolean; allowedModes?: string[]; runOnBoot?: unknown; autoRestart?: unknown }>;
  }>(path.join(rootDir, 'etc/agents.json'));
  if (agentsConfig?.agents) {
    const desire = agentsConfig.agents['desire-agent'];
    if (desire) {
      if (desire.type !== 'manual') {
        violations.push({
          rule: 'autonomy-schedule-violation',
          target: 'etc/agents.json#desire-agent',
          message: `desire-agent must remain type="manual" (found "${String(desire.type)}")`,
        });
      }
      if (Array.isArray(desire.allowedModes) && desire.allowedModes.includes('reactive')) {
        violations.push({
          rule: 'autonomy-schedule-violation',
          target: 'etc/agents.json#desire-agent.allowedModes',
          message: 'desire-agent must not execute in reactive mode',
        });
      }
    }
    for (const [agentId, cfg] of Object.entries(agentsConfig.agents)) {
      const catalogDef = AGENT_CATALOG_DEFINITIONS[agentId];
      if (catalogDef?.parentIds?.includes('robot-operator') && cfg.type === 'interval') {
        violations.push({
          rule: 'autonomy-schedule-violation',
          target: `etc/agents.json#${agentId}`,
          message: `Robot-operator stimulus "${agentId}" must not use a hardcoded Trigger Manager interval`,
        });
      }
    }
  }

  // 4. Verify locked qualification suite hashes against docs/technical/qualification-lock.json.
  let lockedQualificationFiles = 0;
  let lockModifiedInWorkingTree = false;
  const lockPath = path.join(rootDir, QUALIFICATION_LOCK_REL);
  const qualDir = path.join(rootDir, QUALIFICATION_DIR_REL);
  const lockData = readJsonSafe<{ version: number; files: Record<string, string> }>(lockPath);

  if (fs.existsSync(path.join(rootDir, '.git'))) {
    try {
      const lockDiff = execFileSync('git', ['status', '--porcelain=v1', '--', QUALIFICATION_LOCK_REL], {
        cwd: rootDir,
        encoding: 'utf8',
      }).trim();
      lockModifiedInWorkingTree = lockDiff.length > 0;
    } catch {
      lockModifiedInWorkingTree = false;
    }
  }

  if (!lockData || lockData.version !== 1 || typeof lockData.files !== 'object') {
    violations.push({
      rule: 'locked-qualification-tampered',
      target: QUALIFICATION_LOCK_REL,
      message: `Missing or invalid qualification lock manifest at ${QUALIFICATION_LOCK_REL}`,
    });
  } else {
    const expectedEntries = Object.entries(lockData.files);
    lockedQualificationFiles = expectedEntries.length;
    for (const [relFile, expectedSha] of expectedEntries) {
      const absFile = path.join(rootDir, relFile);
      if (!fs.existsSync(absFile)) {
        violations.push({
          rule: 'locked-qualification-tampered',
          target: relFile,
          message: `Locked qualification file ${relFile} was deleted`,
        });
        continue;
      }
      const actualSha = createHash('sha256').update(fs.readFileSync(absFile)).digest('hex');
      if (actualSha !== expectedSha) {
        violations.push({
          rule: 'locked-qualification-tampered',
          target: relFile,
          message: `Locked qualification file ${relFile} was modified without owner relock (pnpm qualification:relock)`,
        });
      }
    }
    if (fs.existsSync(qualDir)) {
      for (const entry of fs.readdirSync(qualDir, { withFileTypes: true })) {
        if (!entry.isFile() || !/\.(spec|test)\.(ts|mts)$/.test(entry.name)) continue;
        const relFile = `${QUALIFICATION_DIR_REL}/${entry.name}`;
        if (!(relFile in lockData.files)) {
          violations.push({
            rule: 'locked-qualification-tampered',
            target: relFile,
            message: `Unlocked qualification file ${relFile} is not recorded in ${QUALIFICATION_LOCK_REL}`,
          });
        }
      }
    }
  }

  return {
    healthy: violations.length === 0,
    lockedQualificationFiles,
    lockModifiedInWorkingTree,
    violations,
  };
}

export function buildLiveArchitectureSnapshot(options?: {
  rootDir?: string;
  ainekioDir?: string;
}): LiveArchitectureSnapshot {
  const rootDir = options?.rootDir ?? ROOT;
  const ainekioDir = options?.ainekioDir ?? path.resolve(rootDir, '../Ainekio');
  const map = loadArchitectureMap(rootDir);
  const groupById = new Map(map.groups.map(group => [group.id, { parent: group.parent }]));

  const mhGit = inspectGitRepo('metahuman', rootDir, map, groupById);
  const akGit = inspectGitRepo('ainekio', ainekioDir, map, groupById);

  const allWorkingFiles = [...mhGit.workingFiles, ...akGit.workingFiles];
  const workingRollups = buildRollups(allWorkingFiles);
  const commits = [...mhGit.commits, ...akGit.commits].sort((a, b) => b.timestamp.localeCompare(a.timestamp));

  // Build live introspected code/config facts per node.
  const liveByNode: Record<string, LiveNodeFacts> = {};

  // API routes
  const routes = extractRegisteredRoutes(rootDir);
  liveByNode.CORE = {
    summaryBadges: [`${routes.length} registered API routes`],
    items: routes.slice(0, 18).map(r => ({
      label: `${r.method} ${r.pattern}`,
      status: 'ok',
    })),
  };

  // ExecutionEngine handlers & queue config
  const handlers = extractExecutionHandlers(rootDir);
  const queueCfg = readJsonSafe<Record<string, unknown>>(path.join(rootDir, 'etc/queue.json'));
  liveByNode.TASKS = {
    summaryBadges: [
      `${handlers.length} registered handlers`,
      ...(queueCfg && typeof queueCfg.maxConcurrent === 'number' ? [`maxConcurrent=${queueCfg.maxConcurrent}`] : []),
    ],
    items: handlers.map(id => ({
      label: id,
      meta: id.startsWith('agent.') ? 'subprocess worker' : 'in-process handler',
      status: 'ok',
    })),
  };

  // Cognitive graphs live scan
  const graphsDir = path.join(rootDir, 'etc/cognitive-graphs');
  const allGraphs: Array<{ file: string; nodes: number; edges: number; mode: string; missing: number }> = [];
  if (fs.existsSync(graphsDir)) {
    for (const entry of fs.readdirSync(graphsDir).filter(f => f.endsWith('.json')).sort()) {
      const parsed = readJsonSafe<SvelteFlowGraph & { cognitiveMode?: string }>(path.join(graphsDir, entry));
      if (!parsed || !Array.isArray(parsed.nodes)) {
        allGraphs.push({ file: entry, nodes: 0, edges: 0, mode: 'invalid', missing: 1 });
        continue;
      }
      const missing = findMissingExecutors(parsed).length;
      allGraphs.push({
        file: entry,
        nodes: parsed.nodes.length,
        edges: Array.isArray(parsed.edges) ? parsed.edges.length : 0,
        mode: parsed.cognitiveMode || 'any',
        missing,
      });
    }
  }
  const brokenGraphCount = allGraphs.filter(g => g.missing > 0).length;
  liveByNode.WORKFLOWS = {
    summaryBadges: [
      `${allGraphs.length} graphs on disk`,
      brokenGraphCount > 0 ? `${brokenGraphCount} broken` : '0 missing executors',
    ],
    items: allGraphs.map(g => ({
      label: g.file,
      meta: `${g.nodes} nodes · ${g.edges} edges · mode=${g.mode}${g.missing ? ` · ${g.missing} missing!` : ''}`,
      status: g.missing > 0 ? 'error' : 'ok',
    })),
  };

  const robotGraphs = allGraphs.filter(g => g.file.startsWith('robot-') || g.file.startsWith('environment') || g.file.startsWith('boredom'));
  liveByNode.ROBOTWORKFLOWS = {
    summaryBadges: [`${robotGraphs.length} robot/env graphs`],
    items: robotGraphs.map(g => ({
      label: g.file,
      meta: `${g.nodes} nodes · ${g.edges} edges`,
      status: g.missing > 0 ? 'error' : 'ok',
    })),
  };

  // Agents, triggers, services, and Active Operator
  const agentsJson = readJsonSafe<{
    agents?: Record<string, { type?: string; enabled?: boolean; intervalSeconds?: number; eventPattern?: string; allowedModes?: string[]; handler?: string }>;
  }>(path.join(rootDir, 'etc/agents.json'))?.agents ?? {};
  const servicesJson = readJsonSafe<{
    services?: Record<string, { startOnSystemBoot?: boolean; autoRestart?: boolean; maxRestarts?: number }>;
  }>(path.join(rootDir, 'etc/services.json'))?.services ?? {};
  const templateActiveOpJson = readJsonSafe<{
    autonomyMode?: string;
    semiAssessmentMinutes?: number;
    enabled?: boolean;
    loopIntervalMs?: number;
  }>(path.join(rootDir, 'etc/active-operator.json'));
  const runtimeActiveOpJson = readJsonSafe<{
    autonomyMode?: string;
    semiAssessmentMinutes?: number;
    modeUpdatedAt?: string;
    enabled?: boolean;
    loopIntervalMs?: number;
  }>(path.join(rootDir, 'logs/run/active-operator-config.json'));
  const activeOpJson = templateActiveOpJson || runtimeActiveOpJson
    ? { ...templateActiveOpJson, ...runtimeActiveOpJson }
    : null;

  const catalogEntries = Object.values(AGENT_CATALOG_DEFINITIONS);
  const triggerEntries = Object.entries(agentsJson);
  const intervalCount = triggerEntries.filter(([, c]) => c.type === 'interval' && c.enabled !== false).length;
  const manualCount = triggerEntries.filter(([, c]) => c.type === 'manual').length;
  const eventCount = triggerEntries.filter(([, c]) => c.type === 'event').length;

  liveByNode.AGENTCONTROL = {
    summaryBadges: [`${catalogEntries.length} catalog defs`, `${triggerEntries.length} configured triggers`],
    items: catalogEntries.map(def => ({
      label: def.id,
      meta: `${def.lifecycle} · owner=${def.internalOwner ?? def.parentIds?.join(',') ?? 'coordinator'}`,
      status: 'ok',
    })),
  };

  liveByNode.TRIGGERS = {
    summaryBadges: [`${intervalCount} active timers`, `${eventCount} event`, `${manualCount} manual`],
    items: triggerEntries.map(([id, cfg]) => ({
      label: id,
      meta: [
        cfg.type ?? 'unknown',
        cfg.type === 'interval' && cfg.intervalSeconds ? `${cfg.intervalSeconds}s` : '',
        cfg.enabled === false ? 'disabled' : 'enabled',
        Array.isArray(cfg.allowedModes) ? `modes=[${cfg.allowedModes.join(',')}]` : '',
      ].filter(Boolean).join(' · '),
      status: cfg.enabled === false ? 'muted' : 'ok',
    })),
  };

  liveByNode.AGENTSERVICE = {
    summaryBadges: [`${Object.keys(servicesJson).length} persistent services`],
    items: Object.entries(servicesJson).map(([id, svc]) => ({
      label: id,
      meta: `boot=${svc.startOnSystemBoot !== false} · autoRestart=${svc.autoRestart !== false}`,
      status: svc.startOnSystemBoot !== false ? 'ok' : 'muted',
    })),
  };

  if (activeOpJson) {
    liveByNode.OPERATORAGENT = {
      summaryBadges: [
        `mode=${activeOpJson.autonomyMode ?? 'unknown'}`,
        activeOpJson.enabled === false ? 'disabled' : 'enabled',
        ...(activeOpJson.semiAssessmentMinutes ? [`semi=${activeOpJson.semiAssessmentMinutes}m`] : []),
        ...(activeOpJson.loopIntervalMs ? [`loop=${Math.round(activeOpJson.loopIntervalMs / 1000)}s`] : []),
      ],
      items: [
        {
          label: runtimeActiveOpJson ? 'logs/run/active-operator-config.json' : 'etc/active-operator.json',
          meta: `autonomyMode=${activeOpJson.autonomyMode ?? 'unknown'} · enabled=${activeOpJson.enabled !== false}`,
          status: 'ok',
        },
      ],
    };
  }

  for (const node of map.nodes.filter(n => n.group === 'AGENTS')) {
    if (liveByNode[node.id]) continue;
    const ownedAgentDirs = (node.sourcePaths ?? [])
      .filter(sp => sp.startsWith('brain/agents/') && sp !== 'brain/agents/')
      .map(sp => sp.replace(/^brain\/agents\/|\/$/g, ''));
    if (ownedAgentDirs.length === 0) continue;
    const items = ownedAgentDirs.map(dirName => {
      const def = Object.values(AGENT_CATALOG_DEFINITIONS).find(
        d => d.id === dirName || d.sourceId === dirName || d.servicePath?.includes(`agents/${dirName}/`) || d.handler === `agent.${dirName}`,
      );
      const cfgKey = def?.id ?? dirName;
      const cfg = agentsJson[cfgKey];
      const svc = servicesJson[cfgKey];
      const hasFiles = ['core.ts', 'cli.ts', 'index.ts'].every(f =>
        fs.existsSync(path.join(rootDir, 'brain/agents', dirName, f)),
      );
      const metaParts = [
        svc ? `service(boot=${svc.startOnSystemBoot !== false})` : cfg ? `trigger=${cfg.type}` : 'internal worker',
        cfg?.intervalSeconds && cfg.type === 'interval' ? `${cfg.intervalSeconds}s` : '',
        Array.isArray(cfg?.allowedModes) ? `modes=[${cfg.allowedModes.join(',')}]` : '',
        hasFiles ? 'entrypoints=ok' : 'missing-entrypoint!',
      ].filter(Boolean);
      return {
        label: cfgKey,
        meta: metaParts.join(' · '),
        status: (hasFiles ? 'ok' : 'error') as 'ok' | 'error',
      };
    });
    liveByNode[node.id] = {
      summaryBadges: [`${ownedAgentDirs.length} agent${ownedAgentDirs.length === 1 ? '' : 's'}`],
      items,
    };
  }

  // Model & Voice presets
  const modelsJson = readJsonSafe<{ defaults?: Record<string, string> }>(path.join(rootDir, 'etc/models.json'));
  const backendJson = readJsonSafe<{ activeBackend?: string }>(path.join(rootDir, 'etc/llm-backend.json'));
  const voiceJson = readJsonSafe<{
    kokoro?: { device?: string; port?: number };
    whisper?: { device?: string; port?: number; model?: string };
  }>(path.join(rootDir, 'etc/voice-servers.json'));
  const llamaIni = parseLlamaModelsIni();

  if (modelsJson?.defaults || backendJson) {
    const defaults = Object.entries(modelsJson?.defaults ?? {});
    liveByNode.ROUTER = {
      summaryBadges: [
        `backend=${backendJson?.activeBackend ?? 'unknown'}`,
        `${defaults.length} role defaults`,
      ],
      items: defaults.map(([role, modelId]) => ({
        label: role,
        meta: String(modelId),
        status: 'ok',
      })),
    };
  }

  const llamaSections = Object.entries(llamaIni).filter(([sec]) => sec !== '*');
  if (llamaSections.length > 0) {
    liveByNode.API = {
      summaryBadges: [`${llamaSections.length} models.ini presets`],
      items: llamaSections.map(([sec, opts]) => ({
        label: sec,
        meta: `ctx=${opts.ctxSize ?? 'default'} · parallel=${opts.parallel ?? 'default'} · gpu-layers=${opts.gpuLayers ?? 'auto'}`,
        status: opts.ctxSize === '0' ? 'warn' : 'ok',
      })),
    };
  }

  const presetNodeMap: Array<[string, string]> = [
    ['QWEN9', 'qwen3.5:9b'],
    ['ENV08', 'environment-0.8b-base'],
    ['ENV2', 'environment-2b-base'],
    ['FMODEL', 'freestyle-qwen'],
    ['EMBED', 'qwen3-embedding-0.6b'],
    ['NOMIC', 'nomic-embed-text-v1.5'],
  ];
  for (const [nodeId, alias] of presetNodeMap) {
    const preset = llamaIni[alias];
    if (!preset) continue;
    liveByNode[nodeId] = {
      summaryBadges: [
        `ctx=${preset.ctxSize ?? 'auto'}`,
        `parallel=${preset.parallel ?? '1'}`,
      ],
      items: [{
        label: `[${alias}] in models.ini`,
        meta: `ctx-size=${preset.ctxSize ?? 'unset'} · parallel=${preset.parallel ?? 'unset'} · gpu-layers=${preset.gpuLayers ?? 'auto'}`,
        status: preset.ctxSize === '0' ? 'warn' : 'ok',
      }],
    };
  }

  if (voiceJson?.kokoro) {
    liveByNode.KOKORO = {
      summaryBadges: [`device=${voiceJson.kokoro.device ?? 'auto'}`, `port=${voiceJson.kokoro.port ?? 9882}`],
      items: [{
        label: 'etc/voice-servers.json#kokoro',
        meta: `device=${voiceJson.kokoro.device ?? 'auto'} · port=${voiceJson.kokoro.port ?? 9882}`,
        status: 'ok',
      }],
    };
  }
  if (voiceJson?.whisper) {
    liveByNode.WHISPER = {
      summaryBadges: [`device=${voiceJson.whisper.device ?? 'auto'}`, `port=${voiceJson.whisper.port ?? 9883}`],
      items: [{
        label: 'etc/voice-servers.json#whisper',
        meta: `device=${voiceJson.whisper.device ?? 'auto'} · model=${voiceJson.whisper.model ?? 'default'}`,
        status: 'ok',
      }],
    };
  }

  const gate = evaluateArchitectureGate({ rootDir, ainekioDir });

  return {
    generatedAt: new Date().toISOString(),
    repos: {
      metahuman: {
        available: mhGit.available,
        branch: mhGit.branch,
        head: mhGit.head,
        dirtyCount: mhGit.workingFiles.length,
      },
      ainekio: {
        available: akGit.available,
        branch: akGit.branch,
        head: akGit.head,
        dirtyCount: akGit.workingFiles.length,
      },
    },
    workingTree: {
      totalChangedFiles: allWorkingFiles.length,
      additions: allWorkingFiles.reduce((sum, f) => sum + f.additions, 0),
      deletions: allWorkingFiles.reduce((sum, f) => sum + f.deletions, 0),
      files: allWorkingFiles,
      ...workingRollups,
    },
    commits,
    liveByNode,
    gate,
  };
}

export const handleGetArchitectureLive: UnifiedHandler = async function handleGetArchitectureLive(): Promise<UnifiedResponse> {
  return successResponse(buildLiveArchitectureSnapshot());
};

export const handleGetArchitectureDiff: UnifiedHandler = async function handleGetArchitectureDiff(
  req: UnifiedRequest,
): Promise<UnifiedResponse> {
  const repoParam = req.query?.repo === 'ainekio' ? 'ainekio' : 'metahuman';
  const relPath = (req.query?.path ?? '').trim();
  const commit = (req.query?.commit ?? 'working').trim();

  if (!relPath || !isSafeInspectableRepoPath(relPath)) {
    return errorResponse('Requested file path is outside the inspectable source boundary', 400);
  }
  if (commit !== 'working' && !/^[0-9a-f]{7,40}$/i.test(commit)) {
    return errorResponse('Invalid commit selector', 400);
  }

  const repoDir = repoParam === 'ainekio' ? path.resolve(ROOT, '../Ainekio') : ROOT;
  if (!fs.existsSync(path.join(repoDir, '.git'))) {
    return errorResponse(`Repository ${repoParam} is not available`, 404);
  }

  try {
    let rawDiff = '';
    if (commit === 'working') {
      rawDiff = execFileSync('git', ['diff', 'HEAD', '--', relPath], {
        cwd: repoDir,
        encoding: 'utf8',
        maxBuffer: 2 * 1024 * 1024,
      });
      if (!rawDiff.trim()) {
        const absFile = path.join(repoDir, relPath);
        if (fs.existsSync(absFile) && fs.statSync(absFile).isFile()) {
          const content = fs.readFileSync(absFile, 'utf8').slice(0, 24_000);
          rawDiff = content
            .split('\n')
            .slice(0, 300)
            .map(line => `+${line}`)
            .join('\n');
        }
      }
    } else {
      rawDiff = execFileSync('git', ['show', '--format=medium', commit, '--', relPath], {
        cwd: repoDir,
        encoding: 'utf8',
        maxBuffer: 2 * 1024 * 1024,
      });
    }

    const lines = rawDiff.split('\n');
    const maxLines = 350;
    const truncated = lines.length > maxLines;
    return successResponse({
      repo: repoParam,
      path: relPath,
      commit,
      truncated,
      totalLines: lines.length,
      diff: lines.slice(0, maxLines).join('\n'),
    });
  } catch (error) {
    return errorResponse((error as Error).message || 'Failed to read git diff', 500);
  }
};
