import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import test from 'node:test'

const ROOT = path.resolve(import.meta.dirname, '../../../..')

test('sleep workflow admits exactly one ordered stage at a time', async () => {
  const runtimeFile = path.join('/tmp', `metahuman-sleep-runtime-${randomUUID()}.json`)
  process.env.MH_SLEEP_RUNTIME_FILE = runtimeFile
  const [{ SLEEP_WORKFLOW_STAGES, advanceSleepWorkflow, beginSleepWorkflow }, { UnifiedQueueManager }, runtime] = await Promise.all([
    import('./sleep-workflow.js'),
    import('./unified-queue-manager.js'),
    import('../settings/sleep-runtime.js'),
  ])

  try {
    const manager = new UnifiedQueueManager()
    const result = beginSleepWorkflow({
      id: 'sleep-parent-test',
      originatingCognitiveMode: 'environment',
      username: 'test-owner',
      source: 'user',
      input: { force: true },
    } as any, manager.enqueue.bind(manager))
    assert.equal('skipped' in result, false)
    assert.deepEqual(SLEEP_WORKFLOW_STAGES.map(stage => ({ id: stage.id, handler: stage.handler })), [
      { id: 'organize-memory', handler: 'agent.organizer' },
      { id: 'review-persona', handler: 'agent.psychoanalyzer' },
      { id: 'curate-memory', handler: 'agent.curator' },
      { id: 'curate-environment-decisions', handler: 'agent.environment-training-curator' },
      { id: 'train-personalization', handler: 'training.personalization' },
      { id: 'train-tool-loop', handler: 'training.tool-loop' },
      { id: 'train-coding-lora', handler: 'training.coding-lora' },
      { id: 'run-desire-agent', handler: 'agent.desire-generator' },
      { id: 'dream', handler: 'agent.dreamer' },
      { id: 'rebuild-index', handler: 'vector.index-build' },
    ])
    for (const trainingStageId of ['train-personalization', 'train-tool-loop', 'train-coding-lora']) {
      const trainingStage = SLEEP_WORKFLOW_STAGES.find(stage => stage.id === trainingStageId)
      assert.equal(trainingStage?.resource, 'local-llm')
      assert.equal(trainingStage?.maxAttempts, 1)
    }
    assert.equal(SLEEP_WORKFLOW_STAGES.filter(stage => stage.agentId === 'environment-training-curator').length, 1)
    assert.ok(!SLEEP_WORKFLOW_STAGES.some(stage => stage.agentId === 'environment-training-trainer'))

    for (const stage of SLEEP_WORKFLOW_STAGES) {
      const active = manager.getAllTasks()
      assert.equal(active.length, 1)
      assert.equal(active[0].handler, stage.handler)
      assert.equal(active[0].username, 'test-owner')
      assert.equal(active[0].originatingCognitiveMode, 'environment')
      assert.equal(active[0].input.args?.includes('--username') ?? false, false)
      if (stage.handler === 'vector.index-build') assert.equal(active[0].input.agentId, undefined)
      if (stage.id === 'organize-memory') {
        assert.deepEqual(active[0].input.args, ['--all', '--limit=50'])
      }
      if (stage.id === 'curate-memory') {
        const sessionStartedAt = runtime.readSleepRuntimeState().currentSession?.startedAt
        assert.ok(sessionStartedAt)
        assert.deepEqual(active[0].input.args, ['--cutoff', sessionStartedAt, '--all', '--limit=120'])
      }
      if (stage.handler === 'agent.environment-training-curator') {
        assert.equal(active[0].input.agentId, 'environment-training-curator')
        assert.equal(active[0].correlationId, 'sessionId' in result ? result.sessionId : undefined)
        assert.equal(active[0].input.sleepWorkflow.stageId, stage.id)
        assert.equal(active[0].input.args, undefined)
      }
      const task = manager.claim(active[0].id)
      assert.ok(task)
      const receipt = stage.handler === 'agent.environment-training-curator'
        ? { stdout: JSON.stringify({ attempted: 2, proposalsSaved: 2 }), stderr: '' } : {}
      manager.complete(task.id, true, receipt)
      advanceSleepWorkflow(manager, task, 'completed')
      if (stage.handler === 'agent.environment-training-curator') {
        assert.deepEqual(manager.getTask(task.id)?.result, receipt)
        assert.equal(runtime.readSleepRuntimeState().currentSession?.stages.find(value => value.id === stage.id)?.state, 'completed')
      }
    }

    const state = runtime.readSleepRuntimeState()
    assert.equal(state.phase, 'awake')
    assert.equal(state.currentSession, undefined)
    assert.equal(state.recentSessions[0]?.state, 'completed')
    assert.ok(state.recentSessions[0]?.stages.every(stage => stage.state === 'completed'))

    const stageEnabled = (stage: (typeof SLEEP_WORKFLOW_STAGES)[number]) =>
      stage.id !== 'review-persona' && stage.id !== 'curate-environment-decisions'
    const skippedResult = beginSleepWorkflow({
      id: 'sleep-parent-disabled-child-test',
      username: 'test-owner',
      source: 'user',
      input: { force: true },
    } as any, manager.enqueue.bind(manager), stageEnabled)
    assert.equal('skipped' in skippedResult, false)

    for (const stage of SLEEP_WORKFLOW_STAGES.filter(stageEnabled)) {
      const [active] = manager.getAllTasks()
      assert.equal(active?.handler, stage.handler)
      const task = manager.claim(active.id)
      assert.ok(task)
      manager.complete(task.id, true, {})
      advanceSleepWorkflow(manager, task, 'completed', undefined, stageEnabled)
    }

    const skippedState = runtime.readSleepRuntimeState()
    const personaReview = skippedState.recentSessions[0]?.stages.find(stage => stage.id === 'review-persona')
    assert.equal(personaReview?.state, 'skipped')
    assert.equal(personaReview?.error, 'Disabled in Agent Catalog')
    const decisionReview = skippedState.recentSessions[0]?.stages.find(stage => stage.id === 'curate-environment-decisions')
    assert.equal(decisionReview?.state, 'skipped')
    assert.equal(decisionReview?.error, 'Disabled in Agent Catalog')

    for (const interruption of ['failed', 'wake', 'restart'] as const) {
      const interruptedManager = new UnifiedQueueManager()
      beginSleepWorkflow({
        id: `sleep-decision-review-${interruption}`, username: 'test-owner', source: 'user', input: { force: true },
      } as any, interruptedManager.enqueue.bind(interruptedManager))
      for (let index = 0; index < 3; index++) {
        const [active] = interruptedManager.getAllTasks()
        const task = interruptedManager.claim(active.id)!
        interruptedManager.complete(task.id, true, {})
        advanceSleepWorkflow(interruptedManager, task, 'completed')
      }
      const [review] = interruptedManager.getAllTasks()
      assert.equal(review.handler, 'agent.environment-training-curator')
      if (interruption === 'failed') {
        const task = interruptedManager.claim(review.id)!
        interruptedManager.complete(task.id, false, 'Curator proposal failed')
        advanceSleepWorkflow(interruptedManager, task, 'failed', 'Curator proposal failed')
        const stage = runtime.readSleepRuntimeState().currentSession?.stages.find(value => value.id === 'curate-environment-decisions')
        assert.equal(stage?.state, 'failed')
        assert.equal(stage?.error, 'Curator proposal failed')
        assert.equal(interruptedManager.getTask(task.id)?.state, 'failed')
        assert.equal(interruptedManager.getAllTasks()[0]?.handler, 'training.personalization')
        while (interruptedManager.getAllTasks().length) {
          const [active] = interruptedManager.getAllTasks()
          const next = interruptedManager.claim(active.id)!
          interruptedManager.complete(
            next.id,
            true,
            ['training.personalization', 'training.tool-loop', 'training.coding-lora'].includes(next.handler)
              ? { skipped: true, reason: `Automatic ${next.handler} skipped in fixture` }
              : {},
          )
          advanceSleepWorkflow(interruptedManager, next, 'completed')
        }
        const completed = runtime.readSleepRuntimeState().recentSessions[0]
        assert.equal(completed?.state, 'completed')
        assert.equal(completed?.stages.find(value => value.id === 'curate-environment-decisions')?.state, 'failed')
        assert.equal(completed?.stages.find(value => value.id === 'train-personalization')?.state, 'skipped')
        assert.equal(completed?.stages.find(value => value.id === 'train-tool-loop')?.state, 'skipped')
        assert.equal(completed?.stages.find(value => value.id === 'train-coding-lora')?.state, 'skipped')
        assert.equal(completed?.stages.at(-1)?.state, 'completed')
      } else {
        if (interruption === 'wake') runtime.wakeSleepSession('User activity resumed')
        else runtime.reconcileSleepRuntime([])
        interruptedManager.cancel(review.id, 'Sleep interrupted')
        assert.equal(advanceSleepWorkflow(interruptedManager, review, 'completed'), null)
        assert.equal(runtime.readSleepRuntimeState().currentSession, undefined)
        assert.equal(runtime.readSleepRuntimeState().recentSessions[0]?.state, interruption === 'wake' ? 'cancelled' : 'interrupted')
        assert.equal(interruptedManager.getAllTasks().length, 0)
      }
    }
  } finally {
    fs.rmSync(runtimeFile, { force: true })
    delete process.env.MH_SLEEP_RUNTIME_FILE
  }
})

