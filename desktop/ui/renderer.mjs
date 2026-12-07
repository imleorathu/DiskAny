import { newToken, validToken, roomFor, frameKey, sealFrame, openFrame, relayURL, jpegDimensions } from './crypto.mjs';
import { DeskanyWebRTCClient } from './webrtc.mjs';
import { mapPointerToRemote } from './coordinates.mjs';

const $ = id => document.getElementById(id);
const status = value => { $('status').textContent = value; };

const identity = await window.deskany.deviceIdentity();
const serverDefaults = await window.deskany.defaultServerConfig();
$('device').textContent = `${identity.name} · ID ${identity.formattedId}`;
$('my-device-id').textContent = identity.formattedId;
const initialRelay = localStorage.getItem('relay') || serverDefaults.relayEndpoint || '';
$('relay').value = initialRelay;
if (serverDefaults.hasBundledKey) {
  $('access-key').placeholder = 'Configured by build (leave blank to use bundled key)';
}
if (serverDefaults.relayEndpoint) {
  $('server-settings').open = false;
}

let pendingWebRTCRequest = null;
let pendingApprovalScreens = [];
let clipboardTimer = null;
let hostScreens = [];
let activeHostScreen = null;

function showError(msg) {
  $('error').textContent = msg;
  $('error').hidden = false;
}

function clearError() {
  $('error').hidden = true;
}

function formatScreenLabel(s) {
  if (s?.waylandPortal) return s.name;
  return s?.width && s?.height ? `${s.name} (${s.width}×${s.height})` : (s?.name || 'Display');
}

function captureErrorDetail(err) {
  const base = err?.message || String(err);
  if (serverDefaults.isWayland) {
    return `Screen capture failed on Ubuntu Wayland: ${base}. Click Share in the system dialog and verify xdg-desktop-portal & PipeWire are active.`;
  }
  return `Screen capture could not start: ${base}`;
}

async function loadLocalScreens() {
  try {
    return await window.deskany.screens();
  } catch (err) {
    showError(`Could not list displays: ${err?.message || String(err)}`);
    return [];
  }
}

async function refreshUnattendedUI() {
  const cfg = await window.deskany.unattendedGet();
  $('unattended-enabled').checked = cfg.enabled;
  $('unattended-control').checked = cfg.allowControl;
  const list = $('trusted-devices-list');
  list.replaceChildren();
  if (cfg.trustedDevices.length) {
    const title = document.createElement('div');
    title.textContent = 'Trusted Devices:';
    list.appendChild(title);
    for (const dev of cfg.trustedDevices) {
      const row = document.createElement('div');
      row.className = 'inline-row';
      row.textContent = `${dev.name} (${dev.deviceId}) `;
      const btn = document.createElement('button');
      btn.textContent = 'Revoke';
      btn.style.marginTop = '4px';
      btn.onclick = async () => { await window.deskany.unattendedRevokeDevice(dev.deviceId); await refreshUnattendedUI(); };
      row.appendChild(btn);
      list.appendChild(row);
    }
  } else {
    list.textContent = 'No paired trusted devices yet.';
  }
  const logs = await window.deskany.unattendedAudit();
  $('audit-log').replaceChildren(...logs.map(entry => {
    const d = document.createElement('div');
    d.textContent = `${entry.ts} · ${entry.event} ${JSON.stringify(entry)}`;
    return d;
  }));
}

await refreshUnattendedUI();

const diskSink = {
  open: (id, name, size, sha256) => window.deskany.xferOpen({ id, name, size, sha256 }),
  write: (id, bytes) => window.deskany.xferWrite({ id, bytes }),
  finalize: (id, expectedSha256) => window.deskany.xferFinalize({ id, expectedSha256 }),
  cancel: id => window.deskany.xferCancel(id)
};

function stopClipboardPolling() {
  clearInterval(clipboardTimer);
  clipboardTimer = null;
}

