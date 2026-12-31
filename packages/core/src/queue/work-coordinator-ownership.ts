/** Process-local ownership and service-token authentication for the work coordinator. */

import fs from 'node:fs';
import path from 'node:path';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { systemPaths } from '../storage/path-builder.js';
import { beginAuthenticatedRuntime } from '../auth/sessions.js';

const TOKEN_FILE = path.join(systemPaths.logs, 'run', 'queue', 'service-token');
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
let owner = false;
let ownerToken = '';

function readToken(): string {
  try {
    const stat = fs.lstatSync(TOKEN_FILE);
    if (stat.isSymbolicLink() || !stat.isFile()) return '';
    return fs.readFileSync(TOKEN_FILE, 'utf8').trim();
  } catch {
    return '';
  }
}

export function claimWorkCoordinatorOwnership(): void {
  if (owner) return;
  const dir = path.dirname(TOKEN_FILE);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const dirStat = fs.lstatSync(dir);
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw new Error(`Work coordinator runtime directory is invalid: ${dir}`);
  }
  if ((dirStat.mode & 0o777) !== 0o700) {
    fs.chmodSync(dir, 0o700);
  }
  try {
    const existingStat = fs.lstatSync(TOKEN_FILE);
    if (existingStat.isSymbolicLink() || !existingStat.isFile()) {
      throw new Error(`Work coordinator service token path is invalid: ${TOKEN_FILE}`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const freshToken = randomBytes(32).toString('hex');
  const tempFile = `${TOKEN_FILE}.${process.pid}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tempFile, `${freshToken}\n`, { mode: 0o600, flag: 'wx' });
    fs.chmodSync(tempFile, 0o600);
    fs.renameSync(tempFile, TOKEN_FILE);
  } catch (error) {
    try { fs.rmSync(tempFile, { force: true }); } catch {}
    throw error;
  }
  ownerToken = freshToken;
  beginAuthenticatedRuntime();
  owner = true;
}

export function isWorkCoordinatorOwner(): boolean {
  return owner;
}

export function authorizeWorkSubmission(authorization?: string): boolean {
  if (!owner || !ownerToken) return false;
  const supplied = authorization?.startsWith('Bearer ') ? authorization.slice(7).trim() : '';
  const expectedBytes = Buffer.from(ownerToken);
  const suppliedBytes = Buffer.from(supplied);
  return expectedBytes.length === suppliedBytes.length && timingSafeEqual(expectedBytes, suppliedBytes);
}

export function getWorkCoordinatorToken(): string {
  return readToken();
}

export function getWorkCoordinatorUrl(): string {
  const configured = process.env.MH_WORK_COORDINATOR_URL?.trim();
  if (configured) {
    let parsed: URL;
    try {
      parsed = new URL(configured);
    } catch {
      throw new Error(`Invalid MH_WORK_COORDINATOR_URL: ${configured}`);
    }
    if (
      parsed.protocol !== 'http:'
      || !LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())
      || parsed.username !== ''
      || parsed.password !== ''
      || (parsed.pathname !== '' && parsed.pathname !== '/')
      || parsed.search !== ''
      || parsed.hash !== ''
    ) {
      throw new Error('MH_WORK_COORDINATOR_URL must be an http:// loopback origin (127.0.0.1, localhost, or [::1])');
    }
    return parsed.origin;
  }
  const rawPort = process.env.PORT?.trim() || '4321';
  if (!/^[1-9]\d{0,4}$/.test(rawPort)) {
    throw new Error(`Invalid work coordinator PORT: ${rawPort}`);
  }
  const port = Number(rawPort);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid work coordinator PORT: ${rawPort}`);
  }
  return `http://127.0.0.1:${port}`;
}
