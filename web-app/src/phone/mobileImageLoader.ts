/**
 * Mobile image asset loader backed by IndexedDB + WebRTC RPC (`files.get` / `files.put`).
 *
 * Populates `PageViewState.fileUrlsByPath` with `blob:` URLs so Pamet's
 * existing `DirectRenderer` + `NoteCanvasView` render images natively on canvas.
 */

import { runInAction } from "mobx";
import type { PageViewState } from "@/views/page/PageViewState";
import type { PametRpcClient } from "@/shared/rpcClient";
import { offlineCache } from "./offlineCache";

function base64ToBlob(base64: string, mimeType: string): Blob {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Blob([bytes], { type: mimeType });
}

export async function fileToBase64(file: Blob): Promise<string> {
  const buffer = await file.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export function measureImageBlob(blob: Blob): Promise<{ width: number; height: number }> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve({ width: img.naturalWidth || 320, height: img.naturalHeight || 240 });
    };
    img.onerror = (err) => {
      URL.revokeObjectURL(url);
      reject(err);
    };
    img.src = url;
  });
}

export class MobileImageLoader {
  private readonly objectUrls = new Map<string, string>(); // `${projectId}:${path}` -> blob URL
  private readonly inFlight = new Map<string, Promise<string | null>>();
  private rpc: PametRpcClient | null = null;
  private activeProjectId: string | null = null;
  private activePageVS: PageViewState | null = null;
  private disposed = false;

  setRpc(rpc: PametRpcClient | null): void {
    this.rpc = rpc;
    // Retry any missing images on the currently active page once RPC connects.
    if (rpc && this.activePageVS) {
      this.hydratePageImages(this.activePageVS);
    }
  }

  setContext(projectId: string | null, pageVS: PageViewState | null): void {
    this.activeProjectId = projectId;
    this.activePageVS = pageVS;
    if (projectId && pageVS) {
      this.hydratePageImages(pageVS);
    }
  }

  /**
   * Synchronous resolver hook for `PageViewState.addUrlForFilePath`.
   * Returns a cached blob URL immediately if already loaded; otherwise triggers
   * async IndexedDB/RPC loading and updates `pageVS.fileUrlsByPath` on completion.
   */
  resolveOrQueue(filePath: string): string | null {
    const projectId = this.activeProjectId;
    if (!projectId || !filePath) return null;
    const key = `${projectId}:${filePath}`;
    const existing = this.objectUrls.get(key);
    if (existing) return existing;
    void this.loadFile(projectId, filePath).then((url) => {
      if (url && !this.disposed && this.activeProjectId === projectId && this.activePageVS) {
        runInAction(() => {
          this.activePageVS?.fileUrlsByPath.set(filePath, url);
          if (this.activePageVS) {
            this.activePageVS.renderIdx++;
          }
        });
      }
    });
    return null;
  }

  hydratePageImages(pageVS: PageViewState): void {
    for (const nvs of pageVS.noteViewStatesById.values()) {
      const path = nvs.note().content.image?.path;
      if (!path) continue;
      if (pageVS.fileUrlsByPath.has(path)) continue;
      const url = this.resolveOrQueue(path);
      if (url) {
        runInAction(() => pageVS.fileUrlsByPath.set(path, url));
      }
    }
  }

  async loadFile(projectId: string, filePath: string): Promise<string | null> {
    const key = `${projectId}:${filePath}`;
    const cachedUrl = this.objectUrls.get(key);
    if (cachedUrl) return cachedUrl;

    const pending = this.inFlight.get(key);
    if (pending) return pending;

    const task = (async (): Promise<string | null> => {
      // 1. Try IndexedDB first for instant offline/warm-start images.
      const cached = await offlineCache.loadFile(projectId, filePath);
      if (cached && !this.disposed) {
        const url = URL.createObjectURL(cached.blob);
        this.objectUrls.set(key, url);
        return url;
      }

      // 2. Fetch over WebRTC RPC if connected.
      if (!this.rpc) return null;
      try {
        const res = await this.rpc.getFile(projectId, filePath);
        if (this.disposed) return null;
        const blob = base64ToBlob(res.data_base64, res.mime_type);
        await offlineCache.saveFile(projectId, filePath, res.mime_type, blob);
        const url = URL.createObjectURL(blob);
        this.objectUrls.set(key, url);
        return url;
      } catch {
        return null;
      }
    })().finally(() => {
      this.inFlight.delete(key);
    });

    this.inFlight.set(key, task);
    return task;
  }

  async uploadImage(
    projectId: string,
    file: File,
  ): Promise<{ path: string; width: number; height: number; hash: string }> {
    if (!this.rpc) {
      throw new Error("Connect to desktop to upload images");
    }
    const { width, height } = await measureImageBlob(file);
    const dataBase64 = await fileToBase64(file);
    const res = await this.rpc.putFile(
      projectId,
      file.name || "photo.jpg",
      dataBase64,
    );
    const mimeType = file.type || "image/jpeg";
    await offlineCache.saveFile(projectId, res.path, mimeType, file);
    const key = `${projectId}:${res.path}`;
    const oldUrl = this.objectUrls.get(key);
    if (oldUrl) URL.revokeObjectURL(oldUrl);
    const url = URL.createObjectURL(file);
    this.objectUrls.set(key, url);
    if (this.activeProjectId === projectId && this.activePageVS) {
      runInAction(() => {
        this.activePageVS?.fileUrlsByPath.set(res.path, url);
        if (this.activePageVS) this.activePageVS.renderIdx++;
      });
    }
    return { path: res.path, width, height, hash: res.hash };
  }

  dispose(): void {
    this.disposed = true;
    for (const url of this.objectUrls.values()) {
      URL.revokeObjectURL(url);
    }
    this.objectUrls.clear();
    this.inFlight.clear();
  }
}
