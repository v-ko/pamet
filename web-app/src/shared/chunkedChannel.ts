/**
 * Transparent message-chunking layer over RTCDataChannel.
 *
 * WebRTC SCTP implementations can enforce small maxMessageSize ceilings
 * (as low as 16 KiB on mobile WebViews). Pamet WSSS `full_state` snapshots
 * and base64 image RPC responses can easily exceed that limit. This wrapper
 * splits large strings into sequenced chunks with send-buffer backpressure
 * and reassembles them transparently on the receiving side.
 */

import type { SyncTransport } from "sivkit/storage/sync/SyncTransport";

export const CHUNK_PREFIX = '{"__pchunk":1,';
export const MAX_CHUNK_CHARS = 12_000;
export const MAX_MESSAGE_CHARS = 64 * 1024 * 1024;
export const MAX_CHUNKS_PER_MESSAGE = Math.ceil(MAX_MESSAGE_CHARS / MAX_CHUNK_CHARS);
const HIGH_WATER_BYTES = 1024 * 1024;
const LOW_WATER_BYTES = 256 * 1024;
const MAX_OUT_QUEUE_CHARS = 32 * 1024 * 1024;
const MAX_PARTIAL_CHARS = 64 * 1024 * 1024;
const MAX_INFLIGHT_MESSAGES = 64;

export interface MinimalDataChannel {
  readonly readyState: RTCDataChannelState;
  readonly bufferedAmount: number;
  bufferedAmountLowThreshold: number;
  send(data: string): void;
  close(): void;
  addEventListener(type: string, listener: (ev: any) => void): void;
  removeEventListener(type: string, listener: (ev: any) => void): void;
}

interface ChunkEnvelope {
  __pchunk: 1;
  id: number;
  i: number;
  n: number;
  d: string;
}

interface PartialMessage {
  total: number;
  received: number;
  receivedChars: number;
  parts: (string | undefined)[];
}

export class ChunkedDataChannel {
  private readonly channel: MinimalDataChannel;
  private readonly outQueue: string[] = [];
  private outQueueChars = 0;
  private readonly partials = new Map<number, PartialMessage>();
  private partialChars = 0;
  private nextMsgId = 1;
  private openNotified = false;
  private closeNotified = false;
  private disposed = false;

  private _onOpen: (() => void) | null = null;
  private _onMessage: ((data: string) => void) | null = null;
  private _onError: (() => void) | null = null;
  private _onClose: ((code: number, reason: string) => void) | null = null;

  private readonly handleOpen = () => {
    this.flush();
    this.notifyOpen();
  };

  private readonly handleMessage = (ev: MessageEvent) => {
    const raw = typeof ev.data === "string" ? ev.data : String(ev.data);
    this.receiveRaw(raw);
  };

  private readonly handleError = () => {
    this._onError?.();
  };

  private readonly handleClose = () => {
    this.outQueue.length = 0;
    this.outQueueChars = 0;
    this.partials.clear();
    this.partialChars = 0;
    this.notifyClose();
  };

  private readonly handleBufferedAmountLow = () => {
    this.flush();
  };

  constructor(channel: MinimalDataChannel) {
    this.channel = channel;
    try {
      channel.bufferedAmountLowThreshold = LOW_WATER_BYTES;
    } catch {
      // Some minimal test stubs may make this read-only.
    }
    channel.addEventListener("open", this.handleOpen);
    channel.addEventListener("message", this.handleMessage);
    channel.addEventListener("error", this.handleError);
    channel.addEventListener("close", this.handleClose);
    channel.addEventListener("bufferedamountlow", this.handleBufferedAmountLow);
  }

  get isOpen(): boolean {
    return !this.disposed && this.channel.readyState === "open";
  }

  get onOpen(): (() => void) | null {
    return this._onOpen;
  }

  set onOpen(cb: (() => void) | null) {
    this._onOpen = cb;
    if (cb && this.channel.readyState === "open" && !this.openNotified) {
      queueMicrotask(() => this.notifyOpen());
    }
  }

  get onMessage(): ((data: string) => void) | null {
    return this._onMessage;
  }

  set onMessage(cb: ((data: string) => void) | null) {
    this._onMessage = cb;
  }

  get onError(): (() => void) | null {
    return this._onError;
  }

  set onError(cb: (() => void) | null) {
    this._onError = cb;
  }

  get onClose(): ((code: number, reason: string) => void) | null {
    return this._onClose;
  }

  set onClose(cb: ((code: number, reason: string) => void) | null) {
    this._onClose = cb;
    if (cb && this.channel.readyState === "closed" && !this.closeNotified) {
      queueMicrotask(() => this.notifyClose());
    }
  }

