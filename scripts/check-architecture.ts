#!/usr/bin/env tsx
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import {
  isMaintainedSourcePath,
  loadMaintainedSourcePolicy,
  MAINTAINED_SURFACE_DOCUMENT,
  type MaintainedSourcePolicy,
} from './maintained-source-policy.js';
import { checkCorePublicSurface } from './core-public-surface.js';

export type Violation = {
  id: string;
  rule: string;
  file: string;
  message: string;
};

export const CANONICAL_ARCHITECTURE_DOCS = [
  'AGENTS.md',
  'docs/robot/ROBOT_BIBLE.md',
  'docs/robot/COMPANION_BEHAVIOR.md',
  'docs/robot/BODY_CAPABILITIES.md',
  'docs/robot/SYSTEM_ARCHITECTURE.md',
  'docs/robot/QUALIFICATION.md',
  'docs/technical/MAINTAINED_SURFACE.md',
  'etc/cognitive-graphs/README.md',
] as const;

type Baseline = {
  version: 1;
  generatedAt: string;
  violations: Violation[];
};

type Options = {
  baselinePath: string;
  updateBaseline: boolean;
  strict: boolean;
  failOnStaleBaseline: boolean;
};

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT = findRepoRoot();
const DEFAULT_BASELINE_PATH = path.join(ROOT, 'docs/technical/architecture-guardrail-baseline.json');

function findRepoRoot(): string {
  try {
    return execFileSync('git', ['rev-parse', '--show-toplevel'], {
      cwd: process.cwd(),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return path.resolve(SCRIPT_DIR, '..');
  }
}

function usage(): never {
  console.log(`Usage: check-architecture [--baseline <path>] [--update-baseline] [--strict] [--fail-on-stale-baseline]

Options:
  --baseline <path>       Baseline JSON path. Defaults to docs/technical/architecture-guardrail-baseline.json.
  --update-baseline       Write the current violations to the baseline and exit.
  --strict                Fail if any current violations exist, even when baselined.
  --fail-on-stale-baseline
                           Fail when the baseline still contains resolved violations.
  --help                  Show this help.
`);
  process.exit(0);
}

function parseArgs(argv: string[]): Options {
  const options: Options = {
    baselinePath: DEFAULT_BASELINE_PATH,
    updateBaseline: false,
    strict: false,
    failOnStaleBaseline: false,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--help' || arg === '-h') usage();
    if (arg === '--update-baseline') {
      options.updateBaseline = true;
      continue;
    }
    if (arg === '--strict') {
      options.strict = true;
      continue;
    }
    if (arg === '--fail-on-stale-baseline') {
      options.failOnStaleBaseline = true;
      continue;
    }
    if (arg === '--baseline') {
      const value = argv[index + 1];
      if (!value) fail('Missing value for --baseline');
      options.baselinePath = resolveRepoPath(value);
      index += 1;
      continue;
    }
    if (arg.startsWith('--baseline=')) {
      options.baselinePath = resolveRepoPath(arg.slice('--baseline='.length));
      continue;
    }
    fail(`Unknown argument: ${arg}`);
  }

  return options;
}

function resolveRepoPath(value: string): string {
  return path.isAbsolute(value) ? value : path.join(ROOT, value);
}

function repoRelative(file: string): string {
  const relative = path.relative(ROOT, file);
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) return file;
  return relative.split(path.sep).join('/');
}

function gitLsFiles(): string[] {
  return execFileSync('git', ['ls-files', '-z'], { cwd: ROOT, encoding: 'utf8' })
    .split('\0')
    .filter(Boolean);
}

function readText(file: string): string | null {
  const fullPath = path.join(ROOT, file);
  if (!existsSync(fullPath)) return null;
  return readFileSync(fullPath, 'utf8');
}

function isSource(file: string): boolean {
  return /\.(ts|tsx|js|jsx|mjs|svelte|astro)$/.test(file);
}

function fail(message: string): never {
  console.error(message);
  process.exit(2);
}

function add(list: Violation[], seen: Set<string>, rule: string, file: string, message: string): void {
  const id = `${rule}:${file}:${message}`;
  if (seen.has(id)) return;
  seen.add(id);
  list.push({ id, rule, file, message });
}

function importSpecifiers(content: string): Array<{ statement: string; specifier: string; typeOnly: boolean }> {
  const imports: Array<{ statement: string; specifier: string; typeOnly: boolean }> = [];
  const code = stripComments(content);
  const staticImport = /(^|[;\n\r])\s*import\s+(type\s+)?(?:[^'";]*?\s+from\s*)?['"]([^'"]+)['"]/g;
  const exportFrom = /(^|[;\n\r])\s*export\s+(type\s+)?[^'";]*?\s+from\s+['"]([^'"]+)['"]/g;
  const dynamicImport = /\bimport\(\s*['"]([^'"]+)['"]\s*\)/g;

  for (const match of code.matchAll(staticImport)) {
    imports.push({ statement: match[0], specifier: match[3], typeOnly: Boolean(match[2]) });
  }
  for (const match of code.matchAll(exportFrom)) {
    imports.push({ statement: match[0], specifier: match[3], typeOnly: Boolean(match[2]) });
  }
  for (const match of code.matchAll(dynamicImport)) {
    imports.push({ statement: match[0], specifier: match[1], typeOnly: false });
  }

  return imports;
}

function stripComments(content: string): string {
  let output = '';
  let index = 0;
  let quote: '"' | "'" | '`' | null = null;

  while (index < content.length) {
    const current = content[index];
    const next = content[index + 1];

    if (quote) {
      output += current;
      if (current === '\\') {
        output += next ?? '';
        index += 2;
        continue;
      }
      if (current === quote) quote = null;
      index += 1;
      continue;
    }

    if (current === '"' || current === "'" || current === '`') {
      quote = current;
      output += current;
      index += 1;
      continue;
    }

    if (current === '/' && next === '/') {
      output += '  ';
      index += 2;
      while (index < content.length && content[index] !== '\n') {
        output += ' ';
        index += 1;
      }
      continue;
    }

    if (current === '/' && next === '*') {
      output += '  ';
      index += 2;
      while (index < content.length) {
        const char = content[index];
        const following = content[index + 1];
        if (char === '*' && following === '/') {
          output += '  ';
          index += 2;
          break;
        }
        output += char === '\n' ? '\n' : ' ';
        index += 1;
      }
      continue;
    }

    output += current;
    index += 1;
  }

  return output;
}

function isSiteClientFile(file: string): boolean {
  if (/\.(spec|test)\.(ts|tsx|js|jsx|mjs|cjs|mts|cts)$/.test(file)) return false;
  return file.startsWith('apps/site/src/components/')
    || file.startsWith('apps/site/src/lib/client/')
    || file.startsWith('apps/site/src/stores/')
    || (file.startsWith('apps/site/src/pages/') && !file.startsWith('apps/site/src/pages/api/'));
}

function isAllowedClientCoreImport(specifier: string, typeOnly: boolean): boolean {
  if (!specifier.startsWith('@metahuman/core')) return true;
  if (specifier === '@metahuman/core/cognitive-graph-contract') return true;
  // Serializable training settings and messages, with dependency-free validation.
  if (specifier === '@metahuman/core/training-schema') return true;
  // Dependency-free model role names shared by the sidebar and node editors.
  if (specifier === '@metahuman/core/model-roles') return true;
  // Dependency-free maintained model defaults shared by server and client UI.
  if (specifier === '@metahuman/core/model-defaults') return true;
  // This explicit public subpath contains only serializable schema contracts
  // and their dependency-free value validator. The site bundler maintains the
  // matching browser-safe allowlist.
  if (specifier === '@metahuman/core/nodes/types') return true;
  if (!typeOnly) return false;
  return specifier === '@metahuman/core/agency/types'
    || specifier === '@metahuman/core/onboarding/types'
    || specifier === '@metahuman/core/terminal/types';
}

function isCoreImportFromSiteClient(file: string, specifier: string, typeOnly: boolean): boolean {
  if (specifier.startsWith('@metahuman/core')) return !isAllowedClientCoreImport(specifier, typeOnly);
  const resolved = resolveImportPath(file, specifier);
  return resolved !== null && resolved.startsWith('packages/core/src/');
}

function hasApiAdapterPattern(content: string): boolean {
  return content.includes('astroHandler')
    || content.includes('routeRequest');
}

function resolveImportPath(file: string, specifier: string): string | null {
  if (!specifier.startsWith('.')) return null;
  const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(file), specifier));
  return resolved.startsWith('../') ? null : resolved;
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function stripMarkdownFencedBlocks(markdown: string): string {
  return markdown.replace(/^[ \t]*(?:```|~~~)[^\n]*\n[\s\S]*?^[ \t]*(?:```|~~~)[ \t]*$/gm, '');
}

function isExcludedDocReference(candidate: string, policy?: MaintainedSourcePolicy): boolean {
  if (!policy) return false;
  const clean = candidate.replace(/\/+$/, '');
  if (policy.excludePaths.includes(clean)) return true;
  return policy.excludePrefixes.some((prefix) => {
    const bare = prefix.slice(0, -1);
    return clean === bare || `${clean}/`.startsWith(prefix);
  });
}

function walkTsFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'dist') continue;
      results.push(...walkTsFiles(full));
    } else if (entry.isFile() && /\.(ts|mts)$/.test(entry.name)) {
      results.push(full);
    }
  }
  return results;
}

