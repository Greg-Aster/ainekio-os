import assert from 'node:assert/strict';
import { mock } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-trigger-manager-'));
process.env.METAHUMAN_ROOT = tempRoot;

const { eventBus } = await import('../infrastructure/event-bus/client.js');
eventBus.disconnect();
const { registerProfileStorageConfigGetter } = await import('../storage/path-builder.js');
const { setAuditEnabled } = await import('../system/audit.js');
const { createUser } = await import('../auth/users.js');
const { recordSystemActivity } = await import('../system/system-activity.js');
const { TriggerManager } = await import('./trigger-manager.js');
const { TriggerConfigService } = await import('./trigger-config-service.js');
type TriggerManagerConfig = import('./trigger-config-service.js').TriggerManagerConfig;
const { UnifiedQueueManager } = await import('./unified-queue-manager.js');

const configPath = path.join(tempRoot, 'agents.json');
registerProfileStorageConfigGetter(username => {
  const profilePath = path.join(tempRoot, 'profiles', username);
  fs.mkdirSync(profilePath, { recursive: true });
  return { path: profilePath, type: 'internal' };
});

const ownerUser = createUser('owner', 'owner-secret-password-123!', 'owner');
const standardUser = createUser('standard-member', 'member-secret-password-123!', 'standard');
let simulatedActiveUser: { username: string; role: string } | null = { username: ownerUser.username, role: ownerUser.role };
const getActiveUser = () => simulatedActiveUser;

const config: TriggerManagerConfig = {
  version: '1.0.0',
  revision: 1,
  globalSettings: {
    pauseAll: false,
    timezone: 'UTC',
    quietHours: { enabled: false, start: '22:00', end: '08:00' },
  },
  agents: {
    'robot-autonomy-controller': {
      id: 'robot-autonomy-controller',
      enabled: true,
      type: 'manual',
      lifecycle: 'workflow',
      runtimeOwner: 'robot-operator',
      handler: 'workflow.robot-autonomy-controller',
      priority: 'low',
      allowedModes: ['semi', 'full'],
      startupPolicy: 'skip',
      maxRetries: 1,
    },
    organizer: {
      id: 'organizer',
      enabled: true,
      type: 'manual',
      lifecycle: 'scheduled-work',
      handler: 'agent.organizer',
      priority: 'normal',
      allowedModes: ['reactive', 'semi', 'full'],
      startupPolicy: 'skip',
      maxRetries: 1,
    },
    reflector: {
      id: 'reflector',
      enabled: true,
      type: 'activity',
      lifecycle: 'scheduled-work',
      handler: 'agent.reflector',
      priority: 'low',
      allowedModes: ['semi', 'full'],
      startupPolicy: 'skip',
      inactivityThreshold: 1,
      maxRetries: 1,
    },
    'curiosity-researcher': {
      id: 'curiosity-researcher',
      enabled: true,
      type: 'interval',
      lifecycle: 'scheduled-work',
      handler: 'agent.curiosity-researcher',
      priority: 'low',
      allowedModes: ['semi', 'full'],
      startupPolicy: 'skip',
      interval: 1,
      maxRetries: 0,
    },
    'event-agent': {
      id: 'event-agent',
      enabled: true,
      type: 'event',
      lifecycle: 'scheduled-work',
      handler: 'agent.event-agent',
      priority: 'normal',
      allowedModes: ['reactive', 'semi', 'full'],
      startupPolicy: 'skip',
      eventPattern: 'memory.*',
      maxRetries: 0,
    },
    mood: {
      id: 'mood',
      enabled: true,
      type: 'event',
      lifecycle: 'scheduled-work',
      handler: 'agent.mood',
      priority: 'normal',
      allowedModes: ['reactive', 'semi', 'full'],
      startupPolicy: 'skip',
      eventPattern: 'conversation.user-message.appended',
      eventCountThreshold: 10,
      eventCountField: 'userMessageCount',
      idleResetSeconds: 60,
      maxRetries: 0,
    },
    broken: {
      id: 'broken',
      enabled: true,
      type: 'manual',
      lifecycle: 'scheduled-work',
      handler: 'agent.broken',
      priority: 'normal',
      allowedModes: ['reactive', 'semi', 'full'],
      startupPolicy: 'skip',
      maxRetries: 0,
    },
  },
};

fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
setAuditEnabled(false);

try {
  const service = new TriggerConfigService(configPath);
  const queue = new UnifiedQueueManager();
  const manager = new TriggerManager(queue, undefined, { getActiveUser });
  manager.setHandlerInspector(agent => ({
    registered: agent.id !== 'broken',
    sourceResolvable: agent.id !== 'broken',
  }));
  service.subscribe(read => manager.applyConfig(read));
  const initial = service.load();

  assert.equal(initial.scope, 'system');
  assert.equal(initial.config.globalSettings.memoryContentMode, 'user');
  const beforeValidation = fs.readFileSync(configPath, 'utf8');
  service.validateUpdate({ agents: { mood: { enabled: false } } });
  assert.equal(fs.readFileSync(configPath, 'utf8'), beforeValidation, 'trigger validation must not persist its preview');
  assert.throws(
    () => service.validateUpdate({ globalSettings: { memoryContentMode: 'unsupported' } }),
    /must be all, user, or agent/,
  );
  assert.equal(manager.getSnapshot().config.runtimeRevision, 1);
  assert.equal(manager.getSnapshot().timezone, 'UTC');
  assert.equal(manager.getSnapshot().triggers.some(trigger => trigger.id === 'robot-autonomy-controller'), false);
  assert.throws(
    () => service.update({ agents: { 'robot-autonomy-controller': { enabled: false } } }, 'owner'),
    /owned by Robot Operator/i,
  );
  assert.throws(
    () => service.unregisterAgent('robot-autonomy-controller', 'owner'),
    /owned by Robot Operator/i,
  );

  const realNow = Date.now;
  try {
    for (const [timezone, schedule, now, expected] of [
      ['UTC', '02:00', '2026-10-30T02:01:00Z', '2026-10-31T02:00:00.000Z'],
      // Spring-forward DST: 02:30 in America/New_York on 2026-03-08 is skipped (01:59 EST -> 03:00 EDT); fire at first post-gap minute 03:00 EDT.
      ['America/New_York', '02:30', '2026-03-08T06:59:00Z', '2026-03-08T07:00:00.000Z'],
      ['America/Los_Angeles', '02:00', '2026-03-08T09:59:00Z', '2026-03-08T10:00:00.000Z'],
      ['America/New_York', '01:30', '2026-11-01T05:31:00Z', '2026-11-01T06:30:00.000Z'],
    ]) {
      Date.now = () => Date.parse(now);
      const daily = new TriggerManager(new UnifiedQueueManager(), {
        ...config, globalSettings: { ...config.globalSettings, timezone },
        agents: { daily: { ...config.agents.organizer,
          id: 'daily', type: 'time-of-day', schedule } },
      }, { getActiveUser });
      try {
        daily.start();
        assert.equal(daily.getTriggerState('daily')?.nextRun?.toISOString(), expected,
          'Daily scheduling preserves timezone, spring-forward post-gap and repeated-hour semantics');
      } finally { daily.dispose(); }
    }
  } finally { Date.now = realNow; }

  manager.start();
  assert.equal(manager.getSnapshot().lifecycle, 'running');
  assert.ok(manager.getSnapshot().triggers.find(trigger => trigger.id === 'curiosity-researcher')?.nextRun);
  const reactiveDue = manager.evaluateActivityTriggers(Date.now() + 2_000);
  assert.deepEqual(reactiveDue, []);
  assert.equal(manager.getSnapshot().triggers.find(trigger => trigger.id === 'reflector')?.lastSuppressionReason, 'mode:reactive');

  manager.setAutonomyMode('semi');
  const admitted = manager.evaluateActivityTriggers(Date.now() + 2_000);
  assert.equal(admitted.length, 1);
  assert.equal(queue.getTask(admitted[0])?.metadata?.producer, 'trigger-manager');

  manager.pauseAll();
  assert.equal(manager.triggerEvent('memory.updated').length, 0);
  assert.equal(manager.getSnapshot().triggers.find(trigger => trigger.id === 'event-agent')?.lastSuppressionReason, 'global-pause');
  manager.resumeAll();
  const eventTasks = manager.triggerEvent('memory.updated.detail');
  assert.equal(eventTasks.length, 1);
  assert.equal(queue.getTask(eventTasks[0])?.source, 'system');
  const nextEventTasks = manager.triggerEvent('memory.updated.again');
  assert.equal(nextEventTasks.length, 1, 'events are distinct unless an explicit debounce is configured');
  assert.notEqual(nextEventTasks[0], eventTasks[0]);

  for (let userMessageCount = 1; userMessageCount < 10; userMessageCount += 1) {
    assert.deepEqual(manager.triggerEvent('conversation.user-message.appended', {
      username: 'greggles',
      userMessageCount,
    }), []);
  }
  const moodTasks = manager.triggerEvent('conversation.user-message.appended', {
    username: 'greggles',
    userMessageCount: 10,
  });
  assert.equal(moodTasks.length, 1, 'Mood should admit work on the configured message-count boundary');
  const moodTask = queue.getTask(moodTasks[0]);
  assert.equal(moodTask?.username, 'greggles');
  assert.equal(moodTask?.type, 'mood_review');
  assert.equal(moodTask?.input.triggerData.userMessageCount, 10);
  assert.equal(moodTask?.input.triggerData.eventCount, 10);
  assert.deepEqual(manager.triggerEvent('conversation.user-message.appended', {
    username: 'greggles',
    userMessageCount: 10,
  }), [], 'replaying the same persisted message count must not duplicate Mood work');
  assert.ok(queue.claim(moodTasks[0], 'trigger-manager-spec'));
  queue.complete(moodTasks[0], true, {});
  const secondProfileMoodTasks = manager.triggerEvent('conversation.user-message.appended', {
    username: 'second-profile',
    userMessageCount: 10,
  });
  assert.equal(secondProfileMoodTasks.length, 1, 'Mood counts must be admitted independently per profile');
  assert.ok(queue.claim(secondProfileMoodTasks[0], 'trigger-manager-spec'));
  queue.complete(secondProfileMoodTasks[0], true, {});
  assert.deepEqual(manager.triggerEvent('conversation.user-message.appended', {
    username: 'greggles',
    userMessageCount: 10,
  }), [], 'a completed count must remain deduplicated after another profile is admitted');

  manager.setAutonomyMode('full');
  assert.equal(manager.getSnapshot().autonomyMode, 'full');
  await new Promise(resolve => setTimeout(resolve, 1_100));
  const intervalTask = queue.getAllTasks().find(task => task.metadata?.triggerId === 'curiosity-researcher');
  assert.ok(intervalTask, 'a due interval must be admitted in full mode');
  assert.equal(intervalTask?.metadata?.producer, 'trigger-manager');

  const updated = service.update({ agents: { reflector: { enabled: false } } }, 'test');
  assert.equal(updated.revision, 2);
  const snapshot = manager.getSnapshot();
  assert.equal(snapshot.config.persistedRevision, 2);
  assert.equal(snapshot.config.runtimeRevision, 2);
  assert.equal(snapshot.triggers.find(trigger => trigger.id === 'reflector')?.enabled, false);
  assert.deepEqual(manager.evaluateActivityTriggers(Date.now() + 5_000), []);

  assert.deepEqual(
    manager.evaluateActivityTriggers(Date.now() + 61_000),
    [],
    'idle-reset work must remain dormant outside Semi mode',
  );
  assert.equal(manager.getSnapshot().triggers.find(trigger => trigger.id === 'mood')?.lastSuppressionReason, 'mode:not-allowed');

  manager.setAutonomyMode('reactive');
  assert.deepEqual(manager.evaluateActivityTriggers(Date.now() + 61_000), []);
  assert.equal(manager.getSnapshot().triggers.find(trigger => trigger.id === 'mood')?.lastSuppressionReason, 'mode:reactive');

  manager.setAutonomyMode('semi');
  const idleTasks = manager.evaluateActivityTriggers(Date.now() + 61_000);
  assert.equal(idleTasks.length, 2, 'Mood should admit one baseline reset per idle profile');
  const idleMoodTasks = idleTasks.map(taskId => queue.getTask(taskId));
  assert.deepEqual(
    idleMoodTasks.map(task => task?.username).sort(),
    ['greggles', 'second-profile'],
  );
  for (const idleTask of idleMoodTasks) {
    assert.equal(idleTask?.metadata?.triggerId, 'mood');
    assert.deepEqual(idleTask?.input.args, ['--baseline']);
    assert.equal(idleTask?.input.triggerData.idleReset, true);
  }
  assert.deepEqual(manager.evaluateActivityTriggers(Date.now() + 62_000), [], 'an idle period must not enqueue repeated baseline resets');

  const typeChanged = service.update({
    agents: {
      reflector: {
        type: 'interval',
        inactivityThreshold: null,
        interval: 120,
      },
    },
  }, 'test');
  assert.equal(typeChanged.config.agents.reflector.type, 'interval');
  assert.equal(typeChanged.config.agents.reflector.interval, 120);
  assert.equal(typeChanged.config.agents.reflector.inactivityThreshold, undefined);

  assert.throws(
    () => service.update({ agents: { organizer: { imaginarySetting: true } } }, 'test'),
    /Unknown trigger field/,
  );
  assert.throws(
    () => service.update({ futureSettings: {} } as any, 'test'),
    /Unknown trigger configuration field/,
  );
  assert.throws(
    () => service.update({ agents: { organizer: { id: 'different-agent' } } }, 'test'),
    /must match its catalog key/,
  );
  assert.throws(
    () => service.update({ agents: { organizer: { lifecycle: 'service' } } }, 'test'),
    /belongs in services\.json/,
  );
  assert.throws(
    () => service.update({ agents: { 'event-agent': { eventPattern: 'memory.*.invalid' } } }, 'test'),
    /only supports a trailing \.\* wildcard/,
  );

  const invalidConfigPath = path.join(tempRoot, 'agents-invalid.json');
  fs.writeFileSync(invalidConfigPath, `${JSON.stringify({ ...config, unknownCatalogField: true })}\n`, 'utf8');
  assert.throws(
    () => new TriggerConfigService(invalidConfigPath).load(),
    /Unknown trigger configuration field/,
  );

  const foreignTemporary = `${configPath}.tmp-foreign-owner`;
  fs.writeFileSync(foreignTemporary, 'unrelated temporary data');
  const publishedConfig = fs.readFileSync(configPath, 'utf8');
  const write = fs.writeFileSync;
  const rename = fs.renameSync;
  for (const failure of ['write', 'rename']) {
    const fault = failure === 'write'
      ? mock.method(fs, 'writeFileSync', (file: fs.PathOrFileDescriptor, data: string | NodeJS.ArrayBufferView, options?: fs.WriteFileOptions) => {
        if (String(file).startsWith(`${configPath}.tmp-`)) {
          write(file, 'partial configuration');
          throw new Error('Fixture partial write failed');
        }
        return write(file, data, options);
      })
      : mock.method(fs, 'renameSync', (source: fs.PathLike, destination: fs.PathLike) => {
        if (String(destination) === configPath) throw new Error('Fixture rename failed');
        return rename(source, destination);
      });
    try {
      assert.throws(() => service.update({ agents: { organizer: { enabled: false } } }, 'fixture'),
        failure === 'write' ? /Fixture partial write failed/ : /Fixture rename failed/);
    } finally { fault.mock.restore(); }
    assert.equal(fs.readFileSync(configPath, 'utf8'), publishedConfig,
      'A failed update leaves the complete published configuration unchanged');
    assert.deepEqual(fs.readdirSync(tempRoot).filter(name => name.startsWith('agents.json.tmp-')),
      [path.basename(foreignTemporary)], 'Failed updates remove only their own temporary file');
    assert.equal(fs.readFileSync(foreignTemporary, 'utf8'), 'unrelated temporary data');
  }

  const manualTaskId = manager.triggerManual('organizer', 'owner', ['--dry-run']);
  assert.ok(manualTaskId);
  assert.deepEqual(queue.getTask(manualTaskId!)?.input.args, ['--dry-run']);
  const modeFile = path.join(tempRoot, 'profiles', 'owner', 'persona', 'cognitive-mode.json');
  fs.mkdirSync(path.dirname(modeFile), { recursive: true });
  fs.writeFileSync(modeFile, '{invalid-json');
  const errorsBefore = manager.getSnapshot().triggers.find(trigger => trigger.id === 'organizer')!.errorCount;
  assert.equal(manager.triggerManual('organizer', 'owner'), null,
    'mode-read errors use the existing admission failure path instead of escaping the trigger callback');
  const failedAdmission = manager.getSnapshot().triggers.find(trigger => trigger.id === 'organizer')!;
  assert.equal(failedAdmission.errorCount, errorsBefore + 1);
  assert.equal(failedAdmission.lastOutcome, 'failed');
  assert.equal(failedAdmission.lastSuppressionReason, 'queue-unavailable');
  fs.writeFileSync(modeFile, JSON.stringify({ currentMode: 'environment' }));
  const recoveredAdmission = manager.triggerManual('organizer', 'owner');
  assert.ok(recoveredAdmission);
  assert.equal(queue.getTask(recoveredAdmission!)?.originatingCognitiveMode, 'environment');
  assert.equal(manager.getSnapshot().triggers.find(trigger => trigger.id === 'organizer')?.lastOutcome, 'admitted');

  queue.pause();
  const queuedWhilePaused = manager.triggerManual('organizer', 'owner');
  assert.equal(queue.isPaused(), true);
  assert.equal(queue.getTask(queuedWhilePaused!)?.state, 'queued');
  queue.resume();

  assert.equal(manager.triggerManual('broken', 'owner'), null);
  assert.equal(manager.getSnapshot().triggers.find(trigger => trigger.id === 'broken')?.lastSuppressionReason, 'invalid-handler');
  manager.dispose();

  const freshEventQueue = new UnifiedQueueManager();
  const freshEventManager = new TriggerManager(freshEventQueue, {
    ...config,
    agents: { mood: config.agents.mood },
  });
  freshEventManager.start();
  freshEventManager.setAutonomyMode('semi');
  assert.deepEqual(
    freshEventManager.evaluateActivityTriggers(Date.now() + 61_000),
    [],
    'an event trigger must not fabricate an idle-reset period before its first event',
  );
  assert.equal(freshEventManager.getSnapshot().triggers[0]?.nextRun, undefined);
  freshEventManager.dispose();

  const probabilityConfig = (jitterMs: number): TriggerManagerConfig => ({
    version: '1.0.0',
    revision: 1,
    globalSettings: {
      pauseAll: false,
      timezone: 'UTC',
      quietHours: { enabled: false, start: '22:00', end: '08:00' },
    },
    agents: {
      daydreamer: {
        id: 'daydreamer',
        enabled: true,
        type: 'activity',
        lifecycle: 'scheduled-work',
        handler: 'agent.daydreamer',
        priority: 'low',
        allowedModes: ['semi'],
        startupPolicy: 'skip',
        inactivityThreshold: 1,
        probability: 0.15,
        jitterMs,
        maxRetries: 1,
      },
    },
  });
  const originalRandom = Math.random;
  try {
    const suppressedQueue = new UnifiedQueueManager();
    const suppressedManager = new TriggerManager(suppressedQueue, probabilityConfig(0), { getActiveUser });
    let suppressedRolls = 0;
    Math.random = () => {
      suppressedRolls += 1;
      return 0.9;
    };
    suppressedManager.start();
    suppressedManager.setAutonomyMode('semi');
    const dueNow = Date.now() + 60_000;
    assert.deepEqual(suppressedManager.evaluateActivityTriggers(dueNow), []);
    assert.deepEqual(suppressedManager.evaluateActivityTriggers(dueNow + 500), []);
    assert.equal(suppressedRolls, 1, 'one idle period must make one probability decision');
    assert.equal(
      suppressedManager.getSnapshot().triggers[0].lastSuppressionReason,
      'probability',
    );
    suppressedManager.dispose();

    const admittedQueue = new UnifiedQueueManager();
    const admittedManager = new TriggerManager(admittedQueue, probabilityConfig(50), { getActiveUser });
    let admittedRandomCalls = 0;
    Math.random = () => {
      admittedRandomCalls += 1;
      return 0;
    };
    admittedManager.start();
    admittedManager.setAutonomyMode('semi');
    assert.deepEqual(admittedManager.evaluateActivityTriggers(dueNow), []);
    assert.deepEqual(
      admittedManager.evaluateActivityTriggers(dueNow + 500),
      [],
      're-evaluation while jitter is pending must preserve the existing timer',
    );
    assert.equal(admittedRandomCalls, 2, 'probability and jitter each consume one random value');
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(
      admittedQueue.getAllTasks().filter(task => task.metadata?.triggerId === 'daydreamer').length,
      1,
      'jitter completion must admit exactly one daydreamer task without rerolling probability',
    );
    assert.equal(admittedRandomCalls, 2);
    admittedManager.dispose();
  } finally {
    Math.random = originalRandom;
  }

  // TriggerConfigService hardening: prototype keys, array payloads, immutable fields, jitter bounds, resource/usesLLM/conditions validation.
  assert.throws(() => service.update({ agents: { toString: { enabled: false } } }, 'owner'), /Unknown trigger/);
  assert.throws(() => service.update({ agents: { constructor: { enabled: false } } }, 'owner'), /Unknown trigger/);
  assert.throws(() => service.update({ globalSettings: [] as any }, 'owner'), /must be an object/);
  assert.throws(() => service.update({ agents: [] as any }, 'owner'), /must be an object/);
  assert.throws(() => service.update({ globalSettings: { quietHours: [] as any } }, 'owner'), /quietHours must be an object/);
  assert.throws(() => service.update({ agents: { organizer: { agentPath: '../../evil.ts' } } }, 'owner'), /cannot be modified via patch/);
  assert.throws(() => service.update({ agents: { organizer: { handler: 'agent.evil' } } }, 'owner'), /cannot be modified via patch/);
  assert.throws(() => service.update({ agents: { organizer: { runtimeOwner: 'robot-operator' } } }, 'owner'), /cannot be modified via patch/);
  assert.throws(
    () => service.update({ agents: { 'curiosity-researcher': { interval: 10, jitterMs: 10_000 } } }, 'owner'),
    /jitterMs must be less than interval/,
  );
  assert.throws(
    () => service.update({ agents: { organizer: { resource: 'BAD RESOURCE!' } } }, 'owner'),
    /resource must be a valid/,
  );
  assert.throws(
    () => service.update({ agents: { organizer: { usesLLM: 'yes' as any } } }, 'owner'),
    /usesLLM must be boolean/,
  );
  assert.throws(
    () => service.update({ agents: { organizer: { conditions: [] as any } } }, 'owner'),
    /conditions must be an object/,
  );
  assert.throws(
    () => service.update({ agents: { organizer: { conditions: { requiresSleepMode: 'true' as any } } } }, 'owner'),
    /requiresSleepMode must be boolean/,
  );

  // TriggerManager hardening: requires active authenticated user (no fallback to stale lastActiveUsername or 'system'),
  // ignores guest/non-owner recordActivity, refuses stale disk username overwrite, resolves userId UUID, and bounds event maps.
  const secQueue = new UnifiedQueueManager();
  const secManager = new TriggerManager(secQueue, {
    ...config,
    agents: {
      reflector: config.agents.reflector,
      'event-agent': config.agents['event-agent'],
    },
  }, { getActiveUser });
  try {
    secManager.start();
    secManager.setAutonomyMode('semi');

    // Guest and non-owner activity must be ignored.
    const initialActivityTs = secManager.getLastActivity().timestamp.getTime();
    secManager.recordActivity('guest');
    assert.equal(secManager.getLastActivity().username, null);
    secManager.recordActivity(standardUser.username);
    assert.equal(secManager.getLastActivity().username, null);
    secManager.recordActivity(ownerUser.username);
    assert.equal(secManager.getLastActivity().username, ownerUser.username);
    assert.ok(secManager.getLastActivity().timestamp.getTime() >= initialActivityTs);

    // Stale disk timestamp must NOT overwrite newer in-memory username.
    recordSystemActivity(1_000, 'stale-other-user');
    secManager.evaluateActivityTriggers(Date.now() + 2_000);
    assert.equal(secManager.getLastActivity().username, ownerUser.username);

    // When active user logs out, scheduled triggers must suppress ('no-active-user') rather than falling back to stale user or 'system'.
    simulatedActiveUser = null;
    const unauthQueue = new UnifiedQueueManager();
    const unauthManager = new TriggerManager(unauthQueue, {
      ...config,
      agents: { reflector: config.agents.reflector },
    }, { getActiveUser });
    try {
      unauthManager.start();
      unauthManager.setAutonomyMode('semi');
      const unauthAdmitted = unauthManager.evaluateActivityTriggers(Date.now() + 5_000);
      assert.deepEqual(unauthAdmitted, []);
      assert.equal(unauthManager.getSnapshot().triggers[0]?.lastSuppressionReason, 'no-active-user');
    } finally {
      unauthManager.dispose();
      simulatedActiveUser = { username: ownerUser.username, role: ownerUser.role };
    }

    // triggerEvent resolves userId UUID -> username rather than passing raw UUID as username.
    const byId = secManager.triggerEvent('memory.updated.byid', { userId: ownerUser.id });
    assert.equal(byId.length, 1);
    assert.equal(secQueue.getTask(byId[0])?.username, ownerUser.username);

    // Bound eventCounts / eventSubjects to <= 500 subjects.
    for (let i = 0; i < 550; i++) {
      secManager.triggerEvent('memory.updated.burst', { username: `burst-user-${i}` });
    }
    const eventState = secManager.getTriggerState('event-agent')!;
    assert.ok(eventState.eventCounts.size <= 500, `eventCounts should be bounded <= 500, got ${eventState.eventCounts.size}`);
    assert.ok(eventState.eventSubjects.size <= 500, `eventSubjects should be bounded <= 500, got ${eventState.eventSubjects.size}`);
  } finally {
    secManager.dispose();
  }

  // Jitter callback preserves pre-jitter admissionKey across interval bucket boundary so next bucket is not suppressed.
  const jitterQueue = new UnifiedQueueManager();
  const jitterManager = new TriggerManager(jitterQueue, {
    ...config,
    agents: {
      'curiosity-researcher': {
        ...config.agents['curiosity-researcher'],
        interval: 2,
        jitterMs: 500,
      },
    },
  }, { getActiveUser });
  const savedNow = Date.now;
  const savedRand = Math.random;
  try {
    jitterManager.start();
    jitterManager.setAutonomyMode('full');
    Math.random = () => 0.02; // 10ms jitter delay
    // Fire at t = 1995ms (bucket 0: Math.floor(1995 / 2000) === 0).
    let fakeTime = 1_995;
    Date.now = () => fakeTime;
    (jitterManager as any).fireTrigger('curiosity-researcher', 'interval');
    // Advance clock across bucket boundary into bucket 1 (t = 2010ms) before jitter fires.
    fakeTime = 2_010;
    await new Promise(resolve => setTimeout(resolve, 30));
    const afterFirst = jitterQueue.getAllTasks().filter(t => t.metadata?.triggerId === 'curiosity-researcher');
    assert.equal(afterFirst.length, 1);
    assert.equal(afterFirst[0].idempotencyKey, 'interval:curiosity-researcher:0', 'jittered admission must retain pre-jitter bucket key');

    // Now fire bucket 1 directly (t = 3995ms -> bucket 1) and verify it is NOT suppressed as duplicate!
    fakeTime = 3_995;
    (jitterManager as any).fireTrigger('curiosity-researcher', 'interval', true);
    const afterSecond = jitterQueue.getAllTasks().filter(t => t.metadata?.triggerId === 'curiosity-researcher');
    assert.equal(afterSecond.length, 2, 'next bucket must not be suppressed after prior jitter crossed boundary');
    assert.equal(afterSecond[1].idempotencyKey, 'interval:curiosity-researcher:1');
  } finally {
    Date.now = savedNow;
    Math.random = savedRand;
    jitterManager.dispose();
  }
} finally {
  setAuditEnabled(true);
  eventBus.disconnect();
  fs.rmSync(tempRoot, { recursive: true, force: true });
}

console.log('trigger manager contract passed');
