import { createHash, createPublicKey, verify } from 'node:crypto';

export const DEVICE_ID_PATTERN = /^\d{9}$/;

/**
 * Derives a deterministic 9-digit Deskany Device ID (100000000-999999999)
 * from an Ed25519 SubjectPublicKeyInfo (SPKI) DER buffer (base64-encoded).
 * Binding the Device ID to the public key hash prevents spoofing without
 * requiring a central database.
 */
export function deriveDeviceId(publicKeyBase64) {
  const spki = Buffer.from(publicKeyBase64, 'base64');
  // Validate that this is a real Ed25519 SPKI public key
  const keyObj = createPublicKey({ key: spki, format: 'der', type: 'spki' });
  if (keyObj.asymmetricKeyType !== 'ed25519') {
    throw new Error('Unsupported device key type; expected Ed25519.');
  }
  const digest = createHash('sha256').update(spki).digest();
  const num = 100_000_000 + (digest.readUInt32BE(0) % 900_000_000);
  return String(num);
}

/**
 * Verifies an Ed25519 registration challenge signature.
 */
export function verifyRegistrationSignature({ deviceId, publicKeyBase64, nonce, signatureBase64 }) {
  try {
    if (!DEVICE_ID_PATTERN.test(deviceId)) return false;
    if (typeof publicKeyBase64 !== 'string' || publicKeyBase64.length > 256) return false;
    if (typeof nonce !== 'string' || !/^[a-f0-9]{64}$/.test(nonce)) return false;
    if (typeof signatureBase64 !== 'string' || signatureBase64.length > 256) return false;

    const derived = deriveDeviceId(publicKeyBase64);
    if (derived !== deviceId) return false;

    const spki = Buffer.from(publicKeyBase64, 'base64');
    const keyObj = createPublicKey({ key: spki, format: 'der', type: 'spki' });
    const message = Buffer.from(`deskany-register-v2:${deviceId}:${nonce}`, 'utf8');
    const signature = Buffer.from(signatureBase64, 'base64');
    return verify(null, message, keyObj, signature);
  } catch {
    return false;
  }
}

export function formatDeviceId(deviceId) {
  const clean = String(deviceId).replace(/\D/g, '');
  if (clean.length !== 9) return clean;
  return `${clean.slice(0, 3)} ${clean.slice(3, 6)} ${clean.slice(6, 9)}`;
}
