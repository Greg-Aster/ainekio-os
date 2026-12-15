/**
 * Astro Adapter
 *
 * Site's single catch-all endpoint delegates HTTP requests to Core's registry.
 * Business logic and route definitions are shared with the other transports.
 *
 * Usage in Astro route:
 * ```typescript
 * import { astroHandler } from '@metahuman/core/api/adapters/astro';
 * export const ALL = astroHandler;
 * ```
 */

import { handleHttpRequest } from './http.js';
import type { UnifiedUser } from '../types.js';

/**
 * Minimal Astro-compatible types (no dependency on astro package)
 * These match Astro's APIContext and APIRoute signatures
 */
interface AstroAPIContext {
  request: Request;
  url: URL;
  cookies: unknown; // We don't use Astro's cookies, we handle them via headers
  params: Record<string, string | undefined>;
  locals?: {
    authResolved?: boolean;
    userContext?: {
      userId: string;
      username: string;
      role: 'owner' | 'standard' | 'guest';
    };
  };
  [key: string]: unknown;
}

type AstroAPIRoute = (context: AstroAPIContext) => Response | Promise<Response>;

function toWebBinaryStream(
  source: NodeJS.ReadableStream | ReadableStream<Uint8Array>,
  disconnect: AbortController,
  signal: AbortSignal,
): ReadableStream<Uint8Array> {
  if (typeof (source as ReadableStream<Uint8Array>).getReader === 'function') {
    const webSource = source as ReadableStream<Uint8Array>;
    const reader = webSource.getReader();
    let closed = false;
    const onAbort = () => {
      if (closed) return;
      closed = true;
      void reader.cancel().catch(() => {});
    };
    signal.addEventListener('abort', onAbort, { once: true });
    return new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          if (signal.aborted) {
            onAbort();
            controller.error(signal.reason ?? new Error('Binary stream aborted'));
            return;
          }
          const next = await reader.read();
          if (closed) return;
          if (next.done) {
            closed = true;
            signal.removeEventListener('abort', onAbort);
            controller.close();
          } else {
            controller.enqueue(next.value);
          }
        } catch (error) {
          signal.removeEventListener('abort', onAbort);
          if (!signal.aborted) console.error('[astro-adapter] Binary stream error:', error);
          if (!closed) {
            closed = true;
            controller.error(error);
          }
          disconnect.abort();
        }
      },
      async cancel(reason) {
        closed = true;
        signal.removeEventListener('abort', onAbort);
        disconnect.abort();
        await reader.cancel(reason).catch(() => {});
      },
    });
  }

  const nodeStream = source as NodeJS.ReadableStream & {
    destroy?: (error?: Error) => void;
    removeListener?: (event: string, listener: (...args: any[]) => void) => void;
    off?: (event: string, listener: (...args: any[]) => void) => void;
  };

  let closed = false;
  let onData: ((chunk: Buffer | Uint8Array | string) => void) | null = null;
  let onEnd: (() => void) | null = null;
  let onError: ((error: unknown) => void) | null = null;
  let onClose: (() => void) | null = null;
  let onAbort: (() => void) | null = null;

  const detach = () => {
    const remove = nodeStream.off?.bind(nodeStream) ?? nodeStream.removeListener?.bind(nodeStream);
    if (remove) {
      if (onData) remove('data', onData);
      if (onEnd) remove('end', onEnd);
      if (onError) remove('error', onError);
      if (onClose) remove('close', onClose);
    }
    if (onAbort) {
      signal.removeEventListener('abort', onAbort);
    }
    onData = onEnd = onError = onClose = onAbort = null;
  };

  const destroyNodeStream = () => {
    // Absorb late async errors emitted during FD teardown after detach
    nodeStream.on('error', () => {});
    if (typeof nodeStream.destroy === 'function') {
      try {
        nodeStream.destroy();
      } catch {
        // Stream may already be destroyed
      }
    }
  };

  return new ReadableStream<Uint8Array>({
    start(controller) {
      onData = (chunk: Buffer | Uint8Array | string) => {
        if (closed) return;
        const bytes = typeof chunk === 'string'
          ? new TextEncoder().encode(chunk)
          : new Uint8Array(chunk.buffer as ArrayBuffer, chunk.byteOffset, chunk.byteLength);
        controller.enqueue(bytes);
        if ((controller.desiredSize ?? 1) <= 0) {
          nodeStream.pause();
        }
      };

      onEnd = () => {
        if (closed) return;
        closed = true;
        detach();
        controller.close();
      };

      onError = (error: unknown) => {
        if (closed) return;
        closed = true;
        detach();
        destroyNodeStream();
        if (!signal.aborted) {
          console.error('[astro-adapter] Binary stream error:', error);
        }
        controller.error(error);
        disconnect.abort();
      };

      onClose = () => {
        if (closed) return;
        closed = true;
        detach();
        controller.error(new Error('Binary stream closed unexpectedly'));
        disconnect.abort();
      };

      onAbort = () => {
        if (closed) return;
        closed = true;
        detach();
        destroyNodeStream();
        try {
          controller.error(signal.reason ?? new Error('Binary stream aborted'));
        } catch {
          // Controller may already be closed
        }
      };

      nodeStream.on('data', onData);
      nodeStream.pause();
      nodeStream.on('end', onEnd);
      nodeStream.on('error', onError);
      nodeStream.on('close', onClose);

      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    },
    pull() {
      if (!closed) {
        nodeStream.resume();
      }
    },
    cancel() {
      if (closed) return;
      closed = true;
      detach();
      destroyNodeStream();
      disconnect.abort();
    },
  });
}

