import { registerEntityClasses } from "@/app/entityRegistrationHack";
import { CardNote } from "@/model/CardNote";
import { ScriptNote } from "@/model/ScriptNote";
import { Page } from "@/model/Page";
import { dumpToDict, getSchemaVersion } from "sivkit/model/Entity";
import { Point2D } from "sivkit/primitives/Point2D";
import { Rectangle } from "sivkit/primitives/Rectangle";
import {
  chunkedSyncTransport,
  type MinimalDataChannel,
} from "@/shared/chunkedChannel";
import { chunkedDataChannelRpcTransport, PametRpcClient } from "@/shared/rpcClient";
import { PhoneViewState } from "./phoneViewState";
import { MobileSyncController } from "./mobileSync";
import {
  commitNoteGeometry,
  createArrowBetweenNotes,
  createTextNoteAt,
  deleteNote,
  isSafeExternalUrl,
  updateNoteContentAndStyle,
} from "./mobileActions";

registerEntityClasses();

class FakeDataChannel implements MinimalDataChannel {
  readyState: RTCDataChannelState = "open";
  bufferedAmount = 0;
  bufferedAmountLowThreshold = 0;
  peer: FakeDataChannel | null = null;
  private listeners = new Map<string, Set<(ev: any) => void>>();

  static pair(): [FakeDataChannel, FakeDataChannel] {
    const a = new FakeDataChannel();
    const b = new FakeDataChannel();
    a.peer = b;
    b.peer = a;
    return [a, b];
  }