export function checkCanonicalDocBrokenPaths(
  rootDir: string,
  options: {
    policy?: MaintainedSourcePolicy;
    docs?: readonly string[];
    ainekioRoot?: string;
  } = {},
): Violation[] {
  const violations: Violation[] = [];
  const seen = new Set<string>();
  const docs = options.docs ?? CANONICAL_ARCHITECTURE_DOCS;
  const ainekioRoot = options.ainekioRoot ?? path.resolve(rootDir, '../Ainekio');
  const hasAinekio = existsSync(ainekioRoot);

  for (const docFile of docs) {
    const fullDocPath = path.join(rootDir, docFile);
    if (!existsSync(fullDocPath)) continue;
    const stripped = stripMarkdownFencedBlocks(readFileSync(fullDocPath, 'utf8'));

    // 1. Check relative markdown links.
    const mdLinkPattern = /\[[^\]]*\]\(([^)\s]+)(?:\s+["'][^"']*["'])?\)/g;
    for (const match of stripped.matchAll(mdLinkPattern)) {
      const rawTarget = match[1].trim();
      if (/^(?:https?|mailto|file|conversation):/i.test(rawTarget) || rawTarget.startsWith('#')) continue;
      const targetPath = rawTarget.split('#')[0].split('?')[0];
      if (!targetPath || /[*<>{}]/.test(targetPath)) continue;

      const resolved = path.resolve(path.dirname(fullDocPath), targetPath);
      const inAinekio = resolved === ainekioRoot || resolved.startsWith(`${ainekioRoot}${path.sep}`);
      if (inAinekio) {
        if (hasAinekio && !existsSync(resolved)) {
          const relAinekio = path.relative(ainekioRoot, resolved).split(path.sep).join('/');
          add(
            violations,
            seen,
            'canonical-doc-broken-path',
            docFile,
            `broken Ainekio link "${rawTarget}" (missing "../Ainekio/${relAinekio}")`,
          );
        }
        continue;
      }

      const inRoot = resolved === rootDir || resolved.startsWith(`${rootDir}${path.sep}`);
      if (inRoot) {
        const rel = path.relative(rootDir, resolved).split(path.sep).join('/');
        if (!existsSync(resolved) && !isExcludedDocReference(rel, options.policy)) {
          add(
            violations,
            seen,
            'canonical-doc-broken-path',
            docFile,
            `broken markdown link "${rawTarget}" (missing "${rel}")`,
          );
        }
      }
    }

    // 2. Check concrete repo-relative paths inside inline code backticks.
    const inlineCodePattern = /`([^`\n]+)`/g;
    const repoPathPattern = /(?:^|[\s(['"=])((?:\.\.\/Ainekio\/|(?:etc|packages|brain|apps|scripts|tests|docs)\/)[A-Za-z0-9_./-]+)/g;
    for (const codeMatch of stripped.matchAll(inlineCodePattern)) {
      const span = codeMatch[1];
      if (/[*<>{}]|\.\.\.|:\/\//.test(span)) continue;
      for (const pathMatch of span.matchAll(repoPathPattern)) {
        const candidate = pathMatch[1].replace(/[.,;:)'"]+$/, '').split('#')[0];
        if (!candidate) continue;

        if (candidate.startsWith('../Ainekio/')) {
          const relAinekio = candidate.slice('../Ainekio/'.length).replace(/\/+$/, '');
          if (hasAinekio && relAinekio.length > 0 && !existsSync(path.join(ainekioRoot, relAinekio))) {
            add(
              violations,
              seen,
              'canonical-doc-broken-path',
              docFile,
              `references missing Ainekio path "${candidate}"`,
            );
          }
          continue;
        }

        const clean = candidate.replace(/\/+$/, '');
        if (!existsSync(path.join(rootDir, clean)) && !isExcludedDocReference(clean, options.policy)) {
          add(
            violations,
            seen,
            'canonical-doc-broken-path',
            docFile,
            `references missing path "${candidate}"`,
          );
        }
      }
    }
  }

  return violations.sort((a, b) => a.id.localeCompare(b.id));
}

export function checkCognitiveGraphInventoryDrift(rootDir: string): Violation[] {
  const violations: Violation[] = [];
  const seen = new Set<string>();
  const graphsDir = path.join(rootDir, 'etc/cognitive-graphs');
  const readmeRel = 'etc/cognitive-graphs/README.md';
  const readmePath = path.join(rootDir, readmeRel);

  if (!existsSync(graphsDir)) return violations;
  if (!existsSync(readmePath)) {
    add(violations, seen, 'cognitive-graph-inventory-drift', readmeRel, `${readmeRel} is missing`);
    return violations;
  }

  const actualGraphs = readdirSync(graphsDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
    .map((entry) => entry.name)
    .sort();
  const actualSet = new Set(actualGraphs);
  const strippedReadme = stripMarkdownFencedBlocks(readFileSync(readmePath, 'utf8'));

  for (const graphFile of actualGraphs) {
    const present = new RegExp(`(^|[^A-Za-z0-9_.-])${escapeRegex(graphFile)}(?=[^A-Za-z0-9_.-]|$)`);
    if (!present.test(strippedReadme)) {
      add(
        violations,
        seen,
        'cognitive-graph-inventory-drift',
        readmeRel,
        `maintained cognitive graph "etc/cognitive-graphs/${graphFile}" is not documented in ${readmeRel}`,
      );
    }
  }

  const graphMentionPattern = /(?:^|[\s(`'"\[])((?:etc\/cognitive-graphs\/)?([A-Za-z0-9][A-Za-z0-9_.-]*\.json))(?=$|[\s)`'"\],.;:])/g;
  for (const match of strippedReadme.matchAll(graphMentionPattern)) {
    const graphName = match[2];
    if (graphName === 'package.json' || graphName === 'tsconfig.json') continue;
    if (!actualSet.has(graphName)) {
      add(
        violations,
        seen,
        'cognitive-graph-inventory-drift',
        readmeRel,
        `documents non-existent cognitive graph "${graphName}"`,
      );
    }
  }

  return violations.sort((a, b) => a.id.localeCompare(b.id));
}

