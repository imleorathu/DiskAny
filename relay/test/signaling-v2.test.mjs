import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createHmac, generateKeyPairSync, sign } from 'node:crypto';
import { WebSocket } from 'ws';
import { createRelay } from '../server.mjs';
import { deriveDeviceId } from '../auth.mjs';

function makeDevice() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const spkiDer = publicKey.export({ format: 'der', type: 'spki' });
  const publicKeyBase64 = spkiDer.toString('base64');
  const deviceId = deriveDeviceId(publicKeyBase64);
  return {
    deviceId,
    publicKeyBase64,
    signChallenge(nonce) {
      const payload = Buffer.from(`deskany-register-v2:${deviceId}:${nonce}`, 'utf8');
      return sign(null, payload, privateKey).toString('base64');
    }
  };
}

async function setup(t, options = {}) {
  const relay = createRelay({
    turnSecret: 'test-turn-secret-do-not-use-in-prod',
    stunUrls: ['stun:turn.example.com:3478'],
    turnUrls: ['turn:turn.example.com:3478?transport=udp', 'turns:turn.example.com:5349?transport=tcp'],
    ...options
  });
  relay.server.listen(0, '127.0.0.1');
  await once(relay.server, 'listening');
  t.after(() => relay.close());
  const { port } = relay.server.address();
  const url = `ws://127.0.0.1:${port}/relay`;

  async function connect() {
    const ws = new WebSocket(url);
    const messages = [];
    const waiters = [];
    ws.on('message', data => {
      const msg = JSON.parse(data.toString());
      if (waiters.length) waiters.shift()(msg);
      else messages.push(msg);
    });
    await once(ws, 'open');
    const closePromise = once(ws, 'close').then(([code]) => code);
    const next = () => messages.length ? Promise.resolve(messages.shift()) : new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for message')), 3000);
      waiters.push(msg => { clearTimeout(timer); resolve(msg); });
    });
    const send = payload => ws.send(JSON.stringify(payload));
    const close = () => { if (ws.readyState < 2) ws.close(); return closePromise; };
    return { ws, send, next, close, closed: closePromise };
  }

  async function register(client, device, name = 'TestDevice', accessKey = '') {
    client.send({
      type: 'device.register',
      version: 2,
      deviceId: device.deviceId,
      publicKey: device.publicKeyBase64,
      name,
      accessKey
    });
    const challenge = await client.next();
    assert.equal(challenge.type, 'device.challenge');
    client.send({
      type: 'device.auth',
      signature: device.signChallenge(challenge.nonce)
    });
    const registered = await client.next();
    assert.equal(registered.type, 'device.registered');
    return registered;
  }

  return { relay, url, connect, register };
}

test('v2 device registration binds Device ID to Ed25519 key and prevents spoofing', async t => {
  const { connect, register } = await setup(t);
  const legit = makeDevice();
  const attacker = makeDevice();

  const c1 = await connect();
  const reg = await register(c1, legit, 'LegitMac');
  assert.equal(reg.deviceId, legit.deviceId);
  assert.ok(Array.isArray(reg.iceServers));
  assert.equal(reg.iceServers.length, 2);

  // Verify temporary TURN HMAC-SHA1 credential is valid and does not leak turnSecret
  const turnServer = reg.iceServers[1];
  assert.ok(turnServer.username.endsWith(`:${legit.deviceId}`));
  const expectedHmac = createHmac('sha1', 'test-turn-secret-do-not-use-in-prod').update(turnServer.username).digest('base64');
  assert.equal(turnServer.credential, expectedHmac);

  // Attacker tries to claim legit's deviceId using attacker's key
  const c2 = await connect();
  c2.send({
    type: 'device.register',
    version: 2,
    deviceId: legit.deviceId,
    publicKey: attacker.publicKeyBase64,
    name: 'Spoofer'
  });
  const err = await c2.next();
  assert.equal(err.type, 'error');
  assert.equal(await c2.closed, 1008);

  // Attacker tries to claim legit's deviceId & publicKey, then signs with attacker's private key
  const c3 = await connect();
  c3.send({
    type: 'device.register',
    version: 2,
    deviceId: legit.deviceId,
    publicKey: legit.publicKeyBase64,
    name: 'Spoofer2'
  });
  const ch = await c3.next();
  assert.equal(ch.type, 'device.challenge');
  c3.send({ type: 'device.auth', signature: attacker.signChallenge(ch.nonce) });
  const authErr = await c3.next();
  assert.equal(authErr.type, 'error');
  assert.equal(await c3.closed, 1008);

  await c1.close();
});

