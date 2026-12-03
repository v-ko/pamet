// QR code scanner using the browser's BarcodeDetector API (supported in Android WebView / Chrome).

declare class BarcodeDetector {
  constructor(options: { formats: string[] });
  detect(source: CanvasImageSource): Promise<{ rawValue: string }[]>;
}

export const canScanQrCodes = typeof window !== "undefined" && "BarcodeDetector" in window;

export function scanQrCode(
  video: HTMLVideoElement,
  onCode: (text: string) => void,
  onError: (error: unknown) => void,
): () => void {
  let stopped = false;
  let stream: MediaStream | null = null;
  const stop = () => {
    stopped = true;
    stream?.getTracks().forEach((track) => track.stop());
    stream = null;
  };

  (async () => {
    stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: "environment" },
    });
    if (stopped) {
      stop();
      return;
    }
    video.srcObject = stream;
    await video.play();
    const detector = new BarcodeDetector({ formats: ["qr_code"] });
    while (!stopped) {
      const [code] = await detector.detect(video);
      if (code && !stopped) {
        stop();
        onCode(code.rawValue);
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  })().catch((error) => {
    if (stopped) return;
    stop();
    onError(error);
  });

  return stop;
}
