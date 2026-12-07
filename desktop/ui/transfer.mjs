export const CHUNK_SIZE = 64 * 1024;
const HIGH_WATER_MARK = 512 * 1024;
const LOW_WATER_MARK = 256 * 1024;
const HEADER_BYTES = 44; // 36-byte UUID + 8-byte uint64 offset

const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
]);

/**
 * Incremental FIPS 180-4 SHA-256 hasher so arbitrary-size files can be hashed
 * chunk-by-chunk with O(1) memory.
 */
export class StreamingSHA256 {
  constructor() {
    this.h = new Uint32Array([
      0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
      0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19
    ]);
    this.buf = new Uint8Array(64);
    this.bufLen = 0;
    this.totalBytes = 0;
    this.w = new Uint32Array(64);
  }

  update(input) {
    const data = input instanceof Uint8Array ? input : new Uint8Array(input);
    this.totalBytes += data.length;
    let offset = 0;
    if (this.bufLen > 0) {
      const take = Math.min(64 - this.bufLen, data.length);
      this.buf.set(data.subarray(0, take), this.bufLen);
      this.bufLen += take;
      offset += take;
      if (this.bufLen === 64) {
        this._compress(this.buf, 0);
        this.bufLen = 0;
      }
    }
    while (offset + 64 <= data.length) {
      this._compress(data, offset);
      offset += 64;
    }
    if (offset < data.length) {
      const rem = data.subarray(offset);
      this.buf.set(rem, 0);
      this.bufLen = rem.length;
    }
    return this;
  }

  digestHex() {
    const bitLen = BigInt(this.totalBytes) * 8n;
    const padLen = (this.bufLen < 56 ? 56 : 120) - this.bufLen;
    const tail = new Uint8Array(padLen + 8);
    tail[0] = 0x80;
    const view = new DataView(tail.buffer);
    view.setBigUint64(padLen, bitLen, false);
    // Avoid altering totalBytes via temporary updates
    let pos = 0;
    const rem = this.bufLen;
    this.buf.set(tail.subarray(0, 64 - rem), rem);
    this._compress(this.buf, 0);
    pos = 64 - rem;
    if (pos < tail.length) {
      this._compress(tail, pos);
    }
    let hex = '';
    for (let i = 0; i < 8; i++) hex += this.h[i].toString(16).padStart(8, '0');
    return hex;
  }

  _compress(block, offset) {
    const w = this.w;
    for (let i = 0; i < 16; i++) {
      const j = offset + i * 4;
      w[i] = ((block[j] << 24) | (block[j + 1] << 16) | (block[j + 2] << 8) | block[j + 3]) >>> 0;
    }
    for (let i = 16; i < 64; i++) {
      const s0 = ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^ ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^ (w[i - 15] >>> 3);
      const s1 = ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^ ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, h] = this.h;
    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + K[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + temp1) >>> 0;
      d = c; c = b; b = a; a = (temp1 + temp2) >>> 0;
    }
    this.h[0] = (this.h[0] + a) >>> 0; this.h[1] = (this.h[1] + b) >>> 0;
    this.h[2] = (this.h[2] + c) >>> 0; this.h[3] = (this.h[3] + d) >>> 0;
    this.h[4] = (this.h[4] + e) >>> 0; this.h[5] = (this.h[5] + f) >>> 0;
    this.h[6] = (this.h[6] + g) >>> 0; this.h[7] = (this.h[7] + h) >>> 0;
  }
}

export async function streamingFileSha256(file) {
  const hasher = new StreamingSHA256();
  let offset = 0;
  while (offset < file.size) {
    const end = Math.min(file.size, offset + CHUNK_SIZE);
    const slice = await file.slice(offset, end).arrayBuffer();
    hasher.update(slice);
    offset = end;
  }
  return hasher.digestHex();
}

export function sanitizeFilename(name) {
  const base = String(name ?? 'file').split(/[\\/]/).pop() || 'file';
  return base.replace(/[\x00-\x1f\x7f]/g, '_').slice(0, 180) || 'file';
}

