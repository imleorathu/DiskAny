import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import { frameKey, roomFor, newToken, validToken, sealFrame, openFrame, relayURL, jpegDimensions } from './crypto.mjs';

test('new invitation keys contain 256 bits from the system CSPRNG', () => {
  assert(validToken(newToken())); assert.notEqual(newToken(), newToken());
  assert(!validToken('123456')); assert(!validToken('A'.repeat(64)));
});
test('encryption matches the Swift interoperability vector', async () => {
  const vector = JSON.parse(await readFile(new URL('../fixtures/relay-crypto.json', import.meta.url)));
  assert.equal(await roomFor(vector.token), vector.room);
  const key = await frameKey(vector.token);
  const sealed = await sealFrame(key, Buffer.from(vector.jpeg, 'hex'), vector.sequence, Buffer.from(vector.nonce, 'hex'));
  assert.equal(Buffer.from(sealed).toString('hex'), vector.sealed);
  assert.equal(Buffer.from(await openFrame(key, sealed, vector.sequence)).toString('hex'), vector.jpeg);
});
test('wrong key, tampering, replay and truncated ciphertext are rejected', async () => {
  const key = await frameKey('a'.repeat(64)), other = await frameKey('b'.repeat(64));
  const frame = await sealFrame(key, Uint8Array.of(255, 216, 255, 217), 1);
  await assert.rejects(openFrame(other, frame, 1));
  await assert.rejects(openFrame(key, frame, 2));
  const tampered = frame.slice(); tampered[15] ^= 1;
  await assert.rejects(openFrame(key, tampered, 1));
  await assert.rejects(openFrame(key, frame.slice(0, 20), 1));
});
test('public relays require TLS and endpoints cannot carry credentials', () => {
  assert.equal(relayURL('ws://127.0.0.1:8787/relay'), 'ws://127.0.0.1:8787/relay');
  assert.equal(relayURL('wss://relay.example/relay'), 'wss://relay.example/relay');
  for (const url of ['ws://relay.example/relay', 'https://relay.example/relay', 'wss://a:b@relay.example/relay', 'wss://relay.example/relay?secret=key', 'wss://relay.example/']) assert.throws(() => relayURL(url));
});
test('JPEG parser rejects oversized dimensions and malformed images', () => {
  const jpeg = Uint8Array.of(255,216,255,192,0,8,8,0,100,0,100,3,255,217);
  assert.deepEqual(jpegDimensions(jpeg), {width: 100, height: 100});
  jpeg[9] = 255; assert.throws(() => jpegDimensions(jpeg));
  assert.throws(() => jpegDimensions(new Uint8Array()));
});
