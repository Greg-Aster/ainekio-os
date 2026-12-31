import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  checkCanonicalDocBrokenPaths,
  checkCognitiveGraphInventoryDrift,
  checkCompanionTtsAndInnerContract,
  checkSelectiveThinkingContract,
} from './check-architecture.js';
import { loadMaintainedSourcePolicy, type MaintainedSourcePolicy } from './maintained-source-policy.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function makeTempFixture(): { baseDir: string; rootDir: string; ainekioDir: string; cleanup: () => void } {
  const baseDir = mkdtempSync(path.join(tmpdir(), 'check-architecture-spec-'));
  const rootDir = path.join(baseDir, 'metahuman');
  const ainekioDir = path.join(baseDir, 'Ainekio');
  mkdirSync(rootDir, { recursive: true });
  mkdirSync(ainekioDir, { recursive: true });
  return {
    baseDir,
    rootDir,
    ainekioDir,
    cleanup: () => rmSync(baseDir, { recursive: true, force: true }),
  };
}

function writeFixtureFile(rootDir: string, relPath: string, content: string): void {
  const full = path.join(rootDir, relPath);
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, content, 'utf8');
}

const samplePolicy: MaintainedSourcePolicy = {
  version: 1,
  default: 'include-tracked-existing',
  includePaths: [],
  excludePaths: ['docs/audit-scratchpad.md'],
  excludePrefixes: ['apps/code-oss/', 'apps/mobile/'],
  excludeDirectoryNames: [],
  excludeFilenameMarkers: [],
  excludeExtensions: [],
};

test('canonical-doc-broken-path catches missing repo & Ainekio paths while ignoring placeholders, wildcards, and policy-excluded paths', () => {
  const fixture = makeTempFixture();
  try {
    writeFixtureFile(fixture.rootDir, 'etc/cognitive-graphs/environment-mode.json', '{}');
    writeFixtureFile(fixture.rootDir, 'packages/core/src/models/model-roles.ts', 'export const ROLES = [];');
    writeFixtureFile(fixture.ainekioDir, 'tests/test_action_receipts.py', '');

    writeFixtureFile(
      fixture.rootDir,
      'docs/robot/COMPANION_BEHAVIOR.md',
      [
        '# Companion',
        '- Valid link: [Env](../../etc/cognitive-graphs/environment-mode.json#L1-L5)',
        '- Valid code: `packages/core/src/models/model-roles.ts`',
        '- Valid Ainekio link: [Receipts](../../../Ainekio/tests/test_action_receipts.py)',
        '- Ignored wildcard: `etc/cognitive-graphs/*.json`',
        '- Ignored placeholder: `profiles/<profile>/etc/voice.json`',
        '- Ignored excluded: `apps/code-oss` and `apps/mobile` and `docs/audit-scratchpad.md`',
        '- Ignored URL: https://example.com/packages/core/src/missing.ts',
        '```sh',
        'cat packages/core/src/only-in-code-fence.ts',
        '```',
        '- Broken link: [Deleted Goal Review](../../etc/cognitive-graphs/robot-goal-review-mode.json)',
        '- Broken code path: `packages/core/src/deleted-owner.ts`',
        '- Broken Ainekio path: `../Ainekio/Emulator/tests/test_deleted.py`',
      ].join('\n'),
    );

    const violations = checkCanonicalDocBrokenPaths(fixture.rootDir, {
      policy: samplePolicy,
      docs: ['docs/robot/COMPANION_BEHAVIOR.md'],
      ainekioRoot: fixture.ainekioDir,
    });

    assert.equal(violations.length, 3, `Expected 3 broken path violations, got: ${JSON.stringify(violations)}`);
    assert.ok(violations.every((v) => v.rule === 'canonical-doc-broken-path'));
    assert.ok(violations.some((v) => v.message.includes('robot-goal-review-mode.json')));
    assert.ok(violations.some((v) => v.message.includes('packages/core/src/deleted-owner.ts')));
    assert.ok(violations.some((v) => v.message.includes('../Ainekio/Emulator/tests/test_deleted.py')));
  } finally {
    fixture.cleanup();
  }
});

test('cognitive-graph-inventory-drift catches undocumented graphs and deleted phantom graphs', () => {
  const fixture = makeTempFixture();
  try {
    writeFixtureFile(fixture.rootDir, 'etc/cognitive-graphs/environment-mode.json', '{}');
    writeFixtureFile(fixture.rootDir, 'etc/cognitive-graphs/undocumented-mode.json', '{}');
    writeFixtureFile(
      fixture.rootDir,
      'etc/cognitive-graphs/README.md',
      [
        '# Cognitive Graphs',
        '- `environment-mode.json`: active',
        '- `robot-goal-review-mode.json`: stale deleted reference',
      ].join('\n'),
    );

    const violations = checkCognitiveGraphInventoryDrift(fixture.rootDir);
    assert.equal(violations.length, 2, `Expected 2 inventory drift violations, got: ${JSON.stringify(violations)}`);
    assert.ok(violations.every((v) => v.rule === 'cognitive-graph-inventory-drift'));
    assert.ok(violations.some((v) => v.message.includes('undocumented-mode.json')));
    assert.ok(violations.some((v) => v.message.includes('robot-goal-review-mode.json')));

    // Fix README to match actual directory inventory.
    writeFixtureFile(
      fixture.rootDir,
      'etc/cognitive-graphs/README.md',
      [
        '# Cognitive Graphs',
        '- `environment-mode.json`: active',
        '- `undocumented-mode.json`: active',
      ].join('\n'),
    );
    assert.deepEqual(checkCognitiveGraphInventoryDrift(fixture.rootDir), []);
  } finally {
    fixture.cleanup();
  }
});

