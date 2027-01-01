/**
 * User Profile Management
 *
 * Functions for initializing and managing user profile directories
 *
 * Profile Creation Strategy:
 * 1. Try to copy from profiles/_template/ (preferred - file-based templates)
 * 2. Fall back to hardcoded defaults if template directory doesn't exist
 */

import fs from 'fs-extra';
import path from 'path';
import { systemPaths, getProfilePaths } from '../storage/path-builder.js';
import { audit } from '../system/audit.js';
import { loadSleepConfigFile } from '../settings/sleep-config.js';
import { createDefaultPersona } from './profile-default-persona.js';
import { ensureProfileDirectories, createDefaultConfigs } from './profile-default-configs.js';

export {
  initializeGuestProfile,
  createMutantSuperIntelligence,
  copyPersonaToGuest,
} from './profile-guest.js';
export {
  deleteProfile,
  deleteProfileComplete,
} from './profile-deletion.js';

/** Path to the master profile template directory */
const TEMPLATE_DIR = path.join(systemPaths.profiles, '_template');

/**
 * Initialize profile directory structure for a new user
 *
 * Creates all necessary directories and default config files.
 * Prefers copying from profiles/_template/ if available.
 *
 * @param username - Username (used for profile directory name)
 */
export async function initializeProfile(username: string): Promise<void> {
  const profileRoot = getProfilePaths(username).root;

  audit({
    level: 'info',
    category: 'system',
    event: 'profile_initialization_started',
    details: { username, profileRoot },
    actor: 'system',
  });

  try {
    // Try template-based creation first (cleaner, file-based templates)
    if (await fs.pathExists(TEMPLATE_DIR)) {
      await initializeFromTemplate(profileRoot, username);
    } else {
      // Fall back to hardcoded defaults
      await ensureProfileDirectories(profileRoot);
      await createDefaultPersona(profileRoot, username);
      await createDefaultConfigs(profileRoot, username);
    }
    loadSleepConfigFile(path.join(profileRoot, 'etc', 'sleep.json'));

    audit({
      level: 'info',
      category: 'system',
      event: 'profile_initialized',
      details: { username, profileRoot, method: await fs.pathExists(TEMPLATE_DIR) ? 'template' : 'hardcoded' },
      actor: 'system',
    });
  } catch (error) {
    audit({
      level: 'error',
      category: 'system',
      event: 'profile_initialization_failed',
      details: { username, profileRoot, error: (error as Error).message },
      actor: 'system',
    });
    throw error;
  }
}

/**
 * Initialize profile by copying from the _template directory
 *
 * Copies all files and directories from profiles/_template/ to the new profile,
 * then replaces placeholder tokens in JSON files.
 *
 * @param profileRoot - Destination profile directory
 * @param username - Username for placeholder replacement
 */
async function initializeFromTemplate(profileRoot: string, username: string): Promise<void> {
  const now = new Date();
  const timestamp = now.toISOString();
  const dateStr = timestamp.split('T')[0];

  // Copy entire template directory
  await fs.copy(TEMPLATE_DIR, profileRoot, {
    overwrite: false, // Don't overwrite existing files
    filter: (src) => {
      // Documentation, machine logging policy and retired settings are not profile defaults.
      const relativePath = path.relative(TEMPLATE_DIR, src);
      return !src.endsWith('TEMPLATE.md')
        && relativePath !== path.join('etc', 'logging.json')
        && relativePath !== path.join('etc', 'boredom.json');
    },
  });

  // Replace placeholders in all JSON files
  await replacePlaceholdersRecursive(profileRoot, {
    '{{USERNAME}}': username,
    '{{TIMESTAMP}}': timestamp,
    '{{DATE}}': dateStr,
  });

  audit({
    level: 'info',
    category: 'system',
    event: 'profile_created_from_template',
    details: { username, templateDir: TEMPLATE_DIR, profileRoot },
    actor: 'system',
  });
}

/**
 * Recursively replace placeholder tokens in all JSON files
 */
async function replacePlaceholdersRecursive(
  dir: string,
  replacements: Record<string, string>
): Promise<void> {
  const entries = await fs.readdir(dir, { withFileTypes: true });

  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);

    if (entry.isDirectory()) {
      await replacePlaceholdersRecursive(fullPath, replacements);
    } else if (entry.isFile() && entry.name.endsWith('.json')) {
      try {
        let content = await fs.readFile(fullPath, 'utf-8');
        let modified = false;

        for (const [placeholder, value] of Object.entries(replacements)) {
          if (content.includes(placeholder)) {
            content = content.split(placeholder).join(value);
            modified = true;
          }
        }

        if (modified) {
          await fs.writeFile(fullPath, content, 'utf-8');
        }
      } catch {
        // Skip files that can't be read/written
      }
    }
  }
}

/**
 * Check if a profile exists for a user
 * Uses storage router to check the resolved location (respects external/encrypted storage)
 */
export function profileExists(username: string): boolean {
  try {
    const profilePaths = getProfilePaths(username);
    return fs.existsSync(profilePaths.root);
  } catch {
    // If storage router throws (e.g., external storage unavailable), check default location
    const defaultRoot = path.join(systemPaths.profiles, username);
    return fs.existsSync(defaultRoot);
  }
}