function startClipboardPolling() {
  stopClipboardPolling();
  clipboardTimer = setInterval(async () => {
    if (!$('clipboard-sync').checked || rtc.transfer.dc?.readyState !== 'open') return;
    try {
      const text = await window.deskany.readClipboard();
      if (text) rtc.transfer.sendClipboard(text);
    } catch {}
  }, 900);
}

const rtc = new DeskanyWebRTCClient({
  identity,
  signChallenge: nonce => window.deskany.signChallenge(nonce),
  diskSink,
  onState: async text => {
    status(text);
    const online = text.startsWith('Online') || text.startsWith('Awaiting') || text.startsWith('Negotiating') || text.startsWith('Connecting through') || text === 'Connected' || text === 'Reconnecting…';
    $('connect-signaling').hidden = online;
    $('disconnect-signaling').hidden = !online;
    if (text === 'Offline' || text === 'Disconnected' || text === 'Failed' || text === 'Request declined' || text === 'Request cancelled' || text === 'Online · Ready') {
      stopClipboardPolling();
      $('webrtc-active').hidden = true;
      $('webrtc-approval').hidden = true;
      $('remote-video').srcObject = null;
      $('remote-video').hidden = true;
      $('webrtc-sharing').hidden = true;
      window.deskany.setControlAuthorization({ enabled: false }).catch(() => {});
    }
    if (text === 'Connected') {
      $('webrtc-active').hidden = false;
      $('webrtc-approval').hidden = true;
      $('webrtc-session-title').textContent = rtc.role === 'host'
        ? `Sharing with ${rtc.peerName} (${rtc.peerDeviceId})`
        : `Connected to ${rtc.peerName} (${rtc.peerDeviceId})`;
      $('webrtc-sharing').hidden = rtc.role !== 'host';
      $('remote-video').hidden = rtc.role !== 'controller';
      startClipboardPolling();
      if (rtc.role === 'host') {
        hostScreens = await loadLocalScreens();
        $('active-monitor').replaceChildren(...hostScreens.map(s => new Option(formatScreenLabel(s), s.id)));
        if (activeHostScreen) $('active-monitor').value = activeHostScreen;
        rtc.sendMonitorsList(hostScreens, activeHostScreen);
      }
    }
  },
  onIncomingRequest: async msg => {
    // Check automatic auth routes: session password or unattended access
    const passInfo = await window.deskany.sessionPasswordGet();
    const unattendedCfg = await window.deskany.unattendedGet();
    const wantsAuto = msg.authMode === 'password' || msg.authMode === 'unattended';
    if (wantsAuto && (passInfo || unattendedCfg.enabled)) {
      const nonceBytes = new Uint8Array(32);
      crypto.getRandomValues(nonceBytes);
      const nonce = Array.from(nonceBytes, b => b.toString(16).padStart(2, '0')).join('');
      const method = msg.authMode === 'unattended' ? (unattendedCfg.hasPassword ? 'unattended_password' : 'unattended_key') : 'password';
      const salt = method === 'password' ? passInfo?.salt : (method === 'unattended_password' ? unattendedCfg.passwordSalt : undefined);
      pendingWebRTCRequest = { ...msg, challengeNonce: nonce, challengeMethod: method };
      rtc.sendSignal({ type: 'session.auth_challenge', sessionId: msg.sessionId, nonce, salt, method });
      return;
    }

    pendingWebRTCRequest = msg;
    $('webrtc-request-name').textContent = `${msg.fromName} (ID: ${msg.fromDeviceId}) wants to ${msg.permissions?.control ? 'view and control' : 'view'} your screen.`;
    $('grant-control').checked = Boolean(msg.permissions?.control);
    $('grant-control').disabled = !msg.permissions?.control;
    $('trust-this-peer').checked = false;
    $('webrtc-approval').hidden = false;
    $('webrtc-approve').disabled = true;
    const screens = await loadLocalScreens();
    pendingApprovalScreens = screens;
    $('webrtc-screen').replaceChildren(...screens.map(s => new Option(formatScreenLabel(s), s.id)));
    $('webrtc-approve').disabled = screens.length === 0;
    status('Incoming connection request…');
  },
  onAuthChallenge: async msg => {
    if (msg.method === 'unattended_key') {
      const proof = await window.deskany.signUnattendedChallenge({
        sessionId: msg.sessionId,
        targetDeviceId: msg.fromDeviceId,
        nonce: msg.nonce
      });
      rtc.sendSignal({ type: 'session.auth_response', sessionId: msg.sessionId, proof, method: msg.method });
    } else {
      const pw = $('connect-password').value;
      const proof = await window.deskany.computePasswordProof({ password: pw, salt: msg.salt || '', nonce: msg.nonce });
      rtc.sendSignal({ type: 'session.auth_response', sessionId: msg.sessionId, proof, method: msg.method });
    }
  },
  onAuthResponse: async msg => {
    const req = pendingWebRTCRequest;
    if (!req || req.sessionId !== msg.sessionId) return;
    pendingWebRTCRequest = null;
    const screens = await loadLocalScreens();
    const first = screens[0];
    if (!first) { rtc.rejectSession(req.sessionId, 'No screen source available.'); return; }

    let verify;
    if (msg.method === 'password') {
      verify = await window.deskany.sessionPasswordVerify({
        fromDeviceId: req.fromDeviceId,
        nonce: req.challengeNonce,
        proofHex: msg.proof,
        displaySourceId: first.id
      });
    } else {
      verify = await window.deskany.unattendedVerify({
        deviceId: req.fromDeviceId,
        publicKey: req.fromPublicKey,
        sessionId: req.sessionId,
        nonce: req.challengeNonce,
        proof: msg.proof,
        method: msg.method,
        displaySourceId: first.id
      });
    }

    if (!verify.ok) {
      rtc.rejectSession(req.sessionId, verify.reason || 'Authentication failed.');
      await refreshUnattendedUI();
      return;
    }

    try {
      const capture = await navigator.mediaDevices.getDisplayMedia({
        video: { width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 30, max: 60 } },
        audio: false
      });
      activeHostScreen = first.id;
      const allowControl = (msg.method === 'password' ? Boolean(req.permissions?.control) : Boolean(verify.allowControl)) && Boolean(req.permissions?.control);
      await window.deskany.setControlAuthorization({ enabled: allowControl, displayId: first.displayId });
      capture.getVideoTracks()[0].onended = () => rtc.disconnectSession();
      rtc.approveSession(req.sessionId, allowControl, capture);
      await refreshUnattendedUI();
    } catch (err) {
      const reason = captureErrorDetail(err);
      showError(reason);
      rtc.rejectSession(req.sessionId, reason);
    }
  },
  onRemoteStream: stream => {
    const video = $('remote-video');
    video.srcObject = stream;
    video.hidden = false;
    video.play().catch(() => {});
  },
  onStats: stats => {
    $('stat-type').textContent = stats.connectionType;
    $('stat-rtt').textContent = stats.rttMs != null ? `${stats.rttMs} ms` : '-- ms';
    $('stat-res').textContent = stats.width && stats.height ? `${stats.width} × ${stats.height}` : '-- × --';
    $('stat-fps').textContent = `${stats.fps} FPS`;
    $('stat-bitrate').textContent = `${stats.bitrateKbps} kbps`;
    $('stat-loss').textContent = `${stats.codec || '--'} · ${stats.packetsLost}`;
  },
  onPermissions: perms => {
    const canControl = Boolean(perms?.control);
    $('webrtc-perm-badge').textContent = canControl ? 'View + Remote Control' : 'View only';
    $('revoke-control').hidden = !(rtc.role === 'host' && canControl);
    if (rtc.role === 'host' && !canControl) {
      window.deskany.setControlAuthorization({ enabled: false }).catch(() => {});
    }
  },
  onError: msg => showError(msg),
  onInputEvent: payload => {
    window.deskany.injectInput(payload).catch(() => {});
  },
  onChat: msg => {
    const line = document.createElement('div');
    line.textContent = `${msg.direction === 'outgoing' ? 'You' : (rtc.peerName || 'Peer')}: ${msg.text}`;
    $('chat-log').appendChild(line);
    $('chat-log').scrollTop = $('chat-log').scrollHeight;
  },
  onClipboard: async text => {
    if (!$('clipboard-sync').checked) return;
    try { await window.deskany.writeClipboard(text); } catch {}
  },
  onTransferUpdate: item => {
    let row = document.getElementById(`xfer-${item.id}`);
    if (!row) {
      row = document.createElement('div');
      row.id = `xfer-${item.id}`;
      $('transfer-list').appendChild(row);
    }
    row.replaceChildren();
    const label = document.createElement('span');
    label.textContent = `${item.direction === 'outgoing' ? '↑' : '↓'} ${item.name} — ${item.percent}% (${item.status}) `;
    row.appendChild(label);
    if (['sending', 'receiving', 'offering', 'interrupted'].includes(item.status)) {
      const cancelBtn = document.createElement('button');
      cancelBtn.textContent = 'Cancel';
      cancelBtn.style.marginTop = '2px';
      cancelBtn.style.padding = '3px 8px';
      cancelBtn.onclick = () => rtc.transfer.cancelTransfer(item.id);
      row.appendChild(cancelBtn);
    }
  },
  onFileReady: ({ name, path }) => {
    const line = document.createElement('div');
    line.textContent = path ? `Saved ${name} → ${path}` : `Verified ${name}`;
    $('transfer-list').appendChild(line);
  },
  onMonitorsList: (monitors, currentId) => {
    $('active-monitor').replaceChildren(...monitors.map(s => new Option(formatScreenLabel(s), s.id)));
    if (currentId) $('active-monitor').value = currentId;
  },
  onMonitorSwitchRequest: async sourceId => {
    // Host logs request; user gesture is required on Electron unless pre-approved
    if (hostScreens.some(s => s.id === sourceId)) {
      $('active-monitor').value = sourceId;
      status('Remote requested monitor switch — click Switch Monitor to approve.');
    }
  }
});

