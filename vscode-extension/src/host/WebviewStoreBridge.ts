/**
 * Bridges an authoritative host SivKit `InMemoryStore` to attached VS Code webviews.
 *
 * - On `ready`, sends a complete `store.snapshot` so reconnects/restarts never get stuck.
 * - On every store mutation (`addOnChangesCallback`), broadcasts incremental `store.delta`.
 */

import type { InMemoryStore } from "sivkit/storage/domain-store/InMemoryStore";
import type { Delta } from "sivkit/model/Delta";
import { dumpToDict } from "sivkit/model/Entity";
import type {
  HostToWebviewMessage,
  SerializedEntityRecord,
} from "@shared/model/protocol";

export interface WebviewTransport {
  postMessage(message: HostToWebviewMessage): void | PromiseLike<unknown>;
}

export class WebviewStoreBridge {
  private readonly transports = new Set<WebviewTransport>();
  private seq = 0;
  private unsubStore: (() => void) | null = null;

  constructor(
    private readonly sessionName: string,
    private readonly store: InMemoryStore,
  ) {
    const callback = (delta: Delta) => {
      if (delta.isEmpty()) return;
      const prevSeq = this.seq;
      const nextSeq = ++this.seq;
      if (this.transports.size === 0) return;
      const msg: HostToWebviewMessage = {
        type: "store.delta",
        session: this.sessionName,
        prevSeq,
        seq: nextSeq,
        delta: delta.data,
      };
      for (const transport of this.transports) {
        try {
          Promise.resolve(transport.postMessage(msg)).catch(() => {
            // Ignore disposed webview transport; cleaned up on dispose.
          });
        } catch {
          // Ignore disposed webview transport; cleaned up on dispose.
        }
      }
    };
    this.store.addOnChangesCallback(callback);
    this.unsubStore = () => {
      this.store.removeOnChangesCallback(callback);
    };
  }

  attach(transport: WebviewTransport): () => void {
    this.transports.add(transport);
    return () => {
      this.transports.delete(transport);
    };
  }

  sendSnapshot(transport?: WebviewTransport): void {
    const entities: SerializedEntityRecord[] = [];
    for (const entity of this.store.find({})) {
      const ctor = entity.constructor as { _typeName?: string };
      entities.push({
        typeName: ctor._typeName ?? entity.constructor.name,
        data: dumpToDict(entity) as unknown as Record<string, unknown>,
      });
    }
    const msg: HostToWebviewMessage = {
      type: "store.snapshot",
      session: this.sessionName,
      seq: this.seq,
      entities,
    };
    if (transport) {
      try {
        Promise.resolve(transport.postMessage(msg)).catch(() => {
          // ignore disposed webview
        });
      } catch {
        // ignore disposed webview
      }
      return;
    }
    for (const t of this.transports) {
      try {
        Promise.resolve(t.postMessage(msg)).catch(() => {
          // ignore
        });
      } catch {
        // ignore
      }
    }
  }

  dispose(): void {
    this.unsubStore?.();
    this.unsubStore = null;
    this.transports.clear();
  }
}
