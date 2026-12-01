/**
 * MetaHuman Mobile - Node.js Backend (React Native)
 *
 * This runs inside the Android app via nodejs-mobile-react-native.
 * NODE.JS 18 - No polyfills needed!
 *
 * Key benefits over Capacitor version:
 * - Native fetch() (no polyfills)
 * - Native AbortController
 * - Native fs/promises
 *
 * UNIFIED ARCHITECTURE:
 * Mobile runs an HTTP server on localhost, WebView makes fetch() requests.
 * This means cookies work identically to web - SAME CODE FOR BOTH.
 */

'use strict';

const http = require('http');
const os = require('os');
const path = require('path');
const fs = require('fs');
const { createMobileAgentLifecycle } = require('./mobile-agent-lifecycle.js');

const DEFAULT_HTTP_PORT = 4322;
const MAX_JSON_BODY_BYTES = 10 * 1024 * 1024; // 10 MiB
const MAX_BINARY_BODY_BYTES = 50 * 1024 * 1024; // 50 MiB

// MIME types for static files
const MIME_TYPES = {
  '.html': 'text/html',
  '.css': 'text/css',
  '.js': 'application/javascript',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.eot': 'application/vnd.ms-fontobject',
};

class PayloadTooLargeError extends Error {
  constructor(maxBytes) {
    super(`Request body exceeds maximum allowed size of ${maxBytes} bytes`);
    this.name = 'PayloadTooLargeError';
    this.statusCode = 413;
  }
}

function normalizeContentType(headerValue) {
  if (typeof headerValue !== 'string') return '';
  return headerValue.split(';')[0].trim().toLowerCase();
}

function isBinaryContentType(mimeType) {
  return mimeType.startsWith('audio/')
    || mimeType.startsWith('image/')
    || mimeType === 'application/octet-stream';
}

function readRawBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let totalBytes = 0;
    let settled = false;

    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      req.removeListener('data', onData);
      req.removeListener('end', onEnd);
      req.removeListener('error', onError);
      req.removeListener('aborted', onAborted);
      if (err) reject(err);
      else resolve(value);
    };

    const onData = (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.length;
      if (totalBytes > maxBytes) {
        req.pause();
        finish(new PayloadTooLargeError(maxBytes));
        return;
      }
      chunks.push(buf);
    };

    const onEnd = () => {
      finish(null, chunks.length === 0 ? Buffer.alloc(0) : Buffer.concat(chunks, totalBytes));
    };

    const onError = (err) => {
      finish(err);
    };

    const onAborted = () => {
      finish(new Error('Request aborted by client'));
    };

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('aborted', onAborted);
  });
}