window.deskany.onDisplaysChanged(async list => {
  hostScreens = list;
  if (rtc.role === 'host') {
    $('active-monitor').replaceChildren(...list.map(s => new Option(formatScreenLabel(s), s.id)));
    rtc.sendMonitorsList(list, activeHostScreen);
  }
});

$('connect-signaling').onclick = () => {
  clearError();
  try {
    const key = $('access-key').value || serverDefaults.accessKey || '';
    rtc.connectSignaling($('relay').value, key);
  }
  catch (err) { showError(err.message ?? String(err)); }
};

if (initialRelay) {
  try {
    rtc.connectSignaling(initialRelay, serverDefaults.accessKey || '');
  } catch (err) { showError(err.message ?? String(err)); }
}

$('disconnect-signaling').onclick = () => {
  clearError();
  rtc.disconnectSignaling();
};

$('ice-policy').onchange = () => rtc.setPolicy($('ice-policy').value);
$('quality-preset').onchange = () => rtc.setQualityPreset($('quality-preset').value);

$('copy-device-id').onclick = async () => {
  try { await navigator.clipboard.writeText(identity.deviceId); status('Device ID copied'); }
  catch { status('Copy failed'); }
};

$('gen-session-pass').onclick = async () => {
  const res = await window.deskany.sessionPasswordGenerate();
  $('session-pass-value').textContent = res.password;
  $('session-pass-exp').textContent = `(expires ${new Date(res.expiresAt).toLocaleTimeString()})`;
  $('session-pass-box').hidden = false;
  $('clear-session-pass').hidden = false;
};

