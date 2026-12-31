import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

import { loadBackendConfig } from '../models/llm-backend.js'
import { invalidateModelCache, loadModelRegistry, type ModelDefinition } from '../models/model-resolver.js'
import { storageClient } from '../storage/storage-client.js'

const execFileAsync = promisify(execFile)
export const LLAMA_CPP_USER_SERVICE = 'llama-cpp.service'
export const RUN_LABEL_PATTERN = /^\d{4}-\d{2}-\d{2}T[0-9TZ-]+$/

export type SystemctlRunner = (args: string[]) => Promise<{ stdout: string; exitCode: number }>

export async function defaultSystemctlRunner(args: string[]): Promise<{ stdout: string; exitCode: number }> {
  try {
    const { stdout } = await execFileAsync('systemctl', args, { timeout: 30_000 })
    return { stdout: stdout.trim(), exitCode: 0 }
  } catch (error) {
    const err = error as { stdout?: unknown; code?: unknown }
    return {
      stdout: typeof err.stdout === 'string' ? err.stdout.trim() : '',
      exitCode: typeof err.code === 'number' ? err.code : 1,
    }
  }
}

export function normalizePosixPath(value: string): string {
  return path.resolve(value).replace(/\\/g, '/')
}

export function isProfilePersonaAdapterPath(
  candidatePath: string,
  profileAdaptersRoots: readonly string[],
  previousPersonaLoraPath?: string,
): boolean {
  const normalized = normalizePosixPath(candidatePath)
  if (previousPersonaLoraPath && normalized === normalizePosixPath(previousPersonaLoraPath)) {
    return true
  }
  if (!normalized.endsWith('/adapter.gguf')) return false
  return profileAdaptersRoots.some(root => normalized.startsWith(`${normalizePosixPath(root)}/`))
}

export function updateLlamaCppModelsIniSlot(options: {
  modelsIniPath: string
  llamaModelName: string
  nextAdapterPath: string | null
  replacePaths?: readonly string[]
  profilePersonaRoots?: readonly string[]
}): boolean {
  const { modelsIniPath, llamaModelName, nextAdapterPath, replacePaths = [], profilePersonaRoots = [] } = options
  if (!fs.existsSync(modelsIniPath)) return false
  const original = fs.readFileSync(modelsIniPath, 'utf8')
  const lineEnding = original.includes('\r\n') ? '\r\n' : '\n'
  const lines = original.split(/\r?\n/)

  let sectionStart = -1
  let sectionEnd = lines.length
  for (let index = 0; index < lines.length; index++) {
    const headerMatch = lines[index]!.match(/^\s*\[([^\]]+)\]\s*$/)
    if (!headerMatch) continue
    if (sectionStart !== -1) {
      sectionEnd = index
      break
    }
    if (headerMatch[1]!.trim() === llamaModelName) {
      sectionStart = index
    }
  }

  if (sectionStart === -1) {
    // Fallback: locate section by alias = <llamaModelName>
    let currentHeader = -1
    for (let index = 0; index < lines.length; index++) {
      const line = lines[index]!
      if (/^\s*\[([^\]]+)\]\s*$/.test(line)) {
        if (sectionStart !== -1) {
          sectionEnd = index
          break
        }
        currentHeader = index
        continue
      }
      const aliasMatch = line.match(/^\s*alias\s*=\s*(.+?)\s*$/)
      if (currentHeader !== -1 && aliasMatch && aliasMatch[1] === llamaModelName) {
        sectionStart = currentHeader
      }
    }
  }

  if (sectionStart === -1) return false

  let loraLineIndex = -1
  let modelLineIndex = -1
  for (let index = sectionStart + 1; index < sectionEnd; index++) {
    const line = lines[index]!
    if (/^\s*lora-scaled\s*=/.test(line)) {
      loraLineIndex = index
    } else if (/^\s*model\s*=/.test(line)) {
      modelLineIndex = index
    }
  }

  const normalizedReplace = new Set(replacePaths.filter(Boolean).map(normalizePosixPath))
  const normalizedNewPath = nextAdapterPath ? normalizePosixPath(nextAdapterPath) : null
  const newEntry = nextAdapterPath ? `${nextAdapterPath}:0` : null

  if (loraLineIndex !== -1) {
    const currentValue = lines[loraLineIndex]!.replace(/^\s*lora-scaled\s*=\s*/, '')
    const kept = currentValue
      .split(',')
      .map(entry => entry.trim())
      .filter(Boolean)
      .filter(entry => {
        const entryPath = entry.replace(/:[^:]+$/, '').trim()
        if (!entryPath) return false
        const normalizedEntry = normalizePosixPath(entryPath)
        if (normalizedNewPath && normalizedEntry === normalizedNewPath) return false
        if (normalizedReplace.has(normalizedEntry)) return false
        if (profilePersonaRoots.length > 0 && isProfilePersonaAdapterPath(entryPath, profilePersonaRoots)) return false
        return true
      })
    if (newEntry) kept.push(newEntry)
    if (kept.length > 0) {
      lines[loraLineIndex] = `lora-scaled = ${kept.join(',')}`
    } else {
      lines.splice(loraLineIndex, 1)
    }
  } else if (newEntry) {
    const insertAt = modelLineIndex !== -1 ? modelLineIndex + 1 : sectionEnd
    lines.splice(insertAt, 0, `lora-scaled = ${newEntry}`)
  }

  const updated = lines.join(lineEnding)
  if (updated === original) return false
  const tempPath = `${modelsIniPath}.tmp.${process.pid}.${Date.now()}`
  try {
    fs.writeFileSync(tempPath, updated, 'utf8')
    fs.renameSync(tempPath, modelsIniPath)
  } catch (error) {
    try { fs.unlinkSync(tempPath) } catch {}
    throw error
  }
  return true
}

