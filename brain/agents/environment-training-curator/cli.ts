#!/usr/bin/env node
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseEnvironmentTrainingCuratorArgs, run } from './core.js'

async function main(): Promise<void> {
  const options = parseEnvironmentTrainingCuratorArgs(process.argv.slice(2))
  await run(options)
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  await main().catch(error => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  })
}
