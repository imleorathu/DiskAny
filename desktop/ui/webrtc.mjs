import { relayURL } from './crypto.mjs';
import { DataTransferManager } from './transfer.mjs';
import { AdaptiveQualityController, preferHardwareCodecs } from './adaptive.mjs';

export class DeskanyWebRTCClient {
  constructor({
    identity,
    signChallenge,
    onState,
    onIncomingRequest,
    onAuthChallenge,
    onAuthResponse,
    onRemoteStream,
    onStats,
    onPermissions,
    onError,
    onInputEvent,
    onChat,
    onClipboard,
    onTransferUpdate,
    onFileReady,
    onMonitorsList,
    onMonitorSwitchRequest,
    diskSink = null
  }) {
    this.identity = identity;
    this.signChallenge = signChallenge;
    this.onState = onState;
    this.onIncomingRequest = onIncomingRequest;
    this.onAuthChallenge = onAuthChallenge;
    this.onAuthResponse = onAuthResponse;
    this.onRemoteStream = onRemoteStream;
    this.onStats = onStats;
    this.onPermissions = onPermissions;
    this.onError = onError;
    this.onInputEvent = onInputEvent;
    this.onMonitorsList = onMonitorsList ?? (() => {});
    this.onMonitorSwitchRequest = onMonitorSwitchRequest ?? (() => {});

    this.transfer = new DataTransferManager({
      onChat: onChat ?? (() => {}),
      onClipboard: onClipboard ?? (() => {}),
      onTransferUpdate: onTransferUpdate ?? (() => {}),
      onFileReady: onFileReady ?? (() => {}),
      onError: onError ?? (() => {}),
      diskSink
    });

    this.quality = new AdaptiveQualityController('auto');
    this.ws = null;
    this.pc = null;
    this.dc = null;
    this.videoSender = null;
    this.localStream = null;
    this.heartbeatTimer = null;
    this.statsTimer = null;
    this.reconnectTimer = null;
    this.manualOffline = true;
    this.lastEndpoint = '';
    this.lastAccessKey = '';
    this.reconnectAttempt = 0;

    this.sessionId = null;
    this.role = null;
    this.peerName = null;
    this.peerDeviceId = null;
    this.permissions = { view: true, control: false };
    this.policy = 'auto';
    this.lastBytes = 0;
    this.lastStatsAt = 0;
    this.iceServers = [];
    this.turnExpiresAt = 0;
    this.turnRefreshTimer = null;
    this.pendingCandidates = [];
    this.remoteDescriptionSet = false;
    this.makingOffer = false;

    if (typeof window !== 'undefined') {
      this._onOnline = () => {
        if (!this.manualOffline && (!this.ws || this.ws.readyState !== WebSocket.OPEN)) {
          this.reconnectAttempt = 0;
          this.scheduleReconnect(100);
        } else if (this.pc && this.role === 'controller' && this.pc.iceConnectionState === 'disconnected') {
          this.pc.restartIce?.();
          this.createAndSendOffer().catch(() => {});
        }
      };
      window.addEventListener('online', this._onOnline);
    }
  }

  effectiveIceServers() {
    if (this.policy !== 'direct') return this.iceServers;
    return this.iceServers
      .map(entry => {
        const urls = (Array.isArray(entry.urls) ? entry.urls : [entry.urls])
          .filter(u => typeof u === 'string' && u.startsWith('stun:'));
        return urls.length ? { urls } : null;
      })
      .filter(Boolean);
  }

  scheduleTurnRefresh(expiresAt) {
    clearTimeout(this.turnRefreshTimer);
    if (!expiresAt) return;
    this.turnExpiresAt = expiresAt;
    const ms = Math.max(15_000, (expiresAt - Math.floor(Date.now() / 1000) - 120) * 1000);
    this.turnRefreshTimer = setTimeout(() => {
      if (this.ws?.readyState === WebSocket.OPEN) {
        this.sendSignal({ type: 'turn.credentials' });
      }
    }, ms);
  }
  setPolicy(policy) {
    if (['auto', 'direct', 'relay'].includes(policy)) {
      this.policy = policy;
    }
  }

