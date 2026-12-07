import dgram from 'node:dgram';
import { createHash, createHmac, randomBytes } from 'node:crypto';

const MAGIC = 0x2112a442;

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (c ^ 0xffffffff) >>> 0;
}

function xorAddrAttr(type, port, ip = '127.0.0.1') {
  const b = Buffer.alloc(12);
  b.writeUInt16BE(type, 0);
  b.writeUInt16BE(8, 2);
  b.writeUInt8(0, 4);
  b.writeUInt8(1, 5); // IPv4
  b.writeUInt16BE(port ^ (MAGIC >>> 16), 6);
  const octets = ip.split('.').map(Number);
  const ipInt = ((octets[0] << 24) | (octets[1] << 16) | (octets[2] << 8) | octets[3]) >>> 0;
  b.writeUInt32BE((ipInt ^ MAGIC) >>> 0, 8);
  return b;
}

function decodeXorAddr(val) {
  const port = val.readUInt16BE(2) ^ (MAGIC >>> 16);
  const ipInt = (val.readUInt32BE(4) ^ MAGIC) >>> 0;
  const ip = [(ipInt >>> 24) & 255, (ipInt >>> 16) & 255, (ipInt >>> 8) & 255, ipInt & 255].join('.');
  return { ip, port };
}

function strAttr(type, str) {
  const data = Buffer.from(str, 'utf8');
  const pad = (4 - (data.length % 4)) % 4;
  const b = Buffer.alloc(4 + data.length + pad);
  b.writeUInt16BE(type, 0);
  b.writeUInt16BE(data.length, 2);
  data.copy(b, 4);
  return b;
}

function u32Attr(type, val) {
  const b = Buffer.alloc(8);
  b.writeUInt16BE(type, 0);
  b.writeUInt16BE(4, 2);
  b.writeUInt32BE(val >>> 0, 4);
  return b;
}

function buildStun(type, txId, attrs, integrityKey = null) {
  const body = Buffer.concat(attrs);
  let header = Buffer.alloc(20);
  header.writeUInt16BE(type, 0);
  header.writeUInt16BE(body.length, 2);
  header.writeUInt32BE(MAGIC, 4);
  txId.copy(header, 8);
  let msg = Buffer.concat([header, body]);

  if (integrityKey) {
    msg.writeUInt16BE(msg.length - 20 + 24, 2);
    const mac = createHmac('sha1', integrityKey).update(msg).digest();
    const mi = Buffer.alloc(24);
    mi.writeUInt16BE(0x0008, 0);
    mi.writeUInt16BE(20, 2);
    mac.copy(mi, 4);
    msg = Buffer.concat([msg, mi]);
  }

  // Always append FINGERPRINT (0x8028)
  msg.writeUInt16BE(msg.length - 20 + 8, 2);
  const fp = (crc32(msg) ^ 0x5354554e) >>> 0;
  const fpBuf = Buffer.alloc(8);
  fpBuf.writeUInt16BE(0x8028, 0);
  fpBuf.writeUInt16BE(4, 2);
  fpBuf.writeUInt32BE(fp, 4);
  return Buffer.concat([msg, fpBuf]);
}

function parseAttrs(buf, msgLen) {
  const attrs = new Map();
  let off = 20;
  const end = 20 + msgLen;
  while (off + 4 <= end) {
    const t = buf.readUInt16BE(off);
    const l = buf.readUInt16BE(off + 2);
    const v = buf.subarray(off + 4, off + 4 + l);
    attrs.set(t, v);
    off += 4 + l + ((4 - (l % 4)) % 4);
  }
  return attrs;
}

/**
 * Minimal RFC 5389/5766 UDP TURN test server verifying coturn `use-auth-secret`
 * time-limited HMAC-SHA1 credentials on loopback. For automated tests only.
 */
