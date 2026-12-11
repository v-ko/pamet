import type { SessionEvent } from "@shared/model/types";

/**
 * Per-session buffered event stream flushed atomically when the reader sends
 * feedback (either to a waiting MCP client OR into the next ACP prompt!).
 */
export class SessionEventStream {
  private events: SessionEvent[] = [];

  constructor(initial?: SessionEvent[]) {
    if (initial?.length) {
      this.events = [...initial];
    }
  }

  push(event: SessionEvent): void {
    if (event.type === "anchor.ambiguous") {
      this.events = this.events.filter(
        (e) =>
          !(
            e.type === "anchor.ambiguous" &&
            e.id === event.id &&
            e.field === event.field
          ),
      );
    } else if (event.type === "anchor.broken") {
      this.events = this.events.filter(
        (e) => !(e.type === "anchor.broken" && e.id === event.id),
      );
    } else if (event.type === "blocks.outdated") {
      this.events = this.events.filter((e) => e.type !== "blocks.outdated");
    }
    this.events.push(event);
  }

  clearSuggestionWarnings(ids: readonly string[]): void {
    const idSet = new Set(ids);
    this.events = this.events.filter((e) => {
      if (e.type === "anchor.ambiguous" || e.type === "anchor.broken") {
        return !idSet.has(e.id);
      }
      return true;
    });
  }

  peek(): readonly SessionEvent[] {
    return this.events;
  }

  flush(): SessionEvent[] {
    const out = this.events;
    this.events = [];
    return out;
  }

  serialize(): SessionEvent[] {
    return [...this.events];
  }
}