function parseMultipartBoundary(rawBuffer, contentType) {
  const boundaryMatch = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentType || '');
  if (!boundaryMatch) {
    throw new Error('Missing multipart boundary');
  }
  const boundary = boundaryMatch[1] || boundaryMatch[2];
  const delimiter = Buffer.from(`--${boundary}`);
  const headerSeparator = Buffer.from('\r\n\r\n');
  const fields = {};

  let offset = rawBuffer.indexOf(delimiter);
  while (offset !== -1) {
    offset += delimiter.length;
    // End boundary "--boundary--"
    if (rawBuffer[offset] === 0x2d && rawBuffer[offset + 1] === 0x2d) {
      break;
    }
    // Strip CRLF after boundary
    if (rawBuffer[offset] === 0x0d && rawBuffer[offset + 1] === 0x0a) {
      offset += 2;
    } else if (rawBuffer[offset] === 0x0a) {
      offset += 1;
    }

    const nextDelimiter = rawBuffer.indexOf(delimiter, offset);
    if (nextDelimiter === -1) break;

    let partEnd = nextDelimiter;
    if (partEnd >= offset + 2 && rawBuffer[partEnd - 2] === 0x0d && rawBuffer[partEnd - 1] === 0x0a) {
      partEnd -= 2;
    } else if (partEnd >= offset + 1 && rawBuffer[partEnd - 1] === 0x0a) {
      partEnd -= 1;
    }

    const headerEnd = rawBuffer.indexOf(headerSeparator, offset);
    if (headerEnd !== -1 && headerEnd < partEnd) {
      const headerText = rawBuffer.subarray(offset, headerEnd).toString('utf8');
      const bodyBuffer = Buffer.from(rawBuffer.subarray(headerEnd + headerSeparator.length, partEnd));

      const headers = {};
      for (const line of headerText.split(/\r?\n/)) {
        const colon = line.indexOf(':');
        if (colon === -1) continue;
        headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
      }

      const disposition = headers['content-disposition'] || '';
      const nameMatch = /(?:^|;)\s*name="([^"]+)"/i.exec(disposition);
      if (nameMatch) {
        const fieldName = nameMatch[1];
        const filenameMatch = /(?:^|;)\s*filename="([^"]*)"/i.exec(disposition);
        if (filenameMatch) {
          fields[fieldName] = {
            name: filenameMatch[1] || fieldName,
            type: headers['content-type'] || 'application/octet-stream',
            size: bodyBuffer.length,
            buffer: bodyBuffer,
          };
        } else {
          fields[fieldName] = bodyBuffer.toString('utf8');
        }
      }
    }

    offset = nextDelimiter;
  }

  return fields;
}

async function parseMultipartFormData(rawBuffer, contentType) {
  if (typeof Response === 'function') {
    const response = new Response(rawBuffer, { headers: { 'content-type': contentType } });
    if (typeof response.formData === 'function') {
      const formData = await response.formData();
      const fields = {};
      for (const [key, value] of formData.entries()) {
        if (typeof value === 'string') {
          fields[key] = value;
          continue;
        }
        if (value && typeof value === 'object' && typeof value.arrayBuffer === 'function') {
          const buffer = Buffer.from(await value.arrayBuffer());
          fields[key] = {
            name: value.name || key,
            type: value.type || 'application/octet-stream',
            size: typeof value.size === 'number' ? value.size : buffer.length,
            buffer,
          };
        }
      }
      return fields;
    }
  }
  return parseMultipartBoundary(rawBuffer, contentType);
}

async function parseRequestBody(req) {
  const method = (req.method || 'GET').toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') {
    return { body: undefined, rawBody: undefined };
  }

  const rawContentType = typeof req.headers?.['content-type'] === 'string'
    ? req.headers['content-type']
    : '';
  const mimeType = normalizeContentType(rawContentType);
  const isMultipart = mimeType === 'multipart/form-data';
  const isBinary = isBinaryContentType(mimeType);
  const maxBytes = (isMultipart || isBinary) ? MAX_BINARY_BODY_BYTES : MAX_JSON_BODY_BYTES;

  const rawBuffer = await readRawBody(req, maxBytes);

  if (isMultipart) {
    let body;
    if (rawBuffer.length > 0) {
      try {
        body = await parseMultipartFormData(rawBuffer, rawContentType);
      } catch {
        body = undefined;
      }
    }
    return { body, rawBody: undefined };
  }

  if (isBinary) {
    return { body: undefined, rawBody: rawBuffer };
  }

  if (rawBuffer.length === 0) {
    return { body: undefined, rawBody: undefined };
  }

  const text = rawBuffer.toString('utf8');
  try {
    return { body: JSON.parse(text), rawBody: undefined };
  } catch {
    return {
      body: mimeType === 'application/json' ? undefined : text,
      rawBody: undefined,
    };
  }
}

function getCorsHeaders(origin, host, method, isOriginAllowed) {
  if (!isOriginAllowed(origin, host, method)) {
    return {};
  }

  return {
    ...(origin ? { 'Access-Control-Allow-Origin': origin } : {}),
    'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Cookie, Authorization',
    'Access-Control-Allow-Credentials': 'true',
    'Vary': 'Origin',
  };
}

