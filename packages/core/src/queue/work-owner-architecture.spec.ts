import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from '../storage/paths.js';

function source(relativePath: string): string {
  return fs.readFileSync(path.join(ROOT, relativePath), 'utf8');
}

assert.ok(
  !source('packages/core/src/api/handlers/unified-queue.ts').includes('userTaskExecutions'),
  'unified-queue API must not own chat execution state',
);

assert.ok(
  !fs.existsSync(path.join(ROOT, 'packages/core/src/nodes/active-operator/task-execution.node.ts')),
  'legacy direct execution node must be deleted',
);

assert.ok(
  !fs.existsSync(path.join(ROOT, 'packages/core/src/active-operator/unified-queue.ts')),
  'legacy Active Operator queue must be deleted',
);

for (const removedPath of [
  'packages/core/src/active-operator/task-executor.ts',
  'packages/core/src/active-operator/service-manager.ts',
  'packages/core/src/agent-scheduler.ts',
  'packages/core/src/mobile-handlers/mobile-scheduler.ts',
  'packages/core/src/vector-index-queue.ts',
  'packages/core/src/active-operator/operator-policy-service.ts',
  'packages/core/src/active-operator/policy-contract.ts',
  'packages/core/src/queue/operator-policy-handler.ts',
  'packages/core/src/nodes/active-operator/operator-policy-context.node.ts',
  'packages/core/src/nodes/active-operator/operator-policy-decision.node.ts',
  'packages/core/src/nodes/active-operator/operator-policy-gate.node.ts',
  'packages/core/src/nodes/agency/outcome-reviewer.node.ts',
  'packages/server/src/queue/index.ts',
  'etc/cognitive-graphs/operator-policy.json',
  'etc/cognitive-graphs/outcome-reviewer.json',
  'etc/cognitive-graphs/lizard-brain.json',
  'packages/core/src/api/handlers/adapters.ts',
  'apps/site/src/components/SystemControls.svelte',
  'apps/site/src/components/AdapterDashboard.svelte',
]) {
  assert.ok(!fs.existsSync(path.join(ROOT, removedPath)), `superseded owner must be deleted: ${removedPath}`);
}

assert.ok(
  !source('packages/core/src/queue/trigger-manager.ts').includes('this.queueManager.pause()'),
  'timer admission must not pause the global coordinator',
);

assert.ok(
  !source('packages/core/src/mobile-handlers/mobile-agents.ts').includes('registerTrigger')
    && !source('brain/mobile-agents.ts').includes('intervalSeconds'),
  'mobile executors must not create a second trigger schedule',
);

const agentTriggerSource = source('packages/core/src/nodes/thought/agent-trigger.node.ts');
assert.ok(
  agentTriggerSource.includes('submitAgentFollowOn')
    && !agentTriggerSource.includes('child_process')
    && !agentTriggerSource.includes('spawn(')
    && !agentTriggerSource.includes('execFile('),
  'agent trigger node must delegate follow-on work through durable submitAgentFollowOn rather than ad-hoc process spawning',
);

assert.ok(
  !fs.existsSync(path.join(ROOT, 'apps/site/src/components/SchedulerSettings.svelte')),
  'duplicate Scheduler settings surface must be removed',
);

assert.ok(
  !fs.existsSync(path.join(ROOT, 'brain/services/scheduler-service.ts'))
    && fs.existsSync(path.join(ROOT, 'brain/services/maintenance-service.ts')),
  'maintenance process must not claim scheduling ownership',
);

const triggerCatalogSource = source('etc/agents.json');
assert.ok(
  !triggerCatalogSource.includes('runOnBoot')
    && !triggerCatalogSource.includes('autoRestart')
    && !triggerCatalogSource.includes('"services"'),
  'finite trigger catalog must not own service boot or restart lifecycle',
);

assert.ok(
  source('etc/services.json').includes('startOnSystemBoot'),
  'persistent service lifecycle must have its own configuration owner',
);
assert.ok(
  source('brain/agents/environment-bridge/core.ts').includes("'etc', 'services.json'")
    && !source('brain/agents/environment-bridge/core.ts').includes("'etc', 'agents.json'"),
  'Environment Bridge runtime configuration must come from the persistent service owner',
);
assert.ok(
  source('packages/core/src/infrastructure/event-bus/client.ts').includes('_socket?.unref?.()')
    && source('packages/core/src/agents/agent-process-runner.ts').includes('child.stdout')
    && source('packages/cli/src/main.ts').includes('detached: true'),
  'service startup and event-bus observability must not leave a hidden terminal owner',
);

for (const finiteUiPath of [
  'apps/site/src/components/AuthGate.svelte',
  'apps/site/src/components/MemoryControls.svelte',
  'apps/site/src/components/SyncManager.svelte',
  'apps/site/src/components/TaskManager.svelte',
]) {
  assert.ok(
    !source(finiteUiPath).includes('/api/agents/run'),
    `finite UI work must not use the process runner: ${finiteUiPath}`,
  );
}

assert.ok(
  source('apps/site/src/components/AgentMonitor.svelte').includes('/api/agents/run')
    && source('packages/core/src/api/handlers/agent.ts').includes("catalogAgent.lifecycle === 'service'")
    && source('packages/core/src/api/handlers/agent.ts').includes("catalogAgent.owner === 'robot-operator'")
    && source('packages/core/src/api/handlers/agent.ts').includes('system.enqueueRobotOperatorChild')
    && source('packages/core/src/api/handlers/agent.ts').includes('system.enqueueFiniteAgent'),
  'Agent Monitor control must derive lifecycle ownership from Agent Catalog and send finite work through the coordinator',
);

