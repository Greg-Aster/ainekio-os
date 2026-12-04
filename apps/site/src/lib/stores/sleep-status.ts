import { readable } from 'svelte/store'
import {
  coordinatorConnection,
  coordinatorError,
  coordinatorSnapshot,
  useWorkCoordinator,
} from './work-coordinator'

export type SleepState = 'awake' | 'sleeping' | 'dreaming' | 'waking'
export type SleepPhase = 'awake' | 'sleeping' | 'waking'

export interface SleepStageStatus {
  id: string
  displayName: string
  handler: string
  state: 'pending' | 'queued' | 'running' | 'completed' | 'failed' | 'cancelled' | 'skipped'
  taskId?: string
  startedAt?: string
  completedAt?: string
  error?: string
  queueState?: string
  attempt?: number
  maxAttempts?: number
}

export interface SleepSessionStatus {
  id: string
  parentTaskId: string
  username: string
  reason: string
  state: 'running' | 'completed' | 'cancelled' | 'interrupted'
  startedAt: string
  completedAt?: string
  currentStageId?: string
  stages: SleepStageStatus[]
}

export type SleepSessionSummary = SleepSessionStatus

export interface SleepStatus {
  status: SleepState
  phase: SleepPhase
  config: {
    enabled: boolean
    window: { start: string; end: string }
    minIdleMins: number
  }
  currentSession: SleepSessionStatus | null
  recentSessions: SleepSessionStatus[]
  configuredStages: Array<Pick<SleepStageStatus, 'id' | 'displayName' | 'handler'>>
  lastChecked: string
}

export type SleepStatusData = SleepStatus

export interface SleepStatusSnapshot {
  data: SleepStatus | null
  error: string
}

export const sleepStatusConnection = coordinatorConnection

// Derived strictly from the shared /api/queue-stream coordinator SSE connection (zero HTTP polling).
export const sleepStatus = readable<SleepStatusSnapshot>({ data: null, error: '' }, set => {
  if (typeof window === 'undefined') return () => {}

  let lastData: SleepStatus | null = null
  let snapshotError = ''
  let streamError = ''
  let active = true

  const publish = () => {
    if (!active) return
    set({ data: lastData, error: snapshotError || streamError })
  }

  const unsubscribeSnapshot = coordinatorSnapshot.subscribe(snapshot => {
    if (!snapshot) {
      lastData = null
      snapshotError = ''
    } else {
      snapshotError = snapshot.sleepStatusError ?? ''
      if (snapshot.sleepStatus !== undefined) {
        if (snapshot.sleepStatus !== null || !snapshotError) {
          lastData = snapshot.sleepStatus
        }
      }
    }
    publish()
  })

  const unsubscribeError = coordinatorError.subscribe(error => {
    streamError = error
    publish()
  })

  let releaseCoordinator: (() => void) | undefined
  try {
    releaseCoordinator = useWorkCoordinator()
  } catch (error) {
    active = false
    unsubscribeSnapshot()
    unsubscribeError()
    set({ data: null, error: error instanceof Error ? error.message : String(error) })
    return () => {
      set({ data: null, error: '' })
    }
  }

  return () => {
    active = false
    unsubscribeSnapshot()
    unsubscribeError()
    releaseCoordinator?.()
    set({ data: null, error: '' })
  }
})