function serveStaticFile(res, filePath) {
  const ext = path.extname(filePath).toLowerCase();
  const contentType = MIME_TYPES[ext] || 'application/octet-stream';

  try {
    if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
      return false;
    }

    const content = fs.readFileSync(filePath);
    res.setHeader('Content-Type', contentType);
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.writeHead(200);
    res.end(content);
    return true;
  } catch (error) {
    console.error('[Static] Error serving file:', filePath, error.message);
    return false;
  }
}

function parseJsonBodySafe(body) {
  if (typeof body !== 'string' || !body) return null;
  try {
    return JSON.parse(body);
  } catch {
    return null;
  }
}

function createMobileHttpHandler({
  port = DEFAULT_HTTP_PORT,
  staticDir,
  handleHttpRequest,
  parseCookies,
  resolveUserFromCookie,
  isHostAllowed,
  isOriginAllowed,
  isMutatingMethod,
  mobileAgentLifecycle,
}) {
  const staticRoot = path.resolve(staticDir);

  return async function handleIncomingHttpRequest(req, res) {
    const abortController = new AbortController();
    const onAborted = () => {
      if (!abortController.signal.aborted) {
        abortController.abort();
      }
    };
    const onResponseClose = () => {
      if (!res.writableEnded && !abortController.signal.aborted) {
        abortController.abort();
      }
    };

    req.on('aborted', onAborted);
    res.on('close', onResponseClose);

    try {
      const host = req.headers?.host;
      if (!isHostAllowed(host)) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Host is not allowed' }));
        return;
      }

      const method = (req.method || 'GET').toUpperCase();
      const url = new URL(req.url || '/', `http://localhost:${port}`);
      const pathname = url.pathname;

      // Route: /api/* -> API handlers (unified codebase)
      if (pathname.startsWith('/api/')) {
        const origin = req.headers?.origin;
        const preflightMethod = req.headers?.['access-control-request-method'];
        const corsMethod = method === 'OPTIONS' && typeof preflightMethod === 'string' && preflightMethod
          ? preflightMethod
          : method;
        const corsHeaders = getCorsHeaders(origin, host, corsMethod, isOriginAllowed);

        if (method === 'OPTIONS') {
          if (origin && Object.keys(corsHeaders).length === 0) {
            res.writeHead(403, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'CORS origin is not allowed' }));
            return;
          }
          res.writeHead(204, corsHeaders);
          res.end();
          return;
        }

        const originAllowed = isOriginAllowed(origin, host, method);
        if (isMutatingMethod(method) && !originAllowed) {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Origin is not allowed' }));
          return;
        }

        const { body, rawBody } = await parseRequestBody(req);
        console.log('[API]', method, pathname);

        const cookies = parseCookies(req.headers?.cookie);
        const resolvedUser = resolveUserFromCookie(cookies.mh_session);
        const resolvedUsernameBefore = resolvedUser?.username || '';

        const isSelfDeleteRequest = method === 'POST'
          && pathname === '/api/profiles/delete'
          && typeof body?.username === 'string'
          && resolvedUser?.isAuthenticated
          && body.username.trim() === resolvedUsernameBefore;

        // Start agents only for authenticated non-guest sessions on boundary-valid
        // non-logout/non-self-delete requests, and never let agent startup block
        // HTTP responses (such as GET /api/auth/me returning 401 encryptionLocked).
        if (
          originAllowed
          && pathname !== '/api/auth/logout'
          && !isSelfDeleteRequest
          && resolvedUser?.isAuthenticated
          && resolvedUser.role !== 'guest'
        ) {
          try {
            await mobileAgentLifecycle.ensure(resolvedUser.username);
          } catch (agentError) {
            console.error('[Node.js] Failed to ensure mobile agents:', agentError);
          }
        }

        const result = await handleHttpRequest({
          path: pathname,
          method,
          body,
          rawBody,
          query: Object.fromEntries(url.searchParams),
          headers: req.headers,
          cookieHeader: req.headers?.cookie,
          signal: abortController.signal,
          resolvedUser,
        });

        const isSuccess = result.status >= 200 && result.status < 300;
        if (isSuccess && method === 'POST') {
          if (pathname === '/api/auth/logout') {
            if (resolvedUser?.isAuthenticated && resolvedUser.role !== 'guest') {
              try {
                await mobileAgentLifecycle.stop();
              } catch (stopError) {
                console.error('[Node.js] Failed to stop mobile agents on logout:', stopError);
              }
            }
          } else if (pathname === '/api/profiles/delete') {
            const deletedUsername = typeof body?.username === 'string' ? body.username.trim() : '';
            const lifecycleState = mobileAgentLifecycle.getState();
            const affectsActiveProfile = Boolean(deletedUsername) && (
              (resolvedUser?.isAuthenticated && deletedUsername === resolvedUser.username)
              || deletedUsername === lifecycleState.runningUsername
              || deletedUsername === lifecycleState.desiredUsername
            );
            if (affectsActiveProfile) {
              try {
                await mobileAgentLifecycle.stop();
              } catch (stopError) {
                console.error('[Node.js] Failed to stop mobile agents after profile deletion:', stopError);
              }
            }
          } else if (pathname === '/api/auth/change-username') {
            if (resolvedUser?.isAuthenticated && resolvedUser.role !== 'guest') {
              const parsed = parseJsonBodySafe(result.body);
              const nextUsername = typeof parsed?.username === 'string' && parsed.username.trim()
                ? parsed.username.trim()
                : (typeof body?.newUsername === 'string' ? body.newUsername.trim() : '');
              const lifecycleState = mobileAgentLifecycle.getState();
              if (nextUsername && (nextUsername !== resolvedUsernameBefore || nextUsername !== lifecycleState.runningUsername)) {
                try {
                  await mobileAgentLifecycle.ensure(nextUsername);
                } catch (retargetError) {
                  console.error('[Node.js] Failed to retarget mobile agents after username change:', retargetError);
                }
              }
            }
          }
        }

        for (const [key, value] of Object.entries(corsHeaders)) {
          res.setHeader(key, value);
        }
        if (result.cookies && result.cookies.length > 0) {
          res.setHeader('Set-Cookie', result.cookies);
        }
        for (const [key, value] of Object.entries(result.headers || {})) {
          res.setHeader(key, value);
        }

        if (result.isStreaming && result.stream) {
          console.log('[API] Streaming response for:', pathname);
          res.writeHead(result.status);
          const iterator = result.stream[Symbol.asyncIterator]();
          const abortPromise = new Promise((resolve) => {
            if (abortController.signal.aborted) {
              resolve({ aborted: true });
              return;
            }
            abortController.signal.addEventListener('abort', () => resolve({ aborted: true }), { once: true });
          });

          try {
            let chunkCount = 0;
            while (!res.destroyed && !res.writableEnded && !abortController.signal.aborted) {
              const step = await Promise.race([iterator.next(), abortPromise]);
              if (step.aborted || step.done) {
                break;
              }
              if (res.destroyed || res.writableEnded || abortController.signal.aborted) {
                break;
              }
              chunkCount++;
              res.write(step.value);
            }
            console.log('[API] Stream complete, chunks:', chunkCount);
          } catch (streamError) {
            if (!abortController.signal.aborted) {
              console.error('[API] Stream error:', streamError);
            }
          } finally {
            try {
              await iterator.return?.();
            } catch {
              // Ignore iterator cleanup errors
            }
            if (!res.writableEnded && !res.destroyed) {
              res.end();
            }
          }
        } else if (result.binaryStream) {
          const binaryStream = result.binaryStream;
          res.writeHead(result.status);

          if (typeof binaryStream.getReader === 'function') {
            const reader = binaryStream.getReader();
            const onAbort = () => {
              void reader.cancel().catch(() => {});
              if (!res.destroyed && !res.writableEnded) {
                res.destroy();
              }
            };
            abortController.signal.addEventListener('abort', onAbort, { once: true });
            try {
              while (!res.destroyed && !res.writableEnded && !abortController.signal.aborted) {
                const { done, value } = await reader.read();
                if (done || res.destroyed || res.writableEnded || abortController.signal.aborted) {
                  break;
                }
                if (value && value.byteLength > 0) {
                  const chunk = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
                  if (!res.write(chunk)) {
                    await new Promise((resolve) => {
                      const onResume = () => {
                        res.removeListener('drain', onResume);
                        res.removeListener('close', onResume);
                        res.removeListener('error', onResume);
                        resolve();
                      };
                      res.once('drain', onResume);
                      res.once('close', onResume);
                      res.once('error', onResume);
                    });
                  }
                }
              }
            } catch (streamError) {
              if (!abortController.signal.aborted) {
                console.error('[API] Binary stream error:', streamError);
              }
              if (!res.destroyed) {
                res.destroy(streamError instanceof Error ? streamError : undefined);
              }
            } finally {
              abortController.signal.removeEventListener('abort', onAbort);
              await reader.cancel().catch(() => {});
              if (!res.writableEnded && !res.destroyed) {
                res.end();
              }
            }
          } else {
            await new Promise((resolve) => {
              let settled = false;
              const destroySource = () => {
                if (typeof binaryStream.on === 'function') {
                  binaryStream.on('error', () => {});
                }
                if (typeof binaryStream.destroy === 'function') {
                  try {
                    binaryStream.destroy();
                  } catch {
                    // Ignore stream destroy errors
                  }
                }
              };
              const cleanup = () => {
                if (settled) return;
                settled = true;
                abortController.signal.removeEventListener('abort', onAbort);
                res.removeListener('close', onClose);
                res.removeListener('finish', onFinish);
                res.removeListener('error', onResError);
                if (typeof binaryStream.removeListener === 'function') {
                  binaryStream.removeListener('error', onSourceError);
                }
                resolve();
              };
              const onAbort = () => {
                destroySource();
                if (!res.destroyed && !res.writableEnded) {
                  res.destroy();
                }
                cleanup();
              };
              const onClose = () => {
                if (!res.writableEnded) {
                  destroySource();
                }
                cleanup();
              };
              const onFinish = () => {
                cleanup();
              };
              const onResError = (err) => {
                if (!abortController.signal.aborted) {
                  console.error('[API] Binary response error:', err);
                }
                destroySource();
                cleanup();
              };
              const onSourceError = (err) => {
                if (!abortController.signal.aborted) {
                  console.error('[API] Binary stream error:', err);
                }
                destroySource();
                if (!res.destroyed) {
                  res.destroy(err instanceof Error ? err : undefined);
                }
                cleanup();
              };

              abortController.signal.addEventListener('abort', onAbort, { once: true });
              res.on('close', onClose);
              res.on('finish', onFinish);
              res.on('error', onResError);
              if (typeof binaryStream.on === 'function') {
                binaryStream.on('error', onSourceError);
              }

              if (abortController.signal.aborted || res.destroyed) {
                onAbort();
                return;
              }

              binaryStream.pipe(res);
            });
          }
        } else {
          res.writeHead(result.status);
          res.end(result.body);
        }
        return;
      }

      // Route: Static files (UI)
      const requestedFile = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
      const filePath = path.resolve(staticRoot, requestedFile);

      // Security: Prevent directory traversal
      if (filePath !== staticRoot && !filePath.startsWith(`${staticRoot}${path.sep}`)) {
        res.writeHead(403);
        res.end('Forbidden');
        return;
      }

      if (serveStaticFile(res, filePath)) {
        return;
      }

      // If file not found, serve index.html for SPA routing
      const indexPath = path.join(staticRoot, 'index.html');
      if (serveStaticFile(res, indexPath)) {
        return;
      }

      res.writeHead(404);
      res.end('Not Found');
    } catch (error) {
      const isTooLarge = error instanceof PayloadTooLargeError;
      const statusCode = isTooLarge ? 413 : 500;
      console.error('[HTTP] Request error:', error);
      if (!res.headersSent) {
        res.writeHead(statusCode, {
          'Content-Type': 'application/json',
          ...(isTooLarge ? { 'Connection': 'close' } : {}),
        });
        res.end(JSON.stringify({
          error: error instanceof Error ? error.message : 'Internal server error',
        }));
      } else if (!res.writableEnded && !res.destroyed) {
        res.end();
      }
    } finally {
      req.removeListener('aborted', onAborted);
      res.removeListener('close', onResponseClose);
    }
  };
}

