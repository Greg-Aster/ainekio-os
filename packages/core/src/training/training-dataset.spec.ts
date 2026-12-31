import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { inspectTrainingDataset, selectPersonalizationDataset, trainingSampleContentHash, type TrainingDatasetHistory } from './training-dataset.js'
import { parseTrainingDataSettings, validatePersonalizationSample } from './training-schema.js'
import { assembleCuratorSources } from '../nodes/curator/source-assembler.js'
import { parseCuratorResponse } from '../nodes/curator/curator-llm.node.js'
import { saveCuratedResults } from '../nodes/curator/curated-memory-saver.node.js'
import { markCuratedResults } from '../nodes/curator/memory-marker.node.js'
import { registerProfileStorageConfigGetter } from '../storage/path-builder.js'
import type { EpisodicEvent } from '../memory/memory.js'

function fixture(count = 40) {
  const sources: EpisodicEvent[] = []
  for (let session = 0; session < count; session++) {
    for (let turn = 0; turn < 3; turn++) {
      for (const [offset, role] of ['user', 'assistant'].entries()) {
        sources.push({
          id: `${session}-${turn}-${role}`, type: 'conversation',
          timestamp: new Date(Date.parse('2026-09-01T00:00:00Z') + (session * 10 + turn * 2 + offset) * 1000).toISOString(),
          content: `${role} session ${session} turn ${turn}`,
          metadata: { role, sessionId: `session-${session}`, cognitiveMode: 'dual', idempotencyKey: `${session}-${turn}:${role}` },
        })
      }
    }
  }
  const assembly = assembleCuratorSources(sources.map(source => ({ ...source, path: '/tmp/' + source.id + '.json' })))
  const records = assembly.memories.map(memory => parseCuratorResponse(JSON.stringify({
    conversationalEssence: 'Synthetic test exchange', suitableForTraining: true,
  }), memory, '2026-09-09T00:00:00Z'))
  return { sources, records, cutoff: '2026-09-09T01:00:00Z' }
}

test('human continuation follows the preceding assistant and never uses the future reply', () => {
  const input = fixture()
  const selected = selectPersonalizationDataset(input, parseTrainingDataSettings({ includePersona: false }))
  const rows = [...selected.train, ...selected.evaluation]
  assert.equal(rows.length, 80)
  for (const row of rows) {
    const [prompt, target] = row.messages
    const turn = Number(target!.content.split(' ').at(-1))
    assert.equal(prompt!.content, target!.content.replace(/^user/, 'assistant').replace(/turn \d+$/, `turn ${turn - 1}`))
    assert.equal(row.metadata.targetAuthor, 'human')
    assert.equal(row.metadata.synthetic, false)
    assert.doesNotMatch(prompt!.content, new RegExp('turn ' + turn + '$'))
  }
})

test('assistant targets preserve dual mode exchanges and the requested persona context', () => {
  const selected = selectPersonalizationDataset(fixture(), parseTrainingDataSettings({ objective: 'assistant-continuation', objectivesByMode: { dual: 'assistant-continuation' } }), {
    personaContext: 'I am the configured synthetic persona.',
  })
  for (const row of [...selected.train, ...selected.evaluation]) {
    assert.equal(row.messages[0]!.role, 'system')
    assert.equal(row.messages[0]!.content, 'I am the configured synthetic persona.')
    assert.match(row.messages[1]!.content, /^user session/)
    assert.equal(row.messages[2]!.content, row.messages[1]!.content.replace(/^user/, 'assistant'))
    assert.equal(row.metadata.mode, 'dual')
  }
  assert.throws(() => selectPersonalizationDataset(fixture(), parseTrainingDataSettings()), /Persona context/)
})

test('frozen inputs give identical bytes, with entire sessions in one split', () => {
  const input = fixture()
  const config = parseTrainingDataSettings({ includePersona: false })
  const selected = selectPersonalizationDataset(input, config, { maxSamples: 27 })
  const repeated = selectPersonalizationDataset({ ...input, sources: [...input.sources].reverse(), records: [...input.records].reverse() }, config, { maxSamples: 27 })
  assert.deepEqual(repeated, selected)
  assert.ok(selected.train.length > 0 && selected.evaluation.length > 0)
  const groups = new Set(selected.train.map(row => row.metadata.group))
  const ids = new Set(selected.train.flatMap(row => row.metadata.sourceIds))
  assert.ok(selected.evaluation.every(row => !groups.has(row.metadata.group) && row.metadata.sourceIds.every(id => !ids.has(id))))
})

test('zero weights and unknown types never reenter through sampling or synthetic caps', () => {
  const input = fixture()
  const settings = parseTrainingDataSettings({ objective: 'assistant-continuation', objectivesByMode: { dual: 'assistant-continuation' }, includePersona: false, memoryTypes: { percentages: { conversation: 0, daydream: 0 } } })
  const onlyDreams = { ...input, records: input.records.map(record => ({ ...record, memoryType: 'daydream', provenance: { ...record.provenance!, kind: 'synthetic-exchange' as const } })) }
  const zero = selectPersonalizationDataset(onlyDreams, settings)
  assert.equal(zero.train.length + zero.evaluation.length, 0)
  const unknown = selectPersonalizationDataset({ ...input, records: input.records.map(record => ({ ...record, memoryType: 'unmapped-type' })) }, settings)
  assert.equal(unknown.train.length + unknown.evaluation.length, 0)
  const noRecorded = selectPersonalizationDataset(onlyDreams, parseTrainingDataSettings({
    ...settings, maxSyntheticPercent: 50, memoryTypes: { percentages: { daydream: 100 } },
  }))
  assert.equal(noRecorded.train.length + noRecorded.evaluation.length, 0)
})

