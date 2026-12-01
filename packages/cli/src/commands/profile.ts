/**
 * Profile Management Commands
 *
 * Commands for managing user profile storage location
 * - mh profile path              - Show current profile path
 * - mh profile path set <path>   - Set new profile location (triggers migration)
 * - mh profile path reset        - Reset to default location
 * - mh profile devices           - List available storage devices
 * - mh profile validate <path>   - Validate a path
 * - mh profile migrate status    - Show migration status
 */

import path from 'node:path';
import {
  getProfilePaths,
  getProfilePathsWithStatus,
  getDefaultProfilePath,
  getProfileStorageConfig,
  getUserByUsername,
  getUserContext,
  listUsers,
  getEncryptionStatus,
  isProfileEncrypted,
  isProfileUnlocked,
  type SafeUser,
} from '@metahuman/core';
import { validateProfilePath } from '@metahuman/core/path-security';
import {
  detectStorageDevices,
  formatBytes,
  getStorageInfo,
} from '@metahuman/core/external-storage';
import {
  migrateProfile,
  resetProfileToDefault,
  estimateMigrationDuration,
  findOverlappingProfileOwner,
  type MigrationResult,
} from '@metahuman/core/profile-migration';

function resolveUsername(username?: string): string {
  if (username?.trim()) return username.trim();
  const contextUsername = getUserContext()?.username;
  if (contextUsername) return contextUsername;

  const nonGuestUsers = listUsers().filter(user => user.role !== 'guest');
  if (nonGuestUsers.length === 1) return nonGuestUsers[0].username;
  if (nonGuestUsers.length > 1) {
    throw new Error(
      'Multiple users exist. Specify a user explicitly with --user <username>.'
    );
  }
  throw new Error(
    'No non-guest user found. Specify a user explicitly with --user <username>.'
  );
}

function requireNonGuestUser(username: string, actionDescription: string): SafeUser {
  const userRecord = getUserByUsername(username);
  if (!userRecord) {
    console.error(`❌ User '${username}' not found`);
    process.exit(1);
  }
  if (userRecord.role === 'guest') {
    console.error(`❌ Guest accounts cannot ${actionDescription}`);
    process.exit(1);
  }
  return userRecord;
}

/**
 * Show current profile path
 */
async function profilePath(username?: string): Promise<void> {
  const user = resolveUsername(username);
  const userRecord = requireNonGuestUser(user, 'access profile path configuration');
  const defaultPath = getDefaultProfilePath(user);
  const storageConfig = getProfileStorageConfig(user);
  const encStatus = await getEncryptionStatus(userRecord.id);

  let profilePaths: ReturnType<typeof getProfilePaths> | null = null;
  let resolution: ReturnType<typeof getProfilePathsWithStatus>['resolution'] | null = null;
  let lockedError: string | undefined;

  try {
    const resolved = getProfilePathsWithStatus(user);
    profilePaths = resolved.paths;
    resolution = resolved.resolution;
  } catch (error) {
    const configuredEncType = storageConfig?.encryption?.type;
    if (configuredEncType === 'luks' || configuredEncType === 'veracrypt') {
      lockedError = encStatus.error || (error as Error).message;
    } else {
      throw error;
    }
  }

  const currentRoot = profilePaths?.root || storageConfig?.path || defaultPath;
  const usingCustom = currentRoot !== defaultPath;
  const storageType = resolution?.storageType || storageConfig?.type || 'encrypted';

  // Determine encryption type matching handleGetProfilePath
  let encryptionType: 'none' | 'aes256' | 'luks' | 'veracrypt' = 'none';
  const configuredType = storageConfig?.encryption?.type;
  if (configuredType === 'luks' || configuredType === 'veracrypt' || configuredType === 'aes256') {
    encryptionType = configuredType;
  } else if (profilePaths && isProfileEncrypted(profilePaths.root)) {
    encryptionType = 'aes256';
  }

  let encryptionDisplay = 'none';
  if (encryptionType === 'aes256') {
    const unlocked = profilePaths ? isProfileUnlocked(profilePaths.root) : false;
    encryptionDisplay = `aes256 (${unlocked ? 'unlocked' : 'locked'})`;
  } else if (encryptionType === 'luks' || encryptionType === 'veracrypt') {
    encryptionDisplay = `${encryptionType} (${encStatus.unlocked && !lockedError ? 'unlocked' : 'locked'})`;
  }

  const storageInfo = profilePaths ? getStorageInfo(profilePaths.root) : null;

  console.log('\nProfile Storage Configuration\n');
  console.log(`  Username:       ${user}`);
  console.log(`  Current Path:   ${currentRoot}`);
  console.log(`  Default Path:   ${defaultPath}`);
  console.log(`  Using Custom:   ${usingCustom ? 'Yes' : 'No'}`);
  console.log(`  Storage Type:   ${storageType}`);
  console.log(`  Encryption:     ${encryptionDisplay}`);

  if (lockedError) {
    console.log(`  ⚠️  Locked:      ${lockedError}`);
  } else if (encryptionType !== 'none' && encStatus.error) {
    console.log(`  ⚠️  Encryption:  ${encStatus.error}`);
  }

  if (resolution?.usingFallback) {
    console.log(`  ⚠️  Fallback:    ${resolution.fallbackReason}`);
  }

  if (storageInfo) {
    console.log('');
    console.log('  Storage Info:');
    console.log(`    Device ID:    ${storageInfo.id}`);
    console.log(`    Type:         ${storageInfo.type}`);
    console.log(`    Label:        ${storageInfo.label || 'N/A'}`);
    console.log(`    Filesystem:   ${storageInfo.fsType || 'N/A'}`);
    console.log(`    Free Space:   ${formatBytes(storageInfo.freeSpace)}`);
    console.log(`    Total Space:  ${formatBytes(storageInfo.totalSpace)}`);
    console.log(`    Writable:     ${storageInfo.writable ? 'Yes' : 'No'}`);
  }

  console.log('');
  console.log('Commands:');
  console.log('  mh profile path set <path>   Set new profile location');
  console.log('  mh profile path reset        Reset to default location');
  console.log('  mh profile devices           List available storage devices');
  console.log('  mh profile validate <path>   Validate a path');
  console.log('');
}

