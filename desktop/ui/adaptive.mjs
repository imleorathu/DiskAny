export const QUALITY_PRESETS = {
  auto: { label: 'Auto (Adaptive)', maxBitrate: 4_000_000, minBitrate: 400_000, maxFramerate: 60, scaleDown: 1.0 },
  performance: { label: 'Performance (Low Latency)', maxBitrate: 1_500_000, minBitrate: 300_000, maxFramerate: 60, scaleDown: 1.25 },
  balanced: { label: 'Balanced', maxBitrate: 3_500_000, minBitrate: 500_000, maxFramerate: 30, scaleDown: 1.0 },
  quality: { label: 'Quality (Crisp Text)', maxBitrate: 8_000_000, minBitrate: 1_500_000, maxFramerate: 30, scaleDown: 1.0 }
};

/**
 * Dynamically adapts WebRTC video sender bitrate, framerate, and resolution scale
 * in response to live RTCPeerConnection getStats() measurements (RTT & packet loss).
 */
export class AdaptiveQualityController {
  constructor(preset = 'auto') {
    this.preset = QUALITY_PRESETS[preset] ? preset : 'auto';
    const base = QUALITY_PRESETS[this.preset];
    this.currentBitrate = base.maxBitrate;
    this.currentFps = base.maxFramerate;
    this.currentScale = base.scaleDown;
    this.lastPacketsLost = 0;
  }

  setPreset(preset) {
    if (!QUALITY_PRESETS[preset]) return;
    this.preset = preset;
    const base = QUALITY_PRESETS[preset];
    this.currentBitrate = base.maxBitrate;
    this.currentFps = base.maxFramerate;
    this.currentScale = base.scaleDown;
    return this.currentParams();
  }

  evaluate({ rttMs = null, packetsLost = 0, isRelayed = false }) {
    const base = QUALITY_PRESETS[this.preset];
    const deltaLoss = Math.max(0, packetsLost - this.lastPacketsLost);
    this.lastPacketsLost = packetsLost;

    if (this.preset !== 'auto') {
      return this.currentParams();
    }

    const effectiveMaxBitrate = isRelayed ? Math.min(base.maxBitrate, 1_500_000) : base.maxBitrate;
    const effectiveMaxFps = isRelayed ? Math.min(base.maxFramerate, 30) : base.maxFramerate;
    const congested = deltaLoss > 5 || (rttMs !== null && rttMs > 220);
    const healthy = deltaLoss === 0 && (rttMs === null || rttMs < 90);

    if (congested) {
      this.currentBitrate = Math.max(base.minBitrate, Math.round(this.currentBitrate * 0.72));
      this.currentFps = this.currentBitrate < 900_000 ? 20 : Math.min(30, effectiveMaxFps);
      this.currentScale = this.currentBitrate < 700_000 ? 1.5 : 1.0;
    } else if (healthy) {
      this.currentBitrate = Math.min(effectiveMaxBitrate, Math.round(this.currentBitrate * 1.15));
      this.currentFps = Math.min(effectiveMaxFps, this.currentBitrate >= 2_500_000 ? 60 : 30);
      this.currentScale = 1.0;
    } else if (this.currentBitrate > effectiveMaxBitrate) {
      this.currentBitrate = effectiveMaxBitrate;
      this.currentFps = Math.min(this.currentFps, effectiveMaxFps);
    }

    return this.currentParams();
  }

  currentParams() {
    return {
      preset: this.preset,
      maxBitrate: this.currentBitrate,
      maxFramerate: this.currentFps,
      scaleResolutionDownBy: this.currentScale
    };
  }
}

/**
 * Prioritizes hardware-friendly video codecs (H.264 first, then VP8/VP9) when
 * WebRTC transceiver codec preferences are supported.
 */
export function preferHardwareCodecs(transceiver, RTCRtpSenderImpl = globalThis.RTCRtpSender) {
  if (!transceiver?.setCodecPreferences || !RTCRtpSenderImpl?.getCapabilities) return;
  const caps = RTCRtpSenderImpl.getCapabilities('video');
  if (!caps?.codecs?.length) return;
  const priority = mime => {
    const m = mime.toLowerCase();
    if (m === 'video/h264') return 0;
    if (m === 'video/vp8') return 1;
    if (m === 'video/vp9') return 2;
    if (m === 'video/av1') return 3;
    return 4;
  };
  const sorted = [...caps.codecs].sort((a, b) => priority(a.mimeType) - priority(b.mimeType));
  try { transceiver.setCodecPreferences(sorted); } catch {}
}
