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
import crypto from 'node:crypto';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { systemPaths } from '../../storage/path-builder.js';
import { acquireLock } from '../../system/locks.js';
import type { MetaHumanEvent } from './schema.js';
import { createEvent, EventTypes } from './schema.js';

const LOG_PREFIX = '[event-bus-server]';

interface EventBusServerOptions {
  port?: number;
  logsDir?: string;
  tokenFile?: string;
}

interface RecordedPidInfo {
  pid: number;
  procStartTime?: string;
}

const DEFAULT_PORT = 3100;
const STARTUP_HEALTH_TIMEOUT_MS = 10_000;
const MAX_EVENT_BUS_LOG_BYTES = 5 * 1024 * 1024;
const MAX_SUBSCRIBER_BUFFERED_BYTES = 4 * 1024 * 1024;
const DATED_LOG_FILE_PATTERN = /^\d{4}-\d{2}-\d{2}\.ndjson$/;
const NON_PERSISTED_EVENTS = new Set(['conversation.feed', 'conversation.activity']);
const PID_FILE = path.join(systemPaths.run, 'event-bus.pid');
const TOKEN_FILE = path.join(systemPaths.run, 'event-bus.token');
let startGeneration = 0;

function ensureSecureDirectory(dirPath: string): void {
  fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(dirPath);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`Refusing to use symlinked directory: ${dirPath}`);
  }
  fs.chmodSync(dirPath, 0o700);
}

function assertNotSymlinkIfExists(filePath: string): fs.Stats | null {
  try {
    const stat = fs.lstatSync(filePath);
    if (stat.isSymbolicLink()) {
      throw new Error(`Refusing to follow symlink: ${filePath}`);
    }
    return stat;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function writeSecureAtomicFile(filePath: string, content: string): void {
  ensureSecureDirectory(path.dirname(filePath));
  assertNotSymlinkIfExists(filePath);
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  let fd: number | undefined;
  try {
    fd = fs.openSync(tmpPath, 'wx', 0o600);
    fs.fchmodSync(fd, 0o600);
    fs.writeFileSync(fd, content, 'utf8');
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tmpPath, filePath);
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
    try { fs.rmSync(tmpPath, { force: true }); } catch {}
  }
}

function readLinuxProcInfo(pid: number): { state: string; startTime: string } | null {
  if (process.platform !== 'linux') return null;
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const closeParen = stat.lastIndexOf(')');
    if (closeParen === -1) return null;
    const fields = stat.slice(closeParen + 2).trim().split(/\s+/);
    if (fields.length < 20) return null;
    return { state: fields[0], startTime: fields[19] };
  } catch {
    return null;
  }
}

function rotateOversizedLog(filePath: string): void {
  const stat = assertNotSymlinkIfExists(filePath);
  if (!stat) return;
  if (!stat.isFile()) {
    throw new Error(`Refusing to rotate non-regular log file: ${filePath}`);
  }
  if (stat.size >= MAX_EVENT_BUS_LOG_BYTES) {
    const backupPath = `${filePath}.1`;
    assertNotSymlinkIfExists(backupPath);
    fs.renameSync(filePath, backupPath);
  }
}

function unlinkPidFileQuietly(): void {
  try { fs.unlinkSync(PID_FILE); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      process.stderr.write(`${LOG_PREFIX} Failed to remove PID file: ${(error as Error).message}\n`);
    }
  }
}

