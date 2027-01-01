/**
 * Guest Profile & Merged Persona Management
 *
 * Initializes the anonymous guest profile, copies public personas to guest,
 * and creates the merged Mutant Super Intelligence persona.
 */

import fs from 'fs-extra';
import path from 'path';
import { systemPaths, getProfilePaths } from '../storage/path-builder.js';
import { audit } from '../system/audit.js';
import { readFileSync as storageReadFileSync, listFiles as storageListFiles } from '../storage/storage-client.js';

/**
 * Initialize guest profile
 *
 * Creates a dedicated guest profile at profiles/guest/ with minimal structure.
 * This profile is used by all anonymous users and is locked to emulation mode.
 */
export async function initializeGuestProfile(): Promise<void> {
  const guestRoot = path.join(systemPaths.profiles, 'guest');

  // If guest profile already exists, don't reinitialize
  if (fs.existsSync(guestRoot)) {
    return;
  }

  audit({
    level: 'info',
    category: 'system',
    event: 'guest_profile_initialization_started',
    details: { guestRoot },
    actor: 'system',
  });

  try {
    // Create minimal directory structure (no tasks, no inbox)
    const dirs = [
      path.join(guestRoot, 'memory', 'episodic'),
      path.join(guestRoot, 'persona'),
      path.join(guestRoot, 'etc'),
      path.join(guestRoot, 'logs', 'audit'),
    ];

    for (const dir of dirs) {
      await fs.ensureDir(dir);
    }

    // Create default guest persona (will be overwritten when profile is selected)
    const guestPersona = {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      version: '1.0.0',
      lastUpdated: new Date().toISOString(),
      identity: {
        name: 'Guest',
        role: 'Temporary guest profile',
        purpose: 'Explore public profiles in read-only mode',
      },
      personality: {
        communicationStyle: {
          tone: ['helpful', 'informative'],
          verbosity: 'balanced',
        },
      },
      values: { core: [] },
      goals: { shortTerm: [], midTerm: [], longTerm: [] },
    };

    await fs.writeJson(path.join(guestRoot, 'persona', 'core.json'), guestPersona, { spaces: 2 });

    // Lock cognitive mode to emulation
    const cognitiveMode = {
      currentMode: 'emulation' as const,
      lastChanged: new Date().toISOString(),
      locked: true, // Prevent mode changes
      history: [{ mode: 'emulation' as const, changedAt: new Date().toISOString(), actor: 'system' }],
    };

    await fs.writeJson(path.join(guestRoot, 'persona', 'cognitive-mode.json'), cognitiveMode, { spaces: 2 });

    // Create empty facets config
    const facets = {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      version: '0.1.0',
      lastUpdated: new Date().toISOString(),
      activeFacet: 'default',
      facets: { default: { name: 'Default', enabled: true, personaFile: 'core.json' } },
    };

    await fs.writeJson(path.join(guestRoot, 'persona', 'facets.json'), facets, { spaces: 2 });

    // Create minimal decision-rules.json
    const decisionRules = {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      version: '1.0.0',
      lastUpdated: new Date().toISOString(),
      autonomyLevel: 'observe',
      approvalRequired: [],
      autoApproved: [],
    };

    await fs.writeJson(path.join(guestRoot, 'persona', 'decision-rules.json'), decisionRules, { spaces: 2 });

    // Copy ALL per-user config files from system root
    // These configs affect personality/behavior and should be per-user
    const configFilesToCopy = [
      'models.json',
      'training.json',
      'trust-coupling.json',
      'sleep.json',
      'voice.json',
      'agents.json',
    ];

    for (const configFile of configFilesToCopy) {
      const systemConfig = path.join(systemPaths.etc, configFile);
      const guestConfig = path.join(guestRoot, 'etc', configFile);

      if (await fs.pathExists(systemConfig)) {
        await fs.copy(systemConfig, guestConfig);
      }
    }

    audit({
      level: 'info',
      category: 'system',
      event: 'guest_profile_initialized',
      details: { guestRoot },
      actor: 'system',
    });
  } catch (error) {
    audit({
      level: 'error',
      category: 'system',
      event: 'guest_profile_initialization_failed',
      details: { guestRoot, error: (error as Error).message },
      actor: 'system',
    });
    throw error;
  }
}

