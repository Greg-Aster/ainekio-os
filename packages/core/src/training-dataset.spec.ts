import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { inspectTrainingDataset, selectPersonalizationDataset, trainingSampleContentHash, type TrainingDatasetHistory } from './training-dataset.js'
import { parseTrainingDataSettings, validatePersonalizationSample } from './training-schema.js'
import { assembleCuratorSources } from './nodes/curator/source-assembler.js'
import { parseCuratorResponse } from './nodes/curator/curator-llm.node.js'
import { saveCuratedResults } from './nodes/curator/curated-memory-saver.node.js'
import { markCuratedResults } from './nodes/curator/memory-marker.node.js'
import { registerProfileStorageConfigGetter } from './path-builder.js'
import type { EpisodicEvent } from './memory.js'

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

test('structural validator excludes test-harness fixtures, leaked curator meta-records, and raw telemetry echo loops from SFT exports', () => {
  const input = fixture(12)
  const settings = parseTrainingDataSettings({
    includePersona: false,
    objective: 'assistant-continuation',
    objectivesByMode: { dual: 'assistant-continuation', environment: 'assistant-continuation' },
  })
  const baseRecord = input.records[0]!
  const harnessByContent = {
    ...baseRecord,
    id: 'harness-content-1',
    userMessage: 'Ainekio, this is Greg’s Robot Function Tester. Take a fresh picture.',
    assistantResponse: 'Yes, Greg is at his desk.',
  }
  const harnessBySourceMeta = {
    ...input.records[1]!,
    id: 'harness-meta-1',
  }
  const metaSource = input.sources.find(s => s.id === harnessBySourceMeta.sourceMemoryIds[0])!
  metaSource.metadata = { ...metaSource.metadata, testHarness: true }

  const leakedCuratorMeta = {
    ...input.records[2]!,
    id: 'leaked-meta-1',
    assistantResponse: "This is a standalone creative writing piece in 'dream' cognitive mode. It does not contain a conversational exchange between user and assistant.",
  }
  const telemetryLoop = {
    ...input.records[3]!,
    id: 'telemetry-loop-1',
    assistantResponse: 'I did not catch that clearly — the frame shows camera_ready:false with confidence 0.0 and no motion data.',
  }
  const asyncBigBrotherCallback = {
    ...input.records[4]!,
    id: 'big-brother-cb-1',
  }
  const bbSource = input.sources.find(s => s.id === asyncBigBrotherCallback.sourceMemoryIds[1])!
  bbSource.metadata = { ...bbSource.metadata, idempotencyKey: 'big-brother-tools:task-1:effect:0:assistant' }
  const rawDelegationJson = {
    ...input.records[5]!,
    id: 'raw-delegation-json-1',
    assistantResponse: '{"currentInstruction":"what is on port 3099?","delegatedRequest":"Check port 3099"}',
  }

  const mutatedRecords = [
    harnessByContent,
    harnessBySourceMeta,
    leakedCuratorMeta,
    telemetryLoop,
    asyncBigBrotherCallback,
    rawDelegationJson,
    ...input.records.slice(6),
  ]
  const selected = selectPersonalizationDataset({ ...input, records: mutatedRecords }, settings)
  const exportedCuratedIds = new Set(
    [...selected.train, ...selected.evaluation].flatMap(row => row.metadata.curatedRecordIds),
  )
  assert.equal(exportedCuratedIds.has('harness-content-1'), false)
  assert.equal(exportedCuratedIds.has('harness-meta-1'), false)
  assert.equal(exportedCuratedIds.has('leaked-meta-1'), false)
  assert.equal(exportedCuratedIds.has('telemetry-loop-1'), false)
  assert.equal(exportedCuratedIds.has('big-brother-cb-1'), false)
  assert.equal(exportedCuratedIds.has('raw-delegation-json-1'), false)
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