export function encodeChunkFrame(transferId, offset, chunkBytes) {
  const idBytes = new TextEncoder().encode(transferId);
  if (idBytes.length !== 36) throw new Error('Invalid transferId length.');
  const frame = new Uint8Array(HEADER_BYTES + chunkBytes.byteLength);
  frame.set(idBytes, 0);
  const view = new DataView(frame.buffer);
  view.setBigUint64(36, BigInt(offset), false);
  frame.set(new Uint8Array(chunkBytes), HEADER_BYTES);
  return frame.buffer;
}

export function decodeChunkFrame(buffer) {
  const bytes = new Uint8Array(buffer);
  if (bytes.byteLength < HEADER_BYTES) throw new Error('Truncated file chunk.');
  const transferId = new TextDecoder().decode(bytes.subarray(0, 36));
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const offset = Number(view.getBigUint64(36, false));
  const payload = bytes.subarray(HEADER_BYTES);
  return { transferId, offset, payload };
}

/**
 * Manages encrypted WebRTC DataChannel chat, clipboard sync, and resumable,
 * integrity-checked, bounded-memory file transfers.
 */
export class DataTransferManager {
  constructor({ onChat, onClipboard, onTransferUpdate, onFileReady, onError, diskSink = null }) {
    this.onChat = onChat ?? (() => {});
    this.onClipboard = onClipboard ?? (() => {});
    this.onTransferUpdate = onTransferUpdate ?? (() => {});
    this.onFileReady = onFileReady ?? (() => {});
    this.onError = onError ?? (() => {});
    this.diskSink = diskSink;

    this.dc = null;
    this.outgoing = new Map();
    this.incoming = new Map();
    this.lastClipboardHash = '';
  }

  attachChannel(dc) {
    this.dc = dc;
    dc.binaryType = 'arraybuffer';
    if ('bufferedAmountLowThreshold' in dc) {
      dc.bufferedAmountLowThreshold = LOW_WATER_MARK;
    }

    dc.onopen = () => {
      for (const item of this.outgoing.values()) {
        if (item.status === 'paused' || item.status === 'interrupted') {
          this.sendOffer(item);
        }
      }
    };

    dc.onclose = () => {
      for (const item of this.outgoing.values()) {
        if (item.status === 'sending' || item.status === 'offering') {
          item.status = 'interrupted';
          this.onTransferUpdate(this.publicState(item, 'outgoing'));
        }
      }
      for (const item of this.incoming.values()) {
        if (item.status === 'receiving') {
          item.status = 'interrupted';
          this.onTransferUpdate(this.publicState(item, 'incoming'));
        }
      }
    };

    dc.onmessage = async event => {
      try {
        if (typeof event.data === 'string') {
          await this.handleControl(JSON.parse(event.data));
        } else {
          await this.handleChunk(event.data);
        }
      } catch (err) {
        this.onError(err.message ?? String(err));
      }
    };
  }

  detach() {
    this.dc = null;
  }

  sendChat(text) {
    const clean = String(text ?? '').trim();
    if (!clean || clean.length > 4096) throw new Error('Chat message must be 1–4096 characters.');
    if (!this.dc || this.dc.readyState !== 'open') throw new Error('Data channel is not open.');
    const msg = { kind: 'chat', id: globalThis.crypto.randomUUID(), text: clean, sentAt: Date.now() };
    this.dc.send(JSON.stringify(msg));
    this.onChat({ ...msg, direction: 'outgoing' });
    return msg.id;
  }

  sendClipboard(text) {
    if (typeof text !== 'string' || !text.length || text.length > 65536) return false;
    if (!this.dc || this.dc.readyState !== 'open') return false;
    const hash = new StreamingSHA256().update(new TextEncoder().encode(text)).digestHex();
    if (hash === this.lastClipboardHash) return false;
    this.lastClipboardHash = hash;
    this.dc.send(JSON.stringify({ kind: 'clipboard.sync', text, sha256: hash, sentAt: Date.now() }));
    return true;
  }

  async offerFile(file) {
    if (!this.dc || this.dc.readyState !== 'open') throw new Error('Data channel is not open.');
    const sha256 = await streamingFileSha256(file);
    const id = globalThis.crypto.randomUUID();
    const item = {
      id,
      file,
      name: sanitizeFilename(file.name),
      size: file.size,
      sha256,
      offset: 0,
      status: 'offering'
    };
    this.outgoing.set(id, item);
    this.sendOffer(item);
    this.onTransferUpdate(this.publicState(item, 'outgoing'));
    return id;
  }

