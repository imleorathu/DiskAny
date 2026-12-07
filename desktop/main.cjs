const { app, BrowserWindow, desktopCapturer, ipcMain, session, Menu, safeStorage, clipboard, screen } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { pathToFileURL } = require('node:url');
const { loadOrCreateIdentity, signRegistrationChallenge } = require('./identity.cjs');
const { InputInjector } = require('./input.cjs');
const { SessionPasswordManager, TrustedDevicesStore, computePasswordProof } = require('./trusted.cjs');
const {
  isWaylandSession,
  buildWaylandPortalScreens,
  formatDesktopScreens,
  resolveDisplayCaptureSource
} = require('./display-sources.cjs');

const isWayland = isWaylandSession();
if (process.platform === 'linux') {
  const prev = app.commandLine.getSwitchValue('enable-features');
  const feats = new Set((prev ? prev.split(',') : []).map(s => s.trim()).filter(Boolean));
  feats.add('WebRTCPipeWireCapturer');
  app.commandLine.appendSwitch('enable-features', Array.from(feats).join(','));
}

const page = pathToFileURL(path.join(__dirname, 'ui/index.html')).href;
let win;
let selection;
let authorizedAutoCapture = null; // { at, displaySourceId } granted only on verified session password or unattended auth
const cachedSourcesById = new Map();
let identity;
let trustedStore;
const sessionPasswords = new SessionPasswordManager();
const inputInjector = new InputInjector();
const activeDiskTransfers = new Map(); // transferId -> { fd, partPath, finalPath, size, sha256, hasher, received }

const trusted = event => win && event.sender === win.webContents && event.senderFrame === win.webContents.mainFrame && event.senderFrame.url === page;

function loadBundledConfig() {
  const cfgPath = path.join(__dirname, 'deskany-config.json');
  try {
    if (fs.existsSync(cfgPath)) {
      const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      return {
        relayEndpoint: String(parsed.relayEndpoint || '').trim(),
        accessKey: String(parsed.accessKey || ''),
        hasBundledKey: Boolean(parsed.accessKey)
      };
    }
  } catch {}
  const envUrl = String(process.env.DESKANY_RELAY_URL || '').trim();
  const envKey = String(process.env.DESKANY_ACCESS_KEY || '');
  return {
    relayEndpoint: envUrl,
    accessKey: envKey,
    hasBundledKey: Boolean(envKey)
  };
}

function sanitizeName(name) {
  const base = path.basename(String(name || 'file')).replace(/[\x00-\x1f\x7f]/g, '_');
  return base.slice(0, 180) || 'file';
}

function uniqueDestPath(dir, name) {
  const parsed = path.parse(name);
  let candidate = path.join(dir, name);
  let i = 1;
  while (fs.existsSync(candidate)) {
    candidate = path.join(dir, `${parsed.name} (${i++})${parsed.ext}`);
  }
  return candidate;
}

function closeAllDiskTransfers() {
  for (const xfer of activeDiskTransfers.values()) {
    try { fs.closeSync(xfer.fd); } catch {}
  }
  activeDiskTransfers.clear();
}

