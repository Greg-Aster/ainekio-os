/**
 * LUKS (Linux Unified Key Setup) Volume Encryption
 *
 * Native Linux disk encryption using dm-crypt kernel module.
 * Provides transparent filesystem-level encryption - files are
 * stored plaintext on the mounted volume.
 *
 * Benefits over per-file encryption:
 * - Faster I/O (encryption at block level)
 * - No file extension changes
 * - Filesystem metadata also encrypted
 * - Native Linux integration
 *
 * Requirements:
 * - cryptsetup package (sudo apt install cryptsetup)
 * - Polkit setup (run: sudo ./scripts/setup-encryption.sh) OR sudo access
 *
 * Privilege Escalation:
 * - Prefers polkit (pkexec) with metahuman-luks-helper script
 * - Falls back to sudo if polkit not configured
 */

import { execFileSync, spawn, spawnSync } from 'child_process';
import crypto from 'node:crypto';
import fs from 'fs';
import path from 'path';
import { audit } from '../system/audit.js';
import { getMountForDevice } from '../storage/external-storage.js';

/**
 * Path to the polkit helper script
 */
const LUKS_HELPER_PATH = '/usr/local/bin/metahuman-luks-helper';

const MAPPER_NAME_REGEX = /^metahuman-[a-zA-Z0-9_-]+$/;
const OWNER_UID_GID_REGEX = /^[0-9]+:[0-9]+$/;

/**
 * Validate LUKS mapper name to prevent argument or path injection.
 */
export function assertValidMapperName(mapperName: string): void {
  if (typeof mapperName !== 'string' || !MAPPER_NAME_REGEX.test(mapperName)) {
    throw new Error(`Invalid LUKS mapper name: ${String(mapperName)}`);
  }
}

function assertValidVolumePath(volumePath: string): void {
  if (
    typeof volumePath !== 'string' ||
    volumePath.length === 0 ||
    volumePath.includes('\0') ||
    volumePath.startsWith('-')
  ) {
    throw new Error(`Invalid LUKS volume path: ${String(volumePath)}`);
  }
}

function assertValidPathArg(targetPath: string, label: string): void {
  if (
    typeof targetPath !== 'string' ||
    targetPath.length === 0 ||
    targetPath.includes('\0') ||
    targetPath.startsWith('-')
  ) {
    throw new Error(`Invalid LUKS ${label}: ${String(targetPath)}`);
  }
}

/**
 * Check if polkit helper is installed
 */
export function isPolkitConfigured(): boolean {
  return fs.existsSync(LUKS_HELPER_PATH);
}

/**
 * Run a privileged LUKS command
 * Uses pkexec with helper if available, falls back to sudo
 */
