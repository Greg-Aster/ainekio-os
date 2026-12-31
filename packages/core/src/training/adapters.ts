import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { isTrainingTarget, type TrainingCandidateResult, type TrainingCandidateReview, type TrainingCandidateSummary, type TrainingMessage, type TrainingTarget } from './training-schema.js';
import { getUserContext } from '../storage/context.js';
import { ENCRYPTED_EXTENSION, isProfileEncrypted, isProfileUnlocked } from '../security/encryption.js';
import { acquireLock } from '../system/locks.js';
import { loadModelRegistry, resolveModel, resolveModelForCognitiveMode } from '../models/model-resolver.js';
import { storageClient } from '../storage/storage-client.js';
import type { ProviderOptions } from '../providers/types.js';
import {
  invalidateTrainingApprovalCache,
  normalizeApprovalEndpoint,
  readCachedTrainingApproval,
  storeCachedTrainingApproval,
} from '../providers/training-approval-cache.js';

export { invalidateTrainingApprovalCache };


/** Shared receipt validation for local/remote training and candidate review. */
export function parseTrainingCandidateResult(value: unknown, datasetId: string, baseModel: string): TrainingCandidateResult {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Candidate result is missing');
  const result = value as TrainingCandidateResult;
  if (result.version !== 1 || result.status !== 'candidate' || result.datasetId !== datasetId || result.baseModel !== baseModel) {
    throw new Error('Candidate does not match the submitted run');
  }
  for (const hash of [result.datasetId, result.configSha256, result.templateSha256]) {
    if (typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash)) throw new Error('Candidate identity is incomplete');
  }
  for (const count of [result.trainingSamples, result.evaluationSamples, result.supervisedTokens]) {
    if (!Number.isSafeInteger(count) || count < 1) throw new Error('Candidate has no complete training/evaluation evidence');
  }
  if (result.evaluationPolicy !== 'independent' || result.supervision !== 'final-assistant-only'
    || result.activation !== 'not-activated' || result.servingValidation !== 'required') throw new Error('Candidate evaluation contract is invalid');
  if (!['lora', 'full', 'full_finetune'].includes(result.trainingMode)) throw new Error('Candidate training mode is invalid');
  if (![result.baselineLoss, result.candidateLoss].every(loss => typeof loss === 'number' && Number.isFinite(loss) && loss >= 0)) {
    throw new Error('Candidate has no finite baseline and serialized-artifact evaluation');
  }
  if (result.qualityGate !== (result.candidateLoss <= result.baselineLoss ? 'passed' : 'failed')) throw new Error('Candidate quality gate contradicts its evaluation');
  if (!result.artifacts || typeof result.artifacts !== 'object' || Array.isArray(result.artifacts)) throw new Error('Candidate artifact inventory is missing');
  for (const [name, hash] of Object.entries(result.artifacts)) {
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(name) || name.includes('..') || typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash)) {
      throw new Error('Candidate artifact inventory contains an invalid filename or digest');
    }
  }
  if (!Object.keys(result.artifacts).some(name => name.endsWith('.safetensors'))
    || !result.artifacts['tokenizer_config.json'] || !result.artifacts['artifact-evaluation.json']) {
    throw new Error('Candidate has no complete weights, tokenizer and reload evaluation');
  }
  return result;
}