test('v2 session request, approval, WebRTC SDP/ICE exchange, permission revocation, and disconnect', async t => {
  const { connect, register } = await setup(t);
  const hostDev = makeDevice();
  const ctrlDev = makeDevice();
  const outsiderDev = makeDevice();

  const host = await connect();
  const ctrl = await connect();
  const outsider = await connect();
  await register(host, hostDev, 'HostBox');
  await register(ctrl, ctrlDev, 'CtrlBox');
  await register(outsider, outsiderDev, 'OutsiderBox');

  // Controller requests session
  ctrl.send({
    type: 'session.request',
    targetDeviceId: hostDev.deviceId,
    permissions: { view: true, control: true }
  });
  const pending = await ctrl.next();
  assert.equal(pending.type, 'session.pending');
  const req = await host.next();
  assert.equal(req.type, 'session.request');
  assert.equal(req.sessionId, pending.sessionId);
  assert.equal(req.fromDeviceId, ctrlDev.deviceId);
  assert.equal(req.permissions.control, true);

  // Outsider cannot approve or inject WebRTC offer into the session
  outsider.send({ type: 'session.approve', sessionId: req.sessionId, permissions: { view: true, control: true } });
  const outsiderErr = await outsider.next();
  assert.equal(outsiderErr.type, 'session.error');

  // Host approves with view + control
  host.send({ type: 'session.approve', sessionId: req.sessionId, permissions: { view: true, control: true } });
  const hostApproved = await host.next();
  const ctrlApproved = await ctrl.next();
  assert.equal(hostApproved.type, 'session.approved');
  assert.equal(ctrlApproved.type, 'session.approved');
  assert.equal(hostApproved.role, 'host');
  assert.equal(ctrlApproved.role, 'controller');
  assert.equal(ctrlApproved.permissions.control, true);

  // Outsider still cannot send WebRTC offer
  outsider.send({ type: 'webrtc.offer', sessionId: req.sessionId, sdp: { type: 'offer', sdp: 'v=0...' } });
  assert.equal((await outsider.next()).type, 'session.error');

  // Controller sends SDP offer -> forwarded to host
  ctrl.send({ type: 'webrtc.offer', sessionId: req.sessionId, sdp: { type: 'offer', sdp: 'v=0\r\n...' } });
  const offer = await host.next();
  assert.equal(offer.type, 'webrtc.offer');
  assert.equal(offer.sdp.sdp, 'v=0\r\n...');

  // Host sends SDP answer -> forwarded to controller
  host.send({ type: 'webrtc.answer', sessionId: req.sessionId, sdp: { type: 'answer', sdp: 'v=0\r\nanswer' } });
  const answer = await ctrl.next();
  assert.equal(answer.type, 'webrtc.answer');

  // ICE candidate exchange
  ctrl.send({ type: 'webrtc.ice_candidate', sessionId: req.sessionId, candidate: { candidate: 'candidate:1 1 udp ...', sdpMid: '0', sdpMLineIndex: 0 } });
  const ice = await host.next();
  assert.equal(ice.type, 'webrtc.ice_candidate');

  // Host revokes control permission mid-session
  host.send({ type: 'session.permissions_update', sessionId: req.sessionId, permissions: { view: true, control: false } });
  const permUpdate = await ctrl.next();
  assert.equal(permUpdate.type, 'session.permissions_update');
  assert.equal(permUpdate.permissions.control, false);

  // Disconnect notifies peer
  ctrl.send({ type: 'session.disconnect', sessionId: req.sessionId });
  const hostDisc = await host.next();
  const ctrlDisc = await ctrl.next();
  assert.equal(hostDisc.type, 'session.disconnected');
  assert.equal(ctrlDisc.type, 'session.disconnected');

  await Promise.all([host.close(), ctrl.close(), outsider.close()]);
});

test('v2 offline device, rejection, and heartbeat expiration', async t => {
  const { connect, register } = await setup(t, { presenceTtlMs: 80, heartbeatInterval: 25 });
  const dev1 = makeDevice();
  const dev2 = makeDevice();

  const c1 = await connect();
  await register(c1, dev1, 'Client1');

  // Offline target
  c1.send({ type: 'session.request', targetDeviceId: dev2.deviceId, permissions: { view: true, control: false } });
  const offline = await c1.next();
  assert.equal(offline.type, 'session.error');
  assert.equal(offline.code, 'DEVICE_OFFLINE');

  // Register dev2, test reject
  const c2 = await connect();
  await register(c2, dev2, 'Client2');
  c1.send({ type: 'session.request', targetDeviceId: dev2.deviceId, permissions: { view: true, control: false } });
  await c1.next(); // pending
  const req = await c2.next();
  c2.send({ type: 'session.reject', sessionId: req.sessionId });
  const rej = await c1.next();
  assert.equal(rej.type, 'session.reject');

  // Wait for presence expiration
  const timeoutMsg = await c1.next();
  assert.equal(timeoutMsg.type, 'session.timeout');
  await c2.close();
});

test('v2 relays session.auth_challenge and session.auth_response for password/unattended pairing', async t => {
  const { connect, register } = await setup(t);
  const hostDev = makeDevice();
  const ctrlDev = makeDevice();

  const host = await connect();
  const ctrl = await connect();
  await register(host, hostDev, 'Host');
  await register(ctrl, ctrlDev, 'Controller');

  ctrl.send({
    type: 'session.request',
    targetDeviceId: hostDev.deviceId,
    authMode: 'password',
    permissions: { view: true, control: true }
  });
  const pending = await ctrl.next();
  const req = await host.next();
  assert.equal(req.authMode, 'password');
  assert.equal(req.fromPublicKey, ctrlDev.publicKeyBase64);

  host.send({
    type: 'session.auth_challenge',
    sessionId: req.sessionId,
    nonce: '0123456789abcdef',
    salt: 'salt123',
    method: 'password'
  });
  const ch = await ctrl.next();
  assert.equal(ch.type, 'session.auth_challenge');
  assert.equal(ch.salt, 'salt123');

  ctrl.send({
    type: 'session.auth_response',
    sessionId: pending.sessionId,
    proof: 'hmac-proof-hex',
    method: 'password'
  });
  const resp = await host.next();
  assert.equal(resp.type, 'session.auth_response');
  assert.equal(resp.proof, 'hmac-proof-hex');

  await Promise.all([host.close(), ctrl.close()]);
});
