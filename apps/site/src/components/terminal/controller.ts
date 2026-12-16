import { apiEventSource, apiFetch, readJsonSafe } from '../../lib/client/api-config'
import type { DiagnosticReceipt, TerminalEvent, TerminalState } from '@metahuman/core/terminal/types'

const EVENT_SOURCE_CLOSED = 2

function statusErrorMessage(status: number): string {
  if (status === 401) return 'Terminal access expired. Sign in again.'
  if (status === 403) return 'Terminal access denied.'
  if (status === 423) return 'Profile is locked. Unlock your profile to use the terminal.'
  if (status === 404) return 'Terminal session not found.'
  if (status === 503) return 'Terminal service is unavailable.'
  return `Terminal request failed (${status})`
}

async function parseJsonResponse<T>(res: Response): Promise<T> {
  const payload = await readJsonSafe<Record<string, unknown>>(res)
  if (!res.ok) {
    const serverError = typeof payload?.error === 'string' ? payload.error.trim() : ''
    throw new Error(serverError || statusErrorMessage(res.status))
  }
  if (!payload || typeof payload !== 'object') {
    throw new Error(`Invalid terminal response (${res.status})`)
  }
  return payload as T
}

/** Mounted chat transport only. Big Brother's Terminal service owns the session and thread. */
export class TerminalController {
  private abort = new AbortController()
  private stream?: EventSource
  private generation = 0
  private requestVersion = 0
  selected = ''
  constructor(private event: (event: TerminalEvent) => void, private error: (message: string) => void) {}
  private disconnect(): void {
    this.generation++
    if (this.stream) {
      this.stream.onmessage = null
      this.stream.onerror = null
      this.stream.close()
      this.stream = undefined
    }
  }
  private async request<T>(path: string, version: number, data?: unknown): Promise<T> {
    const selected = this.selected
    // A local HTTP/1 browser may have all connections occupied by SSE readers.
    // Release this view's reader before control traffic; sessions stay in the service.
    this.disconnect()
    const generation = this.generation
    try {
      const res = await apiFetch(`/api/terminal/${path}`, { signal: this.abort.signal,
        ...(data === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) }) })
      this.abort.signal.throwIfAborted()
      const result = await parseJsonResponse<T>(res)
      this.abort.signal.throwIfAborted()
      return result
    } catch (error) {
      if (selected && version === this.requestVersion && generation === this.generation && !this.abort.signal.aborted) this.select(selected)
      throw error
    }
  }
  async refresh(): Promise<void> {
    const version = ++this.requestVersion
    const state = await this.request<TerminalState>('state', version)
    if (version !== this.requestVersion || this.abort.signal.aborted) return
    const nextSelected = state.status === 'running'
      ? (state.toolSessionId || state.sessions.find(s => s.mode === 'tool')?.id || '')
      : ''
    this.select(nextSelected)
    this.event({ type: 'state', state })
  }
  async send(message: string, sessionId?: string): Promise<void> {
    const version = ++this.requestVersion
    const receipt = await this.request<DiagnosticReceipt>('message', version, {
      message,
      ...(sessionId ? { sessionId } : {}),
    })
    if (version !== this.requestVersion || this.abort.signal.aborted) return
    // Reattach for a current snapshot, including output produced before admission returned.
    this.select(receipt.sessionId || '')
  }
  async close(): Promise<void> {
    const id = this.selected
    if (!id) return
    const version = ++this.requestVersion
    await this.request('sessions', version, { action: 'close', id })
    if (version !== this.requestVersion || this.abort.signal.aborted) return
    this.select('')
    await this.refresh()
  }
  private handlePermanentStreamClose(closedId: string): void {
    const version = this.requestVersion
    this.selected = ''
    this.disconnect()
    this.error('Terminal connection closed. Select Reconnect to retry.')
    void this.probeClosedReason(closedId, version)
  }
  private async probeClosedReason(closedId: string, version: number): Promise<void> {
    try {
      const res = await apiFetch('/api/terminal/state', { signal: this.abort.signal })
      if (version !== this.requestVersion || this.abort.signal.aborted) return
      const state = await parseJsonResponse<TerminalState>(res)
      if (version !== this.requestVersion || this.abort.signal.aborted) return
      if (state.status !== 'running' || !state.sessions.some(session => session.id === closedId)) {
        this.event({ type: 'state', state })
        this.error(state.status !== 'running' ? 'Terminal service is not running.' : 'Terminal session ended.')
      }
    } catch (error) {
      if (version !== this.requestVersion || this.abort.signal.aborted) return
      if ((error as Error)?.name === 'AbortError') return
      const message = error instanceof Error && error.message.trim()
        ? error.message.trim()
        : 'Terminal connection closed. Select Reconnect to retry.'
      this.error(message)
    }
  }
  private select(id: string): void {
    if (this.abort.signal.aborted) return
    this.selected = id
    this.disconnect()
    const generation = this.generation
    if (!id) return
    const stream = apiEventSource(`/api/terminal/events?id=${encodeURIComponent(id)}`)
    this.stream = stream
    stream.onmessage = message => {
      if (generation !== this.generation || this.abort.signal.aborted) return
      try {
        const event: TerminalEvent = JSON.parse(message.data)
        if (event.type === 'error') {
          this.select('')
          this.event(event)
          return
        }
        if (event.type === 'state' && (event.state.status !== 'running' || !event.state.sessions.some(session => session.id === id))) {
          this.select('')
        }
        this.event(event)
      } catch (error) { this.error((error as Error).message) }
    }
    // EventSource reconnects to the retained session and receives a fresh snapshot,
    // except on permanent HTTP failures (401/403/404/423/503) where readyState is CLOSED.
    stream.onerror = () => {
      if (generation !== this.generation || this.abort.signal.aborted) return
      const closedState = typeof EventSource !== 'undefined' && typeof EventSource.CLOSED === 'number'
        ? EventSource.CLOSED
        : EVENT_SOURCE_CLOSED
      if (stream.readyState === closedState) {
        this.handlePermanentStreamClose(id)
        return
      }
      this.error('Terminal connection interrupted. Reconnecting…')
    }
  }
  dispose(): void {
    this.requestVersion++
    this.abort.abort()
    this.selected = ''
    this.disconnect()
  }
}
