const fs = require('node:fs');
const path = require('node:path');
const { randomBytes, createHmac, pbkdf2Sync, timingSafeEqual } = require('node:crypto');

/**
 * Generates and verifies short-lived temporary session passwords with
 * per-device attempt rate limiting and lockout.
 */
class SessionPasswordManager {
  constructor({ ttlMs = 15 * 60_000, maxAttempts = 5, lockoutMs = 5 * 60_000 } = {}) {
    this.ttlMs = ttlMs;
    this.maxAttempts = maxAttempts;
    this.lockoutMs = lockoutMs;
    this.current = null; // { password, salt, derivedKey, expiresAt }
    this.attempts = new Map(); // deviceId -> { count, lockedUntil }
  }

  generate() {
    // 10-character unambiguous alphanumeric password (~50+ bits CSPRNG)
    const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789abcdefghjkmnpqrstuvwxyz';
    const bytes = randomBytes(10);
    let password = '';
    for (let i = 0; i < 10; i++) {
      password += alphabet[bytes[i] % alphabet.length];
    }
    const salt = randomBytes(16).toString('hex');
    const derivedKey = pbkdf2Sync(password, salt, 60_000, 32, 'sha256');
    this.current = {
      password,
      salt,
      derivedKey,
      expiresAt: Date.now() + this.ttlMs
    };
    this.attempts.clear();
    return { password, salt, expiresAt: this.current.expiresAt };
  }

  clear() {
    this.current = null;
    this.attempts.clear();
  }

  getActiveInfo() {
    if (!this.current || Date.now() > this.current.expiresAt) {
      this.current = null;
      return null;
    }
    return {
      password: this.current.password,
      salt: this.current.salt,
      expiresAt: this.current.expiresAt
    };
  }

  verifyProof({ fromDeviceId, nonce, proofHex }) {
    if (!this.current || Date.now() > this.current.expiresAt) {
      return { ok: false, reason: 'Temporary session password expired or not enabled.' };
    }
    const now = Date.now();
    const record = this.attempts.get(fromDeviceId) ?? { count: 0, lockedUntil: 0 };
    if (record.lockedUntil > now) {
      return { ok: false, reason: 'Too many failed password attempts. Try again later.' };
    }

    try {
      const expected = createHmac('sha256', this.current.derivedKey).update(String(nonce)).digest();
      const supplied = Buffer.from(String(proofHex), 'hex');
      if (supplied.length === expected.length && timingSafeEqual(expected, supplied)) {
        this.attempts.delete(fromDeviceId);
        return { ok: true };
      }
    } catch {}

    record.count += 1;
    if (record.count >= this.maxAttempts) {
      record.lockedUntil = now + this.lockoutMs;
    }
    this.attempts.set(fromDeviceId, record);
    return { ok: false, reason: 'Incorrect session password.' };
  }
}

function computePasswordProof(password, salt, nonce) {
  const key = pbkdf2Sync(String(password), String(salt), 60_000, 32, 'sha256');
  return createHmac('sha256', key).update(String(nonce)).digest('hex');
}

/**
 * Manages OS-protected unattended access configuration, trusted device Ed25519
 * pairing allowlist, PBKDF2 unattended password hash, and access audit log.
 */
class TrustedDevicesStore {
  constructor(userDataDir, safeStorage) {
    this.dir = userDataDir;
    this.configPath = path.join(userDataDir, 'unattended-config.json');
    this.auditPath = path.join(userDataDir, 'access-audit.log');
    this.safeStorage = safeStorage;
    this.state = this.load();
    this.attempts = new Map();
  }

  load() {
    const empty = {
      enabled: false,
      allowControl: false,
      trustedDevices: [], // { deviceId, publicKey, name, addedAt }
      passwordSalt: null,
      passwordHash: null
    };
    try {
      if (!fs.existsSync(this.configPath)) return empty;
      const raw = JSON.parse(fs.readFileSync(this.configPath, 'utf8'));
      let json = raw;
      if (raw.encrypted && this.safeStorage?.isEncryptionAvailable?.()) {
        json = JSON.parse(this.safeStorage.decryptString(Buffer.from(raw.ciphertext, 'base64')));
      }
      return {
        enabled: Boolean(json.enabled),
        allowControl: Boolean(json.allowControl),
        trustedDevices: Array.isArray(json.trustedDevices) ? json.trustedDevices : [],
        passwordSalt: json.passwordSalt ?? null,
        passwordHash: json.passwordHash ?? null
      };
    } catch {
      return empty;
    }
  }

