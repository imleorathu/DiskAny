import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { WebSocket } from 'ws';
import { createRelay } from '../server.mjs';
import { roomFor, frameKey, sealFrame, openFrame } from '../../shared/crypto.mjs';

function client(url) {
  const ws = new WebSocket(url), messages = [], waiters = [];
  ws.on('message', (data, binary) => {
    const value = binary ? {binary: data} : JSON.parse(data);
    const index = waiters.findIndex(item => item.type === (binary ? 'binary' : value.type));
    if (index < 0) messages.push(value);
    else { const [{resolve, timer}] = waiters.splice(index, 1); clearTimeout(timer); resolve(value); }
  });
  ws.on('error', () => {});
  return {
    ws,
    send: value => ws.send(JSON.stringify(value)),
    async next(type) {
      const index = messages.findIndex(item => (item.binary ? 'binary' : item.type) === type);
      if (index >= 0) return messages.splice(index, 1)[0];
      return new Promise((resolve, reject) => {
        const item = {type, resolve, timer: setTimeout(() => {
          const index = waiters.indexOf(item); if (index >= 0) waiters.splice(index, 1);
          reject(new Error(`Timed out waiting for ${type}`));
        }, 2000)};
        waiters.push(item);
      });
    }
  };
}
async function setup(t, options = {}) {
  const relay = createRelay(options);
  relay.server.listen(0, '127.0.0.1'); await once(relay.server, 'listening');
  t.after(() => relay.close());
  const url = `ws://127.0.0.1:${relay.server.address().port}/relay`;
  const connect = async () => { const c = client(url); await once(c.ws, 'open'); return c; };
  return {relay, connect, url};
}
const token = 'a'.repeat(64);
async function pair(t, options) {
  const setupResult = await setup(t, options);
  const {connect} = setupResult;
  const host = await connect(), viewer = await connect(), room = await roomFor(token);
  host.send({type: 'host', version: 1, room, name: 'Mac'}); await host.next('hosted');
  viewer.send({type: 'join', version: 1, room, name: 'Windows'}); await viewer.next('waiting');
  const request = await host.next('request');
  return {...setupResult, host, viewer, request};
}

test('approval, encrypted binary forwarding, ack, and cleanup', async t => {
  const {host, viewer, request, relay} = await pair(t);
  assert.equal(request.name, 'Windows');
  host.send({type: 'accept', requestId: request.requestId, allow: true});
  assert.equal((await viewer.next('connected')).name, 'Mac'); await host.next('connected');
  const key = await frameKey(token), jpeg = Uint8Array.of(255, 216, 255, 217);
  const packed = await sealFrame(key, jpeg, 1);
  host.ws.send(packed);
  const received = (await viewer.next('binary')).binary;
  assert.deepEqual(Buffer.from(await openFrame(key, received, 1)), Buffer.from(jpeg));
  viewer.send({type: 'ack'}); await host.next('ack');
  viewer.send({type: 'end'}); await host.next('ended');
  assert.equal(relay.rooms.size, 0);
});

test('frames cannot be sent before explicit approval', async t => {
  const {host, viewer, relay} = await pair(t);
  host.ws.send(Buffer.alloc(40));
  assert.match((await host.next('error')).message, /Unexpected/);
  await viewer.next('ended'); assert.equal(relay.rooms.size, 0);
});

test('decline releases pending viewer and permits a fresh request', async t => {
  const {host, viewer, request, connect} = await pair(t);
  host.send({type: 'accept', requestId: request.requestId, allow: false});
  assert.match((await viewer.next('ended')).message, /declined/);
  const replacement = await connect();
  replacement.send({type: 'join', version: 1, room: await roomFor(token), name: 'Linux'});
  await replacement.next('waiting'); assert.equal((await host.next('request')).name, 'Linux');
});

test('wrong invitation room cannot join', async t => {
  const {connect} = await setup(t);
  const viewer = await connect(); viewer.send({type: 'join', version: 1, room: '0'.repeat(64), name: 'Unknown'});
  assert.match((await viewer.next('error')).message, /unavailable/);
});

test('a viewer cannot approve its own request', async t => {
  const {viewer, request, host} = await pair(t);
  viewer.send({type: 'accept', requestId: request.requestId, allow: true});
  assert.match((await viewer.next('error')).message, /Invalid approval/);
  await host.next('cancelled');
});