test('sleep-owned agents have no independent autonomy schedules', async () => {
  const { SLEEP_WORKFLOW_STAGES } = await import('./sleep-workflow.js')
  const config = JSON.parse(fs.readFileSync(path.join(ROOT, 'etc', 'agents.json'), 'utf8'))
  const sleepOwned = [
    'organizer',
    'psychoanalyzer',
    'curator',
    'environment-training-curator',
    'desire-agent',
  ]
  for (const id of sleepOwned) assert.equal(config.agents[id].type, 'manual', id)

  const scheduledAwake = Object.values(config.agents).filter((agent: any) =>
    agent.enabled && !['manual', 'event'].includes(agent.type) && agent.id !== 'sleep-workflow') as any[]
  assert.ok(scheduledAwake.every(agent => JSON.stringify(agent.allowedModes) === JSON.stringify(['semi'])))
  assert.equal(config.agents['robot-autonomy-controller'].enabled, true)
  assert.deepEqual(config.agents['robot-autonomy-controller'].allowedModes, ['semi', 'full'])
  assert.deepEqual(config.agents['sleep-workflow'].allowedModes, ['reactive', 'semi', 'full'])
  assert.equal(SLEEP_WORKFLOW_STAGES.filter(stage => stage.id.includes('desire')).length, 1)
  assert.equal(SLEEP_WORKFLOW_STAGES.find(stage => stage.id.includes('desire'))?.agentId, 'desire-agent')
  assert.equal(SLEEP_WORKFLOW_STAGES.at(-1)?.handler, 'vector.index-build')
})

