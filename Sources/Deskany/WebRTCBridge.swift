import Foundation
import WebKit
import SwiftUI

struct WebRTCStats: Equatable, Sendable {
    var connectionType = "Negotiating…"
    var rttMs: Int? = nil
    var width = 0
    var height = 0
    var fps = 0
    var bitrateKbps = 0
    var packetsLost = 0
    var codec = "--"
}

enum QualityPreset: String, CaseIterable, Identifiable {
    case auto = "auto"
    case performance = "performance"
    case balanced = "balanced"
    case quality = "quality"

    var id: String { rawValue }
    var label: String {
        switch self {
        case .auto: "Auto (Adaptive)"
        case .performance: "Performance (Low Latency)"
        case .balanced: "Balanced"
        case .quality: "Quality (Crisp Text)"
        }
    }
    var targetFPS: Int {
        switch self {
        case .auto, .performance: 60
        case .balanced, .quality: 30
        }
    }
    var maxWidth: Int {
        switch self {
        case .performance: 1280
        case .auto, .balanced, .quality: 1920
        }
    }
    var maxHeight: Int {
        switch self {
        case .performance: 720
        case .auto, .balanced, .quality: 1080
        }
    }
}

@MainActor
final class WebRTCBridge: NSObject, WKScriptMessageHandler {
    let webView: WKWebView
    private var ready = false
    private var pendingScripts: [String] = []

    var onSignal: ((_ type: String, _ payload: [String: Any]) -> Void)?
    var onICEState: ((_ state: String) -> Void)?
    var onStats: ((_ stats: WebRTCStats) -> Void)?
    var onRelayPathChanged: ((_ isRelayed: Bool) -> Void)?
    var onInputEvent: ((_ event: [String: Any]) -> Void)?
    var onMonitorList: ((_ monitors: [[String: Any]], _ activeId: Int) -> Void)?
    var onMonitorSwitchRequest: ((_ displayID: Int) -> Void)?
    var onDataText: ((_ json: [String: Any]) -> Void)?
    var onDataBinary: ((_ data: Data) -> Void)?
    var onDataOpen: (() -> Void)?
    var onDataClose: (() -> Void)?
    var onDataLow: ((_ bufferedAmount: Int) -> Void)?
    var onError: ((_ message: String) -> Void)?

    override init() {
        let config = WKWebViewConfiguration()
        let contentController = WKUserContentController()
        config.userContentController = contentController
        config.mediaTypesRequiringUserActionForPlayback = []
        self.webView = WKWebView(frame: .zero, configuration: config)
        super.init()
        contentController.add(self, name: "deskanyRTC")
        webView.loadHTMLString(Self.bridgeHTML, baseURL: nil)
    }

    func startSession(role: String, iceServers: [[String: Any]], policy: String, quality: String, allowControl: Bool) {
        let payload: [String: Any] = [
            "role": role,
            "iceServers": iceServers,
            "policy": policy,
            "quality": quality,
            "allowControl": allowControl
        ]
        callJS("window.deskanyBridge.start", argument: payload)
    }

    func setQualityPreset(_ quality: String) {
        callJS("window.deskanyBridge.setQuality", argument: ["quality": quality])
    }

    func updateIceServers(_ iceServers: [[String: Any]]) {
        callJS("window.deskanyBridge.updateIceServers", argument: ["iceServers": iceServers])
    }

    func restartICE() {
        callJS("window.deskanyBridge.restartICE", argument: [:])
    }

    func handleRemoteSignal(type: String, payload: [String: Any]) {
        callJS("window.deskanyBridge.signal", argument: ["type": type, "payload": payload])
    }

    func updatePermissions(allowControl: Bool) {
        callJS("window.deskanyBridge.setControl", argument: ["allowControl": allowControl])
    }

    func sendMonitorsList(_ monitors: [[String: Any]], activeId: Int) {
        callJS("window.deskanyBridge.sendControlMsg", argument: [
            "kind": "monitor.list",
            "monitors": monitors,
            "activeId": activeId
        ])
    }

    func requestMonitorSwitch(displayID: Int) {
        callJS("window.deskanyBridge.sendControlMsg", argument: [
            "kind": "monitor.switch",
            "displayId": displayID
        ])
    }