function recordedPidInfo(): RecordedPidInfo | null {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(PID_FILE);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    process.stderr.write(`${LOG_PREFIX} Ignoring non-regular event-bus PID file\n`);
    unlinkPidFileQuietly();
    return null;
  }
  let raw: string;
  try {
    raw = fs.readFileSync(PID_FILE, 'utf8').trim();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  if (!raw) {
    unlinkPidFileQuietly();
    return null;
  }
  if (raw.startsWith('{')) {
    try {
      const parsed = JSON.parse(raw) as { pid?: unknown; procStartTime?: unknown };
      if (typeof parsed?.pid === 'number' && Number.isInteger(parsed.pid) && parsed.pid > 1) {
        const procStartTime = typeof parsed.procStartTime === 'string' && parsed.procStartTime.length > 0
          ? parsed.procStartTime
          : undefined;
        return { pid: parsed.pid, ...(procStartTime ? { procStartTime } : {}) };
      }
    } catch {
      // Corrupt JSON handled below.
    }
  } else if (/^\d+$/.test(raw)) {
    const pid = Number(raw);
    if (Number.isInteger(pid) && pid > 1) {
      return { pid };
    }
  }
  process.stderr.write(`${LOG_PREFIX} Removing corrupt event-bus PID file\n`);
  unlinkPidFileQuietly();
  return null;
}

function processRunning(pid: number, expectedStartTime?: string): boolean {
  try {
    process.kill(pid, 0);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code || '';
    if (code === 'ESRCH' || code === 'ENOENT') return false;
    if (code !== 'EPERM') throw error;
  }
  const procInfo = readLinuxProcInfo(pid);
  if (procInfo) {
    if (procInfo.state === 'Z' || procInfo.state === 'X' || procInfo.state === 'x') {
      return false;
    }
    if (expectedStartTime && procInfo.startTime !== expectedStartTime) {
      return false;
    }
  }
  return true;
}

function releasePid(pid: number, expectedStartTime?: string): void {
  const current = recordedPidInfo();
  if (!current || current.pid !== pid) return;
  if (expectedStartTime && current.procStartTime && current.procStartTime !== expectedStartTime) {
    return;
  }
  unlinkPidFileQuietly();
}

function managedPidInfo(): RecordedPidInfo | null {
  const info = recordedPidInfo();
  if (info !== null && !processRunning(info.pid, info.procStartTime)) {
    releasePid(info.pid, info.procStartTime);
    return null;
  }
  return info;
}

export async function getEventBusStatus(port = DEFAULT_PORT) {
  const endpoint = `http://127.0.0.1:${port}`;
  const pid = managedPidInfo()?.pid ?? null;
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
  ensureSecureDirectory(systemPaths.run);
  const lock = acquireLock('event-bus', { exitOnSignal: false });
  let pid: number;
  let spawnError: Error | undefined;
  try {
    const existing = managedPidInfo();
    if (existing !== null) pid = existing.pid;
    else {
      const entry = path.join(systemPaths.root, 'packages/core/src/infrastructure/event-bus/server.ts');
      const logPath = path.join(systemPaths.run, 'event-bus.log');
      rotateOversizedLog(logPath);
      const log = fs.openSync(logPath, 'a', 0o600);
      try {
        fs.fchmodSync(log, 0o600);
        const child = spawn(process.execPath, ['--import', 'tsx', entry, String(port)], {
          cwd: systemPaths.root, detached: true, stdio: ['ignore', log, log], env: process.env,
        });
        child.once('error', error => { spawnError = error; });
        if (!child.pid) throw new Error('Event-bus process could not be created');
        pid = child.pid;
        const procStartTime = readLinuxProcInfo(pid)?.startTime;
        const pidRecord: RecordedPidInfo = {
          pid,
          ...(procStartTime ? { procStartTime } : {}),
        };
        try { writeSecureAtomicFile(PID_FILE, `${JSON.stringify(pidRecord)}\n`); }
        catch (error) { child.kill('SIGTERM'); throw error; }
        child.unref();
      } finally { fs.closeSync(log); }
    }
  } finally { lock.release(); }
  const deadline = Date.now() + STARTUP_HEALTH_TIMEOUT_MS;
  do {
    if (spawnError) throw spawnError;
    if (managedPidInfo()?.pid !== pid) throw new Error('Event-bus process exited or startup was cancelled');
    const current = await getEventBusStatus(port);
    if (generation !== startGeneration || managedPidInfo()?.pid !== pid) throw new Error('Event-bus startup cancelled');
    if (current.healthy) return current;
    if (Date.now() >= deadline) {
      throw new Error(`Event-bus process ${pid} did not become healthy within ${STARTUP_HEALTH_TIMEOUT_MS}ms${current.error ? `: ${current.error}` : ''}`);
    }
    await delay(50);
  } while (true);
}