assert.ok(
  source('packages/core/src/queue/queue-system.ts').includes('eventBus.subscribe'),
  'configured event triggers must be attached once to the canonical event bus',
);

assert.ok(
  !source('packages/core/src/api/handlers/active-operator.ts').includes("case 'toggle'"),
  'Active Operator control must use explicit three-state mode changes',
);

const agencyHandler = source('packages/core/src/api/handlers/agency.ts');
assert.ok(
  agencyHandler.includes('submitDesireAgent')
    && !agencyHandler.includes("handler: 'agency.desire-checkin'")
    && !agencyHandler.includes('/api/active-operator/queue'),
  'desire owner actions must use the sole Desire Agent admission contract',
);
assert.ok(
  source('packages/core/src/coordinator/register-domain-handlers.ts').includes("registerDefaultWorkHandler('agency.desire-checkin'"),
  'desire check-in work must have one coordinator-owned executor',
);

assert.ok(
  !source('packages/core/src/environment-interface/store.ts').includes('queuedActions'),
  'environment state must not own an executable action queue',
);

assert.ok(
  !fs.existsSync(path.join(ROOT, 'packages/core/src/environment-interface/coordinator.ts')),
  'environment graph execution must not use a private promise-chain coordinator',
);

assert.ok(
  !source('packages/core/src/api/handlers/environment-bridge.ts').includes('runGraph('),
  'environment transport must not execute the graph directly',
);

assert.ok(
  source('packages/core/src/queue/execution-engine.ts').includes("registerHandler('environment.observation'"),
  'environment observations must execute through a registered coordinator handler',
);

assert.ok(
  source('packages/core/src/queue/queue-system.ts').includes('if (!isWorkCoordinatorOwner())'),
  'only an explicitly claimed server or mobile owner may start a coordinator',
);

assert.ok(
  source('packages/core/src/queue/queue-system.ts').includes('if (!started)'),
  'startup failure must be surfaced rather than returning a stopped coordinator',
);

assert.ok(
  !source('packages/core/src/memory/memory.ts').includes('getQueueSystem().enqueue'),
  'memory producers in CLI and brain processes must not create process-local coordinator ledgers',
);

assert.ok(
  source('packages/core/src/memory/memory.ts').includes('submitCoordinatorWork'),
  'memory index work must use the server-owned coordinator handoff',
);

assert.ok(
  source('packages/core/src/queue/execution-engine.ts').includes("registerHandler('vector.index-build'")
    && source('packages/core/src/queue/execution-engine.ts').includes('refreshMemoryIndex'),
  'full vector-index reconciliation must execute behind its canonical coordinator handler',
);

const vectorIndexSource = source('packages/core/src/memory/vector-index.ts');
assert.ok(
  vectorIndexSource.includes('callEmbeddings')
    && !vectorIndexSource.includes('embedText(')
    && vectorIndexSource.includes("from 'better-sqlite3'")
    && vectorIndexSource.includes('function openIndex(')
    && vectorIndexSource.includes('db.transaction('),
  'the vector index owner must use the configured embedding route without fallback and persist index state transactionally in SQLite',
);

for (const indexAdmissionPath of [
  'packages/cli/src/main.ts',
  'packages/core/src/api/handlers/vector-index.ts',
]) {
  const contents = source(indexAdmissionPath);
  assert.ok(
    contents.includes('submitMemoryIndexRefresh') && !contents.includes('buildMemoryIndex'),
    `index rebuild admission must use the coordinator contract: ${indexAdmissionPath}`,
  );
}

assert.ok(
  !fs.existsSync(path.join(ROOT, 'brain/agents/auto-indexer'))
    && !source('etc/agents.json').includes('auto-indexer')
    && !source('packages/core/src/agents/agent-catalog-definitions.ts').includes('auto-indexer'),
  'the superseded Auto Indexer agent facade and registration must stay deleted',
);

assert.equal(
  JSON.parse(source('etc/queue.json')).lanes['vector-index'].maxConcurrent,
  1,
  'vector index reads and writes must use an exclusive resource lane',
);

assert.ok(
  source('packages/core/src/queue/sleep-workflow.ts').includes("handler: 'vector.index-build'")
    && !source('apps/site/src/components/MemoryControls.svelte').includes('setTimeout(() => {\n            buildIndex()'),
  'Sleep and UI index refreshes must use durable coordinator admission instead of an agent or browser timer',
);

assert.ok(
  source('packages/core/src/api/router.ts').includes("pattern: '/api/internal/work-coordinator/enqueue'")
    && source('apps/site/src/pages/api/[...path].ts').includes('export const ALL = astroHandler'),
  'the server-owned coordinator handoff must be registered in Core and use the shared Site transport',
);

const managerSource = source('packages/core/src/queue/unified-queue-manager.ts');
for (const legacyImportPath of [
  'normalizeImportedTask',
  'task.queuedAt',
  'task.payload',
  'task.resourceLane',
  'task.retryCount',
  'task.maxRetries',
  'dequeue(taskId',
]) {
  assert.ok(!managerSource.includes(legacyImportPath), `legacy queue compatibility path must be removed: ${legacyImportPath}`);
}

assert.ok(
  !source('packages/core/src/queue/types.ts').includes('payload: Record<string, any>;'),
  'new work submissions must use the canonical input field',
);

for (const staleCompatibilityToken of [
  'isActiveOperatorEnabled',
  'markProposalExecuted',
]) {
  assert.ok(
    !source('packages/core/src/index.ts').includes(staleCompatibilityToken),
    `unused root compatibility export must be removed: ${staleCompatibilityToken}`,
  );
}

console.log('work owner architecture contract passed');
