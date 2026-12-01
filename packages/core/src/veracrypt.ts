/**
 * VeraCrypt Integration Module
 *
 * Provides cross-platform encrypted container support using VeraCrypt.
 * This offers an alternative to application-level encryption with:
 * - Industry-standard encryption (AES, Serpent, Twofish)
 * - Cross-platform support (Windows, macOS, Linux)
 * - Hidden volumes for plausible deniability
 * - Hardware-accelerated encryption
 *
 * Usage:
 * 1. User creates a VeraCrypt container on their external drive
 * 2. Container is mounted when accessing profile
 * 3. Profile data stored inside the mounted container
 * 4. Container unmounted when done
 */

import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

/**
 * VeraCrypt installation status
 */
export interface VeraCryptStatus {
  installed: boolean;
  version?: string;
  executable?: string;
  platform: NodeJS.Platform;
}

/**
 * VeraCrypt container info
 */
export interface VeraCryptContainer {
  path: string;
  size: number; // bytes
  sizeFormatted: string;
  mounted: boolean;
  mountPoint?: string;
  createdAt?: string;
}

/**
 * Container creation options
 */
export interface CreateContainerOptions {
  path: string;
  size: number; // bytes
  password: string;
  encryption?: 'AES' | 'AES-Twofish' | 'AES-Twofish-Serpent' | 'Serpent' | 'Twofish';
  hash?: 'SHA-512' | 'SHA-256' | 'Whirlpool' | 'Streebog';
  filesystem?: 'FAT' | 'exFAT' | 'NTFS' | 'Ext4';
}

/**
 * Mount options
 */
export interface MountOptions {
  containerPath: string;
  password: string;
  mountPoint?: string; // Auto-assigned if not provided
  readOnly?: boolean;
}

// Platform-specific VeraCrypt paths
const VERACRYPT_PATHS: Record<NodeJS.Platform, string[]> = {
  linux: [
    '/usr/bin/veracrypt',
    '/usr/local/bin/veracrypt',
    '/snap/bin/veracrypt',
  ],
  darwin: [
    '/Applications/VeraCrypt.app/Contents/MacOS/VeraCrypt',
    '/usr/local/bin/veracrypt',
  ],
  win32: [
    'C:\\Program Files\\VeraCrypt\\VeraCrypt.exe',
    'C:\\Program Files (x86)\\VeraCrypt\\VeraCrypt.exe',
  ],
  aix: [],
  android: [],
  freebsd: ['/usr/local/bin/veracrypt'],
  haiku: [],
  openbsd: ['/usr/local/bin/veracrypt'],
  sunos: [],
  cygwin: [],
  netbsd: [],
};

// Mount point base directories
const MOUNT_BASES: Record<NodeJS.Platform, string> = {
  linux: '/media/veracrypt',
  darwin: '/Volumes',
  win32: '', // Windows uses drive letters
  aix: '/mnt',
  android: '/mnt',
  freebsd: '/mnt',
  haiku: '/mnt',
  openbsd: '/mnt',
  sunos: '/mnt',
  cygwin: '/mnt',
  netbsd: '/mnt',
};

/**
 * Find VeraCrypt executable
 */
function findVeraCrypt(): string | null {
  const platform = os.platform();
  const paths = VERACRYPT_PATHS[platform] || [];

  for (const p of paths) {
    if (fs.existsSync(p)) {
      return p;
    }
  }

  // Try to find in PATH
  try {
    const which = platform === 'win32' ? 'where' : 'which';
    const result = execFileSync(which, ['veracrypt'], { encoding: 'utf8' }).trim();
    if (result && fs.existsSync(result.split('\n')[0])) {
      return result.split('\n')[0];
    }
  } catch {
    // Not found in PATH
  }

  return null;
}

/**
 * Get VeraCrypt version
 */
function getVeraCryptVersion(executable: string): string | undefined {
  try {
    const result = execFileSync(executable, ['--version'], {
      encoding: 'utf8',
      timeout: 5000,
    }).trim();
    // Parse version from output like "VeraCrypt 1.25.9"
    const match = result.match(/VeraCrypt\s+(\d+\.\d+\.?\d*)/i);
    return match?.[1];
  } catch {
    return undefined;
  }
}

