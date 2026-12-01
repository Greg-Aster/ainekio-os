#!/usr/bin/env node
/** Thin CLI adapter for the canonical finite Organizer agent. */

import { getTargetUser, initGlobalLogger } from '@metahuman/core'
import { parseOrganizerArgs, runOrganizer, runOrganizerToCompletion } from './core.js'

async function main(): Promise<void> {
  initGlobalLogger('organizer')
  const controller = new AbortController()
  const onSignal = (signal: NodeJS.Signals) => {
    controller.abort(new DOMException(`Organizer interrupted by ${signal}`, 'AbortError'))
  }
  process.on('SIGINT', onSignal)
  process.on('SIGTERM', onSignal)

  try {
    const parsed = parseOrganizerArgs(
      process.argv.slice(2),
      process.env.MH_TRIGGER_USERNAME,
    )
    const target = getTargetUser({ username: parsed.username })
    if (!target) throw new Error('Organizer requires an existing active or explicitly selected user')
    if (target.role === 'guest' || target.username.trim().toLowerCase() === 'guest') {
      throw new Error('Guest profiles cannot run memory organization')
    }

    const execute = parsed.all ? runOrganizerToCompletion : runOrganizer
    const result = await execute({
      username: target.username,
      limit: parsed.limit,
      reprocess: parsed.reprocess,
      all: parsed.all,
      maxBatches: parsed.maxBatches,
      signal: controller.signal,
    })
    console.log(
      `[organizer] ${target.username}: ${result.totalProcessed} updated, `
      + `${result.totalSkipped} skipped, ${result.totalFailed} failed`,
    )
    if (!result.success) {
      throw new Error(result.errors.join('; ') || 'Organizer execution failed')
    }
  } finally {
    process.off('SIGINT', onSignal)
    process.off('SIGTERM', onSignal)
  }
}

main().catch(error => {
  console.error('[organizer] Fatal error:', (error as Error).message)
  process.exitCode = 1
})
