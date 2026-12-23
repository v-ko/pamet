import { openDB, type IDBPDatabase } from "idb";
import { getLogger } from "sivkit/logging";
import { pamet } from "@/app/facade";
import type { DirectRenderer } from "@/views/page/DirectRenderer";
import type { NoteViewState } from "@/views/note/NoteViewState";
import type { DrawioNote } from "@/extensions/drawio/DrawioNote";
import { computeContentHashHex, sanitizeDrawioSvg } from "@/extensions/drawio/svgSanitizer";

const log = getLogger("DrawioRenderService");

export const DRAWIO_VIEWER_VERSION = "v33.0.6";
export const DRAWIO_RENDERER_CACHE_VERSION = 1;
const SANDBOX_URL = `/assets/drawio/${DRAWIO_VIEWER_VERSION}/sandbox.html`;
const IDB_NAME = "pamet-drawio-render-cache";
const IDB_STORE = "renders";
const MAX_IDB_ENTRIES = 200;
const MAX_MEMORY_ENTRIES = 100;
const NEGATIVE_RETRY_COOLDOWN_MS = 2_000;
const RENDER_TIMEOUT_MS = 15_000;

export type DrawioTheme = "light" | "dark";

export type DrawioRenderStatus =
    | "pending"
    | "ready"
    | "missing"
    | "replay-unavailable"
    | "failed";

export interface DrawioRenderEntry {
    status: DrawioRenderStatus;
    image?: HTMLImageElement;
    width?: number;
    height?: number;
    error?: string;
}

interface NegativeCacheRecord {
    entry: DrawioRenderEntry;
    expiresAt: number;
}

interface StoredRenderRecord {
    key: string;
    svg: string;
    width: number;
    height: number;
    lastAccessed: number;
}

interface Subscriber {
    noteViewState: NoteViewState;
    renderer: DirectRenderer;
}

interface SandboxRenderResult {
    svg: string;
    width: number;
    height: number;
}

export function buildRenderCacheKey(hash: string, theme: DrawioTheme): string {
    return `v${DRAWIO_RENDERER_CACHE_VERSION}:${DRAWIO_VIEWER_VERSION}:${hash}:${theme}`;
}

function buildScopedJobKey(
    projectId: string,
    path: string,
    hash: string,
    theme: DrawioTheme,
    isReplay: boolean
): string {
    return `${projectId}\0${path}\0${hash}\0${theme}\0${isReplay ? "r" : "l"}`;
}

export class DrawioRenderService {
    // Verified content-addressed entries (only populated when actualHash === expectedHash).
    private _verifiedEntries = new Map<string, DrawioRenderEntry>();
    // Separate live-only fallback for temporary hash-mismatch races; NEVER served in replay mode.
    private _liveFallbackEntries = new Map<string, DrawioRenderEntry>();
    // Project+path-scoped negative results with short cooldown so restored files recover.
    private _negativeEntries = new Map<string, NegativeCacheRecord>();
    private _subscribers = new Map<string, Set<Subscriber>>();
    private _inFlight = new Map<string, Promise<void>>();
    private _dbPromise: Promise<IDBPDatabase | null> | null = null;
    private _generation = 0;

    // Lazy sandboxed iframe state (created only on an IndexedDB cache miss)
    private _iframe: HTMLIFrameElement | null = null;
    private _iframeReadyPromise: Promise<void> | null = null;
    private _messageHandler: ((event: MessageEvent) => void) | null = null;
    private _sandboxQueue: Promise<unknown> = Promise.resolve();
    private _nextRequestId = 1;
    private _pendingRequests = new Map<
        number,
        { resolve: (res: SandboxRenderResult) => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> }
    >();

    // Optional injectable hooks for unit tests
    private _fetchBlob?: (projectId: string, path: string) => Promise<Blob>;
    private _convertXml?: (xml: string, theme: DrawioTheme) => Promise<SandboxRenderResult>;
    private _decodeSvg?: (svg: string, width: number, height: number) => Promise<HTMLImageElement>;
    private _negativeCooldownMs: number;

