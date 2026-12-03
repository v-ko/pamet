/**
 * IndexedDB offline cache for Pamet Mobile.
 *
 * Stores:
 * - tracked project metadata (`projects`)
 * - per-project entity snapshots (`snapshots`) for instant offline/cold-start rendering
 * - binary image/media blobs (`files`) fetched via WebRTC RPC (`files.get`)
 */

import { openDB, type DBSchema, type IDBPDatabase } from "idb";
import type { TrackedProjectInfo } from "@/shared/rpcClient";

export interface CachedProjectSnapshot {
  projectId: string;
  entities: Record<string, unknown>[];
  updatedAt: number;
}

export interface CachedProjectFile {
  key: string; // `${projectId}:${path}`
  projectId: string;
  path: string;
  mimeType: string;
  blob: Blob;
  updatedAt: number;
}

interface PametPhoneCacheSchema extends DBSchema {
  meta: {
    key: string;
    value: {
      key: string;
      projects?: TrackedProjectInfo[];
      lastProjectId?: string | null;
      lastPageByProject?: Record<string, string>;
      updatedAt: number;
    };
  };
  snapshots: {
    key: string;
    value: CachedProjectSnapshot;
  };
  files: {
    key: string;
    value: CachedProjectFile;
  };
}

const DB_NAME = "pamet-phone-cache-v1";
const DB_VERSION = 1;
const MAX_CACHED_FILES = 250;

let dbPromise: Promise<IDBPDatabase<PametPhoneCacheSchema>> | null = null;

function getDb(): Promise<IDBPDatabase<PametPhoneCacheSchema>> {
  if (!dbPromise) {
    dbPromise = openDB<PametPhoneCacheSchema>(DB_NAME, DB_VERSION, {
      upgrade(db) {
        if (!db.objectStoreNames.contains("meta")) {
          db.createObjectStore("meta", { keyPath: "key" });
        }
        if (!db.objectStoreNames.contains("snapshots")) {
          db.createObjectStore("snapshots", { keyPath: "projectId" });
        }
        if (!db.objectStoreNames.contains("files")) {
          db.createObjectStore("files", { keyPath: "key" });
        }
      },
    });
  }
  return dbPromise;
}

export function fileCacheKey(projectId: string, path: string): string {
  return `${projectId}:${path}`;
}

export const offlineCache = {
  async saveProjects(projects: TrackedProjectInfo[]): Promise<void> {
    try {
      const db = await getDb();
      await db.put("meta", {
        key: "projects",
        projects,
        updatedAt: Date.now(),
      });
    } catch {
      // IndexedDB may be unavailable in restricted contexts; fail softly.
    }
  },

  async loadProjects(): Promise<TrackedProjectInfo[]> {
    try {
      const db = await getDb();
      const row = await db.get("meta", "projects");
      return row?.projects ?? [];
    } catch {
      return [];
    }
  },

  async saveNavigationState(
    lastProjectId: string | null,
    lastPageByProject: Record<string, string>,
  ): Promise<void> {
    try {
      const db = await getDb();
      await db.put("meta", {
        key: "nav",
        lastProjectId,
        lastPageByProject,
        updatedAt: Date.now(),
      });
    } catch {
      // Ignore storage failures.
    }
  },

  async loadNavigationState(): Promise<{
    lastProjectId: string | null;
    lastPageByProject: Record<string, string>;
  }> {
    try {
      const db = await getDb();
      const row = await db.get("meta", "nav");
      return {
        lastProjectId: row?.lastProjectId ?? null,
        lastPageByProject: row?.lastPageByProject ?? {},
      };
    } catch {
      return { lastProjectId: null, lastPageByProject: {} };
    }
  },

  async saveProjectSnapshot(
    projectId: string,
    entities: Record<string, unknown>[],
  ): Promise<void> {
    try {
      const db = await getDb();
      await db.put("snapshots", {
        projectId,
        entities,
        updatedAt: Date.now(),
      });
    } catch {
      // Ignore quota / unavailable IDB errors.
    }
  },

  async loadProjectSnapshot(projectId: string): Promise<CachedProjectSnapshot | null> {
    try {
      const db = await getDb();
      return (await db.get("snapshots", projectId)) ?? null;
    } catch {
      return null;
    }
  },

  async saveFile(
    projectId: string,
    path: string,
    mimeType: string,
    blob: Blob,
  ): Promise<void> {
    try {
      const db = await getDb();
      const key = fileCacheKey(projectId, path);
      await db.put("files", {
        key,
        projectId,
        path,
        mimeType,
        blob,
        updatedAt: Date.now(),
      });
      // Bound cache size by evicting oldest entries if needed.
      const allKeys = await db.getAllKeys("files");
      if (allKeys.length > MAX_CACHED_FILES) {
        const rows = await db.getAll("files");
        rows.sort((a, b) => a.updatedAt - b.updatedAt);
        const toDelete = rows.slice(0, rows.length - MAX_CACHED_FILES);
        const tx = db.transaction("files", "readwrite");
        for (const r of toDelete) {
          void tx.store.delete(r.key);
        }
        await tx.done;
      }
    } catch {
      // Ignore quota / unavailable IDB errors.
    }
  },

  async loadFile(projectId: string, path: string): Promise<CachedProjectFile | null> {
    try {
      const db = await getDb();
      return (await db.get("files", fileCacheKey(projectId, path))) ?? null;
    } catch {
      return null;
    }
  },

  async clearAll(): Promise<void> {
    try {
      const db = await getDb();
      const tx = db.transaction(["meta", "snapshots", "files"], "readwrite");
      await Promise.all([
        tx.objectStore("meta").clear(),
        tx.objectStore("snapshots").clear(),
        tx.objectStore("files").clear(),
        tx.done,
      ]);
    } catch {
      // Ignore.
    }
  },
};