async function trainingArtifactHash(file: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

function trainingReviewLockName(username: string, runLabel: string): string {
  const userDigest = createHash('sha256').update(username).digest('hex').slice(0, 24);
  return `training-review-${userDigest}-${runLabel}`;
}

function normalizeOllamaModelRef(value: string): string {
  const lowered = value.trim().toLowerCase();
  return lowered.replace(/^(?:(?:[a-z0-9.-]+\.[a-z]{2,}(?::\d+)?|localhost(?::\d+)?)\/)?(?:library\/)?/, '');
}

function isStrictPathWithin(target: string, root: string): boolean {
  const rel = path.relative(root, target);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function canonicalizePath(inputPath: string): string {
  const resolved = path.resolve(inputPath);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function referencesAdaptersDirectory(value: string): boolean {
  const normalized = value.replace(/\\/g, '/');
  return normalized.includes('/out/adapters/')
    || normalized.endsWith('/out/adapters')
    || normalized.startsWith('out/adapters/');
}

function assertRealFileWithin(filePath: string, realDir: string, label: string): string {
  const realFile = fs.realpathSync(filePath);
  if (!fs.statSync(realFile).isFile()) {
    throw new Error(`${label} is not a regular file`);
  }
  if (!isStrictPathWithin(realFile, realDir) || realFile === realDir) {
    throw new Error(`${label} escapes its run directory`);
  }
  return realFile;
}

function assertRealDirWithin(dirPath: string, realParent: string, label: string): string {
  const realDir = fs.realpathSync(dirPath);
  if (!fs.statSync(realDir).isDirectory()) {
    throw new Error(`${label} is not a directory`);
  }
  if (!isStrictPathWithin(realDir, realParent) || realDir === realParent) {
    throw new Error(`${label} escapes its profile`);
  }
  return realDir;
}

function assertNoEscapingReviewSymlink(realRunDir: string): void {
  for (const name of ['review.json', `review.json${ENCRYPTED_EXTENSION}`]) {
    const candidatePath = path.join(realRunDir, name);
    try {
      const lstat = fs.lstatSync(candidatePath);
      if (lstat.isSymbolicLink()) {
        throw new Error('Candidate review escapes its run directory');
      }
      assertRealFileWithin(candidatePath, realRunDir, 'Candidate review');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
}

function resolveAdaptersRoot(
  username: string,
  options: { requireWritable?: boolean } = {},
): { root: string; realRoot: string | null; realProfileRoot: string | null; usingFallback: boolean } {
  const pathInfo = storageClient.resolvePath({
    username,
    category: 'output',
    subcategory: 'adapters',
  });
  if (!pathInfo.success || !pathInfo.path || !pathInfo.profileRoot) {
    throw new Error(pathInfo.error || `Cannot resolve adapter storage for '${username}'`);
  }
  const usingFallback = Boolean(pathInfo.usingFallback);
  if (options.requireWritable && usingFallback) {
    throw new Error(
      `Write blocked: profile is in read-only fallback mode (${pathInfo.error || 'primary storage unavailable'})`,
    );
  }
  if (!usingFallback) {
    const status = storageClient.status(username);
    if (!status.available) {
      throw new Error(status.error || `Profile storage for '${username}' is locked or unavailable`);
    }
  } else if (isProfileEncrypted(pathInfo.profileRoot) && !isProfileUnlocked(pathInfo.profileRoot)) {
    throw new Error('Profile is locked. Please unlock with your encryption password.');
  }

  const realProfileRoot = fs.existsSync(pathInfo.profileRoot) ? fs.realpathSync(pathInfo.profileRoot) : null;
  if (!fs.existsSync(pathInfo.path)) {
    return { root: pathInfo.path, realRoot: null, realProfileRoot, usingFallback };
  }
  const realRoot = fs.realpathSync(pathInfo.path);
  if (realProfileRoot && !isStrictPathWithin(realRoot, realProfileRoot)) {
    throw new Error('Training adapters directory escapes its profile');
  }
  return { root: pathInfo.path, realRoot, realProfileRoot, usingFallback };
}

/** Verify exact persisted files; this never changes an accepted adapter. */
const verifiedArtifacts = new Map<string, { stamp: string; result: TrainingCandidateResult }>();
export async function verifyTrainingCandidate(
  directory: string,
  expected: { datasetId: string; baseModel: string; configPath: string; evaluationSha256: string; requireGguf: boolean; ggufArtifact?: 'model.gguf' | 'adapter.gguf' },
): Promise<TrainingCandidateResult> {
  const root = fs.realpathSync(directory);
  const receiptPath = assertRealFileWithin(path.join(root, 'training-result.json'), root, 'Candidate receipt');
  const realConfigPath = fs.realpathSync(expected.configPath);
  if (!fs.statSync(realConfigPath).isFile()) throw new Error('Candidate configuration is not a regular file');
  const result = parseTrainingCandidateResult(JSON.parse(fs.readFileSync(receiptPath, 'utf8')), expected.datasetId, expected.baseModel);
  const stamp = JSON.stringify([expected, [receiptPath, realConfigPath, ...Object.keys(result.artifacts).map(name => path.join(root, name))].map(file => {
    const real = fs.realpathSync(file);
    const stat = fs.statSync(real, { bigint: true });
    return [file, real, String(stat.dev), String(stat.ino), String(stat.size), String(stat.mtimeNs), String(stat.ctimeNs)];
  })]);
  const cached = verifiedArtifacts.get(root);
  if (cached?.stamp === stamp) return cached.result;
  if (await trainingArtifactHash(realConfigPath) !== result.configSha256) throw new Error('Candidate configuration checksum differs from the submitted configuration');
  if (expected.requireGguf && !result.artifacts[expected.ggufArtifact ?? 'model.gguf']) throw new Error('Requested GGUF was not produced');
  for (const [name, expectedHash] of Object.entries(result.artifacts)) {
    const file = assertRealFileWithin(path.join(root, name), root, 'Candidate artifact');
    if (path.dirname(file) !== root) throw new Error('Candidate artifact escapes its run directory');
    if (await trainingArtifactHash(file) !== expectedHash) throw new Error('Candidate artifact checksum mismatch: ' + name);
  }
  const evaluationPath = assertRealFileWithin(path.join(root, 'artifact-evaluation.json'), root, 'Candidate evaluation');
  const report = JSON.parse(fs.readFileSync(evaluationPath, 'utf8'));
  if (report.version !== 1 || report.evaluationSha256 !== expected.evaluationSha256 || report.loss !== result.candidateLoss || report.count !== result.evaluationSamples) {
    throw new Error('Serialized-artifact evaluation differs from the candidate receipt');
  }
  if (!report.artifacts || typeof report.artifacts !== 'object' || Array.isArray(report.artifacts)) throw new Error('Serialized-artifact evaluation has no file inventory');
  const evaluatedFiles = Object.keys(result.artifacts).filter(name => !['model.gguf', 'adapter.gguf', 'artifact-evaluation.json'].includes(name)).sort();
  if (JSON.stringify(Object.keys(report.artifacts).sort()) !== JSON.stringify(evaluatedFiles)
    || evaluatedFiles.some(name => report.artifacts[name] !== result.artifacts[name])) throw new Error('Evaluation did not load these exact weights and tokenizer files');
  verifiedArtifacts.set(root, { stamp, result });
  if (verifiedArtifacts.size > 8) verifiedArtifacts.delete(verifiedArtifacts.keys().next().value!);
  return result;
}

export interface ActiveAdapterInfo {
  modelName: string;
  activatedAt: string;
  adapterPath?: string;
  dataset?: string;
  status?: string;
  date?: string;
  trainingMethod?: string;
  runLabel?: string;
  baseModel?: string;
  target?: string;
}

const RUN_LABEL = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z$/;
function candidateRoot(username: string, runLabel: string, options: { requireWritable?: boolean } = {}): string {
  if (!RUN_LABEL.test(runLabel)) throw new Error('Invalid training run label');
  const { root, realRoot } = resolveAdaptersRoot(username, options);
  const dateSegment = runLabel.slice(0, 10);
  const directory = path.join(root, dateSegment, runLabel);
  if (fs.existsSync(directory)) {
    const expectedRoot = realRoot ?? fs.realpathSync(root);
    const realDirectory = fs.realpathSync(directory);
    if (realDirectory !== path.join(expectedRoot, dateSegment, runLabel)) {
      throw new Error('Training candidate directory escapes its profile');
    }
    return realDirectory;
  }
  return directory;
}

function readContainedJSON(realRunDir: string, filename: string, label: string): any {
  const realFile = assertRealFileWithin(path.join(realRunDir, filename), realRunDir, label);
  return JSON.parse(fs.readFileSync(realFile, 'utf8'));
}

function readCandidateReview(
  username: string,
  runLabel: string,
  realRunDir: string,
): TrainingCandidateReview | undefined {
  assertNoEscapingReviewSymlink(realRunDir);
  const plainExists = fs.existsSync(path.join(realRunDir, 'review.json'));
  const encExists = fs.existsSync(path.join(realRunDir, `review.json${ENCRYPTED_EXTENSION}`));
  if (!plainExists && !encExists) return undefined;

  const relativePath = `${runLabel.slice(0, 10)}/${runLabel}/review.json`;
  const readResult = storageClient.readSync({
    username,
    category: 'output',
    subcategory: 'adapters',
    relativePath,
    encoding: 'utf8',
  });
  if (!readResult.success || typeof readResult.data !== 'string') {
    if (readResult.error?.startsWith('File not found:')) return undefined;
    throw new Error(readResult.error || `Failed to read candidate review for ${runLabel}`);
  }
  return JSON.parse(readResult.data) as TrainingCandidateReview;
}

function writeCandidateReview(
  username: string,
  runLabel: string,
  realRunDir: string,
  review: TrainingCandidateReview,
): void {
  candidateRoot(username, runLabel, { requireWritable: true });
  assertNoEscapingReviewSymlink(realRunDir);
  const relativePath = `${runLabel.slice(0, 10)}/${runLabel}/review.json`;
  const writeResult = storageClient.writeSync({
    username,
    category: 'output',
    subcategory: 'adapters',
    relativePath,
    data: `${JSON.stringify(review, null, 2)}\n`,
    encoding: 'utf8',
  });
  if (!writeResult.success) {
    throw new Error(writeResult.error || `Failed to save candidate review for ${runLabel}`);
  }
  invalidateTrainingApprovalCache({ username });
}

function hashJSON(value: unknown): string { return createHash('sha256').update(JSON.stringify(value)).digest('hex'); }

export function listTrainingCandidates(username: string): TrainingCandidateSummary[] {
  const { realRoot } = resolveAdaptersRoot(username);
  if (!realRoot) return [];
  const candidates: TrainingCandidateSummary[] = [];
  for (const date of fs.readdirSync(realRoot, { withFileTypes: true })) {
    if (date.isSymbolicLink() || !date.isDirectory() || !/^\d{4}-\d{2}-\d{2}$/.test(date.name)) continue;
    let realDateDir: string;
    try {
      realDateDir = assertRealDirWithin(path.join(realRoot, date.name), realRoot, 'Training date directory');
    } catch {
      continue;
    }
    for (const entry of fs.readdirSync(realDateDir, { withFileTypes: true })) {
      if (entry.isSymbolicLink() || !entry.isDirectory() || !RUN_LABEL.test(entry.name)) continue;
      if (entry.name.slice(0, 10) !== date.name) continue;
      try {
        const directory = candidateRoot(username, entry.name);
        if (!fs.existsSync(path.join(directory, 'run.json'))) continue;
        const run = readContainedJSON(directory, 'run.json', 'Candidate run metadata');
        if (run.username !== username || run.runLabel !== entry.name) {
          throw new Error('Training candidate profile identity is invalid');
        }
        const configPath = path.join(directory, 'config.json');
        const target = fs.existsSync(configPath)
          ? readContainedJSON(directory, 'config.json', 'Candidate config').trainingTarget
          : run.trainingTarget;
        if (typeof target !== 'string' || !target.trim()) {
          throw new Error('Training run has no recorded serving target: ' + entry.name);
        }
        const candidateSubdir = path.join(directory, run.method === 'fine-tune' ? 'model' : 'adapter');
        const candidateDirectory = fs.existsSync(candidateSubdir)
          ? assertRealDirWithin(candidateSubdir, directory, 'Training candidate artifact directory')
          : candidateSubdir;
        const review = readCandidateReview(username, entry.name, directory);
        candidates.push({
          runLabel: entry.name, status: run.status, method: run.method, baseModel: run.baseModel,
          target, datasetId: run.datasetId,
          candidateDirectory,
          trainingSamples: run.trainingSamples, evaluationSamples: run.evaluationSamples,
          baselineLoss: run.baselineLoss, candidateLoss: run.candidateLoss, qualityGate: run.qualityGate,
          error: run.error, ...(review ? { review } : {}),
        });
      } catch (error) {
        if (error instanceof Error && /Profile is locked/i.test(error.message)) {
          throw error;
        }
        // Isolate malformed historical run directories so one corrupt entry cannot brick
        // candidate discovery or unrelated model inference.
        console.warn(`[adapters] Skipping malformed candidate directory ${entry.name}:`, (error as Error).message);
      }
    }
  }
  return candidates.sort((a, b) => b.runLabel.localeCompare(a.runLabel));
}

async function candidateForReview(username: string, runLabel: string, preloadedSummary?: TrainingCandidateSummary) {
  const root = candidateRoot(username, runLabel);
  const summary = preloadedSummary ?? listTrainingCandidates(username).find(candidate => candidate.runLabel === runLabel);
  if (!summary || summary.status !== 'candidate') throw new Error('This run has no passing candidate to review');
  if (!isTrainingTarget(summary.target)) throw new Error('This historical candidate uses a retired serving provider: ' + summary.target);
  const manifest = readContainedJSON(root, 'dataset-manifest.json', 'Candidate dataset manifest');
  const { datasetId, ...snapshot } = manifest;
  if (hashJSON(snapshot) !== datasetId || datasetId !== summary.datasetId) throw new Error('Candidate dataset manifest changed');
  const realCandidateDir = assertRealDirWithin(summary.candidateDirectory, root, 'Training candidate artifact directory');
  const realConfigPath = assertRealFileWithin(path.join(root, 'config.json'), root, 'Candidate configuration');
  const result = await verifyTrainingCandidate(realCandidateDir, {
    datasetId, baseModel: summary.baseModel, configPath: realConfigPath,
    evaluationSha256: manifest.evaluation.sha256, requireGguf: true,
    ggufArtifact: summary.target === 'llama-cpp' && summary.method !== 'fine-tune' ? 'adapter.gguf' : 'model.gguf',
  });
  if (result.qualityGate !== 'passed') throw new Error('The independent evaluation gate failed');
  return { summary: { ...summary, candidateDirectory: realCandidateDir }, root, manifest, result };
}

export function trainingCandidateModelName(username: string, runLabel: string, target: string): string {
  if (!RUN_LABEL.test(runLabel)) throw new Error('Invalid training run label');
  return target === 'ollama' ? ('personalization-' + username + '-' + runLabel).toLowerCase() + ':candidate' : runLabel;
}

async function inspectCandidateServing(username: string, candidate: Awaited<ReturnType<typeof candidateForReview>>, signal?: AbortSignal,
  configuration?: NonNullable<TrainingCandidateReview['servingConfiguration']>) {
  signal?.throwIfAborted();
  const { loadBackendConfig } = await import('../models/llm-backend.js');
  const config = loadBackendConfig();
  const { summary, result } = candidate;
  const model = configuration?.model ?? trainingCandidateModelName(username, summary.runLabel, summary.target);
  if (summary.target === 'llama-cpp') {
    const { callLlamaCpp, getLlamaCppAdapters, getLlamaCppProperties } = await import('../providers/llama-cpp.js');
    const selected = configuration ? undefined : resolveModel('persona', undefined, username);
    const serving = { ...config.llamaCpp,
      ...(selected?.provider === 'llama-cpp' ? { ...selected.options, model: selected.model } : {}),
      ...(summary.method === 'fine-tune' ? { model } : {}),
      ...(configuration ? { endpoint: configuration.endpoint, model: configuration.model } : {}), enableThinking: false };
    const properties = await getLlamaCppProperties(serving, signal);
    if (typeof properties.chat_template !== 'string' || !properties.chat_template.trim()) {
      throw new Error('llama.cpp did not confirm an installed chat template');
    }
    const artifact = assertRealFileWithin(
      path.join(summary.candidateDirectory, summary.method === 'fine-tune' ? 'model.gguf' : 'adapter.gguf'),
      summary.candidateDirectory,
      'Candidate GGUF artifact',
    );
    const loaded = summary.method === 'fine-tune' ? undefined
      : (await getLlamaCppAdapters(serving, signal)).find(adapter => canonicalizePath(adapter.path) === artifact);
    if (summary.method === 'fine-tune'
      ? canonicalizePath(properties.model_path) !== artifact : !loaded) {
      throw new Error(`Load this exact candidate artifact through the existing llama.cpp service before review (${path.basename(artifact)} for run ${summary.runLabel})`);
    }
    const lora = loaded ? [{ path: artifact, scale: 1 }] : [];
    return { model: serving.model, config: serving,
      configuration: { endpoint: serving.endpoint, model: serving.model, lora },
      identity: hashJSON({ endpoint: serving.endpoint, model: serving.model, modelPath: properties.model_path,
        template: properties.chat_template, parameters: properties.default_generation_settings, lora,
        artifact: result.artifacts[path.basename(artifact)] }),
      chat: async (model: string, messages: TrainingMessage[]) => (await callLlamaCpp({ ...serving, model }, messages,
        { temperature: 0, enableThinking: false, lora, signal })).content };
  }
  if (summary.target === 'ollama') {
    const { OllamaClient } = await import('../models/ollama.js');
    const endpoint = configuration?.endpoint ?? config.ollama.endpoint;
    const client = new OllamaClient(endpoint);
    const detail = await client.showModel(model, signal);
    if (typeof detail.template !== 'string' || !detail.template.trim()
        || typeof detail.modelfile !== 'string' || !detail.modelfile.includes('sha256-' + result.artifacts['model.gguf'])) {
      throw new Error('Ollama did not confirm this exact GGUF and an installed chat template');
    }
    return { model, configuration: { endpoint, model, lora: [] }, identity: hashJSON({ endpoint, model, template: detail.template,
      parameters: detail.parameters, modelfile: detail.modelfile }),
      chat: async (model: string, messages: TrainingMessage[]) => (await client.chat(model, messages,
        { temperature: 0, think: false, signal })).message.content };
  }
  throw new Error('Unsupported candidate serving provider: ' + summary.target);
}

/** Prepare the exact artifact, without changing a role or the backend's default model. */
export async function prepareTrainingCandidate(username: string, runLabel: string, signal?: AbortSignal): Promise<{ model: string }> {
  signal?.throwIfAborted();
  candidateRoot(username, runLabel);
  const lock = acquireLock(trainingReviewLockName(username, runLabel), { exitOnSignal: false });
  try {
    const candidate = await candidateForReview(username, runLabel);
    signal?.throwIfAborted();
    if (candidate.summary.review?.decision === 'accepted') throw new Error('This candidate is already accepted; use Model Settings to assign its existing model');
    const { loadBackendConfig } = await import('../models/llm-backend.js');
    const config = loadBackendConfig();
    const model = trainingCandidateModelName(username, runLabel, candidate.summary.target);
    if (candidate.summary.target === 'ollama') {
      const { createOllamaGgufModel } = await import('../models/ollama-lora.js');
      const modelGguf = assertRealFileWithin(
        path.join(candidate.summary.candidateDirectory, 'model.gguf'),
        candidate.summary.candidateDirectory,
        'Candidate GGUF artifact',
      );
      await createOllamaGgufModel(model, modelGguf, config.ollama.endpoint, candidate.summary.candidateDirectory, { signal, username });
    }
    return { model: (await inspectCandidateServing(username, candidate, signal)).model };
  } finally { lock.release(); }
}

/** Compare bounded user-selected prompts on the actual serving backend. */
export async function testTrainingCandidate(
  username: string,
  runLabel: string,
  input: { baselineModel: string; baselineProvider: TrainingTarget; prompts: string[] },
  signal?: AbortSignal,
): Promise<TrainingCandidateReview> {
  signal?.throwIfAborted();
  candidateRoot(username, runLabel, { requireWritable: true });
  if (!isTrainingTarget(input.baselineProvider)) throw new Error('Unsupported baseline serving provider');
  if (typeof input.baselineModel !== 'string' || !input.baselineModel.trim() || input.baselineModel.length > 300
      || !Array.isArray(input.prompts) || input.prompts.length < 3 || input.prompts.length > 8
      || input.prompts.some(prompt => typeof prompt !== 'string' || !prompt.trim() || prompt.length > 4000)
      || new Set(input.prompts).size !== input.prompts.length) throw new Error('Supply a baseline model and three to eight distinct review prompts (up to 4000 characters each)');
  const lock = acquireLock(trainingReviewLockName(username, runLabel), { exitOnSignal: false });
  try {
    const candidate = await candidateForReview(username, runLabel);
    signal?.throwIfAborted();
    if (candidate.summary.review?.decision === 'accepted') throw new Error('An accepted review is immutable; use Models to switch or roll back');
    const serving = await inspectCandidateServing(username, candidate, signal);
    if (input.baselineProvider === candidate.summary.target && input.baselineModel === serving.model
      && !(candidate.summary.target === 'llama-cpp' && candidate.summary.method !== 'fine-tune')) throw new Error('Baseline and candidate must be different models');
    const { loadBackendConfig } = await import('../models/llm-backend.js');
    const config = loadBackendConfig();
    let baselineChat: (messages: TrainingMessage[]) => Promise<string>;
    if (input.baselineProvider === 'llama-cpp') {
      const { callLlamaCpp, getLlamaCppProperties } = await import('../providers/llama-cpp.js');
      const baseline = { ...config.llamaCpp, ...('config' in serving ? serving.config : {}), model: input.baselineModel };
      await getLlamaCppProperties(baseline, signal);
      baselineChat = async messages => (await callLlamaCpp(baseline, messages,
        { temperature: 0, enableThinking: false, lora: [], signal })).content;
    } else {
      const { OllamaClient } = await import('../models/ollama.js');
      const client = new OllamaClient(config.ollama.endpoint);
      await client.showModel(input.baselineModel, signal);
      baselineChat = async messages => (await client.chat(input.baselineModel, messages, { temperature: 0, think: false, signal })).message.content;
    }
    const cases: TrainingCandidateReview['cases'] = [];
    for (const prompt of input.prompts) {
      signal?.throwIfAborted();
      const messages: TrainingMessage[] = [
        ...(candidate.manifest.systemPrompt ? [{ role: 'system' as const, content: candidate.manifest.systemPrompt }] : []),
        { role: 'user', content: prompt },
      ];
      const baseline = await baselineChat(messages);
      const response = await serving.chat(serving.model, messages);
      if (!baseline.trim() || !response.trim()) throw new Error('Serving review returned an empty response');
      cases.push({ prompt, baseline, candidate: response });
    }
    if ((await inspectCandidateServing(username, candidate, signal)).identity !== serving.identity) throw new Error('Serving configuration changed during review');
    const receiptPath = assertRealFileWithin(
      path.join(candidate.summary.candidateDirectory, 'training-result.json'),
      candidate.summary.candidateDirectory,
      'Candidate receipt',
    );
    const review: TrainingCandidateReview = {
      id: hashJSON({ runLabel, cases, identity: serving.identity, at: new Date().toISOString() }),
      runLabel, datasetId: candidate.manifest.datasetId, provider: candidate.summary.target as TrainingTarget, model: serving.model,
      baselineModel: input.baselineModel, baselineProvider: input.baselineProvider, servingIdentity: serving.identity,
      servingConfiguration: serving.configuration,
      artifactReceiptHash: await trainingArtifactHash(receiptPath),
      createdAt: new Date().toISOString(), cases,
    };
    writeCandidateReview(username, runLabel, candidate.root, review);
    return review;
  } finally { lock.release(); }
}

export async function decideTrainingCandidate(username: string, runLabel: string,
  input: { reviewId: string; decision: 'accepted' | 'rejected'; notes: string; checks: boolean[] },
  signal?: AbortSignal): Promise<TrainingCandidateReview> {
  signal?.throwIfAborted();
  candidateRoot(username, runLabel, { requireWritable: true });
  const lock = acquireLock(trainingReviewLockName(username, runLabel), { exitOnSignal: false });
  try {
    const candidate = await candidateForReview(username, runLabel);
    signal?.throwIfAborted();
    const review = candidate.summary.review;
    if (!review || review.id !== input.reviewId || review.decision === 'accepted' || review.reopenedAt) throw new Error('The review is missing, superseded, or already accepted; run a fresh comparison');
    if (!['accepted', 'rejected'].includes(input.decision) || typeof input.notes !== 'string' || !input.notes.trim() || input.notes.length > 8000) throw new Error('A review decision and notes are required');
    if (input.decision === 'accepted' && (!Array.isArray(input.checks) || input.checks.length !== review.cases.length || input.checks.some(value => value !== true))) {
      throw new Error('Review every candidate response before acceptance');
    }
    const receiptPath = assertRealFileWithin(
      path.join(candidate.summary.candidateDirectory, 'training-result.json'),
      candidate.summary.candidateDirectory,
      'Candidate receipt',
    );
    if (review.artifactReceiptHash !== await trainingArtifactHash(receiptPath)
        || review.servingIdentity !== (await inspectCandidateServing(username, candidate, signal)).identity) throw new Error('Artifact or serving identity changed after review');
    const decided = { ...review, decision: input.decision, notes: input.notes.trim(), reviewedAt: new Date().toISOString() };
    writeCandidateReview(username, runLabel, candidate.root, decided);
    invalidateTrainingApprovalCache({ username });
    return decided;
  } finally { lock.release(); }
}

/** Reopening suspends approval until a fresh serving comparison is accepted. */
export async function reopenTrainingCandidateReview(username: string, runLabel: string): Promise<TrainingCandidateReview> {
  candidateRoot(username, runLabel, { requireWritable: true });
  invalidateTrainingApprovalCache({ username });
  const lock = acquireLock(trainingReviewLockName(username, runLabel), { exitOnSignal: false });
  try {
    const candidate = await candidateForReview(username, runLabel);
    if (!candidate.summary.review) throw new Error('This candidate has no prior serving review');
    const review: TrainingCandidateReview = { ...candidate.summary.review, decision: 'rejected',
      notes: 'Serving review reopened by the owner; approval is suspended until a fresh comparison is accepted.', reopenedAt: new Date().toISOString(), reviewedAt: new Date().toISOString() };
    writeCandidateReview(username, runLabel, candidate.root, review);
    invalidateTrainingApprovalCache({ username });
    return review;
  } finally { lock.release(); }
}

/** Existing model-role assignment calls this gate for every known training artifact. */
export async function assertTrainingModelApproved(username: string | undefined, provider: string, model: string,
  options: Pick<ProviderOptions, 'endpoint' | 'lora' | 'signal'> = {}, phase: 'assignment' | 'inference' = 'inference'): Promise<TrainingCandidateSummary | null> {
  const loraEntries = options.lora ?? [];
  for (const adapter of loraEntries) {
    if (!adapter.path) {
      if (adapter.id !== undefined) {
        throw new Error('Training model approval error: numeric LoRA id without verified path is not permitted');
      }
      throw new Error('Training model approval error: LoRA entry without verified path is not permitted');
    }
  }

  const trimmedModel = typeof model === 'string' ? model.trim() : '';
  const normalizedOllamaModel = normalizeOllamaModelRef(trimmedModel);
  const lastOllamaSegment = normalizedOllamaModel.split('/').pop() ?? normalizedOllamaModel;
  const normalizedAdapterPaths = loraEntries.map(adapter => path.resolve(adapter.path!));
  const canonicalAdapterPaths = loraEntries.map(adapter => canonicalizePath(adapter.path!));
  const canonicalModel = (trimmedModel.includes('/') || trimmedModel.includes('\\')) ? canonicalizePath(trimmedModel) : trimmedModel;

  // Fast-path return null for ordinary non-training models/adapters so unrelated local inference
  // does not scan historical training directories.
  const referencesTrainingArtifact = (
    normalizedOllamaModel.startsWith('personalization-')
    || lastOllamaSegment.startsWith('personalization-')
    || RUN_LABEL.test(trimmedModel)
    || referencesAdaptersDirectory(trimmedModel)
    || referencesAdaptersDirectory(canonicalModel)
    || loraEntries.some(adapter => referencesAdaptersDirectory(adapter.path!))
    || normalizedAdapterPaths.some(referencesAdaptersDirectory)
    || canonicalAdapterPaths.some(referencesAdaptersDirectory)
  );
  if (!referencesTrainingArtifact) {
    return null;
  }

  // Reject symbolic links attempting to alias a training adapter path.
  for (const resolvedPath of normalizedAdapterPaths) {
    try {
      if (fs.lstatSync(resolvedPath).isSymbolicLink()) {
        throw new Error('Training model approval error: symbolic link LoRA paths are not permitted');
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }

  options.signal?.throwIfAborted();

  let realProfileRoot: string | null = null;
  if (username) {
    realProfileRoot = resolveAdaptersRoot(username).realProfileRoot;
    if (provider === 'llama-cpp' && loraEntries.length > 0 && realProfileRoot) {
      for (const canonicalPath of canonicalAdapterPaths) {
        if (referencesAdaptersDirectory(canonicalPath) && !isStrictPathWithin(canonicalPath, realProfileRoot)) {
          throw new Error('Training model approval error: LoRA path escapes profile directory');
        }
      }
    }
  }

  const { loadBackendConfig } = await import('../models/llm-backend.js');
  const backend = loadBackendConfig();
  const effectiveEndpoint = options.endpoint ?? (provider === 'llama-cpp' ? backend.llamaCpp.endpoint : backend.ollama.endpoint);
  const normalizedModelKey = provider === 'ollama' ? normalizedOllamaModel : trimmedModel;
  const canonicalLoraKey = JSON.stringify(canonicalAdapterPaths.map((adapterPath, index) => [adapterPath, loraEntries[index]!.scale]));
  const approvalCacheKey = username
    ? JSON.stringify([username, provider, normalizedModelKey, normalizeApprovalEndpoint(effectiveEndpoint), canonicalLoraKey, phase])
    : null;

  if (approvalCacheKey) {
    const cachedCandidate = readCachedTrainingApproval(approvalCacheKey);
    if (cachedCandidate) return cachedCandidate;
  }

  const candidates = username ? listTrainingCandidates(username) : [];
  const candidate = candidates.find(item => item.target === provider && (
    item.target === 'llama-cpp' && item.method !== 'fine-tune'
      ? canonicalAdapterPaths.includes(canonicalizePath(path.join(item.candidateDirectory, 'adapter.gguf')))
      : [
          trainingCandidateModelName(username!, item.runLabel, item.target),
          item.candidateDirectory,
          canonicalizePath(item.candidateDirectory),
          item.review?.model,
        ].some(value => typeof value === 'string' && (
          value === trimmedModel
          || value === canonicalModel
          || (item.target === 'ollama' && normalizeOllamaModelRef(value) === normalizedOllamaModel)
        ))
  ));
  if (!candidate || !username) {
    throw new Error('This personalization artifact has no review owned by your profile');
  }
  if (candidate.review?.decision !== 'accepted') throw new Error('Review and accept this candidate in Training History before assigning a model role');
  const verified = await candidateForReview(username, candidate.runLabel, candidate);
  const candidateAdapterPath = candidate.target === 'llama-cpp' && candidate.method !== 'fine-tune'
    ? canonicalizePath(path.join(candidate.candidateDirectory, 'adapter.gguf'))
    : null;
  const requestedLora = provider === 'llama-cpp'
    ? loraEntries
        .map((adapter, index) => ({ path: canonicalAdapterPaths[index]!, scale: adapter.scale }))
        .filter(entry =>
          loraEntries.length <= 1
          || referencesAdaptersDirectory(entry.path)
          || (candidateAdapterPath !== null && entry.path === candidateAdapterPath),
        )
    : [];
  const requested = {
    endpoint: effectiveEndpoint,
    model: normalizedModelKey,
    lora: requestedLora,
  };
  const recorded = candidate.review.servingConfiguration;
  const canonicalRecorded = recorded ? {
    endpoint: recorded.endpoint,
    model: provider === 'ollama' ? normalizeOllamaModelRef(recorded.model) : recorded.model,
    lora: provider === 'llama-cpp'
      ? recorded.lora.map(entry => ({ path: canonicalizePath(entry.path), scale: entry.scale }))
      : [],
  } : null;
  if (!canonicalRecorded || hashJSON(canonicalRecorded) !== hashJSON(requested)) {
    throw new Error('Accepted training serving configuration changed or was not recorded; run a fresh serving comparison');
  }
  const receiptPath = assertRealFileWithin(
    path.join(verified.summary.candidateDirectory, 'training-result.json'),
    verified.summary.candidateDirectory,
    'Candidate receipt',
  );
  if (candidate.review.artifactReceiptHash !== await trainingArtifactHash(receiptPath)) {
    throw new Error('Accepted training artifact changed');
  }

  let liveServingVerified = false;
  if (phase !== 'assignment') {
    const reviewAutoApprovedBy = (candidate.review as TrainingCandidateReview & { autoApprovedBy?: unknown }).autoApprovedBy;
    if (!(reviewAutoApprovedBy === 'sleep-workflow' && candidate.review.servingIdentity === 'sleep-offline-verified')) {
      const serving = await inspectCandidateServing(username, verified, options.signal, recorded);
      if (candidate.review.servingIdentity !== serving.identity) throw new Error('Accepted training artifact or serving configuration changed');
      liveServingVerified = true;
    }
  }

  if (approvalCacheKey) {
    await storeCachedTrainingApproval({
      cacheKey: approvalCacheKey,
      username,
      provider,
      endpoint: effectiveEndpoint,
      model: normalizedModelKey,
      candidate,
      runDir: verified.root,
      candidateDir: verified.summary.candidateDirectory,
      artifactNames: Object.keys(verified.result.artifacts),
      liveServingVerified,
    });
  }

  return candidate;
}

/** Active personalization is a projection of the profile's actual persona role. */
export function getActiveAdapter(username = getUserContext()?.username, cognitiveMode?: string): ActiveAdapterInfo | null {
  if (!username) return null;
  let registry;
  try {
    registry = loadModelRegistry(false, username);
  } catch (error) {
    if (error instanceof Error && /not found/i.test(error.message)) {
      return null;
    }
    throw error;
  }
  if (cognitiveMode && registry.cognitiveModeMappings?.[cognitiveMode]?.persona === null) return null;
  const model = cognitiveMode ? resolveModelForCognitiveMode(cognitiveMode, 'persona', username) : resolveModel('persona', undefined, username);
  let effectiveModel = model;
  let runLabel = effectiveModel?.metadata?.trainingRunLabel;
  if (
    typeof runLabel !== 'string'
    && cognitiveMode === 'environment'
    && effectiveModel?.provider === 'llama-cpp'
    && effectiveModel?.metadata?.specialist === 'tool-loop'
  ) {
    const envEndpoint = typeof effectiveModel.options?.endpoint === 'string'
      ? effectiveModel.options.endpoint.trim().replace(/\/+$/, '')
      : undefined;
    const candidateIds = [
      registry.defaults?.persona,
      registry.cognitiveModeMappings?.dual?.persona,
    ].filter((id): id is string => typeof id === 'string' && id.trim().length > 0);
    for (const candidateId of candidateIds) {
      const def = registry.models?.[candidateId];
      if (!def || def.provider !== 'llama-cpp' || def.model !== effectiveModel.model) continue;
      const defEndpoint = typeof def.options?.endpoint === 'string'
        ? def.options.endpoint.trim().replace(/\/+$/, '')
        : undefined;
      if (defEndpoint && envEndpoint && defEndpoint !== envEndpoint) continue;
      if (typeof def.metadata?.trainingRunLabel === 'string' && def.metadata.trainingRunLabel.trim()) {
        runLabel = def.metadata.trainingRunLabel;
        effectiveModel = {
          ...effectiveModel,
          metadata: { ...effectiveModel.metadata, ...def.metadata },
        };
        break;
      }
    }
  }
  if (typeof runLabel !== 'string') return null;
  const candidate = listTrainingCandidates(username).find(item => item.runLabel === runLabel);
  if (!candidate || candidate.review?.decision !== 'accepted') return null;
  const activatedAt = effectiveModel.metadata.trainingActivatedAt;
  if (typeof activatedAt !== 'string') throw new Error('Assigned training model has no activation timestamp');
  return { modelName: effectiveModel.model, activatedAt, status: 'active',
    runLabel, trainingMethod: candidate.method, date: runLabel.slice(0, 10), adapterPath: candidate.candidateDirectory,
    baseModel: candidate.baseModel, dataset: candidate.datasetId, target: candidate.target };
}
