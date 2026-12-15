import {
  getTargetUser, withUserContext, loadGraphForMode, runGraph, requireGraphNodeOutput,
  hasEnvironmentTrainingExecution,
  readEnvironmentTrainingBank, readEnvironmentTrainingReviews,
  readEnvironmentTrainingProposal,
} from '@metahuman/core'

const USERNAME_PATTERN = /^[a-zA-Z0-9_-]{1,50}$/

export interface EnvironmentTrainingCuratorOptions {
  username?: string
  bank?: string
  limit?: number
  force?: boolean
}

function assertValidUsername(username: string): string {
  if (!USERNAME_PATTERN.test(username)) {
    throw new Error(`Invalid username format: ${username}`)
  }
  return username
}

export function parseEnvironmentTrainingCuratorArgs(
  args: string[],
  triggerUsername = process.env.MH_TRIGGER_USERNAME,
): EnvironmentTrainingCuratorOptions {
  let cliUsername: string | undefined
  let bank: string | undefined
  let limit: number | undefined
  let force = false

  const assignUsername = (raw: string | undefined) => {
    if (cliUsername !== undefined) throw new Error('--username may be provided only once')
    const value = raw?.trim()
    if (!value || value.startsWith('--')) throw new Error('--username requires a username')
    cliUsername = assertValidUsername(value)
  }

  const assignBank = (raw: string | undefined) => {
    if (bank !== undefined) throw new Error('--bank may be provided only once')
    const value = raw?.trim()
    if (!value || value.startsWith('--')) throw new Error('--bank requires a value')
    if (value !== 'decision') throw new Error('--bank must be decision')
    bank = value
  }

  const assignLimit = (raw: string | undefined) => {
    if (limit !== undefined) throw new Error('--limit may be provided only once')
    const value = raw?.trim()
    if (!value || value.startsWith('--') || !/^\d+$/.test(value)) {
      throw new Error('--limit must be an integer between 1 and 100')
    }
    const parsed = Number(value)
    if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 100) {
      throw new Error('--limit must be 1..100')
    }
    limit = parsed
  }

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]
    if (arg === '--force') {
      force = true
    } else if (arg === '--username' || arg === '--user') {
      assignUsername(args[++index])
    } else if (arg.startsWith('--username=')) {
      assignUsername(arg.slice('--username='.length))
    } else if (arg.startsWith('--user=')) {
      assignUsername(arg.slice('--user='.length))
    } else if (arg === '--bank') {
      assignBank(args[++index])
    } else if (arg.startsWith('--bank=')) {
      assignBank(arg.slice('--bank='.length))
    } else if (arg === '--limit') {
      assignLimit(args[++index])
    } else if (arg.startsWith('--limit=')) {
      assignLimit(arg.slice('--limit='.length))
    } else {
      throw new Error(`Unknown argument: ${arg}`)
    }
  }

  const lockedUsername = triggerUsername?.trim() ? assertValidUsername(triggerUsername.trim()) : undefined
  if (cliUsername && lockedUsername && cliUsername !== lockedUsername) {
    throw new Error('--username cannot override the Work Coordinator user')
  }

  return {
    username: lockedUsername || cliUsername,
    bank: bank ?? 'decision',
    limit: limit ?? 10,
    force,
  }
}

export async function run(options: EnvironmentTrainingCuratorOptions = {}) {
  const lockedUsername = process.env.MH_TRIGGER_USERNAME?.trim()
    ? assertValidUsername(process.env.MH_TRIGGER_USERNAME.trim())
    : undefined
  const requestedUsername = options.username?.trim()
    ? assertValidUsername(options.username.trim())
    : undefined
  if (requestedUsername && lockedUsername && requestedUsername !== lockedUsername) {
    throw new Error('--username cannot override the Work Coordinator user')
  }
  const username = lockedUsername ?? requestedUsername
  const user = getTargetUser(username ? { username } : undefined)
  if (!user) throw new Error('An authenticated profile is required')
  assertValidUsername(user.username)
  const bank = options.bank || 'decision'
  if (bank !== 'decision') throw new Error('--bank must be decision')
  const limit = options.limit ?? 10
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error('--limit must be 1..100')
  const force = options.force ?? false
  await withUserContext(user, async () => {
    const { graph } = await loadGraphForMode('environment-training-curator', user.username)
    const candidates = readEnvironmentTrainingBank(user.username).candidates
      .sort((a, b) => a.recordedAt.localeCompare(b.recordedAt))
    const reviewed = new Set([
      ...readEnvironmentTrainingReviews(user.username).reviews.map(review => review.candidateId),
    ])
    let attempted = 0, saved = 0, skippedPruned = 0
    for (const candidate of candidates) {
      if (attempted >= limit) break
      if (reviewed.has(candidate.id) || !force && readEnvironmentTrainingProposal(user.username, bank, candidate.id)) continue
      if (!hasEnvironmentTrainingExecution(user.username, candidate.executionId)) {
        skippedPruned++
        continue
      }
      attempted++
      const state = await runGraph({ graph, context: {
        username: user.username, userId: user.userId, cognitiveMode: 'environment',
        environmentTrainingReview: { bank, candidateId: candidate.id },
      } })
      if (state.status !== 'completed') {
        throw state.error ?? new Error(`Training curator graph failed for ${candidate.id}`)
      }
      const result = requireGraphNodeOutput(state, 'environment_training_review_save')
      if (result.saved !== true) {
        throw new Error(`Training curator graph did not save its proposal for ${candidate.id}`)
      }
      saved++
    }
    console.log(JSON.stringify({ username: user.username, attempted, proposalsSaved: saved, skippedPruned }))
  })
}