export async function createLoopbackTurnServer({ realm = 'turn.test.local', secret, debug = false }) {
  const sock = dgram.createSocket('udp4');
  const nonce = randomBytes(12).toString('hex');
  const allocations = new Map(); // clientKey -> { relaySock, relayPort, peerPerms: Set, channels: Map, clientAddr, clientPort }
  const byRelayPort = new Map();

  function verifyAuth(attrs, rawPacket) {
    const userBuf = attrs.get(0x0006); // USERNAME
    const miBuf = attrs.get(0x0008);   // MESSAGE-INTEGRITY
    if (!userBuf || !miBuf || miBuf.length !== 20) return null;
    const username = userBuf.toString('utf8');
    const [expStr] = username.split(':');
    const exp = Number(expStr);
    if (!Number.isFinite(exp) || exp < Math.floor(Date.now() / 1000)) return null;

    const password = createHmac('sha1', secret).update(username).digest('base64');
    const key = createHash('md5').update(`${username}:${realm}:${password}`).digest();

    // Locate MESSAGE-INTEGRITY offset in rawPacket to validate HMAC-SHA1
    let off = 20;
    const totalEnd = 20 + rawPacket.readUInt16BE(2);
    while (off + 4 <= totalEnd) {
      const t = rawPacket.readUInt16BE(off);
      const l = rawPacket.readUInt16BE(off + 2);
      if (t === 0x0008) {
        const clone = Buffer.from(rawPacket.subarray(0, off));
        clone.writeUInt16BE(off - 20 + 24, 2);
        const expected = createHmac('sha1', key).update(clone).digest();
        return expected.equals(miBuf) ? key : null;
      }
      off += 4 + l + ((4 - (l % 4)) % 4);
    }
    return null;
  }

  function send401(type, txId, rinfo) {
    const errVal = Buffer.alloc(16);
    errVal.writeUInt8(4, 2); // class 4
    errVal.writeUInt8(1, 3); // 401
    Buffer.from('Unauthorized').copy(errVal, 4);
    const errAttr = Buffer.concat([Buffer.from([0x00, 0x09, 0x00, errVal.length]), errVal]);
    const msg = buildStun(type | 0x0110, txId, [errAttr, strAttr(0x0014, realm), strAttr(0x0015, nonce)]);
    sock.send(msg, rinfo.port, rinfo.address);
  }

  sock.on('message', async (packet, rinfo) => {
    // ChannelData packet (RFC 5766 §11.4): first 2 bits == 0b01 (0x4000..0x7FFF)
    if (packet.length >= 4 && (packet[0] & 0xc0) === 0x40) {
      const chNum = packet.readUInt16BE(0);
      const len = packet.readUInt16BE(2);
      const alloc = allocations.get(`${rinfo.address}:${rinfo.port}`);
      const target = alloc?.channels.get(chNum);
      if (alloc && target && packet.length >= 4 + len) {
        if (debug) console.error('TURN CHDATA', '0x' + chNum.toString(16), 'len', len, '->', target.port);
        alloc.relaySock.send(packet.subarray(4, 4 + len), target.port, target.ip);
      }
      return;
    }

    if (packet.length < 20 || packet.readUInt32BE(4) !== MAGIC) return;
    const type = packet.readUInt16BE(0);
    if (debug) console.error('TURN RX', '0x' + type.toString(16), 'from', rinfo.port, 'len', packet.length);
    const msgLen = packet.readUInt16BE(2);
    const txId = packet.subarray(8, 20);
    const attrs = parseAttrs(packet, msgLen);
    const clientKey = `${rinfo.address}:${rinfo.port}`;

    // STUN Binding Request
    if (type === 0x0001) {
      const resp = buildStun(0x0101, txId, [xorAddrAttr(0x0020, rinfo.port, rinfo.address)]);
      sock.send(resp, rinfo.port, rinfo.address);
      return;
    }

    // TURN Send Indication (0x0016)
    if (type === 0x0016) {
      const alloc = allocations.get(clientKey);
      const xorPeer = attrs.get(0x0012);
      const dataAttr = attrs.get(0x0013);
      if (alloc && xorPeer && dataAttr) {
        const peer = decodeXorAddr(xorPeer);
        alloc.relaySock.send(dataAttr, peer.port, peer.ip);
      }
      return;
    }

    const authKey = verifyAuth(attrs, packet);
    if (!authKey) {
      send401(type, txId, rinfo);
      return;
    }

    if (type === 0x0003) { // Allocate
      let alloc = allocations.get(clientKey);
      if (!alloc) {
        const relaySock = dgram.createSocket('udp4');
        await new Promise(res => relaySock.bind(0, '127.0.0.1', res));
        const relayPort = relaySock.address().port;
        alloc = {
          relaySock,
          relayPort,
          clientAddr: rinfo.address,
          clientPort: rinfo.port,
          channels: new Map(),
          reverseChannels: new Map()
        };
        allocations.set(clientKey, alloc);
        byRelayPort.set(relayPort, alloc);

        relaySock.on('message', (data, peerInfo) => {
          const peerKey = `${peerInfo.address}:${peerInfo.port}`;
          const chNum = alloc.reverseChannels.get(peerKey);
          if (chNum !== undefined) {
            const hdr = Buffer.alloc(4);
            hdr.writeUInt16BE(chNum, 0);
            hdr.writeUInt16BE(data.length, 2);
            sock.send(Buffer.concat([hdr, data]), alloc.clientPort, alloc.clientAddr);
          } else {
            const dataPad = (4 - (data.length % 4)) % 4;
            const dAttr = Buffer.concat([Buffer.from([0x00, 0x13, (data.length >>> 8) & 255, data.length & 255]), data, Buffer.alloc(dataPad)]);
            const ind = buildStun(0x0017, randomBytes(12), [xorAddrAttr(0x0012, peerInfo.port, peerInfo.address), dAttr]);
            sock.send(ind, alloc.clientPort, alloc.clientAddr);
          }
        });
      }
      const resp = buildStun(0x0103, txId, [
        xorAddrAttr(0x0016, alloc.relayPort, '127.0.0.1'),
        xorAddrAttr(0x0020, rinfo.port, rinfo.address),
        u32Attr(0x000d, 600)
      ], authKey);
      sock.send(resp, rinfo.port, rinfo.address);
    } else if (type === 0x0004) { // Refresh
      const resp = buildStun(0x0104, txId, [u32Attr(0x000d, 600)], authKey);
      sock.send(resp, rinfo.port, rinfo.address);
    } else if (type === 0x0008) { // CreatePermission
      const resp = buildStun(0x0108, txId, [], authKey);
      sock.send(resp, rinfo.port, rinfo.address);
    } else if (type === 0x0009) { // ChannelBind
      const alloc = allocations.get(clientKey);
      const chBuf = attrs.get(0x000c);
      const xorPeer = attrs.get(0x0012);
      if (alloc && chBuf && xorPeer) {
        const chNum = chBuf.readUInt16BE(0);
        const peer = decodeXorAddr(xorPeer);
        alloc.channels.set(chNum, peer);
        alloc.reverseChannels.set(`${peer.ip}:${peer.port}`, chNum);
      }
      const resp = buildStun(0x0109, txId, [], authKey);
      sock.send(resp, rinfo.port, rinfo.address);
    }
  });

  await new Promise(resolve => sock.bind(0, '127.0.0.1', resolve));
  const { port } = sock.address();

  return {
    port,
    stunUrl: `stun:127.0.0.1:${port}`,
    turnUrl: `turn:127.0.0.1:${port}?transport=udp`,
    async close() {
      for (const alloc of allocations.values()) {
        try { alloc.relaySock.close(); } catch {}
      }
      allocations.clear();
      await new Promise(resolve => sock.close(resolve));
    }
  };
}