    func pushHostFrame(jpegBase64: String, width: Int, height: Int) {
        guard ready else { return }
        webView.evaluateJavaScript("window.deskanyBridge.pushFrame('\(jpegBase64)', \(width), \(height));", completionHandler: nil)
    }

    func sendDataText(_ object: [String: Any]) {
        callJS("window.deskanyBridge.sendDataText", argument: object)
    }

    func sendDataBinary(_ data: Data) {
        guard ready else { return }
        let b64 = data.base64EncodedString()
        webView.evaluateJavaScript("window.deskanyBridge.sendDataBinary('\(b64)');", completionHandler: nil)
    }

    func dataBufferedAmount() async -> Int {
        guard ready else { return 0 }
        let val = try? await webView.evaluateJavaScript("window.deskanyBridge.getDataBuffered()")
        return (val as? NSNumber)?.intValue ?? 0
    }

    func stop() {
        callJS("window.deskanyBridge.stop", argument: [:])
    }

    private func callJS(_ fn: String, argument: [String: Any]) {
        guard let data = try? JSONSerialization.data(withJSONObject: argument),
              let json = String(data: data, encoding: .utf8) else { return }
        let js = "\(fn)(\(json));"
        if ready {
            webView.evaluateJavaScript(js, completionHandler: nil)
        } else {
            pendingScripts.append(js)
        }
    }

