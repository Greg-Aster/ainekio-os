import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  evaluateLoraTrainingOverview,
  listPendingTrainingApprovals,
  readMonthlyTrainingSpend,
  recordMonthlyTrainingSpend,
  requestTrainingApproval,
  resolveTrainingApproval,
  resolveTrainingTrustDecision,
  runServerlessLoraConsolidation,
} from './lora-training-orchestrator.js'
import { runRunpodServerlessTrainingJob } from '../providers/runpod.js'
import { createPresignedS3Url, loadProfileS3Config, saveProfileS3Config } from '../storage/s3-upload.js'

test('createPresignedS3Url generates valid SigV4 presigned URLs for Cloudflare R2 without leaking secrets', () => {
  const url = createPresignedS3Url(
    {
      accessKeyId: 'r2-access-key-123',
      secretAccessKey: 'super-secret-value-never-in-url',
      endpoint: 'https://acct123.r2.cloudflarestorage.com',
      bucket: 'ainekio-training',
      region: 'auto',
    },
    'mh-lora-jobs/Ainekio/coder/run1/adapter.F16.gguf',
    'PUT',
    3600,
    new Date('2026-12-16T12:00:00.000Z'),
  )

  assert.ok(url.startsWith('https://acct123.r2.cloudflarestorage.com/ainekio-training/mh-lora-jobs/Ainekio/coder/run1/adapter.F16.gguf?'))
  assert.ok(url.includes('X-Amz-Algorithm=AWS4-HMAC-SHA256'))
  assert.ok(url.includes('X-Amz-Expires=3600'))
  assert.ok(url.includes('X-Amz-Signature='))
  assert.ok(!url.includes('super-secret-value-never-in-url'))
})

test('resolveTrainingTrustDecision gates low trust levels to require_approval and auto-approves high trust / YOLO', () => {
  assert.equal(resolveTrainingTrustDecision('observe', false), 'require_approval')
  assert.equal(resolveTrainingTrustDecision('suggest', false), 'require_approval')
  assert.equal(resolveTrainingTrustDecision('supervised_auto', false), 'require_approval')
  assert.equal(resolveTrainingTrustDecision('', false), 'require_approval')
  assert.equal(resolveTrainingTrustDecision('bounded_auto', false), 'auto_approve')
  assert.equal(resolveTrainingTrustDecision('adaptive_auto', false), 'auto_approve')
  assert.equal(resolveTrainingTrustDecision('observe', true), 'auto_approve')
})

test('runRunpodServerlessTrainingJob submits, polls, computes cost, and cancels remotely on abort', async () => {
  let pollCount = 0
  const calls: string[] = []
  const fakeFetch: typeof fetch = async (input, init) => {
    const url = String(input)
    calls.push(`${init?.method || 'GET'} ${url}`)
    if (url.endsWith('/run')) {
      return Response.json({ id: 'job-serverless-1', status: 'IN_QUEUE' })
    }
    if (url.includes('/status/job-serverless-1')) {
      pollCount += 1
      if (pollCount < 2) return Response.json({ id: 'job-serverless-1', status: 'IN_PROGRESS' })
      return Response.json({
        id: 'job-serverless-1',
        status: 'COMPLETED',
        executionTime: 600_000, // 10 minutes
        delayTime: 4_000,
        output: { status: 'completed', trainLoss: 0.41, evalLoss: 0.44, ggufSha256: 'abc123' },
      })
    }
    return Response.json({ ok: true })
  }

  const res = await runRunpodServerlessTrainingJob({
    apiKey: 'rpa_test_key',
    endpointId: 'ep_test_123',
    input: { slot: 'coder' },
    pollIntervalMs: 10,
    fetch: fakeFetch,
  })
  assert.equal(res.jobId, 'job-serverless-1')
  assert.equal(res.executionTimeMs, 600_000)
  assert.ok(res.estimatedCostUsd > 0.35 && res.estimatedCostUsd < 0.45)
  assert.equal(calls.length, 3)

  // Verify abort sends /cancel/<jobId>
  const cancelCalls: string[] = []
  const abortController = new AbortController()
  const abortFetch: typeof fetch = async (input, init) => {
    const url = String(input)
    if (url.endsWith('/run')) return Response.json({ id: 'job-cancel-1', status: 'IN_QUEUE' })
    if (url.includes('/status/')) {
      abortController.abort(new Error('wake interruption'))
      return Response.json({ id: 'job-cancel-1', status: 'IN_PROGRESS' })
    }
    if (url.includes('/cancel/job-cancel-1')) {
      cancelCalls.push(url)
      return Response.json({ status: 'CANCELLED' })
    }
    return Response.json({})
  }

  await assert.rejects(
    runRunpodServerlessTrainingJob({
      apiKey: 'rpa_test_key',
      endpointId: 'ep_test_123',
      input: { slot: 'coder' },
      pollIntervalMs: 10,
      signal: abortController.signal,
      fetch: abortFetch,
    }),
    /aborted|wake interruption/i,
  )
  assert.equal(cancelCalls.length, 1)
})

