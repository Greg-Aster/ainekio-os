import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import readline from 'node:readline'

import { loadModelRegistry } from '../models/model-resolver.js'
import { rollbackPersonaLoraRoleMappings } from '../persona/persona-lora-lifecycle.js'
import { storageClient } from '../storage/storage-client.js'
import {
  extractSpecialistAdapterPath,
  llamaPersonaModelId,
  normalizePosixPath,
  resolveBaseLlamaModel,
  restartLlamaCppServiceIfActive,
  updateLlamaCppModelsIniSlot,
  writeProfileModelRegistry,
} from './training-automation-llama-ini.js'
import {
  readAdapterLineage,
  recordAdapterLineageEntry,
  sha256Text,
  writeAdapterLineage,
  type AdapterLineageEntry,
  type AdapterLineageSlot,
  type PostWakeCanaryMetrics,
  type PostWakeCanaryRollbackDependencies,
  type PostWakeCanaryRollbackResult,
  type PostWakeCanaryThresholds,
  type PromoteSleepSpecialistLoraInput,
  type PromoteSleepSpecialistLoraResult,
} from './training-automation-lineage.js'

export async function promoteSleepSpecialistLoraCandidate(
  input: PromoteSleepSpecialistLoraInput,
): Promise<PromoteSleepSpecialistLoraResult> {
  const { username, slot, runLabel } = input
  if (!fs.existsSync(input.adapterPath) || !fs.statSync(input.adapterPath).isFile()) {
    throw new Error(`Candidate ${slot} GGUF adapter not found: ${input.adapterPath}`)
  }
  const adapterGgufPath = fs.realpathSync(input.adapterPath)
  const nowIso = new Date((input.now ?? Date.now)()).toISOString()
  const registry = loadModelRegistry(true, username)
  const { modelName: llamaModelName, endpoint, definition: baseLlamaDef } = resolveBaseLlamaModel(registry, input.baseModel)
  const resolvedBaseModel = input.baseModel?.trim() || baseLlamaDef?.baseModel || llamaModelName

  const modelsIniPath = input.modelsIniPath ?? path.join(os.homedir(), '.config', 'llama.cpp', 'models.ini')

  let parentModelId: string | null = null
  let parentAdapterPath: string | null = null
  let promotedModelId: string

  if (slot === 'tool-loop') {
    registry.cognitiveModeMappings = registry.cognitiveModeMappings ?? {}
    registry.cognitiveModeMappings.environment = {
      ...(registry.cognitiveModeMappings.environment ?? {}),
    }
    const envMapping = registry.cognitiveModeMappings.environment
    parentModelId = typeof envMapping.persona === 'string' && envMapping.persona.trim()
      ? envMapping.persona.trim()
      : null
    const parentDef = parentModelId ? registry.models[parentModelId] : undefined
    parentAdapterPath = extractSpecialistAdapterPath(parentDef, 'tool-loop')

    const coLoadedPersonaPath = typeof parentDef?.metadata?.personaLoraPath === 'string' && parentDef.metadata.personaLoraPath.trim()
      ? parentDef.metadata.personaLoraPath.trim()
      : null

    const iniUpdated = updateLlamaCppModelsIniSlot({
      modelsIniPath,
      llamaModelName,
      nextAdapterPath: adapterGgufPath,
      replacePaths: parentAdapterPath ? [parentAdapterPath] : [],
    })
    if (iniUpdated) {
      await restartLlamaCppServiceIfActive(input.systemctl)
    }

    const { lora: _baseLora, ...baseOptions } = (parentDef?.provider === 'llama-cpp' && parentDef.model === llamaModelName ? parentDef.options : baseLlamaDef?.options) ?? {}
    promotedModelId = llamaPersonaModelId(llamaModelName, endpoint, adapterGgufPath)
    const nextAdapters = coLoadedPersonaPath
      ? [coLoadedPersonaPath, adapterGgufPath]
      : [adapterGgufPath]
    const nextLoras = coLoadedPersonaPath
      ? [{ path: coLoadedPersonaPath, scale: 1 }, { path: adapterGgufPath, scale: 1 }]
      : [{ path: adapterGgufPath, scale: 1 }]

    registry.models[promotedModelId] = {
      provider: 'llama-cpp',
      model: llamaModelName,
      baseModel: resolvedBaseModel,
      adapters: nextAdapters,
      roles: ['persona', 'planner', 'autonomy', 'environmentVision'],
      capabilities: [...(parentDef?.capabilities ?? baseLlamaDef?.capabilities ?? ['text', 'image'])],
      description: `Environment tool-loop LoRA (${runLabel})`,
      options: {
        ...baseOptions,
        endpoint,
        model: llamaModelName,
        promptDistilled: false,
        lora: nextLoras,
      },
      metadata: {
        ...(parentDef?.metadata ?? {}),
        source: 'environment-specialist-training',
        specialist: 'tool-loop',
        promptDistilled: false,
        artifactPath: adapterGgufPath,
        trainingRunLabel: runLabel,
        trainingActivatedAt: nowIso,
        ...(coLoadedPersonaPath ? { personaLoraPath: coLoadedPersonaPath } : {}),
      },
    }

    const trackedRoles = ['persona', 'autonomy', 'planner', 'environmentVision'] as const
    for (const role of trackedRoles) {
      if (role === 'persona' || (parentModelId && envMapping[role] === parentModelId)) {
        envMapping[role] = promotedModelId
      }
    }
  } else {
    parentModelId = typeof registry.defaults.coder === 'string' && registry.defaults.coder.trim()
      ? registry.defaults.coder.trim()
      : (typeof registry.cognitiveModeMappings?.agent?.coder === 'string' && registry.cognitiveModeMappings.agent.coder.trim()
        ? registry.cognitiveModeMappings.agent.coder.trim()
        : null)
    const parentDef = parentModelId ? registry.models[parentModelId] : undefined
    parentAdapterPath = extractSpecialistAdapterPath(parentDef, 'coder')

    const iniUpdated = updateLlamaCppModelsIniSlot({
      modelsIniPath,
      llamaModelName,
      nextAdapterPath: adapterGgufPath,
      replacePaths: parentAdapterPath ? [parentAdapterPath] : [],
    })
    if (iniUpdated) {
      await restartLlamaCppServiceIfActive(input.systemctl)
    }

    const { lora: _baseLora, ...baseOptions } = (parentDef?.provider === 'llama-cpp' && parentDef.model === llamaModelName ? parentDef.options : baseLlamaDef?.options) ?? {}
    promotedModelId = llamaPersonaModelId(llamaModelName, endpoint, adapterGgufPath)
    registry.models[promotedModelId] = {
      provider: 'llama-cpp',
      model: llamaModelName,
      baseModel: resolvedBaseModel,
      adapters: [adapterGgufPath],
      roles: ['coder'],
      capabilities: [...(parentDef?.capabilities ?? baseLlamaDef?.capabilities ?? ['text'])],
      description: `Coding Agent LoRA (${runLabel})`,
      options: {
        ...baseOptions,
        endpoint,
        model: llamaModelName,
        lora: [{ path: adapterGgufPath, scale: Number.isFinite(input.loraScale) ? Number(input.loraScale) : 1 }],
      },
      metadata: {
        ...(parentDef?.metadata ?? {}),
        source: 'coding-lora-training',
        specialist: 'coder',
        artifactPath: adapterGgufPath,
        trainingRunLabel: runLabel,
        trainingActivatedAt: nowIso,
      },
    }

    registry.defaults.coder = promotedModelId
    registry.cognitiveModeMappings = registry.cognitiveModeMappings ?? {}
    for (const modeMapping of Object.values(registry.cognitiveModeMappings)) {
      if (modeMapping && typeof modeMapping === 'object' && parentModelId && modeMapping.coder === parentModelId) {
        modeMapping.coder = promotedModelId
      }
    }
  }

  writeProfileModelRegistry(username, registry)

  recordAdapterLineageEntry(username, slot, {
    runLabel,
    modelId: promotedModelId,
    adapterPath: adapterGgufPath,
    parentModelId: parentModelId && parentModelId !== promotedModelId ? parentModelId : null,
    parentAdapterPath: parentAdapterPath && normalizePosixPath(parentAdapterPath) !== normalizePosixPath(adapterGgufPath)
      ? parentAdapterPath
      : null,
    baseModel: resolvedBaseModel,
    anchorDigest: input.anchorDigest ?? null,
    liveDigest: input.liveDigest ?? null,
    evaluationMetrics: input.evaluationMetrics ?? {},
    promotedAt: nowIso,
  })

  return {
    slot,
    runLabel,
    modelId: promotedModelId,
    adapterPath: adapterGgufPath,
    parentModelId: parentModelId && parentModelId !== promotedModelId ? parentModelId : null,
    parentAdapterPath: parentAdapterPath && normalizePosixPath(parentAdapterPath) !== normalizePosixPath(adapterGgufPath)
      ? parentAdapterPath
      : null,
  }
}

