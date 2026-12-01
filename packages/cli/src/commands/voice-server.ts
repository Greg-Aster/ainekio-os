import {
  ensureVoiceServiceRunning,
  getVoiceServiceConfig,
  getVoiceServiceStatus,
  stopVoiceService,
  type VoiceServiceId,
} from '@metahuman/core'

const VOICE_SERVERS: VoiceServiceId[] = ['kokoro', 'whisper']
const VALID_ACTIONS = new Set(['status', 'start', 'stop'])

function showHelp(): void {
  console.log(`
Voice Server Management

Usage:
  mh voice-server status <kokoro|whisper|--all>
  mh voice-server start <kokoro|whisper|--all> [--boot]
  mh voice-server stop <kokoro|whisper|--all>

The --boot flag starts only servers enabled for system boot in
etc/voice-servers.json.
`)
}

function parseTargetArgs(
  action: 'status' | 'start' | 'stop',
  rest: string[],
): { selected: VoiceServiceId[]; bootOnly: boolean } {
  let targetToken: string | undefined
  let bootOnly = false

  for (const arg of rest) {
    if (arg === '--boot') {
      if (action !== 'start') {
        throw new Error('--boot is only supported with the start action')
      }
      bootOnly = true
      continue
    }
    if (arg === '--all' || arg === 'kokoro' || arg === 'whisper') {
      if (targetToken !== undefined) {
        throw new Error(`Multiple targets specified: ${targetToken} and ${arg}`)
      }
      targetToken = arg
      continue
    }
    throw new Error(`Unknown voice-server argument: ${arg}`)
  }

  if (targetToken === '--all') return { selected: VOICE_SERVERS, bootOnly }
  if (targetToken === 'kokoro' || targetToken === 'whisper') return { selected: [targetToken], bootOnly }
  throw new Error('Choose kokoro, whisper, or --all')
}

export async function voiceServerCommand(args: string[]): Promise<void> {
  const action = args[0]
  if (!action || action === 'help' || action === '--help' || action === '-h') {
    showHelp()
    return
  }

  if (!VALID_ACTIONS.has(action)) {
    throw new Error(`Unknown voice-server action: ${action}`)
  }

  const typedAction = action as 'status' | 'start' | 'stop'
  const { selected, bootOnly } = parseTargetArgs(typedAction, args.slice(1))

  const abortController = new AbortController()
  let signalCode: number | undefined
  const onSigInt = () => {
    signalCode = 130
    abortController.abort(new Error('Interrupted by SIGINT'))
  }
  const onSigTerm = () => {
    signalCode = 143
    abortController.abort(new Error('Terminated by SIGTERM'))
  }
  process.once('SIGINT', onSigInt)
  process.once('SIGTERM', onSigTerm)

  let failed = false
  try {
    await Promise.all(selected.map(async id => {
      try {
        if (typedAction === 'status') {
          const status = await getVoiceServiceStatus(id, { signal: abortController.signal })
          const targetLabel = status.target ?? 'local'
          const pidLabel = status.pid ? ` (PID ${status.pid})` : ''
          const errorLabel = status.error ? ` — ${status.error}` : ''
          console.log(`${id}: ${status.readiness}${pidLabel} [${targetLabel} ${status.url}]${errorLabel}`)
          return
        }

        if (typedAction === 'start') {
          const config = getVoiceServiceConfig(id)
          if (!config.enabled || (bootOnly && !config.startOnSystemBoot)) {
            console.log(`${id}: disabled${bootOnly ? ' for system boot' : ''}`)
            return
          }
          const status = await ensureVoiceServiceRunning(id, { signal: abortController.signal })
          console.log(`${id}: ${status.readiness}${status.pid ? ` (PID ${status.pid})` : ''}`)
          return
        }

        const result = await stopVoiceService(id)
        console.log(`${id}: ${result.message}`)
        failed ||= !result.success
      } catch (error) {
        failed = true
        console.error(`${id}: ${(error as Error).message}`)
      }
    }))
  } finally {
    process.removeListener('SIGINT', onSigInt)
    process.removeListener('SIGTERM', onSigTerm)
  }

  if (signalCode !== undefined) {
    process.exitCode = signalCode
  } else if (failed) {
    process.exitCode = 1
  }
}