function loadWifiBroadcastSetting(dataDir) {
  try {
    const configPath = path.join(dataDir, 'etc', 'network.json');
    if (fs.existsSync(configPath)) {
      const config = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
      const enabled = config.wifiBroadcastEnabled === true;
      console.log('[Node.js] WiFi broadcast mode:', enabled ? 'ENABLED' : 'disabled');
      return enabled;
    }
  } catch (e) {
    console.warn('[Node.js] Failed to load network config:', e.message);
  }
  return false;
}

function getLocalNetworkAddresses(port) {
  const interfaces = os.networkInterfaces();
  const addresses = [];

  for (const [name, netInterfaces] of Object.entries(interfaces)) {
    if (!netInterfaces) continue;
    for (const iface of netInterfaces) {
      if (iface.internal || iface.family !== 'IPv4') continue;
      addresses.push({
        interface: name,
        address: iface.address,
        url: `http://${iface.address}:${port}`,
      });
    }
  }

  return addresses;
}

function copyBundledConfigs(dataDir) {
  const bundledEtc = path.join(__dirname, 'etc');
  const dataEtc = path.join(dataDir, 'etc');

  if (!fs.existsSync(bundledEtc)) {
    throw new Error(`Bundled configuration is missing: ${bundledEtc}`);
  }

  const cognitiveGraphsDir = path.join(dataEtc, 'cognitive-graphs');
  const customGraphsDir = path.join(cognitiveGraphsDir, 'custom');
  fs.mkdirSync(cognitiveGraphsDir, { recursive: true });
  fs.mkdirSync(customGraphsDir, { recursive: true });

  // Copy cognitive graphs (always overwrite to get latest)
  const bundledGraphs = path.join(bundledEtc, 'cognitive-graphs');
  for (const file of fs.readdirSync(bundledGraphs)) {
    const src = path.join(bundledGraphs, file);
    if (fs.statSync(src).isFile() && file.endsWith('.json')) {
      fs.copyFileSync(src, path.join(cognitiveGraphsDir, file));
    }
  }

  const bundledCustom = path.join(bundledGraphs, 'custom');
  if (fs.existsSync(bundledCustom)) {
    for (const file of fs.readdirSync(bundledCustom)) {
      if (file.endsWith('.json')) {
        fs.copyFileSync(
          path.join(bundledCustom, file),
          path.join(customGraphsDir, file),
        );
      }
    }
  }

  // Copy essential config files (only if they don't exist to preserve user changes)
  const configFiles = ['models.json', 'agents.json', 'llm-backend.json'];
  for (const file of configFiles) {
    const src = path.join(bundledEtc, file);
    const dst = path.join(dataEtc, file);
    if (!fs.existsSync(src)) {
      throw new Error(`Bundled configuration file is missing: ${src}`);
    }
    if (!fs.existsSync(dst)) {
      fs.copyFileSync(src, dst);
    }
  }

  console.log('[Node.js] Config files initialized');
}