test('companion-tts-and-inner-contract enforces environment-mode nodes and single TTS node ownership', () => {
  const fixture = makeTempFixture();
  try {
    // Missing both inner_dialogue_buffer and tts nodes, plus illegal deliverTTSOutput call in another node.
    writeFixtureFile(
      fixture.rootDir,
      'etc/cognitive-graphs/environment-mode.json',
      JSON.stringify({ nodes: [{ id: 'n1', data: { nodeType: 'model_router' } }] }),
    );
    writeFixtureFile(
      fixture.rootDir,
      'packages/core/src/nodes/output/tts.node.ts',
      'export async function deliverTTSOutput() { return null; }',
    );
    writeFixtureFile(
      fixture.rootDir,
      'packages/core/src/nodes/output/tts-output-routing.spec.ts',
      'import { deliverTTSOutput } from "./tts.node.js"; void deliverTTSOutput;',
    );
    writeFixtureFile(
      fixture.rootDir,
      'packages/core/src/nodes/environment/comment-only.node.ts',
      '// Never call deliverTTSOutput directly here.\nexport const ok = true;\n',
    );
    writeFixtureFile(
      fixture.rootDir,
      'packages/core/src/nodes/environment/rogue-speaker.node.ts',
      'import { deliverTTSOutput } from "../output/tts.node.js";\nexport function speak() { return deliverTTSOutput(); }\n',
    );

    const violations = checkCompanionTtsAndInnerContract(fixture.rootDir);
    assert.equal(violations.length, 3, `Expected 3 companion contract violations, got: ${JSON.stringify(violations)}`);
    assert.ok(violations.every((v) => v.rule === 'companion-tts-and-inner-contract'));
    assert.ok(violations.some((v) => v.message.includes('inner_dialogue_buffer')));
    assert.ok(violations.some((v) => v.message.includes('"tts"')));
    assert.ok(violations.some((v) => v.file === 'packages/core/src/nodes/environment/rogue-speaker.node.ts'));

    // Repair graph and remove rogue speaker.
    writeFixtureFile(
      fixture.rootDir,
      'etc/cognitive-graphs/environment-mode.json',
      JSON.stringify({
        nodes: [
          { id: 'inner-dialogue-out', data: { nodeType: 'inner_dialogue_buffer' } },
          { id: 'tts-out', data: { nodeType: 'tts' } },
        ],
      }),
    );
    rmSync(path.join(fixture.rootDir, 'packages/core/src/nodes/environment/rogue-speaker.node.ts'));
    assert.deepEqual(checkCompanionTtsAndInnerContract(fixture.rootDir), []);
  } finally {
    fixture.cleanup();
  }
});

test('selective-thinking-contract enforces enableThinking=false defaults and dynamic enableThinking edges on both graphs', () => {
  const fixture = makeTempFixture();
  try {
    writeFixtureFile(
      fixture.rootDir,
      'etc/cognitive-graphs/environment-mode.json',
      JSON.stringify({
        nodes: [{ id: 'reasoning-model', data: { nodeType: 'model_router', properties: { enableThinking: true } } }],
        edges: [],
      }),
    );
    writeFixtureFile(
      fixture.rootDir,
      'etc/cognitive-graphs/robot-autonomy-controller-mode.json',
      JSON.stringify({
        nodes: [{ id: 'llm', data: { nodeType: 'model_router', properties: { enableThinking: true } } }],
        edges: [],
      }),
    );

    const violations = checkSelectiveThinkingContract(fixture.rootDir);
    assert.equal(violations.length, 6, `Expected 6 selective-thinking/controller violations, got: ${JSON.stringify(violations)}`);
    assert.ok(violations.every((v) => v.rule === 'selective-thinking-contract'));

    writeFixtureFile(
      fixture.rootDir,
      'etc/cognitive-graphs/environment-mode.json',
      JSON.stringify({
        nodes: [{ id: 'reasoning-model', data: { nodeType: 'model_router', properties: { enableThinking: false } } }],
        edges: [
          {
            id: 'e-init-loop-thinking',
            source: 'loop-context-init',
            sourceHandle: 'enableThinking',
            target: 'reasoning-model',
            targetHandle: 'enableThinking',
          },
          {
            id: 'e-loop-thinking-model',
            source: 'tool-wait',
            sourceHandle: 'enableThinking',
            target: 'reasoning-model',
            targetHandle: 'enableThinking',
            data: { loop: true },
          },
        ],
      }),
    );
    writeFixtureFile(
      fixture.rootDir,
      'etc/cognitive-graphs/robot-autonomy-controller-mode.json',
      JSON.stringify({
        nodes: [
          { id: 'salience-governor', data: { nodeType: 'salience_governor', properties: {} } },
          { id: 'activation-dispatch', data: { nodeType: 'active_operator_dispatch', properties: {} } },
        ],
        edges: [
          {
            id: 'e-governor-dispatch-assessment',
            source: 'salience-governor',
            sourceHandle: 'assessment',
            target: 'activation-dispatch',
            targetHandle: 'assessment',
          },
        ],
      }),
    );

    assert.deepEqual(checkSelectiveThinkingContract(fixture.rootDir), []);
  } finally {
    fixture.cleanup();
  }
});

test('live repository passes all four living-architecture guardrails cleanly', () => {
  const policy = loadMaintainedSourcePolicy(REPO_ROOT);
  assert.deepEqual(checkCanonicalDocBrokenPaths(REPO_ROOT, { policy }), []);
  assert.deepEqual(checkCognitiveGraphInventoryDrift(REPO_ROOT), []);
  assert.deepEqual(checkCompanionTtsAndInnerContract(REPO_ROOT), []);
  assert.deepEqual(checkSelectiveThinkingContract(REPO_ROOT), []);
});