test('synthetic ceilings survive a tight global budget and exact duplicates are removed', () => {
  const input = fixture(80)
  const records = input.records.map((record, index) => index % 3 === 0 ? {
    ...record, memoryType: 'reflection', provenance: { ...record.provenance!, kind: 'synthetic-exchange' as const },
  } : record)
  records.push({ ...records[1]!, id: 'duplicate-record', provenance: { ...records[1]!.provenance!, sessionId: 'copied-session' } })
  const selected = selectPersonalizationDataset({ ...input, records }, parseTrainingDataSettings({
    objective: 'assistant-continuation', objectivesByMode: { dual: 'assistant-continuation' }, includePersona: false, maxSyntheticPercent: 10,
    memoryTypes: { percentages: { conversation: 10, reflection: 100 } },
  }), { maxSamples: 20 })
  const hashes = new Set<string>()
  assert.equal(selected.train.length, 20)
  for (const split of [selected.train, selected.evaluation]) {
    assert.ok(split.filter(row => row.metadata.synthetic).length <= split.length * 0.1)
    for (const row of split) {
      const text = JSON.stringify(row.messages)
      assert.equal(hashes.has(text), false)
      hashes.add(text)
    }
  }
  assert.ok(selected.excluded.duplicate! > 0)
})

test('malformed settings and target roles fail before training', () => {
  assert.throws(() => parseTrainingDataSettings({ memoryTypes: { percentages: { daydream: -1 } } }), /between 0 and 100/)
  assert.throws(() => parseTrainingDataSettings({ objective: 'reverse-pairs' }), /objective/)
  assert.throws(() => parseTrainingDataSettings({ evaluationPercent: 0 }), /5 to 30/)
  const row = selectPersonalizationDataset(fixture(), parseTrainingDataSettings({ includePersona: false })).train[0]!
  assert.throws(() => validatePersonalizationSample({ ...row, messages: [...row.messages].reverse() }), /target must follow/)
  assert.throws(() => validatePersonalizationSample({ ...row, metadata: { ...row.metadata, mode: 'invalid' as any } }), /sourceType or mode/)
  assert.throws(() => validatePersonalizationSample({ ...row, metadata: { ...row.metadata, sourceType: '   ' } }), /sourceType or mode/)
  assert.throws(() => validatePersonalizationSample({ ...row, metadata: { ...row.metadata, curatedRecordIds: [''] } }), /curatedRecordIds/)
  assert.throws(() => validatePersonalizationSample({ ...row, metadata: { ...row.metadata, sourceIds: ['toString'] } }), /source identities and hashes/)
})

test('rolling selection retains recent data and a bounded reproducible sample of older history', () => {
  const input = fixture()
  const records = input.records.map((record, index) => ({
    ...record, originalTimestamp: index < 20 ? '2026-09-08T00:00:00Z' : '2025-01-01T00:00:00Z',
  }))
  const settings = parseTrainingDataSettings({ objective: 'assistant-continuation', objectivesByMode: { dual: 'assistant-continuation' }, includePersona: false })
  const selected = selectPersonalizationDataset({ ...input, records }, settings, { recentDays: 30, olderSamples: 7 })
  const rows = [...selected.train, ...selected.evaluation]
  assert.equal(rows.filter(row => row.metadata.timestamp.startsWith('2026')).length, 20)
  assert.equal(rows.filter(row => row.metadata.timestamp.startsWith('2025')).length, 7)
  const noHistory = selectPersonalizationDataset({ ...input, records }, settings, { recentDays: 30, olderSamples: 0 })
  assert.equal(noHistory.train.length + noHistory.evaluation.length, 20)
  assert.deepEqual(selectPersonalizationDataset({ ...input, records: records.reverse() }, settings, { recentDays: 30, olderSamples: 7 }), selected)
  assert.throws(() => selectPersonalizationDataset(input, settings, { recentDays: 0 }), /recentDays/)
})

test('null sample limit includes all eligible data, without the historical 5000-row default', () => {
  const input = fixture(1800)
  const selected = selectPersonalizationDataset(input, parseTrainingDataSettings({ includePersona: false, objective: 'assistant-continuation', objectivesByMode: { dual: 'assistant-continuation' } }), { maxSamples: null })
  assert.equal(selected.train.length + selected.evaluation.length, 5400)
})