    constructor(opts?: {
        fetchBlob?: (projectId: string, path: string) => Promise<Blob>;
        convertXml?: (xml: string, theme: DrawioTheme) => Promise<SandboxRenderResult>;
        decodeSvg?: (svg: string, width: number, height: number) => Promise<HTMLImageElement>;
        negativeCooldownMs?: number;
    }) {
        this._fetchBlob = opts?.fetchBlob;
        this._convertXml = opts?.convertXml;
        this._decodeSvg = opts?.decodeSvg;
        this._negativeCooldownMs = opts?.negativeCooldownMs ?? NEGATIVE_RETRY_COOLDOWN_MS;
    }

    /**
     * Lookup or lazily kick off rendering for a visible DrawioNote.
     * Safe to call repeatedly during DirectRenderer paints (deduplicated per job key).
     */
    getOrRequest(
        note: DrawioNote,
        theme: DrawioTheme,
        noteViewState: NoteViewState,
        renderer: DirectRenderer
    ): DrawioRenderEntry {
        const path = note.diagramPath;
        const hash = note.diagramHash;
        if (!path || !hash) {
            return { status: "missing" };
        }

        const isReplay = noteViewState.pageViewState.isReplay;
        const verifiedKey = buildRenderCacheKey(hash, theme);
        const verified = this._verifiedEntries.get(verifiedKey);
        if (verified) {
            // Touch for simple LRU ordering.
            this._verifiedEntries.delete(verifiedKey);
            this._verifiedEntries.set(verifiedKey, verified);
            return verified;
        }

        const projectId = pamet.appViewState.currentProjectId;
        if (!projectId) {
            return { status: "failed", error: "No active project" };
        }

        const jobKey = buildScopedJobKey(projectId, path, hash, theme, isReplay);

        if (!isReplay) {
            const liveFallback = this._liveFallbackEntries.get(jobKey);
            if (liveFallback) {
                return liveFallback;
            }
        }

        const neg = this._negativeEntries.get(jobKey);
        if (neg && Date.now() < neg.expiresAt) {
            return neg.entry;
        }
        if (neg) {
            this._negativeEntries.delete(jobKey);
        }

        this._addSubscriber(jobKey, noteViewState, renderer);

        if (!this._inFlight.has(jobKey)) {
            const gen = this._generation;
            const job = this._resolveRender(
                gen,
                verifiedKey,
                jobKey,
                projectId,
                path,
                hash,
                theme,
                isReplay
            ).finally(() => {
                this._inFlight.delete(jobKey);
            });
            this._inFlight.set(jobKey, job);
        }
        return { status: "pending" };
    }

    /** Unsubscribe all pending callbacks for a torn-down DirectRenderer. */
    unsubscribeRenderer(renderer: DirectRenderer): void {
        for (const [key, subs] of this._subscribers) {
            for (const sub of Array.from(subs)) {
                if (sub.renderer === renderer) {
                    subs.delete(sub);
                }
            }
            if (subs.size === 0) {
                this._subscribers.delete(key);
            }
        }
    }

    /** Return cached intrinsic dimensions if already rendered (never mutates entities). */
    getCachedDimensions(hash: string, theme: DrawioTheme): { width: number; height: number } | null {
        const entry = this._verifiedEntries.get(buildRenderCacheKey(hash, theme));
        if (entry?.status === "ready" && entry.width && entry.height) {
            return { width: entry.width, height: entry.height };
        }
        return null;
    }

    dispose(): void {
        this._generation++;
        if (this._messageHandler) {
            window.removeEventListener("message", this._messageHandler);
            this._messageHandler = null;
        }
        for (const [, req] of this._pendingRequests) {
            clearTimeout(req.timer);
            req.reject(new Error("DrawioRenderService disposed"));
        }
        this._pendingRequests.clear();
        if (this._iframe?.parentNode) {
            this._iframe.parentNode.removeChild(this._iframe);
        }
        this._iframe = null;
        this._iframeReadyPromise = null;
        this._verifiedEntries.clear();
        this._liveFallbackEntries.clear();
        this._negativeEntries.clear();
        this._subscribers.clear();
        this._inFlight.clear();
    }