test('monthly spend ledger, approvals, overview readiness, and end-to-end serverless consolidation work together', async () => {
  const username = `orch-test-${Date.now()}`
  const profileDir = path.join(process.cwd(), 'profiles', username)
  fs.mkdirSync(path.join(profileDir, 'etc'), { recursive: true })
  fs.mkdirSync(path.join(profileDir, 'persona'), { recursive: true })
  fs.mkdirSync(path.join(profileDir, 'memory', 'training', 'coding'), { recursive: true })
  fs.mkdirSync(path.join(profileDir, 'out', 'adapters'), { recursive: true })

  // Configure low trust (supervised_auto) + 35 verified coding episodes + R2 + Serverless endpoint
  fs.writeFileSync(
    path.join(profileDir, 'persona', 'decision-rules.json'),
    JSON.stringify({ version: '1.0', trustLevel: 'supervised_auto', yoloMode: false, availableModes: [], hardRules: [], softPreferences: [], decisionHeuristics: [], riskLevels: {} }),
  )
  fs.writeFileSync(
    path.join(profileDir, 'etc', 'runpod.json'),
    JSON.stringify({ apiKey: 'rpa_test', templateId: '6r5jlk3b89', gpuType: 'NVIDIA A100-SXM4-80GB', serverlessEndpointId: 'ep_qwen4_cached' }),
  )
  saveProfileS3Config(username, {
    accessKeyId: 'r2-key',
    secretAccessKey: 'r2-secret',
    endpoint: 'https://acct.r2.cloudflarestorage.com',
    bucket: 'ainekio-lora',
    region: 'auto',
  })
  assert.equal(loadProfileS3Config(username)?.bucket, 'ainekio-lora')

  const episodes = Array.from({ length: 35 }, (_, i) => JSON.stringify({
    id: `ep-${i}`,
    messages: [{ role: 'user', content: `Fix task ${i}` }, { role: 'assistant', content: `Done ${i}` }],
  })).join('\n') + '\n'
  fs.writeFileSync(path.join(profileDir, 'memory', 'training', 'coding', 'verified-episodes.jsonl'), episodes)

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-orch-'))
  try {
    const now = Date.parse('2026-12-16T12:00:00.000Z')
    const overview = evaluateLoraTrainingOverview(username, { now })
    assert.equal(overview.serverlessConfigured, true)
    assert.equal(overview.r2Configured, true)
    assert.equal(overview.trustDecision, 'require_approval')
    assert.equal(overview.slots.coder.status, 'ready')
    assert.equal(overview.slots.coder.readinessScore, 100)
    assert.equal(overview.recommendedSlot, 'coder')

    // Request & resolve approval
    const req = await requestTrainingApproval(username, {
      slot: 'coder',
      newSamples: 35,
      estimatedCostUsd: 0.42,
      reason: '35 verified episodes ready',
      notify: false,
      now,
    })
    assert.equal(req.created, true)
    assert.equal(listPendingTrainingApprovals(username).length, 1)
    assert.equal(evaluateLoraTrainingOverview(username, { now }).slots.coder.status, 'awaiting_approval')

    const resolved = resolveTrainingApproval(username, req.approval.id, 'approved', now + 1000)
    assert.equal(resolved?.status, 'approved')
    assert.equal(listPendingTrainingApprovals(username).length, 0)

    // Test runServerlessLoraConsolidation with mocked R2 + RunPod
    const datasetPath = path.join(tmpDir, 'dev.jsonl')
    fs.writeFileSync(datasetPath, episodes)
    const fakeGgufBytes = Buffer.from('GGUF-TEST-PAYLOAD')
    const fakeGgufSha = createHash('sha256').update(fakeGgufBytes).digest('hex')

    // Create a valid empty tar.gz for adapter-peft.tar.gz download
    const peftSrc = path.join(tmpDir, 'peft-src')
    fs.mkdirSync(peftSrc)
    fs.writeFileSync(path.join(peftSrc, 'adapter_config.json'), '{"r":32}')
    const { execFileSync } = await import('node:child_process')
    const fakeArchivePath = path.join(tmpDir, 'fake-peft.tar.gz')
    execFileSync('tar', ['-czf', fakeArchivePath, '-C', peftSrc, 'adapter_config.json'])
    const fakeArchiveBytes = fs.readFileSync(fakeArchivePath)

    const uploadedKeys: string[] = []
    const deletedKeys: string[] = []
    const trained = await runServerlessLoraConsolidation({
      username,
      slot: 'coder',
      runLabel: 'test-run-1',
      baseModel: 'unsloth/Qwen4-35B-A3B',
      datasetPath,
      signal: new AbortController().signal,
      now: () => now,
      uploadFile: async (_local, key) => {
        uploadedKeys.push(key)
        return { s3Key: key, uploadedBytes: 100 }
      },
      downloadFile: async (key, dest) => {
        fs.mkdirSync(path.dirname(dest), { recursive: true })
        const data = key.endsWith('.gguf') ? fakeGgufBytes : fakeArchiveBytes
        fs.writeFileSync(dest, data)
        return { downloadedBytes: data.length }
      },
      deleteObjects: async keys => {
        deletedKeys.push(...keys)
        return keys.length
      },
      runJob: async () => ({
        jobId: 'rp-job-99',
        status: 'COMPLETED',
        executionTimeMs: 480_000,
        delayTimeMs: 2_000,
        estimatedCostUsd: 0.3216,
        output: {
          status: 'completed',
          trainLoss: 0.39,
          evalLoss: 0.41,
          ggufSha256: fakeGgufSha,
          durationSeconds: 480,
          resumedFromAdapter: false,
        },
      }),
    })

    assert.equal(trained.jobId, 'rp-job-99')
    assert.equal(trained.ggufSha256, fakeGgufSha)
    assert.equal(fs.existsSync(trained.adapterPath), true)
    assert.equal(fs.existsSync(path.join(trained.peftAdapterDir, 'adapter_config.json')), true)
    assert.ok(uploadedKeys.some(k => k.endsWith('development.jsonl')))
    assert.ok(deletedKeys.length >= 3)

    // Verify monthly spend ledger recorded $0.3216 and budget cap enforces over_budget
    const spendAfter = readMonthlyTrainingSpend(username, { now })
    assert.equal(spendAfter.runs.length, 1)
    assert.equal(spendAfter.totalUsd, 0.3216)

    recordMonthlyTrainingSpend(username, {
      slot: 'coder',
      timestamp: new Date(now).toISOString(),
      jobId: 'rp-cap-fill',
      executionSeconds: 1000,
      costUsd: 4.5,
      status: 'completed',
    })
    const overBudgetOverview = evaluateLoraTrainingOverview(username, { now })
    assert.equal(overBudgetOverview.slots.coder.status, 'over_budget')
  } finally {
    fs.rmSync(profileDir, { recursive: true, force: true })
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})