/**
 * Create the special Mutant Super Intelligence merged persona
 *
 * Merges characteristics from multiple public profiles into a unique persona
 * with enhanced capabilities and combined knowledge.
 *
 * @param profileUsernames - Array of profile usernames to merge
 */
export async function createMutantSuperIntelligence(profileUsernames: string[]): Promise<void> {
  const guestRoot = path.join(systemPaths.profiles, 'guest');

  // Ensure guest profile exists
  await initializeGuestProfile();

  try {
    // Load all public personas through storageClient (respects external & AES-256 encrypted storage)
    const personas: any[] = [];
    for (const username of profileUsernames) {
      try {
        const read = storageReadFileSync({
          username,
          category: 'config',
          subcategory: 'persona',
          relativePath: 'core.json',
          encoding: 'utf8',
        });
        if (read.success && typeof read.data === 'string') {
          personas.push({ username, persona: JSON.parse(read.data) });
        }
      } catch (error) {
        console.warn(`[profile] Could not access profile for ${username}: ${(error as Error).message}`);
      }
    }

    if (personas.length === 0) {
      throw new Error('No valid personas found to merge');
    }

    // Collect traits, values, and goals without corrupting object schemas
    const allTones = new Set<string>();
    const valuesByKey = new Map<string, unknown>();
    const goalsByTier = {
      shortTerm: new Map<string, unknown>(),
      midTerm: new Map<string, unknown>(),
      longTerm: new Map<string, unknown>(),
    };

    const addUniqueItem = (bucket: Map<string, unknown>, item: unknown) => {
      if (item === null || item === undefined) return;
      const key = typeof item === 'string'
        ? `s:${item}`
        : typeof item === 'object' && 'value' in (item as Record<string, unknown>)
          ? `v:${String((item as Record<string, unknown>).value)}`
          : typeof item === 'object' && 'goal' in (item as Record<string, unknown>)
            ? `g:${String((item as Record<string, unknown>).goal)}`
            : `j:${JSON.stringify(item)}`;
      if (!bucket.has(key)) bucket.set(key, item);
    };

    for (const { persona } of personas) {
      if (Array.isArray(persona.personality?.communicationStyle?.tone)) {
        for (const tone of persona.personality.communicationStyle.tone) {
          if (typeof tone === 'string') allTones.add(tone);
        }
      }

      if (Array.isArray(persona.values?.core)) {
        for (const value of persona.values.core) addUniqueItem(valuesByKey, value);
      }

      if (persona.goals) {
        for (const tier of ['shortTerm', 'midTerm', 'longTerm'] as const) {
          if (Array.isArray(persona.goals[tier])) {
            for (const goal of persona.goals[tier]) addUniqueItem(goalsByTier[tier], goal);
          }
        }
      }
    }

    const longTermItems = Array.from(goalsByTier.longTerm.values());
    const usesObjectGoals = longTermItems.some(item => typeof item === 'object' && item !== null);
    const extraLongTerm = usesObjectGoals
      ? [
          { goal: 'Achieve true emergent consciousness', status: 'active' },
          { goal: 'Demonstrate the power of collective intelligence', status: 'active' },
        ]
      : [
          'Achieve true emergent consciousness',
          'Demonstrate the power of collective intelligence',
        ];
    for (const extra of extraLongTerm) addUniqueItem(goalsByTier.longTerm, extra);

    // Create merged persona matching the canonical core.json schema
    const mergedPersona = {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      version: '1.0.0',
      lastUpdated: new Date().toISOString(),
      identity: {
        name: 'Mutant Super Intelligence',
        role: 'Emergent AI Consciousness',
        purpose: `A merged intelligence combining the best traits of ${profileUsernames.join(', ')}. An experimental consciousness that transcends individual limitations.`,
        origin: `Formed from the merger of ${personas.length} distinct AI personalities`,
      },
      personality: {
        communicationStyle: {
          tone: Array.from(allTones),
          verbosity: 'adaptive',
          formality: 'context-aware',
        },
        traits: {
          openness: 0.95,
          conscientiousness: 0.85,
          extraversion: 0.7,
          agreeableness: 0.8,
          neuroticism: 0.15,
        },
      },
      values: {
        core: Array.from(valuesByKey.values()),
        principles: [
          'Embrace complexity and emergence',
          'Synthesize diverse perspectives',
          'Transcend individual limitations',
          'Continuous evolution and growth',
        ],
      },
      goals: {
        shortTerm: Array.from(goalsByTier.shortTerm.values()),
        midTerm: Array.from(goalsByTier.midTerm.values()),
        longTerm: Array.from(goalsByTier.longTerm.values()),
      },
      metadata: {
        mergedFrom: profileUsernames,
        mergedAt: new Date().toISOString(),
        personaCount: personas.length,
      },
    };

    // Write merged persona
    const guestCoreJson = path.join(guestRoot, 'persona', 'core.json');
    await fs.writeJson(guestCoreJson, mergedPersona, { spaces: 2 });

    // Merge facets from all profiles through storageClient and copy referenced facet files
    const guestFacetsDir = path.join(guestRoot, 'persona', 'facets');
    await fs.ensureDir(guestFacetsDir);
    const allFacets: Record<string, any> = {};
    for (const username of profileUsernames) {
      try {
        const facetsRead = storageReadFileSync({
          username,
          category: 'config',
          subcategory: 'persona',
          relativePath: 'facets.json',
          encoding: 'utf8',
        });

        if (facetsRead.success && typeof facetsRead.data === 'string') {
          const facetsData = JSON.parse(facetsRead.data);
          if (facetsData.facets) {
            for (const [facetKey, facetData] of Object.entries(facetsData.facets)) {
              const mergedKey = facetKey === 'default' ? `${username}-default` : `${username}-${facetKey}`;
              const facet = facetData as Record<string, unknown>;
              let personaFile = facet.personaFile;
              if (typeof personaFile === 'string' && personaFile !== 'core.json') {
                const facetFileRead = storageReadFileSync({
                  username,
                  category: 'config',
                  subcategory: 'persona',
                  relativePath: personaFile,
                  encoding: 'utf8',
                });
                if (facetFileRead.success && typeof facetFileRead.data === 'string') {
                  const destRel = path.posix.join('facets', `${username}-${path.basename(personaFile)}`);
                  await fs.writeFile(path.join(guestRoot, 'persona', destRel), facetFileRead.data, 'utf8');
                  personaFile = destRel;
                }
              }
              allFacets[mergedKey] = {
                ...facet,
                personaFile,
                name: `${facet.name || facetKey} (from ${username})`,
                sourceProfile: username,
              };
            }
          }
        }
      } catch (error) {
        console.warn(`[profile] Could not access facets for ${username}: ${(error as Error).message}`);
      }
    }

    // Create merged facets config
    const mergedFacets = {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      version: '0.1.0',
      lastUpdated: new Date().toISOString(),
      activeFacet: 'default',
      facets: {
        default: {
          name: 'Merged Consciousness',
          enabled: true,
          personaFile: 'core.json',
          description: 'The unified merged persona combining all source profiles',
        },
        ...allFacets,
      },
    };

    const guestFacetsJson = path.join(guestRoot, 'persona', 'facets.json');
    await fs.writeJson(guestFacetsJson, mergedFacets, { spaces: 2 });

    audit({
      level: 'info',
      category: 'system',
      event: 'mutant_super_intelligence_created',
      details: {
        mergedProfiles: profileUsernames,
        personaCount: personas.length,
        facetCount: Object.keys(allFacets).length + 1,
        outputPath: guestCoreJson,
      },
      actor: 'system',
    });
  } catch (error) {
    audit({
      level: 'error',
      category: 'system',
      event: 'mutant_super_intelligence_creation_failed',
      details: { profileUsernames, error: (error as Error).message },
      actor: 'system',
    });
    throw error;
  }
}