  addEventListener(type: string, listener: (ev: any) => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(type: string, listener: (ev: any) => void): void {
    this.listeners.get(type)?.delete(listener);
  }

  emit(type: string, ev: any = {}): void {
    for (const cb of this.listeners.get(type) ?? []) cb(ev);
  }

  send(data: string): void {
    this.peer?.emit("message", { data });
  }

  close(): void {
    if (this.readyState === "closed") return;
    this.readyState = "closed";
    this.emit("close", {});
    if (this.peer && this.peer.readyState !== "closed") {
      this.peer.readyState = "closed";
      this.peer.emit("close", {});
    }
  }
}

describe("MobileSyncController & mobileActions", () => {
  test("hydrates PageViewState from WSSS full_state, pushes local edits, applies remote deltas, and supports undo/redo", async () => {
    const [phoneRaw, serverRaw] = FakeDataChannel.pair();
    const outboundMessages: any[] = [];
    let seq = 1;

    const now = "2026-01-01T00:00:00.000Z";
    const homePage = new Page({
      id: "page-home",
      parent_id: "",
      path: "home.canvas.html",
      created: now,
      modified: now,
    });
    const seedNote = CardNote.createNew({
      id: "note-seed",
      parent_id: homePage.id,
      geometry: [10, 20, 200, 100],
      content: { text: "Seed note from desktop" },
    });

    // Simulated authority WSSS endpoint on the desktop side over the same chunked transport
    const serverTransport = chunkedSyncTransport(serverRaw as unknown as RTCDataChannel);
    serverTransport.onMessage = (raw) => {
      const msg = JSON.parse(raw);
      outboundMessages.push(msg);
      if (msg.type === "delta") {
        serverTransport.send(JSON.stringify({ type: "ack", seq: msg.seq, server_seq: ++seq }));
      }
    };

    const state = new PhoneViewState();
    const sync = new MobileSyncController(state);

    // Attach project channel and send authoritative full_state
    sync.attachProjectChannel("proj-1", phoneRaw as unknown as RTCDataChannel);
    serverTransport.send(
      JSON.stringify({
        type: "full_state",
        seq,
        schema_version: getSchemaVersion(),
        entities: [dumpToDict(homePage), dumpToDict(seedNote)],
      }),
    );

    // Wait for async initialize() promise to settle
    await new Promise((r) => setTimeout(r, 30));

    expect(state.projectSyncError).toBeNull();
    expect(state.projectSyncPhase).toBe("live");
    expect(state.pages.map((p) => p.id)).toEqual(["page-home"]);
    expect(state.currentPageVS?.noteViewStatesById.has("note-seed")).toBe(true);

    // Local mobile edit: create a note, update text, move it, connect arrow
    const created = createTextNoteAt(sync, new Point2D([300, 200]), "Phone idea");
    expect(created).not.toBeNull();
    expect(state.currentPageVS?.noteViewStatesById.has(created!.id)).toBe(true);

    updateNoteContentAndStyle(sync, created!.id, { text: "Updated phone idea" });
    commitNoteGeometry(sync, created!.id, new Rectangle([320, 220, 240, 120]));
    const arrow = createArrowBetweenNotes(sync, "note-seed", created!.id);
    expect(arrow).not.toBeNull();
    expect(state.currentPageVS?.arrowViewStatesById.has(arrow!.id)).toBe(true);

    // Verify outbound WSSS deltas were sent to desktop
    expect(outboundMessages.some((m) => m.type === "delta")).toBe(true);

    // Undo removes arrow, redo restores it
    expect(state.canUndo).toBe(true);
    expect(sync.undo()).toBe(true);
    expect(state.currentPageVS?.arrowViewStatesById.has(arrow!.id)).toBe(false);
    expect(sync.redo()).toBe(true);
    expect(state.currentPageVS?.arrowViewStatesById.has(arrow!.id)).toBe(true);

    // Remote desktop delta adds another note live into PageViewState
    const desktopNote = CardNote.createNew({
      id: "note-remote",
      parent_id: homePage.id,
      geometry: [500, 100, 180, 90],
      content: { text: "Live from desktop" },
    });
    seq += 10;
    serverTransport.send(
      JSON.stringify({
        type: "delta",
        seq,
        delta: {
          "c-remote": [desktopNote.id, {}, dumpToDict(desktopNote)],
        },
      }),
    );
    await new Promise((r) => setTimeout(r, 10));
    expect(state.currentPageVS?.noteViewStatesById.has("note-remote")).toBe(true);

    // Deleting a note also cleans up attached arrows atomically (single undo restores both)
    deleteNote(sync, created!.id);
    expect(state.currentPageVS?.noteViewStatesById.has(created!.id)).toBe(false);
    expect(state.currentPageVS?.arrowViewStatesById.has(arrow!.id)).toBe(false);
    expect(sync.undo()).toBe(true);
    expect(state.currentPageVS?.noteViewStatesById.has(created!.id)).toBe(true);
    expect(state.currentPageVS?.arrowViewStatesById.has(arrow!.id)).toBe(true);

    // Moving or editing a ScriptNote preserves its subclass instead of turning it into CardNote
    const scriptNote = new ScriptNote({
      id: "note-script",
      parent_id: homePage.id,
      geometry: [100, 100, 180, 90],
      content: { text: "Run build" },
      style: { color_role: "onSurface", background_color_role: "surface" },
      metadata: {},
      created: now,
      modified: now,
    });
    seq += 1;
    serverTransport.send(
      JSON.stringify({
        type: "delta",
        seq,
        delta: { "c-script": [scriptNote.id, {}, dumpToDict(scriptNote)] },
      }),
    );
    await new Promise((r) => setTimeout(r, 10));
    expect(commitNoteGeometry(sync, scriptNote.id, new Rectangle([120, 130, 180, 90]))).toBe(true);
    expect(sync.projectStore.findOne({ id: scriptNote.id })).toBeInstanceOf(ScriptNote);

    // Remote delta moving a note to another page removes it from the active PageViewState
    const otherPage = new Page({
      id: "page-other",
      parent_id: "",
      path: "other.canvas.html",
      created: now,
      modified: now,
    });
    const movedRemote = dumpToDict(desktopNote);
    movedRemote.parent_id = otherPage.id;
    seq += 1;
    serverTransport.send(
      JSON.stringify({
        type: "delta",
        seq,
        delta: {
          "c-p2": [otherPage.id, {}, dumpToDict(otherPage)],
          "c-move": [desktopNote.id, { parent_id: homePage.id }, { parent_id: otherPage.id }],
        },
      }),
    );
    await new Promise((r) => setTimeout(r, 10));
    expect(state.currentPageVS?.noteViewStatesById.has(desktopNote.id)).toBe(false);

    // Reconnecting on the same page preserves the user's viewport center & height
    state.currentPageVS!.viewportCenter = new Point2D([420, -180]);
    state.currentPageVS!.viewportHeight = 45;
    const [phoneRaw2, serverRaw2] = FakeDataChannel.pair();
    const serverTransport2 = chunkedSyncTransport(serverRaw2 as unknown as RTCDataChannel);
    sync.attachProjectChannel("proj-1", phoneRaw2 as unknown as RTCDataChannel);
    serverTransport2.send(
      JSON.stringify({
        type: "full_state",
        seq: seq + 5,
        schema_version: getSchemaVersion(),
        entities: [dumpToDict(homePage), dumpToDict(seedNote)],
      }),
    );
    await new Promise((r) => setTimeout(r, 30));
    expect(state.currentPageVS?.viewportCenter.x).toBe(420);
    expect(state.currentPageVS?.viewportCenter.y).toBe(-180);
    expect(state.currentPageVS?.viewportHeight).toBe(45);

    sync.dispose();
  });

  test("RPC client flushes queued calls on open, rejects on close, read-only guards non-live phases, and URL guard blocks javascript:", async () => {
    const [phoneRaw, serverRaw] = FakeDataChannel.pair();
    phoneRaw.readyState = "connecting";
    serverRaw.readyState = "connecting";

    let openedCalled = false;
    let closedCalled = false;
    const phoneTransport = chunkedDataChannelRpcTransport(phoneRaw as unknown as RTCDataChannel);
    const serverTransport = chunkedSyncTransport(serverRaw as unknown as RTCDataChannel);
    serverTransport.onMessage = (raw) => {
      const req = JSON.parse(raw);
      if (req.method === "ping") {
        serverTransport.send(JSON.stringify({ id: req.id, ok: true, result: { pong: true } }));
      }
    };

    const client = new PametRpcClient(phoneTransport, {
      onOpen: () => {
        openedCalled = true;
      },
      onClose: () => {
        closedCalled = true;
      },
    });

    // Queue call before channel opens -> must flush once open fires
    const pingPromise = client.call<{ pong: boolean }>("ping");
    phoneRaw.readyState = "open";
    serverRaw.readyState = "open";
    phoneRaw.emit("open");
    await expect(pingPromise).resolves.toEqual({ pong: true });
    expect(openedCalled).toBe(true);

    // Pending call rejects immediately when channel closes
    const hangPromise = client.call("neverReplies");
    phoneRaw.close();
    await expect(hangPromise).rejects.toThrow(/closed/i);
    expect(closedCalled).toBe(true);

    // Edits are only writable in "live" phase; syncing/error/idle/cached/offline are read-only
    const state = new PhoneViewState();
    for (const phase of ["idle", "cached", "syncing", "offline", "error"] as const) {
      state.projectSyncPhase = phase;
      expect(state.isReadOnlyCache).toBe(true);
    }
    state.projectSyncPhase = "live";
    expect(state.isReadOnlyCache).toBe(false);

    // External URL safety guard
    expect(isSafeExternalUrl("https://example.com/note")).toBe(true);
    expect(isSafeExternalUrl("mailto:test@example.com")).toBe(true);
    expect(isSafeExternalUrl("javascript:alert(1)")).toBe(false);
    expect(isSafeExternalUrl("data:text/html,<script>alert(1)</script>")).toBe(false);
  });
});