    private _setVerified(key: string, entry: DrawioRenderEntry): void {
        this._verifiedEntries.delete(key);
        this._verifiedEntries.set(key, entry);
        while (this._verifiedEntries.size > MAX_MEMORY_ENTRIES) {
            const oldestKey = this._verifiedEntries.keys().next().value;
            if (oldestKey === undefined) break;
            this._verifiedEntries.delete(oldestKey);
        }
    }

    private _setLiveFallback(jobKey: string, entry: DrawioRenderEntry): void {
        this._liveFallbackEntries.delete(jobKey);
        this._liveFallbackEntries.set(jobKey, entry);
        while (this._liveFallbackEntries.size > MAX_MEMORY_ENTRIES) {
            const oldestKey = this._liveFallbackEntries.keys().next().value;
            if (oldestKey === undefined) break;
            this._liveFallbackEntries.delete(oldestKey);
        }
    }

    private _addSubscriber(jobKey: string, noteViewState: NoteViewState, renderer: DirectRenderer): void {
        let subs = this._subscribers.get(jobKey);
        if (!subs) {
            subs = new Set();
            this._subscribers.set(jobKey, subs);
        }
        for (const s of subs) {
            if (s.noteViewState === noteViewState && s.renderer === renderer) {
                return;
            }
        }
        subs.add({ noteViewState, renderer });
    }

    private _notifySubscribers(jobKey: string): void {
        const subs = this._subscribers.get(jobKey);
        this._subscribers.delete(jobKey);
        if (!subs) return;
        for (const { noteViewState, renderer } of subs) {
            renderer.deleteNvsCache(noteViewState);
            renderer.renderCurrentPage();
        }
    }

    private _finishNegative(gen: number, jobKey: string, entry: DrawioRenderEntry): void {
        if (gen !== this._generation) return;
        this._negativeEntries.set(jobKey, {
            entry,
            expiresAt: Date.now() + this._negativeCooldownMs,
        });
        this._notifySubscribers(jobKey);
    }

    private async _resolveRender(
        gen: number,
        verifiedKey: string,
        jobKey: string,
        projectId: string,
        path: string,
        expectedHash: string,
        theme: DrawioTheme,
        isReplay: boolean
    ): Promise<void> {
        try {
            // Stage 1: Check persistent IndexedDB cache (zero draw.io JS loaded on hit!)
            const cached = await this._readFromIdb(verifiedKey);
            if (gen !== this._generation) return;
            if (cached) {
                try {
                    const img = await this._decodeSvgToImage(cached.svg, cached.width, cached.height);
                    if (gen !== this._generation) return;
                    this._setVerified(verifiedKey, {
                        status: "ready",
                        image: img,
                        width: cached.width,
                        height: cached.height,
                    });
                    this._notifySubscribers(jobKey);
                    return;
                } catch (decodeErr) {
                    // Evict corrupt IndexedDB record and fall through to source fetch.
                    log.warning("Evicting undecodable draw.io IndexedDB cache entry", verifiedKey, decodeErr);
                    await this._deleteFromIdb(verifiedKey);
                    if (gen !== this._generation) return;
                }
            }

            // Stage 2: Fetch .drawio bytes and verify SHA-256 against expectedHash
            let blob: Blob;
            try {
                blob = this._fetchBlob
                    ? await this._fetchBlob(projectId, path)
                    : await pamet.storageService.getFile(projectId, path);
            } catch (err) {
                log.warning("Failed to fetch draw.io file", path, err);
                this._finishNegative(gen, jobKey, { status: "missing", error: String(err) });
                return;
            }
            if (gen !== this._generation) return;

            const bytes = new Uint8Array(await blob.arrayBuffer());
            if (gen !== this._generation) return;
            const actualHash = await computeContentHashHex(bytes);
            if (gen !== this._generation) return;

            const verifiedMatch = actualHash !== null && actualHash === expectedHash;

            if (!verifiedMatch && isReplay) {
                // Never poison verified cache or misrepresent historical bytes during replay.
                this._finishNegative(gen, jobKey, {
                    status: "replay-unavailable",
                    error: "Historical diagram bytes unavailable",
                });
                return;
            }

            const xml = new TextDecoder("utf-8").decode(bytes);
            const rendered = this._convertXml
                ? await this._convertXml(xml, theme)
                : await this._convertXmlInSandbox(xml, theme);
            if (gen !== this._generation) return;

            const sanitizedSvg = sanitizeDrawioSvg(rendered.svg);
            const img = await this._decodeSvgToImage(sanitizedSvg, rendered.width, rendered.height);
            if (gen !== this._generation) return;

            const readyEntry: DrawioRenderEntry = {
                status: "ready",
                image: img,
                width: rendered.width,
                height: rendered.height,
            };

            if (verifiedMatch) {
                // Strictly verified bytes: populate verified memory cache + IndexedDB.
                this._setVerified(verifiedKey, readyEntry);
                await this._writeToIdb({
                    key: verifiedKey,
                    svg: sanitizedSvg,
                    width: rendered.width,
                    height: rendered.height,
                    lastAccessed: Date.now(),
                });
            } else {
                // Mismatched or unverified bytes in live mode: keep strictly isolated
                // from verified/replay cache so replay never shows wrong bytes.
                this._setLiveFallback(jobKey, readyEntry);
            }

            if (gen !== this._generation) return;
            this._notifySubscribers(jobKey);
        } catch (err) {
            log.error("Failed rendering draw.io diagram", path, err);
            this._finishNegative(gen, jobKey, {
                status: "failed",
                error: err instanceof Error ? err.message : String(err),
            });
        }
    }

