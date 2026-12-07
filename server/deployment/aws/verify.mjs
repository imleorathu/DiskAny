// Public smoke check. The access key is read directly from Parameter Store and never printed.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes, generateKeyPairSync, sign } from 'node:crypto';
import { once } from 'node:events';
import { WebSocket } from 'ws';
import { roomFor, frameKey, sealFrame, openFrame } from '../../../shared/crypto.mjs';
import { verifyTurn } from './verify-turn.mjs';
import { deriveDeviceId } from '../../../relay/auth.mjs';

const url = process.argv[2];
if (!url?.startsWith('wss://')) throw new Error('Usage: node server/deployment/aws/verify.mjs wss://host/relay');
const accessKey = process.env.RELAY_ACCESS_KEY || execFileSync('aws', ['ssm', 'get-parameter', '--name', '/deskany/relay/access-key', '--with-decryption', '--profile', 'deskany', '--region', 'ap-southeast-2', '--query', 'Parameter.Value', '--output', 'text'], { encoding: 'utf8' }).trim();
const sockets = [];
async function connect() {
  const ws = new WebSocket(url, {handshakeTimeout: 10000});
  sockets.push(ws);
  const queue = [], waiters = [];
  ws.on('message', (bytes, binary) => {
    const value = binary ? {type: 'binary', bytes} : JSON.parse(bytes);
    const index = waiters.findIndex(w => w.type === value.type);
    if (index < 0) queue.push(value);
    else { const [w] = waiters.splice(index, 1); clearTimeout(w.timer); w.resolve(value); }
  });
  await once(ws, 'open');
  return { ws, send: value => ws.send(JSON.stringify(value)), next(type) {
    const index = queue.findIndex(m => m.type === type);
    if (index >= 0) return Promise.resolve(queue.splice(index,1)[0]);
    return new Promise((resolve, reject) => {
      const waiter = {type, resolve, timer: setTimeout(() => reject(new Error(`Timed out: ${type}`)), 10000)};
      waiters.push(waiter);
    });
  }};
}
async function register(client) {
  const {publicKey,privateKey} = generateKeyPairSync('ed25519');
  const publicKeyBase64 = publicKey.export({format:'der',type:'spki'}).toString('base64');
  const deviceId = deriveDeviceId(publicKeyBase64);
  client.send({type:'device.register',version:2,deviceId,publicKey:publicKeyBase64,name:'AWS deployment verification',accessKey});
  const challenge = await client.next('device.challenge');
  const signature = sign(null, Buffer.from(`deskany-register-v2:${deviceId}:${challenge.nonce}`), privateKey).toString('base64');
  client.send({type:'device.auth',signature});
  return client.next('device.registered');
}
try {
  const healthURL = url.replace('wss:', 'https:').replace(/\/relay$/, '/healthz/v2');
  const health = await fetch(healthURL, {signal: AbortSignal.timeout(10000)});
  assert.equal(health.status,200); assert.deepEqual((await health.json()).protocols,[1,2]);
  console.log('PASS: public TLS and protocol health');
  const token = randomBytes(32).toString('hex'), room = await roomFor(token);
  const denied = await connect();
  denied.send({type:'host',version:1,room,name:'Unauthorized smoke check'});
  assert.match((await denied.next('error')).message,/access key/i);
  console.log('PASS: missing relay access key rejected');
  const host = await connect(), viewer = await connect();
  host.send({type:'host',version:1,room,name:'Smoke host',accessKey}); await host.next('hosted');
  viewer.send({type:'join',version:1,room,name:'Smoke viewer',accessKey}); await viewer.next('waiting');
  const request = await host.next('request');
  host.send({type:'accept',requestId:request.requestId,allow:true});
  await host.next('connected'); await viewer.next('connected');
  const key = await frameKey(token), payload = Uint8Array.of(255,216,255,217);
  host.ws.send(await sealFrame(key,payload,1));
  assert.deepEqual(Buffer.from(await openFrame(key,(await viewer.next('binary')).bytes,1)),Buffer.from(payload));
  viewer.send({type:'ack'}); await host.next('ack');
  viewer.send({type:'end'}); await host.next('ended');
  console.log('PASS: v1 approval, encrypted synthetic payload, acknowledgement, disconnect');
  const deviceA=await connect(), deviceB=await connect();
  const a=await register(deviceA), b=await register(deviceB);
  const turn = a.iceServers.find(s => s.credential);
  assert.ok(turn?.urls.some(u=>u.startsWith('turns:')));
  assert.ok(turn.username && turn.credential);
  deviceB.send({type:'session.request',targetDeviceId:a.deviceId,permissions:{view:true,control:false}});
  await deviceB.next('session.pending');
  const pending = await deviceA.next('session.request');
  deviceA.send({type:'session.approve',sessionId:pending.sessionId,permissions:{view:true,control:false}});
  await deviceA.next('session.approved'); await deviceB.next('session.approved');
  deviceB.send({type:'webrtc.offer',sessionId:pending.sessionId,sdp:{type:'offer',sdp:'v=0\r\nsmoke-check'}});
  assert.equal((await deviceA.next('webrtc.offer')).sdp.sdp,'v=0\r\nsmoke-check');
  deviceB.send({type:'session.disconnect',sessionId:pending.sessionId});
  await deviceA.next('session.disconnected'); await deviceB.next('session.disconnected');
  console.log('PASS: v2 signed registration, temporary TURN credentials, approval, signaling, disconnect');
  const hostName=new URL(url).hostname;
  const expectedIP=process.env.TURN_PUBLIC_IP;
  if(expectedIP)await verifyTurn(hostName,turn,expectedIP);
} finally {
  for (const ws of sockets) ws.close();
}