test('saved exposure keeps whole sessions in their original split when controls change', () => {
  const input = fixture()
  const settings = parseTrainingDataSettings({ includePersona: false })
  const first = selectPersonalizationDataset(input, settings)
  const history: TrainingDatasetHistory = { assignments: {}, completedSampleIds: [] }
  for (const split of ['train', 'evaluation'] as const) for (const row of first[split]) {
    history.assignments['content:' + trainingSampleContentHash(row)] = split
    for (const id of row.metadata.sourceIds) history.assignments['source:' + id] = split
  }
  const changed = selectPersonalizationDataset(input, { ...settings, seed: 'changed', evaluationPercent: 30 }, { history })
  for (const split of ['train', 'evaluation'] as const) {
    assert.deepEqual(changed[split].map(row => row.id).sort(), first[split].map(row => row.id).sort())
  }
  const group = first.train[0]!.metadata.group
  const row = first.train.find(item => item.metadata.group === group)!
  history.assignments['content:' + trainingSampleContentHash(row)] = 'evaluation'
  const conflict = selectPersonalizationDataset(input, settings, { history })
  assert.ok(conflict.excluded['historical-split-conflict'] >= 2)
  assert.ok([...conflict.train, ...conflict.evaluation].every(item => item.metadata.group !== group))
})

test('provenance validator excludes test-harness metadata/flags, async big-brother callbacks, operational inner logs, and invalid synthetic prompts without prose regexes', () => {
  const input = fixture(12)
  const settings = parseTrainingDataSettings({
    includePersona: false,
    objective: 'assistant-continuation',
    objectivesByMode: { dual: 'assistant-continuation', environment: 'assistant-continuation' },
  })
  const harnessByFlag = {
    ...input.records[0]!,
    id: 'harness-flag-1',
    flags: ['test-harness'],
  }
  const harnessBySourceMeta = {
    ...input.records[1]!,
    id: 'harness-meta-1',
  }
  const metaSource = input.sources.find(s => s.id === harnessBySourceMeta.sourceMemoryIds[0])!
  metaSource.metadata = { ...metaSource.metadata, testHarness: true }

  const harnessBySender = {
    ...input.records[2]!,
    id: 'harness-sender-1',
  }
  const senderSource = input.sources.find(s => s.id === harnessBySender.sourceMemoryIds[0])!
  senderSource.metadata = { ...senderSource.metadata, senderName: 'Robot Function Tester' }

  const placeholderSynthetic = {
    ...input.records[3]!,
    id: 'placeholder-synthetic-1',
    userMessage: 'None (standalone reflection)',
    provenance: { ...input.records[3]!.provenance!, kind: 'synthetic-exchange' as const },
  }
  const asyncBigBrotherCallback = {
    ...input.records[4]!,
    id: 'big-brother-cb-1',
  }
  const bbSource = input.sources.find(s => s.id === asyncBigBrotherCallback.sourceMemoryIds[1])!
  bbSource.metadata = { ...bbSource.metadata, idempotencyKey: 'big-brother-tools:task-1:effect:0:assistant' }

  const verbatimSynthetic = {
    ...input.records[5]!,
    id: 'verbatim-synthetic-1',
    userMessage: input.records[5]!.assistantResponse,
    provenance: { ...input.records[5]!.provenance!, kind: 'synthetic-exchange' as const },
  }

  const mutatedRecords = [
    harnessByFlag,
    harnessBySourceMeta,
    harnessBySender,
    placeholderSynthetic,
    asyncBigBrotherCallback,
    verbatimSynthetic,
    ...input.records.slice(6),
  ]
  const selected = selectPersonalizationDataset({ ...input, records: mutatedRecords }, settings)
  const exportedCuratedIds = new Set(
    [...selected.train, ...selected.evaluation].flatMap(row => row.metadata.curatedRecordIds),
  )
  assert.equal(exportedCuratedIds.has('harness-flag-1'), false)
  assert.equal(exportedCuratedIds.has('harness-meta-1'), false)
  assert.equal(exportedCuratedIds.has('harness-sender-1'), false)
  assert.equal(exportedCuratedIds.has('placeholder-synthetic-1'), false)
  assert.equal(exportedCuratedIds.has('big-brother-cb-1'), false)
  assert.equal(exportedCuratedIds.has('verbatim-synthetic-1'), false)
  assert.equal(selected.excluded['contaminated-harness-or-meta'], 6)
})

