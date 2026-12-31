import { registerBackend } from '../models/escalation-backend.js'
import { BACKEND_IDS } from '../models/escalation-constants.js'
import { createTerminalSessionBackend } from './terminal-session-backend.js'

export const codexBackend = createTerminalSessionBackend({
  id: BACKEND_IDS.CODEX,
  name: 'Codex CLI',
  description: 'Codex in the shared visible Big Brother terminal session',
})

export const geminiBackend = createTerminalSessionBackend({
  id: BACKEND_IDS.GEMINI,
  name: 'Gemini CLI',
  description: 'Gemini in the shared visible Big Brother terminal session',
})

export const qwenCodeBackend = createTerminalSessionBackend({
  id: BACKEND_IDS.QWEN_CODE,
  name: 'Qwen Code CLI (Local 35B)',
  description: 'Local Qwen4-35B-A3B + Coding LoRA in the visible Big Brother terminal session',
})

registerBackend(codexBackend)
registerBackend(geminiBackend)
registerBackend(qwenCodeBackend)