/**
 * Check if VeraCrypt is installed
 */
export function checkVeraCrypt(): VeraCryptStatus {
  const executable = findVeraCrypt();
  const platform = os.platform();

  if (!executable) {
    return {
      installed: false,
      platform,
    };
  }

  return {
    installed: true,
    executable,
    version: getVeraCryptVersion(executable),
    platform,
  };
}

/**
 * Get installation instructions for the current platform
 */
export function getInstallInstructions(): string {
  const platform = os.platform();

  switch (platform) {
    case 'linux':
      return `Install VeraCrypt on Linux:

1. Download from: https://www.veracrypt.fr/en/Downloads.html
2. Or use your package manager:

   # Ubuntu/Debian:
   sudo add-apt-repository ppa:unit193/encryption
   sudo apt update
   sudo apt install veracrypt

   # Fedora:
   sudo dnf install veracrypt

   # Arch Linux:
   yay -S veracrypt`;

    case 'darwin':
      return `Install VeraCrypt on macOS:

1. Download from: https://www.veracrypt.fr/en/Downloads.html
2. Or use Homebrew:
   brew install --cask veracrypt

Note: You may need to allow the kernel extension in System Preferences > Security & Privacy`;

    case 'win32':
      return `Install VeraCrypt on Windows:

1. Download from: https://www.veracrypt.fr/en/Downloads.html
2. Run the installer and follow the prompts
3. Restart your computer if prompted`;

    default:
      return `Download VeraCrypt from: https://www.veracrypt.fr/en/Downloads.html`;
  }
}

/**
 * Parse `veracrypt --text --list` stdout into structured volume entries.
 *
 * Real VeraCrypt format on Linux/macOS:
 *   `<slot>: <containerPath> <virtualDevice> <mountPoint>`
 * where `<containerPath>` and `<mountPoint>` may contain spaces and there is no trailing size.
 */
export function parseVeraCryptListOutput(stdout: string): Array<{
  slot: number;
  containerPath: string;
  mountPoint: string;
  size: number;
}> {
  const volumes: Array<{
    slot: number;
    containerPath: string;
    mountPoint: string;
    size: number;
  }> = [];

  const lines = stdout.split('\n').map(line => line.trim()).filter(Boolean);
  for (const line of lines) {
    const slotMatch = line.match(/^(\d+):\s+(.+)$/);
    if (!slotMatch) continue;

    const slot = parseInt(slotMatch[1], 10);
    const rest = slotMatch[2].trim();

    // Unix format: <containerPath> <virtualDevice> <mountPoint>
    const unixMatch = rest.match(
      /^(.+?)\s+(\/dev\/(?:mapper\/veracrypt\S*|disk\S*|loop\S*))(?:\s+(.*))?$/
    );
    if (unixMatch) {
      const containerPath = unixMatch[1].trim();
      const rawMount = (unixMatch[3] || '').trim();
      const mountPoint = rawMount === '-' ? '' : rawMount;
      volumes.push({
        slot,
        containerPath,
        mountPoint,
        size: 0,
      });
      continue;
    }

    // Windows format: <containerPath> - <driveLetter>
    const winMatch = rest.match(/^(.+?)\s+-\s+([A-Za-z]:\\?.*)$/);
    if (winMatch) {
      volumes.push({
        slot,
        containerPath: winMatch[1].trim(),
        mountPoint: winMatch[2].trim(),
        size: 0,
      });
    }
  }

  return volumes;
}

/**
 * Create a new VeraCrypt container
 */