    nonisolated func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        MainActor.assumeIsolated {
            guard let body = message.body as? [String: Any],
                  let kind = body["kind"] as? String else { return }
            switch kind {
            case "ready":
                self.ready = true
                for js in self.pendingScripts { self.webView.evaluateJavaScript(js, completionHandler: nil) }
                self.pendingScripts.removeAll()
            case "signal":
                if let type = body["type"] as? String, let payload = body["payload"] as? [String: Any] {
                    self.onSignal?(type, payload)
                }
            case "iceState":
                if let state = body["state"] as? String {
                    self.onICEState?(state)
                }
            case "stats":
                let stats = WebRTCStats(
                    connectionType: body["connectionType"] as? String ?? "Negotiating…",
                    rttMs: body["rttMs"] as? Int,
                    width: body["width"] as? Int ?? 0,
                    height: body["height"] as? Int ?? 0,
                    fps: body["fps"] as? Int ?? 0,
                    bitrateKbps: body["bitrateKbps"] as? Int ?? 0,
                    packetsLost: body["packetsLost"] as? Int ?? 0,
                    codec: body["codec"] as? String ?? "--"
                )
                self.onStats?(stats)
                if let relayed = body["isRelayed"] as? Bool {
                    self.onRelayPathChanged?(relayed)
                }
            case "input":
                if let event = body["event"] as? [String: Any] {
                    self.onInputEvent?(event)
                }
            case "monitorList":
                let mons = body["monitors"] as? [[String: Any]] ?? []
                let act = body["activeId"] as? Int ?? 0
                self.onMonitorList?(mons, act)
            case "monitorSwitch":
                if let did = body["displayId"] as? Int {
                    self.onMonitorSwitchRequest?(did)
                }
            case "dataOpen":
                self.onDataOpen?()
            case "dataClose":
                self.onDataClose?()
            case "dataLow":
                self.onDataLow?(body["buffered"] as? Int ?? 0)
            case "dataText":
                if let json = body["json"] as? [String: Any] {
                    self.onDataText?(json)
                }
            case "dataBinary":
                if let b64 = body["base64"] as? String, let data = Data(base64Encoded: b64) {
                    self.onDataBinary?(data)
                }
            case "error":
                if let msg = body["message"] as? String {
                    self.onError?(msg)
                }
            default:
                break
            }
        }
    }

    private static let bridgeHTML = """
    <!doctype html>
    <html><head><meta charset="utf-8"><style>
      html,body{margin:0;padding:0;width:100%;height:100%;background:#090a0c;overflow:hidden}
      video{width:100%;height:100%;object-fit:contain;outline:none}
    </style></head>
    <body>
    <video id="v" autoplay playsinline tabindex="0"></video>
    <canvas id="c" style="display:none"></canvas>
    <script>
    (() => {
      const post = obj => window.webkit.messageHandlers.deskanyRTC.postMessage(obj);
      const video = document.getElementById('v');
      const canvas = document.getElementById('c');
      const ctx = canvas.getContext('2d');
      const PRESETS = {
        auto: { maxBitrate: 4000000, minBitrate: 400000, maxFramerate: 60, scaleDown: 1.0 },
        performance: { maxBitrate: 1500000, minBitrate: 300000, maxFramerate: 60, scaleDown: 1.25 },
        balanced: { maxBitrate: 3500000, minBitrate: 500000, maxFramerate: 30, scaleDown: 1.0 },
        quality: { maxBitrate: 8000000, minBitrate: 1500000, maxFramerate: 30, scaleDown: 1.0 }
      };
      let pc = null, dc = null, dataDc = null, videoSender = null, role = null, policy = 'auto', quality = 'auto', allowControl = false;
      let statsTimer = null, lastBytes = 0, lastAt = 0, lastLost = 0, currentBitrate = 4000000, lastRelayed = null;
      let pendingCands = [], remoteSet = false, hostTrack = null;

      function filterIce(list, pol) {
        if (!Array.isArray(list)) return [];
        if (pol !== 'direct') return list;
        return list.map(e => {
          const urls = (Array.isArray(e.urls) ? e.urls : [e.urls]).filter(u => typeof u === 'string' && u.startsWith('stun:'));
          return urls.length ? { urls } : null;
        }).filter(Boolean);
      }

      function preferH264(transceiver) {
        if (!transceiver?.setCodecPreferences || !RTCRtpSender?.getCapabilities) return;
        const caps = RTCRtpSender.getCapabilities('video');
        if (!caps?.codecs?.length) return;
        const rank = m => { const x = m.toLowerCase(); return x === 'video/h264' ? 0 : x === 'video/vp8' ? 1 : x === 'video/vp9' ? 2 : 3; };
        try { transceiver.setCodecPreferences([...caps.codecs].sort((a,b) => rank(a.mimeType) - rank(b.mimeType))); } catch {}
      }

      async function applyParams(bitrate, fps, scaleDown) {
        if (!videoSender) return;
        try {
          const p = videoSender.getParameters();
          if (!p.encodings?.length) p.encodings = [{}];
          p.encodings[0].maxBitrate = bitrate;
          p.encodings[0].maxFramerate = fps;
          p.encodings[0].scaleResolutionDownBy = scaleDown;
          p.degradationPreference = 'maintain-framerate';
          await videoSender.setParameters(p);
        } catch {}
      }

      function attachDC(channel) {
        dc = channel;
        dc.onmessage = ev => {
          try {
            const msg = JSON.parse(ev.data);
            if (msg.kind === 'permissions') { allowControl = !!msg.permissions?.control; return; }
            if (msg.kind === 'monitor.list') { post({ kind: 'monitorList', monitors: msg.monitors || [], activeId: msg.activeId || 0 }); return; }
            if (msg.kind === 'monitor.switch' && role === 'host') { post({ kind: 'monitorSwitch', displayId: msg.displayId }); return; }
            if (role === 'host') post({ kind: 'input', event: msg });
          } catch {}
        };
      }

      function attachDataDC(channel) {
        dataDc = channel;
        dataDc.binaryType = 'arraybuffer';
        if ('bufferedAmountLowThreshold' in dataDc) dataDc.bufferedAmountLowThreshold = 262144;
        dataDc.onopen = () => post({ kind: 'dataOpen' });
        dataDc.onclose = () => post({ kind: 'dataClose' });
        dataDc.onbufferedamountlow = () => post({ kind: 'dataLow', buffered: dataDc.bufferedAmount });
        dataDc.onmessage = ev => {
          if (typeof ev.data === 'string') {
            try { post({ kind: 'dataText', json: JSON.parse(ev.data) }); } catch {}
          } else {
            const bytes = new Uint8Array(ev.data);
            let bin = '';
            for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
            post({ kind: 'dataBinary', base64: btoa(bin) });
          }
        };
      }

      window.deskanyBridge = {
        async start(opts) {
          this.stop();
          role = opts.role; policy = opts.policy || 'auto'; quality = opts.quality || 'auto'; allowControl = !!opts.allowControl;
          const base = PRESETS[quality] || PRESETS.auto;
          currentBitrate = base.maxBitrate; lastLost = 0; lastRelayed = null;
          remoteSet = false; pendingCands = [];
          pc = new RTCPeerConnection({
            iceServers: filterIce(opts.iceServers, policy),
            iceTransportPolicy: policy === 'relay' ? 'relay' : 'all'
          });
          pc.onicecandidate = ev => {
            if (!ev.candidate) return;
            if (policy === 'direct' && ev.candidate.type === 'relay') return;
            post({ kind: 'signal', type: 'webrtc.ice_candidate', payload: { candidate: ev.candidate.toJSON() } });
          };
          pc.oniceconnectionstatechange = () => {
            if (!pc) return;
            post({ kind: 'iceState', state: pc.iceConnectionState });
            if (pc.iceConnectionState === 'disconnected' && role === 'controller' && pc.restartIce) {
              this.restartICE();
            }
          };
          pc.ontrack = ev => {
            video.srcObject = ev.streams?.[0] || new MediaStream([ev.track]);
            video.play().catch(() => {});
          };
          pc.ondatachannel = ev => {
            if (ev.channel.label === 'deskany-control') attachDC(ev.channel);
            else if (ev.channel.label === 'deskany-data') attachDataDC(ev.channel);
          };

          if (role === 'host') {
            canvas.width = 1280; canvas.height = 720;
            const stream = canvas.captureStream(base.maxFramerate);
            hostTrack = stream.getVideoTracks()[0];
            if ('contentHint' in hostTrack) hostTrack.contentHint = 'detail';
            videoSender = pc.addTrack(hostTrack, stream);
            const tr = pc.getTransceivers().find(t => t.sender === videoSender);
            if (tr) preferH264(tr);
            await applyParams(base.maxBitrate, base.maxFramerate, base.scaleDown);
          } else {
            const tr = pc.addTransceiver('video', { direction: 'recvonly' });
            preferH264(tr);
            attachDC(pc.createDataChannel('deskany-control', { ordered: true }));
            attachDataDC(pc.createDataChannel('deskany-data', { ordered: true }));
            const offer = await pc.createOffer();
            await pc.setLocalDescription(offer);
            post({ kind: 'signal', type: 'webrtc.offer', payload: { sdp: { type: offer.type, sdp: offer.sdp } } });
          }

          lastBytes = 0; lastAt = Date.now();
          statsTimer = setInterval(async () => {
            if (!pc) return;
            try {
              const reportMap = await pc.getStats();
              let pair = null, fps = 0, w = 0, h = 0, lost = 0, bytes = 0, codecName = '';
              reportMap.forEach(r => {
                if (r.type === 'transport' && r.selectedCandidatePairId) pair = reportMap.get(r.selectedCandidatePairId);
                if (!pair && r.type === 'candidate-pair' && r.nominated && r.state === 'succeeded') pair = r;
                if (r.type === 'inbound-rtp' && r.kind === 'video') {
                  fps = Math.round(r.framesPerSecond || 0); w = r.frameWidth || 0; h = r.frameHeight || 0;
                  lost = r.packetsLost || 0; bytes = r.bytesReceived || 0;
                  const c = r.codecId ? reportMap.get(r.codecId) : null;
                  if (c?.mimeType) codecName = c.mimeType.replace('video/', '');
                }
                if (r.type === 'outbound-rtp' && r.kind === 'video') {
                  fps = Math.round(r.framesPerSecond || 0); w = r.frameWidth || 0; h = r.frameHeight || 0;
                  bytes = r.bytesSent || 0;
                  const c = r.codecId ? reportMap.get(r.codecId) : null;
                  if (c?.mimeType) codecName = c.mimeType.replace('video/', '');
                }
              });
              const lc = pair ? reportMap.get(pair.localCandidateId) : null;
              const rc = pair ? reportMap.get(pair.remoteCandidateId) : null;
              const lt = lc?.candidateType || 'unknown', rt = rc?.candidateType || 'unknown';
              const relayed = lt === 'relay' || rt === 'relay';
              const dt = Math.max(0.1, (Date.now() - lastAt) / 1000);
              const bitrateKbps = Math.max(0, Math.round(((bytes - lastBytes) * 8) / dt / 1000));
              lastBytes = bytes; lastAt = Date.now();
              const rttMs = pair?.currentRoundTripTime != null ? Math.round(pair.currentRoundTripTime * 1000) : null;

              if (pair && relayed !== lastRelayed) {
                lastRelayed = relayed;
              }
              if (role === 'host' && quality === 'auto' && videoSender) {
                const deltaLoss = Math.max(0, lost - lastLost);
                lastLost = lost;
                const p = PRESETS.auto;
                const capBitrate = relayed ? Math.min(p.maxBitrate, 1500000) : p.maxBitrate;
                const capFps = relayed ? 30 : p.maxFramerate;
                if (deltaLoss > 5 || (rttMs !== null && rttMs > 220)) {
                  currentBitrate = Math.max(p.minBitrate, Math.round(currentBitrate * 0.72));
                  applyParams(currentBitrate, currentBitrate < 900000 ? 20 : Math.min(30, capFps), currentBitrate < 700000 ? 1.5 : 1.0);
                } else if (deltaLoss === 0 && (rttMs === null || rttMs < 90)) {
                  currentBitrate = Math.min(capBitrate, Math.round(currentBitrate * 1.15));
                  applyParams(currentBitrate, Math.min(capFps, currentBitrate >= 2500000 ? 60 : 30), 1.0);
                } else if (currentBitrate > capBitrate) {
                  currentBitrate = capBitrate;
                  applyParams(currentBitrate, capFps, 1.0);
                }
              }

              post({
                kind: 'stats',
                connectionType: pair ? (relayed ? `TURN Relay (${lt} ↔ ${rt})` : `Direct P2P (${lt} ↔ ${rt})`) : 'Negotiating…',
                isRelayed: pair ? relayed : null,
                rttMs, width: w, height: h, fps, bitrateKbps, packetsLost: lost, codec: codecName || '--'
              });
            } catch {}
          }, 1000);
        },
        updateIceServers(opts) {
          if (!pc) return;
          try {
            pc.setConfiguration({
              iceServers: filterIce(opts.iceServers, policy),
              iceTransportPolicy: policy === 'relay' ? 'relay' : 'all'
            });
          } catch {}
        },
        setQuality(opts) {
          quality = opts.quality || 'auto';
          const p = PRESETS[quality] || PRESETS.auto;
          currentBitrate = p.maxBitrate;
          applyParams(p.maxBitrate, p.maxFramerate, p.scaleDown);
        },
        restartICE() {
          if (!pc || role !== 'controller') return;
          try { pc.restartIce?.(); } catch {}
          pc.createOffer().then(o => pc.setLocalDescription(o)).then(() => {
            post({ kind: 'signal', type: 'webrtc.offer', payload: { sdp: { type: pc.localDescription.type, sdp: pc.localDescription.sdp } } });
          }).catch(() => {});
        },
        async signal({ type, payload }) {
          if (!pc) return;
          if (type === 'webrtc.offer') {
            await pc.setRemoteDescription(new RTCSessionDescription(payload.sdp));
            remoteSet = true;
            while (pendingCands.length) await pc.addIceCandidate(new RTCIceCandidate(pendingCands.shift()));
            const ans = await pc.createAnswer();
            await pc.setLocalDescription(ans);
            post({ kind: 'signal', type: 'webrtc.answer', payload: { sdp: { type: ans.type, sdp: ans.sdp } } });
          } else if (type === 'webrtc.answer') {
            await pc.setRemoteDescription(new RTCSessionDescription(payload.sdp));
            remoteSet = true;
            while (pendingCands.length) await pc.addIceCandidate(new RTCIceCandidate(pendingCands.shift()));
          } else if (type === 'webrtc.ice_candidate' && payload.candidate) {
            if (policy === 'direct' && String(payload.candidate.candidate || '').includes(' typ relay ')) return;
            if (!remoteSet) pendingCands.push(payload.candidate);
            else await pc.addIceCandidate(new RTCIceCandidate(payload.candidate));
          }
        },
        pushFrame(b64, w, h) {
          if (role !== 'host') return;
          const img = new Image();
          img.onload = () => {
            if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
            ctx.drawImage(img, 0, 0, w, h);
          };
          img.src = 'data:image/jpeg;base64,' + b64;
        },
        setControl(opts) {
          allowControl = !!opts.allowControl;
          if (dc?.readyState === 'open') dc.send(JSON.stringify({ kind: 'permissions', permissions: { view: true, control: allowControl } }));
        },
        sendControlMsg(obj) {
          if (dc?.readyState === 'open') dc.send(JSON.stringify(obj));
        },
        sendDataText(obj) {
          if (dataDc?.readyState === 'open') dataDc.send(JSON.stringify(obj));
        },
        sendDataBinary(b64) {
          if (dataDc?.readyState !== 'open') return;
          const bin = atob(b64);
          const bytes = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
          dataDc.send(bytes.buffer);
        },
        getDataBuffered() {
          return dataDc ? dataDc.bufferedAmount : 0;
        },
        stop() {
          clearInterval(statsTimer); statsTimer = null; videoSender = null;
          if (dc) { try { dc.close(); } catch {} dc = null; }
          if (dataDc) { try { dataDc.close(); } catch {} dataDc = null; }
          if (pc) { try { pc.close(); } catch {} pc = null; }
          if (hostTrack) { try { hostTrack.stop(); } catch {} hostTrack = null; }
          video.srcObject = null;
        }
      };

      let lastMove = 0;
      function norm(ev) {
        const r = video.getBoundingClientRect();
        const vw = video.videoWidth || r.width;
        const vh = video.videoHeight || r.height;
        if (!r.width || !r.height || !vw || !vh) return null;
        const eAspect = r.width / r.height, vAspect = vw / vh;
        let w = r.width, h = r.height, ox = 0, oy = 0;
        if (eAspect > vAspect) { w = r.height * vAspect; ox = (r.width - w) / 2; }
        else { h = r.width / vAspect; oy = (r.height - h) / 2; }
        return {
          x: Math.max(0, Math.min(1, (ev.clientX - (r.left + ox)) / w)),
          y: Math.max(0, Math.min(1, (ev.clientY - (r.top + oy)) / h))
        };
      }
      function sendInput(obj) {
        if (role === 'controller' && allowControl && dc?.readyState === 'open') dc.send(JSON.stringify(obj));
      }
      video.addEventListener('mousemove', ev => {
        const now = performance.now(); if (now - lastMove < 16) return; lastMove = now;
        const p = norm(ev); if (p) sendInput({ kind: 'mousemove', ...p });
      });
      video.addEventListener('mousedown', ev => { video.focus(); const p = norm(ev); if (p) sendInput({ kind: 'mousedown', button: ev.button, ...p }); });
      video.addEventListener('mouseup', ev => { const p = norm(ev); if (p) sendInput({ kind: 'mouseup', button: ev.button, ...p }); });
      video.addEventListener('contextmenu', ev => { if (role === 'controller' && allowControl) ev.preventDefault(); });
      video.addEventListener('wheel', ev => { if (role === 'controller' && allowControl) { ev.preventDefault(); sendInput({ kind: 'wheel', deltaX: ev.deltaX, deltaY: ev.deltaY }); } }, { passive: false });
      video.addEventListener('keydown', ev => { if (role === 'controller' && allowControl) { ev.preventDefault(); sendInput({ kind: 'keydown', key: ev.key, code: ev.code, keyCode: ev.keyCode }); } });
      video.addEventListener('keyup', ev => { if (role === 'controller' && allowControl) { ev.preventDefault(); sendInput({ kind: 'keyup', key: ev.key, code: ev.code, keyCode: ev.keyCode }); } });
      video.addEventListener('blur', () => { sendInput({ kind: 'releaseall' }); });

      post({ kind: 'ready' });
    })();
    </script></body></html>
    """
}

struct WebRTCVideoView: NSViewRepresentable {
    let bridge: WebRTCBridge

    func makeNSView(context: Context) -> WKWebView {
        bridge.webView
    }

    func updateNSView(_ nsView: WKWebView, context: Context) {}
}
