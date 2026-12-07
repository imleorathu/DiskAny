const fs = require('node:fs');
const path = require('node:path');
const { createHash, generateKeyPairSync, sign } = require('node:crypto');

function deriveDeviceId(publicKeyBase64) {
  const spki = Buffer.from(publicKeyBase64, 'base64');
  const digest = createHash('sha256').update(spki).digest();
  const num = 100_000_000 + (digest.readUInt32BE(0) % 900_000_000);
  return String(num);
}

function formatDeviceId(deviceId) {
  const s = String(deviceId).replace(/\D/g, '');
  return s.length === 9 ? `${s.slice(0, 3)} ${s.slice(3, 6)} ${s.slice(6, 9)}` : s;
}

function loadOrCreateIdentity(userDataDir, safeStorage) {
  const filePath = path.join(userDataDir, 'device-identity.json');
  try {
    if (fs.existsSync(filePath)) {
      const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      let privateKeyPem = raw.privateKeyPem;
      if (raw.encrypted && safeStorage?.isEncryptionAvailable?.()) {
        privateKeyPem = safeStorage.decryptString(Buffer.from(raw.encryptedPrivateKey, 'base64'));
      }
      if (raw.publicKey && privateKeyPem) {
        const deviceId = deriveDeviceId(raw.publicKey);
        return {
          deviceId,
          formattedId: formatDeviceId(deviceId),
          publicKey: raw.publicKey,
          privateKeyPem
        };
      }
    }
  } catch {
    // Regenerate if corrupted or undecryptable
  }

  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const spkiBase64 = publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
  const privateKeyPem = privateKey.export({ format: 'pem', type: 'pkcs8' });
  const deviceId = deriveDeviceId(spkiBase64);

  const record = { publicKey: spkiBase64, deviceId };
  if (safeStorage?.isEncryptionAvailable?.()) {
    record.encrypted = true;
    record.encryptedPrivateKey = safeStorage.encryptString(privateKeyPem).toString('base64');
  } else {
    record.encrypted = false;
    record.privateKeyPem = privateKeyPem;
  }

  fs.mkdirSync(userDataDir, { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(record, null, 2), { mode: 0o600 });

  return {
    deviceId,
    formattedId: formatDeviceId(deviceId),
    publicKey: spkiBase64,
    privateKeyPem
  };
}

function signRegistrationChallenge(privateKeyPem, deviceId, nonce) {
  const payload = Buffer.from(`deskany-register-v2:${deviceId}:${nonce}`, 'utf8');
  return sign(null, payload, privateKeyPem).toString('base64');
}

module.exports = {
  deriveDeviceId,
  formatDeviceId,
  loadOrCreateIdentity,
  signRegistrationChallenge
};