export async function createContainer(options: CreateContainerOptions): Promise<void> {
  const status = checkVeraCrypt();
  if (!status.installed || !status.executable) {
    throw new Error('VeraCrypt is not installed');
  }

  const {
    path: containerPath,
    size,
    password,
    encryption = 'AES',
    hash = 'SHA-512',
    filesystem = 'exFAT',
  } = options;

  if (!containerPath || containerPath.startsWith('-') || containerPath.includes('\0')) {
    throw new Error('Invalid VeraCrypt container path');
  }
  if (!Number.isInteger(size) || size <= 0) {
    throw new Error('Container size must be a positive integer (in bytes)');
  }

  // Ensure parent directory exists
  const parentDir = path.dirname(containerPath);
  if (!fs.existsSync(parentDir)) {
    fs.mkdirSync(parentDir, { recursive: true });
  }

  // Build VeraCrypt command (pass password via --stdin, never in argv)
  const args = [
    '--text',
    '--create', containerPath,
    '--size', size.toString(),
    '--stdin',
    '--encryption', encryption,
    '--hash', hash,
    '--filesystem', filesystem,
    '--volume-type', 'normal',
    '--pim', '0',
    '--keyfiles', '',
    ...(process.platform !== 'win32' ? ['--random-source', '/dev/urandom'] : []),
    '--non-interactive',
  ];

  return new Promise((resolve, reject) => {
    const proc = spawn(status.executable!, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';

    proc.stdout?.on('data', (data) => {
      stdout += data.toString();
    });

    proc.stderr?.on('data', (data) => {
      stderr += data.toString();
    });

    proc.stdin?.on('error', () => {});

    proc.on('close', (code) => {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`VeraCrypt container creation failed: ${stderr || stdout}`));
      }
    });

    proc.on('error', (err) => {
      reject(new Error(`Failed to run VeraCrypt: ${err.message}`));
    });

    proc.stdin?.write(password + '\n');
    proc.stdin?.end();
  });
}

/**
 * Mount a VeraCrypt container
 */
export async function mountContainer(options: MountOptions): Promise<string> {
  const status = checkVeraCrypt();
  if (!status.installed || !status.executable) {
    throw new Error('VeraCrypt is not installed');
  }

  const { containerPath, password, readOnly = false } = options;
  let { mountPoint } = options;

  if (!containerPath || containerPath.startsWith('-') || containerPath.includes('\0')) {
    throw new Error('Invalid VeraCrypt container path');
  }

  if (mountPoint !== undefined && (mountPoint.startsWith('-') || mountPoint.includes('\0'))) {
    throw new Error('Invalid mount point');
  }

  let createdMountDir = false;

  // Generate mount point if not provided
  if (!mountPoint) {
    const platform = os.platform();
    const base = MOUNT_BASES[platform] || '/mnt';

    if (platform === 'win32') {
      // Windows: find available drive letter
      const usedLetters = new Set(
        execFileSync('wmic', ['logicaldisk', 'get', 'caption'], { encoding: 'utf8' })
          .split('\n')
          .map(line => line.trim().charAt(0).toUpperCase())
          .filter(letter => /^[A-Z]$/.test(letter))
      );

      for (let i = 25; i >= 0; i--) { // Z to A
        const letter = String.fromCharCode(65 + i);
        if (!usedLetters.has(letter)) {
          mountPoint = `${letter}:`;
          break;
        }
      }

      if (!mountPoint) {
        throw new Error('No available drive letters');
      }
    } else {
      // Unix: create mount point directory
      const containerName = path.basename(containerPath, path.extname(containerPath));
      mountPoint = path.join(base, `metahuman-${containerName}-${Date.now()}`);

      if (!fs.existsSync(mountPoint)) {
        fs.mkdirSync(mountPoint, { recursive: true });
        createdMountDir = true;
      }
    }
  }

  if (mountPoint.startsWith('-') || mountPoint.includes('\0')) {
    if (createdMountDir) {
      try { fs.rmdirSync(mountPoint); } catch {}
    }
    throw new Error('Invalid mount point');
  }

  // Build mount command (pass password via --stdin, never in argv)
  const args = [
    '--text',
    '--mount', containerPath,
    '--stdin',
    '--pim', '0',
    '--keyfiles', '',
    '--protect-hidden', 'no',
    '--non-interactive',
  ];

  if (readOnly) {
    args.push('--read-only');
  }

  if (os.platform() === 'win32') {
    args.push('--drive', mountPoint);
  } else {
    args.push('--', mountPoint);
  }

  const cleanupCreatedMountDir = () => {
    if (createdMountDir && mountPoint) {
      try {
        fs.rmdirSync(mountPoint);
      } catch {
        // Ignore cleanup errors
      }
    }
  };

  return new Promise((resolve, reject) => {
    const proc = spawn(status.executable!, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';

    proc.stdout?.on('data', (data) => {
      stdout += data.toString();
    });

    proc.stderr?.on('data', (data) => {
      stderr += data.toString();
    });

    proc.stdin?.on('error', () => {});

    proc.on('close', (code) => {
      if (code === 0) {
        resolve(mountPoint!);
      } else {
        cleanupCreatedMountDir();
        reject(new Error(`Failed to mount container: ${stderr || stdout}`));
      }
    });

    proc.on('error', (err) => {
      cleanupCreatedMountDir();
      reject(new Error(`Failed to run VeraCrypt: ${err.message}`));
    });

    proc.stdin?.write(password + '\n');
    proc.stdin?.end();
  });
}

/**
 * Unmount a VeraCrypt container
 */
export async function unmountContainer(mountPointOrPath: string): Promise<void> {
  const status = checkVeraCrypt();
  if (!status.installed || !status.executable) {
    throw new Error('VeraCrypt is not installed');
  }

  if (!mountPointOrPath || mountPointOrPath.startsWith('-') || mountPointOrPath.includes('\0')) {
    throw new Error('Invalid VeraCrypt mount point or container path');
  }

  const args = [
    '--text',
    '--dismount', mountPointOrPath,
    '--non-interactive',
  ];

  return new Promise((resolve, reject) => {
    const proc = spawn(status.executable!, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';

    proc.stdout?.on('data', (data) => {
      stdout += data.toString();
    });

    proc.stderr?.on('data', (data) => {
      stderr += data.toString();
    });

    proc.stdin?.on('error', () => {});

    proc.on('close', (code) => {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`Failed to unmount container: ${stderr || stdout}`));
      }
    });

    proc.on('error', (err) => {
      reject(new Error(`Failed to run VeraCrypt: ${err.message}`));
    });

    proc.stdin?.end();
  });
}