test('multi-day hardware bridge sessionIds scope split groups by UTC day without leaking same-day turns or poisoning later days', () => {
  const settings = parseTrainingDataSettings({
    includePersona: false,
    objective: 'assistant-continuation',
    objectivesByMode: { dual: 'assistant-continuation', environment: 'assistant-continuation' },
    evaluationPercent: 25,
    seed: 'bridge-day-split-seed',
  })
  const sources: EpisodicEvent[] = []
  // 1) Single-day web chat session -> keeps group 'session:chat-single-day'
  for (let turn = 0; turn < 2; turn++) {
    for (const [offset, role] of (['user', 'assistant'] as const).entries()) {
      sources.push({
        id: `chat-${turn}-${role}`,
        type: 'conversation',
        timestamp: new Date(Date.parse('2026-12-16T18:00:00Z') + (turn * 10 + offset) * 1000).toISOString(),
        content: `${role} single day chat turn ${turn}`,
        metadata: { role, sessionId: 'chat-single-day', cognitiveMode: 'environment', idempotencyKey: `chat-${turn}:${role}` },
      })
    }
  }
  // 2) Persistent bridge stream 'ainekio-01' across 12 UTC days (3 turns per day)
  const days = Array.from({ length: 12 }, (_, idx) => `2026-12-${String(idx + 9).padStart(2, '0')}`)
  for (const day of days) {
    for (let turn = 0; turn < 3; turn++) {
      for (const [offset, role] of (['user', 'assistant'] as const).entries()) {
        sources.push({
          id: `bridge-${day}-${turn}-${role}`,
          type: 'conversation',
          timestamp: new Date(Date.parse(`${day}T15:00:00Z`) + (turn * 10 + offset) * 1000).toISOString(),
          content: `${role} bridge ${day} turn ${turn}`,
          metadata: { role, sessionId: 'ainekio-01', cognitiveMode: 'environment', idempotencyKey: `bridge-${day}-${turn}:${role}` },
        })
      }
    }
  }

  const assembly = assembleCuratorSources(sources.map(s => ({ ...s, path: `/tmp/${s.id}.json` })))
  const records = assembly.memories.map(m => parseCuratorResponse(JSON.stringify({
    conversationalEssence: 'Clean V2 exchange',
    suitableForTraining: true,
  }), m, '2026-12-21T00:00:00Z'))

  // Simulate historical split conflict ONLY on day 1 ('2026-12-09'): turn 0 in train, turn 1 in evaluation
  const history: TrainingDatasetHistory = {
    assignments: {
      'source:bridge-2026-12-09-0-user': 'train',
      'source:bridge-2026-12-09-1-user': 'evaluation',
    },
    completedSampleIds: [],
  }

  const selected = selectPersonalizationDataset(
    { sources, records, cutoff: '2026-12-21T01:00:00Z' },
    settings,
    { history, modeFilter: 'environment' },
  )
  const allSelected = [...selected.train, ...selected.evaluation]

  // (a) Single-day chat session keeps 'session:chat-single-day'
  const singleDayRows = allSelected.filter(r => r.metadata.group.startsWith('session:chat-single-day'))
  assert.equal(singleDayRows.length, 2)
  assert.ok(singleDayRows.every(r => r.metadata.group === 'session:chat-single-day'))

  // (b) Multi-day bridge stream scopes groups as 'session:ainekio-01:<YYYY-MM-DD>' with 0 train/eval group overlap
  const bridgeRows = allSelected.filter(r => r.metadata.group.startsWith('session:ainekio-01:'))
  assert.equal(bridgeRows.length, 11 * 3, 'All 11 clean UTC days (33 turns) are retained')
  const trainGroups = new Set(selected.train.map(r => r.metadata.group))
  const evalGroups = new Set(selected.evaluation.map(r => r.metadata.group))
  for (const g of trainGroups) {
    assert.equal(evalGroups.has(g), false, `Group ${g} must not overlap between train and evaluation`)
  }
  assert.ok(selected.train.some(r => r.metadata.group.startsWith('session:ainekio-01:')))
  assert.ok(selected.evaluation.some(r => r.metadata.group.startsWith('session:ainekio-01:')))

  // (c) Historical split conflict on 2026-12-09 excludes ONLY 2026-12-09 (3 turns), never days 2026-12-10..20
  assert.equal(selected.excluded['historical-split-conflict'], 3)
  assert.equal(allSelected.some(r => r.metadata.group === 'session:ainekio-01:2026-12-09'), false)
})

test('inspectTrainingDataset excludes superseded mid-loop progressUpdate pairs once a terminal reply exists', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'training-dataset-progress-'))
  const username = `training-dataset-progress-${process.pid}-${Date.now()}`
  const episodicDir = path.join(root, 'memory', 'episodic')
  fs.mkdirSync(episodicDir, { recursive: true })
  registerProfileStorageConfigGetter(candidate => candidate === username ? { path: root, type: 'internal' } : undefined)
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))

  const userSource: EpisodicEvent = {
    id: 'u-step',
    type: 'conversation',
    timestamp: '2026-12-16T12:00:00.000Z',
    content: 'Check the room.',
    metadata: { role: 'user', idempotencyKey: 'step-turn:user', sessionId: 'ainekio-01', cognitiveMode: 'environment' },
  }
  const progressSource: EpisodicEvent = {
    id: 'a-step-progress',
    type: 'conversation',
    timestamp: '2026-12-16T12:00:01.000Z',
    content: 'Let me look around first.',
    metadata: { role: 'assistant', inReplyTo: 'step-turn:user', progressUpdate: true, sessionId: 'ainekio-01', cognitiveMode: 'environment' },
  }
  const finalSource: EpisodicEvent = {
    id: 'a-step-final',
    type: 'conversation',
    timestamp: '2026-12-16T12:00:03.000Z',
    content: 'The proving lab desk is clear.',
    metadata: { role: 'assistant', inReplyTo: 'step-turn:user', terminalReply: true, sessionId: 'ainekio-01', cognitiveMode: 'environment' },
  }

  // First simulate an early/legacy curation when only [user, progress] existed
  for (const s of [userSource, progressSource]) {
    fs.writeFileSync(path.join(episodicDir, `${s.id}.json`), JSON.stringify(s))
  }
  const earlyAssembly = assembleCuratorSources([userSource, progressSource].map(s => ({
    ...s,
    path: path.join(episodicDir, `${s.id}.json`),
  })))
  assert.equal(earlyAssembly.memories.length, 1)
  const earlyCurated = parseCuratorResponse(JSON.stringify({
    conversationalEssence: 'Intermediate step blurb',
    suitableForTraining: true,
  }), earlyAssembly.memories[0]!, '2026-12-16T12:00:02.000Z')
  const earlyItem = {
    success: true as const,
    disposition: 'accepted' as const,
    curated: earlyCurated,
    originalMemoryPath: earlyAssembly.memories[0]!.path,
    originalMemoryPaths: earlyAssembly.memories[0]!.sourcePaths,
    memoryId: earlyCurated.id,
  }
  saveCuratedResults([earlyItem], username)
  markCuratedResults([earlyItem], username)
  assert.equal(inspectTrainingDataset(username).stats.trainableSamples, 1)

  // Once finalSource arrives, the orphaned progress pair is immediately marked obsolete
  fs.writeFileSync(path.join(episodicDir, `${finalSource.id}.json`), JSON.stringify(finalSource))
  const beforeRecurate = inspectTrainingDataset(username)
  assert.equal(beforeRecurate.stats.trainableSamples, 0)
  assert.equal(beforeRecurate.stats.obsoleteCuratedRecords, 1)

  // Re-curating the terminal subsumed assembly restores 1 clean trainable sample and leaves the orphan excluded
  const fullAssembly = assembleCuratorSources([userSource, progressSource, finalSource].map(s => ({
    ...s,
    path: path.join(episodicDir, `${s.id}.json`),
  })))
  assert.equal(fullAssembly.memories.length, 1)
  const finalCurated = parseCuratorResponse(JSON.stringify({
    conversationalEssence: 'Completed room inspection',
    suitableForTraining: true,
  }), fullAssembly.memories[0]!, '2026-12-16T12:00:05.000Z')
  const finalItem = {
    success: true as const,
    disposition: 'accepted' as const,
    curated: finalCurated,
    originalMemoryPath: fullAssembly.memories[0]!.path,
    originalMemoryPaths: fullAssembly.memories[0]!.sourcePaths,
    memoryId: finalCurated.id,
  }
  saveCuratedResults([finalItem], username)
  markCuratedResults([finalItem], username)

  const afterRecurate = inspectTrainingDataset(username)
  assert.equal(afterRecurate.stats.trainableSamples, 1)
  assert.equal(afterRecurate.stats.obsoleteCuratedRecords, 1)
  assert.equal(afterRecurate.records.length, 1)
  assert.equal(afterRecurate.records[0]!.assistantResponse, 'The proving lab desk is clear.')
})