$('clear-session-pass').onclick = async () => {
  await window.deskany.sessionPasswordClear();
  $('session-pass-box').hidden = true;
  $('clear-session-pass').hidden = true;
};

$('connect-device').onclick = () => {
  clearError();
  try {
    if (!rtc.ws || rtc.ws.readyState !== WebSocket.OPEN) {
      throw new Error('Click "Go Online" first to connect to the signaling server.');
    }
    const mode = $('use-unattended').checked ? 'unattended' : ($('connect-password').value ? 'password' : 'interactive');
    rtc.requestSession($('remote-device-id').value, $('request-control').checked, mode);
  } catch (err) {
    showError(err.message ?? String(err));
  }
};

$('webrtc-decline').onclick = () => {
  if (pendingWebRTCRequest) rtc.rejectSession(pendingWebRTCRequest.sessionId);
  pendingWebRTCRequest = null;
  pendingApprovalScreens = [];
  $('webrtc-approval').hidden = true;
  status('Online · Ready');
};

$('webrtc-approve').onclick = async () => {
  if (!pendingWebRTCRequest) return;
  const req = pendingWebRTCRequest;
  pendingWebRTCRequest = null;
  $('webrtc-approve').disabled = true;
  try {
    const screenId = $('webrtc-screen').value;
    const screens = pendingApprovalScreens.length ? pendingApprovalScreens : await loadLocalScreens();
    pendingApprovalScreens = [];
    const chosenMeta = screens.find(s => s.id === screenId);
    activeHostScreen = screenId;
    await window.deskany.chooseScreen(screenId);
    const capture = await navigator.mediaDevices.getDisplayMedia({
      video: { width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 30, max: 60 } },
      audio: false
    });
    if ($('trust-this-peer').checked && req.fromPublicKey) {
      await window.deskany.unattendedTrustDevice({ deviceId: req.fromDeviceId, publicKey: req.fromPublicKey, name: req.fromName });
      await refreshUnattendedUI();
    }
    const allowControl = $('grant-control').checked && Boolean(req.permissions?.control);
    await window.deskany.setControlAuthorization({ enabled: allowControl, displayId: chosenMeta?.displayId });
    await window.deskany.auditAppend('session.approved_interactive', { peer: req.fromDeviceId, control: allowControl });
    capture.getVideoTracks()[0].onended = () => rtc.disconnectSession();
    rtc.approveSession(req.sessionId, allowControl, capture);
    $('webrtc-approval').hidden = true;
  } catch (err) {
    const reason = captureErrorDetail(err);
    showError(reason);
    rtc.rejectSession(req.sessionId, reason);
    $('webrtc-approval').hidden = true;
  }
};