  save() {
    fs.mkdirSync(this.dir, { recursive: true });
    let payload;
    if (this.safeStorage?.isEncryptionAvailable?.()) {
      const enc = this.safeStorage.encryptString(JSON.stringify(this.state)).toString('base64');
      payload = { encrypted: true, ciphertext: enc };
    } else {
      payload = { encrypted: false, ...this.state };
    }
    fs.writeFileSync(this.configPath, JSON.stringify(payload, null, 2), { mode: 0o600 });
  }

  setUnattended({ enabled, allowControl, password }) {
    this.state.enabled = Boolean(enabled);
    this.state.allowControl = Boolean(allowControl);
    if (typeof password === 'string' && password.length >= 8) {
      const salt = randomBytes(16).toString('hex');
      const hash = pbkdf2Sync(password, salt, 60_000, 32, 'sha256').toString('hex');
      this.state.passwordSalt = salt;
      this.state.passwordHash = hash;
    } else if (password === null) {
      this.state.passwordSalt = null;
      this.state.passwordHash = null;
    }
    this.save();
    this.appendAudit('unattended.config_updated', { enabled: this.state.enabled, allowControl: this.state.allowControl });
    return this.publicSummary();
  }

  trustDevice({ deviceId, publicKey, name }) {
    if (!/^\d{9}$/.test(String(deviceId)) || typeof publicKey !== 'string') {
      throw new Error('Invalid device pairing data.');
    }
    this.state.trustedDevices = this.state.trustedDevices.filter(d => d.deviceId !== deviceId);
    this.state.trustedDevices.push({
      deviceId,
      publicKey,
      name: String(name || 'Trusted Device').slice(0, 80),
      addedAt: new Date().toISOString()
    });
    this.save();
    this.appendAudit('device.trusted', { deviceId, name });
    return this.publicSummary();
  }

  revokeDevice(deviceId) {
    this.state.trustedDevices = this.state.trustedDevices.filter(d => d.deviceId !== deviceId);
    this.save();
    this.appendAudit('device.revoked', { deviceId });
    return this.publicSummary();
  }

  disableImmediately() {
    this.state.enabled = false;
    this.state.allowControl = false;
    this.save();
    this.appendAudit('unattended.disabled_immediately', {});
    return this.publicSummary();
  }

  isTrusted(deviceId, publicKey) {
    if (!this.state.enabled) return false;
    return this.state.trustedDevices.some(d => d.deviceId === deviceId && d.publicKey === publicKey);
  }

  verifyUnattendedPassword(fromDeviceId, nonce, proofHex) {
    if (!this.state.enabled || !this.state.passwordHash) return { ok: false, reason: 'Unattended access is disabled.' };
    const now = Date.now();
    const rec = this.attempts.get(fromDeviceId) ?? { count: 0, lockedUntil: 0 };
    if (rec.lockedUntil > now) return { ok: false, reason: 'Too many failed unattended attempts. Locked temporarily.' };
    try {
      const key = Buffer.from(this.state.passwordHash, 'hex');
      const expected = createHmac('sha256', key).update(String(nonce)).digest();
      const supplied = Buffer.from(String(proofHex), 'hex');
      if (supplied.length === expected.length && timingSafeEqual(expected, supplied)) {
        this.attempts.delete(fromDeviceId);
        return { ok: true };
      }
    } catch {}
    rec.count += 1;
    if (rec.count >= 5) rec.lockedUntil = now + 5 * 60_000;
    this.attempts.set(fromDeviceId, rec);
    return { ok: false, reason: 'Incorrect unattended access password.' };
  }

  appendAudit(event, details = {}) {
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      const line = JSON.stringify({ ts: new Date().toISOString(), event, ...details }) + '\n';
      fs.appendFileSync(this.auditPath, line, { mode: 0o600 });
    } catch {}
  }

  readAudit(limit = 30) {
    try {
      if (!fs.existsSync(this.auditPath)) return [];
      const lines = fs.readFileSync(this.auditPath, 'utf8').trim().split('\n').filter(Boolean);
      return lines.slice(-limit).reverse().map(l => JSON.parse(l));
    } catch {
      return [];
    }
  }

  publicSummary() {
    return {
      enabled: this.state.enabled,
      allowControl: this.state.allowControl,
      hasPassword: Boolean(this.state.passwordHash),
      passwordSalt: this.state.passwordSalt,
      trustedDevices: this.state.trustedDevices.map(d => ({
        deviceId: d.deviceId,
        name: d.name,
        addedAt: d.addedAt
      }))
    };
  }
}

module.exports = {
  SessionPasswordManager,
  TrustedDevicesStore,
  computePasswordProof
};