test('a host cannot queue a second frame before acknowledgement', async t => {
  const {host, viewer, request} = await pair(t);
  host.send({type: 'accept', requestId: request.requestId, allow: true});
  await host.next('connected'); await viewer.next('connected');
  host.ws.send(Buffer.alloc(40)); await viewer.next('binary'); host.ws.send(Buffer.alloc(40));
  assert.match((await host.next('error')).message, /Unexpected/); await viewer.next('ended');
});

test('a stalled viewer ends the session and destroys the room', async t => {
  const {host, viewer, request, relay} = await pair(t, {frameTimeout: 40});
  host.send({type: 'accept', requestId: request.requestId, allow: true});
  await host.next('connected'); await viewer.next('connected');
  host.ws.send(Buffer.alloc(40)); await viewer.next('binary');
  assert.match((await host.next('ended')).message, /acknowledging/); assert.equal(relay.rooms.size, 0);
});

test('pending approval times out without removing the host room', async t => {
  const {host, viewer, relay} = await pair(t, {joinTimeout: 40});
  await viewer.next('ended'); await host.next('cancelled'); assert.equal(relay.rooms.size, 1);
});

test('malformed control message and old protocol are rejected', async t => {
  const {connect} = await setup(t);
  const broken = await connect(); broken.ws.send('not json'); await broken.next('error');
  const old = await connect(); old.send({type: 'host', version: 0, room: '0'.repeat(64)}); await old.next('error');
});

test('host departure destroys the room and disconnects the viewer', async t => {
  const {host, viewer, relay} = await pair(t);
  host.ws.close(); await viewer.next('ended'); assert.equal(relay.rooms.size, 0);
});

test('capacity rejects excess rooms and health endpoint is available', async t => {
  const {connect, url} = await setup(t, {maxRooms: 1});
  const first = await connect(), second = await connect();
  first.send({type: 'host', version: 1, room: '0'.repeat(64)}); await first.next('hosted');
  second.send({type: 'host', version: 1, room: '1'.repeat(64)}); await second.next('error');
  const response = await fetch(url.replace('ws:', 'http:').replace('/relay', '/healthz'));
  assert.deepEqual(await response.json(), {ok: true, protocol: 1});
});

test('desktop file origins are accepted and unrelated web origins are blocked', async t => {
  const {url} = await setup(t);
  const desktop = new WebSocket(url, {origin: 'file://'});
  await once(desktop, 'open'); desktop.close();
  const browser = new WebSocket(url, {origin: 'https://unrelated.example'});
  browser.on('error', () => {});
  const [request, response] = await once(browser, 'unexpected-response');
  // ws emits the original request and the response as separate arguments.
  assert.equal(response.statusCode, 429);
  response.resume(); request.destroy(); browser.terminate();
});

test('oversized binary payload is closed before forwarding', async t => {
  const {host, viewer, request, relay} = await pair(t);
  host.send({type: 'accept', requestId: request.requestId, allow: true});
  await host.next('connected'); await viewer.next('connected');
  const closed = once(host.ws, 'close');
  host.ws.send(Buffer.alloc(4 * 1024 * 1024 + 37));
  const [code] = await closed;
  assert.equal(code, 1009); await viewer.next('ended'); assert.equal(relay.rooms.size, 0);
});

test('host cannot forge a viewer acknowledgement', async t => {
  const {host, viewer, request} = await pair(t);
  host.send({type: 'accept', requestId: request.requestId, allow: true});
  await host.next('connected'); await viewer.next('connected');
  host.send({type: 'ack'});
  assert.match((await host.next('error')).message, /Unexpected acknowledgement/);
  await viewer.next('ended');
});

test('unregistered clients are removed at the handshake deadline', async t => {
  const {connect} = await setup(t, {handshakeTimeout: 25});
  const idle = await connect();
  assert.match((await idle.next('error')).message, /Registration timed out/);
});

test('a configured relay access key gates both hosting and joining', async t => {
  const {connect, relay} = await setup(t, {accessKey: 'administrator-key'});
  const denied = await connect();
  denied.send({type: 'host', version: 1, room: '0'.repeat(64), accessKey: 'wrong'});
  assert.match((await denied.next('error')).message, /access key/); assert.equal(relay.rooms.size, 0);
  const host = await connect(); host.send({type: 'host', version: 1, room: '0'.repeat(64), accessKey: 'administrator-key'});
  await host.next('hosted');
  const deniedViewer = await connect(); deniedViewer.send({type: 'join', version: 1, room: '0'.repeat(64)});
  assert.match((await deniedViewer.next('error')).message, /access key/);
  const viewer = await connect(); viewer.send({type: 'join', version: 1, room: '0'.repeat(64), accessKey: 'administrator-key'});
  await viewer.next('waiting'); await host.next('request');
});