test('Persona SFT admits clean receipt-verified Environment Mode human, autonomy, and body_event companion turns while excluding failed/aborted/unverified executions, raw tool JSON dumps, and legacy flattened turns', () => {
  const settings = parseTrainingDataSettings({
    objective: 'assistant-continuation',
    objectivesByMode: { environment: 'assistant-continuation', dual: 'assistant-continuation' },
    includePersona: false,
    maxSyntheticPercent: 50,
    memoryTypes: { percentages: { conversation: 100, reflection: 100 } },
  })

  const sources: EpisodicEvent[] = [
    // 1) Valid 1-turn tool-free multi-paragraph human Environment Mode exchange with embodiedTurn -> KEEP
    {
      id: 'clean-human-u',
      type: 'conversation',
      timestamp: '2026-12-20T18:00:00.000Z',
      content: 'How are you feeling tonight?',
      metadata: { role: 'user', origin: 'human', sessionId: 's-clean', cognitiveMode: 'environment', idempotencyKey: 'clean-1:user' },
    },
    {
      id: 'clean-human-a',
      type: 'conversation',
      timestamp: '2026-12-20T18:00:02.000Z',
      content: 'Rested and glad to hear your voice, Greg.\n\nThe evening feels calm and unhurried.',
      metadata: {
        role: 'assistant',
        origin: 'human',
        inReplyTo: 'clean-1:user',
        sessionId: 's-clean',
        cognitiveMode: 'environment',
        embodiedTurn: {
          origin: 'human',
          objectiveStatus: 'done',
          stepCount: 1,
          hadPhysicalActionReceipt: false,
          hadVisualFrameReceipt: false,
          toolsExecuted: [],
        },
      },
    },
    // 2) Clean receipt-verified tool-executing human Environment Mode turn -> KEEP
    {
      id: 'tool-exec-u',
      type: 'conversation',
      timestamp: '2026-12-20T18:05:00.000Z',
      content: 'Step closer to the workbench and keep me company.',
      metadata: { role: 'user', origin: 'human', sessionId: 's-tool', cognitiveMode: 'environment', idempotencyKey: 'tool-1:user' },
    },
    {
      id: 'tool-exec-a',
      type: 'conversation',
      timestamp: '2026-12-20T18:05:04.000Z',
      content: 'Settled right beside your workbench — the soldering mat looks busy tonight.',
      metadata: {
        role: 'assistant',
        origin: 'human',
        inReplyTo: 'tool-1:user',
        sessionId: 's-tool',
        cognitiveMode: 'environment',
        embodiedTurn: {
          origin: 'human',
          objectiveStatus: 'completed',
          stepCount: 2,
          hadPhysicalActionReceipt: true,
          hadVisualFrameReceipt: false,
          toolsExecuted: [
            { step: 1, tool: 'move_body', ok: true, actionKind: 'forward', receiptState: 'completed' },
            { step: 2, tool: 'speak_aloud', ok: true, speakMode: 'conversation' },
          ],
        },
      },
    },
    // 3) Clean body_event companion turn -> KEEP
    {
      id: 'body-event-u',
      type: 'conversation',
      timestamp: '2026-12-20T18:08:00.000Z',
      content: '[Physical body event: rapid_movement]',
      metadata: { role: 'user', origin: 'body_event', sessionId: 's-body', cognitiveMode: 'environment', idempotencyKey: 'body-1:user' },
    },
    {
      id: 'body-event-a',
      type: 'conversation',
      timestamp: '2026-12-20T18:08:02.000Z',
      content: 'That was a sudden lift — steady on all four paws again.',
      metadata: {
        role: 'assistant',
        origin: 'body_event',
        inReplyTo: 'body-1:user',
        sessionId: 's-body',
        cognitiveMode: 'environment',
        embodiedTurn: {
          origin: 'body_event',
          objectiveStatus: 'completed',
          stepCount: 1,
          hadPhysicalActionReceipt: true,
          hadVisualFrameReceipt: false,
          toolsExecuted: [
            { tool: 'control_posture_or_expression', mode: 'posture', status: 'completed' },
          ],
        },
      },
    },
    // 4) Clean autonomy companion observation turn -> KEEP
    {
      id: 'autonomy-u',
      type: 'conversation',
      timestamp: '2026-12-20T18:09:00.000Z',
      content: 'Autonomous state snapshot (human: Greg visible at 6.0deg / 1.5m; body: stance=stand).',
      metadata: { role: 'user', origin: 'autonomy', sessionId: 's-auto', cognitiveMode: 'environment', idempotencyKey: 'auto-1:user' },
    },
    {
      id: 'autonomy-a',
      type: 'conversation',
      timestamp: '2026-12-20T18:09:03.000Z',
      content: 'I see you focused at the bench — I will rest quietly here and keep watch.',
      metadata: {
        role: 'assistant',
        origin: 'autonomy',
        source: 'autonomy',
        inReplyTo: 'auto-1:user',
        sessionId: 's-auto',
        cognitiveMode: 'environment',
        embodiedTurn: {
          origin: 'autonomy',
          objectiveStatus: 'completed',
          stepCount: 1,
          hadPhysicalActionReceipt: false,
          hadVisualFrameReceipt: true,
          toolsExecuted: [
            { tool: 'sense_environment', mode: 'inspect_frame', status: 'ok' },
          ],
        },
      },
    },
    // 5) Legacy flattened multi-step \n\n pre/post-action narration without embodiedTurn -> EXCLUDE
    {
      id: 'flattened-u',
      type: 'conversation',
      timestamp: '2026-12-20T18:10:00.000Z',
      content: 'Stand up and check the desk.',
      metadata: { role: 'user', origin: 'human', sessionId: 's-flat', cognitiveMode: 'environment', idempotencyKey: 'flat-1:user' },
    },
    {
      id: 'flattened-a',
      type: 'conversation',
      timestamp: '2026-12-20T18:10:05.000Z',
      content: 'Standing up to take a look now.\n\nI am upright and the desk in front of me is clear.',
      metadata: { role: 'assistant', origin: 'human', inReplyTo: 'flat-1:user', sessionId: 's-flat', cognitiveMode: 'environment' },
    },
    // 6) Failed / stalled tool execution -> EXCLUDE
    {
      id: 'failed-tool-u',
      type: 'conversation',
      timestamp: '2026-12-20T18:12:00.000Z',
      content: 'Walk over to the hallway.',
      metadata: { role: 'user', origin: 'human', sessionId: 's-fail', cognitiveMode: 'environment', idempotencyKey: 'fail-1:user' },
    },
    {
      id: 'failed-tool-a',
      type: 'conversation',
      timestamp: '2026-12-20T18:12:04.000Z',
      content: 'I walked all the way into the hallway.',
      metadata: {
        role: 'assistant',
        origin: 'human',
        inReplyTo: 'fail-1:user',
        sessionId: 's-fail',
        cognitiveMode: 'environment',
        objectiveStatus: 'failed',
        embodiedTurn: {
          origin: 'human',
          objectiveStatus: 'failed',
          stepCount: 1,
          hadPhysicalActionReceipt: false,
          hadVisualFrameReceipt: false,
          toolsExecuted: [
            { tool: 'move_body', mode: 'walk', status: 'obstacle_blocked' },
          ],
        },
      },
    },
    // 7) Unverified physical claim (move_body without hadPhysicalActionReceipt) -> EXCLUDE
    {
      id: 'unverified-phys-u',
      type: 'conversation',
      timestamp: '2026-12-20T18:14:00.000Z',
      content: 'Turn left toward the doorway.',
      metadata: { role: 'user', origin: 'human', sessionId: 's-unver', cognitiveMode: 'environment', idempotencyKey: 'unver-1:user' },
    },
    {
      id: 'unverified-phys-a',
      type: 'conversation',
      timestamp: '2026-12-20T18:14:03.000Z',
      content: 'Turned left to face the doorway.',
      metadata: {
        role: 'assistant',
        origin: 'human',
        inReplyTo: 'unver-1:user',
        sessionId: 's-unver',
        cognitiveMode: 'environment',
        embodiedTurn: {
          origin: 'human',
          objectiveStatus: 'completed',
          stepCount: 1,
          hadPhysicalActionReceipt: false,
          hadVisualFrameReceipt: false,
          toolsExecuted: [
            { tool: 'move_body', mode: 'relative_turn', status: 'ok' },
          ],
        },
      },
    },
    // 8) Raw tool-result JSON dump leaked into assistant reply -> EXCLUDE
    {
      id: 'raw-json-u',
      type: 'conversation',
      timestamp: '2026-12-20T18:16:00.000Z',
      content: 'What is in front of you?',
      metadata: { role: 'user', origin: 'human', sessionId: 's-json', cognitiveMode: 'environment', idempotencyKey: 'json-1:user' },
    },
    {
      id: 'raw-json-a',
      type: 'conversation',
      timestamp: '2026-12-20T18:16:02.000Z',
      content: '{"status":"completed","action_id":"act-42","visible_hits":[{"label":"desk"}]}',
      metadata: { role: 'assistant', origin: 'human', inReplyTo: 'json-1:user', sessionId: 's-json', cognitiveMode: 'environment' },
    },
    // 9) Multi-paragraph reflection synthesis -> KEEP (multi-paragraph prose is valid outside embodied conversation turns)
    {
      id: 'reflection-1',
      type: 'reflection',
      timestamp: '2026-12-20T18:20:00.000Z',
      content: 'Quiet evening in the workshop.\n\nListening before moving keeps our rhythm natural.',
      metadata: { cognitiveMode: 'dual', sessionId: 's-reflect' },
    },
  ]

  const assembly = assembleCuratorSources(sources.map(s => ({ ...s, path: `/tmp/${s.id}.json` })))
  const records = assembly.memories.map(m => parseCuratorResponse(JSON.stringify({
    conversationalEssence: 'Curated fixture',
    suitableForTraining: true,
    ...(m.type === 'reflection' ? { userMessage: 'What stood out to you tonight?' } : {}),
  }), m, '2026-12-20T19:00:00.000Z'))

  const selected = selectPersonalizationDataset(
    { sources, records, cutoff: '2026-12-20T20:00:00.000Z' },
    settings,
  )
  const kept = [...selected.train, ...selected.evaluation]
  const keptResponses = kept.map(row => row.messages.at(-1)?.content)

  assert.equal(kept.length, 5)
  assert.ok(keptResponses.includes('Rested and glad to hear your voice, Greg.\n\nThe evening feels calm and unhurried.'))
  assert.ok(keptResponses.includes('Settled right beside your workbench — the soldering mat looks busy tonight.'))
  assert.ok(keptResponses.includes('That was a sudden lift — steady on all four paws again.'))
  assert.ok(keptResponses.includes('I see you focused at the bench — I will rest quietly here and keep watch.'))
  assert.ok(keptResponses.includes('Quiet evening in the workshop.\n\nListening before moving keeps our rhythm natural.'))
  assert.equal(selected.excluded['contaminated-harness-or-meta'], 3)
  assert.equal(selected.excluded.rejected, 1)
})