  setQualityPreset(preset) {
    const params = this.quality.setPreset(preset);
    if (params) this.applySenderQuality(params);
  }

  async applySenderQuality(params) {
    if (!this.videoSender) return;
    try {
      const p = this.videoSender.getParameters();
      if (!p.encodings?.length) p.encodings = [{}];
      p.encodings[0].maxBitrate = params.maxBitrate;
      p.encodings[0].maxFramerate = params.maxFramerate;
      p.encodings[0].scaleResolutionDownBy = params.scaleResolutionDownBy;
      p.degradationPreference = 'maintain-framerate';
      await this.videoSender.setParameters(p);
    } catch {}
  }

  connectSignaling(rawEndpoint, accessKey = '') {
    this.manualOffline = false;
    this.lastEndpoint = rawEndpoint;
    this.lastAccessKey = accessKey;
    this.reconnectAttempt = 0;
    clearTimeout(this.reconnectTimer);
    this._openSignalingSocket(rawEndpoint, accessKey);
  }

  _openSignalingSocket(rawEndpoint, accessKey = '') {
    this._closeSocketOnly();
    const endpoint = relayURL(rawEndpoint.trim());
    this.onState('Connecting to signaling…');

    const ws = new WebSocket(endpoint);
    this.ws = ws;

    ws.onopen = () => {
      if (this.ws !== ws) return;
      this.reconnectAttempt = 0;
      try { localStorage.setItem('relay', endpoint); } catch {}
      ws.send(JSON.stringify({
        type: 'device.register',
        version: 2,
        deviceId: this.identity.deviceId,
        publicKey: this.identity.publicKey,
        name: this.identity.name,
        accessKey
      }));
    };

    ws.onerror = () => {
      if (this.ws !== ws) return;
      if (this.reconnectAttempt === 0) {
        this.onError('Cannot reach the signaling server. Check its address, TLS certificate, and firewall.');
      }
    };

    ws.onclose = () => {
      if (this.ws !== ws) return;
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
      this.endSessionLocal('Signaling disconnected');
      if (!this.manualOffline) {
        this.onState('Reconnecting…');
        this.scheduleReconnect();
      } else {
        this.onState('Offline');
      }
    };

    ws.onmessage = async event => {
      if (this.ws !== ws || typeof event.data !== 'string') return;
      let msg;
      try { msg = JSON.parse(event.data); } catch { return; }
      try {
        await this.handleSignalingMessage(msg);
      } catch (err) {
        this.onError(err.message ?? String(err));
      }
    };
  }

  scheduleReconnect(delayMs) {
    if (this.manualOffline || !this.lastEndpoint) return;
    clearTimeout(this.reconnectTimer);
    const delay = delayMs ?? Math.min(15_000, 1000 * Math.pow(2, Math.min(4, this.reconnectAttempt++)));
    this.reconnectTimer = setTimeout(() => {
      if (!this.manualOffline && this.lastEndpoint) {
        try { this._openSignalingSocket(this.lastEndpoint, this.lastAccessKey); } catch {}
      }
    }, delay);
  }

  _closeSocketOnly() {
    clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;
    if (this.ws) {
      const s = this.ws;
      this.ws = null;
      s.onclose = null;
      s.onerror = null;
      s.onmessage = null;
      try {
        if (s.readyState === WebSocket.OPEN) s.send(JSON.stringify({ type: 'device.unregister' }));
        s.close(1000);
      } catch {}
    }
  }

  disconnectSignaling() {
    this.manualOffline = true;
    clearTimeout(this.reconnectTimer);
    clearTimeout(this.turnRefreshTimer);
    this.endSessionLocal('Offline');
    this._closeSocketOnly();
    this.onState('Offline');
  }