$('switch-monitor').onclick = async () => {
  const chosenId = $('active-monitor').value;
  if (!chosenId) return;
  if (rtc.role === 'controller') {
    rtc.requestMonitorSwitch(chosenId);
    return;
  }
  if (rtc.role === 'host') {
    try {
      const meta = hostScreens.find(s => s.id === chosenId);
      await window.deskany.chooseScreen(chosenId);
      const nextStream = await navigator.mediaDevices.getDisplayMedia({
        video: { width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 30, max: 60 } },
        audio: false
      });
      activeHostScreen = chosenId;
      nextStream.getVideoTracks()[0].onended = () => rtc.disconnectSession();
      await rtc.replaceHostStream(nextStream);
      await window.deskany.updateInputDisplay(meta?.displayId);
      const screens = await loadLocalScreens();
      if (screens.length) hostScreens = screens;
      rtc.sendMonitorsList(hostScreens, activeHostScreen);
    } catch (err) { showError(`Monitor switch failed: ${captureErrorDetail(err)}`); }
  }
};

$('revoke-control').onclick = () => rtc.revokeControl();
$('webrtc-disconnect').onclick = () => rtc.disconnectSession();

$('chat-send').onclick = () => {
  clearError();
  try {
    rtc.transfer.sendChat($('chat-input').value);
    $('chat-input').value = '';
  } catch (err) { showError(err.message ?? String(err)); }
};

