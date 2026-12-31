/**
 * Event Bus Client
 *
 * WebSocket client for publishing events to the event bus.
 * Features:
 * - Auto-reconnect with exponential backoff
 * - Event queue for offline buffering
 * - Singleton instance for easy import
 */

// ws is CommonJS - use default import for bundler compatibility
import fs from 'node:fs';
import path from 'node:path';
import ws from 'ws';
import type { RawData, WebSocket as WsWebSocket } from 'ws';
const WebSocketClient = ws;
import { systemPaths } from '../../storage/path-builder.js';
import type { MetaHumanEvent, EventSource } from './schema.js';
import { createEvent } from './schema.js';

const LOG_PREFIX = '[event-bus-client]';

function writeStderr(message: string): void {
  try {
    process.stderr.write(`${message}\n`);
  } catch {
    // Ignore stderr failures in non-TTY / closed-pipe shutdown paths.
  }
}

interface EventBusClientOptions {
  url?: string;
  tokenPath?: string;
  maxQueueSize?: number;
  reconnectBaseDelay?: number;
  reconnectMaxDelay?: number;
}

const DEFAULT_OPTIONS = {
  url: 'ws://localhost:3100',
  maxQueueSize: 1000,
  reconnectBaseDelay: 1000,
  reconnectMaxDelay: 30000,
};

export class EventBusClient {
  private ws: WsWebSocket | null = null;
  private options: typeof DEFAULT_OPTIONS & { tokenPath?: string };
  private eventQueue: MetaHumanEvent[] = [];
  private reconnectAttempts = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private isConnecting = false;
  private isShuttingDown = false;
  private isSubscribed = false;
  private listeners = new Set<(event: MetaHumanEvent) => void>();

  constructor(options: EventBusClientOptions = {}) {
    this.options = { ...DEFAULT_OPTIONS, ...options };
  }

  private readAuthToken(): string | undefined {
    const tokenPath = this.options.tokenPath ?? path.join(systemPaths.run, 'event-bus.token');
    try {
      const stat = fs.lstatSync(tokenPath);
      if (stat.isSymbolicLink() || !stat.isFile()) return undefined;
      const token = fs.readFileSync(tokenPath, 'utf8').trim();
      return token || undefined;
    } catch {
      return undefined;
    }
  }

  private sendSubscribe(): void {
    if (!this.ws || this.ws.readyState !== WebSocketClient.OPEN || this.listeners.size === 0 || this.isSubscribed) {
      return;
    }
    try {
      this.ws.send(JSON.stringify({ type: 'subscribe' }));
      this.isSubscribed = true;
    } catch (error) {
      writeStderr(`${LOG_PREFIX} Failed to send subscribe control message: ${(error as Error).message}`);
    }
  }

  /**
   * Connect to the event bus server.
   * Safe to call multiple times - will not create duplicate connections.
   * Explicitly calling connect() after disconnect() re-enables connection.
   */
  connect(): void {
    this.isShuttingDown = false;
    this.connectInternal();
  }

  private connectInternal(): void {
    if (this.isConnecting || this.isShuttingDown || this.reconnectTimer) {
      return;
    }

    if (this.ws && this.ws.readyState === WebSocketClient.OPEN) {
      return;
    }

    this.isConnecting = true;

    try {
      const token = this.readAuthToken();
      const socket = new WebSocketClient(
        this.options.url,
        token ? { headers: { 'x-event-bus-token': token } } : undefined,
      );
      this.ws = socket;

      socket.on('open', () => {
        if (this.ws !== socket) return;
        console.log(`${LOG_PREFIX} Connected to event bus at ${this.options.url}`);
        // The event bus is observability plumbing, not process ownership. A
        // connected socket must not keep a completed CLI or one-shot agent
        // alive when it has no other work.
        (socket as WsWebSocket & { _socket?: { unref?: () => void } })._socket?.unref?.();
        this.isConnecting = false;
        this.reconnectAttempts = 0;
        this.isSubscribed = false;
        if (this.listeners.size > 0) {
          this.sendSubscribe();
        }
        this.flushQueue();
      });

      socket.on('close', () => {
        if (this.ws !== socket) return;
        this.ws = null;
        this.isConnecting = false;
        this.isSubscribed = false;
        if (!this.isShuttingDown) {
          this.scheduleReconnect();
        }
      });

      socket.on('error', (error: Error) => {
        if (this.ws !== socket) return;
        // Only log if not a connection refused error (server not running)
        if ((error as NodeJS.ErrnoException).code !== 'ECONNREFUSED') {
          writeStderr(`${LOG_PREFIX} WebSocket error: ${error.message}`);
        }
        this.isConnecting = false;
      });

      socket.on('message', (message: RawData) => {
        if (this.ws !== socket) return;
        let event: MetaHumanEvent;
        try {
          event = JSON.parse(message.toString()) as MetaHumanEvent;
        } catch (error) {
          writeStderr(`${LOG_PREFIX} Ignoring invalid event: ${(error as Error).message}`);
          return;
        }
        for (const listener of [...this.listeners]) {
          try {
            listener(event);
          } catch (error) {
            writeStderr(`${LOG_PREFIX} Listener error: ${(error as Error).message}`);
          }
        }
      });
    } catch (error) {
      writeStderr(`${LOG_PREFIX} Failed to create WebSocket: ${(error as Error).message}`);
      this.isConnecting = false;
      this.scheduleReconnect();
    }
  }

