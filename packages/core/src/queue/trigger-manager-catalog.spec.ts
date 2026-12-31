import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { systemPaths } from '../storage/path-builder.js';
import { ExecutionEngine } from './execution-engine.js';
import { TriggerConfigService } from './trigger-config-service.js';
import { TriggerManager } from './trigger-manager.js';
import { UnifiedQueueManager } from './unified-queue-manager.js';

const queue = new UnifiedQueueManager();
const engine = new ExecutionEngine({}, queue);
const manager = new TriggerManager(queue);
const read = new TriggerConfigService(path.join(systemPaths.etc, 'agents.json')).load(false);

for (const [agentId, config] of Object.entries(read.config.agents)) {
  if (config.lifecycle !== 'service' && config.handler.startsWith('agent.')) {
    engine.registerAgentHandler(agentId, config.handler);
  }
}
manager.setHandlerInspector(config => ({
  registered: engine.hasHandler(config.handler),
  sourceResolvable: config.handler.startsWith('agent.')
    ? engine.isAgentSourceResolvable(config.id)
    : engine.hasHandler(config.handler),
}));
manager.applyConfig(read);

const snapshot = manager.getSnapshot();
assert.equal(snapshot.config.persistedRevision, snapshot.config.runtimeRevision);
assert.deepEqual(snapshot.healthFindings, [], `trigger catalog health findings: ${snapshot.healthFindings.join(', ')}`);
assert.equal(snapshot.triggers.some(trigger => trigger.lifecycle === 'service'), false);
for (const child of ['robot-autonomy-controller']) {
  assert.equal(
    snapshot.triggers.some(trigger => trigger.id === child),
    false,
    `${child} is owned by Robot Operator and must not enter Trigger Manager runtime`,
  );
  assert.equal(read.config.agents[child]?.runtimeOwner, 'robot-operator');
}
for (const retired of ['robot-status', 'robot-goal-review', 'audio-organizer']) {
  assert.equal(retired in read.config.agents, false, `${retired} is retired and must not remain in etc/agents.json`);
  assert.equal(snapshot.triggers.some(trigger => trigger.id === retired), false);
}

const serviceConfig = JSON.parse(fs.readFileSync(path.join(systemPaths.etc, 'services.json'), 'utf8')) as {
  services: Record<string, { startOnSystemBoot?: boolean }>;
};
assert.deepEqual(
  Object.entries(serviceConfig.services)
    .filter(([, service]) => service.startOnSystemBoot)
    .map(([id]) => id)
    .sort(),
  ['environment-bridge', 'maintenance-service', 'robot-operator'],
);

manager.dispose();
console.log(`trigger manager catalog contract passed (${snapshot.triggers.length} finite triggers)`);
