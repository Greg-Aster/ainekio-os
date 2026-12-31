import { getBigBrotherSessionState, stopBigBrotherSession } from '../../terminal/client.js'
import { loadFreshOperatorConfig } from '../../settings/config.js'
import { storageClient } from '../../storage/storage-client.js'
import type { UnifiedHandler } from '../types.js'
import { audit } from '../../system/audit.js'

export const handleBigBrotherStatus: UnifiedHandler = async req => {
  if (!req?.user?.isAuthenticated) {
    return { status: 401, error: 'Authentication required' }
  }
  if (req.user.role !== 'owner') {
    return { status: 403, error: 'Owner role required' }
  }
  try {
    const state = await getBigBrotherSessionState()
    let configuredProvider: string | undefined
    if (!state.provider && req.user.username) {
      try {
        if (storageClient.exists({ username: req.user.username, category: 'config', relativePath: 'operator.json' })) {
          configuredProvider = loadFreshOperatorConfig(req.user.username).bigBrotherMode?.provider
        }
      } catch {
        configuredProvider = undefined
      }
    }
    return {
      status: 200,
      data: {
        ...state,
        provider: state.provider ?? configuredProvider,
        running: state.processRunning,
        healthy: state.sessionOpen && !state.error,
      },
    }
  } catch (error) {
    console.error('[big-brother-terminal] status error:', error)
    return { status: 500, error: 'Failed to load Big Brother status' }
  }
}

export const handleBigBrotherControl: UnifiedHandler = async req => {
  if (!req?.user?.isAuthenticated) {
    return { status: 401, error: 'Authentication required' }
  }
  if (req.user.role !== 'owner') {
    return { status: 403, error: 'Owner role required' }
  }
  if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body) || req.body.action !== 'stop') {
    return { status: 400, error: 'Expected stop' }
  }
  try {
    await stopBigBrotherSession()
    audit({ level: 'info', category: 'action', event: 'big_brother_stopped', actor: req.user.username })
    return { status: 200, data: { success: true, state: await getBigBrotherSessionState() } }
  } catch (error) {
    console.error('[big-brother-terminal] control error:', error)
    return { status: 500, error: 'Failed to stop Big Brother session' }
  }
}
