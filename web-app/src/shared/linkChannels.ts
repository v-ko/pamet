import { type LinkStatus, PeerLink, type Signal } from "sivkit/peers/peerLink";

export const CONFIG_SYNC_CHANNEL = "config-sync";
export const RPC_CHANNEL = "rpc";
export const PROJECT_CHANNEL_PREFIX = "project:";

const VALID_PROJECT_ID_RE = /^[a-z0-9-]+$/;

export function projectChannelLabel(projectId: string): string {
  return `${PROJECT_CHANNEL_PREFIX}${projectId}`;
}

export function parseProjectChannelLabel(label: string): string | null {
  if (!label.startsWith(PROJECT_CHANNEL_PREFIX)) return null;
  const projectId = label.slice(PROJECT_CHANNEL_PREFIX.length);
  return VALID_PROJECT_ID_RE.test(projectId) ? projectId : null;
}

export type PametDataLink = {
  start: () => void;
  receive: (signal: Signal) => void;
  openDataChannel: (label: string) => RTCDataChannel | null;
  closeDataChannel: (label: string) => void;
  close: () => void;
};

export type PametDataLinkOptions = {
  send: (signal: Signal) => void;
  log: (line: string) => void;
  getIceServers?: () => Promise<RTCIceServer[]>;
  onDataChannel: (channel: RTCDataChannel) => void;
  onStatus?: (status: LinkStatus) => void;
};

const FALLBACK_ICE_SERVERS: RTCIceServer[] = [{ urls: "stun:stun.l.google.com:19302" }];

export function createPametDataLink(options: PametDataLinkOptions): PametDataLink {
  const fail = (error: unknown) => options.log(`error: ${error}`);

  const link = new PeerLink({
    send: options.send,
    log: options.log,
    getIceServers: async () => {
      const discovered = options.getIceServers ? await options.getIceServers() : [];
      if (discovered.length > 0) return discovered;
      options.log("using fallback STUN server");
      return FALLBACK_ICE_SERVERS;
    },
    onStatus: (status) => {
      options.log(`link ${status}`);
      options.onStatus?.(status);
    },
    onDataChannel: options.onDataChannel,
  });

  async function start() {
    if (link.connected) return;
    await link.call([], [CONFIG_SYNC_CHANNEL, RPC_CHANNEL]);
  }

  return {
    start: () => void start().catch(fail),
    receive: (signal) => void link.receive(signal).catch(fail),
    openDataChannel: (label) => link.openDataChannel(label),
    closeDataChannel: (label) => link.closeDataChannel(label),
    close: () => link.close(),
  };
}
