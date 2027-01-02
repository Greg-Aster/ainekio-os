import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  checkPlaneIsolation,
  classifyIsolatedPlane,
  findUnapprovedNewCoreFiles,
} from './architecture-gate.js';
import {
  checkCorePublicSurface,
  writeCorePublicSurfaceLock,
} from './core-public-surface.js';

function makeTempRoot(): { rootDir: string; cleanup: () => void } {
  const rootDir = mkdtempSync(path.join(tmpdir(), 'arch-gate-spec-'));
  return {
    rootDir,
    cleanup: () => rmSync(rootDir, { recursive: true, force: true }),
  };
}

function writeRel(rootDir: string, rel: string, content: string): void {
  const abs = path.join(rootDir, rel);
  mkdirSync(path.dirname(abs), { recursive: true });
  writeFileSync(abs, content, 'utf8');
}

test('checkPlaneIsolation allows single-plane edits and rejects cross-plane mixing', () => {
  assert.equal(classifyIsolatedPlane('packages/core/src/queue/queue-system.ts'), 'engine-queue');
  assert.equal(classifyIsolatedPlane('packages/core/src/environment-interface/active-task.ts'), 'embodied-environment');
  assert.equal(classifyIsolatedPlane('packages/core/src/subconscious-governor/index.ts'), 'autonomy-agency');
  assert.equal(classifyIsolatedPlane('apps/site/src/components/ChatInterface.svelte'), 'site-ui');

  const clean = checkPlaneIsolation([
    'packages/core/src/environment-interface/active-task.ts',
    'brain/agents/environment-bridge/core-lifecycle.spec.ts',
    'scripts/architecture-gate.ts',
  ]);
  assert.equal(clean.ok, true);

  const mixed = checkPlaneIsolation([
    'packages/core/src/queue/queue-system.ts',
    'apps/site/src/components/QueuePanel.svelte',
  ]);
  assert.equal(mixed.ok, false);
  assert.match(mixed.message ?? '', /Multi-plane violation/);
});

test('findUnapprovedNewCoreFiles blocks net-new production .ts files in Core while allowing specs and owner overrides', () => {
  const added = [
    'packages/core/src/subconscious-governor/new-cooldown-manager.ts',
    'packages/core/src/subconscious-governor/neural-kernel.spec.ts',
    'scripts/architecture-gate.ts',
  ];
  assert.deepEqual(findUnapprovedNewCoreFiles(added), [
    'packages/core/src/subconscious-governor/new-cooldown-manager.ts',
  ]);
  assert.deepEqual(
    findUnapprovedNewCoreFiles(added, ['packages/core/src/subconscious-governor/new-cooldown-manager.ts']),
    [],
  );
});

test('checkCorePublicSurface catches deleted public capability exports and unapproved added exports', () => {
  const fixture = makeTempRoot();
  try {
    writeRel(
      fixture.rootDir,
      'packages/core/package.json',
      JSON.stringify({
        name: '@metahuman/core',
        exports: {
          '.': './src/index.ts',
          './governor': './src/governor/index.ts',
        },
      }),
    );
    writeRel(
      fixture.rootDir,
      'packages/core/src/governor/index.ts',
      [
        'export type GovernorConfig = { hz: number };',
        'export function runSubconsciousStep(): number { return 1; }',
        'export const DEFAULT_GOVERNOR_HZ = 5;',
      ].join('\n'),
    );
    writeRel(
      fixture.rootDir,
      'packages/core/src/index.ts',
      'export * from "./governor/index.js";\nexport function bootCore() {}\n',
    );

    const lock = writeCorePublicSurfaceLock(fixture.rootDir);
    assert.deepEqual(lock.subpaths['./governor'], ['DEFAULT_GOVERNOR_HZ', 'runSubconsciousStep']);
    assert.deepEqual(lock.subpaths['.'], ['bootCore', 'DEFAULT_GOVERNOR_HZ', 'runSubconsciousStep']);
    assert.deepEqual(checkCorePublicSurface(fixture.rootDir, { checkAddedExports: true }), []);

    // Simulate a cleanup agent deleting a useful public capability and a patch agent adding sprawl
    writeRel(
      fixture.rootDir,
      'packages/core/src/governor/index.ts',
      [
        'export type GovernorConfig = { hz: number };',
        'export const DEFAULT_GOVERNOR_HZ = 5;',
        'export function hackyCooldownHelper() {}',
      ].join('\n'),
    );

    const drift = checkCorePublicSurface(fixture.rootDir, { checkAddedExports: true });
    assert.ok(drift.some((v) => v.rule === 'core-public-surface-drift' && v.message.includes('runSubconsciousStep')));
    assert.ok(drift.some((v) => v.rule === 'core-public-surface-added' && v.message.includes('hackyCooldownHelper')));
  } finally {
    fixture.cleanup();
  }
});