  async handleSignalingMessage(msg) {
    switch (msg.type) {
      case 'device.challenge': {
        this.onState('Authenticating…');
        const signature = await this.signChallenge(msg.nonce);
        this.sendSignal({ type: 'device.auth', signature });
        break;
      }
      case 'device.registered': {
        this.iceServers = Array.isArray(msg.iceServers) ? msg.iceServers : [];
        if (msg.turnExpiresAt) this.scheduleTurnRefresh(msg.turnExpiresAt);
        const interval = Math.max(5000, Number(msg.heartbeatIntervalMs) || 20000);
        clearInterval(this.heartbeatTimer);
        this.heartbeatTimer = setInterval(() => {
          this.sendSignal({ type: 'device.heartbeat' });
        }, interval);
        this.onState('Online · Ready');
        break;
      }
      case 'device.heartbeat_ack':
        break;
      case 'turn.credentials':
        if (Array.isArray(msg.iceServers)) {
          this.iceServers = msg.iceServers;
          if (msg.expiresAt) this.scheduleTurnRefresh(msg.expiresAt);
          if (this.pc?.setConfiguration) {
            try {
              this.pc.setConfiguration({
                iceServers: this.effectiveIceServers(),
                iceTransportPolicy: this.policy === 'relay' ? 'relay' : 'all'
              });
            } catch {}
          }
        }
        break;
      case 'session.pending':
        this.sessionId = msg.sessionId;
        this.role = 'controller';
        this.peerDeviceId = msg.targetDeviceId;
        this.peerName = msg.targetName;
        this.onState(`Awaiting approval from ${msg.targetName}…`);
        break;
      case 'session.request':
        await this.onIncomingRequest?.(msg);
        break;
      case 'session.auth_challenge':
        await this.onAuthChallenge?.(msg);
        break;
      case 'session.auth_response':
        await this.onAuthResponse?.(msg);
        break;
      case 'session.approved': {
        this.sessionId = msg.sessionId;
        this.role = msg.role;
        this.peerDeviceId = msg.peerDeviceId;
        this.peerName = msg.peerName;
        this.permissions = msg.permissions ?? { view: true, control: false };
        if (Array.isArray(msg.iceServers)) this.iceServers = msg.iceServers;
        if (msg.turnExpiresAt) this.scheduleTurnRefresh(msg.turnExpiresAt);
        this.onPermissions(this.permissions);
        this.onState(this.policy === 'relay' ? 'Connecting through relay…' : 'Negotiating direct connection…');
        await this.startPeerConnection();
        break;
      }
      case 'session.reject':
        this.endSessionLocal('Request declined');
        this.onError(msg.message || 'The remote host declined the connection request.');
        break;
      case 'session.cancel':
        this.endSessionLocal('Request cancelled');
        break;
      case 'session.permissions_update':
        this.permissions = msg.permissions ?? { view: true, control: false };
        this.onPermissions(this.permissions);
        break;
      case 'session.disconnected':
      case 'session.timeout':
        this.endSessionLocal(msg.message || 'Disconnected');
        break;
      case 'session.error':
        this.endSessionLocal('Failed');
        this.onError(msg.message || 'Session error.');
        break;
      case 'webrtc.offer':
        if (!this.pc || msg.sessionId !== this.sessionId) return;
        await this.pc.setRemoteDescription(new RTCSessionDescription(msg.sdp));
        this.remoteDescriptionSet = true;
        await this.flushCandidates();
        const answer = await this.pc.createAnswer();
        await this.pc.setLocalDescription(answer);
        this.sendSignal({
          type: 'webrtc.answer',
          sessionId: this.sessionId,
          sdp: { type: answer.type, sdp: answer.sdp }
        });
        break;
      case 'webrtc.answer':
        if (!this.pc || msg.sessionId !== this.sessionId) return;
        await this.pc.setRemoteDescription(new RTCSessionDescription(msg.sdp));
        this.remoteDescriptionSet = true;
        await this.flushCandidates();
        break;
      case 'webrtc.ice_candidate':
        if (!this.pc || msg.sessionId !== this.sessionId || !msg.candidate) return;
        if (this.policy === 'direct' && String(msg.candidate.candidate || '').includes(' typ relay ')) return;
        if (!this.remoteDescriptionSet) {
          this.pendingCandidates.push(msg.candidate);
        } else {
          await this.pc.addIceCandidate(new RTCIceCandidate(msg.candidate));
        }
        break;
      case 'error':
        this.onError(msg.message || 'Signaling error.');
        break;
    }
  }