/**
 * Universal Astro handler that routes ALL requests through unified handlers.
 *
 * This is the SAME code path as mobile - both use handleHttpRequest().
 * The only difference is how we extract request data and format the response.
 */
export const astroHandler: AstroAPIRoute = async (context: AstroAPIContext) => {
  const { request, url } = context;
  const resolvedUser: UnifiedUser | null | undefined = context.locals?.authResolved
    ? context.locals.userContext
      ? {
          ...context.locals.userContext,
          isAuthenticated: true,
        }
      : null
    : undefined;

  // Parse body for non-GET requests
  let body: unknown;
  let rawBody: Buffer | undefined;
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    const contentType = request.headers.get('content-type') || '';

    if (contentType.startsWith('multipart/form-data')) {
      try {
        const formData = await request.formData();
        const fields: Record<string, unknown> = {};

        for (const [key, value] of formData.entries()) {
          if (typeof value === 'string') {
            fields[key] = value;
            continue;
          }

          if (value && typeof value === 'object' && 'arrayBuffer' in value) {
            const file = value as unknown as {
              name?: string;
              type?: string;
              size?: number;
              arrayBuffer: () => Promise<ArrayBuffer>;
            };

            fields[key] = {
              name: file.name || key,
              type: file.type || 'application/octet-stream',
              size: file.size || 0,
              buffer: Buffer.from(await file.arrayBuffer()),
            };
          }
        }

        body = fields;
      } catch {
        body = undefined;
      }
    } else if (contentType.startsWith('audio/') ||
        contentType.startsWith('image/') ||
        contentType === 'application/octet-stream') {
      try {
        const arrayBuffer = await request.arrayBuffer();
        rawBody = Buffer.from(arrayBuffer);
      } catch {
        rawBody = undefined;
      }
    } else {
      // Parse JSON body
      try {
        const text = await request.text();
        body = text ? JSON.parse(text) : undefined;
      } catch {
        body = undefined;
      }
    }
  }

  // Parse query params
  const query: Record<string, string> = {};
  url.searchParams.forEach((value: string, key: string) => {
    query[key] = value;
  });

  // Convert headers to plain object
  const headers: Record<string, string> = {};
  request.headers.forEach((value: string, key: string) => {
    headers[key] = value;
  });

  const disconnect = new AbortController();
  const signal = AbortSignal.any([request.signal, disconnect.signal]);

  // Call unified handler - SAME AS MOBILE
  const result = await handleHttpRequest({
    path: url.pathname,
    method: request.method,
    body,
    rawBody,
    query,
    headers,
    cookieHeader: request.headers.get('cookie'),
    signal,
    resolvedUser,
    userContextEstablished: Boolean(resolvedUser?.isAuthenticated),
  });

  // Handle streaming responses (SSE)
  if (result.isStreaming && result.stream) {
    const iterator = result.stream[Symbol.asyncIterator]();
    const encoder = new TextEncoder();
    let closed = false;
    const stream = new ReadableStream({
      async pull(controller) {
        try {
          const next = await iterator.next();
          if (closed) return;
          if (next.done) {
            closed = true;
            controller.close();
          } else {
            controller.enqueue(encoder.encode(next.value));
          }
        } catch (error) {
          if (!signal.aborted) console.error('[astro-adapter] Stream error:', error);
          if (!closed) { closed = true; controller.error(error); }
          disconnect.abort();
        }
      },
      async cancel() {
        closed = true;
        disconnect.abort();
        await iterator.return?.();
      },
    }, { highWaterMark: 0 });

    const response = new Response(stream, {
      status: result.status,
      headers: result.headers,
    });

    // Set cookies
    if (result.cookies.length > 0) {
      for (const cookieStr of result.cookies) {
        response.headers.append('Set-Cookie', cookieStr);
      }
    }

    return response;
  }

  // Handle binary streaming responses (e.g., large APK downloads)
  if (result.binaryStream) {
    const stream = toWebBinaryStream(result.binaryStream, disconnect, signal);
    const response = new Response(stream, {
      status: result.status,
      headers: result.headers,
    });

    if (result.cookies.length > 0) {
      for (const cookieStr of result.cookies) {
        response.headers.append('Set-Cookie', cookieStr);
      }
    }

    return response;
  }

  // Build Astro response (non-streaming)
  // Zero-copy Uint8Array view over Buffer for Response compatibility
  const responseBody = Buffer.isBuffer(result.body)
    ? new Uint8Array(result.body.buffer as ArrayBuffer, result.body.byteOffset, result.body.byteLength)
    : result.body;

  const response = new Response(responseBody, {
    status: result.status,
    headers: result.headers,
  });

  // Set cookies via headers (not Astro's cookie API - this works universally)
  if (result.cookies.length > 0) {
    for (const cookieStr of result.cookies) {
      response.headers.append('Set-Cookie', cookieStr);
    }
  }

  return response;
};

// Re-export for convenience
export { handleHttpRequest, buildUnifiedRequest } from './http.js';
