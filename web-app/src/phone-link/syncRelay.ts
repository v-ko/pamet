/**
 * Relays messages between a chunked WebRTC RTCDataChannel and a local Pamet
 * DesktopServer WebSocket endpoint.
 */

import { ChunkedDataChannel } from "../shared/chunkedChannel";
import { WS_AUTH_SUBPROTOCOL } from "../shared/rpcClient";

type Log = (line: string) => void;

const SESSION_ACTIVE_CLOSE_CODE = 4409;
const MAX_BUSY_RETRIES = 10;
const BUSY_RETRY_MS = 100;
const MAX_RELAY_QUEUE_CHARS = 16 * 1024 * 1024;

export function relayDataChannel(
  channel: RTCDataChannel,
  wsBaseUrl: string,
  wsPath: string,
  apiToken: string,
  log: Log,
  onStopped?: () => void,
): () => void {
  const url = `${wsBaseUrl.replace(/\/$/, "")}${wsPath}`;
  const label = channel.label || wsPath;
  const chunked = new ChunkedDataChannel(channel);
  const queued: string[] = [];
  let queuedChars = 0;
  let ws: WebSocket | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let retries = 0;
  let closed = false;

  const stop = () => {
    if (closed) return;
    closed = true;
    clearTimeout(retryTimer);
    queued.length = 0;
    queuedChars = 0;
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
      ws.close();
    }
    ws = null;
    chunked.close();
    onStopped?.();
  };

  const openWs = () => {
    if (closed || !chunked.isOpen) return;
    const socket = new WebSocket(url, [WS_AUTH_SUBPROTOCOL, apiToken]);
    ws = socket;

    socket.onopen = () => {
      if (closed || ws !== socket) return;
      retries = 0;
      log(`${label} relay connected`);
      for (const msg of queued) socket.send(msg);
      queued.length = 0;
      queuedChars = 0;
    };

    socket.onmessage = (event) => {
      if (closed || ws !== socket) return;
      if (chunked.isOpen) {
        const text = typeof event.data === "string" ? event.data : String(event.data);
        try {
          chunked.send(text);
        } catch (err) {
          log(`${label} channel send failed: ${err}`);
          stop();
        }
      }
    };

    socket.onerror = () => {
      if (closed || ws !== socket) return;
      log(`${label} relay error`);
    };

    socket.onclose = (event) => {
      if (closed || ws !== socket) return;
      ws = null;
      if (event.code === SESSION_ACTIVE_CLOSE_CODE && retries < MAX_BUSY_RETRIES) {
        retries += 1;
        retryTimer = setTimeout(openWs, BUSY_RETRY_MS);
        return;
      }
      log(`${label} relay closed (${event.code})`);
      stop();
    };
  };

  chunked.onMessage = (data) => {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(data);
    } else {
      if (queuedChars + data.length > MAX_RELAY_QUEUE_CHARS) {
        log(`${label} relay inbound queue overflow; closing`);
        stop();
        return;
      }
      queued.push(data);
      queuedChars += data.length;
    }
  };

  chunked.onError = () => {
    log(`${label} channel error`);
    stop();
  };

  chunked.onClose = () => {
    stop();
  };

  chunked.onOpen = () => {
    openWs();
  };

  return stop;
}