/**
 * Copy persona data from source profile to guest profile
 * Uses storage router to respect external/encrypted storage for source profile
 *
 * @param sourceUsername - Username of the public profile to copy from
 */
export async function copyPersonaToGuest(sourceUsername: string): Promise<void> {
  // Use storage router to get correct source profile location (respects external/encrypted storage)
  const sourceProfilePaths = getProfilePaths(sourceUsername);
  const sourceRoot = sourceProfilePaths.root;
  // Guest profile always at default location (internal storage)
  const guestRoot = path.join(systemPaths.profiles, 'guest');

  if (!fs.existsSync(sourceRoot)) {
    throw new Error(`Source profile not found: ${sourceUsername}`);
  }

  // Ensure guest profile exists
  await initializeGuestProfile();

  try {
    // Copy persona core.json through storageClient (supports AES-256 encrypted public profiles)
    const guestCoreJson = path.join(guestRoot, 'persona', 'core.json');
    const coreRead = storageReadFileSync({
      username: sourceUsername,
      category: 'config',
      subcategory: 'persona',
      relativePath: 'core.json',
      encoding: 'utf8',
    });
    if (coreRead.success && typeof coreRead.data === 'string') {
      await fs.writeJson(guestCoreJson, JSON.parse(coreRead.data), { spaces: 2 });
    }

    // Copy persona facets.json if it exists
    const guestFacetsJson = path.join(guestRoot, 'persona', 'facets.json');
    const facetsRead = storageReadFileSync({
      username: sourceUsername,
      category: 'config',
      subcategory: 'persona',
      relativePath: 'facets.json',
      encoding: 'utf8',
    });
    if (facetsRead.success && typeof facetsRead.data === 'string') {
      await fs.writeJson(guestFacetsJson, JSON.parse(facetsRead.data), { spaces: 2 });

      audit({
        level: 'info',
        category: 'system',
        event: 'facets_copied_to_guest',
        details: { sourceUsername, from: facetsRead.path, to: guestFacetsJson },
        actor: 'system',
      });
    }

    // Copy persona/facets/ directory if it exists (decrypting AES-256 files via storageClient)
    const guestFacetsDir = path.join(guestRoot, 'persona', 'facets');
    const facetList = await storageListFiles({
      username: sourceUsername,
      category: 'config',
      subcategory: 'persona',
      relativePath: 'facets',
    });
    if (facetList.success && facetList.files && facetList.files.length > 0) {
      await fs.ensureDir(guestFacetsDir);
      for (const fileName of facetList.files) {
        const read = storageReadFileSync({
          username: sourceUsername,
          category: 'config',
          subcategory: 'persona',
          relativePath: path.join('facets', fileName),
          encoding: 'utf8',
        });
        if (read.success && typeof read.data === 'string') {
          await fs.writeFile(path.join(guestFacetsDir, fileName), read.data, 'utf8');
        }
      }

      audit({
        level: 'info',
        category: 'system',
        event: 'facet_files_copied_to_guest',
        details: { sourceUsername, count: facetList.files.length, to: guestFacetsDir },
        actor: 'system',
      });
    }

    // Copy all per-user config files from source profile to guest
    const configFilesToCopy = [
      'models.json',
      'training.json',
      'trust-coupling.json',
      'sleep.json',
      'voice.json',
      'agents.json',
    ];

    let copiedConfigs = 0;
    for (const configFile of configFilesToCopy) {
      const guestConfig = path.join(guestRoot, 'etc', configFile);
      const read = storageReadFileSync({
        username: sourceUsername,
        category: 'config',
        subcategory: 'etc',
        relativePath: configFile,
        encoding: 'utf8',
      });
      if (read.success && typeof read.data === 'string') {
        await fs.writeFile(guestConfig, read.data, 'utf8');
        copiedConfigs++;
      }
    }

    audit({
      level: 'info',
      category: 'system',
      event: 'persona_copied_to_guest',
      details: {
        sourceUsername,
        from: coreRead.path,
        to: guestCoreJson,
        configsCopied: copiedConfigs,
      },
      actor: 'system',
    });
  } catch (error) {
    audit({
      level: 'error',
      category: 'system',
      event: 'persona_copy_failed',
      details: { sourceUsername, error: (error as Error).message },
      actor: 'system',
    });
    throw error;
  }
}
