/**
 * Phone-side XMPP signaling + WebRTC PeerLink session.
 *
 * Mirrors Vii Phone's proven pairing/reconnection architecture, adapted for
 * Pamet's data-only channels (`config-sync`, `rpc`, and dynamic `project:<id>`).
 */

import {
  acceptPairingConfirmation,
  type PairingOffer,
  pairingRequest,
} from "sivkit/peers/pairing";
import type { LinkStatus, Signal } from "sivkit/peers/peerLink";
import type { TrustedDevice, TrustStore } from "sivkit/peers/trust";
import {
  type Account,
  type Envelope,
  type SignalingStatus,
  XmppSignaling,
} from "sivkit/peers/xmppSignaling";
import { loadIdentity } from "@/shared/identity";
import {
  CONFIG_SYNC_CHANNEL,
  createPametDataLink,
  type PametDataLink,
  projectChannelLabel,
  RPC_CHANNEL,
} from "@/shared/linkChannels";

const PAIRING_STORAGE_KEY = "pamet_phone_pairing_v1";

export type Pairing = { account: Account; desktop: TrustedDevice };

export function loadPairing(): Pairing | null {
  try {
    const raw = localStorage.getItem(PAIRING_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (parsed?.account?.service && parsed?.account?.account && parsed?.desktop?.publicKey) {
      return parsed as Pairing;
    }
    return null;
  } catch {
    return null;
  }
}

export function savePairing(pairing: Pairing): void {
  localStorage.setItem(PAIRING_STORAGE_KEY, JSON.stringify(pairing));
}

export function forgetPairing(): void {
  localStorage.removeItem(PAIRING_STORAGE_KEY);
}

const deviceName = (): string =>
  /Android [^;]*; ([^;)]+)/.exec(navigator.userAgent)?.[1]?.replace(/ Build\/.*/, "") ??
  "Pamet Mobile";

export type PhoneSessionCallbacks = {
  log: (line: string) => void;
  onDataChannel: (channel: RTCDataChannel) => void;
  onPaired?: (pairing: Pairing) => void;
  onSignalingStatus?: (status: SignalingStatus) => void;
  onLinkStatus?: (status: LinkStatus) => void;
};

export type PhoneSessionHandle = {
  stop: () => void;
  openProjectChannel: (projectId: string) => void;
  closeProjectChannel: (projectId: string) => void;
  reopenRpcChannel: () => void;
  reconnect: () => void;
};

export function startPhoneSession(
  pairingText: string,
  callbacks: PhoneSessionCallbacks,
): PhoneSessionHandle {
  let stopFn = () => {};
  let link: PametDataLink | null = null;
  let activeProjectId: string | null = null;
  let stopped = false;

  connect(pairingText, callbacks).then(
    (connected) => {
      if (stopped) {
        connected.stop();
        return;
      }
      stopFn = connected.stop;
      link = connected.link;
      if (activeProjectId) {
        link.openDataChannel(projectChannelLabel(activeProjectId));
      }
    },
    (error) => callbacks.log(`session error: ${error}`),
  );

  return {
    stop: () => {
      stopped = true;
      activeProjectId = null;
      link = null;
      stopFn();
    },
    openProjectChannel: (projectId: string) => {
      if (stopped) return;
      if (activeProjectId && activeProjectId !== projectId) {
        link?.closeDataChannel(projectChannelLabel(activeProjectId));
      }
      activeProjectId = projectId;
      link?.openDataChannel(projectChannelLabel(projectId));
    },
    closeProjectChannel: (projectId: string) => {
      if (activeProjectId === projectId) activeProjectId = null;
      link?.closeDataChannel(projectChannelLabel(projectId));
    },
    reopenRpcChannel: () => {
      if (stopped) return;
      link?.openDataChannel(RPC_CHANNEL);
    },
    reconnect: () => {
      if (stopped || !link) return;
      link.start();
      if (activeProjectId) {
        link.openDataChannel(projectChannelLabel(activeProjectId));
      }
    },
  };
}

async function connect(
  pairingText: string,
  callbacks: PhoneSessionCallbacks,
): Promise<{ stop: () => void; link: PametDataLink }> {
  const { log, onDataChannel, onPaired, onSignalingStatus, onLinkStatus } = callbacks;
  const identity = await loadIdentity();
  const offer = pairingText.trim() ? (JSON.parse(pairingText) as PairingOffer) : null;
  if (offer) forgetPairing();

  const account: Account | undefined = offer
    ? { service: offer.service, account: offer.account, password: offer.password }
    : loadPairing()?.account;
  if (!account) {
    throw new Error("Scan the pairing QR code from Pamet Desktop");
  }

  const fail = (error: unknown) => log(`error: ${error}`);

  const trust: TrustStore = {
    get: async (key) => {
      const desktop = loadPairing()?.desktop;
      return desktop?.publicKey === key ? desktop : undefined;
    },
    save: async (desktop) => {
      if (offer || loadPairing()?.desktop.publicKey === desktop.publicKey) {
        const nextPairing: Pairing = { account, desktop };
        savePairing(nextPairing);
      }
    },
  };

  async function onUnknownSender(envelope: Envelope) {
    const desktop = offer && (await acceptPairingConfirmation(identity, trust, offer, envelope));
    if (!desktop) {
      log("ignored message from unknown key");
      return;
    }
    const nextPairing: Pairing = { account: account!, desktop };
    savePairing(nextPairing);
    log(`paired with ${desktop.name}`);
    onPaired?.(nextPairing);
    link.start();
  }

  function onDesktopOnline() {
    if (loadPairing()) {
      link.start();
      return;
    }
    if (!offer) return;
    pairingRequest(identity, offer, deviceName()).then((request) => {
      xmpp.sendEnvelope(request);
      log("sent pairing request");
    }, fail);
  }

  const link = createPametDataLink({
    send: (signal: Signal) => {
      const desktop = loadPairing()?.desktop;
      if (desktop) xmpp.send(desktop.publicKey, signal).catch(fail);
    },
    log,
    getIceServers: () => xmpp.discoverIceServers(),
    onStatus: (status) => {
      log(`link: ${status}`);
      onLinkStatus?.(status);
    },
    onDataChannel: (channel) => {
      if (
        channel.label === CONFIG_SYNC_CHANNEL ||
        channel.label === RPC_CHANNEL ||
        channel.label.startsWith("project:")
      ) {
        onDataChannel(channel);
      }
    },
  });

  const xmpp = new XmppSignaling(account, "phone", "desktop", identity, trust, {
    log,
    onStatus: (status) => {
      log(`signaling: ${status}`);
      onSignalingStatus?.(status);
    },
    onPeerOnline: onDesktopOnline,
    onMessage: (_desktop, message) => {
      const signal = message as Signal;
      if (signal.type === "answer") link.receive(signal);
    },
    onUnknownSender,
  });

  return {
    link,
    stop: () => {
      link.close();
      xmpp.disconnect();
    },
  };
}