  cancelTransfer(transferId) {
    const out = this.outgoing.get(transferId);
    if (out) {
      out.status = 'cancelled';
      this.onTransferUpdate(this.publicState(out, 'outgoing'));
    }
    const inc = this.incoming.get(transferId);
    if (inc) {
      inc.status = 'cancelled';
      inc.chunks = [];
      this.diskSink?.cancel?.(transferId).catch?.(() => {});
      this.onTransferUpdate(this.publicState(inc, 'incoming'));
    }
    if (this.dc?.readyState === 'open') {
      this.dc.send(JSON.stringify({ kind: 'file.cancel', transferId }));
    }
  }

  sendOffer(item) {
    if (!this.dc || this.dc.readyState !== 'open') return;
    item.status = 'offering';
    this.dc.send(JSON.stringify({
      kind: 'file.offer',
      transferId: item.id,
      name: item.name,
      size: item.size,
      sha256: item.sha256,
      chunkSize: CHUNK_SIZE
    }));
  }

  async handleControl(msg) {
    if (!msg || typeof msg !== 'object') return;
    switch (msg.kind) {
      case 'chat':
        this.onChat({ kind: 'chat', id: msg.id, text: String(msg.text ?? '').slice(0, 4096), sentAt: msg.sentAt, direction: 'incoming' });
        if (this.dc?.readyState === 'open' && msg.id) {
          this.dc.send(JSON.stringify({ kind: 'chat.ack', id: msg.id }));
        }
        break;

      case 'clipboard.sync': {
        const text = typeof msg.text === 'string' ? msg.text.slice(0, 65536) : '';
        if (!text) return;
        const hash = new StreamingSHA256().update(new TextEncoder().encode(text)).digestHex();
        if (hash === this.lastClipboardHash) return;
        this.lastClipboardHash = hash;
        this.onClipboard(text);
        break;
      }

      case 'file.offer': {
        const id = String(msg.transferId ?? '');
        if (id.length !== 36) return;
        let existing = this.incoming.get(id);
        if (!existing || existing.sha256 !== msg.sha256) {
          const name = sanitizeFilename(msg.name);
          const size = Number(msg.size) || 0;
          const sha256 = String(msg.sha256 ?? '');
          let resumedBytes = 0;
          if (this.diskSink) {
            resumedBytes = await this.diskSink.open(id, name, size, sha256);
          }
          existing = {
            id,
            name,
            size,
            sha256,
            received: resumedBytes,
            hasher: new StreamingSHA256(),
            chunks: this.diskSink ? null : [],
            status: 'receiving'
          };
          this.incoming.set(id, existing);
        } else {
          existing.status = 'receiving';
        }
        this.onTransferUpdate(this.publicState(existing, 'incoming'));
        this.dc?.send(JSON.stringify({
          kind: 'file.accept',
          transferId: id,
          offset: existing.received
        }));
        break;
      }

      case 'file.accept': {
        const item = this.outgoing.get(msg.transferId);
        if (!item) return;
        item.offset = Math.max(0, Math.min(item.size, Number(msg.offset) || 0));
        item.status = 'sending';
        this.onTransferUpdate(this.publicState(item, 'outgoing'));
        await this.pumpFile(item);
        break;
      }

      case 'file.reject': {
        const item = this.outgoing.get(msg.transferId);
        if (!item) return;
        item.status = 'rejected';
        this.onTransferUpdate(this.publicState(item, 'outgoing'));
        break;
      }

      case 'file.complete': {
        const item = this.incoming.get(msg.transferId);
        if (!item) return;
        let ok = false;
        let finalPath = null;
        let bytes = null;
        if (this.diskSink) {
          const res = await this.diskSink.finalize(item.id, item.sha256);
          ok = Boolean(res?.ok) && item.received === item.size;
          finalPath = res?.path ?? null;
        } else {
          const actualHash = item.hasher.digestHex();
          ok = actualHash === item.sha256 && item.received === item.size;
          if (ok && item.chunks) {
            bytes = new Uint8Array(item.received);
            let pos = 0;
            for (const c of item.chunks) { bytes.set(c, pos); pos += c.byteLength; }
          }
          item.chunks = [];
        }
        item.status = ok ? 'completed' : 'corrupted';
        this.onTransferUpdate(this.publicState(item, 'incoming'));
        this.dc?.send(JSON.stringify({
          kind: 'file.verified',
          transferId: item.id,
          ok,
          error: ok ? undefined : 'SHA-256 integrity check failed.'
        }));
        if (ok) {
          this.onFileReady({
            transferId: item.id,
            name: item.name,
            size: item.size,
            sha256: item.sha256,
            path: finalPath,
            bytes
          });
        } else {
          this.onError(`File integrity check failed for ${item.name}.`);
        }
        break;
      }

      case 'file.verified': {
        const item = this.outgoing.get(msg.transferId);
        if (!item) return;
        item.status = msg.ok ? 'completed' : 'failed';
        this.onTransferUpdate(this.publicState(item, 'outgoing'));
        if (!msg.ok) this.onError(msg.error || 'Peer reported integrity failure.');
        break;
      }

      case 'file.cancel': {
        const out = this.outgoing.get(msg.transferId);
        if (out) { out.status = 'cancelled'; this.onTransferUpdate(this.publicState(out, 'outgoing')); }
        const inc = this.incoming.get(msg.transferId);
        if (inc) {
          inc.status = 'cancelled';
          inc.chunks = [];
          this.diskSink?.cancel?.(msg.transferId).catch?.(() => {});
          this.onTransferUpdate(this.publicState(inc, 'incoming'));
        }
        break;
      }
    }
  }