test('wakeSleepSession persists waking phase while tasks drain and reconcileSleepRuntime finalizes to awake', async () => {
  const runtimeFile = path.join('/tmp', `metahuman-sleep-waking-${randomUUID()}.json`)
  const prevEnv = process.env.MH_SLEEP_RUNTIME_FILE
  process.env.MH_SLEEP_RUNTIME_FILE = runtimeFile
  const [{ advanceSleepWorkflow, beginSleepWorkflow }, { UnifiedQueueManager }, runtime] = await Promise.all([
    import('./sleep-workflow.js'),
    import('./unified-queue-manager.js'),
    import('../settings/sleep-runtime.js'),
  ])

  try {
    const manager = new UnifiedQueueManager()
    const started = beginSleepWorkflow({
      id: 'sleep-parent-waking',
      username: 'test-owner',
      source: 'user',
      input: { force: true },
    } as any, manager.enqueue.bind(manager))
    assert.equal('skipped' in started, false)
    const [stageTask] = manager.getAllTasks()
    assert.ok(stageTask)

    // Guest activity must not wake an active sleep session.
    const ignoredGuest = runtime.wakeSleepSession('Guest ping', { hasActiveTasks: true, username: 'guest' })
    assert.equal(ignoredGuest.phase, 'sleeping')

    // Waking with active tasks persists phase: 'waking' and blocks progression / new sessions.
    const waking = runtime.wakeSleepSession('User activity resumed', { hasActiveTasks: true, username: 'test-owner' })
    assert.equal(waking.phase, 'waking')
    assert.equal(runtime.isSleepRuntimeActive(waking), true)
    assert.ok(waking.currentSession)
    assert.equal(advanceSleepWorkflow(manager, stageTask, 'completed'), null, 'waking session must not enqueue next stage')

    // Reconcile while active sleep tasks remain keeps phase: 'waking'.
    const stillWaking = runtime.reconcileSleepRuntime(manager.getAllTasks())
    assert.equal(stillWaking.phase, 'waking')
    assert.ok(stillWaking.currentSession)

    // Once active sleep tasks drain, reconcile transitions waking -> awake and records cancelled session.
    manager.cancel(stageTask.id, 'User activity resumed')
    const awake = runtime.reconcileSleepRuntime(manager.getAllTasks())
    assert.equal(awake.phase, 'awake')
    assert.equal(awake.currentSession, undefined)
    assert.equal(awake.recentSessions[0]?.state, 'cancelled')
    assert.equal(awake.recentSessions[0]?.reason, 'User activity resumed')
  } finally {
    fs.rmSync(runtimeFile, { force: true })
    if (prevEnv === undefined) delete process.env.MH_SLEEP_RUNTIME_FILE
    else process.env.MH_SLEEP_RUNTIME_FILE = prevEnv
  }
})