/**
 * Safeguard 4 (Post-Wake Canary Health Check & Automatic Rollback):
 * Evaluates post-wake telemetry against configured canary ceilings over the minimum
 * canary window. On regression, automatically restores `parentModelId` / `parentAdapterPath`
 * in `profiles/<username>/etc/models.json` and `models.ini`, restarts `llama-cpp.service`
 * if active, and records `rolledBackAt` + `rollbackReason` in `adapter-lineage.json`.
 */
export async function evaluatePostWakeCanaryAndRollback(
  username: string,
  slot: AdapterLineageSlot,
  canaryMetrics: PostWakeCanaryMetrics,
  dependencies: PostWakeCanaryRollbackDependencies = {},
): Promise<PostWakeCanaryRollbackResult> {
  const totalTurns = Number.isFinite(canaryMetrics.totalTurns) ? Math.max(0, canaryMetrics.totalTurns) : 0
  const invalidToolCalls = Number.isFinite(canaryMetrics.invalidToolCalls) ? Math.max(0, canaryMetrics.invalidToolCalls) : 0
  const unhandledErrors = Number.isFinite(canaryMetrics.unhandledErrors) ? Math.max(0, canaryMetrics.unhandledErrors) : 0
  const unrecoveredStalls = Number.isFinite(canaryMetrics.unrecoveredStalls) ? Math.max(0, canaryMetrics.unrecoveredStalls) : 0

  const invalidToolRate = totalTurns > 0 ? invalidToolCalls / totalTurns : 0
  const errorRate = totalTurns > 0 ? unhandledErrors / totalTurns : 0
  const unrecoveredStallRate = totalTurns > 0 ? unrecoveredStalls / totalTurns : 0

  const lineage = readAdapterLineage(username)
  const slotEntries = lineage.entries[slot] ?? []
  let activeIndex = -1
  for (let idx = slotEntries.length - 1; idx >= 0; idx -= 1) {
    if (!slotEntries[idx]?.rolledBackAt) {
      activeIndex = idx
      break
    }
  }
  if (activeIndex === -1) {
    return {
      rolledBack: false,
      slot,
      reason: 'no_active_lineage_entry',
      rates: { invalidToolRate, errorRate, unrecoveredStallRate, parentErrorRate: 0 },
    }
  }

  const activeEntry = slotEntries[activeIndex]!
  const ancestorEntry = activeEntry.parentModelId
    ? [...slotEntries.slice(0, activeIndex)].reverse().find(item => item.modelId === activeEntry.parentModelId)
    : undefined

  let parentErrorRate = 0
  if (typeof canaryMetrics.parentErrorRate === 'number' && Number.isFinite(canaryMetrics.parentErrorRate)) {
    parentErrorRate = Math.max(0, canaryMetrics.parentErrorRate)
  } else if (ancestorEntry?.canaryMetrics && ancestorEntry.canaryMetrics.totalTurns > 0) {
    parentErrorRate = ancestorEntry.canaryMetrics.unhandledErrors / ancestorEntry.canaryMetrics.totalTurns
  } else if (typeof ancestorEntry?.evaluationMetrics?.errorRate === 'number' && Number.isFinite(ancestorEntry.evaluationMetrics.errorRate)) {
    parentErrorRate = Math.max(0, ancestorEntry.evaluationMetrics.errorRate)
  }

  const rates = { invalidToolRate, errorRate, unrecoveredStallRate, parentErrorRate }
  const minCanaryTurns = dependencies.thresholds?.minCanaryTurns ?? 10
  if (totalTurns < minCanaryTurns) {
    return {
      rolledBack: false,
      slot,
      reason: `insufficient_canary_window (${totalTurns}/${minCanaryTurns} turns)`,
      rates,
    }
  }

  const maxInvalidToolRate = dependencies.thresholds?.maxInvalidToolRate ?? 0.05
  const maxErrorRateDelta = dependencies.thresholds?.maxErrorRateDelta ?? 0.10
  const maxUnrecoveredStallRate = dependencies.thresholds?.maxUnrecoveredStallRate ?? 0.10

  const breaches: string[] = []
  if (invalidToolRate > maxInvalidToolRate) {
    breaches.push(`invalidToolRate ${(invalidToolRate * 100).toFixed(1)}% > ${(maxInvalidToolRate * 100).toFixed(1)}%`)
  }
  if (errorRate > parentErrorRate + maxErrorRateDelta) {
    breaches.push(`errorRate ${(errorRate * 100).toFixed(1)}% > parent+delta ${((parentErrorRate + maxErrorRateDelta) * 100).toFixed(1)}%`)
  }
  if (unrecoveredStallRate > maxUnrecoveredStallRate) {
    breaches.push(`unrecoveredStallRate ${(unrecoveredStallRate * 100).toFixed(1)}% > ${(maxUnrecoveredStallRate * 100).toFixed(1)}%`)
  }

  const nowIso = new Date((dependencies.now ?? Date.now)()).toISOString()
  if (breaches.length === 0) {
    activeEntry.canaryEvaluatedAt = nowIso
    activeEntry.canaryMetrics = { ...canaryMetrics }
    lineage.updatedAt = nowIso
    writeAdapterLineage(username, lineage)
    return {
      rolledBack: false,
      slot,
      reason: 'canary_healthy',
      rates,
    }
  }

  const rollbackReason = `Post-wake canary regression: ${breaches.join('; ')}`
  const registry = loadModelRegistry(true, username)
  const { modelName: llamaModelName, endpoint, definition: baseLlamaDef } = resolveBaseLlamaModel(registry, activeEntry.baseModel)

  let restoredModelId = activeEntry.parentModelId
  const restoredAdapterPath = activeEntry.parentAdapterPath
  if (!restoredModelId && baseLlamaDef) {
    const baseEntry = Object.entries(registry.models).find(([, def]) => def === baseLlamaDef)
    restoredModelId = baseEntry?.[0] ?? null
  }
  if (!restoredModelId) {
    return {
      rolledBack: false,
      slot,
      reason: `rollback_unavailable_no_parent: ${rollbackReason}`,
      rates,
    }
  }

  const activeDef = registry.models[activeEntry.modelId]
  const { lora: _dropLora, ...templateOptions } = (activeDef?.options ?? baseLlamaDef?.options ?? {})
  const modelsIniPath = dependencies.modelsIniPath ?? path.join(os.homedir(), '.config', 'llama.cpp', 'models.ini')

  if (slot === 'persona') {
    if (restoredAdapterPath && !registry.models[restoredModelId]) {
      registry.models[restoredModelId] = {
        provider: 'llama-cpp',
        model: llamaModelName,
        baseModel: activeEntry.baseModel,
        adapters: [restoredAdapterPath],
        roles: ['persona', 'autonomy'],
        capabilities: [...(activeDef?.capabilities ?? baseLlamaDef?.capabilities ?? ['text', 'image'])],
        description: `Restored Persona LoRA (${ancestorEntry?.runLabel ?? restoredModelId})`,
        options: {
          ...templateOptions,
          endpoint,
          model: llamaModelName,
          lora: [{ path: restoredAdapterPath, scale: 1 }],
        },
        metadata: {
          source: 'personalization-training',
          personaLoraSource: 'sleep-workflow',
          personaLoraPath: restoredAdapterPath,
          ...(ancestorEntry?.runLabel ? { trainingRunLabel: ancestorEntry.runLabel } : {}),
          restoredFromRollbackAt: nowIso,
        },
      }
    }

    rollbackPersonaLoraRoleMappings({
      registry,
      rolledBackModelId: activeEntry.modelId,
      rolledBackAdapterPath: activeEntry.adapterPath,
      restoredModelId,
      restoredAdapterPath,
      llamaModelName,
    })
  } else if (slot === 'tool-loop') {
    const envMapping = registry.cognitiveModeMappings?.environment ?? {}
    const currentPersonaPath = typeof activeDef?.metadata?.personaLoraPath === 'string' && activeDef.metadata.personaLoraPath.trim()
      ? activeDef.metadata.personaLoraPath.trim()
      : null

    if (restoredAdapterPath && !registry.models[restoredModelId]) {
      const nextAdapters = currentPersonaPath
        ? [currentPersonaPath, restoredAdapterPath]
        : [restoredAdapterPath]
      const nextLoras = currentPersonaPath
        ? [{ path: currentPersonaPath, scale: 1 }, { path: restoredAdapterPath, scale: 1 }]
        : [{ path: restoredAdapterPath, scale: 1 }]
      registry.models[restoredModelId] = {
        provider: 'llama-cpp',
        model: llamaModelName,
        baseModel: activeEntry.baseModel,
        adapters: nextAdapters,
        roles: ['persona', 'planner', 'autonomy', 'environmentVision'],
        capabilities: [...(activeDef?.capabilities ?? baseLlamaDef?.capabilities ?? ['text', 'image'])],
        description: `Restored Environment tool-loop LoRA (${ancestorEntry?.runLabel ?? restoredModelId})`,
        options: {
          ...templateOptions,
          endpoint,
          model: llamaModelName,
          promptDistilled: false,
          lora: nextLoras,
        },
        metadata: {
          source: 'environment-specialist-training',
          specialist: 'tool-loop',
          promptDistilled: false,
          artifactPath: restoredAdapterPath,
          ...(currentPersonaPath ? { personaLoraPath: currentPersonaPath } : {}),
          ...(ancestorEntry?.runLabel ? { trainingRunLabel: ancestorEntry.runLabel } : {}),
          restoredFromRollbackAt: nowIso,
        },
      }
    }

    registry.cognitiveModeMappings = registry.cognitiveModeMappings ?? {}
    registry.cognitiveModeMappings.environment = { ...envMapping }
    for (const [role, mappedId] of Object.entries(registry.cognitiveModeMappings.environment)) {
      if (mappedId === activeEntry.modelId) {
        registry.cognitiveModeMappings.environment[role] = restoredModelId
      }
    }
    if (!registry.cognitiveModeMappings.environment.persona) {
      registry.cognitiveModeMappings.environment.persona = restoredModelId
    }
    if (activeEntry.modelId !== restoredModelId) {
      delete registry.models[activeEntry.modelId]
    }
  } else {
    // slot === 'coder'
    if (restoredAdapterPath && !registry.models[restoredModelId]) {
      registry.models[restoredModelId] = {
        provider: 'llama-cpp',
        model: llamaModelName,
        baseModel: activeEntry.baseModel,
        adapters: [restoredAdapterPath],
        roles: ['coder'],
        capabilities: [...(activeDef?.capabilities ?? baseLlamaDef?.capabilities ?? ['text'])],
        description: `Restored Coding Agent LoRA (${ancestorEntry?.runLabel ?? restoredModelId})`,
        options: {
          ...templateOptions,
          endpoint,
          model: llamaModelName,
          lora: [{ path: restoredAdapterPath, scale: 1 }],
        },
        metadata: {
          source: 'coding-lora-training',
          specialist: 'coder',
          artifactPath: restoredAdapterPath,
          ...(ancestorEntry?.runLabel ? { trainingRunLabel: ancestorEntry.runLabel } : {}),
          restoredFromRollbackAt: nowIso,
        },
      }
    }

    if (registry.defaults.coder === activeEntry.modelId || !registry.defaults.coder) {
      registry.defaults.coder = restoredModelId
    }
    for (const modeMapping of Object.values(registry.cognitiveModeMappings ?? {})) {
      if (modeMapping && typeof modeMapping === 'object' && modeMapping.coder === activeEntry.modelId) {
        modeMapping.coder = restoredModelId
      }
    }
    if (activeEntry.modelId !== restoredModelId) {
      delete registry.models[activeEntry.modelId]
    }
  }

  writeProfileModelRegistry(username, registry)

  const iniUpdated = updateLlamaCppModelsIniSlot({
    modelsIniPath,
    llamaModelName,
    nextAdapterPath: restoredAdapterPath,
    replacePaths: [activeEntry.adapterPath],
  })
  if (iniUpdated) {
    await restartLlamaCppServiceIfActive(dependencies.systemctl)
  }

  activeEntry.rolledBackAt = nowIso
  activeEntry.rollbackReason = rollbackReason
  activeEntry.canaryEvaluatedAt = nowIso
  activeEntry.canaryMetrics = { ...canaryMetrics }
  lineage.updatedAt = nowIso
  writeAdapterLineage(username, lineage)

  return {
    rolledBack: true,
    slot,
    reason: rollbackReason,
    rolledBackModelId: activeEntry.modelId,
    rolledBackRunLabel: activeEntry.runLabel,
    restoredModelId,
    restoredAdapterPath,
    rates,
  }
}