app.whenReady().then(() => {
  const userData = app.getPath('userData');
  trustedStore = new TrustedDevicesStore(userData, safeStorage);

  win = new BrowserWindow({
    width: 1180, height: 840, minWidth: 920, minHeight: 650,
    title: 'Deskany', backgroundColor: '#17191d',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true
    }
  });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event, url) => { if (url !== page) event.preventDefault(); });
  win.webContents.on('will-attach-webview', event => event.preventDefault());

  const allowedPermissions = new Set(['display-capture', 'clipboard-sanitized-write', 'local-network', 'local-network-access', 'loopback-network']);
  const permissionAllowed = (contents, permission) => contents === win?.webContents && contents.getURL() === page && allowedPermissions.has(permission);
  session.defaultSession.setPermissionRequestHandler((contents, permission, callback) => callback(permissionAllowed(contents, permission)));
  session.defaultSession.setPermissionCheckHandler((contents, permission) => permissionAllowed(contents, permission));

  session.defaultSession.setDisplayMediaRequestHandler(async (request, callback) => {
    const chosen = selection; selection = undefined;
    const autoOk = authorizedAutoCapture && Date.now() - authorizedAutoCapture.at <= 15_000;
    const autoSourceId = autoOk ? authorizedAutoCapture.displaySourceId : null;
    authorizedAutoCapture = null;
    if (!win || request.frame !== win.webContents.mainFrame || request.frame.url !== page || !request.videoRequested || request.audioRequested) {
      callback({}); return;
    }
    const targetId = chosen && request.userGesture && Date.now() - chosen.at <= 15_000 ? chosen.id : autoSourceId;
    if (!targetId && !autoOk) {
      callback({}); return;
    }
    try {
      const source = await resolveDisplayCaptureSource({
        isWayland,
        targetId,
        autoOk,
        cachedSourcesById,
        getSources: () => desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } })
      });
      callback(source ? { video: source } : {});
    } catch { callback({}); }
  });

  const enumerateScreens = async () => {
    const displays = screen.getAllDisplays();
    if (isWayland) return buildWaylandPortalScreens(displays);
    const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } });
    return formatDesktopScreens(sources, displays, cachedSourcesById);
  };

  const sendDisplaySnapshot = async () => {
    if (!win) return;
    try {
      win.webContents.send('displays-changed', await enumerateScreens());
    } catch {}
  };
  screen.on('display-added', sendDisplaySnapshot);
  screen.on('display-removed', sendDisplaySnapshot);
  screen.on('display-metrics-changed', sendDisplaySnapshot);

  ipcMain.handle('screens', async event => {
    if (!trusted(event)) throw new Error('Untrusted page');
    return enumerateScreens();
  });

  ipcMain.handle('choose-screen', (event, id) => {
    if (!trusted(event) || typeof id !== 'string' || id.length > 200) throw new Error('Invalid screen');
    selection = { id, at: Date.now() };
  });

  ipcMain.handle('device-name', event => {
    if (!trusted(event)) throw new Error('Untrusted page');
    return require('node:os').hostname().slice(0, 80);
  });
  ipcMain.handle('default-server-config', event => {
    if (!trusted(event)) throw new Error('Untrusted page');
    return {
      ...loadBundledConfig(),
      isWayland,
      platform: process.platform
    };
  });

  ipcMain.handle('device-identity', event => {
    if (!trusted(event)) throw new Error('Untrusted page');
    if (!identity) identity = loadOrCreateIdentity(userData, safeStorage);
    return {
      deviceId: identity.deviceId,
      formattedId: identity.formattedId,
      publicKey: identity.publicKey,
      name: require('node:os').hostname().slice(0, 80)
    };
  });

  ipcMain.handle('sign-challenge', (event, nonce) => {
    if (!trusted(event) || typeof nonce !== 'string' || nonce.length > 128) throw new Error('Invalid challenge');
    if (!identity) identity = loadOrCreateIdentity(userData, safeStorage);
    return signRegistrationChallenge(identity.privateKeyPem, identity.deviceId, nonce);
  });

  ipcMain.handle('sign-unattended-challenge', (event, { sessionId, targetDeviceId, nonce }) => {
    if (!trusted(event) || typeof nonce !== 'string') throw new Error('Invalid challenge');
    if (!identity) identity = loadOrCreateIdentity(userData, safeStorage);
    const { sign } = require('node:crypto');
    const payload = Buffer.from(`deskany-unattended-v2:${sessionId}:${targetDeviceId}:${nonce}`, 'utf8');
    return sign(null, payload, identity.privateKeyPem).toString('base64');
  });

  ipcMain.handle('control-authorization', (event, { enabled, displayId } = {}) => {
    if (!trusted(event)) throw new Error('Untrusted page');
    if (enabled) inputInjector.authorize(displayId);
    else inputInjector.revoke();
    return inputInjector.authorized;
  });

  ipcMain.handle('update-input-display', (event, displayId) => {
    if (!trusted(event)) throw new Error('Untrusted page');
    inputInjector.updateDisplay(displayId);
    return true;
  });

  ipcMain.handle('inject-input', (event, payload) => {
    if (!trusted(event)) throw new Error('Untrusted page');
    return inputInjector.inject(payload);
  });

  // Clipboard IPC
  ipcMain.handle('clipboard-read', event => {
    if (!trusted(event)) throw new Error('Untrusted page');
    return clipboard.readText().slice(0, 65536);
  });
  ipcMain.handle('clipboard-write', (event, text) => {
    if (!trusted(event) || typeof text !== 'string') throw new Error('Invalid clipboard text');
    clipboard.writeText(text.slice(0, 65536));
    return true;
  });

  // Streaming Disk File Sink IPC (bounded memory)
  ipcMain.handle('xfer-open', (event, { id, name, size, sha256 }) => {
    if (!trusted(event) || typeof id !== 'string' || id.length !== 36) throw new Error('Invalid transfer');
    const dir = path.join(app.getPath('downloads'), 'Deskany');
    fs.mkdirSync(dir, { recursive: true });
    const safe = sanitizeName(name);
    const partPath = path.join(dir, `${id}.part`);
    const finalPath = uniqueDestPath(dir, safe);
    let received = 0;
    const hasher = createHash('sha256');
    if (fs.existsSync(partPath)) {
      const existing = fs.readFileSync(partPath);
      if (existing.length <= size) {
        hasher.update(existing);
        received = existing.length;
      } else {
        fs.truncateSync(partPath, 0);
      }
    }
    const fd = fs.openSync(partPath, 'a');
    activeDiskTransfers.set(id, { fd, partPath, finalPath, size, sha256, hasher, received });
    return received;
  });

  ipcMain.handle('xfer-write', (event, { id, bytes }) => {
    if (!trusted(event)) throw new Error('Untrusted page');
    const xfer = activeDiskTransfers.get(id);
    if (!xfer) throw new Error('Transfer not open');
    const buf = Buffer.from(bytes);
    if (xfer.received + buf.length > xfer.size) throw new Error('Transfer exceeded declared size');
    fs.writeSync(xfer.fd, buf);
    xfer.hasher.update(buf);
    xfer.received += buf.length;
    return xfer.received;
  });

  ipcMain.handle('xfer-finalize', (event, { id, expectedSha256 }) => {
    if (!trusted(event)) throw new Error('Untrusted page');
    const xfer = activeDiskTransfers.get(id);
    if (!xfer) return { ok: false };
    activeDiskTransfers.delete(id);
    try { fs.closeSync(xfer.fd); } catch {}
    const actual = xfer.hasher.digest('hex');
    const ok = actual === expectedSha256 && xfer.received === xfer.size;
    if (ok) {
      fs.renameSync(xfer.partPath, xfer.finalPath);
      return { ok: true, path: xfer.finalPath };
    }
    return { ok: false };
  });

  ipcMain.handle('xfer-cancel', (event, id) => {
    if (!trusted(event)) throw new Error('Untrusted page');
    const xfer = activeDiskTransfers.get(id);
    if (!xfer) return;
    activeDiskTransfers.delete(id);
    try { fs.closeSync(xfer.fd); } catch {}
  });

  // Temporary Session Password & Unattended Access IPC
  ipcMain.handle('session-password-generate', event => {
    if (!trusted(event)) throw new Error('Untrusted page');
    return sessionPasswords.generate();
  });
  ipcMain.handle('session-password-clear', event => {
    if (!trusted(event)) throw new Error('Untrusted page');
    sessionPasswords.clear();
    return true;
  });
  ipcMain.handle('session-password-get', event => {
    if (!trusted(event)) throw new Error('Untrusted page');
    return sessionPasswords.getActiveInfo();
  });
  ipcMain.handle('session-password-verify', (event, payload) => {
    if (!trusted(event)) throw new Error('Untrusted page');
    const res = sessionPasswords.verifyProof(payload);
    if (res.ok) authorizedAutoCapture = { at: Date.now(), displaySourceId: payload?.displaySourceId || null };
    return res;
  });
  ipcMain.handle('compute-password-proof', (event, { password, salt, nonce }) => {
    if (!trusted(event)) throw new Error('Untrusted page');
    return computePasswordProof(password, salt, nonce);
  });

  ipcMain.handle('unattended-get', event => {
    if (!trusted(event)) throw new Error('Untrusted page');
    return trustedStore.publicSummary();
  });
  ipcMain.handle('unattended-set', (event, opts) => {
    if (!trusted(event)) throw new Error('Untrusted page');
    return trustedStore.setUnattended(opts);
  });
  ipcMain.handle('unattended-trust-device', (event, dev) => {
    if (!trusted(event)) throw new Error('Untrusted page');
    return trustedStore.trustDevice(dev);
  });
  ipcMain.handle('unattended-revoke-device', (event, deviceId) => {
    if (!trusted(event)) throw new Error('Untrusted page');
    return trustedStore.revokeDevice(deviceId);
  });
  ipcMain.handle('unattended-disable', event => {
    if (!trusted(event)) throw new Error('Untrusted page');
    return trustedStore.disableImmediately();
  });
  ipcMain.handle('unattended-verify', (event, { deviceId, publicKey, sessionId, nonce, proof, method, displaySourceId }) => {
    if (!trusted(event)) throw new Error('Untrusted page');
    if (!trustedStore.state.enabled) return { ok: false, reason: 'Unattended access is disabled.' };
    if (method === 'unattended_key') {
      if (!trustedStore.isTrusted(deviceId, publicKey)) return { ok: false, reason: 'Device is not trusted for unattended access.' };
      const { createPublicKey, verify } = require('node:crypto');
      try {
        const keyObj = createPublicKey({ key: Buffer.from(publicKey, 'base64'), format: 'der', type: 'spki' });
        const payload = Buffer.from(`deskany-unattended-v2:${sessionId}:${identity.deviceId}:${nonce}`, 'utf8');
        const ok = verify(null, payload, keyObj, Buffer.from(String(proof), 'base64'));
        trustedStore.appendAudit(ok ? 'unattended.approved_key' : 'unattended.denied_key', { deviceId, sessionId });
        if (ok) authorizedAutoCapture = { at: Date.now(), displaySourceId: displaySourceId || null };
        return { ok, allowControl: ok && trustedStore.state.allowControl };
      } catch {
        return { ok: false, reason: 'Invalid unattended signature.' };
      }
    }
    if (method === 'unattended_password') {
      const res = trustedStore.verifyUnattendedPassword(deviceId, nonce, proof);
      trustedStore.appendAudit(res.ok ? 'unattended.approved_password' : 'unattended.denied_password', { deviceId, sessionId });
      if (res.ok) authorizedAutoCapture = { at: Date.now(), displaySourceId: displaySourceId || null };
      return { ok: res.ok, reason: res.reason, allowControl: res.ok && trustedStore.state.allowControl };
    }
    return { ok: false, reason: 'Unsupported unattended method.' };
  });
  ipcMain.handle('unattended-audit', event => {
    if (!trusted(event)) throw new Error('Untrusted page');
    return trustedStore.readAudit();
  });
  ipcMain.handle('audit-append', (event, { name, details }) => {
    if (!trusted(event)) throw new Error('Untrusted page');
    trustedStore.appendAudit(name, details);
    return true;
  });

  Menu.setApplicationMenu(Menu.buildFromTemplate([
    ...(process.platform === 'darwin' ? [{ label: 'Deskany', submenu: [{ role: 'quit' }] }] : []),
    { label: 'Edit', submenu: [{ role: 'copy' }, { role: 'paste' }, { role: 'selectAll' }] },
    { label: 'View', submenu: [{ role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' }, { role: 'togglefullscreen' }] },
    ...(process.platform !== 'darwin' ? [{ label: 'App', submenu: [{ role: 'quit' }] }] : [])
  ]));

  win.loadURL(page);
  win.on('closed', () => {
    win = undefined;
    selection = undefined;
    cachedSourcesById.clear();
    inputInjector.revoke();
    closeAllDiskTransfers();
  });
});

app.on('window-all-closed', () => {
  inputInjector.revoke();
  closeAllDiskTransfers();
  app.quit();
});
