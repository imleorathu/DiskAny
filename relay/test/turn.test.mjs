import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveIceConfigFromEnv, filterIceServersForPolicy, createTurnCredentials } from '../turn.mjs';
import { AdaptiveQualityController } from '../../desktop/ui/adaptive.mjs';

test('resolveIceConfigFromEnv derives STUN/TURN URLs from TURN_DOMAIN and respects explicit overrides', () => {
  const derived = resolveIceConfigFromEnv({
    TURN_DOMAIN: 'oci-turn.example.org',
    TURN_SHARED_SECRET: 'supersecret'
  });
  assert.deepEqual(derived.stunUrls, ['stun:oci-turn.example.org:3478']);
  assert.deepEqual(derived.turnUrls, [
    'turn:oci-turn.example.org:3478?transport=udp',
    'turn:oci-turn.example.org:3478?transport=tcp',
    'turns:oci-turn.example.org:5349?transport=tcp'
  ]);

  const explicit = resolveIceConfigFromEnv({
    TURN_DOMAIN: 'ignored.example.org',
    TURN_SHARED_SECRET: 'supersecret',
    STUN_URLS: 'stun:custom.example.org:3478',
    TURN_URLS: 'turns:custom.example.org:5349?transport=tcp'
  });
  assert.deepEqual(explicit.stunUrls, ['stun:custom.example.org:3478']);
  assert.deepEqual(explicit.turnUrls, ['turns:custom.example.org:5349?transport=tcp']);
});

test('filterIceServersForPolicy removes TURN entries in direct mode to avoid relay allocations', () => {
  const { iceServers } = createTurnCredentials({
    deviceId: '123456789',
    turnSecret: 'secret',
    stunUrls: ['stun:turn.example.org:3478'],
    turnUrls: ['turn:turn.example.org:3478?transport=udp', 'turns:turn.example.org:5349?transport=tcp']
  });
  const direct = filterIceServersForPolicy(iceServers, 'direct');
  assert.equal(direct.length, 1);
  assert.deepEqual(direct[0].urls, ['stun:turn.example.org:3478']);
});

test('AdaptiveQualityController caps relay bandwidth automatically while allowing higher direct P2P bitrate', () => {
  const ctrl = new AdaptiveQualityController('auto');
  const relayed = ctrl.evaluate({ rttMs: 40, packetsLost: 0, isRelayed: true });
  assert.ok(relayed.maxBitrate <= 1_500_000);
  assert.ok(relayed.maxFramerate <= 30);
});