async function runPrivileged(
  action: string,
  args: string[],
  password?: string
): Promise<{ success: boolean; stdout: string; stderr: string }> {
  const usePolkit = isPolkitConfigured();
  let sudoArgs: string[] | null = null;
  if (!usePolkit) {
    sudoArgs = getSudoArgsForAction(action, args);
  }

  return new Promise((resolve) => {
    let proc;

    if (usePolkit) {
      // Use pkexec with our helper script
      proc = spawn('pkexec', [LUKS_HELPER_PATH, action, ...args], {
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } else {
      // Fall back to sudo with direct command
      proc = spawn('sudo', sudoArgs!, {
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    }

    let stdout = '';
    let stderr = '';

    proc.stdout.on('data', (data) => {
      stdout += data.toString();
    });

    proc.stderr.on('data', (data) => {
      stderr += data.toString();
    });

    // Prevent uncaught EPIPE if child exits before stdin write finishes
    proc.stdin.on('error', () => {});

    proc.on('close', (code) => {
      resolve({
        success: code === 0,
        stdout: stdout.trim(),
        stderr: stderr.trim(),
      });
    });

    proc.on('error', (err) => {
      resolve({
        success: false,
        stdout: '',
        stderr: err.message,
      });
    });

    // Send password to stdin if provided
    if (password !== undefined) {
      proc.stdin.write(password + '\n');
    }
    proc.stdin.end();
  });
}

/**
 * Run a privileged LUKS command synchronously (for info queries)
 * Uses pkexec with helper if available, falls back to sudo
 */
function runPrivilegedSync(
  action: string,
  args: string[]
): { success: boolean; stdout: string; stderr: string } {
  const usePolkit = isPolkitConfigured();

  try {
    let result;
    if (usePolkit) {
      result = spawnSync('pkexec', [LUKS_HELPER_PATH, action, ...args], {
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } else {
      const sudoArgs = getSudoArgsForAction(action, args);
      result = spawnSync('sudo', sudoArgs, {
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    }

    return {
      success: result.status === 0,
      stdout: result.stdout?.toString().trim() || '',
      stderr: result.stderr?.toString().trim() || '',
    };
  } catch (err) {
    return {
      success: false,
      stdout: '',
      stderr: (err as Error).message,
    };
  }
}

/**
 * Convert helper action to sudo args (fallback mode)
 */
function getSudoArgsForAction(action: string, args: string[]): string[] {
  switch (action) {
    case 'open':
      assertValidVolumePath(args[0]);
      assertValidMapperName(args[1]);
      return ['cryptsetup', 'luksOpen', '--', args[0], args[1]];
    case 'close':
      assertValidMapperName(args[0]);
      return ['cryptsetup', 'luksClose', '--', args[0]];
    case 'mount':
      assertValidMapperName(args[0]);
      assertValidPathArg(args[1], 'mount point');
      return ['mount', '-o', 'nosuid,nodev', '--', `/dev/mapper/${args[0]}`, args[1]];
    case 'unmount':
      assertValidPathArg(args[0], 'mount point');
      return ['umount', '--', args[0]];
    case 'format':
      assertValidVolumePath(args[0]);
      return [
        'cryptsetup', 'luksFormat',
        '--type', 'luks2',
        '--cipher', 'aes-xts-plain64',
        '--key-size', '512',
        '--hash', 'sha256',
        '--iter-time', '2000',
        '--batch-mode',
        '--',
        args[0],
      ];
    case 'mkfs':
      assertValidMapperName(args[0]);
      return ['mkfs.ext4', '-L', 'metahuman', '--', `/dev/mapper/${args[0]}`];
    case 'uuid':
      assertValidVolumePath(args[0]);
      return ['cryptsetup', 'luksUUID', '--', args[0]];
    case 'dump':
      assertValidVolumePath(args[0]);
      return ['cryptsetup', 'luksDump', '--', args[0]];
    case 'chown':
      assertValidPathArg(args[0], 'mount point');
      if (typeof args[1] !== 'string' || !OWNER_UID_GID_REGEX.test(args[1])) {
        throw new Error(`Invalid owner format: ${String(args[1])}`);
      }
      return ['chown', '-h', '--', args[1], args[0]];
    default:
      throw new Error(`Unknown action: ${action}`);
  }
}

export interface LuksResult {
  success: boolean;
  error?: string;
  mountPoint?: string;
}

export interface LuksStatus {
  installed: boolean;
  version?: string;
}

export interface LuksVolumeInfo {
  volumePath: string;
  mapperName: string;
  mounted: boolean;
  mountPoint?: string;
  uuid?: string;
  cipher?: string;
  keySize?: number;
}

/**
 * Parse cipher and key size from `cryptsetup luksDump` output (LUKS1 and LUKS2).
 */
export function parseLuksDump(output: string): { cipher?: string; keySize?: number } {
  const luks1Cipher = output.match(/Cipher name:\s+(.+)/);
  const luks2Cipher = output.match(/^\s*cipher:\s+(.+)$/im);
  const cipher = (luks1Cipher?.[1] ?? luks2Cipher?.[1])?.trim();

  const luks1KeySize = output.match(/MK bits:\s+(\d+)/);
  const luks2KeySize = output.match(/^\s*Key:\s+(\d+)\s+bits\b/im);
  const keySizeRaw = luks1KeySize?.[1] ?? luks2KeySize?.[1];
  const keySize = keySizeRaw ? parseInt(keySizeRaw, 10) : undefined;

  return { cipher, keySize };
}

/**
 * Inspect sysfs to find the backing file for a loop-backed device-mapper LUKS target.
 */
function getMapperBackingFile(mapperName: string): string | null {
  try {
    const dmRealPath = fs.realpathSync(`/dev/mapper/${mapperName}`);
    const dmName = path.basename(dmRealPath);
    const slavesDir = `/sys/block/${dmName}/slaves`;
    if (!fs.existsSync(slavesDir)) return null;
    const slaves = fs.readdirSync(slavesDir);
    for (const slave of slaves) {
      const backingPath = `/sys/block/${slave}/loop/backing_file`;
      if (fs.existsSync(backingPath)) {
        const backing = fs.readFileSync(backingPath, 'utf-8').trim();
        if (backing) return backing;
      }
    }
  } catch {
    // Non-loop device or restricted sysfs
  }
  return null;
}

/**
 * Verify a LUKS passphrase against a volume without opening a new mapping.
 */
async function testLuksPassphrase(
  volumePath: string,
  password: string
): Promise<{ success: boolean; stderr: string }> {
  return new Promise((resolve) => {
    const proc = spawn('cryptsetup', ['open', '--test-passphrase', '--', volumePath], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let stderr = '';
    proc.stdout.on('data', () => {});
    proc.stderr.on('data', (data) => {
      stderr += data.toString();
    });
    proc.stdin.on('error', () => {});

    proc.on('close', (code) => {
      resolve({ success: code === 0, stderr: stderr.trim() });
    });

    proc.on('error', (err) => {
      resolve({ success: false, stderr: err.message });
    });

    proc.stdin.write(password + '\n');
    proc.stdin.end();
  });
}

/**
 * Check if LUKS tools (cryptsetup) are available
 */
export function checkLuks(): LuksStatus {
  try {
    const version = execFileSync('cryptsetup', ['--version'], { encoding: 'utf-8' }).trim();
    const match = version.match(/cryptsetup\s+(\d+\.\d+\.?\d*)/i);
    return {
      installed: true,
      version: match?.[1],
    };
  } catch {
    return { installed: false };
  }
}

/**
 * Check if a LUKS volume is currently open (mapped)
 */
export function isLuksOpen(mapperName: string): boolean {
  assertValidMapperName(mapperName);
  const mapperPath = `/dev/mapper/${mapperName}`;
  return fs.existsSync(mapperPath);
}

/**
 * Check if a LUKS device is mounted
 */
export function isLuksMounted(mapperName: string): boolean {
  if (!MAPPER_NAME_REGEX.test(mapperName)) return false;
  return getMountForDevice(`/dev/mapper/${mapperName}`) !== null;
}

/**
 * Get mount point for a LUKS volume
 */
export function getLuksMountPoint(mapperName: string): string | null {
  if (!MAPPER_NAME_REGEX.test(mapperName)) return null;
  return getMountForDevice(`/dev/mapper/${mapperName}`)?.mountPoint || null;
}

/**
 * Get UUID of a LUKS container
 */
export function getLuksUUID(volumePath: string): string | null {
  assertValidVolumePath(volumePath);
  const result = runPrivilegedSync('uuid', [volumePath]);
  return result.success ? result.stdout || null : null;
}

/**
 * Get detailed info about a LUKS volume
 */
export function getLuksInfo(volumePath: string, mapperName: string): LuksVolumeInfo {
  assertValidVolumePath(volumePath);
  assertValidMapperName(mapperName);
  const mounted = isLuksMounted(mapperName);

  let cipher: string | undefined;
  let keySize: number | undefined;

  const dumpResult = runPrivilegedSync('dump', [volumePath]);
  if (dumpResult.success) {
    const parsed = parseLuksDump(dumpResult.stdout);
    cipher = parsed.cipher;
    keySize = parsed.keySize;
  }

  return {
    volumePath,
    mapperName,
    mounted,
    mountPoint: mounted ? getLuksMountPoint(mapperName) || undefined : undefined,
    uuid: getLuksUUID(volumePath) || undefined,
    cipher,
    keySize,
  };
}

/**
 * Open (decrypt) a LUKS volume without mounting
 */
export async function openLuks(
  volumePath: string,
  mapperName: string,
  password: string
): Promise<LuksResult> {
  assertValidVolumePath(volumePath);
  assertValidMapperName(mapperName);

  const status = checkLuks();
  if (!status.installed) {
    return { success: false, error: 'cryptsetup not installed. Install with: sudo apt install cryptsetup' };
  }

  if (!fs.existsSync(volumePath)) {
    return { success: false, error: `Volume not found: ${volumePath}` };
  }

  if (isLuksOpen(mapperName)) {
    // If mapper is open but not mounted (orphaned mapping), close it and reopen with password verification
    if (!isLuksMounted(mapperName)) {
      const closeResult = await closeLuks(mapperName);
      if (!closeResult.success) {
        return {
          success: false,
          error: closeResult.error || 'Failed to close stale LUKS mapping before reopening',
        };
      }
    } else {
      // Mapper is already open and mounted: verify backing file (when inspectable) AND passphrase!
      const backingFile = getMapperBackingFile(mapperName);
      if (backingFile) {
        let resolvedVolume = path.resolve(volumePath);
        let resolvedBacking = path.resolve(backingFile);
        try {
          resolvedVolume = fs.realpathSync(volumePath);
        } catch {
          // Fall back to path.resolve
        }
        try {
          resolvedBacking = fs.realpathSync(backingFile);
        } catch {
          // Fall back to path.resolve
        }
        if (resolvedBacking !== resolvedVolume) {
          return {
            success: false,
            error: `LUKS mapper ${mapperName} is already mapped to a different volume`,
          };
        }
      }

      const verifyResult = await testLuksPassphrase(volumePath, password);
      if (!verifyResult.success) {
        const verifyErr = verifyResult.stderr;
        if (verifyErr.includes('not a valid LUKS')) {
          return { success: false, error: 'Not a valid LUKS volume' };
        }
        return { success: false, error: 'Incorrect password' };
      }
      return { success: true };
    }
  }

  const result = await runPrivileged('open', [volumePath, mapperName], password);

  if (result.success) {
    audit({
      level: 'info',
      category: 'security',
      event: 'luks_volume_opened',
      details: { volumePath, mapperName },
      actor: 'system',
    });
    return { success: true };
  }

  const errorMsg = result.stderr;

  if (errorMsg.includes('No key available') || errorMsg.includes('wrong')) {
    return { success: false, error: 'Incorrect password' };
  }
  if (errorMsg.includes('not a valid LUKS')) {
    return { success: false, error: 'Not a valid LUKS volume' };
  }

  return { success: false, error: errorMsg || 'Failed to open LUKS volume' };
}

/**
 * Close a LUKS volume (remove mapping)
 */
export async function closeLuks(mapperName: string): Promise<LuksResult> {
  assertValidMapperName(mapperName);

  if (!isLuksOpen(mapperName)) {
    return { success: true }; // Already closed
  }

  // Check if mounted first
  if (isLuksMounted(mapperName)) {
    const mountPoint = getLuksMountPoint(mapperName);
    return {
      success: false,
      error: `Volume is still mounted at ${mountPoint}. Unmount first.`
    };
  }

  const result = await runPrivileged('close', [mapperName]);

  if (result.success) {
    audit({
      level: 'info',
      category: 'security',
      event: 'luks_volume_closed',
      details: { mapperName },
      actor: 'system',
    });
    return { success: true };
  }

  return { success: false, error: result.stderr || 'Failed to close LUKS volume' };
}

/**
 * Mount an opened LUKS volume
 */
export async function mountLuks(
  mapperName: string,
  mountPoint: string
): Promise<LuksResult> {
  assertValidMapperName(mapperName);
  assertValidPathArg(mountPoint, 'mount point');

  if (!isLuksOpen(mapperName)) {
    return { success: false, error: 'LUKS volume not opened. Call openLuks first.' };
  }

  if (isLuksMounted(mapperName)) {
    const existingMount = getLuksMountPoint(mapperName);
    if (existingMount === mountPoint) {
      return { success: true, mountPoint };
    }
    return { success: false, error: `Already mounted at ${existingMount}` };
  }

  // Mount point creation is handled by helper script or we create it here
  if (!fs.existsSync(mountPoint)) {
    try {
      fs.mkdirSync(mountPoint, { recursive: true });
    } catch {
      // If we can't create it, the privileged helper will do it
    }
  }

  const result = await runPrivileged('mount', [mapperName, mountPoint]);

  if (result.success) {
    audit({
      level: 'info',
      category: 'security',
      event: 'luks_volume_mounted',
      details: { mapperName, mountPoint },
      actor: 'system',
    });
    return { success: true, mountPoint };
  }

  return { success: false, error: result.stderr || 'Failed to mount LUKS volume' };
}

/**
 * Unmount a LUKS volume
 */
export async function unmountLuks(mapperName: string): Promise<LuksResult> {
  assertValidMapperName(mapperName);

  if (!isLuksMounted(mapperName)) {
    return { success: true }; // Already unmounted
  }

  const mountPoint = getLuksMountPoint(mapperName);
  if (!mountPoint) {
    return { success: false, error: 'Could not determine mount point' };
  }

  const result = await runPrivileged('unmount', [mountPoint]);

  if (result.success) {
    audit({
      level: 'info',
      category: 'security',
      event: 'luks_volume_unmounted',
      details: { mapperName, mountPoint },
      actor: 'system',
    });
    return { success: true };
  }

  const errorMsg = result.stderr;
  if (errorMsg.includes('target is busy')) {
    return { success: false, error: 'Volume is busy. Close all files and applications using it first.' };
  }
  return { success: false, error: errorMsg || 'Failed to unmount LUKS volume' };
}

/**
 * Open and mount a LUKS volume in one operation
 */
export async function openAndMountLuks(
  volumePath: string,
  mapperName: string,
  mountPoint: string,
  password: string
): Promise<LuksResult> {
  // Open the volume
  const openResult = await openLuks(volumePath, mapperName, password);
  if (!openResult.success) {
    return openResult;
  }

  // Mount it
  const mountResult = await mountLuks(mapperName, mountPoint);
  if (!mountResult.success) {
    // Try to close if mount failed
    await closeLuks(mapperName);
    return mountResult;
  }

  return { success: true, mountPoint };
}

/**
 * Unmount and close a LUKS volume in one operation
 */
export async function unmountAndCloseLuks(mapperName: string): Promise<LuksResult> {
  // Unmount first
  const unmountResult = await unmountLuks(mapperName);
  if (!unmountResult.success) {
    return unmountResult;
  }

  // Close the volume
  return await closeLuks(mapperName);
}

/**
 * Create a new LUKS encrypted container file
 *
 * @param filePath - Path for the new container file
 * @param sizeMB - Size in megabytes
 * @param password - Encryption password
 */
export async function createLuksContainer(
  filePath: string,
  sizeMB: number,
  password: string,
  onProgress?: (message: string) => void
): Promise<LuksResult> {
  if (!Number.isInteger(sizeMB) || sizeMB <= 0 || !Number.isSafeInteger(sizeMB * 1024 * 1024)) {
    return { success: false, error: 'Container size must be a positive integer (in MB)' };
  }

  try {
    assertValidVolumePath(filePath);
  } catch (err) {
    return { success: false, error: (err as Error).message };
  }

  const status = checkLuks();
  if (!status.installed) {
    return { success: false, error: 'cryptsetup not installed' };
  }

  if (fs.existsSync(filePath)) {
    return { success: false, error: 'File already exists' };
  }

  let createdFile = false;
  try {
    onProgress?.('Creating sparse file...');

    // Create sparse file directly via Node fs APIs (no shell invocation)
    const fh = await fs.promises.open(filePath, 'wx', 0o600);
    createdFile = true;
    try {
      await fh.truncate(sizeMB * 1024 * 1024);
    } finally {
      await fh.close();
    }

    onProgress?.('Formatting as LUKS2...');

    // Format as LUKS2 using privileged helper
    const formatResult = await runPrivileged('format', [filePath], password);
    if (!formatResult.success) {
      throw new Error(formatResult.stderr || 'Failed to format LUKS container');
    }

    onProgress?.('Creating filesystem...');

    // Temporarily open to create filesystem
    const tempMapper = `metahuman-setup-${crypto.randomBytes(6).toString('hex')}`;

    const openResult = await openLuks(filePath, tempMapper, password);
    if (!openResult.success) {
      throw new Error(openResult.error || 'Failed to open LUKS container');
    }

    try {
      const mkfsResult = await runPrivileged('mkfs', [tempMapper]);
      if (!mkfsResult.success) {
        throw new Error(mkfsResult.stderr || 'Failed to create filesystem');
      }
    } finally {
      await closeLuks(tempMapper);
    }

    audit({
      level: 'info',
      category: 'security',
      event: 'luks_container_created',
      details: { filePath, sizeMB },
      actor: 'system',
    });

    onProgress?.('Container ready!');
    return { success: true };
  } catch (err) {
    // Clean up on failure only if we created the file
    if (createdFile && fs.existsSync(filePath)) {
      try {
        fs.unlinkSync(filePath);
      } catch {
        // Ignore cleanup errors
      }
    }
    return { success: false, error: (err as Error).message };
  }
}

/**
 * Create a MetaHuman-ready LUKS container with profile structure
 *
 * @param drivePath - Directory to store the .luks container file
 * @param username - Username for the profile
 * @param password - Encryption password
 * @param sizeMB - Container size in megabytes
 * @param options - Optional configuration
 * @param options.mountPoint - Custom mount point (default: /media/metahuman/<username>)
 * @param options.onProgress - Progress callback
 */
export async function createMetaHumanLuksContainer(
  drivePath: string,
  username: string,
  password: string,
  sizeMB: number,
  onProgressOrOptions?: ((message: string) => void) | {
    mountPoint?: string;
    onProgress?: (message: string) => void;
  }
): Promise<{ containerPath: string; mountPoint: string }> {
  // Handle both old signature (onProgress callback) and new signature (options object)
  const options = typeof onProgressOrOptions === 'function'
    ? { onProgress: onProgressOrOptions }
    : onProgressOrOptions || {};

  const mapperName = `metahuman-${username}`;
  assertValidMapperName(mapperName);

  const containerPath = path.join(drivePath, `metahuman-${username}.luks`);
  const mountPoint = options.mountPoint || path.join('/media/metahuman', username);
  assertValidPathArg(mountPoint, 'mount point');

  // Create the container
  const createResult = await createLuksContainer(containerPath, sizeMB, password, options.onProgress);
  if (!createResult.success) {
    throw new Error(createResult.error);
  }

  let mounted = false;
  try {
    options.onProgress?.('Opening container...');

    // Open and mount
    const mountResult = await openAndMountLuks(containerPath, mapperName, mountPoint, password);
    if (!mountResult.success) {
      throw new Error(mountResult.error);
    }
    mounted = true;

    // Ensure the unprivileged Node user owns the new ext4 root before writing profile directories
    if (typeof process.getuid === 'function' && typeof process.getgid === 'function') {
      const chownResult = await runPrivileged('chown', [mountPoint, `${process.getuid()}:${process.getgid()}`]);
      if (!chownResult.success) {
        throw new Error(chownResult.stderr || 'Failed to set ownership on LUKS mount point');
      }
    }

    options.onProgress?.('Creating profile structure...');

    // Create standard MetaHuman profile directories
    const dirs = [
      'persona',
      'memory/episodic',
      'memory/semantic',
      'memory/tasks/active',
      'memory/tasks/completed',
      'memory/inbox',
      'memory/index',
      'logs/audit',
      'etc',
      'out',
    ];

    for (const dir of dirs) {
      const fullPath = path.join(mountPoint, dir);
      if (!fs.existsSync(fullPath)) {
        fs.mkdirSync(fullPath, { recursive: true });
      }
    }

    // Create marker file
    const markerPath = path.join(mountPoint, '.metahuman-profile');
    fs.writeFileSync(markerPath, JSON.stringify({
      version: 1,
      username,
      createdAt: new Date().toISOString(),
      encryption: 'luks',
      containerPath,
      mapperName,
    }, null, 2));

    options.onProgress?.('Container ready!');

    return { containerPath, mountPoint };
  } catch (err) {
    if (mounted) {
      try {
        await unmountAndCloseLuks(mapperName);
      } catch {
        // Best-effort cleanup
      }
    }
    if (fs.existsSync(containerPath)) {
      try {
        fs.unlinkSync(containerPath);
      } catch {
        // Best-effort cleanup
      }
    }
    throw err;
  }
}

/**
 * LUKS container file extension
 */
export const LUKS_EXTENSION = '.luks';

/**
 * Check if a mount point contains a MetaHuman profile
 */
export function isMetaHumanLuksContainer(mountPoint: string): boolean {
  const markerPath = path.join(mountPoint, '.metahuman-profile');
  if (!fs.existsSync(markerPath)) {
    return false;
  }

  try {
    const info = JSON.parse(fs.readFileSync(markerPath, 'utf-8'));
    return info.encryption === 'luks';
  } catch {
    return false;
  }
}