$('chat-input').addEventListener('keydown', event => {
  if (event.key === 'Enter') $('chat-send').click();
});

$('file-send').onclick = async () => {
  clearError();
  const file = $('file-picker').files?.[0];
  if (!file) { showError('Select a file first.'); return; }
  try { await rtc.transfer.offerFile(file); }
  catch (err) { showError(err.message ?? String(err)); }
};

$('unattended-save').onclick = async () => {
  const pw = $('unattended-pass').value.trim();
  await window.deskany.unattendedSet({
    enabled: $('unattended-enabled').checked,
    allowControl: $('unattended-control').checked,
    ...(pw ? { password: pw } : {})
  });
  $('unattended-pass').value = '';
  await refreshUnattendedUI();
  status('Unattended settings saved');
};

$('unattended-disable').onclick = async () => {
  await window.deskany.unattendedDisable();
  await refreshUnattendedUI();
  status('Unattended access disabled immediately');
};

// Remote mouse & keyboard capture with letterbox-exact coordinate mapping & stuck-key guard
const remoteVideo = $('remote-video');
let lastMoveSent = 0;

function mappedCoords(event) {
  return mapPointerToRemote(
    event.clientX,
    event.clientY,
    remoteVideo.getBoundingClientRect(),
    remoteVideo.videoWidth,
    remoteVideo.videoHeight
  );
}

remoteVideo.addEventListener('mousemove', event => {
  if (rtc.role !== 'controller' || !rtc.permissions?.control) return;
  const now = performance.now();
  if (now - lastMoveSent < 16) return;
  lastMoveSent = now;
  const pt = mappedCoords(event);
  if (pt) rtc.sendDataChannel({ kind: 'mousemove', ...pt });
});

remoteVideo.addEventListener('mousedown', event => {
  if (rtc.role !== 'controller' || !rtc.permissions?.control) return;
  remoteVideo.focus();
  const pt = mappedCoords(event);
  if (pt) rtc.sendDataChannel({ kind: 'mousedown', button: event.button, ...pt });
});

remoteVideo.addEventListener('mouseup', event => {
  if (rtc.role !== 'controller' || !rtc.permissions?.control) return;
  const pt = mappedCoords(event);
  if (pt) rtc.sendDataChannel({ kind: 'mouseup', button: event.button, ...pt });
});

remoteVideo.addEventListener('contextmenu', event => {
  if (rtc.role === 'controller' && rtc.permissions?.control) event.preventDefault();
});

remoteVideo.addEventListener('wheel', event => {
  if (rtc.role !== 'controller' || !rtc.permissions?.control) return;
  event.preventDefault();
  rtc.sendDataChannel({ kind: 'wheel', deltaX: event.deltaX, deltaY: event.deltaY });
}, { passive: false });

remoteVideo.addEventListener('keydown', event => {
  if (rtc.role !== 'controller' || !rtc.permissions?.control) return;
  event.preventDefault();
  rtc.sendDataChannel({ kind: 'keydown', key: event.key, code: event.code, keyCode: event.keyCode });
});

remoteVideo.addEventListener('keyup', event => {
  if (rtc.role !== 'controller' || !rtc.permissions?.control) return;
  event.preventDefault();
  rtc.sendDataChannel({ kind: 'keyup', key: event.key, code: event.code, keyCode: event.keyCode });
});

remoteVideo.addEventListener('blur', () => {
  if (rtc.role === 'controller' && rtc.permissions?.control) {
    rtc.sendDataChannel({ kind: 'releaseall' });
  }
});