export function checkCompanionTtsAndInnerContract(rootDir: string): Violation[] {
  const violations: Violation[] = [];
  const seen = new Set<string>();

  const envGraphRel = 'etc/cognitive-graphs/environment-mode.json';
  const envGraphPath = path.join(rootDir, envGraphRel);
  if (!existsSync(envGraphPath)) {
    add(violations, seen, 'companion-tts-and-inner-contract', envGraphRel, `${envGraphRel} is missing`);
  } else {
    try {
      const parsed = JSON.parse(readFileSync(envGraphPath, 'utf8')) as {
        nodes?: Array<{ data?: { nodeType?: string } }>;
      };
      const nodes = Array.isArray(parsed.nodes) ? parsed.nodes : [];
      const hasInnerBuffer = nodes.some((node) => node?.data?.nodeType === 'inner_dialogue_buffer');
      const hasTtsNode = nodes.some((node) => node?.data?.nodeType === 'tts');
      if (!hasInnerBuffer) {
        add(
          violations,
          seen,
          'companion-tts-and-inner-contract',
          envGraphRel,
          'environment-mode.json must contain at least one "inner_dialogue_buffer" node',
        );
      }
      if (!hasTtsNode) {
        add(
          violations,
          seen,
          'companion-tts-and-inner-contract',
          envGraphRel,
          'environment-mode.json must contain at least one visible "tts" output node',
        );
      }
    } catch (error) {
      add(
        violations,
        seen,
        'companion-tts-and-inner-contract',
        envGraphRel,
        `cannot parse ${envGraphRel}: ${(error as Error).message}`,
      );
    }
  }

  for (const scanRoot of [path.join(rootDir, 'packages'), path.join(rootDir, 'brain')]) {
    for (const fullFile of walkTsFiles(scanRoot)) {
      const rel = path.relative(rootDir, fullFile).split(path.sep).join('/');
      if (rel === 'packages/core/src/nodes/output/tts.node.ts') continue;
      if (/\.(spec|test)\.(ts|mts)$/.test(rel)) continue;
      const stripped = stripComments(readFileSync(fullFile, 'utf8'));
      if (/\bdeliverTTSOutput\b/.test(stripped)) {
        add(
          violations,
          seen,
          'companion-tts-and-inner-contract',
          rel,
          'source file must not import or call deliverTTSOutput directly; route speech exclusively through a visible "tts" graph node',
        );
      }
    }
  }

  return violations.sort((a, b) => a.id.localeCompare(b.id));
}

