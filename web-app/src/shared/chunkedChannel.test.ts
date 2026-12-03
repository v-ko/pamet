import { ChunkedDataChannel, type MinimalDataChannel } from "./chunkedChannel";
import { PametRpcClient, chunkedDataChannelRpcTransport } from "./rpcClient";

class FakeDataChannel implements MinimalDataChannel {
  readyState: RTCDataChannelState = "open";
  bufferedAmount = 0;
  bufferedAmountLowThreshold = 0;

  peer: FakeDataChannel | null = null;
  sentFrames: string[] = [];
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
    for (const cb of this.listeners.get(type) ?? []) {
      cb(ev);
    }
  }

  send(data: string): void {
    if (this.readyState !== "open") {
      throw new Error("channel not open");
    }
    this.sentFrames.push(data);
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

describe("ChunkedDataChannel & PametRpcClient", () => {
  test("passes small messages untouched, chunks large payloads, and escapes literal chunk-prefix payloads", () => {
    const [rawA, rawB] = FakeDataChannel.pair();
    const a = new ChunkedDataChannel(rawA);
    const b = new ChunkedDataChannel(rawB);

    const received: string[] = [];
    b.onMessage = (msg) => received.push(msg);

    // Small normal message passes through as 1 frame
    a.send('{"type":"delta","delta":{}}');
    expect(rawA.sentFrames).toHaveLength(1);
    expect(received[0]).toBe('{"type":"delta","delta":{}}');

    // Large 40KB payload splits into multiple chunks and reassembles identically
    const large = JSON.stringify({ type: "full_state", blob: "x".repeat(40_000) });
    rawA.sentFrames = [];
    a.send(large);
    expect(rawA.sentFrames.length).toBeGreaterThan(3);
    expect(received[1]).toBe(large);

    // Literal message starting with the chunk prefix is wrapped and restored intact
    const sneaky = '{"__pchunk":1,"note":"literal user text"}';
    a.send(sneaky);
    expect(received[2]).toBe(sneaky);
  });

  test("queues outbound frames under backpressure and flushes when bufferedAmount drops", () => {
    const [rawA, rawB] = FakeDataChannel.pair();
    const a = new ChunkedDataChannel(rawA);
    const b = new ChunkedDataChannel(rawB);

    const received: string[] = [];
    b.onMessage = (msg) => received.push(msg);

    rawA.bufferedAmount = 2 * 1024 * 1024; // above 1 MiB high-water mark
    a.send("queued-1");
    a.send("queued-2");
    expect(received).toEqual([]);

    rawA.bufferedAmount = 0;
    rawA.emit("bufferedamountlow");
    expect(received).toEqual(["queued-1", "queued-2"]);
  });

  test("PametRpcClient resolves responses, propagates server errors, and rejects pending calls on disconnect", async () => {
    const [rawPhone, rawDesktop] = FakeDataChannel.pair();
    const desktopCh = new ChunkedDataChannel(rawDesktop);

    desktopCh.onMessage = (raw) => {
      const req = JSON.parse(raw);
      if (req.method === "ping") {
        desktopCh.send(JSON.stringify({ id: req.id, result: { ok: true, ts: 123 } }));
      } else if (req.method === "projects.open") {
        desktopCh.send(
          JSON.stringify({ id: req.id, error: { code: "not_found", message: "not found" } })
        );
      }
      // leave files.get unanswered to test disconnect rejection
    };

    const rpc = new PametRpcClient(chunkedDataChannelRpcTransport(rawPhone));
    await expect(rpc.ping()).resolves.toEqual({ ok: true, ts: 123 });
    await expect(rpc.openProject("missing")).rejects.toThrow("not found");

    const pending = rpc.getFile("p1", "img.png");
    rawPhone.close();
    await expect(pending).rejects.toThrow(/closed|disconnect/i);
  });

  test("fails explicitly and closes channel when receiving invalid/oversized chunk headers", () => {
    const [rawA, rawB] = FakeDataChannel.pair();
    const b = new ChunkedDataChannel(rawB);
    let errored = false;
    let closed = false;
    b.onError = () => {
      errored = true;
    };
    b.onClose = () => {
      closed = true;
    };

    rawA.send(JSON.stringify({ __pchunk: 1, id: 1, i: 0, n: 999_999, d: "x" }));
    expect(errored).toBe(true);
    expect(closed).toBe(true);
    expect(b.isOpen).toBe(false);
  });
});
