#!/usr/bin/env node
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { runTraining } from './core.js'

const VALID_SPECIALISTS = new Set(['intent', 'task', 'all'])
const USERNAME_PATTERN = /^[a-zA-Z0-9_-]{1,50}$/

function assertValidUsername(username: string): string {
  if (!USERNAME_PATTERN.test(username)) {
    throw new Error(`Invalid username format: ${username}`)
  }
  return username
}

export function parseTrainingCliArgs(
  args: string[],
  triggerUsername = process.env.MH_TRIGGER_USERNAME,
): { username?: string; specialist?: string } {
  let cliUsername: string | undefined
  let specialist: string | undefined

  const assignUsername = (raw: string | undefined) => {
    if (cliUsername !== undefined) throw new Error('--username may be provided only once')
    const value = raw?.trim()
    if (!value || value.startsWith('--')) throw new Error('--username requires a username')
    cliUsername = assertValidUsername(value)
  }

  const assignSpecialist = (raw: string | undefined) => {
    if (specialist !== undefined) throw new Error('--specialist may be provided only once')
    const value = raw?.trim()
    if (!value || !VALID_SPECIALISTS.has(value)) {
      throw new Error('--specialist must be intent, task, or all')
    }
    specialist = value
  }

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]
    if (arg === '--username' || arg === '--user') {
      assignUsername(args[++index])
    } else if (arg.startsWith('--username=')) {
      assignUsername(arg.slice('--username='.length))
    } else if (arg.startsWith('--user=')) {
      assignUsername(arg.slice('--user='.length))
    } else if (arg === '--specialist') {
      assignSpecialist(args[++index])
    } else if (arg.startsWith('--specialist=')) {
      assignSpecialist(arg.slice('--specialist='.length))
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
    specialist,
  }
}

async function main(): Promise<void> {
  const options = parseTrainingCliArgs(process.argv.slice(2))
  await runTraining(options)
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  await main().catch(error => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  })
}