test('sleep workflow handles unregistered environment-training-curator without crashing', async () => {
  const { TriggerConfigService, getTriggerConfigService } = await import('./trigger-config-service.js')
  const { SLEEP_WORKFLOW_STAGES, advanceSleepWorkflow, beginSleepWorkflow } = await import('./sleep-workflow.js')
  const { UnifiedQueueManager } = await import('./unified-queue-manager.js')
  const runtime = await import('../settings/sleep-runtime.js')

  const tempDir = fs.mkdtempSync('/tmp/metahuman-sleep-unreg-')
  const agentsPath = path.join(tempDir, 'agents.json')
  const baseAgents = JSON.parse(fs.readFileSync(path.join(ROOT, 'etc', 'agents.json'), 'utf8'))
  delete baseAgents.agents['environment-training-curator']
  fs.writeFileSync(agentsPath, `${JSON.stringify(baseAgents, null, 2)}\n`)

  const originalLoad = getTriggerConfigService().load.bind(getTriggerConfigService())
  const customService = new TriggerConfigService(agentsPath)
  getTriggerConfigService().load = (notify?: boolean) => customService.load(notify)

  try {
    const manager = new UnifiedQueueManager()
    const started = beginSleepWorkflow({
      id: 'sleep-parent-unregistered-etc',
      username: 'test-owner',
      source: 'user',
      input: { force: true },
    } as any, manager.enqueue.bind(manager))
    assert.equal('skipped' in started, false)

    const executedHandlers: string[] = []
    while (manager.getAllTasks().length > 0) {
      const [active] = manager.getAllTasks()
      executedHandlers.push(active.handler)
      const claimed = manager.claim(active.id)!
      manager.complete(claimed.id, true, {})
      advanceSleepWorkflow(manager, claimed, 'completed')
    }
    assert.equal(executedHandlers.includes('agent.environment-training-curator'), false)
    assert.equal(executedHandlers.length, SLEEP_WORKFLOW_STAGES.length - 1)
    const finished = runtime.readSleepRuntimeState().recentSessions[0]
    assert.equal(finished?.stages.find(s => s.id === 'curate-environment-decisions')?.state, 'skipped')
  } finally {
    getTriggerConfigService().load = originalLoad
    fs.rmSync(tempDir, { recursive: true, force: true })
  }
})

