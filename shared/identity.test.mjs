import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { verifyRegistrationSignature } from '../relay/auth.mjs';

const require = createRequire(import.meta.url);
const { loadOrCreateIdentity, signRegistrationChallenge } = require('../desktop/identity.cjs');

test('desktop identity persists across loads and passes relay Ed25519 verification', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'deskany-id-'));
  try {
    const first = loadOrCreateIdentity(tmp, null);
    assert.match(first.deviceId, /^\d{9}$/);
    assert.match(first.formattedId, /^\d{3} \d{3} \d{3}$/);

    const second = loadOrCreateIdentity(tmp, null);
    assert.equal(second.deviceId, first.deviceId);
    assert.equal(second.publicKey, first.publicKey);

    const nonce = 'ab'.repeat(32);
    const sig = signRegistrationChallenge(first.privateKeyPem, first.deviceId, nonce);
    assert.equal(verifyRegistrationSignature({
      deviceId: first.deviceId,
      publicKeyBase64: first.publicKey,
      nonce,
      signatureBase64: sig
    }), true);

    assert.equal(verifyRegistrationSignature({
      deviceId: first.deviceId,
      publicKeyBase64: first.publicKey,
      nonce: 'cd'.repeat(32),
      signatureBase64: sig
    }), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
