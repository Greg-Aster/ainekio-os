/**
 * Shared local model artifact discovery.
 *
 * Indexes the existing Ollama model store. It does not move, delete, or download models.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export type LocalModelProvider = 'ollama' | 'llama-cpp';
export type LocalModelArtifactFormat = 'gguf';

export interface LocalModelArtifact {
  id: string;
  name: string;
  tag: string;
  displayName: string;
  source: 'ollama-store';
  provider: 'ollama';
  compatibleProviders: LocalModelProvider[];
  format: LocalModelArtifactFormat;
  /** Model architecture reported by the artifact's native metadata. */
  architecture?: string;
  /** Human-readable parameter scale reported by the artifact metadata. */
  modelType?: string;
  quantization?: string;
  digest: string;
  sizeBytes: number;
  path: string;
  manifestPath: string;
  installed: boolean;
  error?: string;
}
export interface LocalModelArtifactResolution {
  requestedModel: string;
  provider: LocalModelProvider;
  artifact?: LocalModelArtifact;
  error?: string;
}

export function getOllamaModelsDir(): string {
  if (process.env.OLLAMA_MODELS) {
    return process.env.OLLAMA_MODELS;
  }

  const systemStore = '/usr/share/ollama/.ollama/models';
  if (fs.existsSync(systemStore)) {
    return systemStore;
  }

  return path.join(os.homedir(), '.ollama', 'models');
}


const OLLAMA_DIGEST_PATTERN = /^[a-z0-9]+:[a-f0-9]{16,128}$/i;

function isPathWithin(target: string, root: string): boolean {
  const rel = path.relative(root, target);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function blobPathForDigest(modelsDir: string, digest: string): string {
  if (typeof digest !== 'string' || !OLLAMA_DIGEST_PATTERN.test(digest)) {
    throw new Error(`Invalid Ollama blob digest: ${String(digest)}`);
  }
  const blobsDir = path.resolve(modelsDir, 'blobs');
  const candidate = path.resolve(blobsDir, digest.replace(':', '-'));
  if (path.dirname(candidate) !== blobsDir) {
    throw new Error(`Ollama blob path escapes blobs directory: ${digest}`);
  }
  if (fs.existsSync(blobsDir)) {
    const realBlobsDir = fs.realpathSync(blobsDir);
    try {
      const lstat = fs.lstatSync(candidate);
      if (lstat.isSymbolicLink() && !fs.existsSync(candidate)) {
        throw new Error(`Ollama blob symlink target is missing: ${digest}`);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    if (fs.existsSync(candidate)) {
      const realCandidate = fs.realpathSync(candidate);
      if (!isPathWithin(realCandidate, realBlobsDir) || realCandidate === realBlobsDir) {
        throw new Error(`Ollama blob target escapes blobs directory: ${digest}`);
      }
      if (!fs.statSync(realCandidate).isFile()) {
        throw new Error(`Ollama blob target is not a regular file: ${digest}`);
      }
      return realCandidate;
    }
  }
  return candidate;
}

function getManifestDisplayName(manifestPath: string, manifestsRoot: string): string {
  const relative = path.relative(manifestsRoot, manifestPath);
  const parts = relative.split(path.sep);
  const libraryIndex = parts.indexOf('library');
  const nameParts = libraryIndex >= 0 ? parts.slice(libraryIndex + 1) : parts;
  const tag = nameParts.pop() || 'latest';
  const name = nameParts.join('/');
  return `${name}:${tag}`;
}

function extractQuantization(displayName: string): string | undefined {
  const tag = displayName.split(':').pop();
  if (!tag || tag === 'latest') {
    return undefined;
  }
  return tag;
}

function isGGUFFile(filePath: string): boolean {
  let fd: number | undefined;
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size < 4) {
      return false;
    }
    fd = fs.openSync(filePath, 'r');
    const buffer = Buffer.alloc(4);
    const bytesRead = fs.readSync(fd, buffer, 0, 4, 0);
    return bytesRead === 4 && buffer.toString('utf-8') === 'GGUF';
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close errors
      }
    }
  }
}

function readOllamaModelMetadata(
  modelsDir: string,
  digest: string | undefined,
): { architecture?: string; modelType?: string; quantization?: string } {
  if (!digest) return {};

  try {
    const configPath = blobPathForDigest(modelsDir, digest);
    const config = JSON.parse(fs.readFileSync(configPath, 'utf-8')) as {
      model_family?: string;
      model_type?: string;
      file_type?: string;
    };
    return {
      architecture: config.model_family,
      modelType: config.model_type,
      quantization: config.file_type,
    };
  } catch {
    return {};
  }
}