export function checkSelectiveThinkingContract(rootDir: string): Violation[] {
  const violations: Violation[] = [];
  const seen = new Set<string>();

  type GraphNodeShape = {
    id?: string;
    data?: {
      nodeType?: string;
      properties?: Record<string, unknown>;
    };
  };
  type GraphEdgeShape = {
    source?: string;
    sourceHandle?: string;
    target?: string;
    targetHandle?: string;
    data?: { loop?: boolean };
  };

  const envGraphRel = 'etc/cognitive-graphs/environment-mode.json';
  const envGraphPath = path.join(rootDir, envGraphRel);
  if (!existsSync(envGraphPath)) {
    add(violations, seen, 'selective-thinking-contract', envGraphRel, `${envGraphRel} is missing`);
  } else {
    try {
      const parsed = JSON.parse(readFileSync(envGraphPath, 'utf8')) as {
        nodes?: GraphNodeShape[];
        edges?: GraphEdgeShape[];
      };
      const nodes = Array.isArray(parsed.nodes) ? parsed.nodes : [];
      const edges = Array.isArray(parsed.edges) ? parsed.edges : [];
      const reasoningModel = nodes.find((node) => node?.id === 'reasoning-model');
      if (!reasoningModel) {
        add(
          violations,
          seen,
          'selective-thinking-contract',
          envGraphRel,
          'environment-mode.json must define node "reasoning-model"',
        );
      } else if (reasoningModel.data?.properties?.enableThinking !== false) {
        add(
          violations,
          seen,
          'selective-thinking-contract',
          envGraphRel,
          'reasoning-model must keep data.properties.enableThinking === false by default',
        );
      }
      const hasInitThinkingEdge = edges.some(
        (edge) => edge?.source === 'loop-context-init'
          && edge?.target === 'reasoning-model'
          && edge?.targetHandle === 'enableThinking',
      );
      if (!hasInitThinkingEdge) {
        add(
          violations,
          seen,
          'selective-thinking-contract',
          envGraphRel,
          'reasoning-model must receive an incoming enableThinking edge from loop-context-init',
        );
      }
      const hasLoopThinkingEdge = edges.some(
        (edge) => edge?.source === 'tool-wait'
          && edge?.target === 'reasoning-model'
          && edge?.targetHandle === 'enableThinking'
          && edge?.data?.loop === true,
      );
      if (!hasLoopThinkingEdge) {
        add(
          violations,
          seen,
          'selective-thinking-contract',
          envGraphRel,
          'reasoning-model must receive a loop:true enableThinking back-edge from tool-wait',
        );
      }
    } catch (error) {
      add(
        violations,
        seen,
        'selective-thinking-contract',
        envGraphRel,
        `cannot parse ${envGraphRel}: ${(error as Error).message}`,
      );
    }
  }

  const controllerGraphRel = 'etc/cognitive-graphs/robot-autonomy-controller-mode.json';
  const controllerGraphPath = path.join(rootDir, controllerGraphRel);
  if (!existsSync(controllerGraphPath)) {
    add(violations, seen, 'selective-thinking-contract', controllerGraphRel, `${controllerGraphRel} is missing`);
  } else {
    try {
      const parsed = JSON.parse(readFileSync(controllerGraphPath, 'utf8')) as {
        nodes?: GraphNodeShape[];
        edges?: GraphEdgeShape[];
      };
      const nodes = Array.isArray(parsed.nodes) ? parsed.nodes : [];
      const edges = Array.isArray(parsed.edges) ? parsed.edges : [];
      const salienceNode = nodes.find(
        (node) => node?.id === 'salience-governor' && node?.data?.nodeType === 'salience_governor',
      );
      if (!salienceNode) {
        add(
          violations,
          seen,
          'selective-thinking-contract',
          controllerGraphRel,
          'robot-autonomy-controller-mode.json must define node "salience-governor" (salience_governor)',
        );
      }
      const hasSelectorLlm = nodes.some(
        (node) => node?.data?.nodeType === 'model_router' || node?.data?.nodeType === 'orchestrator_llm',
      );
      if (hasSelectorLlm) {
        add(
          violations,
          seen,
          'selective-thinking-contract',
          controllerGraphRel,
          'robot-autonomy-controller-mode.json must remain zero-LLM (usesLLM: false) without model_router or orchestrator_llm',
        );
      }
      const hasSalienceDispatchEdge = edges.some(
        (edge) => edge?.source === 'salience-governor'
          && edge?.sourceHandle === 'assessment'
          && edge?.target === 'activation-dispatch'
          && edge?.targetHandle === 'assessment',
      );
      if (!hasSalienceDispatchEdge) {
        add(
          violations,
          seen,
          'selective-thinking-contract',
          controllerGraphRel,
          'salience-governor must connect assessment to activation-dispatch',
        );
      }
    } catch (error) {
      add(
        violations,
        seen,
        'selective-thinking-contract',
        controllerGraphRel,
        `cannot parse ${controllerGraphRel}: ${(error as Error).message}`,
      );
    }
  }

  return violations.sort((a, b) => a.id.localeCompare(b.id));
}