export async function readJsonlLinesBounded(filePath: string): Promise<string[]> {
  if (!fs.existsSync(filePath)) return []
  const stat = fs.statSync(filePath)
  if (!stat.isFile() || stat.size === 0) return []
  if (stat.size <= 64 * 1024 * 1024) {
    return fs.readFileSync(filePath, 'utf8').split('\n').map(line => line.trim()).filter(Boolean)
  }
  const lines: string[] = []
  const stream = fs.createReadStream(filePath, { encoding: 'utf8' })
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity })
  for await (const line of rl) {
    const trimmed = line.trim()
    if (trimmed) lines.push(trimmed)
  }
  return lines
}

export function readPendingCanaryFile(username: string, slot: 'tool-loop' | 'coder'): PostWakeCanaryMetrics | null {
  const result = storageClient.readSync({
    username,
    category: 'state',
    subcategory: 'training',
    relativePath: `canary-${slot}.json`,
    encoding: 'utf8',
  })
  if (!result.success || typeof result.data !== 'string' || !result.data.trim()) return null
  try {
    const parsed = JSON.parse(result.data) as Partial<PostWakeCanaryMetrics>
    if (typeof parsed.totalTurns !== 'number' || !Number.isFinite(parsed.totalTurns)) return null
    return {
      totalTurns: parsed.totalTurns,
      invalidToolCalls: typeof parsed.invalidToolCalls === 'number' ? parsed.invalidToolCalls : 0,
      unhandledErrors: typeof parsed.unhandledErrors === 'number' ? parsed.unhandledErrors : 0,
      unrecoveredStalls: typeof parsed.unrecoveredStalls === 'number' ? parsed.unrecoveredStalls : 0,
      ...(typeof parsed.parentErrorRate === 'number' ? { parentErrorRate: parsed.parentErrorRate } : {}),
      ...(typeof parsed.recordedAt === 'string' ? { recordedAt: parsed.recordedAt } : {}),
    }
  } catch {
    return null
  }
}

export function sampleIdentifierForLine(line: string): string {
  try {
    const parsed = JSON.parse(line) as Record<string, unknown>
    if (typeof parsed.sourceDigest === 'string' && parsed.sourceDigest.trim()) return parsed.sourceDigest.trim()
    if (typeof parsed.executionId === 'string' && parsed.executionId.trim()) return parsed.executionId.trim()
    if (typeof parsed.id === 'string' && parsed.id.trim()) return parsed.id.trim()
  } catch {
    // Fall back to line content hash.
  }
  return sha256Text(line)
}

