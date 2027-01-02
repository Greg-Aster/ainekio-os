#!/usr/bin/env tsx
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CORE_PUBLIC_SURFACE_REL,
  checkCorePublicSurface,
  writeCorePublicSurfaceLock,
} from './core-public-surface.js';
import {
  PLANE_VERIFICATION_MAP,
  generateExperimentBrief,
  runAdversarialJudge,
  type ExperimentBrief,
  type PlaneId,
} from './gate-judge.js';
import { isMaintainedSourcePath, loadMaintainedSourcePolicy } from './maintained-source-policy.js';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));

export type ExperimentState = {
  version: 1;
  slug?: string;
  createdAt: string;
  goal: string;
  hypothesis?: string;
  plane: PlaneId;
  brief: ExperimentBrief;
  allowedNewCoreFiles: string[];
  worktreePath?: string;
  branchName?: string;
};

export type GateVerdictReceipt = {
  version: 1;
  recordedAt: string;
  diffHash: string;
  changedFiles: string[];
  verifyPassed: boolean;
  judgePassed: boolean;
  judgeSummary: string;
};

export function findRepoRoot(cwd = process.cwd()): string {
  try {
    return execFileSync('git', ['rev-parse', '--show-toplevel'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return path.resolve(SCRIPT_DIR, '..');
  }
}

/**
 * Classifies changed files into strictly isolated architectural planes
 * per Hard Mechanical Law #2 ("One plane per task/commit").
 * Returns null for cross-cutting docs/scripts/tests outside the 4 mutually-exclusive runtime planes.
 */
export function classifyIsolatedPlane(relFile: string): PlaneId | null {
  const f = relFile.replace(/\\/g, '/');
  if (
    f.startsWith('packages/core/src/durable-execution/')
    || f.startsWith('packages/core/src/queue/')
    || f.startsWith('packages/core/src/infrastructure/')
  ) {
    return 'engine-queue';
  }
  if (
    f.startsWith('packages/core/src/environment-interface/')
    || f.startsWith('packages/core/src/nodes/environment/')
    || f.startsWith('brain/agents/environment-bridge/')
  ) {
    return 'embodied-environment';
  }
  if (
    f.startsWith('packages/core/src/subconscious-governor/')
    || f.startsWith('packages/core/src/active-operator/')
    || f.startsWith('packages/core/src/agency/')
    || f.startsWith('packages/core/src/nodes/robot-operator/')
    || f.startsWith('packages/core/src/nodes/agency/')
  ) {
    return 'autonomy-agency';
  }
  if (f.startsWith('apps/site/')) {
    return 'site-ui';
  }
  return null;
}

export function checkPlaneIsolation(changedFiles: string[]): {
  ok: boolean;
  planes: Map<PlaneId, string[]>;
  message?: string;
} {
  const planes = new Map<PlaneId, string[]>();
  for (const file of changedFiles) {
    const plane = classifyIsolatedPlane(file);
    if (!plane) continue;
    const list = planes.get(plane) ?? [];
    list.push(file);
    planes.set(plane, list);
  }
  if (planes.size <= 1) return { ok: true, planes };
  const details = [...planes.entries()]
    .map(([p, files]) => `${p} (${files.slice(0, 3).join(', ')})`)
    .join(' vs ');
  return {
    ok: false,
    planes,
    message: `Multi-plane violation (Hard Mechanical Law #2: one plane per task/commit): touched ${planes.size} isolated planes simultaneously -> ${details}. Split into separate single-plane tasks/worktrees.`,
  };
}

export function findUnapprovedNewCoreFiles(
  addedOrUntrackedFiles: string[],
  allowedNewCoreFiles: readonly string[] = [],
): string[] {
  const allowSet = new Set(allowedNewCoreFiles.map((f) => f.replace(/\\/g, '/')));
  return addedOrUntrackedFiles.filter((file) => {
    const norm = file.replace(/\\/g, '/');
    if (!norm.startsWith('packages/core/src/')) return false;
    if (!/\.(?:ts|mts|js|mjs)$/.test(norm)) return false;
    if (/\.(?:spec|test)\.(?:ts|mts|js|mjs)$/.test(norm)) return false;
    return !allowSet.has(norm);
  });
}

function stateDir(rootDir: string): string {
  return path.join(rootDir, '.agents', 'state');
}

function experimentFile(rootDir: string): string {
  return path.join(stateDir(rootDir), 'experiment.json');
}

function receiptFile(rootDir: string): string {
  return path.join(stateDir(rootDir), 'last-verdict.json');
}

export function loadExperimentState(rootDir: string): ExperimentState | null {
  const p = experimentFile(rootDir);
  if (!existsSync(p)) return null;
  try {
    return JSON.parse(readFileSync(p, 'utf8')) as ExperimentState;
  } catch {
    return null;
  }
}

function saveExperimentState(rootDir: string, state: ExperimentState): void {
  mkdirSync(stateDir(rootDir), { recursive: true });
  writeFileSync(experimentFile(rootDir), `${JSON.stringify(state, null, 2)}\n`, 'utf8');
}

export function collectGitChanges(
  rootDir: string,
  mode: 'working' | 'staged' = 'working',
): { changedFiles: string[]; addedFiles: string[]; diffText: string; diffHash: string } {
  const policy = loadMaintainedSourcePolicy(rootDir);
  if (mode === 'staged') {
    const statusRaw = execFileSync('git', ['diff', '--cached', '--name-status'], {
      cwd: rootDir,
      encoding: 'utf8',
    }).trim();
    const changedFiles: string[] = [];
    const addedFiles: string[] = [];
    for (const line of statusRaw.split('\n').filter(Boolean)) {
      const parts = line.split('\t');
      const code = parts[0] ?? '';
      const file = parts[parts.length - 1] ?? '';
      if (!file || !isMaintainedSourcePath(file, policy)) continue;
      changedFiles.push(file);
      if (code.startsWith('A')) addedFiles.push(file);
    }
    const diffText = changedFiles.length > 0
      ? execFileSync('git', ['diff', '--cached', '--', ...changedFiles], {
          cwd: rootDir,
          encoding: 'utf8',
          maxBuffer: 16 * 1024 * 1024,
        })
      : '';
    const diffHash = createHash('sha256').update(diffText).digest('hex');
    return { changedFiles: changedFiles.sort(), addedFiles: addedFiles.sort(), diffText, diffHash };
  }

  const trackedStatus = execFileSync('git', ['diff', 'HEAD', '--name-status'], {
    cwd: rootDir,
    encoding: 'utf8',
  }).trim();
  const untrackedRaw = execFileSync('git', ['ls-files', '--others', '--exclude-standard'], {
    cwd: rootDir,
    encoding: 'utf8',
  }).trim();

  const changedSet = new Set<string>();
  const addedSet = new Set<string>();

  for (const line of trackedStatus.split('\n').filter(Boolean)) {
    const parts = line.split('\t');
    const code = parts[0] ?? '';
    const file = parts[parts.length - 1] ?? '';
    if (!file || !isMaintainedSourcePath(file, policy)) continue;
    changedSet.add(file);
    if (code.startsWith('A')) addedSet.add(file);
  }
  for (const file of untrackedRaw.split('\n').filter(Boolean)) {
    if (!isMaintainedSourcePath(file, policy)) continue;
    changedSet.add(file);
    addedSet.add(file);
  }

  const changedFiles = [...changedSet].sort();
  const addedFiles = [...addedSet].sort();
  const trackedChanged = changedFiles.filter((f) => !untrackedRaw.split('\n').includes(f));
  let diffText = trackedChanged.length > 0
    ? execFileSync('git', ['diff', 'HEAD', '--', ...trackedChanged], {
        cwd: rootDir,
        encoding: 'utf8',
        maxBuffer: 16 * 1024 * 1024,
      })
    : '';
  for (const untracked of untrackedRaw.split('\n').filter((f) => f && changedSet.has(f))) {
    const full = path.join(rootDir, untracked);
    if (existsSync(full)) {
      const body = readFileSync(full, 'utf8').slice(0, 6000);
      diffText += `\n--- /dev/null\n+++ b/${untracked}\n${body}\n`;
    }
  }
  const diffHash = createHash('sha256').update(diffText).digest('hex');
  return { changedFiles, addedFiles, diffText, diffHash };
}

function runDeterministicVerify(
  rootDir: string,
  options: { staged?: boolean; fast?: boolean } = {},
): { ok: boolean; errors: string[]; changedFiles: string[]; diffHash: string } {
  const { changedFiles, addedFiles, diffHash } = collectGitChanges(
    rootDir,
    options.staged ? 'staged' : 'working',
  );
  const exp = loadExperimentState(rootDir);
  const errors: string[] = [];

  // 1. One-plane-per-task mechanical gate
  const planeCheck = checkPlaneIsolation(changedFiles);
  if (!planeCheck.ok && planeCheck.message) {
    errors.push(planeCheck.message);
  }

  // 2. Subtraction-First Gate: no unapproved net-new production .ts files under packages/core/src/
  const unapprovedNew = findUnapprovedNewCoreFiles(addedFiles, exp?.allowedNewCoreFiles ?? []);
  for (const file of unapprovedNew) {
    errors.push(
      `Subtraction-First Gate blocked net-new Core production file "${file}". Extend or consolidate the existing owner instead, or have the Installation Owner explicitly authorize it with: ./bin/gate allow-new-file ${file}`,
    );
  }

  // 3. Protected @metahuman/core public capability surface lock (blocks silent feature pruning & unapproved public sprawl)
  const surfaceViolations = checkCorePublicSurface(rootDir, { checkAddedExports: true });
  for (const v of surfaceViolations) {
    errors.push(`[${v.rule}] ${v.file}: ${v.message}`);
  }

  // 4. Executable architecture guardrail
  const archRun = spawnSync(
    process.execPath,
    ['--import', 'tsx', 'scripts/check-architecture.ts'],
    { cwd: rootDir, encoding: 'utf8' },
  );
  if (archRun.status !== 0) {
    errors.push(`check-architecture failed:\n${(archRun.stderr || archRun.stdout).trim()}`);
  }

  // 5. Locked Golden Qualification Suite (skip only in ultra-fast hook mode if requested)
  if (!options.fast) {
    const qualRun = spawnSync(
      process.execPath,
      ['--import', 'tsx', '--test', 'tests/qualification/autonomy-and-architecture-gate.spec.ts'],
      { cwd: rootDir, encoding: 'utf8' },
    );
    if (qualRun.status !== 0) {
      errors.push(`Locked Golden Qualification failed:\n${(qualRun.stderr || qualRun.stdout).trim().slice(-1500)}`);
    }
  }

  return { ok: errors.length === 0, errors, changedFiles, diffHash };
}

function copyLocalAgentGovernanceToWorktree(srcRoot: string, dstWorktree: string): void {
  const localPaths = [
    'AGENTS.md', 'CLAUDE.md', 'GEMINI.md', 'QWEN.md', '.agents',
    'etc/voice.json', 'etc/logging.json',
    'packages/core/src/durable-execution/AGENTS.md', 'packages/core/src/queue/AGENTS.md',
    'packages/core/src/environment-interface/AGENTS.md', 'packages/core/src/subconscious-governor/AGENTS.md',
    'packages/core/src/agency/AGENTS.md', 'packages/core/src/tts/AGENTS.md',
  ];
  for (const rel of localPaths) {
    const from = path.join(srcRoot, rel);
    if (!existsSync(from)) continue;
    const to = path.join(dstWorktree, rel);
    mkdirSync(path.dirname(to), { recursive: true });
    cpSync(from, to, { recursive: true });
  }
  for (const dirRel of ['apps/site/build/releases', 'apps/site/dist', 'packages/core/build/kiolec']) {
    mkdirSync(path.join(dstWorktree, dirRel), { recursive: true });
  }
}

function printUsage(): void {
  console.log([
    'Scientific-Method Architecture Gate (./bin/gate)',
    '  status                                         Show active Experiment Card, planes & receipt',
    '  brief "<goal>" [--plane <p>] [--symbol <fn>]   Step 1: Scope owner & callers via CBM + Qwen',
    '  start <slug> [--goal "<goal>"] [--plane <p>]   Step 2: Create isolated /tmp worktree',
    '  abort <slug>                                   Discard isolated worktree & branch cleanly',
    '  verify [--staged] [--fast]                     Step 4: Plane, Subtraction-First & surface lock',
    '  judge [--staged] [--offline-deterministic]     Step 5: Verify + Qwen4-35B Bible Judge & receipt',
    '  check-receipt [--staged]                       Verify fresh PASS receipt for current diff',
    '  allow-new-file <packages/core/src/...>         Owner override for net-new Core source file',
    `  lock-surface                                   Owner override to refresh ${CORE_PUBLIC_SURFACE_REL}`,
  ].join('\n'));
}

function parseFlag(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx >= 0 && idx + 1 < args.length) return args[idx + 1];
  return undefined;
}

async function main(): Promise<void> {
  const rootDir = findRepoRoot();
  const [cmd = 'help', ...rest] = process.argv.slice(2);

  if (cmd === 'help' || cmd === '--help' || cmd === '-h') {
    printUsage();
    return;
  }

  if (cmd === 'lock-surface') {
    const lock = writeCorePublicSurfaceLock(rootDir);
    const total = Object.values(lock.subpaths).reduce((acc, arr) => acc + arr.length, 0);
    console.log(`Locked ${total} public runtime exports across ${Object.keys(lock.subpaths).length} subpaths -> ${CORE_PUBLIC_SURFACE_REL}`);
    return;
  }

  if (cmd === 'allow-new-file') {
    const target = rest[0];
    if (!target) {
      console.error('Usage: ./bin/gate allow-new-file <packages/core/src/domain/file.ts>');
      process.exit(2);
    }
    const existing = loadExperimentState(rootDir);
    if (!existing) {
      console.error('Run `./bin/gate brief "<goal>"` first so an Experiment Card exists.');
      process.exit(2);
    }
    if (!existing.allowedNewCoreFiles.includes(target)) {
      existing.allowedNewCoreFiles.push(target);
      saveExperimentState(rootDir, existing);
    }
    console.log(`Authorized net-new Core file for current experiment: ${target}`);
    return;
  }

  if (cmd === 'status') {
    const branch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: rootDir, encoding: 'utf8' }).trim();
    const exp = loadExperimentState(rootDir);
    const changes = collectGitChanges(rootDir, 'working');
    const planeCheck = checkPlaneIsolation(changes.changedFiles);
    console.log(`Workspace: ${rootDir} (branch: ${branch})`);
    console.log(`Changed maintained files (${changes.changedFiles.length}): ${changes.changedFiles.join(', ') || '(clean)'}`);
    console.log(`Detected planes: ${[...planeCheck.planes.keys()].join(', ') || '(none)'} (${planeCheck.ok ? 'ISOLATED' : 'VIOLATION'})`);
    if (exp) {
      console.log(`Active Experiment: "${exp.goal}" [plane=${exp.plane}]${exp.worktreePath ? ` worktree=${exp.worktreePath}` : ''}`);
      console.log(`Required Verification: ${exp.brief.verificationCommand}`);
    } else {
      console.log('Active Experiment: (none — run `./bin/gate brief "<goal>"`)');
    }
    const recPath = receiptFile(rootDir);
    if (existsSync(recPath)) {
      const rec = JSON.parse(readFileSync(recPath, 'utf8')) as GateVerdictReceipt;
      const fresh = rec.diffHash === changes.diffHash;
      console.log(`Last Verdict Receipt: verify=${rec.verifyPassed} judge=${rec.judgePassed} fresh=${fresh} (${rec.recordedAt})`);
    }
    return;
  }

  if (cmd === 'brief') {
    const planeArg = parseFlag(rest, '--plane') as PlaneId | undefined;
    const symbolArg = parseFlag(rest, '--symbol');
    const hypothesisArg = parseFlag(rest, '--hypothesis');
    const positional = rest.filter((arg, idx) => {
      if (arg.startsWith('--')) return false;
      const prev = idx > 0 ? rest[idx - 1] : '';
      return prev !== '--plane' && prev !== '--symbol' && prev !== '--hypothesis';
    });
    const goal = positional.join(' ').trim();
    if (!goal) {
      console.error('Usage: ./bin/gate brief "<symptom or goal>" [--plane <plane>] [--symbol <fn>]');
      process.exit(2);
    }
    const brief = await generateExperimentBrief({
      rootDir,
      goal,
      planeOverride: planeArg,
      symbol: symbolArg,
    });
    const existing = loadExperimentState(rootDir);
    const state: ExperimentState = {
      version: 1,
      slug: existing?.slug,
      createdAt: new Date().toISOString(),
      goal,
      hypothesis: hypothesisArg ?? existing?.hypothesis,
      plane: brief.recommendedPlane,
      brief,
      allowedNewCoreFiles: existing?.allowedNewCoreFiles ?? [],
      worktreePath: existing?.worktreePath,
      branchName: existing?.branchName,
    };
    saveExperimentState(rootDir, state);
    console.log('=== EXPERIMENT CARD (Saved to .agents/state/experiment.json) ===');
    console.log(`Goal:              ${brief.goal}`);
    console.log(`Authorized Plane:  ${brief.recommendedPlane}`);
    console.log(`Canonical Owners:  ${brief.ownerPaths.join(' | ') || '(inspect domain folder AGENTS.md)'}`);
    console.log(`Tier Contract:     ${brief.tierSummary}`);
    console.log(`Notes:             ${brief.synthesizedNotes}`);
    console.log(`Verification Cmd:  ${brief.verificationCommand}`);
    return;
  }

  if (cmd === 'start') {
    const slug = rest[0]?.replace(/[^a-zA-Z0-9_-]/g, '');
    if (!slug) {
      console.error('Usage: ./bin/gate start <slug> [--goal "<symptom or goal>"] [--plane <plane>]');
      process.exit(2);
    }
    const goalOpt = parseFlag(rest, '--goal');
    const planeOpt = parseFlag(rest, '--plane') as PlaneId | undefined;
    let exp = loadExperimentState(rootDir);
    if (!exp || goalOpt) {
      const goal = goalOpt ?? `Experiment ${slug}`;
      const brief = await generateExperimentBrief({ rootDir, goal, planeOverride: planeOpt });
      exp = {
        version: 1,
        slug,
        createdAt: new Date().toISOString(),
        goal,
        plane: brief.recommendedPlane,
        brief,
        allowedNewCoreFiles: [],
      };
    }
    const wtPath = path.join(os.tmpdir(), `metahuman-exp-${slug}`);
    const branchName = `exp/${slug}`;
    if (existsSync(wtPath)) {
      console.error(`Worktree already exists at ${wtPath}. Resume there or discard with: ./bin/gate abort ${slug}`);
      process.exit(2);
    }
    execFileSync('git', ['worktree', 'add', '-b', branchName, wtPath, 'HEAD'], { cwd: rootDir, stdio: 'inherit' });
    exp.slug = slug;
    exp.worktreePath = wtPath;
    exp.branchName = branchName;
    saveExperimentState(rootDir, exp);
    copyLocalAgentGovernanceToWorktree(rootDir, wtPath);
    saveExperimentState(wtPath, exp);

    console.log('Linking pnpm workspace packages inside isolated worktree...');
    spawnSync('pnpm', ['install', '--prefer-offline', '--frozen-lockfile', '--ignore-scripts'], {
      cwd: wtPath,
      stdio: 'inherit',
    });
    console.log(`\nIsolated worktree ready: ${wtPath} (branch: ${branchName})`);
    console.log(`Run all edits and tests inside ${wtPath}; main remains untouched.`);
    return;
  }

  if (cmd === 'abort') {
    const slug = rest[0]?.replace(/[^a-zA-Z0-9_-]/g, '');
    if (!slug) {
      console.error('Usage: ./bin/gate abort <slug>');
      process.exit(2);
    }
    const wtPath = path.join(os.tmpdir(), `metahuman-exp-${slug}`);
    const branchName = `exp/${slug}`;
    spawnSync('git', ['worktree', 'remove', '--force', wtPath], { cwd: rootDir, stdio: 'inherit' });
    spawnSync('git', ['branch', '-D', branchName], { cwd: rootDir, stdio: 'inherit' });
    if (existsSync(wtPath)) rmSync(wtPath, { recursive: true, force: true });
    console.log(`Aborted and cleaned isolated experiment ${slug}.`);
    return;
  }

  if (cmd === 'verify') {
    const staged = rest.includes('--staged');
    const fast = rest.includes('--fast');
    const result = runDeterministicVerify(rootDir, { staged, fast });
    if (!result.ok) {
      console.error('=== ./bin/gate verify: REJECTED ===');
      for (const err of result.errors) console.error(`- ${err}\n`);
      process.exit(1);
    }
    console.log(`=== ./bin/gate verify: PASSED (${result.changedFiles.length} changed maintained file(s)) ===`);
    return;
  }

  if (cmd === 'judge') {
    const staged = rest.includes('--staged');
    const offlineDeterministic = rest.includes('--offline-deterministic');
    const verifyRes = runDeterministicVerify(rootDir, { staged });
    if (!verifyRes.ok) {
      console.error('=== ./bin/gate judge: DETERMINISTIC CONTROLS FAILED ===');
      for (const err of verifyRes.errors) console.error(`- ${err}\n`);
      process.exit(1);
    }

    const changes = collectGitChanges(rootDir, staged ? 'staged' : 'working');
    if (changes.changedFiles.length === 0) {
      console.log('=== ./bin/gate judge: CLEAN (no maintained source changes to judge) ===');
      return;
    }

    const exp = loadExperimentState(rootDir);
    let judgePassed = true;
    let judgeSummary = 'Deterministic controls passed (offline-deterministic mode).';

    if (!offlineDeterministic) {
      const verdict = await runAdversarialJudge({
        rootDir,
        diffText: changes.diffText,
        changedFiles: changes.changedFiles,
        goal: exp?.goal,
        plane: exp?.plane,
      });
      judgePassed = verdict.verdict === 'PASS';
      judgeSummary = verdict.summary;
      console.log(`=== Adversarial Judge (${verdict.judgeModel}, cbm=${verdict.cbmAvailable}): ${verdict.verdict} ===`);
      console.log(`Summary: ${verdict.summary}`);
      for (const v of verdict.violations) {
        console.error(`  [${v.rule}] ${v.file}: ${v.explanation}\n    Fix: ${v.remediation}`);
      }
    }

    mkdirSync(stateDir(rootDir), { recursive: true });
    const receipt: GateVerdictReceipt = {
      version: 1,
      recordedAt: new Date().toISOString(),
      diffHash: changes.diffHash,
      changedFiles: changes.changedFiles,
      verifyPassed: true,
      judgePassed,
      judgeSummary,
    };
    writeFileSync(receiptFile(rootDir), `${JSON.stringify(receipt, null, 2)}\n`, 'utf8');

    if (!judgePassed) process.exit(1);
    return;
  }

  if (cmd === 'check-receipt') {
    const staged = rest.includes('--staged');
    const changes = collectGitChanges(rootDir, staged ? 'staged' : 'working');
    if (changes.changedFiles.length === 0) return;

    const recPath = receiptFile(rootDir);
    if (!existsSync(recPath)) {
      console.error('Missing `./bin/gate judge` receipt for current changes. Run `./bin/gate judge` before completing or committing.');
      process.exit(1);
    }
    const rec = JSON.parse(readFileSync(recPath, 'utf8')) as GateVerdictReceipt;
    if (!rec.verifyPassed || !rec.judgePassed || rec.diffHash !== changes.diffHash) {
      console.error('Stale or rejected `./bin/gate judge` receipt (diff changed since last review). Run `./bin/gate judge` again.');
      process.exit(1);
    }
    console.log(`Verified fresh PASS receipt (${rec.recordedAt}).`);
    return;
  }

  console.error(`Unknown gate command: ${cmd}`);
  printUsage();
  process.exit(2);
}

const isDirectRun = process.argv[1] !== undefined
  && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