export function updateLlamaCppModelsIni(
  modelsIniPath: string,
  llamaModelName: string,
  adapterGgufPath: string,
  profileAdaptersRoots: readonly string[],
): boolean {
  return updateLlamaCppModelsIniSlot({
    modelsIniPath,
    llamaModelName,
    nextAdapterPath: adapterGgufPath,
    profilePersonaRoots: profileAdaptersRoots,
  })
}

export function llamaPersonaModelId(model: string, endpoint: string, adapterPath: string): string {
  return `llama-cpp-lora.${createHash('sha256').update(JSON.stringify([model, endpoint, adapterPath])).digest('hex').slice(0, 16)}`
}

export function mapCandidateBaseModelToLlamaPreset(candidateBaseModel: string | undefined): string | undefined {
  if (!candidateBaseModel) return undefined
  const lower = candidateBaseModel.trim().toLowerCase()
  if (lower.includes('qwen4-35b-a3b')) return 'qwen4-35b-a3b'
  if (lower.includes('qwen3.5-9b')) return 'qwen3.5:9b'
  if (lower.includes('qwen3.5-0.8b')) return 'environment-0.8b-base'
  return undefined
}

export function resolveBaseLlamaModel(
  registry: ReturnType<typeof loadModelRegistry>,
  candidateBaseModel?: string,
): { modelName: string; endpoint: string; definition?: ModelDefinition } {
  const mappedPreset = mapCandidateBaseModelToLlamaPreset(candidateBaseModel)
  if (mappedPreset) {
    const exactBaseDef = Object.values(registry.models).find(
      def => def.provider === 'llama-cpp'
        && def.model === mappedPreset
        && !(def.adapters?.length || (Array.isArray(def.options?.lora) && def.options.lora.length > 0)),
    ) ?? Object.values(registry.models).find(
      def => def.provider === 'llama-cpp' && def.model === mappedPreset,
    )
    if (exactBaseDef) {
      let backendEndpoint = 'http://127.0.0.1:8080'
      try {
        const backend = loadBackendConfig()
        if (backend.llamaCpp.endpoint) backendEndpoint = backend.llamaCpp.endpoint
      } catch {}
      const endpoint = typeof exactBaseDef.options?.endpoint === 'string' && exactBaseDef.options.endpoint.trim()
        ? exactBaseDef.options.endpoint.trim()
        : backendEndpoint
      return { modelName: exactBaseDef.model, endpoint, definition: exactBaseDef }
    }
  }
  const candidates: Array<string | null | undefined> = [
    registry.defaults.persona,
    registry.cognitiveModeMappings?.dual?.persona,
    registry.cognitiveModeMappings?.environment?.persona,
  ]
  let selectedDef: ModelDefinition | undefined
  for (const id of candidates) {
    if (typeof id !== 'string') continue
    const def = registry.models[id]
    if (def?.provider === 'llama-cpp') {
      selectedDef = def
      break
    }
  }
  if (!selectedDef) {
    selectedDef = Object.values(registry.models).find(
      def => def.provider === 'llama-cpp' && def.roles.includes('persona'),
    )
  }
  let backendEndpoint = 'http://127.0.0.1:8080'
  let backendModel = 'qwen3.5:9b'
  try {
    const backend = loadBackendConfig()
    if (backend.llamaCpp.endpoint) backendEndpoint = backend.llamaCpp.endpoint
    if (backend.llamaCpp.model) backendModel = backend.llamaCpp.model
  } catch {
    // Allow hermetic environments without etc/llm-backend.json to rely on profile registry.
  }
  const modelName = selectedDef?.model || backendModel
  const endpoint = typeof selectedDef?.options?.endpoint === 'string' && selectedDef.options.endpoint.trim()
    ? selectedDef.options.endpoint.trim()
    : backendEndpoint
  return { modelName, endpoint, definition: selectedDef }
}

