import { randomBytes, randomUUID, createHash, timingSafeEqual } from 'node:crypto';
import { DEVICE_ID_PATTERN, deriveDeviceId, verifyRegistrationSignature } from './auth.mjs';
import { createTurnCredentials } from './turn.mjs';

const MAX_SDP_BYTES = 32 * 1024;
const MAX_ICE_BYTES = 4 * 1024;

export function createSignalingV2({
  send,
  reject,
  nameOf,
  accessKey = '',
  turnSecret = '',
  stunUrls = [],
  turnUrls = [],
  turnTtlSeconds = 3600,
  presenceTtlMs = 60_000,
  approvalTimeoutMs = 45_000,
  maxDevices = 1024,
  maxSessions = 512,
  log = () => {}
}) {
  const devices = new Map();   // deviceId -> { deviceId, publicKey, name, ws, lastSeen, sessions: Set<string> }
  const sessions = new Map();  // sessionId -> { id, controllerId, hostId, controller, host, state, requestedPermissions, permissions, token, timer, createdAt }

  function checkAccessKey(candidate) {
    if (!accessKey) return true;
    if (typeof candidate !== 'string') return false;
    return timingSafeEqual(
      createHash('sha256').update(accessKey).digest(),
      createHash('sha256').update(candidate).digest()
    );
  }

  function issueIceServers(deviceId) {
    return createTurnCredentials({
      deviceId,
      turnSecret,
      stunUrls,
      turnUrls,
      ttlSeconds: turnTtlSeconds
    });
  }

  function endSession(sessionId, reason, code = 'SESSION_ENDED', notifyType = 'session.disconnected') {
    const session = sessions.get(sessionId);
    if (!session) return;
    sessions.delete(sessionId);
    clearTimeout(session.timer);

    for (const devId of [session.controllerId, session.hostId]) {
      const dev = devices.get(devId);
      dev?.sessions.delete(sessionId);
    }

    for (const [peerWs, role] of [[session.controller, 'controller'], [session.host, 'host']]) {
      if (!peerWs) continue;
      send(peerWs, {
        type: notifyType,
        sessionId,
        role,
        code,
        message: reason
      });
    }
    log('info', 'session.ended', { sessionId, reason, code });
  }

  function cleanupDevice(ws, reason = 'Device disconnected.') {
    if (ws.pendingChallenge) {
      ws.pendingChallenge = undefined;
    }
    const deviceId = ws.deviceId;
    if (!deviceId) return;
    const entry = devices.get(deviceId);
    if (entry && entry.ws === ws) {
      for (const sessionId of [...entry.sessions]) {
        const session = sessions.get(sessionId);
        if (!session) continue;
        if (session.state === 'pending' && session.controller === ws) {
          sessions.delete(sessionId);
          clearTimeout(session.timer);
          devices.get(session.hostId)?.sessions.delete(sessionId);
          send(session.host, {
            type: 'session.cancel',
            sessionId,
            fromDeviceId: deviceId,
            message: 'Controller disconnected before approval.'
          });
        } else {
          endSession(sessionId, reason, 'PEER_DISCONNECTED', 'session.disconnected');
        }
      }
      devices.delete(deviceId);
      log('info', 'device.offline', { deviceId });
    }
    ws.deviceId = undefined;
  }

  function pruneExpiredPresence(now = Date.now()) {
    for (const [deviceId, entry] of devices) {
      if (now - entry.lastSeen > presenceTtlMs) {
        log('warn', 'device.presence_expired', { deviceId });
        cleanupDevice(entry.ws, 'Device presence timed out.');
        try {
          send(entry.ws, { type: 'session.timeout', message: 'Device heartbeat timed out.' });
          entry.ws.close(1000, 'Presence timeout');
        } catch {}
      }
    }
  }

  function handleMessage(ws, msg) {
    const type = msg.type;
    if (typeof type !== 'string') {
      reject(ws, 'Missing message type.');
      return true;
    }

    // Only handle v2 dot-delimited signaling messages here
    if (!type.includes('.')) return false;

    if (type === 'device.register') {
      if (!checkAccessKey(msg.accessKey)) {
        reject(ws, 'Relay access key is missing or incorrect.');
        return true;
      }
      if (ws.registered || ws.room || ws.deviceId) {
        reject(ws, 'Connection already registered.');
        return true;
      }
      if (msg.version !== 2 || typeof msg.deviceId !== 'string' || !DEVICE_ID_PATTERN.test(msg.deviceId) || typeof msg.publicKey !== 'string') {
        reject(ws, 'Invalid device registration payload.');
        return true;
      }
      let derived;
      try {
        derived = deriveDeviceId(msg.publicKey);
      } catch {
        reject(ws, 'Invalid Ed25519 public key.');
        return true;
      }
      if (derived !== msg.deviceId) {
        reject(ws, 'Device ID does not match public key.');
        return true;
      }
      if (devices.size >= maxDevices && !devices.has(msg.deviceId)) {
        reject(ws, 'Signaling server device capacity reached.');
        return true;
      }

      const nonce = randomBytes(32).toString('hex');
      ws.pendingChallenge = {
        deviceId: msg.deviceId,
        publicKey: msg.publicKey,
        name: nameOf(msg.name),
        nonce,
        expiresAt: Date.now() + 10_000
      };
      send(ws, {
        type: 'device.challenge',
        deviceId: msg.deviceId,
        nonce,
        expiresAt: ws.pendingChallenge.expiresAt
      });
      return true;
    }

    if (type === 'device.auth') {
      const challenge = ws.pendingChallenge;
      if (!challenge || Date.now() > challenge.expiresAt) {
        reject(ws, 'Registration challenge missing or expired.');
        return true;
      }
      if (typeof msg.signature !== 'string' || !verifyRegistrationSignature({
        deviceId: challenge.deviceId,
        publicKeyBase64: challenge.publicKey,
        nonce: challenge.nonce,
        signatureBase64: msg.signature
      })) {
        reject(ws, 'Device authentication signature failed.');
        return true;
      }

      ws.pendingChallenge = undefined;
      ws.registered = true;
      clearTimeout(ws.handshakeTimer);

      // If an older socket for this authenticated deviceId exists, replace it cleanly
      const existing = devices.get(challenge.deviceId);
      if (existing && existing.ws !== ws) {
        cleanupDevice(existing.ws, 'Replaced by new authenticated connection.');
        try { existing.ws.close(1000, 'Replaced'); } catch {}
      }

      ws.deviceId = challenge.deviceId;
      ws.name = challenge.name;
      devices.set(challenge.deviceId, {
        deviceId: challenge.deviceId,
        publicKey: challenge.publicKey,
        name: challenge.name,
        ws,
        lastSeen: Date.now(),
        sessions: new Set()
      });

      const turn = issueIceServers(challenge.deviceId);
      send(ws, {
        type: 'device.registered',
        version: 2,
        deviceId: challenge.deviceId,
        name: challenge.name,
        heartbeatIntervalMs: Math.floor(presenceTtlMs / 3),
        presenceTtlMs,
        iceServers: turn.iceServers,
        turnExpiresAt: turn.expiresAt
      });
      log('info', 'device.registered', { deviceId: challenge.deviceId });
      return true;
    }

    // All remaining v2 operations require an authenticated device
    if (!ws.deviceId || !devices.has(ws.deviceId)) {
      reject(ws, 'Device is not authenticated.');
      return true;
    }

    const me = devices.get(ws.deviceId);
    me.lastSeen = Date.now();

    if (type === 'device.heartbeat') {
      send(ws, { type: 'device.heartbeat_ack', serverTime: Date.now() });
      return true;
    }

    if (type === 'device.unregister') {
      cleanupDevice(ws, 'Device unregistered.');
      send(ws, { type: 'device.unregistered' });
      ws.close(1000, 'Unregistered');
      return true;
    }

    if (type === 'turn.credentials') {
      const turn = issueIceServers(ws.deviceId);
      send(ws, {
        type: 'turn.credentials',
        iceServers: turn.iceServers,
        ttlSeconds: turn.ttlSeconds,
        expiresAt: turn.expiresAt
      });
      return true;
    }

    if (type === 'session.request') {
      const targetId = typeof msg.targetDeviceId === 'string' ? msg.targetDeviceId.replace(/\s+/g, '') : '';
      if (!DEVICE_ID_PATTERN.test(targetId)) {
        send(ws, { type: 'session.error', code: 'INVALID_DEVICE_ID', message: 'Enter a valid 9-digit Deskany Device ID.' });
        return true;
      }
      if (targetId === ws.deviceId) {
        send(ws, { type: 'session.error', code: 'SELF_CONNECT', message: 'You cannot connect to your own Device ID.' });
        return true;
      }
      const target = devices.get(targetId);
      if (!target) {
        send(ws, { type: 'session.error', code: 'DEVICE_OFFLINE', message: 'Target device is offline or unreachable.' });
        return true;
      }
      if (sessions.size >= maxSessions) {
        send(ws, { type: 'session.error', code: 'CAPACITY_REACHED', message: 'Signaling server session capacity reached.' });
        return true;
      }
      const now = Date.now();
      if (!me.reqWindow || now - me.reqWindow.since > 60_000) {
        me.reqWindow = { since: now, count: 0 };
      }
      if (++me.reqWindow.count > 12) {
        send(ws, { type: 'session.error', code: 'RATE_LIMITED', message: 'Too many connection requests. Wait a minute and try again.' });
        return true;
      }

      const requestedPermissions = {
        view: true,
        control: Boolean(msg.permissions?.control)
      };
      const authMode = ['interactive', 'password', 'unattended'].includes(msg.authMode) ? msg.authMode : 'interactive';

      const sessionId = randomUUID();
      const token = randomBytes(32).toString('hex');
      const expiresAt = Date.now() + approvalTimeoutMs;

      const session = {
        id: sessionId,
        controllerId: ws.deviceId,
        hostId: targetId,
        controller: ws,
        host: target.ws,
        state: 'pending',
        authMode,
        requestedPermissions,
        permissions: { view: true, control: false },
        token,
        createdAt: Date.now(),
        timer: setTimeout(() => {
          const s = sessions.get(sessionId);
          if (!s || s.state !== 'pending') return;
          endSession(sessionId, 'Host approval timed out.', 'APPROVAL_TIMEOUT', 'session.timeout');
        }, approvalTimeoutMs)
      };

      sessions.set(sessionId, session);
      me.sessions.add(sessionId);
      target.sessions.add(sessionId);

      send(ws, {
        type: 'session.pending',
        sessionId,
        targetDeviceId: targetId,
        targetName: target.name,
        authMode,
        expiresAt
      });
      send(target.ws, {
        type: 'session.request',
        sessionId,
        fromDeviceId: ws.deviceId,
        fromPublicKey: me.publicKey,
        fromName: me.name,
        authMode,
        permissions: requestedPermissions,
        expiresAt
      });
      log('info', 'session.request', { sessionId, from: ws.deviceId, to: targetId, authMode });
      return true;
    }

    if (type === 'session.auth_challenge') {
      const session = sessions.get(msg.sessionId);
      if (!session || session.host !== ws || session.state !== 'pending') {
        send(ws, { type: 'session.error', sessionId: msg.sessionId, code: 'INVALID_SESSION', message: 'Pending session not found.' });
        return true;
      }
      if (typeof msg.nonce !== 'string' || msg.nonce.length > 128) return true;
      send(session.controller, {
        type: 'session.auth_challenge',
        sessionId: session.id,
        fromDeviceId: ws.deviceId,
        nonce: msg.nonce,
        salt: typeof msg.salt === 'string' ? msg.salt.slice(0, 128) : undefined,
        method: typeof msg.method === 'string' ? msg.method.slice(0, 32) : 'password'
      });
      return true;
    }

    if (type === 'session.auth_response') {
      const session = sessions.get(msg.sessionId);
      if (!session || session.controller !== ws || session.state !== 'pending') {
        send(ws, { type: 'session.error', sessionId: msg.sessionId, code: 'INVALID_SESSION', message: 'Pending session not found.' });
        return true;
      }
      if (typeof msg.proof !== 'string' || msg.proof.length > 512) return true;
      send(session.host, {
        type: 'session.auth_response',
        sessionId: session.id,
        fromDeviceId: ws.deviceId,
        proof: msg.proof,
        method: typeof msg.method === 'string' ? msg.method.slice(0, 32) : 'password'
      });
      return true;
    }

    if (type === 'session.approve') {
      const session = sessions.get(msg.sessionId);
      if (!session || session.host !== ws || session.state !== 'pending') {
        send(ws, { type: 'session.error', sessionId: msg.sessionId, code: 'INVALID_SESSION', message: 'Pending session not found.' });
        return true;
      }
      clearTimeout(session.timer);
      session.state = 'approved';
      session.permissions = {
        view: true,
        control: Boolean(msg.permissions?.control) && session.requestedPermissions.control
      };

      const hostIce = issueIceServers(session.hostId);
      const controllerIce = issueIceServers(session.controllerId);

      send(session.host, {
        type: 'session.approved',
        sessionId: session.id,
        role: 'host',
        peerDeviceId: session.controllerId,
        peerName: devices.get(session.controllerId)?.name ?? 'Controller',
        permissions: session.permissions,
        sessionToken: session.token,
        iceServers: hostIce.iceServers,
        turnExpiresAt: hostIce.expiresAt
      });
      send(session.controller, {
        type: 'session.approved',
        sessionId: session.id,
        role: 'controller',
        peerDeviceId: session.hostId,
        peerName: devices.get(session.hostId)?.name ?? 'Host',
        permissions: session.permissions,
        sessionToken: session.token,
        iceServers: controllerIce.iceServers,
        turnExpiresAt: controllerIce.expiresAt
      });
      log('info', 'session.approved', { sessionId: session.id, control: session.permissions.control });
      return true;
    }

    if (type === 'session.reject') {
      const session = sessions.get(msg.sessionId);
      if (!session || session.host !== ws || session.state !== 'pending') {
        send(ws, { type: 'session.error', sessionId: msg.sessionId, code: 'INVALID_SESSION', message: 'Pending session not found.' });
        return true;
      }
      sessions.delete(session.id);
      clearTimeout(session.timer);
      devices.get(session.controllerId)?.sessions.delete(session.id);
      devices.get(session.hostId)?.sessions.delete(session.id);

      send(session.controller, {
        type: 'session.reject',
        sessionId: session.id,
        message: typeof msg.reason === 'string' ? nameOf(msg.reason) : 'The host declined the connection request.'
      });
      log('info', 'session.rejected', { sessionId: session.id });
      return true;
    }

    if (type === 'session.cancel') {
      const session = sessions.get(msg.sessionId);
      if (!session || session.controller !== ws || session.state !== 'pending') {
        return true;
      }
      sessions.delete(session.id);
      clearTimeout(session.timer);
      devices.get(session.controllerId)?.sessions.delete(session.id);
      devices.get(session.hostId)?.sessions.delete(session.id);

      send(session.host, {
        type: 'session.cancel',
        sessionId: session.id,
        fromDeviceId: ws.deviceId,
        message: 'Controller cancelled the connection request.'
      });
      log('info', 'session.cancelled', { sessionId: session.id });
      return true;
    }

    if (type === 'webrtc.offer' || type === 'webrtc.answer' || type === 'webrtc.ice_candidate') {
      const session = sessions.get(msg.sessionId);
      if (!session || (session.host !== ws && session.controller !== ws) || !['approved', 'connected'].includes(session.state)) {
        send(ws, { type: 'session.error', sessionId: msg.sessionId, code: 'UNAUTHORIZED_SIGNAL', message: 'Session is not authorized for WebRTC signaling.' });
        return true;
      }
      const peer = session.host === ws ? session.controller : session.host;
      if (type === 'webrtc.offer' || type === 'webrtc.answer') {
        if (!msg.sdp || typeof msg.sdp.sdp !== 'string' || typeof msg.sdp.type !== 'string' || Buffer.byteLength(msg.sdp.sdp) > MAX_SDP_BYTES) {
          reject(ws, 'Invalid or oversized SDP payload.');
          return true;
        }
        send(peer, {
          type,
          sessionId: session.id,
          fromDeviceId: ws.deviceId,
          sdp: { type: msg.sdp.type, sdp: msg.sdp.sdp }
        });
      } else {
        const serialized = JSON.stringify(msg.candidate ?? null);
        if (serialized.length > MAX_ICE_BYTES) {
          reject(ws, 'Oversized ICE candidate.');
          return true;
        }
        send(peer, {
          type,
          sessionId: session.id,
          fromDeviceId: ws.deviceId,
          candidate: msg.candidate ?? null
        });
      }
      return true;
    }

    if (type === 'session.connected') {
      const session = sessions.get(msg.sessionId);
      if (!session || (session.host !== ws && session.controller !== ws) || !['approved', 'connected'].includes(session.state)) {
        return true;
      }
      session.state = 'connected';
      const peer = session.host === ws ? session.controller : session.host;
      send(peer, {
        type: 'session.connected',
        sessionId: session.id,
        fromDeviceId: ws.deviceId,
        candidateType: typeof msg.candidateType === 'string' ? msg.candidateType.slice(0, 32) : undefined
      });
      return true;
    }

    if (type === 'session.permissions_update') {
      const session = sessions.get(msg.sessionId);
      if (!session || session.host !== ws || !['approved', 'connected'].includes(session.state)) {
        return true;
      }
      session.permissions = {
        view: true,
        control: Boolean(msg.permissions?.control)
      };
      send(session.controller, {
        type: 'session.permissions_update',
        sessionId: session.id,
        permissions: session.permissions
      });
      log('info', 'session.permissions_update', { sessionId: session.id, control: session.permissions.control });
      return true;
    }

    if (type === 'session.disconnected' || type === 'session.disconnect') {
      const session = sessions.get(msg.sessionId);
      if (!session || (session.host !== ws && session.controller !== ws)) {
        return true;
      }
      endSession(session.id, 'Session ended by peer.', 'PEER_ENDED', 'session.disconnected');
      return true;
    }

    reject(ws, `Unknown signaling operation: ${type}`);
    return true;
  }

  function closeAll() {
    for (const sessionId of [...sessions.keys()]) {
      endSession(sessionId, 'Signaling server shutting down.', 'SERVER_SHUTDOWN', 'session.disconnected');
    }
    devices.clear();
  }

  return {
    devices,
    sessions,
    handleMessage,
    cleanupDevice,
    pruneExpiredPresence,
    closeAll
  };
}