function initializeSystemDirs(dataDir) {
  const systemDirs = [
    path.join(dataDir, 'profiles'),
    path.join(dataDir, 'etc'),
    path.join(dataDir, 'logs', 'audit'),
    path.join(dataDir, 'logs', 'run'),
  ];

  for (const dir of systemDirs) {
    fs.mkdirSync(dir, { recursive: true });
  }
  console.log('[Node.js] System directories initialized');
}

function startMobileBackend() {
  const rn_bridge = require('rn-bridge');
  const dataDir = rn_bridge.app.datadir();

  console.log('[Node.js] Starting MetaHuman Mobile backend (React Native)');
  console.log('[Node.js] Node version:', process.version);
  console.log('[Node.js] Data directory:', dataDir);
  console.log('[Node.js] Has native fetch:', typeof fetch !== 'undefined');
  console.log('[Node.js] Has native AbortController:', typeof AbortController !== 'undefined');

  // Load .env file from bundled assets (contains version info)
  const bundledEnvPath = path.join(__dirname, '.env');
  if (fs.existsSync(bundledEnvPath)) {
    try {
      const envContent = fs.readFileSync(bundledEnvPath, 'utf-8');
      for (const line of envContent.split('\n')) {
        const trimmed = line.trim();
        if (trimmed && !trimmed.startsWith('#')) {
          const [key, ...valueParts] = trimmed.split('=');
          if (key && valueParts.length > 0) {
            process.env[key.trim()] = valueParts.join('=').trim();
          }
        }
      }
      console.log('[Node.js] Loaded bundled .env (APP_VERSION=' + process.env.APP_VERSION + ')');
    } catch (e) {
      console.warn('[Node.js] Failed to load .env:', e.message);
    }
  }

  const httpPort = Number(process.env.PORT) || DEFAULT_HTTP_PORT;
  const wifiBroadcastEnabled = loadWifiBroadcastSetting(dataDir);

  // Set up canonical runtime environment BEFORE loading the unified backend bundle
  // so @metahuman/core singletons initialize with mobile paths, coordinator URL,
  // and exposure boundary.
  process.env.METAHUMAN_MOBILE = 'true';
  process.env.METAHUMAN_DATA_DIR = dataDir;
  process.env.METAHUMAN_ROOT = dataDir;
  process.env.PORT = String(httpPort);
  process.env.MH_WORK_COORDINATOR_URL = `http://127.0.0.1:${httpPort}`;
  process.env.MH_EXPOSURE_MODE = wifiBroadcastEnabled ? 'shared' : 'local';

  initializeSystemDirs(dataDir);
  copyBundledConfigs(dataDir);

  // Load HTTP adapter, request boundary, router, and mobile agents from ONE unified
  // bundle so work-coordinator-ownership, sessions, queue, and encryption keyCache
  // share a single @metahuman/core module graph.
  const backend = require('./dist/http-adapter.js');
  const {
    handleHttpRequest,
    parseCookies,
    resolveUserFromCookie,
    isHostAllowed,
    isOriginAllowed,
    isMutatingMethod,
    initializeMobileAgents,
    stopMobileAgents,
  } = backend;

  if (
    typeof handleHttpRequest !== 'function'
    || typeof parseCookies !== 'function'
    || typeof resolveUserFromCookie !== 'function'
    || typeof isHostAllowed !== 'function'
    || typeof isOriginAllowed !== 'function'
    || typeof isMutatingMethod !== 'function'
    || typeof initializeMobileAgents !== 'function'
    || typeof stopMobileAgents !== 'function'
    || typeof createMobileAgentLifecycle !== 'function'
  ) {
    throw new Error('Mobile backend bundle is missing required HTTP, boundary, or agent exports');
  }

  const mobileAgentLifecycle = createMobileAgentLifecycle({
    initializeAgents: (username) => initializeMobileAgents(dataDir, username),
    stopAgents: () => stopMobileAgents(),
  });

  console.log('[Node.js] Unified mobile backend loaded');

  const staticDir = path.join(__dirname, 'www');
  if (fs.existsSync(staticDir)) {
    console.log('[Node.js] Static files directory:', staticDir);
    const files = fs.readdirSync(staticDir);
    console.log('[Node.js] Static files found:', files.length);
  } else {
    console.warn('[Node.js] Static directory not found:', staticDir);
  }

  const requestHandler = createMobileHttpHandler({
    port: httpPort,
    staticDir,
    handleHttpRequest,
    parseCookies,
    resolveUserFromCookie,
    isHostAllowed,
    isOriginAllowed,
    isMutatingMethod,
    mobileAgentLifecycle,
  });

  const httpServer = http.createServer(requestHandler);
  const bindAddress = wifiBroadcastEnabled ? '0.0.0.0' : '127.0.0.1';

  httpServer.listen(httpPort, bindAddress, () => {
    console.log(`[Node.js] HTTP server listening on http://${bindAddress}:${httpPort}`);
    console.log('[Node.js] Serving: Static UI + API routes (unified architecture)');

    if (wifiBroadcastEnabled) {
      const addresses = getLocalNetworkAddresses(httpPort);
      console.log('[Node.js] WiFi broadcast ENABLED - accessible on local network:');
      for (const addr of addresses) {
        console.log(`[Node.js]   ${addr.interface}: ${addr.url}`);
      }
    } else {
      console.log('[Node.js] WiFi broadcast disabled - local only');
    }

    rn_bridge.channel.send({
      type: 'http-ready',
      port: httpPort,
      wifiBroadcastEnabled,
      networkAddresses: wifiBroadcastEnabled ? getLocalNetworkAddresses(httpPort) : [],
    });
  });

  httpServer.on('error', (err) => {
    console.error('[Node.js] HTTP server error:', err);
    rn_bridge.channel.send({ type: 'error', error: err.message });
  });

  rn_bridge.app.on('pause', (pauseLock) => {
    console.log('[Node.js] App paused');
    mobileAgentLifecycle.stop({ retainUsername: true })
      .then(() => console.log('[Node.js] Agents paused'))
      .catch((error) => console.error('[Node.js] Failed to pause agents:', error))
      .finally(() => pauseLock.release());
  });

  rn_bridge.app.on('resume', () => {
    console.log('[Node.js] App resumed');
    mobileAgentLifecycle.resume()
      .then((state) => {
        if (state.runningUsername) {
          console.log('[Node.js] Agents resumed for:', state.runningUsername);
        }
      })
      .catch((error) => console.error('[Node.js] Failed to resume agents:', error));
  });

  rn_bridge.channel.send({
    type: 'ready',
    status: 'ok',
    dataDir,
    version: process.version,
    agentsAvailable: true,
    features: {
      nativeFetch: typeof fetch !== 'undefined',
      nativeAbortController: typeof AbortController !== 'undefined',
    },
  });

  console.log('[Node.js] Backend ready (React Native), waiting for requests...');
  console.log('[Node.js] Native APIs available: fetch, AbortController, fs/promises');
}

module.exports = {
  PayloadTooLargeError,
  createMobileHttpHandler,
  getCorsHeaders,
  parseMultipartBoundary,
  parseMultipartFormData,
  parseRequestBody,
  startMobileBackend,
};

function reportFatalStartupError(error) {
  const message = error instanceof Error ? error.message : String(error || 'Unknown startup error');
  console.error('[Node.js] Fatal startup error:', error);
  try {
    const rn_bridge = require('rn-bridge');
    if (rn_bridge?.channel && typeof rn_bridge.channel.send === 'function') {
      rn_bridge.channel.send({ type: 'error', error: message });
    }
  } catch (bridgeError) {
    console.error('[Node.js] Failed to report startup error over rn-bridge:', bridgeError);
  }
}

if (process.env.METAHUMAN_MOBILE_TEST_ONLY !== '1') {
  try {
    const startupResult = startMobileBackend();
    if (startupResult && typeof startupResult.catch === 'function') {
      startupResult.catch(reportFatalStartupError);
    }
  } catch (error) {
    reportFatalStartupError(error);
  }
}