/**
 * List mounted VeraCrypt volumes
 */
export async function listMountedVolumes(): Promise<Array<{
  slot: number;
  containerPath: string;
  mountPoint: string;
  size: number;
}>> {
  const status = checkVeraCrypt();
  if (!status.installed || !status.executable) {
    return [];
  }

  return new Promise((resolve) => {
    const args = ['--text', '--list', '--non-interactive'];

    const proc = spawn(status.executable!, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let stdout = '';

    proc.stdout?.on('data', (data) => {
      stdout += data.toString();
    });

    proc.stderr?.on('data', () => {
      // Drain stderr to prevent buffer stall
    });

    proc.stdin?.on('error', () => {});

    proc.on('close', () => {
      const volumes = parseVeraCryptListOutput(stdout).map((vol) => {
        let size = vol.size;
        if (size === 0 && vol.containerPath) {
          try {
            size = fs.statSync(vol.containerPath).size;
          } catch {
            size = 0;
          }
        }
        return { ...vol, size };
      });
      resolve(volumes);
    });

    proc.on('error', () => {
      resolve([]);
    });

    proc.stdin?.end();
  });
}

/**
 * Check if a specific container is mounted
 */
export async function isContainerMounted(containerPath: string): Promise<{
  mounted: boolean;
  mountPoint?: string;
}> {
  const volumes = await listMountedVolumes();
  const normalizedPath = path.normalize(containerPath);

  for (const vol of volumes) {
    if (path.normalize(vol.containerPath) === normalizedPath) {
      return {
        mounted: true,
        mountPoint: vol.mountPoint,
      };
    }
  }

  return { mounted: false };
}

/**
 * Get container info
 */
export function getContainerInfo(containerPath: string): VeraCryptContainer | null {
  if (!fs.existsSync(containerPath)) {
    return null;
  }

  const stats = fs.statSync(containerPath);

  return {
    path: containerPath,
    size: stats.size,
    sizeFormatted: formatBytes(stats.size),
    mounted: false, // Will be updated by caller
    createdAt: stats.birthtime.toISOString(),
  };
}

/**
 * Format bytes to human readable string
 */
function formatBytes(bytes: number): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unitIndex = 0;

  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex++;
  }

  return `${value.toFixed(1)} ${units[unitIndex]}`;
}