  /**
   * Schedule a reconnection attempt with exponential backoff and jitter.
   */
  private scheduleReconnect(): void {
    if (this.isShuttingDown || this.reconnectTimer) {
      return;
    }

    const baseDelay = Math.min(
      this.options.reconnectBaseDelay * Math.pow(2, this.reconnectAttempts),
      this.options.reconnectMaxDelay,
    );
    const jitter = Math.floor(baseDelay * 0.25 * Math.random());
    const delay = Math.min(baseDelay + jitter, this.options.reconnectMaxDelay);

    this.reconnectAttempts++;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connectInternal();
    }, delay);
    // Offline retry bookkeeping must not keep short-lived CLI commands,
    // validators, or one-shot agent processes alive after their work ends.
    this.reconnectTimer.unref?.();
  }

  /**
   * Publish an event to the event bus.
   * If not connected, events are queued and sent when connection is restored.
   */
  publish(event: MetaHumanEvent): void {
    if (this.ws && this.ws.readyState === WebSocketClient.OPEN) {
      try {
        this.ws.send(JSON.stringify(event));
      } catch (error) {
        writeStderr(`${LOG_PREFIX} Failed to send event: ${(error as Error).message}`);
        this.queueEvent(event);
      }
    } else {
      this.queueEvent(event);
      // Try to connect if not already connected and not disconnected
      if (!this.isShuttingDown) {
        this.connectInternal();
      }
    }
  }

  /**
   * Convenience method to create and publish an event.
   */
  emit(
    source: EventSource,
    eventType: string,
    data?: Record<string, unknown>,
    options?: Partial<Omit<MetaHumanEvent, 'timestamp' | 'source' | 'event' | 'data'>>
  ): void {
    // Auto-connect on first emit if not connected and not disconnected
    if (!this.isShuttingDown && (!this.ws || this.ws.readyState !== WebSocketClient.OPEN)) {
      this.connectInternal();
    }

    const event = createEvent(source, eventType, {
      data,
      ...options,
    });
    this.publish(event);
  }

  subscribe(listener: (event: MetaHumanEvent) => void): () => void {
    this.listeners.add(listener);
    if (this.ws && this.ws.readyState === WebSocketClient.OPEN) {
      this.sendSubscribe();
    } else if (!this.isShuttingDown) {
      this.connectInternal();
    }
    return () => {
      this.listeners.delete(listener);
      if (this.listeners.size === 0 && this.isSubscribed && this.ws && this.ws.readyState === WebSocketClient.OPEN) {
        this.isSubscribed = false;
        try {
          this.ws.send(JSON.stringify({ type: 'unsubscribe' }));
        } catch {
          // Best-effort unsubscribe on active socket.
        }
      }
    };
  }

  /**
   * Queue an event for later sending.
   */
  private queueEvent(event: MetaHumanEvent): void {
    if (this.eventQueue.length >= this.options.maxQueueSize) {
      // Drop oldest events when queue is full
      this.eventQueue.shift();
    }
    this.eventQueue.push(event);
  }

  /**
   * Flush queued events to the server.
   */
  private flushQueue(): void {
    if (!this.ws || this.ws.readyState !== WebSocketClient.OPEN) {
      return;
    }

    const eventsToSend = [...this.eventQueue];
    this.eventQueue = [];

    for (let i = 0; i < eventsToSend.length; i++) {
      try {
        this.ws.send(JSON.stringify(eventsToSend[i]));
      } catch (error) {
        writeStderr(`${LOG_PREFIX} Failed to flush event: ${(error as Error).message}`);
        const remaining = eventsToSend.slice(i);
        const combined = [...remaining, ...this.eventQueue];
        this.eventQueue = combined.length > this.options.maxQueueSize
          ? combined.slice(combined.length - this.options.maxQueueSize)
          : combined;
        break;
      }
    }

    if (eventsToSend.length > 0) {
      console.log(`${LOG_PREFIX} Flushed ${eventsToSend.length - this.eventQueue.length} queued events`);
    }
  }

  /**
   * Check if connected to the event bus.
   */
  isConnected(): boolean {
    return this.ws !== null && this.ws.readyState === WebSocketClient.OPEN;
  }

  /**
   * Get the number of queued events.
   */
  getQueueSize(): number {
    return this.eventQueue.length;
  }

  /**
   * Disconnect from the event bus.
   */
  disconnect(): void {
    this.isShuttingDown = true;
    this.isConnecting = false;
    this.isSubscribed = false;

    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    const socket = this.ws;
    this.ws = null;
    if (socket) {
      socket.on('error', () => {});
      try {
        if (socket.readyState === WebSocketClient.CONNECTING) {
          socket.terminate();
        } else if (socket.readyState === WebSocketClient.OPEN) {
          socket.close();
        }
      } catch {
        try { socket.terminate(); } catch {}
      }
    }
  }
}

// Singleton instance for easy import
let instance: EventBusClient | null = null;

/**
 * Get or create the singleton event bus client.
 * Automatically connects on first call.
 */
export function getEventBus(options?: EventBusClientOptions): EventBusClient {
  if (!instance) {
    instance = new EventBusClient(options);
    // Don't auto-connect - let the server start first
  }
  return instance;
}

/**
 * Singleton event bus for easy import.
 * Usage: import { eventBus } from './event-bus/client.js';
 *        eventBus.emit('core', 'core.started', { version: '1.0.0' });
 */
export const eventBus = getEventBus();

// Transport cleanup must not exit the process ahead of its service owner.
if (typeof process !== 'undefined') {
  process.once('exit', () => instance?.disconnect());
}