// ---------------- Legacy Protocol v1 (Invitation Key) ----------------
let socket, stream, key, role, requestId, remoteName, run = 0, sequence = 0, waitingAck = false, sentAt = 0, timer, timeout;
function controls(active) {
  for (const id of ['host', 'join', 'relay', 'join-token', 'access-key']) $(id).disabled = active;
  $('session-controls').hidden = !active;
}
function stop(message = 'Ready to connect') {
  run++;
  clearTimeout(timer); clearTimeout(timeout);
  stream?.getTracks().forEach(track => track.stop()); stream = undefined;
  if (socket) { socket.onclose = null; socket.onerror = null; socket.onmessage = null; socket.close(1000); socket = undefined; }
  key = undefined; role = undefined; requestId = undefined;
  waitingAck = false; sequence = 0;
  for (const id of ['approval', 'active', 'invitation', 'sharing', 'viewer']) $(id).hidden = true;
  $('token').value = ''; $('viewer').getContext('2d').clearRect(0, 0, $('viewer').width, $('viewer').height);
  controls(false); status(message);
}
function fail(error) { stop('Session ended'); showError(error.message ?? String(error)); }
async function start(mode) {
  stop(); clearError();
  const current = run;
  try {
    const endpoint = relayURL($('relay').value.trim());
    const token = mode === 'host' ? newToken() : $('join-token').value.trim();
    if (!validToken(token)) throw new Error('Paste the full 64-character invitation key.');
    controls(true); status('Connecting to relay…');
    const room = await roomFor(token);
    const derived = await frameKey(token);
    if (current !== run) return;
    key = derived; role = mode;
    const ws = new WebSocket(endpoint); socket = ws; ws.binaryType = 'arraybuffer';
    let queue = Promise.resolve();
    timeout = setTimeout(() => { if (current === run) fail(new Error('Relay connection or host approval timed out.')); }, 40_000);
    ws.onopen = () => {
      if (current !== run) return;
      localStorage.setItem('relay', endpoint);
      ws.send(JSON.stringify({type: mode === 'host' ? 'host' : 'join', version: 1, room, name: identity.name, accessKey: $('access-key').value || serverDefaults.accessKey || ''}));
    };
    ws.onerror = () => { if (current === run) fail(new Error('Cannot reach the relay. Check its address, TLS certificate, and firewall.')); };
    ws.onclose = () => { if (current === run) stop('Relay disconnected.'); };
    ws.onmessage = event => {
      queue = queue.then(async () => {
        if (current !== run) return;
        if (typeof event.data !== 'string') {
          if (role !== 'viewer' || $('active').hidden) throw new Error('Unexpected screen data.');
          const bytes = await openFrame(key, event.data, sequence + 1);
          jpegDimensions(bytes);
          const bitmap = await createImageBitmap(new Blob([bytes], {type: 'image/jpeg'}));
          if (current !== run) { bitmap.close(); return; }
          const canvas = $('viewer'); canvas.width = bitmap.width; canvas.height = bitmap.height;
          canvas.getContext('2d').drawImage(bitmap, 0, 0); bitmap.close();
          sequence++; $('count').textContent = `${sequence} frames received`;
          ws.send(JSON.stringify({type: 'ack'})); return;
        }
        const msg = JSON.parse(event.data);
        if (msg.type === 'hosted') {
          clearTimeout(timeout); $('token').value = token; $('invitation').hidden = false;
          status('Invitation ready. Waiting for a viewer.');
        } else if (msg.type === 'waiting') status('Waiting for the host to approve…');
        else if (msg.type === 'request') {
          requestId = msg.requestId; remoteName = msg.name;
          $('request-name').textContent = `${remoteName} wants to view your screen.`;
          $('approval').hidden = false; $('approve').disabled = true;
          const screens = await loadLocalScreens();
          if (current !== run || requestId !== msg.requestId) return;
          $('screen').replaceChildren(...screens.map(source => new Option(formatScreenLabel(source), source.id)));
          $('approve').disabled = screens.length === 0;
          if (!screens.length) throw new Error('No screen source is available.');
          status('A viewer is waiting for your approval.');
        } else if (msg.type === 'cancelled') {
          requestId = undefined; $('approval').hidden = true;
          stream?.getTracks().forEach(track => track.stop()); stream = undefined;
          status('Viewer cancelled. Waiting for another request.');
        } else if (msg.type === 'connected') {
          if (msg.role !== role || !$('active').hidden) throw new Error('Unexpected session role or duplicate connection.');
          clearTimeout(timeout); sequence = 0;
          $('approval').hidden = true; $('active').hidden = false;
          $('session-title').textContent = role === 'host' ? `Sharing with ${msg.name}` : `Viewing ${msg.name}`;
          $('sharing').hidden = role !== 'host'; $('viewer').hidden = role !== 'viewer';
          status(role === 'host' ? 'Your screen is being shared' : 'Connected · View only');
          if (role === 'host') await beginFrames(current);
        } else if (msg.type === 'ack') waitingAck = false;
        else if (msg.type === 'error') throw new Error(msg.message);
        else if (msg.type === 'ended') stop(msg.message);
      }).catch(error => { if (current === run) fail(error); });
    };
  } catch (error) { if (current === run) fail(error); }
}
$('host').onclick = () => start('host');
$('join').onclick = () => start('viewer');
$('stop').onclick = () => stop('Session ended.');
$('copy').onclick = async () => {
  try { await navigator.clipboard.writeText($('token').value); status('Invitation key copied.'); }
  catch { $('token').select(); status('Select and copy the invitation key.'); }
};
$('decline').onclick = () => {
  socket?.send(JSON.stringify({type: 'accept', requestId, allow: false}));
  requestId = undefined; $('approval').hidden = true; status('Request declined.');
};
$('approve').onclick = async () => {
  const current = run, pending = requestId;
  $('approve').disabled = true;
  try {
    await window.deskany.chooseScreen($('screen').value);
    const capture = await navigator.mediaDevices.getDisplayMedia({video: {frameRate: 6}, audio: false});
    if (current !== run || requestId !== pending) { capture.getTracks().forEach(track => track.stop()); return; }
    stream = capture;
    capture.getVideoTracks()[0].onended = () => { if (current === run) stop('Screen sharing stopped.'); };
    socket.send(JSON.stringify({type: 'accept', requestId: pending, allow: true}));
  } catch (error) { if (current === run) fail(new Error(`Screen capture could not start: ${error.message}`)); }
};
async function beginFrames(current) {
  if (!stream) throw new Error('No display was approved for capture.');
  const video = document.createElement('video'); video.srcObject = stream; video.muted = true;
  await video.play();
  if (current !== run) { video.srcObject = null; return; }
  const canvas = document.createElement('canvas'), ctx = canvas.getContext('2d');
  async function tick() {
    if (current !== run) { video.srcObject = null; return; }
    try {
      if (waitingAck) {
        if (Date.now() - sentAt > 15_000) throw new Error('The viewer stopped responding.');
      } else if (video.videoWidth && video.videoHeight) {
        const scale = Math.min(1, 1600 / video.videoWidth, 1200 / video.videoHeight);
        canvas.width = Math.floor(video.videoWidth * scale); canvas.height = Math.floor(video.videoHeight * scale);
        ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
        const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.6));
        if (!blob || blob.size > 4 * 1024 * 1024) throw new Error('The screen frame is too large.');
        const packed = await sealFrame(key, await blob.arrayBuffer(), sequence + 1);
        if (current !== run) return;
        sequence++; waitingAck = true; sentAt = Date.now(); socket.send(packed);
        $('count').textContent = `${sequence} frames sent`;
      }
      timer = setTimeout(tick, 160);
    } catch (error) { if (current === run) fail(error); }
  }
  await tick();
}
window.addEventListener('beforeunload', () => { rtc.disconnectSignaling(); stop(); });