  sendSignal(payload) {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(payload));
    }
  }

  requestSession(targetDeviceId, requestControl = true, authMode = 'interactive') {
    const clean = String(targetDeviceId).replace(/\s+/g, '');
    this.sendSignal({
      type: 'session.request',
      targetDeviceId: clean,
      authMode,
      permissions: { view: true, control: Boolean(requestControl) }
    });
  }

  approveSession(sessionId, allowControl, stream) {
    this.localStream = stream;
    this.sendSignal({
      type: 'session.approve',
      sessionId,
      permissions: { view: true, control: Boolean(allowControl) }
    });
  }

  rejectSession(sessionId, reason) {
    this.sendSignal({ type: 'session.reject', sessionId, reason });
  }

  revokeControl() {
    if (!this.sessionId || this.role !== 'host') return;
    this.permissions = { view: true, control: false };
    this.onPermissions(this.permissions);
    this.sendSignal({
      type: 'session.permissions_update',
      sessionId: this.sessionId,
      permissions: this.permissions
    });
    this.sendDataChannel({ kind: 'permissions', permissions: this.permissions });
  }

  async replaceHostStream(newStream) {
    if (this.role !== 'host' || !this.videoSender) return;
    const newTrack = newStream.getVideoTracks()[0];
    if (!newTrack) return;
    if ('contentHint' in newTrack) newTrack.contentHint = 'detail';
    await this.videoSender.replaceTrack(newTrack);
    if (this.localStream) {
      for (const old of this.localStream.getTracks()) old.stop();
    }
    this.localStream = newStream;
    await this.applySenderQuality(this.quality.currentParams());
  }

  sendMonitorsList(monitors, activeSourceId) {
    this.sendDataChannel({ kind: 'monitor.list', monitors, activeSourceId });
  }

  requestMonitorSwitch(sourceId) {
    if (this.role === 'controller') {
      this.sendDataChannel({ kind: 'monitor.switch', sourceId });
    }
  }

  disconnectSession() {
    if (this.sessionId) {
      this.sendSignal({ type: 'session.disconnect', sessionId: this.sessionId });
    }
    this.endSessionLocal('Disconnected');
  }

  async startPeerConnection() {
    this.closePeerConnection();
    this.remoteDescriptionSet = false;
    this.pendingCandidates = [];

    const config = {
      iceServers: this.effectiveIceServers(),
      iceTransportPolicy: this.policy === 'relay' ? 'relay' : 'all'
    };

    const pc = new RTCPeerConnection(config);
    this.pc = pc;

    pc.onicecandidate = event => {
      if (!event.candidate || !this.sessionId) return;
      if (this.policy === 'direct' && event.candidate.type === 'relay') return;
      this.sendSignal({
        type: 'webrtc.ice_candidate',
        sessionId: this.sessionId,
        candidate: event.candidate.toJSON()
      });
    };

    pc.oniceconnectionstatechange = () => {
      if (this.pc !== pc) return;
      const state = pc.iceConnectionState;
      if (state === 'connected' || state === 'completed') {
        this.onState('Connected');
        this.sendSignal({ type: 'session.connected', sessionId: this.sessionId });
      } else if (state === 'disconnected') {
        this.onState('Reconnecting…');
        if (this.turnExpiresAt && Math.floor(Date.now() / 1000) >= this.turnExpiresAt - 120) {
          this.sendSignal({ type: 'turn.credentials' });
        }
        if (this.role === 'controller' && typeof pc.restartIce === 'function') {
          pc.restartIce();
          this.createAndSendOffer().catch(() => {});
        }
      } else if (state === 'failed') {
        this.onState('Failed');
        this.onError('WebRTC ICE connection failed. Try enabling TURN relay or checking firewall rules.');
      }
    };

    pc.ontrack = event => {
      if (this.pc !== pc) return;
      const stream = event.streams?.[0] ?? new MediaStream([event.track]);
      this.onRemoteStream(stream);
    };

    pc.ondatachannel = event => {
      if (event.channel.label === 'deskany-control') {
        this.attachDataChannel(event.channel);
      } else if (event.channel.label === 'deskany-data') {
        this.transfer.attachChannel(event.channel);
      }
    };

    if (this.role === 'host' && this.localStream) {
      for (const track of this.localStream.getVideoTracks()) {
        if ('contentHint' in track) track.contentHint = 'detail';
        const sender = pc.addTrack(track, this.localStream);
        this.videoSender = sender;
        const transceiver = pc.getTransceivers().find(t => t.sender === sender);
        if (transceiver) preferHardwareCodecs(transceiver);
        await this.applySenderQuality(this.quality.currentParams());
      }
    }

    if (this.role === 'controller') {
      const transceiver = pc.addTransceiver('video', { direction: 'recvonly' });
      preferHardwareCodecs(transceiver);
      const dc = pc.createDataChannel('deskany-control', { ordered: true });
      this.attachDataChannel(dc);
      const dataDc = pc.createDataChannel('deskany-data', { ordered: true });
      this.transfer.attachChannel(dataDc);
      await this.createAndSendOffer();
    }

    this.startStatsPolling();
  }

  async createAndSendOffer() {
    if (!this.pc || !this.sessionId || this.makingOffer) return;
    this.makingOffer = true;
    try {
      const offer = await this.pc.createOffer();
      await this.pc.setLocalDescription(offer);
      this.sendSignal({
        type: 'webrtc.offer',
        sessionId: this.sessionId,
        sdp: { type: offer.type, sdp: offer.sdp }
      });
    } finally {
      this.makingOffer = false;
    }
  }

  async flushCandidates() {
    while (this.pendingCandidates.length && this.pc) {
      const cand = this.pendingCandidates.shift();
      await this.pc.addIceCandidate(new RTCIceCandidate(cand));
    }
  }

  attachDataChannel(dc) {
    this.dc = dc;
    dc.onmessage = event => {
      if (typeof event.data !== 'string') return;
      let msg;
      try { msg = JSON.parse(event.data); } catch { return; }
      if (msg.kind === 'permissions') {
        this.permissions = msg.permissions ?? { view: true, control: false };
        this.onPermissions(this.permissions);
        return;
      }
      if (msg.kind === 'monitor.list') {
        this.onMonitorsList(msg.monitors ?? [], msg.activeSourceId);
        return;
      }
      if (msg.kind === 'monitor.switch' && this.role === 'host') {
        this.onMonitorSwitchRequest(msg.sourceId);
        return;
      }
      if (this.role === 'host' && this.permissions.control) {
        this.onInputEvent(msg);
      }
    };
  }

  sendDataChannel(payload) {
    if (this.dc?.readyState === 'open') {
      this.dc.send(JSON.stringify(payload));
    }
  }

  startStatsPolling() {
    clearInterval(this.statsTimer);
    this.lastBytes = 0;
    this.lastStatsAt = Date.now();
    this.statsTimer = setInterval(async () => {
      if (!this.pc) return;
      try {
        const stats = await this.pc.getStats();
        let activePair = null;
        let localCand = null;
        let remoteCand = null;
        let fps = 0;
        let width = 0;
        let height = 0;
        let packetsLost = 0;
        let bytes = 0;
        let codecName = '';
        let encoderImpl = '';

        stats.forEach(report => {
          if (report.type === 'transport' && report.selectedCandidatePairId) {
            activePair = stats.get(report.selectedCandidatePairId);
          }
          if (!activePair && report.type === 'candidate-pair' && report.nominated && report.state === 'succeeded') {
            activePair = report;
          }
          if (report.type === 'inbound-rtp' && report.kind === 'video') {
            fps = Math.round(report.framesPerSecond ?? 0);
            width = report.frameWidth ?? 0;
            height = report.frameHeight ?? 0;
            packetsLost = report.packetsLost ?? 0;
            bytes = report.bytesReceived ?? 0;
            const c = report.codecId ? stats.get(report.codecId) : null;
            if (c?.mimeType) codecName = c.mimeType.replace('video/', '');
            if (report.decoderImplementation) encoderImpl = report.decoderImplementation;
          }
          if (report.type === 'outbound-rtp' && report.kind === 'video') {
            fps = Math.round(report.framesPerSecond ?? 0);
            width = report.frameWidth ?? 0;
            height = report.frameHeight ?? 0;
            bytes = report.bytesSent ?? 0;
            const c = report.codecId ? stats.get(report.codecId) : null;
            if (c?.mimeType) codecName = c.mimeType.replace('video/', '');
            if (report.encoderImplementation) encoderImpl = report.encoderImplementation;
          }
        });

        if (activePair) {
          localCand = stats.get(activePair.localCandidateId);
          remoteCand = stats.get(activePair.remoteCandidateId);
        }

        const now = Date.now();
        const dt = Math.max(0.1, (now - this.lastStatsAt) / 1000);
        const bitrateKbps = Math.round(((bytes - this.lastBytes) * 8) / dt / 1000);
        this.lastBytes = bytes;
        this.lastStatsAt = now;

        const rttMs = activePair?.currentRoundTripTime != null ? Math.round(activePair.currentRoundTripTime * 1000) : null;
        const localType = localCand?.candidateType ?? 'unknown';
        const remoteType = remoteCand?.candidateType ?? 'unknown';
        const isRelayed = localType === 'relay' || remoteType === 'relay';

        if (this.role === 'host' && this.videoSender) {
          const updatedParams = this.quality.evaluate({ rttMs, packetsLost, isRelayed });
          this.applySenderQuality(updatedParams);
        }
        const connectionType = activePair
          ? (isRelayed ? `TURN Relay (${localType} ↔ ${remoteType})` : `Direct P2P (${localType} ↔ ${remoteType})`)
          : 'Negotiating…';

        this.onStats({
          connectionType,
          isRelayed,
          localType,
          remoteType,
          rttMs,
          fps,
          width,
          height,
          bitrateKbps: Math.max(0, bitrateKbps),
          packetsLost,
          codec: codecName ? `${codecName}${encoderImpl ? ` (${encoderImpl})` : ''}` : '--'
        });
      } catch {}
    }, 1000);
  }

  closePeerConnection() {
    clearInterval(this.statsTimer);
    this.statsTimer = null;
    this.videoSender = null;
    this.transfer.detach();
    if (this.dc) {
      try { this.dc.close(); } catch {}
      this.dc = null;
    }
    if (this.pc) {
      try { this.pc.close(); } catch {}
      this.pc = null;
    }
    if (this.localStream) {
      this.localStream.getTracks().forEach(t => t.stop());
      this.localStream = null;
    }
  }

  endSessionLocal(statusText = 'Online · Ready') {
    this.closePeerConnection();
    this.sessionId = null;
    this.role = null;
    this.peerName = null;
    this.peerDeviceId = null;
    this.permissions = { view: true, control: false };
    this.onPermissions(this.permissions);
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.onState(statusText === 'Offline' ? 'Offline' : statusText);
    }
  }
}
