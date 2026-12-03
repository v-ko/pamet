import { useCallback, useEffect, useRef, useState } from "react";
import "@/views/dialogs/Dialog.css";

interface PairedDeviceInfo {
  publicKey: string;
  name: string;
  pairedAt?: number;
  lastSeenAt?: number;
}

interface PhoneSettingsSnapshot {
  service: string;
  account: string;
  has_password: boolean;
  enabled: boolean;
  listening: boolean;
  status: string;
  pairing: boolean;
  pairing_text: string;
  pairing_qr: string;
  device: PairedDeviceInfo | null;
}

function desktopFetch(path: string, options?: RequestInit): Promise<Response> {
  const baseUrl = window.PAMET_DESKTOP_API_BASE_URL;
  const token = window.PAMET_DESKTOP_ACCESS_TOKEN;
  if (!baseUrl || !token) {
    return Promise.reject(new Error("Desktop API not available"));
  }
  return fetch(`${baseUrl}${path}`, {
    ...options,
    headers: {
      ...options?.headers,
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
  });
}

export function PhoneLinkDialog({ onClose }: { onClose: () => void }) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const mouseDownOnBackdrop = useRef(false);

  const [snapshot, setSnapshot] = useState<PhoneSettingsSnapshot | null>(null);
  const [service, setService] = useState("");
  const [account, setAccount] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const hydratedForm = useRef(false);

  const refresh = useCallback(async () => {
    try {
      const res = await desktopFetch("/phone/settings");
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = (await res.json()) as PhoneSettingsSnapshot;
      setSnapshot(data);
      if (!hydratedForm.current) {
        hydratedForm.current = true;
        setService(data.service || "");
        setAccount(data.account || "");
      }
      setError("");
    } catch (err) {
      setError(String(err));
    }
  }, []);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog && !dialog.open) dialog.showModal();
    void refresh();
    const timer = setInterval(() => void refresh(), 1500);
    return () => clearInterval(timer);
  }, [refresh]);

  async function runAction(path: string, body?: object) {
    setBusy(true);
    setError("");
    try {
      const res = await desktopFetch(path, {
        method: "POST",
        body: body ? JSON.stringify(body) : "{}",
      });
      if (!res.ok) {
        const detail = await res.json().catch(() => ({}));
        throw new Error(detail?.detail || `HTTP ${res.status}`);
      }
      const data = (await res.json()) as PhoneSettingsSnapshot;
      setSnapshot(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleSaveAccount(e: React.FormEvent) {
    e.preventDefault();
    await runAction("/phone/account", {
      service,
      account,
      password: password || undefined,
    });
    setPassword("");
  }

  async function handleCopyPairing() {
    if (!snapshot?.pairing_text) return;
    try {
      await navigator.clipboard.writeText(snapshot.pairing_text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      setError("Failed to copy pairing text");
    }
  }

  const configured = Boolean(snapshot?.service && snapshot?.account && snapshot?.has_password);

  return (
    <dialog
      ref={dialogRef}
      onClose={onClose}
      onMouseDown={(e) => {
        mouseDownOnBackdrop.current = e.target === dialogRef.current;
      }}
      onClick={(e) => {
        if (e.target === dialogRef.current && mouseDownOnBackdrop.current) onClose();
      }}
      className="app-dialog"
      style={{ maxWidth: 480, width: "92vw" }}
    >
      <div className="dialog-content" style={{ gap: "0.9rem" }}>
        <div className="row-between">
          <h3 className="dialog-title">Phone Link (WebRTC Sync)</h3>
          <span
            style={{
              fontSize: "0.85em",
              padding: "2px 8px",
              borderRadius: 999,
              background: snapshot?.listening ? "var(--color-bg-light-accent)" : "var(--color-bg-subtle)",
              color: snapshot?.listening ? "var(--color-primary)" : "var(--color-text-muted)",
            }}
          >
            {snapshot ? snapshot.status : "loading…"}
          </span>
        </div>

        {error && (
          <div style={{ color: "var(--color-danger)", fontSize: "0.9em" }}>
            {error}
          </div>
        )}

        <form onSubmit={handleSaveAccount} style={{ display: "flex", flexDirection: "column", gap: "0.5rem" }}>
          <strong style={{ fontSize: "0.9em" }}>XMPP Signaling Account</strong>
          <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: "0.85em" }}>
            WebSocket URL
            <input
              type="text"
              placeholder="wss://xmpp.example.org/ws"
              value={service}
              onChange={(e) => setService(e.target.value)}
            />
          </label>
          <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: "0.85em" }}>
            Account (JID)
            <input
              type="text"
              placeholder="user@example.org"
              value={account}
              onChange={(e) => setAccount(e.target.value)}
            />
          </label>
          <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: "0.85em" }}>
            Password {snapshot?.has_password ? "(saved — leave blank to keep)" : ""}
            <input
              type="password"
              placeholder={snapshot?.has_password ? "••••••••" : "Enter XMPP password"}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
          </label>
          <div style={{ display: "flex", gap: "0.5rem", justifyContent: "flex-end" }}>
            <button type="submit" disabled={busy}>
              Save Account
            </button>
          </div>
        </form>

        <hr style={{ border: "none", borderTop: "1px solid var(--color-light-border)", width: "100%", margin: 0 }} />

        <div style={{ display: "flex", flexDirection: "column", gap: "0.6rem" }}>
          <div className="row-between">
            <strong style={{ fontSize: "0.9em" }}>Paired Phone</strong>
            <button
              type="button"
              disabled={busy || !configured}
              onClick={() =>
                runAction("/phone/listening", { listening: !snapshot?.listening })
              }
            >
              {snapshot?.listening ? "Stop Listening" : "Start Listening"}
            </button>
          </div>

          {snapshot?.device ? (
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                padding: "0.6rem 0.75rem",
                borderRadius: 8,
                background: "var(--color-bg-subtle)",
              }}
            >
              <div>
                <div style={{ fontWeight: 600 }}>{snapshot.device.name || "Paired Phone"}</div>
                <div style={{ fontSize: "0.8em", color: "var(--color-text-muted)" }}>
                  Key: {snapshot.device.publicKey.slice(0, 14)}…
                </div>
              </div>
              <button
                type="button"
                disabled={busy}
                onClick={() => runAction("/phone/device/remove")}
              >
                Unpair
              </button>
            </div>
          ) : (
            <div style={{ fontSize: "0.88em", color: "var(--color-text-muted)" }}>
              No phone paired yet.
            </div>
          )}

          <div style={{ display: "flex", gap: "0.5rem" }}>
            {snapshot?.pairing ? (
              <button
                type="button"
                disabled={busy}
                onClick={() => runAction("/phone/pair/stop")}
              >
                Cancel Pairing
              </button>
            ) : (
              <button
                type="button"
                disabled={busy || !configured}
                onClick={() => runAction("/phone/pair/start")}
              >
                {snapshot?.device ? "Pair Replacement Phone" : "Pair Phone"}
              </button>
            )}
          </div>

          {snapshot?.pairing && (
            <div
              style={{
                display: "flex",
                flexDirection: "column",
                alignItems: "center",
                gap: "0.6rem",
                padding: "0.75rem",
                borderRadius: 8,
                background: "var(--color-bg-subtle)",
              }}
            >
              {snapshot.pairing_qr ? (
                <>
                  <img
                    src={snapshot.pairing_qr}
                    alt="Phone pairing QR code"
                    style={{ width: 220, height: 220, imageRendering: "pixelated", background: "#fff", padding: 6, borderRadius: 6 }}
                  />
                  <textarea
                    readOnly
                    rows={3}
                    value={snapshot.pairing_text}
                    style={{ width: "100%", fontSize: "0.75em", fontFamily: "monospace" }}
                  />
                  <button type="button" onClick={handleCopyPairing}>
                    {copied ? "Copied!" : "Copy Pairing Text"}
                  </button>
                </>
              ) : (
                <div style={{ fontSize: "0.85em", color: "var(--color-text-muted)" }}>
                  Connecting to XMPP to generate pairing code…
                </div>
              )}
            </div>
          )}
        </div>

        <div className="dialog-actions" style={{ justifyContent: "flex-end" }}>
          <button type="button" onClick={onClose}>
            Close
          </button>
        </div>
      </div>
    </dialog>
  );
}