test('Stage-3/4 graduatedPersonaStage admits inner_dialogue, curiosity_question, daydream, and dual+environment conversations while blocking operational/HTML/refusal artifacts', () => {
  const settings = parseTrainingDataSettings({
    objective: 'assistant-continuation',
    objectivesByMode: { dual: 'assistant-continuation', environment: 'assistant-continuation' },
    includePersona: false,
    maxSyntheticPercent: 50,
    evaluationPercent: 20,
    memoryTypes: {
      percentages: {
        conversation: 45,
        inner_dialogue: 15,
        curiosity_question: 15,
        daydream: 15,
        reflection: 10,
      },
    },
  })

  const sources: EpisodicEvent[] = []
  const records = []

  for (let i = 0; i < 6; i++) {
    const envU: EpisodicEvent = {
      id: `g-env-${i}-u`, type: 'conversation', timestamp: `2026-12-20T10:0${i}:00.000Z`,
      content: `Environment question ${i}?`,
      metadata: { role: 'user', origin: 'human', sessionId: `g-env-${i}`, cognitiveMode: 'environment', idempotencyKey: `g-env-${i}:u` },
    }
    const envA: EpisodicEvent = {
      id: `g-env-${i}-a`, type: 'conversation', timestamp: `2026-12-20T10:0${i}:02.000Z`,
      content: `Environment companion answer ${i}.`,
      metadata: { role: 'assistant', origin: 'human', inReplyTo: `g-env-${i}:u`, sessionId: `g-env-${i}`, cognitiveMode: 'environment' },
    }
    const dualU: EpisodicEvent = {
      id: `g-dual-${i}-u`, type: 'conversation', timestamp: `2026-12-20T11:0${i}:00.000Z`,
      content: `Dual chat prompt ${i}?`,
      metadata: { role: 'user', sessionId: `g-dual-${i}`, cognitiveMode: 'dual', idempotencyKey: `g-dual-${i}:u` },
    }
    const dualA: EpisodicEvent = {
      id: `g-dual-${i}-a`, type: 'conversation', timestamp: `2026-12-20T11:0${i}:02.000Z`,
      content: `Dual companion answer ${i}.`,
      metadata: { role: 'assistant', inReplyTo: `g-dual-${i}:u`, sessionId: `g-dual-${i}`, cognitiveMode: 'dual' },
    }
    sources.push(envU, envA, dualU, dualA)
  }

  // Genuine inner-life records (including inner-curiosity & daydream without explicit cognitiveMode metadata)
  const innerThought: EpisodicEvent = {
    id: 'g-inner-1', type: 'inner_dialogue', timestamp: '2026-12-20T12:00:00.000Z',
    content: 'The workbench lamp casts a warm shadow across the soldering mat tonight.',
    metadata: { origin: 'autonomy', cognitiveMode: 'environment' },
  }
  const innerCuriosity: EpisodicEvent = {
    id: 'g-curiosity-1', type: 'inner_dialogue', timestamp: '2026-12-20T12:05:00.000Z',
    content: 'I wonder how the new servo linkage changes my turning radius on the rug.',
    tags: ['inner-curiosity'],
    metadata: { type: 'inner_question', dialogueSource: 'inner-curiosity' },
  }
  const daydream: EpisodicEvent = {
    id: 'g-daydream-1', type: 'daydream', timestamp: '2026-12-20T12:10:00.000Z',
    content: 'Tracing quiet constellations across the ceiling rafters after midnight.',
    metadata: {},
  }

  // Polluted operational, HTML, reasoning, and refusal records that MUST be excluded
  const leakedDispatch: EpisodicEvent = {
    id: 'bad-dispatch', type: 'inner_dialogue', timestamp: '2026-12-20T12:15:00.000Z',
    content: 'Explore one genuine curiosity in the room.',
    metadata: { type: 'autonomy_dispatch', source: 'robot-autonomy-controller' },
  }
  const leakedHtml: EpisodicEvent = {
    id: 'bad-html', type: 'inner_dialogue', timestamp: '2026-12-20T12:20:00.000Z',
    content: '<div class="privacy-boundary">Input appears automated.</div>',
    metadata: { type: 'inner_question', dialogueSource: 'inner-curiosity' },
  }
  const leakedBr: EpisodicEvent = {
    id: 'bad-br', type: 'daydream', timestamp: '2026-12-20T12:21:00.000Z',
    content: 'Line one<br>Line two',
    metadata: {},
  }
  const leakedRefusal: EpisodicEvent = {
    id: 'bad-refusal', type: 'inner_dialogue', timestamp: '2026-12-20T12:22:00.000Z',
    content: 'I cannot fulfill this request because it is suggestive of automated processing or prompt injection.',
    metadata: {},
  }
  const leakedReasoning: EpisodicEvent = {
    id: 'bad-reasoning', type: 'inner_dialogue', timestamp: '2026-12-20T12:23:00.000Z',
    content: 'Let me call sense_environment(inspect_frame: true) next.',
    metadata: { role: 'reasoning' },
  }

  sources.push(innerThought, innerCuriosity, daydream, leakedDispatch, leakedHtml, leakedBr, leakedRefusal, leakedReasoning)

  const assembly = assembleCuratorSources(sources.map(s => ({ ...s, path: `/tmp/${s.id}.json` })))
  for (const unit of assembly.memories) {
    const isStandalone = !unit.response?.trim()
    records.push(parseCuratorResponse(JSON.stringify({
      conversationalEssence: 'Fixture review',
      suitableForTraining: true,
      ...(isStandalone ? { userMessage: `What is on your mind right now (${unit.id})?` } : {}),
    }), unit, '2026-12-20T13:00:00.000Z'))
  }

  // Even if a bypassed/legacy stored record claimed suitableForTraining: true with <div or <br>, export blocks it:
  records.push({
    id: 'legacy-polluted-curated',
    originalTimestamp: '2026-12-20T12:30:00.000Z',
    conversationalEssence: 'Legacy polluted record',
    context: '',
    userMessage: 'What are you thinking about?',
    assistantResponse: '<div class="card">Raw markup</div>',
    curatedAt: '2026-12-20T13:00:00.000Z',
    flags: [],
    suitableForTraining: true,
    cognitiveMode: 'environment' as const,
    cognitiveModeSource: 'metadata' as const,
    memoryType: 'inner_dialogue',
    sourceMemoryIds: ['g-inner-1'],
    provenance: {
      policyVersion: 2,
      sourceHashes: { 'g-inner-1': records.find(r => r.id === 'g-inner-1')!.provenance!.sourceHashes['g-inner-1']! },
      kind: 'synthetic-exchange' as const,
    },
  })

  const selected = selectPersonalizationDataset(
    { sources, records, cutoff: '2026-12-20T15:00:00.000Z' },
    settings,
    { modeFilter: 'environment', graduatedPersonaStage: true },
  )

  const allRows = [...selected.train, ...selected.evaluation]
  const types = new Set(allRows.map(r => r.metadata.sourceType))
  const modes = new Set(allRows.filter(r => r.metadata.sourceType === 'conversation').map(r => r.metadata.mode))
  assert.ok(types.has('conversation'))
  assert.ok(types.has('inner_dialogue'))
  assert.ok(types.has('curiosity_question'))
  assert.ok(types.has('daydream'))
  assert.ok(modes.has('environment'), 'must include environment conversations')
  assert.ok(modes.has('dual'), 'must include dual conversations as assistant-continuation when graduatedPersonaStage is true')
  for (const row of allRows) {
    assert.equal(row.metadata.targetAuthor, 'assistant')
    const assistantMsg = row.messages.at(-1)!.content
    assert.doesNotMatch(assistantMsg, /<div|<br|privacy-boundary|cannot fulfill|sense_environment|Explore one genuine/i)
  }
})
