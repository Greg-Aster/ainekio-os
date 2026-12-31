#!/usr/bin/env node
/**
 * Phase 4: Automated RunPod 80GB+ QLoRA trainer & GGUF F16 LoRA exporter for
 * Ainekio & Metahuman Coding Agent (`unsloth/Qwen4-35B-A3B` + `@qwen-code/qwen-code` v0.30.0).
 *
 * Reuses metahuman's canonical RunPod credentials (`profiles/Ainekio/etc/runpod.json`),
 * Docker trainer template (`6r5jlk3b89`), FLA + causal_conv1d fast kernels,
 * `export-merged-gguf.py --lora-only`, and `terminateTrainingPod()` verified cleanup.
 *
 * Modes:
 *   # Safe read-only preflight (verifies secrets, digests, balance, active pods, 80GB GPU stock):
 *   node --import tsx brain/training/coding-lora/launch_runpod_coding_lora.mjs --preflight
 *
 *   # Wait for any active metahuman training pod (e.g. tl35b-v15) to finish, then train & auto-terminate:
 *   node --import tsx brain/training/coding-lora/launch_runpod_coding_lora.mjs --wait-for-idle-account
 *
 *   # Launch immediately on default 80GB+ GPU priority list:
 *   node --import tsx brain/training/coding-lora/launch_runpod_coding_lora.mjs
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import zlib from 'node:zlib';
import { pipeline } from 'node:stream/promises';

import { fileURLToPath } from 'node:url';
const SOURCE_ROOT = fileURLToPath(new URL('.', import.meta.url));
const METAHUMAN_ROOT = path.resolve(SOURCE_ROOT, '../../..');
const DATA_ROOT = path.join(METAHUMAN_ROOT, 'out/coding-lora');
process.chdir(METAHUMAN_ROOT);

const { loadStoredRunpodConfig } = await import('@metahuman/core/runpod-config');
const { callRunpodGraphQL, terminateTrainingPod } = await import('@metahuman/core/providers');

const DEFAULT_GPU_CANDIDATES = [
  'NVIDIA A100-SXM4-80GB',
  'NVIDIA A100 80GB PCIe',
  'NVIDIA RTX PRO 6000 Blackwell Server Edition',
  'NVIDIA H100 80GB HBM3',
];

function parseCliArgs(argv) {
  const opts = {
    runName: 'coding-agent-35b-v3-carbon-64k',
    profile: 'Ainekio',
    gpuCandidates: [...DEFAULT_GPU_CANDIDATES],
    cloudType: 'ALL',
    loraRank: 32,
    loraAlpha: 32,
    epochs: 1.0,
    learningRate: 3.0e-5,
    batchSize: 1,
    gradAccum: 8,
    maxSeqCap: 65536,
    maxHourlyUsd: 4.60,
    maxHours: 11.0,
    minBalanceUsd: 2.00,
    preflightOnly: false,
    waitForIdleAccount: false,
    allowConcurrentPods: false,
    attachExisting: false,
    skipSmokeTest: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (arg === '--check-local') {
      opts.checkLocal = true;
    } else if (arg === '--preflight' || arg === '--dry-run') {
      opts.preflightOnly = true;
    } else if (arg === '--wait-for-idle-account') {
      opts.waitForIdleAccount = true;
    } else if (arg === '--allow-concurrent-pods') {
      opts.allowConcurrentPods = true;
    } else if (arg === '--attach-existing') {
      opts.attachExisting = true;
      opts.allowConcurrentPods = true;
    } else if (arg === '--skip-smoke-test') {
      opts.skipSmokeTest = true;
    } else if (arg === '--run-name' && next) {
      opts.runName = next;
      i++;
    } else if (arg === '--gpu' && next) {
      opts.gpuCandidates = next.split(',').map(s => s.trim()).filter(Boolean);
      i++;
    } else if (arg === '--cloud-type' && next) {
      opts.cloudType = next;
      i++;
    } else if (arg === '--lora-rank' && next) {
      opts.loraRank = Number(next);
      i++;
    } else if (arg === '--lora-alpha' && next) {
      opts.loraAlpha = Number(next);
      i++;
    } else if (arg === '--epochs' && next) {
      opts.epochs = Number(next);
      i++;
    } else if (arg === '--learning-rate' && next) {
      opts.learningRate = Number(next);
      i++;
    } else if (arg === '--max-seq-cap' && next) {
      opts.maxSeqCap = Number(next);
      i++;
    } else if (arg === '--max-hourly-usd' && next) {
      opts.maxHourlyUsd = Number(next);
      i++;
    } else if (arg === '--max-hours' && next) {
      opts.maxHours = Number(next);
      i++;
    } else if (arg === '--min-balance-usd' && next) {
      opts.minBalanceUsd = Number(next);
      i++;
    } else {
      throw new Error(`Unknown or incomplete CLI flag: ${arg}`);
    }
  }
  if (!/^[A-Za-z0-9_-]{3,64}$/.test(opts.runName)) {
    throw new Error(`Invalid --run-name: ${opts.runName}`);
  }
  return opts;
}

function writePrivateJsonAtomically(filePath, value) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  const tmp = `${filePath}.tmp.${process.pid}.${randomBytes(6).toString('hex')}`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, filePath);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch {}
    throw err;
  }
}

function quoteShell(value) {
  return "'" + String(value).replace(/'/g, "'\\''") + "'";
}

async function sha256File(filePath) {
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(filePath)) {
    hash.update(chunk);
  }
  return hash.digest('hex');
}

function sshArgs(conn) {
  return [
    '-T',
    '-p', String(conn.port),
    '-i', conn.keyPath,
    '-o', 'BatchMode=yes',
    '-o', 'ConnectTimeout=12',
    '-o', 'ServerAliveInterval=15',
    '-o', 'ServerAliveCountMax=8',
    '-o', 'StrictHostKeyChecking=accept-new',
    '-o', `UserKnownHostsFile=${conn.knownHosts}`,
    `${conn.user}@${conn.host}`,
  ];
}

async function runSsh(conn, command, options = {}) {
  options.signal?.throwIfAborted();
  if (options.download) {
    fs.mkdirSync(path.dirname(options.download), { recursive: true, mode: 0o700 });
    try { fs.unlinkSync(options.download); } catch {}
  }
  const child = spawn('ssh', [...sshArgs(conn), command], {
    signal: options.signal,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const output = options.download ? fs.createWriteStream(options.download, { flags: 'wx', mode: 0o600 }) : undefined;
  let stdout = '';
  let stderr = '';

  const completion = new Promise((resolve, reject) => {
    let failure;
    child.once('error', err => { failure = err; });
    child.stdin.once('error', err => { failure = err; child.kill(); });
    child.once('close', (code, sig) => {
      if (failure || sig) reject(failure ?? new Error(`SSH ended with signal ${sig}`));
      else resolve(code ?? 1);
    });
    output?.once('error', err => { failure = err; child.kill(); });
  });

  let uploadPromise = Promise.resolve();
  if (options.uploadGzip) {
    uploadPromise = pipeline(
      fs.createReadStream(options.uploadGzip),
      zlib.createGzip({ level: 1 }),
      child.stdin,
    );
  } else if (options.upload) {
    uploadPromise = pipeline(
      fs.createReadStream(options.upload),
      child.stdin,
    );
  } else {
    child.stdin.end();
  }

  if (output) {
    child.stdout.pipe(output);
  } else {
    child.stdout.on('data', data => {
      const text = data.toString();
      if (options.stream) process.stdout.write(text);
      stdout = (stdout + text).slice(-500_000);
    });
  }
  child.stderr.on('data', data => {
    const text = data.toString();
    if (options.stream) process.stderr.write(text);
    stderr = (stderr + text).slice(-100_000);
  });

  try {
    const outDone = output
      ? new Promise((resolve, reject) => {
          output.once('finish', resolve);
          output.once('error', reject);
        })
      : Promise.resolve();
    const settled = await Promise.allSettled([completion, outDone, uploadPromise]);
    for (const s of settled) {
      if (s.status === 'rejected') throw s.reason;
    }
    return { stdout, stderr, exitCode: settled[0].value };
  } finally {
    output?.destroy();
  }
}

async function runSshWithRetry(conn, command, stage, options = {}) {
  const maxAttempts = options.retries ?? 3;
  let lastErr;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    options.signal?.throwIfAborted();
    try {
      const res = await runSsh(conn, command, options);
      if (res.exitCode === 0) return res;
      lastErr = new Error(`${stage} failed (exit ${res.exitCode}): ${res.stderr.trim().slice(-800)}`);
    } catch (err) {
      lastErr = err;
    }
    if (attempt < maxAttempts) {
      console.log(`[coding-lora-runpod] Retry ${attempt}/${maxAttempts} for "${stage}" after 5s...`);
      await delay(5000, undefined, { signal: options.signal });
    }
  }
  throw lastErr;
}

const opts = parseCliArgs(process.argv.slice(2));
const OUT_DIR = path.join(DATA_ROOT, 'runs', opts.runName);
const FINAL_DIR = path.join(OUT_DIR, 'final');
const SSH_DIR = path.join(OUT_DIR, '.ephemeral-ssh');
const SUMMARY_FILE = path.join(OUT_DIR, 'runpod-summary.json');

const DEV_JSONL = path.join(DATA_ROOT, 'coding-loop-development.jsonl');
const EVAL_JSONL = path.join(DATA_ROOT, 'coding-loop-evaluation.jsonl');
const MANIFEST_JSON = path.join(DATA_ROOT, 'coding-loop.manifest.json');

const inputs = [
  [path.join(METAHUMAN_ROOT, 'docker/runpod-trainer/requirements.txt'), 'requirements.txt', false],
  [path.join(METAHUMAN_ROOT, 'docker/runpod-trainer/train_coding_loop.py'), 'train_coding_loop.py', false],
  [path.join(METAHUMAN_ROOT, 'brain/training/environment-action-selector/export-merged-gguf.py'), 'export-merged-gguf.py', false],
  [MANIFEST_JSON, 'coding-loop.manifest.json', false],
  [DEV_JSONL, 'coding-loop-development.jsonl', true],
  [EVAL_JSONL, 'coding-loop-evaluation.jsonl', true],
];

// 1. Local input & fail-closed secret verification gate
for (const [src] of inputs) {
  if (!fs.existsSync(src) || !fs.statSync(src).isFile()) {
    throw new Error(`Missing required training input: ${src}`);
  }
}
console.log('[coding-lora-runpod] Running fail-closed local secret leak check before any network transfer...');
execFileSync('python3', [path.join(SOURCE_ROOT, 'scrub_secrets.py'), '--verify-jsonl', DEV_JSONL, EVAL_JSONL], {
  stdio: 'inherit',
});

const manifest = JSON.parse(fs.readFileSync(MANIFEST_JSON, 'utf8'));
if (manifest.owner !== 'ainekio-coding-lora' || manifest.secretScanClean !== true || manifest.zeroConversationOverlapVerified !== true) {
  throw new Error('Dataset manifest failed provenance or hygiene assertions');
}

if (opts.checkLocal) {
  console.log('Local training inputs and manifest checks passed.');
  process.exit(0);
}

const config = loadStoredRunpodConfig(opts.profile);
if (!config.apiKey || !config.templateId) {
  throw new Error(`Missing stored RunPod configuration in profiles/${opts.profile}/etc/runpod.json`);
}

// 2. Live RunPod account & 80GB+ GPU stock query
async function queryAccountAndStock() {
  return callRunpodGraphQL(
    config.apiKey,
    `query Preflight {
      myself {
        clientBalance
        currentSpendPerHr
        pods { id name desiredStatus costPerHr }
      }
      gpuTypes {
        id
        displayName
        memoryInGb
        securePrice
        communityPrice
        lowestPrice(input: { gpuCount: 1 }) {
          uninterruptablePrice
          stockStatus
        }
      }
    }`,
  );
}

let preflight = await queryAccountAndStock();
const gpuById = new Map((preflight.gpuTypes || []).map(g => [g.id, g]));

console.log('[coding-lora-runpod] Account balance: $' + Number(preflight.myself?.clientBalance ?? 0).toFixed(2)
  + ' | currentSpendPerHr: $' + Number(preflight.myself?.currentSpendPerHr ?? 0).toFixed(3)
  + ' | activePods: ' + JSON.stringify(preflight.myself?.pods ?? []));
console.log('[coding-lora-runpod] Candidate 80GB+ GPUs:');
for (const gid of opts.gpuCandidates) {
  const g = gpuById.get(gid);
  const lp = g?.lowestPrice || {};
  console.log(`  - ${gid} (${g?.memoryInGb ?? '?'} GB): lowest=$${lp.uninterruptablePrice ?? '?'}/hr, stock=${lp.stockStatus ?? 'Out'}`);
}

if (opts.preflightOnly) {
  console.log('[coding-lora-runpod] Preflight check complete (--preflight). No pod was created.');
  process.exit(0);
}

if (fs.existsSync(path.join(FINAL_DIR, 'merged-gguf/adapter-gguf/adapter.F16.gguf'))) {
  throw new Error(`Final GGUF already exists in ${FINAL_DIR}; pass a new --run-name to avoid overwriting`);
}

// 3. Optional wait for currently running pod(s) (e.g. tl35b-v15) to finish cleanly
if ((preflight.myself?.pods?.length ?? 0) > 0 && !opts.allowConcurrentPods) {
  if (!opts.waitForIdleAccount) {
    throw new Error(
      `Account currently has active pod(s): ${JSON.stringify(preflight.myself.pods)}. `
      + 'Pass --wait-for-idle-account to queue until it finishes, or --allow-concurrent-pods to run in parallel.',
    );
  }
  console.log('[coding-lora-runpod] Waiting for active pod(s) on account to finish and terminate...');
  while ((preflight.myself?.pods?.length ?? 0) > 0) {
    await delay(30_000);
    preflight = await queryAccountAndStock();
    console.log(`[coding-lora-runpod] Poll: activePods=${preflight.myself?.pods?.length ?? 0}, balance=$${Number(preflight.myself?.clientBalance ?? 0).toFixed(2)}`);
  }
  console.log('[coding-lora-runpod] Account is now idle! Proceeding with pod deployment.');
}

const balance = Number(preflight.myself?.clientBalance ?? 0);
if (balance < opts.minBalanceUsd) {
  throw new Error(
    `RunPod balance ($${balance.toFixed(2)}) is below --min-balance-usd ($${opts.minBalanceUsd.toFixed(2)}). `
    + 'Top up RunPod credits before launching an 80GB pod so training cannot be interrupted mid-epoch.',
  );
}

// 4. Ephemeral SSH keypair & durable summary initialization
fs.mkdirSync(OUT_DIR, { recursive: true, mode: 0o700 });
fs.mkdirSync(SSH_DIR, { recursive: true, mode: 0o700 });
const keyPath = path.join(SSH_DIR, 'id_ed25519');
let existingSummary = null;
if (opts.attachExisting) {
  if (!fs.existsSync(SUMMARY_FILE)) {
    throw new Error(`--attach-existing requires existing ${SUMMARY_FILE}`);
  }
  existingSummary = JSON.parse(fs.readFileSync(SUMMARY_FILE, 'utf8'));
  const backupKey = path.join(OUT_DIR, '.ephemeral-ssh-backup/id_ed25519');
  if (!fs.existsSync(keyPath) && fs.existsSync(backupKey)) {
    fs.copyFileSync(backupKey, keyPath);
    fs.chmodSync(keyPath, 0o600);
    if (fs.existsSync(`${backupKey}.pub`)) {
      fs.copyFileSync(`${backupKey}.pub`, `${keyPath}.pub`);
    }
  }
  if (!fs.existsSync(keyPath)) {
    throw new Error(`Missing SSH private key at ${keyPath} for --attach-existing`);
  }
} else {
  try { fs.unlinkSync(keyPath); } catch {}
  try { fs.unlinkSync(`${keyPath}.pub`); } catch {}
  execFileSync('ssh-keygen', ['-t', 'ed25519', '-N', '', '-C', 'metahuman-coding-lora-ephemeral', '-f', keyPath], { stdio: 'ignore' });
}
const publicKey = fs.existsSync(`${keyPath}.pub`) ? fs.readFileSync(`${keyPath}.pub`, 'utf8').trim() : '';

// Pod name MUST start with "metahuman-training-" for terminateTrainingPod() identity validation
const podName = existingSummary?.podName || `metahuman-training-${opts.profile}-coding35b-${Date.now()}`;
const summary = existingSummary ? {
  ...existingSummary,
  terminated: false,
  trainingSuccess: false,
  hyperparameters: {
    baseModel: 'unsloth/Qwen4-35B-A3B',
    loraRank: opts.loraRank,
    loraAlpha: opts.loraAlpha,
    epochs: opts.epochs,
    learningRate: opts.learningRate,
    batchSize: opts.batchSize,
    gradAccum: opts.gradAccum,
    maxSeqCap: opts.maxSeqCap,
  },
} : {
  runName: opts.runName,
  podName,
  podId: null,
  templateId: config.templateId,
  cloudType: opts.cloudType,
  gpuType: null,
  costPerHr: null,
  hyperparameters: {
    baseModel: 'unsloth/Qwen4-35B-A3B',
    loraRank: opts.loraRank,
    loraAlpha: opts.loraAlpha,
    epochs: opts.epochs,
    learningRate: opts.learningRate,
    batchSize: opts.batchSize,
    gradAccum: opts.gradAccum,
    maxSeqCap: opts.maxSeqCap,
  },
  startedAt: new Date().toISOString(),
  preAccountState: preflight.myself,
  trainingSuccess: false,
  terminated: false,
};
const saveSummary = () => writePrivateJsonAtomically(SUMMARY_FILE, summary);
saveSummary();

const controller = new AbortController();
let budgetTimer = null;

const onSignal = (sig) => {
  console.error(`[coding-lora-runpod] Received ${sig}; aborting and terminating pod...`);
  if (!controller.signal.aborted) {
    controller.abort(new Error(`Cancelled by ${sig}`));
  }
};
process.on('SIGINT', () => onSignal('SIGINT'));
process.on('SIGTERM', () => onSignal('SIGTERM'));

try {
  if (!summary.creationRequestedAt) {
    summary.creationRequestedAt = new Date().toISOString();
  }
  saveSummary();

  // Try candidate 80GB+ GPUs in priority order ONLY if stock rejection occurs with zero pod allocated
  let allocated = (opts.attachExisting && summary.podId)
    ? { id: summary.podId, costPerHr: summary.costPerHr, gpuType: summary.gpuType }
    : null;
  let lastStockErr = null;
  for (const candidateGpu of (allocated ? [] : opts.gpuCandidates)) {
    console.log(`[coding-lora-runpod] Requesting pod ${podName} on "${candidateGpu}" (template ${config.templateId})...`);
    try {
      const created = await callRunpodGraphQL(
        config.apiKey,
        'mutation CreateTrainingPod($input: PodFindAndDeployOnDemandInput) { podFindAndDeployOnDemand(input: $input) { id costPerHr } }',
        {
          input: {
            templateId: config.templateId,
            gpuTypeId: candidateGpu,
            cloudType: opts.cloudType,
            name: podName,
            gpuCount: 1,
            minVcpuCount: 8,
            minMemoryInGb: 64,
            volumeInGb: 180,
            containerDiskInGb: 40,
            volumeMountPath: '/workspace/data',
            ports: '22/tcp',
            supportPublicIp: true,
            startSsh: true,
            env: [{ key: 'SSH_PUBLIC_KEY', value: publicKey }],
          },
        },
      );
      if (created?.podFindAndDeployOnDemand?.id) {
        allocated = {
          id: created.podFindAndDeployOnDemand.id,
          costPerHr: created.podFindAndDeployOnDemand.costPerHr ?? null,
          gpuType: candidateGpu,
        };
        break;
      }
      throw new Error('podFindAndDeployOnDemand returned empty receipt');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // Verify via account inventory whether any pod with podName was secretly created before trying next GPU!
      const check = await callRunpodGraphQL(
        config.apiKey,
        'query CheckPodAfterError { myself { pods { id name costPerHr } } }',
      );
      const existing = (check.myself?.pods || []).find(p => p.name === podName);
      if (existing) {
        allocated = { id: existing.id, costPerHr: existing.costPerHr ?? null, gpuType: candidateGpu };
        break;
      }
      if (/no instances|not enough|out of stock|unavailable|supply/i.test(msg)) {
        console.warn(`[coding-lora-runpod] "${candidateGpu}" out of stock (${msg}); trying next candidate...`);
        lastStockErr = err;
        continue;
      }
      throw err;
    }
  }

  if (!allocated) {
    throw lastStockErr || new Error('All candidate 80GB+ GPUs were out of stock');
  }

  summary.podId = allocated.id;
  summary.gpuType = allocated.gpuType;
  summary.costPerHr = allocated.costPerHr;
  saveSummary();

  const priceInfo = await callRunpodGraphQL(
    config.apiKey,
    'query PodPrice($id: String!) { pod(input: { podId: $id }) { costPerHr desiredStatus } }',
    { id: summary.podId },
    { signal: controller.signal },
  );
  const gpuCost = Number(priceInfo?.pod?.costPerHr ?? summary.costPerHr ?? NaN);
  const storageHourly = (180 + 40) * 0.10 / (30 * 24);
  const totalHourly = gpuCost + storageHourly;
  summary.costPerHr = gpuCost;
  summary.totalHourlyWithStorage = Number(totalHourly.toFixed(4));
  saveSummary();

  console.log(`[coding-lora-runpod] Allocated podId=${summary.podId} (${summary.gpuType}) @ $${gpuCost}/hr (+$${storageHourly.toFixed(3)}/hr storage)`);
  if (!Number.isFinite(gpuCost) || gpuCost <= 0 || totalHourly > opts.maxHourlyUsd) {
    throw new Error(`Allocated pod rate ($${totalHourly.toFixed(2)}/hr) exceeds --max-hourly-usd ($${opts.maxHourlyUsd.toFixed(2)}/hr)`);
  }

  const effectiveMaxHours = opts.maxHours;
  const maxDurationMs = Math.round(effectiveMaxHours * 3600 * 1000);
  summary.effectiveMaxHours = Number(effectiveMaxHours.toFixed(2));
  saveSummary();
  console.log(`[coding-lora-runpod] Armed hard runaway safety timer for ${effectiveMaxHours.toFixed(2)} hours (initial balance=$${balance.toFixed(2)})`);
  budgetTimer = setTimeout(() => {
    controller.abort(new Error(`Hard training budget timer elapsed (${effectiveMaxHours.toFixed(2)}h)`));
  }, maxDurationMs);

  console.log('[coding-lora-runpod] Waiting for public SSH endpoint...');
  let conn = null;
  const knownHosts = path.join(OUT_DIR, 'known_hosts');
  for (let attempt = 1; attempt <= 120; attempt++) {
    controller.signal?.throwIfAborted();
    let status;
    try {
      status = await callRunpodGraphQL(
        config.apiKey,
        'query PodSsh($id: String!) { pod(input: { podId: $id }) { desiredStatus runtime { ports { ip isIpPublic privatePort publicPort } } } }',
        { id: summary.podId },
        { signal: controller.signal },
      );
    } catch (pollErr) {
      const pMsg = pollErr instanceof Error ? pollErr.message : String(pollErr);
      console.warn(`[coding-lora-runpod] Transient GraphQL poll warning (attempt ${attempt}/120): ${pMsg}; retrying in 5s...`);
      await delay(5000, undefined, { signal: controller.signal });
      continue;
    }
    if (!status?.pod) throw new Error('Allocated pod disappeared before SSH became ready');
    if (status.pod.desiredStatus !== 'RUNNING') {
      throw new Error(`Pod desiredStatus=${status.pod.desiredStatus} (expected RUNNING)`);
    }
    const sshPort = status.pod.runtime?.ports?.find(p => p.isIpPublic && p.privatePort === 22);
    if (sshPort && sshPort.ip && Number.isInteger(sshPort.publicPort) && sshPort.publicPort > 0) {
      const candidate = {
        user: 'root',
        host: sshPort.ip,
        port: sshPort.publicPort,
        keyPath,
        knownHosts,
      };
      const probe = await runSsh(candidate, 'nvidia-smi --query-gpu=name,memory.total --format=csv,noheader', {
        signal: controller.signal,
      }).catch(() => ({ exitCode: 255, stdout: '' }));
      if (probe.exitCode === 0) {
        conn = candidate;
        console.log(`[coding-lora-runpod] SSH ready (${candidate.host}:${candidate.port}) -> GPU: ${probe.stdout.trim()}`);
        summary.sshHost = candidate.host;
        summary.sshPort = candidate.port;
        summary.detectedGpu = probe.stdout.trim();
        saveSummary();
        break;
      }
    }
    await delay(5000, undefined, { signal: controller.signal });
  }
  if (!conn) {
    throw new Error('Pod did not expose a working SSH endpoint within 10 minutes');
  }

  const remoteRoot = `/workspace/data/${opts.runName}`;
  await runSshWithRetry(
    conn,
    `mkdir -p -m 700 /workspace/data/hf-cache /workspace/data/tmp ${quoteShell(remoteRoot)}`,
    'Create remote workspace directories',
    { signal: controller.signal },
  );

  if (opts.attachExisting) {
    console.log('[coding-lora-runpod] Stopping previous remote trainer process before re-attaching...');
    await runSsh(conn, 'pkill -f train_coding_loop.py || true; sleep 2', { signal: controller.signal });
  }

  // 5. Upload files (skipping already-matching remote files on --attach-existing) + SHA-256 verification
  const uploadedSha256 = {};
  for (const [localPath, remoteName, useGzip] of inputs) {
    const expectedHash = await sha256File(localPath);
    const dest = `${remoteRoot}/${remoteName}`;
    if (opts.attachExisting) {
      const checkRes = await runSsh(conn, `sha256sum ${quoteShell(dest)} 2>/dev/null || true`, { signal: controller.signal });
      if (checkRes.stdout.trim().split(/\s+/)[0] === expectedHash) {
        console.log(`[coding-lora-runpod] Remote ${remoteName} already matches SHA-256 (${expectedHash.slice(0, 16)}...); skipping re-upload.`);
        uploadedSha256[remoteName] = expectedHash;
        continue;
      }
    }
    console.log(`[coding-lora-runpod] Uploading ${remoteName}${useGzip ? ' (gzip stream)' : ''} (${expectedHash.slice(0, 16)}...)`);
    if (useGzip) {
      await runSshWithRetry(conn, `umask 077; gunzip > ${quoteShell(dest)}`, `Upload ${remoteName}`, {
        signal: controller.signal,
        uploadGzip: localPath,
      });
    } else {
      await runSshWithRetry(conn, `umask 077; cat > ${quoteShell(dest)}`, `Upload ${remoteName}`, {
        signal: controller.signal,
        upload: localPath,
      });
    }
    const verifyRes = await runSshWithRetry(conn, `sha256sum ${quoteShell(dest)}`, `Checksum ${remoteName}`, {
      signal: controller.signal,
    });
    const remoteHash = verifyRes.stdout.trim().split(/\s+/)[0];
    if (remoteHash !== expectedHash) {
      throw new Error(`SHA-256 mismatch on ${remoteName}: expected ${expectedHash}, got ${remoteHash}`);
    }
    uploadedSha256[remoteName] = expectedHash;
  }
  summary.uploadedInputs = uploadedSha256;
  saveSummary();

  // 6. Remote stack & FLA + causal_conv1d + Qwen4 tokenizer cache + --validate-only precheck
  console.log('[coding-lora-runpod] Preparing Unsloth + Qwen4Moe + FLA + causal_conv1d + llama.cpp GGUF converter...');
  const prepScript = [
    'set -euo pipefail',
    'export TMPDIR=/workspace/data/tmp HF_HOME=/workspace/data/hf-cache PIP_DISABLE_PIP_VERSION_CHECK=1',
    'unset HF_TOKEN HUGGING_FACE_HUB_TOKEN || true',
    `cd ${quoteShell(remoteRoot)}`,
    'if ! /workspace/unsloth-venv/bin/python -c "import transformers, unsloth, peft, gguf; from transformers.models.qwen4_moe import Qwen4MoeConfig; assert transformers.__version__ == \'5.27.0\'" >/dev/null 2>&1; then',
    '  grep -v -E "^(transformers|huggingface_hub|datasets|tokenizers|safetensors|regex|kernels)==" requirements.txt > base-requirements.txt',
    '  /workspace/unsloth-venv/bin/python -m pip install --no-cache-dir -r base-requirements.txt',
    '  /workspace/unsloth-venv/bin/python -m pip install --no-cache-dir $(grep -E "^(transformers|huggingface_hub|datasets|tokenizers|safetensors|regex|kernels)==" requirements.txt)',
    'fi',
    'if ! /workspace/unsloth-venv/bin/python -c "from fla.ops.gated_delta_rule import chunk_gated_delta_rule" >/dev/null 2>&1; then',
    '  /workspace/unsloth-venv/bin/python -m pip install --no-cache-dir --no-deps flash-linear-attention==0.6.1 fla-core==0.6.1',
    'fi',
    'if ! /workspace/unsloth-venv/bin/python -c "from causal_conv1d import causal_conv1d_fn" >/dev/null 2>&1; then',
    '  /workspace/unsloth-venv/bin/python -m pip install --no-cache-dir --no-deps "https://github.com/Dao-AILab/causal-conv1d/releases/download/v1.7.0/causal_conv1d-1.7.0%2Bcu12torch2.8cxx11abiTRUE-cp312-cp312-linux_x86_64.whl"',
    'fi',
    'if [ ! -d /workspace/llama.cpp-source/.git ]; then',
    '  rm -rf /workspace/llama.cpp-source',
    '  git clone --depth 1 https://github.com/ggml-org/llama.cpp.git /workspace/llama.cpp-source',
    'elif [ ! -f /workspace/llama.cpp-source/conversion/qwen4exp.py ] || ! grep -q "Qwen4MoeForConditionalGeneration" /workspace/llama.cpp-source/conversion/qwen4exp.py; then',
    '  git -C /workspace/llama.cpp-source pull --ff-only',
    'fi',
    '/workspace/unsloth-venv/bin/python -c "import transformers, unsloth, peft, gguf, causal_conv1d; from transformers.models.qwen4_moe import Qwen4MoeConfig; from causal_conv1d import causal_conv1d_fn; from fla.ops.gated_delta_rule import chunk_gated_delta_rule; print(\'Verified stack:\', transformers.__version__, unsloth.__version__, \'causal_conv1d=\', causal_conv1d.__version__, \'fla=\', chunk_gated_delta_rule.__module__)"',
    '/workspace/unsloth-venv/bin/python -c "from huggingface_hub import snapshot_download; p = snapshot_download(\'unsloth/Qwen4-35B-A3B\', token=False, allow_patterns=[\'config.json\', \'generation_config.json\', \'tokenizer*\', \'tokenizer-compat/*\', \'chat_template*\', \'special_tokens_map.json\', \'vocab*\', \'merges.txt\']); print(\'Cached Qwen4-35B-A3B metadata at\', p)"',
  ].join('\n');

  await runSshWithRetry(conn, prepScript, 'Prepare remote Qwen4-35B-A3B coding trainer stack', {
    signal: controller.signal,
    stream: true,
    retries: 2,
  });

  // 7. Train 64k+ QLoRA + export GGUF F16 LoRA
  console.log(`[coding-lora-runpod] Launching Qwen4-35B-A3B ${opts.maxSeqCap}-token QLoRA training + GGUF F16 LoRA export...`);
  summary.trainingStartedAt = new Date().toISOString();
  saveSummary();

  const trainAndExportScript = [
    'set -euo pipefail',
    'export TMPDIR=/workspace/data/tmp HF_HOME=/workspace/data/hf-cache LLAMA_CPP_SOURCE=/workspace/llama.cpp-source',
    'export USE_HUB_KERNELS=NO UNSLOTH_COMPILE_DISABLE=1 UNSLOTH_CE_LOSS_N_CHUNKS=32 PYTORCH_CUDA_ALLOC_CONF=expandable_segments:True PYTHONUNBUFFERED=1',
    'unset HF_TOKEN HUGGING_FACE_HUB_TOKEN || true',
    `cd ${quoteShell(remoteRoot)}`,
    'if [ ! -f final/adapter/training-result.json ]; then',
    '  if ! ls final/adapter/checkpoint-* >/dev/null 2>&1; then rm -rf final/adapter; fi',
    '  /workspace/unsloth-venv/bin/python train_coding_loop.py \\',
    '    --data coding-loop-development.jsonl \\',
    '    --eval-data coding-loop-evaluation.jsonl \\',
    '    --manifest coding-loop.manifest.json \\',
    '    --output final/adapter \\',
    '    --base-model unsloth/Qwen4-35B-A3B \\',
    `    --max-seq-cap ${opts.maxSeqCap} \\`,
    '    --load-in-4bit \\',
    `    --lora-rank ${opts.loraRank} \\`,
    `    --lora-alpha ${opts.loraAlpha} \\`,
    `    --epochs ${opts.epochs} \\`,
    `    --learning-rate ${opts.learningRate} \\`,
    `    --batch-size ${opts.batchSize} \\`,
    `    --grad-accum ${opts.gradAccum}${opts.skipSmokeTest ? ' \\\n    --skip-smoke-test' : ''}`,
    'fi',
    '/workspace/unsloth-venv/bin/python export-merged-gguf.py \\',
    '  --adapter final/adapter \\',
    '  --output final/merged-gguf \\',
    '  --lora-only',
    'ls -lh final/adapter final/merged-gguf/adapter-gguf/adapter.F16.gguf',
  ].join('\n');

  const trainRes = await runSsh(conn, trainAndExportScript, {
    signal: controller.signal,
    stream: true,
  });
  if (trainRes.exitCode !== 0) {
    throw new Error(`Remote train+export exited with ${trainRes.exitCode}: ${trainRes.stderr.trim().slice(-1000)}`);
  }

  // 8. Download & SHA-256 verify all 7 artifacts
  const artifactRelPaths = [
    'adapter/adapter_config.json',
    'adapter/adapter_model.safetensors',
    'adapter/training-result.json',
    'adapter/chat_template.jinja',
    'adapter/tokenizer_config.json',
    'adapter/tokenizer.json',
    'merged-gguf/adapter-gguf/adapter.F16.gguf',
  ];

  console.log('[coding-lora-runpod] Downloading & SHA-256 verifying 7 artifacts...');
  const verifiedArtifacts = {};
  for (const rel of artifactRelPaths) {
    const remoteFile = `${remoteRoot}/final/${rel}`;
    const localFile = path.join(FINAL_DIR, rel);
    const sumRes = await runSshWithRetry(conn, `sha256sum ${quoteShell(remoteFile)}`, `Remote sha256 ${rel}`, {
      signal: controller.signal,
    });
    const expectedHash = sumRes.stdout.trim().split(/\s+/)[0];
    if (!/^[a-f0-9]{64}$/.test(expectedHash)) {
      throw new Error(`Invalid remote SHA-256 for ${rel}: ${sumRes.stdout}`);
    }
    await runSshWithRetry(conn, `cat ${quoteShell(remoteFile)}`, `Download ${rel}`, {
      signal: controller.signal,
      download: localFile,
      retries: 3,
    });
    const localHash = await sha256File(localFile);
    if (localHash !== expectedHash) {
      throw new Error(`Downloaded SHA-256 mismatch for ${rel}: expected ${expectedHash}, got ${localHash}`);
    }
    fs.chmodSync(localFile, 0o644);
    verifiedArtifacts[rel] = localHash;
    console.log(`[coding-lora-runpod] Verified ${rel} -> ${localHash}`);
  }
  fs.chmodSync(OUT_DIR, 0o755);
  fs.chmodSync(FINAL_DIR, 0o755);
  fs.chmodSync(path.join(FINAL_DIR, 'adapter'), 0o755);
  fs.chmodSync(path.join(FINAL_DIR, 'merged-gguf'), 0o755);
  fs.chmodSync(path.join(FINAL_DIR, 'merged-gguf/adapter-gguf'), 0o755);

  summary.artifacts = verifiedArtifacts;
  summary.ggufPath = path.join(FINAL_DIR, 'merged-gguf/adapter-gguf/adapter.F16.gguf');
  summary.trainingResult = JSON.parse(fs.readFileSync(path.join(FINAL_DIR, 'adapter/training-result.json'), 'utf8'));
  summary.trainingSuccess = true;
  summary.completedTrainingAt = new Date().toISOString();
  saveSummary();
  console.log(`[coding-lora-runpod] SUCCESS! GGUF LoRA ready at: ${summary.ggufPath}`);
} catch (err) {
  summary.trainingSuccess = false;
  summary.error = err instanceof Error ? err.message : String(err);
  saveSummary();
  console.error('[coding-lora-runpod] ERROR:', summary.error);
  process.exitCode = 1;
} finally {
  if (budgetTimer) clearTimeout(budgetTimer);
  if (summary.creationRequestedAt) {
    console.log(`[coding-lora-runpod] Terminating pod ${summary.podId ?? summary.podName} (${summary.podName}) and verifying account cleanup...`);
    for (let termRetry = 1; termRetry <= 4; termRetry++) {
      try {
        const term = await terminateTrainingPod(
          config.apiKey,
          { podId: summary.podId, podName: summary.podName },
          { attempts: 20, pollIntervalMs: 5000 },
        );
        summary.podId = term.podId;
        summary.terminated = true;
        summary.cleanupConfirmedAt = term.confirmedAt;
        delete summary.terminationError;
        break;
      } catch (termErr) {
        summary.terminated = false;
        summary.terminationError = termErr instanceof Error ? termErr.message : String(termErr);
        console.error(`[coding-lora-runpod] TERMINATION WARNING (retry ${termRetry}/4):`, summary.terminationError);
        if (termRetry < 4) await delay(8000).catch(() => {});
        else process.exitCode = 1;
      }
    }
    try {
      const postAccount = await callRunpodGraphQL(
        config.apiKey,
        'query PostCheck { myself { clientBalance currentSpendPerHr pods { id name } } }',
      );
      summary.finalAccountState = postAccount.myself;
      console.log('[coding-lora-runpod] Post-cleanup account state:', JSON.stringify(postAccount.myself));
    } catch (acctErr) {
      console.error('[coding-lora-runpod] Post-check query warning:', acctErr instanceof Error ? acctErr.message : String(acctErr));
    }
  }
  if (summary.terminated || !summary.creationRequestedAt) {
    try {
      fs.rmSync(SSH_DIR, { recursive: true, force: true });
      fs.rmSync(path.join(OUT_DIR, '.ephemeral-ssh-backup'), { recursive: true, force: true });
    } catch {}
  }
  summary.completedAt = new Date().toISOString();
  saveSummary();
}