/**
 * Print only the canonical voice configuration path for scripts.
 *
 * Keep this machine-readable surface on the existing profile command so shell
 * launchers do not duplicate external/encrypted profile resolution.
 */
function printVoiceConfigPath(username?: string): never {
  const user = resolveUsername(username);

  try {
    console.log(getProfilePaths(user).voiceConfig);
    process.exit(0);
  } catch (error) {
    console.error(`Failed to resolve voice configuration for '${user}': ${(error as Error).message}`);
    process.exit(1);
  }
}

/**
 * Set new profile path (with migration)
 */
async function profilePathSet(
  newPath: string,
  username?: string,
  options: { keepSource?: boolean } = {}
): Promise<void> {
  const user = resolveUsername(username);
  const userRecord = requireNonGuestUser(user, 'migrate profile paths');
  const { keepSource = true } = options;

  // Detect locked encrypted source profiles upfront before attempting migration
  const storageConfig = getProfileStorageConfig(user);
  const configuredEncType = storageConfig?.encryption?.type;
  if (configuredEncType === 'luks' || configuredEncType === 'veracrypt') {
    const encStatus = await getEncryptionStatus(userRecord.id);
    if (!encStatus.unlocked) {
      console.error(`❌ Source profile is encrypted (${configuredEncType}) and currently locked.`);
      console.error(
        `   Unlock the profile before migrating.${encStatus.error ? ` (${encStatus.error})` : ''}`
      );
      process.exit(1);
    }
  }

  const currentPaths = getProfilePaths(user);
  if (configuredEncType === 'aes256' || isProfileEncrypted(currentPaths.root)) {
    if (!isProfileUnlocked(currentPaths.root)) {
      console.error('❌ Source profile is encrypted (aes256) and currently locked.');
      console.error(
        '   Unlock the profile before migrating (CLI cannot migrate a locked AES-256 profile; unlock and migrate via the web UI).'
      );
      process.exit(1);
    }
  }

  console.log('\nProfile Migration\n');
  console.log(`  Username:     ${user}`);
  console.log(`  Destination:  ${newPath}`);
  console.log(`  Keep Source:  ${keepSource ? 'Yes' : 'No'}`);
  console.log('');

  // Validate the new path (allow non-existent paths, matching migrateProfile and HTTP API)
  console.log('Validating destination...');
  const validation = validateProfilePath(newPath, { checkExists: false });
  const validationErrors = [...validation.errors];

  if (validation.valid) {
    const conflictingUser = findOverlappingProfileOwner(validation.resolvedPath, user);
    if (conflictingUser) {
      validationErrors.push('Destination path overlaps with storage owned by another account');
    }
  }

  if (!validation.valid || validationErrors.length > 0) {
    console.error('\n❌ Path validation failed:');
    for (const error of validationErrors) {
      console.error(`   - ${error}`);
    }
    process.exit(1);
  }

  if (validation.warnings.length > 0) {
    console.log('\n⚠️  Warnings:');
    for (const warning of validation.warnings) {
      console.log(`   - ${warning}`);
    }
  }

  console.log('✓ Path validated\n');

  // Estimate migration
  try {
    const estimate = await estimateMigrationDuration(currentPaths.root);
    console.log(`Estimated migration:`);
    console.log(`  Files:    ${estimate.files}`);
    console.log(`  Size:     ${formatBytes(estimate.bytes)}`);
    console.log(`  Duration: ~${estimate.estimatedSeconds}s`);
    console.log('');
  } catch {
    // Estimation failed, continue anyway
  }

  // Run migration with progress output and inspect both yielded progress and final return value
  console.log('Starting migration...\n');

  const generator = migrateProfile(
    userRecord.id,
    user,
    validation.resolvedPath,
    { keepSource, validateIntegrity: true }
  );

  let failedStepError: string | undefined;
  let migrationResult: MigrationResult | undefined;

  while (true) {
    const next = await generator.next();
    if (next.done) {
      migrationResult = next.value;
      break;
    }

    const progress = next.value;
    const statusIcon =
      progress.status === 'completed' ? '✓' :
      progress.status === 'failed' ? '✗' :
      progress.status === 'skipped' ? '○' :
      '→';

    let line = `  ${statusIcon} ${progress.message}`;

    if (progress.progress !== undefined) {
      line += ` (${progress.progress}%)`;
    }

    console.log(line);

    if (progress.error) {
      console.error(`    Error: ${progress.error}`);
    }

    if (progress.status === 'failed') {
      failedStepError = progress.error || progress.message;
    }
  }

  if (!migrationResult?.success || failedStepError) {
    const errorMessage = migrationResult?.error || failedStepError || 'Profile migration failed';
    console.error(`\n❌ Migration failed: ${errorMessage}\n`);
    process.exit(1);
  }

  console.log('\n✓ Migration complete!\n');
  console.log(`Profile is now stored at: ${migrationResult.destinationPath}`);
  console.log('');
}