    private async _decodeSvgToImage(
        sanitizedSvg: string,
        width: number,
        height: number
    ): Promise<HTMLImageElement> {
        if (this._decodeSvg) {
            return this._decodeSvg(sanitizedSvg, width, height);
        }
        const img = new Image(width, height);
        const dataUri = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(sanitizedSvg)}`;
        await new Promise<void>((resolve, reject) => {
            img.onload = () => resolve();
            img.onerror = () => reject(new Error("Failed to load rendered draw.io SVG image"));
            img.src = dataUri;
        });
        if (typeof img.decode === "function") {
            try {
                await img.decode();
            } catch {
                // Image already fired onload; ignore decode quirks on SVG data URIs.
            }
        }
        return img;
    }

    private _convertXmlInSandbox(xml: string, theme: DrawioTheme): Promise<SandboxRenderResult> {
        // Serialize conversion requests through the single hidden sandboxed iframe.
        const next = this._sandboxQueue.then(async () => {
            await this._ensureSandboxIframe();
            const iframe = this._iframe;
            if (!iframe?.contentWindow) {
                throw new Error("Draw.io sandbox iframe unavailable");
            }
            const id = this._nextRequestId++;
            return await new Promise<SandboxRenderResult>((resolve, reject) => {
                const timer = setTimeout(() => {
                    this._pendingRequests.delete(id);
                    reject(new Error("Draw.io sandbox render timed out"));
                }, RENDER_TIMEOUT_MS);
                this._pendingRequests.set(id, { resolve, reject, timer });
                iframe.contentWindow!.postMessage(
                    { type: "drawio:render", id, xml, theme },
                    "*"
                );
            });
        });
        this._sandboxQueue = next.catch(() => undefined);
        return next;
    }

    private _ensureSandboxIframe(): Promise<void> {
        if (this._iframeReadyPromise) {
            return this._iframeReadyPromise;
        }
        this._iframeReadyPromise = new Promise<void>((resolve, reject) => {
            const iframe = document.createElement("iframe");
            // Strictly isolated: allow-scripts ONLY (no allow-same-origin) so the
            // draw.io viewer cannot access cookies, storage, or desktop auth tokens.
            iframe.setAttribute("sandbox", "allow-scripts");
            iframe.style.position = "fixed";
            iframe.style.left = "-10000px";
            iframe.style.top = "0";
            iframe.style.width = "1200px";
            iframe.style.height = "900px";
            iframe.style.border = "0";
            iframe.style.visibility = "hidden";
            iframe.style.pointerEvents = "none";

            let settled = false;
            const readyTimer = setTimeout(() => {
                if (!settled) {
                    settled = true;
                    this._iframeReadyPromise = null;
                    reject(new Error("Timed out loading offline draw.io viewer sandbox"));
                }
            }, RENDER_TIMEOUT_MS);

            this._messageHandler = (event: MessageEvent) => {
                if (!this._iframe || event.source !== this._iframe.contentWindow) {
                    return;
                }
                const msg = event.data;
                if (!msg || typeof msg !== "object") return;
                if (msg.type === "drawio:ready") {
                    if (!settled) {
                        settled = true;
                        clearTimeout(readyTimer);
                        resolve();
                    }
                    return;
                }
                if (msg.type === "drawio:result") {
                    const pending = this._pendingRequests.get(msg.id);
                    if (!pending) return;
                    clearTimeout(pending.timer);
                    this._pendingRequests.delete(msg.id);
                    if (msg.ok && typeof msg.svg === "string") {
                        pending.resolve({
                            svg: msg.svg,
                            width: Number(msg.width) || 400,
                            height: Number(msg.height) || 300,
                        });
                    } else {
                        pending.reject(new Error(String(msg.error || "Draw.io render failed")));
                    }
                }
            };

            window.addEventListener("message", this._messageHandler);
            iframe.src = SANDBOX_URL;
            this._iframe = iframe;
            document.body.appendChild(iframe);
        });
        return this._iframeReadyPromise;
    }

    private _getDb(): Promise<IDBPDatabase | null> {
        if (this._dbPromise) {
            return this._dbPromise;
        }
        if (typeof indexedDB === "undefined") {
            this._dbPromise = Promise.resolve(null);
            return this._dbPromise;
        }
        this._dbPromise = openDB(IDB_NAME, 1, {
            upgrade(db) {
                if (!db.objectStoreNames.contains(IDB_STORE)) {
                    const store = db.createObjectStore(IDB_STORE, { keyPath: "key" });
                    store.createIndex("lastAccessed", "lastAccessed");
                }
            },
        }).catch((err) => {
            log.warning("IndexedDB unavailable for draw.io render cache; falling back to memory", err);
            return null;
        });
        return this._dbPromise;
    }

    private async _readFromIdb(key: string): Promise<StoredRenderRecord | null> {
        try {
            const db = await this._getDb();
            if (!db) return null;
            const rec = (await db.get(IDB_STORE, key)) as StoredRenderRecord | undefined;
            if (!rec) return null;
            rec.lastAccessed = Date.now();
            void db.put(IDB_STORE, rec).catch(() => undefined);
            return rec;
        } catch {
            return null;
        }
    }

    private async _deleteFromIdb(key: string): Promise<void> {
        try {
            const db = await this._getDb();
            if (!db) return;
            await db.delete(IDB_STORE, key);
        } catch {
            // ignore
        }
    }

    private async _writeToIdb(record: StoredRenderRecord): Promise<void> {
        try {
            const db = await this._getDb();
            if (!db) return;
            await db.put(IDB_STORE, record);
            const count = await db.count(IDB_STORE);
            if (count > MAX_IDB_ENTRIES) {
                const tx = db.transaction(IDB_STORE, "readwrite");
                const index = tx.store.index("lastAccessed");
                let toDelete = count - MAX_IDB_ENTRIES;
                let cursor = await index.openCursor();
                while (cursor && toDelete > 0) {
                    await cursor.delete();
                    toDelete--;
                    cursor = await cursor.continue();
                }
                await tx.done;
            }
        } catch (err) {
            log.warning("Failed writing draw.io render cache entry to IndexedDB", err);
        }
    }
}

export const drawioRenderService = new DrawioRenderService();
