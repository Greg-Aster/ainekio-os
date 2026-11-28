/**
 * Locked Golden Qualification Suite
 *
 * Protected by docs/technical/qualification-lock.json and enforced by
 * scripts/check-architecture.ts (locked-qualification-tampered).
 *
 * Agents MUST NOT weaken, skip, or edit this file to make broken code pass.
 * Only the Installation Owner may update and relock it via:
 *   pnpm qualification:relock
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  selectActivatedOperations,
  type ActivationUpdate,
} from '@metahuman/core/active-operator';
import { AGENT_CATALOG_DEFINITIONS } from '@metahuman/core/agent-catalog-definitions';
import {
  buildLiveArchitectureSnapshot,
  evaluateArchitectureGate,
  routeRequest,
} from '@metahuman/core/api';
import { prepareEnvironmentCommand } from '@metahuman/core/environment-interface';
import { findMissingExecutors } from '@metahuman/core/graph-runtime';
import { ROOT } from '@metahuman/core/paths';

test('Gate 1: Reactive mode stays dormant and Desire Agent is never timer-driven or reactive-enabled', () => {
  const sampleUpdates: ActivationUpdate[] = [
    {
      operationId: 'curiosity',
      activation: 85,
      reason: 'idle curiosity',
      instruction: 'ask a question',
    },
    {
      operationId: 'desire-checkin',
      activation: 100,
      reason: 'urgent review',
      instruction: 'check desire progress',
      target: { kind: 'desire', desireId: 'd-1', operation: 'checkin' },
    },
  ];

  // Reactive mode must select zero autonomous operations regardless of activation score.
  assert.deepEqual(selectActivatedOperations(sampleUpdates, 'reactive'), []);
  // Semi mode admits only activation === 100.
  assert.deepEqual(
    selectActivatedOperations(sampleUpdates, 'semi').map(u => u.operationId),
    ['desire-checkin'],
  );
  // Full mode selects the single highest positive activation.
  assert.deepEqual(
    selectActivatedOperations(sampleUpdates, 'full').map(u => u.operationId),
    ['desire-checkin'],
  );

  // Desire Agent must remain manual and restricted to semi/full in both catalog and etc/agents.json.
  const catalogDesire = AGENT_CATALOG_DEFINITIONS['desire-agent'];
  assert.ok(catalogDesire, 'desire-agent must exist in AGENT_CATALOG_DEFINITIONS');
  assert.equal(catalogDesire.defaultTrigger?.type, 'manual');

  const agentsCfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'etc/agents.json'), 'utf8')) as {
    agents: Record<string, { type?: string; handler?: string; allowedModes?: string[] }>;
  };
  assert.equal(agentsCfg.agents['desire-agent']?.type, 'manual');
  assert.equal(agentsCfg.agents['desire-agent']?.handler, 'agent.desire-generator');
  assert.deepEqual(agentsCfg.agents['desire-agent']?.allowedModes, ['semi', 'full']);

  // Robot-operator child stimuli must never run on standalone Trigger Manager intervals.
  for (const [agentId, entry] of Object.entries(agentsCfg.agents)) {
    const def = AGENT_CATALOG_DEFINITIONS[agentId];
    if (def?.parentIds?.includes('robot-operator')) {
      assert.notEqual(
        entry.type,
        'interval',
        `robot-operator stimulus ${agentId} must not be scheduled on an independent interval timer`,
      );
    }
  }
});

test('Gate 2: Every maintained cognitive graph resolves all node executors and Core handlers stay registered', () => {
  const graphsDir = path.join(ROOT, 'etc/cognitive-graphs');
  const graphFiles = fs.readdirSync(graphsDir).filter(file => file.endsWith('.json')).sort();
  assert.ok(graphFiles.length > 0, 'etc/cognitive-graphs must contain workflow definitions');

  for (const file of graphFiles) {
    const graph = JSON.parse(fs.readFileSync(path.join(graphsDir, file), 'utf8'));
    assert.ok(Array.isArray(graph.nodes), `${file} must have a nodes array`);
    assert.ok(Array.isArray(graph.edges), `${file} must have an edges array`);
    const missing = findMissingExecutors(graph);
    assert.deepEqual(
      missing,
      [],
      `${file} has nodes with missing executors: ${JSON.stringify(missing)}`,
    );
  }

  const snapshot = buildLiveArchitectureSnapshot({ rootDir: ROOT });
  const registeredHandlers = new Set(
    (snapshot.liveByNode.TASKS?.items ?? []).map(item => item.label),
  );
  for (const required of [
    'tts.robot-speech',
    'graph.resume',
    'environment.observation',
    'chat.persona',
    'chat.response-pipeline',
    'agency.desire-checkin',
    'agency.desire-execute',
    'agency.desire-outcome-review',
    'workflow.robot-autonomy-controller',
    'workflow.sleep',
  ]) {
    assert.ok(registeredHandlers.has(required), `ExecutionEngine missing required handler: ${required}`);
  }
});

test('Gate 3: Architecture map covers all agents/services with zero stale paths and owner-locked API', async () => {
  const gate = evaluateArchitectureGate({ rootDir: ROOT });
  const nonLockViolations = gate.violations.filter(v => v.rule !== 'locked-qualification-tampered');
  assert.deepEqual(
    nonLockViolations,
    [],
    `Architecture map or autonomy policy drifted: ${JSON.stringify(nonLockViolations, null, 2)}`,
  );

  const guestRes = await routeRequest({
    method: 'GET',
    path: '/api/architecture/live',
    user: { userId: 'g', username: 'guest', role: 'guest', isAuthenticated: true },
  });
  assert.equal(guestRes.status, 403);
});

test('Gate 4: Core environment command preparation aligns with Ainekio Python adapter translation', () => {
  const sessionId = 'qualification-session-01';
  const canonicalActions = [
    prepareEnvironmentCommand({ type: 'move', direction: 'forward', forward: 60, turn: 0, durationMs: 1000, sessionId }, { sessionId }),
    prepareEnvironmentCommand({ type: 'stop', sessionId }, { sessionId }),
    prepareEnvironmentCommand({ type: 'captureImage', sessionId }, { sessionId }),
    prepareEnvironmentCommand({ type: 'requestMotion', description: 'Wave hello gently.', sessionId }, { sessionId }),
    prepareEnvironmentCommand({ type: 'faceExpression', expression: 'happy', sessionId }, { sessionId }),
  ];

  for (const prepared of canonicalActions) {
    assert.equal(prepared.type, 'environment_command');
    assert.equal(prepared.handler, 'environment.command');
    assert.equal(prepared.input.sessionId, sessionId);
  }

  const ainekioMaster = path.resolve(ROOT, '../Ainekio/Master');
  const ainekioSlaveSoftware = path.resolve(ROOT, '../Ainekio/Slave/software');
  if (fs.existsSync(path.join(ainekioMaster, 'gateway/environment_adapter/translation.py'))) {
    const payloads = JSON.stringify(canonicalActions.map(cmd => cmd.input));
    const pyCheck = execFileSync(
      'python3',
      [
        '-c',
        [
          'import json, sys',
          `sys.path[:0] = [${JSON.stringify(ainekioMaster)}, ${JSON.stringify(ainekioSlaveSoftware)}]`,
          'from gateway.environment_adapter.translation import translate_environment_action',
          'items = json.loads(sys.argv[1])',
          'results = [translate_environment_action(item, model="v2-12servo") is not None for item in items]',
          'print(json.dumps(results))',
        ].join('; '),
        payloads,
      ],
      { encoding: 'utf8' },
    ).trim();
    assert.deepEqual(
      JSON.parse(pyCheck),
      canonicalActions.map(() => true),
      'Every canonical prepared Core environment command must translate cleanly in Body Control',
    );
  }
});