/**
 * Reset profile to default location
 */
async function profilePathReset(username?: string): Promise<void> {
  const user = resolveUsername(username);
  const userRecord = requireNonGuestUser(user, 'reset profile paths');

  const defaultPath = getDefaultProfilePath(user);

  console.log('\nResetting Profile Location\n');
  console.log(`  Username:       ${user}`);
  console.log(`  Default Path:   ${defaultPath}`);
  console.log('');

  await resetProfileToDefault(userRecord.id, user);

  console.log('✓ Profile reset to default location\n');
  console.log('Note: Files at the custom location were NOT deleted.');
  console.log('You may need to manually copy files back or remove them.');
  console.log('');
}

/**
 * List available storage devices
 */
async function profileDevices(username?: string): Promise<void> {
  console.log('\nAvailable Storage Devices\n');

  const devices = await detectStorageDevices();

  if (devices.length === 0) {
    console.log('No writable storage devices found.');
    console.log('');
    return;
  }

  let suggestedProfile = '<username>';
  try {
    suggestedProfile = resolveUsername(username);
  } catch {}

  for (const device of devices) {
    const typeIcon =
      device.type === 'usb' ? '🔌' :
      device.type === 'network' ? '🌐' :
      device.type === 'encrypted' ? '🔒' :
      '💾';

    console.log(`${typeIcon} ${device.label || device.path}`);
    console.log(`   Path:       ${device.path}`);
    console.log(`   Type:       ${device.type}`);
    console.log(`   Filesystem: ${device.fsType || 'N/A'}`);
    console.log(`   Free Space: ${formatBytes(device.freeSpace)}`);
    console.log(`   Writable:   ${device.writable ? 'Yes' : 'No'}`);
    console.log(`   Suggested:  ${device.path}/metahuman-profiles/${suggestedProfile}`);
    console.log('');
  }

  console.log(`Found ${devices.length} device(s)`);
  console.log('');
  console.log('To use a device, run:');
  console.log('  mh profile path set <suggested-path>');
  console.log('');
}

/**
 * Validate a path for profile storage
 */