export function collectViolations(
  files: string[],
  maintainedFiles: string[],
  policy?: MaintainedSourcePolicy,
): Violation[] {
  const violations: Violation[] = [];
  const seen = new Set<string>();

  const forbiddenTrackedPatterns: Array<{ pattern: RegExp; reason: string }> = [
    { pattern: /^apps\/code-oss\//, reason: 'legacy Studio bulk is outside maintained source' },
    { pattern: /^apps\/mobile\//, reason: 'deprecated Capacitor app is outside maintained source' },
    { pattern: /^data\/user-data\//, reason: 'browser profile/runtime cache must not be tracked' },
    { pattern: /^data\/argv\.json$/, reason: 'runtime argument capture must not be tracked' },
    { pattern: /^credentials\.txt$/, reason: 'credential-like local file must not be tracked' },
    { pattern: /^\.claude\//, reason: 'local Claude tool state must not be tracked' },
    { pattern: /^\.obsidian\//, reason: 'local editor workspace state must not be tracked' },
    { pattern: /^tmp\//, reason: 'temporary runtime files must not be tracked' },
    { pattern: /^apps\/site\/logs\//, reason: 'site runtime logs must not be tracked' },
    { pattern: /^backups\/.*\.tar\.gz$/, reason: 'local backup archives must not be tracked' },
    { pattern: /^apps\/react-native\/android\/app\/debug\.keystore$/, reason: 'debug signing key artifact must not be tracked' },
    { pattern: /^persona\//, reason: 'root persona runtime/profile data must not be tracked' },
    { pattern: /^profiles\/(?!README\.md$|\.gitkeep$)/, reason: 'profile data must be sanitized before tracking' },
    { pattern: /^logs\//, reason: 'runtime logs must not be tracked' },
    { pattern: /^out\//, reason: 'generated output must not be tracked' },
    { pattern: /^memory\//, reason: 'runtime memory must not be tracked' },
    { pattern: /^metahuman-runs\//, reason: 'runtime runs must not be tracked' },
    { pattern: /^audit-state\.json$/, reason: 'local audit coordination state must not be tracked' },
    { pattern: /^docs\/audit-scratchpad\.md$/, reason: 'local audit scratchpad must not be tracked' },
    { pattern: /^report\.json$/, reason: 'generated report must not be tracked' },
    { pattern: /\.(gguf|ggml|safetensors|pth|pt|onnx|apk)$/i, reason: 'model/build artifact must not be tracked' },
  ];

  for (const file of files) {
    for (const { pattern, reason } of forbiddenTrackedPatterns) {
      if (pattern.test(file)) add(violations, seen, 'forbidden-tracked-path', file, reason);
    }
  }

  const sourceFiles = maintainedFiles.filter(isSource);

  for (const file of sourceFiles) {
    const content = readText(file);
    if (content === null) continue;
    const imports = importSpecifiers(content);

    if (file.startsWith('packages/core/')) {
      for (const imp of imports) {
        const spec = imp.specifier;
        const resolved = resolveImportPath(file, spec);
        const crossesToBrain = spec.includes('/brain/') || resolved?.startsWith('brain/');
        const crossesToApps = spec.includes('/apps/') || resolved?.startsWith('apps/');
        const importsUiRuntime = spec === 'astro' || spec.startsWith('astro') || spec === 'svelte' || spec.startsWith('svelte');
        if (crossesToBrain || crossesToApps || importsUiRuntime) {
          add(violations, seen, 'core-layer-inversion', file, `core imports forbidden dependency "${spec}"`);
        }
      }
    }

    if (file.startsWith('brain/')) {
      for (const imp of imports) {
        const resolved = resolveImportPath(file, imp.specifier);
        if (imp.specifier.includes('packages/core/src') || resolved?.startsWith('packages/core/src/')) {
          add(violations, seen, 'brain-deep-core-import', file, `brain imports core source directly "${imp.specifier}"`);
        }
      }
    }

    if (isSiteClientFile(file)) {
      for (const imp of imports) {
        if (isCoreImportFromSiteClient(file, imp.specifier, imp.typeOnly)) {
          add(violations, seen, 'site-client-core-import', file, `client/importable UI code imports runtime core "${imp.specifier}"`);
        }
      }
    }

    if (file.startsWith('apps/site/src/pages/api/') && file.endsWith('.ts') && !hasApiAdapterPattern(content)) {
      add(violations, seen, 'custom-api-route', file, 'API route does not use the unified adapter pattern');
    }

    // --- RATCHET 1: Bucketed File-Size Ceiling (blocks bloat, allows shrinking) ---
    const isTestOrVendor =
      file.startsWith('vendor/') ||
      file.endsWith('.spec.ts') ||
      file.endsWith('.spec.mts') ||
      file.endsWith('.spec.mjs') ||
      file.endsWith('.test.ts') ||
      file.includes('generate-tool-loop-trajectories.ts');

    if (!isTestOrVendor && (file.endsWith('.ts') || file.endsWith('.svelte'))) {
      const lineCount = content.split('\n').length;
      // Emit one deterministic violation per 200-line ceiling crossed above 600.
      // Shrinking a file resolves upper buckets cleanly; growing past the next ceiling fails!
      for (let ceiling = 600; ceiling < lineCount; ceiling += 200) {
        add(
          violations,
          seen,
          'max-file-lines',
          file,
          `file exceeds ${ceiling} lines`,
        );
      }
    }

    // --- RATCHET 2: Freeze Loose Root Files in packages/core/src/*.ts ---
    if (
      /^packages\/core\/src\/[^/]+\.ts$/.test(file) &&
      !file.endsWith('.spec.ts') &&
      file !== 'packages/core/src/index.ts'
    ) {
      add(
        violations,
        seen,
        'core-root-junk-drawer',
        file,
        'loose file in packages/core/src/ root; place in a domain subdirectory',
      );
    }

    // --- RATCHET 3: Internal Core Layer Boundaries (Plane 1 cannot import Plane 2/3/5) ---
    const isCoreEngineLayer =
      file.startsWith('packages/core/src/durable-execution/') ||
      file.startsWith('packages/core/src/queue/') ||
      file.startsWith('packages/core/src/infrastructure/');

    if (isCoreEngineLayer && !file.endsWith('.spec.ts')) {
      const forbiddenEngineTargets = [
        'packages/core/src/environment-interface/',
        'packages/core/src/subconscious-governor/',
        'packages/core/src/active-operator/',
        'packages/core/src/agency/',
        'packages/core/src/persona/',
        'packages/core/src/nodes/',
        'packages/core/src/api/',
      ];

      for (const imp of imports) {
        const resolved = resolveImportPath(file, imp.specifier);
        if (!resolved) continue;
        for (const forbidden of forbiddenEngineTargets) {
          if (resolved.startsWith(forbidden)) {
            add(
              violations,
              seen,
              'core-internal-layer-inversion',
              file,
              `engine layer imports domain/surface module "${resolved}" (${imp.typeOnly ? 'type' : 'runtime'})`,
            );
          }
        }
      }
    }
  }

  const agentDirs = maintainedFiles
    .filter((file) => file.startsWith('brain/agents/') && file.split('/').length >= 3)
    .map((file) => file.split('/')[2])
    .filter((name, index, all) => all.indexOf(name) === index);

  for (const dir of agentDirs) {
    const prefix = `brain/agents/${dir}/`;
    const dirFiles = maintainedFiles.filter((file) => file.startsWith(prefix));
    if (dirFiles.length === 0) continue;
    const hasCore = maintainedFiles.includes(`${prefix}core.ts`);
    const hasCli = maintainedFiles.includes(`${prefix}cli.ts`);
    const hasIndex = maintainedFiles.includes(`${prefix}index.ts`);
    if (!hasCore || !hasCli || !hasIndex) {
      add(
        violations,
        seen,
        'agent-contract',
        prefix.slice(0, -1),
        `agent directory must contain core.ts, cli.ts, and index.ts (core=${hasCore}, cli=${hasCli}, index=${hasIndex})`
      );
    }
  }

  // Verify architecture.json sourcePaths exist on disk and cover every agent/service.
  const archMapFile = 'apps/site/src/components/architecture-map/architecture.json';
  const archMapRaw = readText(archMapFile);
  if (archMapRaw !== null) {
    try {
      const archMap = JSON.parse(archMapRaw) as {
        groups?: Array<{ id: string; sourcePaths?: string[] }>;
        nodes?: Array<{ id: string; group?: string | null; sourcePaths?: string[] }>;
      };
      const ainekioRoot = path.resolve(ROOT, '../Ainekio');
      const hasAinekio = existsSync(ainekioRoot);
      for (const item of [...(archMap.groups ?? []), ...(archMap.nodes ?? [])]) {
        for (const sp of item.sourcePaths ?? []) {
          if (sp.startsWith('../Ainekio/')) {
            if (hasAinekio && !existsSync(path.join(ainekioRoot, sp.slice('../Ainekio/'.length)))) {
              add(violations, seen, 'architecture-map-stale-path', archMapFile, `${item.id} references missing Ainekio path "${sp}"`);
            }
          } else if (!existsSync(path.join(ROOT, sp))) {
            add(violations, seen, 'architecture-map-stale-path', archMapFile, `${item.id} references missing path "${sp}"`);
          }
        }
      }

      const specificAgentPaths = (archMap.nodes ?? [])
        .filter((node) => node.group === 'AGENTS' && node.id !== 'BRAIN')
        .flatMap((node) => node.sourcePaths ?? []);
      for (const dir of agentDirs) {
        const rel = `brain/agents/${dir}/`;
        if (!maintainedFiles.some((file) => file.startsWith(rel))) continue;
        const mapped = specificAgentPaths.some(
          (sp) => sp === rel || rel.startsWith(sp.endsWith('/') ? sp : `${sp}/`) || sp.startsWith(rel),
        );
        if (!mapped) {
          add(violations, seen, 'architecture-map-unmapped-agent', rel.slice(0, -1), `agent directory "${rel}" is not mapped to any specific AGENTS component in ${archMapFile}`);
        }
      }
      const serviceFiles = maintainedFiles.filter(
        (file) => file.startsWith('brain/services/') && file.endsWith('.ts') && !file.endsWith('.spec.ts'),
      );
      for (const svcFile of serviceFiles) {
        const mapped = specificAgentPaths.some(
          (sp) => sp === svcFile || (sp !== 'brain/services/' && svcFile.startsWith(sp)),
        );
        if (!mapped) {
          add(violations, seen, 'architecture-map-unmapped-agent', svcFile, `service "${svcFile}" is not mapped to any specific AGENTS component in ${archMapFile}`);
        }
      }
    } catch (error) {
      add(violations, seen, 'architecture-map-invalid', archMapFile, `cannot parse architecture.json: ${(error as Error).message}`);
    }
  }

  // Enforce core autonomy schedule invariants in etc/agents.json.
  const agentsCfgRaw = readText('etc/agents.json');
  if (agentsCfgRaw !== null) {
    try {
      const parsed = JSON.parse(agentsCfgRaw) as {
        agents?: Record<string, { type?: string; allowedModes?: string[] }>;
      };
      const desire = parsed.agents?.['desire-agent'];
      if (desire) {
        if (desire.type !== 'manual') {
          add(violations, seen, 'autonomy-schedule-violation', 'etc/agents.json', `desire-agent must stay type="manual" (found "${String(desire.type)}")`);
        }
        if (Array.isArray(desire.allowedModes) && desire.allowedModes.includes('reactive')) {
          add(violations, seen, 'autonomy-schedule-violation', 'etc/agents.json', 'desire-agent must not include "reactive" in allowedModes');
        }
      }
    } catch (error) {
      add(violations, seen, 'autonomy-schedule-violation', 'etc/agents.json', `cannot parse etc/agents.json: ${(error as Error).message}`);
    }
  }

  // Enforce SHA-256 lock on tests/qualification/*.spec.ts.
  const lockRel = 'docs/technical/qualification-lock.json';
  const lockRaw = readText(lockRel);
  if (lockRaw === null) {
    add(violations, seen, 'locked-qualification-tampered', lockRel, 'qualification-lock.json is missing');
  } else {
    try {
      const lock = JSON.parse(lockRaw) as { version?: number; files?: Record<string, string> };
      if (lock.version !== 1 || !lock.files || typeof lock.files !== 'object') {
        add(violations, seen, 'locked-qualification-tampered', lockRel, 'invalid qualification-lock.json schema');
      } else {
        for (const [relFile, expectedHash] of Object.entries(lock.files)) {
          const full = path.join(ROOT, relFile);
          if (!existsSync(full)) {
            add(violations, seen, 'locked-qualification-tampered', relFile, 'locked qualification spec was deleted');
            continue;
          }
          const actualHash = createHash('sha256').update(readFileSync(full)).digest('hex');
          if (actualHash !== expectedHash) {
            add(violations, seen, 'locked-qualification-tampered', relFile, 'locked qualification spec was modified without owner relock (pnpm qualification:relock)');
          }
        }
        const qualDir = path.join(ROOT, 'tests/qualification');
        if (existsSync(qualDir)) {
          for (const name of readdirSync(qualDir)) {
            if (!/\.(spec|test)\.(ts|mts)$/.test(name)) continue;
            const relFile = `tests/qualification/${name}`;
            if (!(relFile in lock.files)) {
              add(violations, seen, 'locked-qualification-tampered', relFile, `unlocked qualification spec is missing from ${lockRel}`);
            }
          }
        }
      }
    } catch (error) {
      add(violations, seen, 'locked-qualification-tampered', lockRel, `cannot parse ${lockRel}: ${(error as Error).message}`);
    }
  }

  // Living-architecture guardrails: canonical docs, cognitive graph inventory, companion TTS/inner, and selective thinking contracts.
  for (const violation of [
    ...checkCanonicalDocBrokenPaths(ROOT, { policy }),
    ...checkCognitiveGraphInventoryDrift(ROOT),
    ...checkCompanionTtsAndInnerContract(ROOT),
    ...checkSelectiveThinkingContract(ROOT),
    ...checkCorePublicSurface(ROOT),
  ]) {
    add(violations, seen, violation.rule, violation.file, violation.message);
  }

  return violations.sort((a, b) => a.id.localeCompare(b.id));
}

function loadBaseline(baselinePath: string): Baseline {
  if (!existsSync(baselinePath)) {
    fail(`Architecture baseline not found: ${repoRelative(baselinePath)}
Create it with: pnpm check:architecture:update-baseline
Or provide one with: pnpm check:architecture -- --baseline <path>`);
  }

  let baseline: unknown;
  try {
    baseline = JSON.parse(readFileSync(baselinePath, 'utf8'));
  } catch (error) {
    fail(`Could not parse architecture baseline ${repoRelative(baselinePath)}: ${(error as Error).message}`);
  }

  if (!isBaseline(baseline)) {
    fail(`Invalid architecture baseline schema: ${repoRelative(baselinePath)}`);
  }

  return baseline;
}

function isBaseline(value: unknown): value is Baseline {
  if (typeof value !== 'object' || value === null) return false;
  const baseline = value as Baseline;
  return baseline.version === 1
    && typeof baseline.generatedAt === 'string'
    && Array.isArray(baseline.violations)
    && baseline.violations.every((violation) => {
      return typeof violation?.id === 'string'
        && typeof violation.rule === 'string'
        && typeof violation.file === 'string'
        && typeof violation.message === 'string';
    });
}

function normalizedViolations(violations: Violation[]): Violation[] {
  const seen = new Set<string>();
  const normalized: Violation[] = [];
  for (const violation of violations) {
    if (seen.has(violation.id)) continue;
    seen.add(violation.id);
    normalized.push(violation);
  }
  return normalized.sort((a, b) => a.id.localeCompare(b.id));
}

function groupByRule(violations: Violation[]): Map<string, number> {
  const grouped = new Map<string, number>();
  for (const violation of violations) {
    grouped.set(violation.rule, (grouped.get(violation.rule) ?? 0) + 1);
  }
  return grouped;
}

function printSummary(label: string, violations: Violation[]): void {
  console.log(`${label}: ${violations.length}`);
  for (const [rule, count] of groupByRule(violations)) {
    console.log(`  ${rule}: ${count}`);
  }
}

function writeBaseline(baselinePath: string, violations: Violation[]): void {
  mkdirSync(path.dirname(baselinePath), { recursive: true });
  const baseline: Baseline = {
    version: 1,
    generatedAt: process.env.SOURCE_DATE_EPOCH
      ? new Date(Number(process.env.SOURCE_DATE_EPOCH) * 1000).toISOString()
      : 'manual',
    violations,
  };
  const tempPath = `${baselinePath}.tmp-${process.pid}`;
  writeFileSync(tempPath, `${JSON.stringify(baseline, null, 2)}\n`, 'utf8');
  renameSync(tempPath, baselinePath);
}

function runCli(): void {
  const options = parseArgs(process.argv.slice(2));
  const files = gitLsFiles();
  const maintainedPolicy = loadMaintainedSourcePolicy(ROOT);
  const maintainedFiles = files.filter(file => (
    existsSync(path.join(ROOT, file)) && isMaintainedSourcePath(file, maintainedPolicy)
  ));
  const violations = collectViolations(files, maintainedFiles, maintainedPolicy);

  if (options.updateBaseline) {
    writeBaseline(options.baselinePath, violations);
    console.log(`Wrote architecture baseline: ${repoRelative(options.baselinePath)}`);
    printSummary('Current violations recorded', violations);
    process.exit(0);
  }

  const baseline = loadBaseline(options.baselinePath);
  const baselineViolations = normalizedViolations(baseline.violations);
  const baselineIds = new Set(baselineViolations.map((violation) => violation.id));
  const currentIds = new Set(violations.map((violation) => violation.id));
  const newViolations = violations.filter((violation) => !baselineIds.has(violation.id));
  const resolvedViolations = baselineViolations.filter((violation) => !currentIds.has(violation.id));

  console.log(`Architecture baseline: ${repoRelative(options.baselinePath)}`);
  console.log(`Maintained source policy: ${MAINTAINED_SURFACE_DOCUMENT} (${maintainedFiles.length}/${files.length} tracked files)`);
  printSummary('Current architecture violations', violations);
  if (resolvedViolations.length > 0) {
    printSummary('Stale baseline violations', resolvedViolations);
  }

  if (options.strict && violations.length > 0) {
    console.error('\nStrict architecture check failed. Existing violations remain.');
    for (const violation of violations.slice(0, 50)) {
      console.error(`- [${violation.rule}] ${violation.file}: ${violation.message}`);
    }
    process.exit(1);
  }

  if (newViolations.length > 0) {
    console.error('\nNew architecture violations:');
    for (const violation of newViolations.slice(0, 50)) {
      console.error(`- [${violation.rule}] ${violation.file}: ${violation.message}`);
    }
    if (newViolations.length > 50) {
      console.error(`... ${newViolations.length - 50} more`);
    }
    console.error('\nFix the drift or intentionally refresh the baseline with: pnpm check:architecture:update-baseline');
    process.exit(1);
  }

  if (options.failOnStaleBaseline && resolvedViolations.length > 0) {
    console.error('\nArchitecture baseline is stale: current cleanup resolved violations that remain in the baseline.');
    for (const violation of resolvedViolations.slice(0, 50)) {
      console.error(`- [${violation.rule}] ${violation.file}: ${violation.message}`);
    }
    if (resolvedViolations.length > 50) {
      console.error(`... ${resolvedViolations.length - 50} more`);
    }
    console.error('\nRefresh the baseline after intentional cleanup with: pnpm check:architecture:update-baseline');
    process.exit(1);
  }

  if (resolvedViolations.length > 0) {
    console.log('\nArchitecture guardrail passed: no new drift beyond baseline. Stale baseline entries were detected.');
  } else {
    console.log('\nArchitecture guardrail passed: no new or stale drift beyond baseline.');
  }
}

const isDirectRun = process.argv[1] !== undefined
  && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  runCli();
}
