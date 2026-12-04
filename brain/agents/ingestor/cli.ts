#!/usr/bin/env npx tsx
/**
 * Ingestor Agent — CLI Entry Point
 *
 * Converts files in memory/inbox into episodic memories.
 *
 * Usage:
 *   npx tsx brain/agents/ingestor/cli.ts [options]
 *
 * Options:
 *   --limit=N       Process at most N files
 *   --max-chars=N   Store at most N characters per memory chunk
 */

import { initGlobalLogger } from '@metahuman/core'
import { parseIngestorOptions, runIngestor } from './core.js'

async function main(): Promise<void> {
  initGlobalLogger('ingestor')
  const controller = new AbortController()
  const onSignal = (signal: NodeJS.Signals) => {
    controller.abort(new DOMException(`Ingestor interrupted by ${signal}`, 'AbortError'))
  }
  process.on('SIGINT', onSignal)
  process.on('SIGTERM', onSignal)

  try {
    const options = parseIngestorOptions(process.argv.slice(2))
    const triggerUsername = process.env.MH_TRIGGER_USERNAME?.trim() || undefined
    const result = await runIngestor({
      ...options,
      ...(triggerUsername ? { username: triggerUsername } : {}),
      signal: controller.signal,
    })
    console.log(
      `[ingestor] ${result.success ? 'Completed' : 'Failed'}: ${result.filesProcessed} processed, ${result.filesFailed} failed, ${result.chunksDeduplicated} deduplicated`,
    )
    if (result.errors.length > 0) console.error('[ingestor] Errors:', result.errors)
    if (!result.success) process.exitCode = 1
  } catch (error) {
    console.error('[ingestor] Fatal error:', error)
    process.exitCode = 1
  } finally {
    process.off('SIGINT', onSignal)
    process.off('SIGTERM', onSignal)
  }
}

void main()