/**
 * Recommended container sizes
 */
export const RECOMMENDED_SIZES = {
  small: {
    bytes: 2 * 1024 * 1024 * 1024, // 2 GB
    label: '2 GB',
    description: 'Basic profile',
  },
  medium: {
    bytes: 50 * 1024 * 1024 * 1024, // 50 GB
    label: '50 GB',
    description: 'Standard profile with voice data',
  },
  large: {
    bytes: 100 * 1024 * 1024 * 1024, // 100 GB
    label: '100 GB',
    description: 'Large profile with LLM adapters',
  },
  xlarge: {
    bytes: 200 * 1024 * 1024 * 1024, // 200 GB
    label: '200 GB',
    description: 'Full profile with multiple LLMs',
  },
  custom: {
    bytes: 0,
    label: 'Custom',
    description: 'Specify your own size',
  },
};

/**
 * VeraCrypt container file extension
 */
export const CONTAINER_EXTENSION = '.vc';

/**
 * Create a MetaHuman-ready VeraCrypt container
 * Sets up the container with proper structure for profile storage
 */
export async function createMetaHumanContainer(
  drivePath: string,
  username: string,
  password: string,
  sizeBytes: number,
  onProgress?: (message: string) => void
): Promise<{ containerPath: string; mountPoint: string }> {
  if (
    !username ||
    typeof username !== 'string' ||
    username.includes('/') ||
    username.includes('\\') ||
    username.includes('..') ||
    username.includes('\0') ||
    username === '.' ||
    username.startsWith('-')
  ) {
    throw new Error(`Invalid username for VeraCrypt container: ${String(username)}`);
  }

  onProgress?.('Checking VeraCrypt installation...');
  const status = checkVeraCrypt();
  if (!status.installed) {
    throw new Error('VeraCrypt is not installed. ' + getInstallInstructions());
  }

  // Create container path
  const containerPath = path.join(drivePath, `metahuman-${username}${CONTAINER_EXTENSION}`);
  if (fs.existsSync(containerPath)) {
    throw new Error(`VeraCrypt container already exists: ${containerPath}`);
  }

  let created = false;
  let mountPoint: string | null = null;

  try {
    onProgress?.('Creating encrypted container...');
    created = true;
    await createContainer({
      path: containerPath,
      size: sizeBytes,
      password,
      encryption: 'AES',
      hash: 'SHA-512',
      filesystem: os.platform() === 'win32' ? 'NTFS' : 'exFAT',
    });

    onProgress?.('Mounting container...');
    mountPoint = await mountContainer({
      containerPath,
      password,
    });

    onProgress?.('Creating profile directory structure...');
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

    // Create marker file to identify as MetaHuman container
    const markerPath = path.join(mountPoint, '.metahuman-profile');
    fs.writeFileSync(markerPath, JSON.stringify({
      version: 1,
      username,
      createdAt: new Date().toISOString(),
      encryption: 'veracrypt',
    }, null, 2));

    onProgress?.('Container ready!');

    return { containerPath, mountPoint };
  } catch (err) {
    if (mountPoint) {
      try {
        await unmountContainer(mountPoint);
      } catch {
        // Best-effort cleanup
      }
    }
    if (created && fs.existsSync(containerPath)) {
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
 * Check if a mount point contains a MetaHuman VeraCrypt profile
 */
export function isMetaHumanContainer(mountPoint: string): boolean {
  const info = getContainerProfileInfo(mountPoint);
  return info?.encryption === 'veracrypt';
}

/**
 * Get MetaHuman profile info from container
 */
export function getContainerProfileInfo(mountPoint: string): {
  username?: string;
  createdAt?: string;
  encryption: string;
} | null {
  const markerPath = path.join(mountPoint, '.metahuman-profile');
  if (!fs.existsSync(markerPath)) {
    return null;
  }

  try {
    return JSON.parse(fs.readFileSync(markerPath, 'utf8'));
  } catch {
    return null;
  }
}