function listOllamaModelArtifacts(modelsDir: string): LocalModelArtifact[] {
  const manifestsRoot = path.join(modelsDir, 'manifests');
  if (!fs.existsSync(manifestsRoot)) {
    return [];
  }
  const realManifestsRoot = fs.realpathSync(manifestsRoot);
  const visitedDirs = new Set<string>([realManifestsRoot]);

  const artifacts: LocalModelArtifact[] = [];
  const stack = [realManifestsRoot];

  while (stack.length > 0) {
    const current = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      const entryPath = path.join(current, entry.name);
      if (entry.isSymbolicLink()) {
        continue;
      }
      if (entry.isDirectory()) {
        try {
          const realSubdir = fs.realpathSync(entryPath);
          if (isPathWithin(realSubdir, realManifestsRoot) && !visitedDirs.has(realSubdir)) {
            visitedDirs.add(realSubdir);
            stack.push(realSubdir);
          }
        } catch {
          // Ignore inaccessible subdirectories
        }
        continue;
      }
      if (!entry.isFile()) {
        continue;
      }

      try {
        const realEntryPath = fs.realpathSync(entryPath);
        if (!isPathWithin(realEntryPath, realManifestsRoot) || realEntryPath === realManifestsRoot) {
          continue;
        }
        const manifest = JSON.parse(fs.readFileSync(realEntryPath, 'utf-8')) as {
          config?: { digest?: string };
          layers?: Array<{ mediaType?: string; digest?: string; size?: number }>;
        };
        const modelLayer = manifest.layers?.find(layer => layer.mediaType === 'application/vnd.ollama.image.model');
        if (!modelLayer?.digest || !modelLayer.size) {
          continue;
        }

        const artifactPath = blobPathForDigest(modelsDir, modelLayer.digest);
        const installed = fs.existsSync(artifactPath);
        const displayName = getManifestDisplayName(realEntryPath, realManifestsRoot);
        const name = displayName.replace(/:latest$/, '');
        const tag = displayName.includes(':') ? displayName.split(':').pop() || 'latest' : 'latest';
        const isGGUF = installed && isGGUFFile(artifactPath);
        const metadata = readOllamaModelMetadata(modelsDir, manifest.config?.digest);

        artifacts.push({
          id: `ollama:${displayName}`,
          name,
          tag,
          displayName,
          source: 'ollama-store',
          provider: 'ollama',
          compatibleProviders: isGGUF ? ['ollama', 'llama-cpp'] : ['ollama'],
          format: 'gguf',
          architecture: metadata.architecture,
          modelType: metadata.modelType,
          quantization: metadata.quantization || extractQuantization(displayName),
          digest: modelLayer.digest,
          sizeBytes: modelLayer.size,
          path: artifactPath,
          manifestPath: realEntryPath,
          installed,
          error: installed ? undefined : `Missing Ollama blob for ${modelLayer.digest}`,
        });
      } catch {
        // Ignore malformed or unsafe manifests; the status surface reports usable artifacts.
      }
    }
  }

  return artifacts;
}

export function listLocalModelArtifacts(modelsDir?: string): LocalModelArtifact[] {
  return listOllamaModelArtifacts(modelsDir || getOllamaModelsDir())
    .sort((a, b) => a.displayName.localeCompare(b.displayName));
}

export function resolveLocalModelArtifact(
  model: string,
  provider: LocalModelProvider,
  modelsDir?: string,
): LocalModelArtifactResolution {
  const artifacts = listLocalModelArtifacts(modelsDir);
  const normalized = model.trim();
  const candidates = new Set([
    normalized,
    normalized.replace(/^ollama:/, ''),
    normalized.includes(':') ? normalized : `${normalized}:latest`,
  ]);

  const artifact = artifacts.find(candidate =>
    candidates.has(candidate.displayName) ||
    candidates.has(candidate.name) ||
    candidates.has(candidate.id)
  );

  if (!artifact) {
    return {
      requestedModel: model,
      provider,
      error: `No shared local artifact found for ${model}`,
    };
  }

  if (!artifact.installed) {
    return {
      requestedModel: model,
      provider,
      artifact,
      error: artifact.error || `Artifact ${artifact.displayName} is not installed`,
    };
  }

  if (!artifact.compatibleProviders.includes(provider)) {
    return {
      requestedModel: model,
      provider,
      artifact,
      error: `${artifact.displayName} is not compatible with ${provider}`,
    };
  }

  return { requestedModel: model, provider, artifact };
}
