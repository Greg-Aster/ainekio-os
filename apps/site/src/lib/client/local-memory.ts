/**
 * Browser Settings Storage
 *
 * IndexedDB settings used by sync preferences.
 */

import { openDB, unwrap, type DBSchema, type IDBPDatabase } from 'idb';

interface LocalMemoryDB extends DBSchema {
  settings: {
    key: string;
    value: {
      key: string;
      value: any;
      updatedAt: string;
    };
  };
}

const DB_NAME = 'metahuman-local';
const DB_VERSION = 6; // Drops retired unused object stores, retaining only settings.

const RETIRED_STORES = [
  'memories',
  'persona',
  'tasks',
  'syncMeta',
  'users',
  'conversationBuffers',
] as const;

let dbPromise: Promise<IDBPDatabase<LocalMemoryDB>> | null = null;

/**
 * Initialize and get the database instance.
 * Caches the in-flight promise so concurrent initial callers share one openDB()
 * call, and resets on open failure or connection termination/versionchange.
 */
async function getDB(): Promise<IDBPDatabase<LocalMemoryDB>> {
  if (dbPromise) return dbPromise;

  let resolvedDb: IDBPDatabase<LocalMemoryDB> | null = null;
  let pending!: Promise<IDBPDatabase<LocalMemoryDB>>;

  const resetCachedHandle = (closeTarget?: { close?: () => void } | null) => {
    if (dbPromise === pending) {
      dbPromise = null;
    }
    const target = resolvedDb ?? closeTarget;
    resolvedDb = null;
    target?.close?.();
  };

  pending = openDB<LocalMemoryDB>(DB_NAME, DB_VERSION, {
    upgrade(db) {
      if (!db.objectStoreNames.contains('settings')) {
        db.createObjectStore('settings', { keyPath: 'key' });
      }

      const nativeDb = unwrap(db);
      for (const storeName of RETIRED_STORES) {
        if (nativeDb.objectStoreNames.contains(storeName)) {
          nativeDb.deleteObjectStore(storeName);
        }
      }
    },
    blocking(_currentVersion, _blockedVersion, event) {
      resetCachedHandle(event?.target as IDBDatabase | null);
    },
    terminated() {
      if (dbPromise === pending) {
        dbPromise = null;
      }
      resolvedDb = null;
    },
  }).then((db) => {
    if (dbPromise === pending) {
      resolvedDb = db;
    }
    return db;
  }).catch((error) => {
    if (dbPromise === pending) {
      dbPromise = null;
    }
    resolvedDb = null;
    throw error;
  });

  dbPromise = pending;
  return pending;
}

// ============ Settings Operations ============

/**
 * Get a setting value
 */
export async function getSetting<T>(key: string, defaultValue: T): Promise<T> {
  const db = await getDB();
  const setting = await db.get('settings', key);
  return setting?.value ?? defaultValue;
}

/**
 * Set a setting value
 */
export async function setSetting(key: string, value: any): Promise<void> {
  const db = await getDB();
  await db.put('settings', {
    key,
    value,
    updatedAt: new Date().toISOString(),
  });
}