  send(data: string): void {
    if (this.disposed || this.channel.readyState !== "open") {
      throw new Error("ChunkedDataChannel is not open");
    }
    if (data.length > MAX_MESSAGE_CHARS) {
      const err = new Error(
        `Message size (${data.length} chars) exceeds maximum (${MAX_MESSAGE_CHARS} chars)`,
      );
      this.failAndClose();
      throw err;
    }
    if (data.length <= MAX_CHUNK_CHARS && !data.startsWith(CHUNK_PREFIX)) {
      this.enqueueFrame(data);
      return;
    }
    const id = this.nextMsgId++;
    const total = Math.max(1, Math.ceil(data.length / MAX_CHUNK_CHARS));
    if (total > MAX_CHUNKS_PER_MESSAGE) {
      const err = new Error(
        `Chunk count (${total}) exceeds maximum (${MAX_CHUNKS_PER_MESSAGE})`,
      );
      this.failAndClose();
      throw err;
    }
    for (let i = 0; i < total; i++) {
      const slice = data.slice(i * MAX_CHUNK_CHARS, (i + 1) * MAX_CHUNK_CHARS);
      const envelope: ChunkEnvelope = { __pchunk: 1, id, i, n: total, d: slice };
      this.enqueueFrame(JSON.stringify(envelope));
    }
  }

  close(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.outQueue.length = 0;
    this.outQueueChars = 0;
    this.partials.clear();
    this.partialChars = 0;
    this.detach();
    if (this.channel.readyState === "open" || this.channel.readyState === "connecting") {
      this.channel.close();
    }
    this.notifyClose();
  }

  private failAndClose(): void {
    this._onError?.();
    this.close();
  }

  private detach(): void {
    this.channel.removeEventListener("open", this.handleOpen);
    this.channel.removeEventListener("message", this.handleMessage);
    this.channel.removeEventListener("error", this.handleError);
    this.channel.removeEventListener("close", this.handleClose);
    this.channel.removeEventListener("bufferedamountlow", this.handleBufferedAmountLow);
  }

  private enqueueFrame(frame: string): void {
    if (this.outQueueChars + frame.length > MAX_OUT_QUEUE_CHARS) {
      this.failAndClose();
      throw new Error("ChunkedDataChannel outbound queue overflow");
    }
    this.outQueue.push(frame);
    this.outQueueChars += frame.length;
    this.flush();
  }

  private flush(): void {
    if (this.disposed || this.channel.readyState !== "open") return;
    while (this.outQueue.length > 0) {
      if (this.channel.bufferedAmount > HIGH_WATER_BYTES) {
        return;
      }
      const next = this.outQueue.shift()!;
      this.outQueueChars = Math.max(0, this.outQueueChars - next.length);
      this.channel.send(next);
    }
  }

  private receiveRaw(raw: string): void {
    if (!raw.startsWith(CHUNK_PREFIX)) {
      this._onMessage?.(raw);
      return;
    }
    let env: ChunkEnvelope;
    try {
      env = JSON.parse(raw) as ChunkEnvelope;
    } catch {
      this._onMessage?.(raw);
      return;
    }
    if (
      env.__pchunk !== 1 ||
      typeof env.id !== "number" ||
      typeof env.i !== "number" ||
      typeof env.n !== "number" ||
      typeof env.d !== "string" ||
      !Number.isInteger(env.i) ||
      !Number.isInteger(env.n) ||
      env.n < 1 ||
      env.n > MAX_CHUNKS_PER_MESSAGE ||
      env.i < 0 ||
      env.i >= env.n
    ) {
      // Fail explicitly rather than silently dropping frames and stalling sync.
      this.failAndClose();
      return;
    }
    if (env.n === 1) {
      this._onMessage?.(env.d);
      return;
    }
    let entry = this.partials.get(env.id);
    if (!entry) {
      if (this.partials.size >= MAX_INFLIGHT_MESSAGES) {
        this.failAndClose();
        return;
      }
      entry = { total: env.n, received: 0, receivedChars: 0, parts: new Array(env.n) };
      this.partials.set(env.id, entry);
    }
    if (entry.total !== env.n) {
      this.failAndClose();
      return;
    }
    if (entry.parts[env.i] === undefined) {
      if (this.partialChars + env.d.length > MAX_PARTIAL_CHARS) {
        this.failAndClose();
        return;
      }
      entry.parts[env.i] = env.d;
      entry.received += 1;
      entry.receivedChars += env.d.length;
      this.partialChars += env.d.length;
    }
    if (entry.received === entry.total) {
      this.partials.delete(env.id);
      this.partialChars = Math.max(0, this.partialChars - entry.receivedChars);
      this._onMessage?.(entry.parts.join(""));
    }
  }

  private notifyOpen(): void {
    if (this.openNotified || !this._onOpen || this.channel.readyState !== "open") return;
    this.openNotified = true;
    this._onOpen();
  }

  private notifyClose(): void {
    if (this.closeNotified || !this._onClose) return;
    this.closeNotified = true;
    this._onClose(1000, "");
  }
}

export function chunkedSyncTransport(channel: MinimalDataChannel): SyncTransport {
  const wrapped = new ChunkedDataChannel(channel);
  return {
    get isOpen() {
      return wrapped.isOpen;
    },
    get onOpen() {
      return wrapped.onOpen;
    },
    set onOpen(cb) {
      wrapped.onOpen = cb;
    },
    get onMessage() {
      return wrapped.onMessage;
    },
    set onMessage(cb) {
      wrapped.onMessage = cb;
    },
    get onError() {
      return wrapped.onError;
    },
    set onError(cb) {
      wrapped.onError = cb;
    },
    get onClose() {
      return wrapped.onClose;
    },
    set onClose(cb) {
      wrapped.onClose = cb;
    },
    send(data: string) {
      wrapped.send(data);
    },
    close() {
      wrapped.close();
    },
  };
}