export async function stopEventBusProcess(port = DEFAULT_PORT): Promise<void> {
  startGeneration++;
  const info = managedPidInfo();
  if (info === null) {
    if ((await getEventBusStatus(port)).healthy) throw new Error('Event bus is responding without a managed PID');
    return;
  }
  if (!processRunning(info.pid, info.procStartTime)) {
    releasePid(info.pid, info.procStartTime);
    return;
  }
  try { process.kill(info.pid, 'SIGTERM'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
  const deadline = Date.now() + 3000;
  while (processRunning(info.pid, info.procStartTime)) {
    if (Date.now() >= deadline) throw new Error(`Event-bus process ${info.pid} has not stopped`);
    await delay(25);
  }
  releasePid(info.pid, info.procStartTime);
}

export class EventBusServer {
  private wss: WSServer | null = null;
  private httpServer: http.Server | null = null;
  private clients: Set<WSWebSocket> = new Set();
  private subscribers: Set<WSWebSocket> = new Set();
  private logStream: fs.WriteStream | null = null;
  private currentLogDate: string = '';
  private options: EventBusServerOptions;
  private eventCount = 0;
  private startTime: Date = new Date();
  private authToken: string | null = null;
  private authTokenBuffer: Buffer | null = null;

  constructor(options: EventBusServerOptions = {}) {
    this.options = options;
  }

  private tokenFilePath(): string {
    return this.options.tokenFile ?? TOKEN_FILE;
  }

  private verifyAuthToken(header: string | string[] | undefined): boolean {
    if (!this.authTokenBuffer || typeof header !== 'string') return false;
    const candidate = Buffer.from(header.trim(), 'utf8');
    if (candidate.length !== this.authTokenBuffer.length) return false;
    return crypto.timingSafeEqual(candidate, this.authTokenBuffer);
  }

  private removeAuthTokenFile(): void {
    const token = this.authToken;
    this.authToken = null;
    this.authTokenBuffer = null;
    if (!token) return;
    const tokenPath = this.tokenFilePath();
    try {
      const stat = fs.lstatSync(tokenPath);
      if (stat.isSymbolicLink() || !stat.isFile()) return;
      if (fs.readFileSync(tokenPath, 'utf8').trim() === token) {
        fs.unlinkSync(tokenPath);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        process.stderr.write(`${LOG_PREFIX} Failed to remove auth token file: ${(error as Error).message}\n`);
      }
    }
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
      const token = crypto.randomBytes(32).toString('hex');
      const tokenBuffer = Buffer.from(token, 'utf8');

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

      // Create WebSocket server requiring non-browser upgrade + per-boot token
      const wss = new WebSocketServer({
        server: httpServer,
        verifyClient: ({ origin, req }: { origin?: string; req: http.IncomingMessage }) => {
          if (origin) return false;
          return this.verifyAuthToken(req.headers['x-event-bus-token']);
        },
      });
      this.httpServer = httpServer;
      this.wss = wss;

      wss.on('connection', (ws: WSWebSocket, req: http.IncomingMessage) => {
        const clientAddr = req.socket.remoteAddress || 'unknown';
        console.log(`${LOG_PREFIX} Client connected from ${clientAddr}`);

        this.clients.add(ws);

        ws.on('message', (data: RawData) => {
          try {
            const parsed = JSON.parse(data.toString()) as Record<string, unknown>;
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
              return;
            }
            if (parsed.type === 'subscribe') {
              this.subscribers.add(ws);
              return;
            }
            if (parsed.type === 'unsubscribe') {
              this.subscribers.delete(ws);
              return;
            }
            if (typeof parsed.source !== 'string' || typeof parsed.event !== 'string') {
              return;
            }
            this.handleEvent(parsed as unknown as MetaHumanEvent);
          } catch (error) {
            process.stderr.write(`${LOG_PREFIX} Invalid event received: ${(error as Error).message}\n`);
          }
        });

        ws.on('close', () => {
          this.clients.delete(ws);
          this.subscribers.delete(ws);
          console.log(`${LOG_PREFIX} Client disconnected (${this.subscribers.size} subscriber(s) remaining)`);
        });

        ws.on('error', (error: Error) => {
          process.stderr.write(`${LOG_PREFIX} WebSocket error: ${error.message}\n`);
          this.clients.delete(ws);
          this.subscribers.delete(ws);
        });
      });

      httpServer.on('error', (error) => {
        process.stderr.write(`${LOG_PREFIX} Server error: ${error.message}\n`);
        if (!httpServer.listening) {
          this.httpServer = null;
          this.wss = null;
          this.removeAuthTokenFile();
        }
        reject(error);
      });

      httpServer.listen(port, '127.0.0.1', () => {
        try {
          writeSecureAtomicFile(this.tokenFilePath(), `${token}\n`);
          this.authToken = token;
          this.authTokenBuffer = tokenBuffer;
        } catch (error) {
          this.httpServer = null;
          this.wss = null;
          wss.close();
          httpServer.close();
          reject(error);
          return;
        }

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

  private shouldPersistEvent(event: MetaHumanEvent): boolean {
    if (event.source === 'audit') return false;
    if (NON_PERSISTED_EVENTS.has(event.event)) return false;
    return true;
  }

  /**
   * Handle an incoming event.
   */
  private handleEvent(event: MetaHumanEvent): void {
    this.eventCount++;

    // Audit owns its durable record; private conversation events stay live-only, never in system-wide plaintext logs.
    if (this.shouldPersistEvent(event)) this.writeToLog(event);

    // Broadcast to explicit subscribers only
    this.broadcast(event);
  }

  /**
   * Write event to daily NDJSON log file.
   */
  private writeToLog(event: MetaHumanEvent): void {
    const today = new Date().toISOString().split('T')[0];

    // Rotate log file daily
    if (today !== this.currentLogDate || !this.logStream) {
      this.rotateLogFile(today);
    }

    if (this.logStream) {
      try {
        this.logStream.write(JSON.stringify(event) + '\n');
      } catch (error) {
        process.stderr.write(`${LOG_PREFIX} Failed to write event log: ${(error as Error).message}\n`);
      }
    }
  }

  /**
   * Rotate to a new log file.
   */
  private rotateLogFile(date: string): void {
    // Close existing stream
    if (this.logStream) {
      this.logStream.end();
      this.logStream = null;
    }

    // Determine logs directory
    const logsDir = this.options.logsDir ?? path.join(systemPaths.logs, 'events');

    try {
      ensureSecureDirectory(logsDir);

      // Create new log file with 0o600 permissions, rejecting symlinks
      const logFile = path.join(logsDir, `${date}.ndjson`);
      assertNotSymlinkIfExists(logFile);
      const stream = fs.createWriteStream(logFile, { flags: 'a', mode: 0o600 });
      stream.on('open', (fd) => {
        try { fs.fchmodSync(fd, 0o600); } catch {}
      });
      stream.on('error', (error: Error) => {
        process.stderr.write(`${LOG_PREFIX} Log stream error (${logFile}): ${error.message}\n`);
        if (this.logStream === stream) {
          this.logStream = null;
          this.currentLogDate = '';
        }
      });
      this.logStream = stream;
      this.currentLogDate = date;

      console.log(`${LOG_PREFIX} Logging to ${logFile}`);

      // Clean up old log files (keep last 7 days)
      this.cleanupOldLogs(logsDir);
    } catch (error) {
      process.stderr.write(`${LOG_PREFIX} Failed to rotate log file: ${(error as Error).message}\n`);
      this.logStream = null;
      this.currentLogDate = '';
    }
  }

  /**
   * Remove log files older than MAX_LOG_DAYS.
   */
  private cleanupOldLogs(logsDir: string): void {
    const MAX_LOG_DAYS = 7;

    try {
      const files = fs.readdirSync(logsDir)
        .filter(f => DATED_LOG_FILE_PATTERN.test(f))
        .sort()
        .reverse(); // Newest first

      // Keep the most recent MAX_LOG_DAYS files, delete the rest
      const toDelete = files.slice(MAX_LOG_DAYS);
      let removed = 0;

      for (const file of toDelete) {
        const filePath = path.join(logsDir, file);
        try {
          const stat = fs.lstatSync(filePath);
          if (!stat.isFile()) continue;
          fs.unlinkSync(filePath);
          removed++;
          console.log(`${LOG_PREFIX} Cleaned up old log: ${file}`);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
            process.stderr.write(`${LOG_PREFIX} Failed to delete ${file}: ${(err as Error).message}\n`);
          }
        }
      }

      if (removed > 0) {
        console.log(`${LOG_PREFIX} Cleaned up ${removed} old log file(s)`);
      }
    } catch (err) {
      process.stderr.write(`${LOG_PREFIX} Failed to cleanup old logs: ${(err as Error).message}\n`);
    }
  }

  /**
   * Broadcast event to all explicit subscribers with backpressure protection.
   */
  private broadcast(event: MetaHumanEvent): void {
    if (this.subscribers.size === 0) return;
    const message = JSON.stringify(event);

    for (const ws of [...this.subscribers]) {
      if (ws.readyState !== WebSocket.OPEN) {
        if (ws.readyState === WebSocket.CLOSING || ws.readyState === WebSocket.CLOSED) {
          this.subscribers.delete(ws);
          this.clients.delete(ws);
        }
        continue;
      }
      if (ws.bufferedAmount > MAX_SUBSCRIBER_BUFFERED_BYTES) {
        process.stderr.write(`${LOG_PREFIX} Terminating stalled subscriber (bufferedAmount=${ws.bufferedAmount})\n`);
        this.subscribers.delete(ws);
        this.clients.delete(ws);
        try { ws.terminate(); } catch {}
        continue;
      }
      try {
        ws.send(message, (error?: Error) => {
          if (error) {
            process.stderr.write(`${LOG_PREFIX} Failed to broadcast: ${error.message}\n`);
            this.subscribers.delete(ws);
            this.clients.delete(ws);
            try { ws.terminate(); } catch {}
          }
        });
      } catch (error) {
        process.stderr.write(`${LOG_PREFIX} Failed to broadcast: ${(error as Error).message}\n`);
        this.subscribers.delete(ws);
        this.clients.delete(ws);
        try { ws.terminate(); } catch {}
      }
    }
  }

  /**
   * Stop the event bus server.
   */
  async stop(): Promise<void> {
    if (!this.httpServer && !this.wss) {
      this.removeAuthTokenFile();
      return;
    }

    // Emit shutdown event before closing the owned log stream.
    this.handleEvent(createEvent('core', EventTypes.CORE_SHUTDOWN, {
      data: { component: 'event-bus', eventCount: this.eventCount },
    }));

    this.removeAuthTokenFile();

    const logStream = this.logStream;
    this.logStream = null;
    this.currentLogDate = '';
    const logClosed = logStream
      ? new Promise<void>(resolve => logStream.end(resolve))
      : Promise.resolve();

    // Terminate all connected clients (publishers and subscribers) so shutdown never hangs.
    for (const ws of [...this.clients, ...this.subscribers]) {
      try { ws.terminate(); } catch {}
    }
    this.clients.clear();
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
  let shuttingDown = false;

  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`\n${LOG_PREFIX} Received ${signal}, shutting down...`);
    try {
      await server.stop();
      releasePid(process.pid);
      process.exit(0);
    } catch (error) {
      process.stderr.write(`${LOG_PREFIX} Shutdown error: ${(error as Error).message}\n`);
      releasePid(process.pid);
      process.exit(1);
    }
  };

  process.on('SIGINT', () => { void shutdown('SIGINT'); });
  process.on('SIGTERM', () => { void shutdown('SIGTERM'); });

  server.start().catch((error) => {
    process.stderr.write(`${LOG_PREFIX} Failed to start server: ${(error as Error).message}\n`);
    releasePid(process.pid);
    process.exit(1);
  });
}
