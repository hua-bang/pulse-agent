import type { AgentChatMessage } from '../../../../../shared/agent-chat';

const DB_NAME = 'pulse-canvas-session-cache';
const DB_VERSION = 1;
const STORE_NAME = 'sessions';
const MAX_ENTRIES = 32;

export interface StoredSessionCacheEntry {
  key: string;
  revision: number;
  messages: AgentChatMessage[];
  totalMessages?: number;
  firstPosition?: number;
  hasMore?: boolean;
  updatedAt: number;
}

export interface CachedSessionPayload {
  revision: number;
  messages: AgentChatMessage[];
  totalMessages?: number;
  firstPosition?: number;
  hasMore?: boolean;
}

export interface SessionPersistentCache {
  get(key: string): Promise<CachedSessionPayload | null>;
  put(key: string, payload: CachedSessionPayload): Promise<void>;
  delete(key: string): Promise<void>;
  deleteByPrefix(prefix: string): Promise<void>;
}

function openCacheDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME, { keyPath: 'key' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => resolve();
    tx.onabort = () => resolve();
  });
}

export function createSessionIdbCache(): SessionPersistentCache {
  let dbPromise: Promise<IDBDatabase | null> | null = null;
  const getDb = () => {
    if (!dbPromise) dbPromise = openCacheDb();
    return dbPromise;
  };

  return {
    async get(key) {
      const db = await getDb();
      if (!db) return null;
      return new Promise((resolve) => {
        try {
          const tx = db.transaction(STORE_NAME, 'readonly');
          const req = tx.objectStore(STORE_NAME).get(key);
          req.onsuccess = () => {
            const entry = req.result as StoredSessionCacheEntry | undefined;
            if (entry && typeof entry.revision === 'number' && Array.isArray(entry.messages)) {
              resolve({
                revision: entry.revision,
                messages: entry.messages,
                ...(typeof entry.totalMessages === 'number' ? { totalMessages: entry.totalMessages } : {}),
                ...(typeof entry.firstPosition === 'number' ? { firstPosition: entry.firstPosition } : {}),
                ...(typeof entry.hasMore === 'boolean' ? { hasMore: entry.hasMore } : {}),
              });
            } else {
              resolve(null);
            }
          };
          req.onerror = () => resolve(null);
        } catch {
          resolve(null);
        }
      });
    },

    async put(key, payload) {
      const db = await getDb();
      if (!db) return;
      try {
        const tx = db.transaction(STORE_NAME, 'readwrite');
        const store = tx.objectStore(STORE_NAME);
        store.put({
          key,
          ...payload,
          updatedAt: Date.now(),
        } satisfies StoredSessionCacheEntry);
        const allReq = store.getAll();
        allReq.onsuccess = () => {
          const rows = (allReq.result as StoredSessionCacheEntry[]) ?? [];
          if (rows.length <= MAX_ENTRIES) return;
          rows.sort((a, b) => a.updatedAt - b.updatedAt);
          for (const stale of rows.slice(0, rows.length - MAX_ENTRIES)) {
            store.delete(stale.key);
          }
        };
        await txDone(tx);
      } catch {
        // Best-effort cache write; ignore quota or private-mode errors.
      }
    },

    async delete(key) {
      const db = await getDb();
      if (!db) return;
      try {
        const tx = db.transaction(STORE_NAME, 'readwrite');
        tx.objectStore(STORE_NAME).delete(key);
        await txDone(tx);
      } catch {
        // Ignore cache cleanup errors.
      }
    },

    async deleteByPrefix(prefix) {
      const db = await getDb();
      if (!db) return;
      try {
        const tx = db.transaction(STORE_NAME, 'readwrite');
        const store = tx.objectStore(STORE_NAME);
        const keysReq = store.getAllKeys();
        keysReq.onsuccess = () => {
          for (const rawKey of keysReq.result ?? []) {
            if (typeof rawKey === 'string' && rawKey.startsWith(prefix)) {
              store.delete(rawKey);
            }
          }
        };
        await txDone(tx);
      } catch {
        // Ignore cache cleanup errors.
      }
    },
  };
}
