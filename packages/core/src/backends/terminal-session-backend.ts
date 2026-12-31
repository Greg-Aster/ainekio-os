import type {
  EscalationBackend,
  EscalationOptions,
  EscalationResult,
} from '../models/escalation-backend.js'
import {
  getBigBrotherSessionState,
  getTerminalState,
  startTerminalService,
  stopBigBrotherSession,
  warmBigBrotherSession,
  executeInBigBrotherSession,
} from '../terminal/client.js'
import { isTerminalBigBrotherProviderInstalled } from '../terminal/providers/cli.js'
import type { TerminalProvider } from '../terminal/types.js'

interface TerminalBackendDefinition {
  id: TerminalProvider
  name: string
  description: string
}

export function createTerminalSessionBackend(definition: TerminalBackendDefinition): EscalationBackend {
  return {
    ...definition,
    supportsStreaming: true,

    async isAvailable(): Promise<boolean> {
      return isTerminalBigBrotherProviderInstalled(definition.id)
    },

    async isReady(): Promise<boolean> {
      return (await getTerminalState()).status === 'running'
    },

    async start(): Promise<boolean> {
      if (!await this.isAvailable()) return false
      const state = await startTerminalService()
      return state.status === 'running'
    },

    async warmup(options?: EscalationOptions): Promise<void> {
      if (!await this.start()) {
        throw new Error(`Backend ${definition.name} is not available. Check installation.`)
      }
      await warmBigBrotherSession(definition.id, options)
    },

    async stop(): Promise<void> {
      if ((await getBigBrotherSessionState()).provider === definition.id) {
        await stopBigBrotherSession()
      }
    },

    async execute(prompt: string, options?: EscalationOptions): Promise<EscalationResult> {
      return executeInBigBrotherSession(definition.id, prompt, options)
    },
  }
}
