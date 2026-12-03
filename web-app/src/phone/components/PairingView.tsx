/**
 * First-run pairing screen for Pamet Mobile.
 * Supports camera QR scanning (`scanQr`) and manual pairing JSON paste.
 */

import React, { useEffect, useRef, useState } from "react";
import { observer } from "mobx-react-lite";
import type { MobileSyncController } from "../mobileSync";
import { canScanQrCodes, scanQrCode } from "../scan";

interface PairingViewProps {
  sync: MobileSyncController;
}

export const PairingView: React.FC<PairingViewProps> = observer(({ sync }) => {
  const state = sync.state;
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const cancelScanRef = useRef<(() => void) | null>(null);
  const [scanning, setScanning] = useState(false);
  const [pasteMode, setPasteMode] = useState(false);
  const [pairingText, setPairingText] = useState("");
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    return () => {
      cancelScanRef.current?.();
      cancelScanRef.current = null;
    };
  }, []);

  const submitPairing = (raw: string) => {
    const trimmed = raw.trim();
    if (!trimmed) return;
    try {
      const parsed = JSON.parse(trimmed);
      if (!parsed.service || !parsed.account || !parsed.password) {
        throw new Error("Missing XMPP pairing fields");
      }
      setError(null);
      sync.pairWithText(trimmed);
    } catch (err) {
      setError(`Invalid pairing code: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const startScanner = () => {
    if (!canScanQrCodes) {
      setError("Camera QR scanner unavailable in this browser — paste the pairing code below.");
      setPasteMode(true);
      return;
    }
    setError(null);
    setScanning(true);
    requestAnimationFrame(() => {
      const video = videoRef.current;
      if (!video) return;
      cancelScanRef.current?.();
      cancelScanRef.current = scanQrCode(
        video,
        (code) => {
          setScanning(false);
          cancelScanRef.current = null;
          submitPairing(code);
        },
        (err) => {
          setScanning(false);
          cancelScanRef.current = null;
          setError(err instanceof Error ? err.message : String(err));
          setPasteMode(true);
        },
      );
    });
  };

  const stopScanner = () => {
    cancelScanRef.current?.();
    cancelScanRef.current = null;
    setScanning(false);
  };

  const connecting =
    state.signalingStatus !== "offline" || state.linkStatus !== "offline";

  return (
    <main className="pamet-pairing-screen">
      <div className="pamet-pairing-card">
        <div className="pamet-pairing-badge">Pamet Mobile</div>
        <h1>Pair with Pamet Desktop</h1>
        <p className="pamet-pairing-desc">
          Open <strong>Project → Phone Link…</strong> on Pamet Desktop, then scan the QR
          code to sync your canvases peer-to-peer over WebRTC.
        </p>

        {scanning ? (
          <div className="pamet-scanner-wrap">
            <video ref={videoRef} className="pamet-scanner-video" playsInline muted />
            <button
              type="button"
              className="pamet-full-btn"
              onClick={stopScanner}
            >
              Cancel Camera
            </button>
          </div>
        ) : (
          <div className="pamet-pairing-actions">
            <button
              type="button"
              className="pamet-full-btn pamet-full-btn--primary"
              onClick={startScanner}
            >
              Scan QR Code
            </button>
            <button
              type="button"
              className="pamet-full-btn"
              onClick={() => setPasteMode((v) => !v)}
            >
              {pasteMode ? "Hide Paste Box" : "Paste Pairing Code"}
            </button>
          </div>
        )}

        {pasteMode && !scanning && (
          <form
            className="pamet-paste-form"
            onSubmit={(e) => {
              e.preventDefault();
              submitPairing(pairingText);
            }}
          >
            <textarea
              className="pamet-editor-textarea"
              value={pairingText}
              onChange={(e) => setPairingText(e.target.value)}
              placeholder='{"service":"wss://…","account":"…","password":"…","secret":"…"}'
              rows={4}
            />
            <button
              type="submit"
              className="pamet-full-btn pamet-full-btn--primary"
              disabled={!pairingText.trim()}
            >
              Connect
            </button>
          </form>
        )}

        {error && <p className="pamet-error-box">{error}</p>}

        {connecting && (
          <div className="pamet-pairing-status">
            <span>Signaling: {state.signalingStatus}</span>
            <span>Link: {state.linkStatus}</span>
          </div>
        )}

        {state.logs.length > 0 && (
          <pre className="pamet-log-box">
            {state.logs.slice(-8).join("\n")}
          </pre>
        )}
      </div>
    </main>
  );
});