  async handleChunk(buffer) {
    const { transferId, offset, payload } = decodeChunkFrame(buffer);
    const item = this.incoming.get(transferId);
    if (!item || item.status !== 'receiving') return;
    if (offset !== item.received) return;
    if (item.received + payload.byteLength > item.size) {
      item.status = 'corrupted';
      item.chunks = [];
      this.diskSink?.cancel?.(transferId).catch?.(() => {});
      this.onTransferUpdate(this.publicState(item, 'incoming'));
      throw new Error('Incoming file exceeded declared size.');
    }
    if (this.diskSink) {
      await this.diskSink.write(transferId, payload);
    } else {
      item.hasher.update(payload);
      item.chunks.push(new Uint8Array(payload));
    }
    item.received += payload.byteLength;
    this.onTransferUpdate(this.publicState(item, 'incoming'));
  }

  async pumpFile(item) {
    while (item.status === 'sending' && item.offset < item.size) {
      if (!this.dc || this.dc.readyState !== 'open') {
        item.status = 'interrupted';
        this.onTransferUpdate(this.publicState(item, 'outgoing'));
        return;
      }
      if (this.dc.bufferedAmount > HIGH_WATER_MARK) {
        await new Promise(resolve => {
          const onLow = () => {
            this.dc?.removeEventListener?.('bufferedamountlow', onLow);
            resolve();
          };
          if (this.dc?.addEventListener) {
            this.dc.addEventListener('bufferedamountlow', onLow, { once: true });
          }
          setTimeout(onLow, 50);
        });
        continue;
      }
      const end = Math.min(item.size, item.offset + CHUNK_SIZE);
      const slice = await item.file.slice(item.offset, end).arrayBuffer();
      if (!this.dc || this.dc.readyState !== 'open' || item.status !== 'sending') {
        item.status = 'interrupted';
        this.onTransferUpdate(this.publicState(item, 'outgoing'));
        return;
      }
      this.dc.send(encodeChunkFrame(item.id, item.offset, slice));
      item.offset = end;
      this.onTransferUpdate(this.publicState(item, 'outgoing'));
    }

    if (item.status === 'sending' && item.offset >= item.size && this.dc?.readyState === 'open') {
      item.status = 'verifying';
      this.onTransferUpdate(this.publicState(item, 'outgoing'));
      this.dc.send(JSON.stringify({
        kind: 'file.complete',
        transferId: item.id,
        sha256: item.sha256
      }));
    }
  }

  publicState(item, direction) {
    const done = direction === 'outgoing' ? item.offset : item.received;
    return {
      id: item.id,
      direction,
      name: item.name,
      size: item.size,
      done,
      percent: item.size > 0 ? Math.round((done / item.size) * 100) : 100,
      status: item.status
    };
  }
}
