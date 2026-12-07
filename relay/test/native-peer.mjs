// Test-only peer: approves one native viewer and sends a generated JPEG.
import {readFile, writeFile} from 'node:fs/promises';
import {once} from 'node:events';
import {WebSocket} from 'ws';
import {createRelay} from '../server.mjs';
import {roomFor,frameKey,sealFrame} from '../../shared/crypto.mjs';
const [readyPath, jpegPath, ackPath] = process.argv.slice(2);
const token = 'a'.repeat(64), relay = createRelay();
relay.server.listen(0, '127.0.0.1'); await once(relay.server, 'listening');
const endpoint = `ws://127.0.0.1:${relay.server.address().port}/relay`;
const host = new WebSocket(endpoint); await once(host, 'open');
const key = await frameKey(token), jpeg = await readFile(jpegPath);
host.on('message', async data => {
  try {
    const msg = JSON.parse(data.toString());
    if (msg.type === 'hosted') await writeFile(readyPath, endpoint);
    if (msg.type === 'request') host.send(JSON.stringify({type: 'accept', requestId: msg.requestId, allow: true}));
    if (msg.type === 'connected') host.send(await sealFrame(key, jpeg, 1));
    if (msg.type === 'ack') await writeFile(ackPath, 'ack');
  } catch (error) { console.error(error.message); process.exit(1); }
});
host.send(JSON.stringify({type: 'host', version: 1, room: await roomFor(token), name: 'JavaScript test host'}));