/**
 * Automatically graduate a Sleep-trained llama.cpp Persona LoRA candidate that passed
 * the independent held-out loss quality gate: writes an accepted Sleep review receipt,
 * registers the adapter in models.ini (reloading llama-cpp.service only if active),
 * updates profile etc/models.json (preserving co-loaded tool-loop specialists), and
 * disables Stage 1/2 persona prompt injection (`includePersonaSummary: false`).
 */

export async function restartLlamaCppServiceIfActive(systemctl?: SystemctlRunner): Promise<void> {
  const runSystemctl = systemctl ?? defaultSystemctlRunner
  const state = await runSystemctl(['--user', 'is-active', LLAMA_CPP_USER_SERVICE])
  if (state.exitCode === 0 && state.stdout === 'active') {
    await runSystemctl(['--user', 'restart', LLAMA_CPP_USER_SERVICE])
  }
}

export function writeProfileModelRegistry(username: string, registry: ReturnType<typeof loadModelRegistry>): void {
  const registryWrite = storageClient.writeSync({
    username,
    category: 'config',
    subcategory: 'etc',
    relativePath: 'models.json',
    data: `${JSON.stringify(registry, null, 2)}\n`,
    encoding: 'utf8',
  })
  if (!registryWrite.success) {
    throw new Error(registryWrite.error || `Failed to save updated model registry for '${username}'`)
  }
  invalidateModelCache()
}

export function extractSpecialistAdapterPath(def: ModelDefinition | undefined, slot: 'tool-loop' | 'coder'): string | null {
  if (!def) return null
  if (typeof def.metadata?.artifactPath === 'string' && def.metadata.artifactPath.trim()) {
    return def.metadata.artifactPath.trim()
  }
  const personaPath = typeof def.metadata?.personaLoraPath === 'string' && def.metadata.personaLoraPath.trim()
    ? normalizePosixPath(def.metadata.personaLoraPath.trim())
    : null
  const adapters = Array.isArray(def.adapters) ? def.adapters : []
  if (slot === 'tool-loop') {
    const nonPersona = adapters.find(item => typeof item === 'string' && item.trim() && (!personaPath || normalizePosixPath(item) !== personaPath))
    if (nonPersona) return nonPersona.trim()
    const loras = Array.isArray(def.options?.lora) ? (def.options.lora as Array<{ path?: string }>) : []
    const loraEntry = loras.find(entry => typeof entry?.path === 'string' && entry.path.trim() && (!personaPath || normalizePosixPath(entry.path) !== personaPath))
    return loraEntry?.path?.trim() ?? null
  }
  return (typeof adapters[0] === 'string' && adapters[0].trim())
    ? adapters[0].trim()
    : null
}

/**
 * Promotes a verified Sleep-trained 'tool-loop' or 'coder' GGUF LoRA candidate:
 * updates `models.ini` (restarting llama-cpp.service if active), updates profile
 * `etc/models.json` preserving co-loaded Persona LoRAs, and appends ancestor
 * provenance to `state/training/adapter-lineage.json`.
 */
