import {
  acceptPairingRequest,
  PairingCode,
  type PairingConfirmation,
  type PairingOffer,
} from "sivkit/peers/pairing";
import type { Signal } from "sivkit/peers/peerLink";
import type { TrustedDevice, TrustStore } from "sivkit/peers/trust";
import { type Account, type Envelope, XmppSignaling } from "sivkit/peers/xmppSignaling";
import { loadIdentity } from "../shared/identity";
import {
  createPametDataLink,
  parseProjectChannelLabel,
  RPC_CHANNEL,
} from "../shared/linkChannels";
import { relayDataChannel } from "./syncRelay";

declare global {
  interface Window {
    __PAMET_PHONE_LINK__?: {
      apiUrl: string;
      wsUrl: string;
      apiToken: string;
    };
  }
}

interface LinkConfigResponse {
  account: Account | null;
  new_password: string | null;
  device: TrustedDevice | null;
  pairing: boolean;
}

type Log = (line: string) => void;

export async function startPhoneLink(log: Log): Promise<void> {
  const boot = window.__PAMET_PHONE_LINK__;
  if (!boot) {
    throw new Error("Missing window.__PAMET_PHONE_LINK__ boot config");
  }
  const { apiUrl, wsUrl, apiToken } = boot;
  const authHeaders = {
    Authorization: `Bearer ${apiToken}`,
    "Content-Type": "application/json",
  };

  async function postDesktop(path: string, body: object): Promise<void> {
    const res = await fetch(`${apiUrl}${path}`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      throw new Error(`Desktop answered ${res.status} on ${path}`);
    }
  }

  const reportStatus = (status: string) => {
    log(status);
    postDesktop("/phone/status", { status }).catch((err) =>
      console.error("Failed to report phone status", err),
    );
  };

  const cfgRes = await fetch(`${apiUrl}/phone/link-config`, {
    headers: { Authorization: `Bearer ${apiToken}` },
  });
  if (!cfgRes.ok) {
    throw new Error(`Failed to fetch /phone/link-config: ${cfgRes.status}`);
  }
  const cfg = (await cfgRes.json()) as LinkConfigResponse;
  if (!cfg.account) {
    reportStatus("XMPP account not configured");
    return;
  }

  const identity = await loadIdentity();
  const desktopName = "Pamet Desktop";
  let code: PairingCode | null = null;
  let phone: TrustedDevice | null = cfg.device;
  let password = cfg.account.password;
  let newPassword = cfg.new_password;
  const fail = (error: unknown) => reportStatus(`error: ${error}`);

  const trust: TrustStore = {
    get: async (key) => (phone?.publicKey === key ? phone : undefined),
    save: async (device) => {
      phone = device;
      await postDesktop("/phone/device", { device });
    },
  };

  async function onUnknownSender(envelope: Envelope) {
    const device = code && (await acceptPairingRequest(identity, trust, envelope, code));
    if (!device) {
      log("ignored a message from an unknown key");
      return;
    }
    await xmpp.send(device.publicKey, { type: "paired" } satisfies PairingConfirmation);
    code = null;
    reportStatus(`paired with ${device.name}`);
  }

  async function changePassword(pending: string) {
    if (password !== pending) await xmpp.changePassword(pending);
    password = pending;
    newPassword = null;
    log("changed XMPP password");
    await postDesktop("/phone/password-changed", {
      new_password: pending,
      service: cfg.account!.service,
      account: cfg.account!.account,
    }).catch(fail);
  }

  async function showOffer() {
    code = new PairingCode();
    const offer: PairingOffer = {
      service: cfg.account!.service,
      account: cfg.account!.account,
      password,
      publicKey: identity.publicKey,
      name: desktopName,
      code: code.text,
    };
    await postDesktop("/phone/pairing-text", { text: JSON.stringify(offer) });
    setTimeout(() => {
      if (!code) return;
      code = null;
      reportStatus("pairing code expired");
      postDesktop("/phone/pair/stop", {}).catch(fail);
    }, Math.max(0, code.expiresAt - Date.now()));
    reportStatus("waiting for phone to pair");
  }

  async function onOnline() {
    if (newPassword) await changePassword(newPassword);
    if (cfg.pairing && !code) {
      await showOffer();
    } else if (phone) {
      reportStatus(`ready (${phone.name})`);
    } else {
      reportStatus("online");
    }
  }

  const relays = new Map<string, () => void>();
  const resolveRelayPath = (label: string): string | null => {
    // Do not expose desktop writable config sync to the phone: project list
    // discovery goes through read-only RPC (`projects.list`) so a paired phone
    // cannot redefine tracked desktop project folders.
    if (label === RPC_CHANNEL) return "/phone/ws/rpc";
    const projectId = parseProjectChannelLabel(label);
    if (projectId) return `/phone/ws/project/${encodeURIComponent(projectId)}`;
    return null;
  };

  const link = createPametDataLink({
    send: (signal) => {
      if (phone) xmpp.send(phone.publicKey, signal).catch(fail);
    },
    log,
    getIceServers: () => xmpp.discoverIceServers(),
    onStatus: (status) => {
      if (status === "connected") {
        reportStatus(`connected (${phone?.name ?? "phone"})`);
      } else if (status === "offline" && phone) {
        reportStatus(`ready (${phone.name})`);
      }
    },
    onDataChannel: (channel) => {
      const wsPath = resolveRelayPath(channel.label);
      if (!wsPath) {
        log(`ignored unknown data channel: ${channel.label}`);
        return;
      }
      relays.get(channel.label)?.();
      const stop = relayDataChannel(channel, wsUrl, wsPath, apiToken, log, () => {
        if (relays.get(channel.label) === stop) relays.delete(channel.label);
      });
      relays.set(channel.label, stop);
    },
  });

  const xmpp = new XmppSignaling(cfg.account, "desktop", "phone", identity, trust, {
    log,
    onStatus: (status) => {
      if (status === "online") {
        onOnline().catch(fail);
      } else if (status === "connecting" || status === "reconnecting") {
        reportStatus(`XMPP ${status}`);
      } else {
        reportStatus("XMPP offline");
      }
    },
    onAuthFailed: () => {
      if (!newPassword || password === newPassword) return undefined;
      password = newPassword;
      return password;
    },
    onMessage: async (device, message) => {
      const signal = message as Signal | { type: "pair" };
      if (signal.type === "offer") {
        link.receive(signal);
      } else if (signal.type === "pair") {
        await xmpp.send(device.publicKey, { type: "paired" } satisfies PairingConfirmation);
      }
    },
    onUnknownSender,
  });
}