test('wake interruption during train-tool-loop halts remaining LoRA stages and resumes cleanly on next Sleep cycle', async () => {
  const runtimeFile = path.join('/tmp', `metahuman-sleep-lora-wake-${randomUUID()}.json`)
  const prevEnv = process.env.MH_SLEEP_RUNTIME_FILE
  process.env.MH_SLEEP_RUNTIME_FILE = runtimeFile
  const [{ SLEEP_WORKFLOW_STAGES, advanceSleepWorkflow, beginSleepWorkflow, markSleepStageRunning }, { UnifiedQueueManager }, { ExecutionEngine }, runtime] = await Promise.all([
    import('./sleep-workflow.js'),
    import('./unified-queue-manager.js'),
    import('./execution-engine.js'),
    import('../settings/sleep-runtime.js'),
  ])

  try {
    const manager = new UnifiedQueueManager()
    const engine = new ExecutionEngine({}, manager)
    assert.equal(engine.hasHandler('training.personalization'), true)
    assert.equal(engine.hasHandler('training.tool-loop'), true)
    assert.equal(engine.hasHandler('training.coding-lora'), true)

    const started = beginSleepWorkflow({
      id: 'sleep-parent-lora-interrupt',
      username: 'test-owner',
      source: 'user',
      input: { force: true },
    } as any, manager.enqueue.bind(manager))
    assert.equal('skipped' in started, false)

    // Advance cleanly through train-personalization into train-tool-loop
    let toolLoopTask: any = null
    for (const expectedHandler of [
      'agent.organizer',
      'agent.psychoanalyzer',
      'agent.curator',
      'agent.environment-training-curator',
      'training.personalization',
    ]) {
      const [active] = manager.getAllTasks()
      assert.equal(active.handler, expectedHandler)
      const claimed = manager.claim(active.id)!
      markSleepStageRunning(claimed)
      manager.complete(claimed.id, true, {})
      toolLoopTask = advanceSleepWorkflow(manager, claimed, 'completed')
    }
    assert.equal(toolLoopTask?.handler, 'training.tool-loop')
    const claimedToolLoop = manager.claim(toolLoopTask.id)!
    markSleepStageRunning(claimedToolLoop)
    assert.equal(runtime.readSleepRuntimeState().currentSession?.currentStageId, 'train-tool-loop')

    // User wakes robot mid-consolidation: waking phase prevents enqueuing train-coding-lora
    const waking = runtime.wakeSleepSession('Owner spoke during sleep', { hasActiveTasks: true, username: 'test-owner' })
    assert.equal(waking.phase, 'waking')
    assert.equal(advanceSleepWorkflow(manager, claimedToolLoop, 'completed'), null)

    // Requesting cancellation on a leased stage keeps phase: 'waking' until the running worker drains
    manager.cancel(claimedToolLoop.id, 'Owner spoke during sleep')
    assert.equal(runtime.reconcileSleepRuntime(manager.getAllTasks()).phase, 'waking')
    manager.complete(claimedToolLoop.id, false, 'Owner spoke during sleep')
    const awake = runtime.reconcileSleepRuntime(manager.getAllTasks())
    assert.equal(awake.phase, 'awake')
    assert.equal(awake.recentSessions[0]?.state, 'cancelled')
    assert.equal(awake.recentSessions[0]?.stages.find(s => s.id === 'train-tool-loop')?.state, 'cancelled')
    assert.equal(awake.recentSessions[0]?.stages.find(s => s.id === 'train-coding-lora')?.state, 'skipped')

    // Resuming on a subsequent Sleep cycle runs all 10 stages cleanly to completion
    const resumed = beginSleepWorkflow({
      id: 'sleep-parent-lora-resumed',
      username: 'test-owner',
      source: 'user',
      input: { force: true },
    } as any, manager.enqueue.bind(manager))
    assert.equal('skipped' in resumed, false)
    const completedHandlers: string[] = []
    while (manager.getAllTasks().length > 0) {
      const [active] = manager.getAllTasks()
      completedHandlers.push(active.handler)
      const claimed = manager.claim(active.id)!
      manager.complete(claimed.id, true, {})
      advanceSleepWorkflow(manager, claimed, 'completed')
    }
    assert.deepEqual(completedHandlers, SLEEP_WORKFLOW_STAGES.map(stage => stage.handler))
    assert.equal(runtime.readSleepRuntimeState().recentSessions[0]?.state, 'completed')
  } finally {
    fs.rmSync(runtimeFile, { force: true })
    if (prevEnv === undefined) delete process.env.MH_SLEEP_RUNTIME_FILE
    else process.env.MH_SLEEP_RUNTIME_FILE = prevEnv
  }
})
