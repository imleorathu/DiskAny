import http from 'node:http';
import { randomUUID, createHash, timingSafeEqual } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { WebSocketServer, WebSocket } from 'ws';
import { createSignalingV2 } from './signaling-v2.mjs';
import { resolveIceConfigFromEnv } from './turn.mjs';

const MAX_FRAME = 4 * 1024 * 1024 + 36;
const MAX_CONTROL_V1 = 2048;
const MAX_SIGNAL_V2 = 65_536;
const roomPattern = /^[a-f0-9]{64}$/;
const nameOf = value => typeof value === 'string' ? value.replace(/[\x00-\x1f\x7f]/g, '').slice(0, 80) : 'Computer';

export function createRelay({ maxConnections = 256, maxRooms = 128, perIPLimit = 16,
  joinTimeout = 30_000, handshakeTimeout = 10_000, heartbeatInterval = 20_000,
  frameTimeout = 15_000, trustProxy = false, accessKey = "",
  turnSecret = "", stunUrls = [], turnUrls = [], turnTtlSeconds = 3600,
  presenceTtlMs = 60_000, approvalTimeoutMs = 45_000,
  log = (level, event, details = {}) => {
    if (process.env.LOG_JSON === '1') console.log(JSON.stringify({ ts: new Date().toISOString(), level, event, ...details }));
  } } = {}) {
  const rooms = new Map();
  const perIP = new Map();
  const attempts = new Map();
  const server = http.createServer((req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (req.url === '/healthz') { res.writeHead(200, {'Content-Type': 'application/json'}); res.end('{"ok":true,"protocol":1}'); }
    else if (req.url === '/healthz/v2') {
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify({ ok: true, protocols: [1, 2], devices: v2.devices.size, sessions: v2.sessions.size, rooms: rooms.size }));
    }
    else { res.writeHead(404); res.end('Not found'); }
  });
  server.headersTimeout = 10_000; server.requestTimeout = 15_000; server.maxHeadersCount = 32;
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME, perMessageDeflate: false });
  const send = (socket, message) => { if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message)); };
  const reject = (socket, message) => { send(socket, {type: 'error', message}); socket.close(1008, 'Request rejected'); };
  const v2 = createSignalingV2({
    send, reject, nameOf, accessKey, turnSecret, stunUrls, turnUrls,
    turnTtlSeconds, presenceTtlMs, approvalTimeoutMs, log
  });
  function finish(room, reason) {
    if (!room || rooms.get(room.id) !== room) return;
    rooms.delete(room.id);
    clearTimeout(room.pendingTimer); clearTimeout(room.frameTimer);
    for (const client of [room.host, room.viewer]) {
      if (!client) continue;
      client.room = undefined;
      send(client, {type: 'ended', message: reason});
      client.close(1000, 'Session ended');
    }
  }
  server.on('upgrade', (req, socket, head) => {
    const ip = trustProxy ? String(req.headers['x-forwarded-for'] ?? req.socket.remoteAddress).split(',')[0].trim() : req.socket.remoteAddress;
    const now = Date.now();
    if (!attempts.has(ip) && attempts.size >= 10_000) {
      socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n'); return;
    }
    let rate = attempts.get(ip);
    if (!rate || now - rate.since > 60_000) { rate = {since: now, count: 0}; attempts.set(ip, rate); }
    rate.count++;
    // No origin-bearing web pages may use the relay. Desktop Electron file: pages may use null or file://.
    const origin = req.headers.origin;
    if (req.url !== '/relay' || (origin && !['null', 'file://'].includes(origin)) || wss.clients.size >= maxConnections ||
        (perIP.get(ip) ?? 0) >= perIPLimit || rate.count > 60) {
      socket.end('HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\n\r\n'); return;
    }
    wss.handleUpgrade(req, socket, head, ws => {
      perIP.set(ip, (perIP.get(ip) ?? 0) + 1);
      ws.ip = ip;
      wss.emit('connection', ws);
    });
  });
  wss.on('connection', ws => {
    ws.alive = true;
    ws.rateStart = Date.now(); ws.controlCount = 0;
    ws.handshakeTimer = setTimeout(() => reject(ws, 'Registration timed out.'), handshakeTimeout);
    ws.on('pong', () => { ws.alive = true; });
    ws.on('error', () => {});
    ws.on('close', () => {
      clearTimeout(ws.handshakeTimer);
      perIP.set(ws.ip, Math.max(0, (perIP.get(ws.ip) ?? 1) - 1));
      if (!perIP.get(ws.ip)) perIP.delete(ws.ip);
      if (ws.room) {
        const room = ws.room;
        if (ws === room.viewer && !room.connected) {
          clearTimeout(room.pendingTimer);
          room.viewer = undefined; room.requestId = undefined;
          send(room.host, {type: 'cancelled'});
        } else finish(room, 'The other computer disconnected.');
      }
      v2.cleanupDevice(ws);
    });
    ws.on('message', (data, binary) => {
      if (binary) {
        const room = ws.room;
        if (!room?.connected || room.host !== ws || room.inFlight || data.length < 40 || data.length > MAX_FRAME) {
          reject(ws, 'Unexpected screen frame.'); return;
        }
        if (!room.frameWindow || Date.now() - room.frameWindow > 1000) { room.frameWindow = Date.now(); room.frameCount = 0; room.frameBytes = 0; }
        room.frameCount++; room.frameBytes += data.length;
        if (room.frameCount > 10 || room.frameBytes > 12 * 1024 * 1024) { reject(ws, 'Frame rate or bandwidth limit exceeded.'); return; }
        if (room.viewer.readyState !== WebSocket.OPEN || room.viewer.bufferedAmount > MAX_FRAME) { finish(room, 'Viewer is too slow.'); return; }
        room.inFlight = true;
        room.frameTimer = setTimeout(() => finish(room, 'The viewer stopped acknowledging frames.'), frameTimeout);
        room.viewer.send(data, {binary: true});
        return;
      }
      if (Date.now() - ws.rateStart > 1000) { ws.rateStart = Date.now(); ws.controlCount = 0; }
      if (++ws.controlCount > 120 || data.length > MAX_SIGNAL_V2) { reject(ws, 'Too many control messages.'); return; }
      let msg;
      try { msg = JSON.parse(data.toString()); } catch { reject(ws, 'Invalid JSON.'); return; }
      if (!msg || typeof msg !== 'object' || Array.isArray(msg)) { reject(ws, 'Invalid message.'); return; }
      if (v2.handleMessage(ws, msg)) return;
      if (ws.controlCount > 40 || data.length > MAX_CONTROL_V1) { reject(ws, 'Too many control messages.'); return; }
      const room = ws.room;
      if (msg.type === 'host' || msg.type === 'join') {
        if (accessKey && (typeof msg.accessKey !== 'string' || !timingSafeEqual(createHash('sha256').update(accessKey).digest(), createHash('sha256').update(msg.accessKey).digest()))) { reject(ws, 'Relay access key is missing or incorrect.'); return; }
        if (room || ws.registered || msg.version !== 1 || !roomPattern.test(msg.room)) { reject(ws, 'Invalid registration.'); return; }
        ws.registered = true; clearTimeout(ws.handshakeTimer); ws.name = nameOf(msg.name);
        if (msg.type === 'host') {
          if (rooms.has(msg.room) || rooms.size >= maxRooms) { reject(ws, 'Room unavailable.'); return; }
          const created = {id: msg.room, host: ws, connected: false, inFlight: false};
          rooms.set(msg.room, created); ws.room = created;
          send(ws, {type: 'hosted', version: 1});
        } else {
          const target = rooms.get(msg.room);
          if (!target || target.viewer) { reject(ws, 'Session unavailable. Check the invitation key.'); return; }
          ws.room = target; target.viewer = ws; target.requestId = randomUUID();
          target.pendingTimer = setTimeout(() => {
            if (target.connected || target.viewer !== ws) return;
            target.viewer = undefined; target.requestId = undefined; ws.room = undefined;
            send(ws, {type: 'ended', message: 'Host approval timed out.'}); ws.close(1000);
            send(target.host, {type: 'cancelled'});
          }, joinTimeout);
          send(ws, {type: 'waiting'});
          send(target.host, {type: 'request', requestId: target.requestId, name: ws.name});
        }
      } else if (msg.type === 'accept') {
        if (!room || room.host !== ws || room.connected || !room.viewer || msg.requestId !== room.requestId || typeof msg.allow !== 'boolean') { reject(ws, 'Invalid approval.'); return; }
        clearTimeout(room.pendingTimer);
        if (!msg.allow) {
          const viewer = room.viewer;
          viewer.room = undefined; room.viewer = undefined; room.requestId = undefined;
          send(viewer, {type: 'ended', message: 'The host declined the request.'}); viewer.close(1000);
        } else {
          room.connected = true;
          send(ws, {type: 'connected', role: 'host', name: room.viewer.name});
          send(room.viewer, {type: 'connected', role: 'viewer', name: ws.name});
        }
      } else if (msg.type === 'ack') {
        if (!room?.connected || room.viewer !== ws || !room.inFlight) { reject(ws, 'Unexpected acknowledgement.'); return; }
        room.inFlight = false; clearTimeout(room.frameTimer);
        send(room.host, {type: 'ack'});
      } else if (msg.type === 'end') {
        if (room) finish(room, 'Session ended.'); else ws.close(1000);
      } else reject(ws, 'Unknown operation.');
    });
  });
  const timer = setInterval(() => {
    for (const ws of wss.clients) {
      if (!ws.alive) { ws.terminate(); continue; }
      ws.alive = false; ws.ping();
    }
    v2.pruneExpiredPresence();
    const now = Date.now();
    for (const [ip, rate] of attempts) if (now - rate.since > 60_000) attempts.delete(ip);
  }, heartbeatInterval);
  timer.unref();
  return {
    server, rooms, devices: v2.devices, sessions: v2.sessions,
    async close() {
      clearInterval(timer);
      for (const room of [...rooms.values()]) finish(room, 'Relay shutting down.');
      v2.closeAll();
      for (const ws of wss.clients) { clearTimeout(ws.handshakeTimer); ws.terminate(); }
      await new Promise(resolve => wss.close(resolve));
      await new Promise(resolve => server.close(resolve));
    }
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const iceConfig = resolveIceConfigFromEnv(process.env);
  const relay = createRelay({
    trustProxy: process.env.TRUST_PROXY === '1',
    accessKey: process.env.RELAY_ACCESS_KEY ?? '',
    turnSecret: iceConfig.turnSecret,
    stunUrls: iceConfig.stunUrls,
    turnUrls: iceConfig.turnUrls,
    turnTtlSeconds: iceConfig.turnTtlSeconds,
    presenceTtlMs: Number(process.env.PRESENCE_TTL_MS ?? 60_000),
    approvalTimeoutMs: Number(process.env.APPROVAL_TIMEOUT_MS ?? 45_000)
  });
  const host = process.env.HOST ?? '127.0.0.1';
  const port = Number(process.env.PORT ?? 8787);
  relay.server.listen(port, host, () => console.log(`Deskany relay listening on ${host}:${port}`));
  let closing = false;
  for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, async () => { if (closing) return; closing = true; await relay.close(); process.exit(0); });
}
