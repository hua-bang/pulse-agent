interface DetectedBarcode {
  rawValue?: string;
}

interface BarcodeDetectorLike {
  detect: (source: ImageBitmapSource) => Promise<DetectedBarcode[]>;
}

interface BarcodeDetectorConstructor {
  new (options?: { formats?: string[] }): BarcodeDetectorLike;
}

function getBarcodeDetectorCtor(): BarcodeDetectorConstructor | null {
  if (typeof window === 'undefined') return null;
  const ctor = (window as unknown as { BarcodeDetector?: BarcodeDetectorConstructor }).BarcodeDetector;
  return typeof ctor === 'function' ? ctor : null;
}

/**
 * In-app camera QR scanning requires both a secure context (HTTPS / localhost)
 * for `getUserMedia` and native `BarcodeDetector` support. On plain HTTP LAN
 * or browsers without `BarcodeDetector`, callers fall back to system-camera QR
 * scanning or pasting the pairing link.
 */
export function canUseInAppQrScanner(): boolean {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') return false;
  if (!window.isSecureContext) return false;
  if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
    return false;
  }
  return getBarcodeDetectorCtor() !== null;
}

/**
 * Mount a lightweight rear-camera QR viewfinder into `container`.
 * Always returns a `stop()` cleanup function that releases the camera tracks.
 */
export function startInAppQrScan(
  container: HTMLElement,
  onDetected: (rawValue: string) => void,
  onError: (message: string) => void,
): () => void {
  let stopped = false;
  let stream: MediaStream | null = null;
  let timer: number | null = null;

  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (timer !== null) {
      window.clearInterval(timer);
      timer = null;
    }
    if (stream) {
      for (const track of stream.getTracks()) {
        try {
          track.stop();
        } catch {
          // Ignore track teardown errors.
        }
      }
      stream = null;
    }
    container.replaceChildren();
    container.hidden = true;
    document.removeEventListener('visibilitychange', onVisibilityChange);
    window.removeEventListener('pagehide', stop);
  };

  const onVisibilityChange = () => {
    if (document.hidden) stop();
  };

  const en = typeof document !== 'undefined' && document.documentElement.lang.toLowerCase().startsWith('en');

  const Ctor = getBarcodeDetectorCtor();
  if (!Ctor || !canUseInAppQrScanner()) {
    onError(
      en
        ? 'In-app QR scanning is not supported here. Use your camera app or paste the pairing link.'
        : '当前环境不支持页内扫码，请使用手机系统相机扫码或直接粘贴配对链接。',
    );
    return stop;
  }

  document.addEventListener('visibilitychange', onVisibilityChange);
  window.addEventListener('pagehide', stop);

  container.replaceChildren();
  container.hidden = false;

  const stage = document.createElement('div');
  stage.className = 'pulse-h5-qr-stage';

  const video = document.createElement('video');
  video.className = 'pulse-h5-qr-video';
  video.playsInline = true;
  video.muted = true;
  video.autoplay = true;

  const hint = document.createElement('div');
  hint.className = 'pulse-h5-qr-hint';
  hint.textContent = en ? 'Point camera at the desktop pairing QR code…' : '将电脑端配对二维码对准取景框…';

  stage.append(video, hint);
  container.append(stage);

  void (async () => {
    try {
      const media = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: 'environment' } },
        audio: false,
      });
      if (stopped) {
        for (const track of media.getTracks()) track.stop();
        return;
      }
      stream = media;
      video.srcObject = media;
      await video.play().catch(() => undefined);
      if (stopped) return;

      const detector = new Ctor({ formats: ['qr_code'] });
      let detecting = false;
      timer = window.setInterval(() => {
        if (stopped || detecting || video.readyState < 2) return;
        detecting = true;
        void detector
          .detect(video)
          .then((codes) => {
            if (stopped) return;
            const match = codes.find((c) => typeof c.rawValue === 'string' && c.rawValue.trim());
            if (match?.rawValue) {
              const value = match.rawValue.trim();
              stop();
              onDetected(value);
            }
          })
          .catch(() => {
            // Ignore transient frame decode errors.
          })
          .finally(() => {
            detecting = false;
          });
      }, 260);
    } catch (err) {
      stop();
      const message =
        err instanceof Error && err.name === 'NotAllowedError'
          ? en
            ? 'Camera permission denied. Allow camera access in browser settings or use your system camera.'
            : '未获得相机权限，请在浏览器设置中允许相机或改用系统相机扫码。'
          : en
            ? 'Could not open camera. Use your system camera app or paste the pairing link.'
            : '无法打开摄像头，请使用手机系统相机扫码或粘贴配对链接。';
      onError(message);
    }
  })();

  return stop;
}
