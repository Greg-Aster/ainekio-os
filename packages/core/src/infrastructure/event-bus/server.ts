/**
 * Event Bus Server
 *
 * WebSocket server that aggregates events from all MetaHuman services.
 * Features:
 * - Accepts events from publishers (services)
 * - Broadcasts events to subscribers (debug UIs)
 * - Persists events to NDJSON files
 * - HTTP health check endpoint
 */

import WebSocket, {
  WebSocketServer,
  type RawData,
  type WebSocket as WSWebSocket,
  type WebSocketServer as WSServer,
} from 'ws';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { systemPaths } from '../../path-builder.js';
import { acquireLock } from '../../locks.js';
import type { MetaHumanEvent } from './schema.js';
import { createEvent, EventTypes } from './schema.js';

const LOG_PREFIX = '[event-bus-server]';

interface EventBusServerOptions {
  port?: number;
  logsDir?: string;
}

const DEFAULT_PORT = 3100;
const STARTUP_HEALTH_TIMEOUT_MS = 10_000;
const MAX_EVENT_BUS_LOG_BYTES = 5 * 1024 * 1024;
const PID_FILE = path.join(systemPaths.run, 'event-bus.pid');
let startGeneration = 0;

function rotateOversizedLog(filePath: string): void {
  try {
    if (fs.statSync(filePath).size >= MAX_EVENT_BUS_LOG_BYTES) {
      fs.renameSync(filePath, `${filePath}.1`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

function recordedPid(): number | null {
  try {
    const pid = Number(fs.readFileSync(PID_FILE, 'utf8').trim());
    if (!Number.isInteger(pid) || pid <= 1) throw new Error('Invalid event-bus PID');
    return pid;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function processRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    if (process.platform === 'linux') {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      if (stat.slice(stat.lastIndexOf(')') + 2).startsWith('Z ')) return false;
    }
    return true;
  } catch (error) {
    if (['ESRCH', 'ENOENT'].includes((error as NodeJS.ErrnoException).code || '')) return false;
    throw error;
  }
}

function releasePid(pid: number): void {
  if (recordedPid() === pid) fs.unlinkSync(PID_FILE);
}

function managedPid(): number | null {
  const pid = recordedPid();
  if (pid !== null && !processRunning(pid)) { releasePid(pid); return null; }
  return pid;
}

export async function getEventBusStatus(port = DEFAULT_PORT) {
  const endpoint = `http://127.0.0.1:${port}`;
  const pid = managedPid();
  try {
    const response = await fetch(`${endpoint}/health`, { signal: AbortSignal.timeout(2000) });
    if (!response.ok) throw new Error(`Health request failed: HTTP ${response.status}`);
    const health = await response.json() as { uptime: number; eventCount: number; subscribers: number };
    return { running: true, healthy: true, port, endpoint, pid, ...health };
  } catch (error) {
    return { running: pid !== null, healthy: false, port, endpoint, pid, error: (error as Error).message };
  }
}

/** Shell and API process controls share the server's existing PID and log. */
export async function startEventBusProcess(port = DEFAULT_PORT) {
  const generation = startGeneration;
  const status = await getEventBusStatus(port);
  if (generation !== startGeneration) throw new Error('Event-bus startup cancelled');
  if (status.healthy) return status;
  const lock = acquireLock('event-bus', { exitOnSignal: false });
  let pid: number;
  let spawnError: Error | undefined;
  try {
    const existing = managedPid();
    if (existing !== null) pid = existing;
    else {
      const entry = path.join(systemPaths.root, 'packages/core/src/infrastructure/event-bus/server.ts');
      const logPath = path.join(systemPaths.run, 'event-bus.log');
      rotateOversizedLog(logPath);
      const log = fs.openSync(logPath, 'a');
      try {
        const child = spawn(process.execPath, ['--import', 'tsx', entry, String(port)], {
          cwd: systemPaths.root, detached: true, stdio: ['ignore', log, log], env: process.env,
        });
        child.once('error', error => { spawnError = error; });
        if (!child.pid) throw new Error('Event-bus process could not be created');
        pid = child.pid;
        try { fs.writeFileSync(PID_FILE, `${pid}\n`); }
        catch (error) { child.kill('SIGTERM'); throw error; }
        child.unref();
      } finally { fs.closeSync(log); }
    }
  } finally { lock.release(); }
  const deadline = Date.now() + STARTUP_HEALTH_TIMEOUT_MS;
  do {
    if (spawnError) throw spawnError;
    if (managedPid() !== pid) throw new Error('Event-bus process exited or startup was cancelled');
    const current = await getEventBusStatus(port);
    if (generation !== startGeneration || managedPid() !== pid) throw new Error('Event-bus startup cancelled');
    if (current.healthy) return current;
    if (Date.now() >= deadline) {
      throw new Error(`Event-bus process ${pid} did not become healthy within ${STARTUP_HEALTH_TIMEOUT_MS}ms${current.error ? `: ${current.error}` : ''}`);
    }
    await delay(50);
  } while (true);
}

export async function stopEventBusProcess(port = DEFAULT_PORT): Promise<void> {
  startGeneration++;
  const pid = managedPid();
  if (pid === null) {
    if ((await getEventBusStatus(port)).healthy) throw new Error('Event bus is responding without a managed PID');
    return;
  }
  try { process.kill(pid, 'SIGTERM'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
  const deadline = Date.now() + 3000;
  while (processRunning(pid)) {
    if (Date.now() >= deadline) throw new Error(`Event-bus process ${pid} has not stopped`);
    await delay(25);
  }
  releasePid(pid);
}

export class EventBusServer {
  private wss: WSServer | null = null;
  private httpServer: http.Server | null = null;
  private subscribers: Set<WSWebSocket> = new Set();
  private logStream: fs.WriteStream | null = null;
  private currentLogDate: string = '';
  private options: EventBusServerOptions;
  private eventCount = 0;
  private startTime: Date = new Date();

  constructor(options: EventBusServerOptions = {}) {
    this.options = options;
  }

  /**
   * Start the event bus server.
   */
  start(): Promise<void> {
    if (this.httpServer || this.wss) {
      return Promise.reject(new Error('Event bus server is already started'));
    }

    return new Promise((resolve, reject) => {
      const port = this.options.port ?? DEFAULT_PORT;
      this.startTime = new Date();

      // Create HTTP server for health checks
      const httpServer = http.createServer((req, res) => {
        if (req.url === '/health') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            status: 'healthy',
            uptime: Date.now() - this.startTime.getTime(),
            eventCount: this.eventCount,
            subscribers: this.subscribers.size,
          }));
        } else if (req.url === '/') {
          res.writeHead(200, { 'Content-Type': 'text/plain' });
          res.end('MetaHuman Event Bus Server');
        } else {
          res.writeHead(404);
          res.end('Not Found');
        }
      });

      // Create WebSocket server
      const wss = new WebSocketServer({ server: httpServer, verifyClient: ({ origin }: { origin: string }) => !origin });
      this.httpServer = httpServer;
      this.wss = wss;

      wss.on('connection', (ws: WSWebSocket, req: http.IncomingMessage) => {
        const clientAddr = req.socket.remoteAddress || 'unknown';
        console.log(`${LOG_PREFIX} Client connected from ${clientAddr}`);

        // Track subscriber
        this.subscribers.add(ws);

        ws.on('message', (data: RawData) => {
          try {
            const event = JSON.parse(data.toString()) as MetaHumanEvent;
            this.handleEvent(event);
          } catch (error) {
            console.error(`${LOG_PREFIX} Invalid event received:`, error);
          }
        });

        ws.on('close', () => {
          this.subscribers.delete(ws);
          console.log(`${LOG_PREFIX} Client disconnected (${this.subscribers.size} remaining)`);
        });

        ws.on('error', (error: Error) => {
          console.error(`${LOG_PREFIX} WebSocket error:`, error.message);
          this.subscribers.delete(ws);
        });
      });

      httpServer.on('error', (error) => {
        console.error(`${LOG_PREFIX} Server error:`, error);
        if (!httpServer.listening) {
          this.httpServer = null;
          this.wss = null;
        }
        reject(error);
      });

      httpServer.listen(port, '127.0.0.1', () => {
        const address = httpServer.address();
        const boundPort = typeof address === 'object' && address ? address.port : port;
        console.log(`${LOG_PREFIX} ========================================`);
        console.log(`${LOG_PREFIX} Event Bus Server started on port ${boundPort}`);
        console.log(`${LOG_PREFIX} WebSocket: ws://localhost:${boundPort}`);
        console.log(`${LOG_PREFIX} Health: http://localhost:${boundPort}/health`);
        console.log(`${LOG_PREFIX} ========================================`);

        // Emit startup event
        this.handleEvent(createEvent('core', EventTypes.CORE_STARTED, {
          data: { component: 'event-bus', port: boundPort },
        }));

        resolve();
      });
    });
  }

  /**
   * Handle an incoming event.
   */
  private handleEvent(event: MetaHumanEvent): void {
    this.eventCount++;

    // Audit already owns its durable record. Keep live delivery without a second disk copy.
    if (event.source !== 'audit') this.writeToLog(event);

    // Broadcast to all subscribers (debug UIs)
    this.broadcast(event);
  }

  /**
   * Write event to daily NDJSON log file.
   */
  private writeToLog(event: MetaHumanEvent): void {
    const today = new Date().toISOString().split('T')[0];

    // Rotate log file daily
    if (today !== this.currentLogDate) {
      this.rotateLogFile(today);
    }

    if (this.logStream) {
      this.logStream.write(JSON.stringify(event) + '\n');
    }
  }

  /**
   * Rotate to a new log file.
   */
  private rotateLogFile(date: string): void {
    // Close existing stream
    if (this.logStream) {
      this.logStream.end();
    }

    // Determine logs directory
    const logsDir = this.options.logsDir ?? path.join(systemPaths.logs, 'events');

    // Ensure directory exists
    fs.mkdirSync(logsDir, { recursive: true });

    // Create new log file
    const logFile = path.join(logsDir, `${date}.ndjson`);
    this.logStream = fs.createWriteStream(logFile, { flags: 'a' });
    this.currentLogDate = date;

    console.log(`${LOG_PREFIX} Logging to ${logFile}`);

    // Clean up old log files (keep last 7 days)
    this.cleanupOldLogs(logsDir);
  }

  /**
   * Remove log files older than MAX_LOG_DAYS.
   */
  private cleanupOldLogs(logsDir: string): void {
    const MAX_LOG_DAYS = 7;

    try {
      const files = fs.readdirSync(logsDir)
        .filter(f => f.endsWith('.ndjson'))
        .sort()
        .reverse(); // Newest first

      // Keep the most recent MAX_LOG_DAYS files, delete the rest
      const toDelete = files.slice(MAX_LOG_DAYS);

      for (const file of toDelete) {
        const filePath = path.join(logsDir, file);
        try {
          fs.unlinkSync(filePath);
          console.log(`${LOG_PREFIX} Cleaned up old log: ${file}`);
        } catch (err) {
          console.warn(`${LOG_PREFIX} Failed to delete ${file}:`, err);
        }
      }

      if (toDelete.length > 0) {
        console.log(`${LOG_PREFIX} Cleaned up ${toDelete.length} old log file(s)`);
      }
    } catch (err) {
      console.warn(`${LOG_PREFIX} Failed to cleanup old logs:`, err);
    }
  }

  /**
   * Broadcast event to all connected subscribers.
   */
  private broadcast(event: MetaHumanEvent): void {
    const message = JSON.stringify(event);

    for (const ws of this.subscribers) {
      if (ws.readyState === WebSocket.OPEN) {
        try {
          ws.send(message);
        } catch (error) {
          console.error(`${LOG_PREFIX} Failed to broadcast:`, error);
        }
      }
    }
  }

  /**
   * Stop the event bus server.
   */
  async stop(): Promise<void> {
    if (!this.httpServer && !this.wss) {
      return;
    }

    // Emit shutdown event before closing the owned log stream.
    this.handleEvent(createEvent('core', EventTypes.CORE_SHUTDOWN, {
      data: { component: 'event-bus', eventCount: this.eventCount },
    }));

    const logStream = this.logStream;
    this.logStream = null;
    const logClosed = logStream
      ? new Promise<void>(resolve => logStream.end(resolve))
      : Promise.resolve();

    // Terminate subscribers so shutdown cannot wait on remote close handshakes.
    for (const ws of this.subscribers) {
      ws.terminate();
    }
    this.subscribers.clear();

    const wss = this.wss;
    this.wss = null;
    const webSocketClosed = wss
      ? new Promise<void>((resolve, reject) => {
          wss.close(error => error ? reject(error) : resolve());
        })
      : Promise.resolve();

    const httpServer = this.httpServer;
    this.httpServer = null;
    const httpClosed = httpServer
      ? new Promise<void>((resolve, reject) => {
        httpServer.close(() => {
          console.log(`${LOG_PREFIX} Server stopped`);
          resolve();
        });
        httpServer.once('error', reject);
      })
      : Promise.resolve();

    await Promise.all([logClosed, webSocketClosed, httpClosed]);
  }

  /**
   * Get server statistics.
   */
  getStats(): { eventCount: number; subscribers: number; uptime: number } {
    return {
      eventCount: this.eventCount,
      subscribers: this.subscribers.size,
      uptime: Date.now() - this.startTime.getTime(),
    };
  }
}

// CLI entrypoint
if (import.meta.url === `file://${process.argv[1]}`) {
  const server = new EventBusServer({ port: Number(process.argv[2]) || DEFAULT_PORT });

  // Handle graceful shutdown
  process.on('SIGINT', async () => {
    console.log(`\n${LOG_PREFIX} Received SIGINT, shutting down...`);
    await server.stop();
    process.exit(0);
  });

  process.on('SIGTERM', async () => {
    console.log(`\n${LOG_PREFIX} Received SIGTERM, shutting down...`);
    await server.stop();
    process.exit(0);
  });

  server.start().catch((error) => {
    console.error(`${LOG_PREFIX} Failed to start server:`, error);
    process.exit(1);
  });
}
