import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { SessionPasswordManager, TrustedDevicesStore, computePasswordProof } = require('../desktop/trusted.cjs');

test('SessionPasswordManager verifies valid HMAC proofs and locks out after 5 bad guesses', () => {
  const mgr = new SessionPasswordManager({ ttlMs: 60_000, maxAttempts: 5, lockoutMs: 60_000 });
  const { password, salt } = mgr.generate();
  const nonce = 'deadbeef'.repeat(8);

  const validProof = computePasswordProof(password, salt, nonce);
  assert.equal(mgr.verifyProof({ fromDeviceId: '111222333', nonce, proofHex: validProof }).ok, true);

  for (let i = 0; i < 5; i++) {
    assert.equal(mgr.verifyProof({ fromDeviceId: '999888777', nonce, proofHex: '00'.repeat(32) }).ok, false);
  }
  const locked = mgr.verifyProof({ fromDeviceId: '999888777', nonce, proofHex: validProof });
  assert.equal(locked.ok, false);
  assert.match(locked.reason, /Too many failed/);
});

test('TrustedDevicesStore persists trusted devices, unattended password, audit log, and disables immediately', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'deskany-trust-'));
  try {
    const store = new TrustedDevicesStore(tmp, null);
    store.setUnattended({ enabled: true, allowControl: true, password: 'correct-horse-battery' });
    store.trustDevice({ deviceId: '123456789', publicKey: 'MCowBQYDK2VwAyEAtest', name: 'OfficeMac' });

    const reloaded = new TrustedDevicesStore(tmp, null);
    assert.equal(reloaded.isTrusted('123456789', 'MCowBQYDK2VwAyEAtest'), true);
    assert.equal(reloaded.isTrusted('123456789', 'wrong-key'), false);

    const nonce = 'aa'.repeat(32);
    const good = computePasswordProof('correct-horse-battery', reloaded.publicSummary().passwordSalt, nonce);
    assert.equal(reloaded.verifyUnattendedPassword('123456789', nonce, good).ok, true);

    reloaded.disableImmediately();
    assert.equal(reloaded.isTrusted('123456789', 'MCowBQYDK2VwAyEAtest'), false);
    assert.ok(reloaded.readAudit().length >= 3);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