async function profileValidate(testPath: string, username?: string): Promise<void> {
  const ctx = getUserContext();
  if (ctx?.role === 'guest') {
    console.error('❌ Guest accounts cannot validate profile paths');
    process.exit(1);
  }
  if (username?.trim()) {
    requireNonGuestUser(username.trim(), 'validate profile paths');
  }

  console.log('\nPath Validation\n');
  console.log(`  Path: ${testPath}`);
  console.log('');

  const validation = validateProfilePath(testPath, { checkExists: false });
  const errors = [...validation.errors];
  let valid = validation.valid;

  let currentUsername = '';
  try {
    currentUsername = resolveUsername(username);
  } catch {
    // No unique user context: check overlap against all accounts
  }

  if (path.isAbsolute(validation.resolvedPath)) {
    const conflictingUser = findOverlappingProfileOwner(validation.resolvedPath, currentUsername);
    if (conflictingUser) {
      valid = false;
      errors.push('Path overlaps with storage owned by another account');
    }
  }

  if (valid) {
    console.log('✓ Path is valid for profile storage\n');
  } else {
    console.error('❌ Path is NOT valid\n');
    console.error('Errors:');
    for (const error of errors) {
      console.error(`  - ${error}`);
    }
  }

  if (validation.warnings.length > 0) {
    console.log('\nWarnings:');
    for (const warning of validation.warnings) {
      console.log(`  - ${warning}`);
    }
  }

  console.log(`\nResolved Path: ${validation.resolvedPath}`);

  // Show storage info if available
  if (valid) {
    const storageInfo = getStorageInfo(validation.resolvedPath);
    if (storageInfo) {
      console.log('\nStorage Info:');
      console.log(`  Type:       ${storageInfo.type}`);
      console.log(`  Free Space: ${formatBytes(storageInfo.freeSpace)}`);
      console.log(`  Writable:   ${storageInfo.writable ? 'Yes' : 'No'}`);
    }
  }

  console.log('');

  if (!valid) {
    process.exit(1);
  }
}

/**
 * Main profile command handler
 */
export async function profileCommand(args: string[], explicitUsername?: string): Promise<void> {
  const subcommand = args[0] || 'path';
  const rest = args.slice(1);

  switch (subcommand) {
    case 'path':
      await handlePathCommand(rest, explicitUsername);
      break;

    case 'devices':
      await profileDevices(explicitUsername);
      break;

    case 'validate':
      if (!rest[0]) {
        console.error('Usage: mh profile validate <path>');
        process.exit(1);
      }
      await profileValidate(rest[0], explicitUsername);
      break;

    case 'migrate':
      await handleMigrateCommand(rest, explicitUsername);
      break;

    case 'help':
    case '--help':
    case '-h':
      showHelp();
      break;

    default:
      console.error(`Unknown profile subcommand: ${subcommand}`);
      showHelp();
      process.exit(1);
  }
}

async function handleMigrateCommand(args: string[], explicitUsername?: string): Promise<void> {
  if (args[0] === 'status' && args.length === 1) {
    await profilePath(explicitUsername);
    return;
  }
  console.error('Usage: mh profile migrate status');
  process.exit(1);
}

async function handlePathCommand(args: string[], explicitUsername?: string): Promise<void> {
  const subsubcommand = args[0];

  switch (subsubcommand) {
    case undefined:
      await profilePath(explicitUsername);
      break;

    case '--voice-config':
      printVoiceConfigPath(args[1] || explicitUsername);
      break;

    case 'set': {
      const targetPath = args[1];
      if (!targetPath || targetPath.startsWith('-')) {
        console.error('Usage: mh profile path set <path> [--delete-source]');
        process.exit(1);
      }
      await profilePathSet(targetPath, explicitUsername, { keepSource: !args.includes('--delete-source') });
      break;
    }

    case 'reset':
      await profilePathReset(explicitUsername);
      break;

    default:
      console.error(`Unknown profile path subcommand: ${subsubcommand}`);
      console.error('Usage: mh profile path [set <path> [--delete-source] | reset | --voice-config]');
      process.exit(1);
  }
}

function showHelp(): void {
  console.log(`
Profile Management Commands

Usage: mh profile <command> [options]

Commands:
  path                    Show current profile path configuration
  path --voice-config     Print the resolved voice.json path for scripts
  path set <path>         Set new profile location (triggers migration)
  path reset              Reset to default location
  devices                 List available storage devices
  validate <path>         Validate a path for profile storage
  migrate status          Show migration status

Options:
  --delete-source         Delete source files after migration (use with 'path set')

Examples:
  mh profile path
  mh profile path --voice-config
  mh profile path set /media/usb-drive/metahuman/<username>
  mh profile path reset
  mh profile devices
  mh profile validate /mnt/external/profiles
`);
}
