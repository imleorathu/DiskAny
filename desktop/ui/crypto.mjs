// Shared by the desktop renderer and Node interoperability tests. No Node APIs.
const encoder = new TextEncoder();
export const AAD = encoder.encode('deskany-v1:frame');
export function validToken(token) { return /^[a-f0-9]{64}$/.test(token); }
export function newToken() {
  return Array.from(crypto.getRandomValues(new Uint8Array(32)), b => b.toString(16).padStart(2, '0')).join('');
}
export async function roomFor(token) {
  if (!validToken(token)) throw new Error('Use the complete 64-character invitation key.');
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(token))), b => b.toString(16).padStart(2, '0')).join('');
}
export async function frameKey(token) {
  if (!validToken(token)) throw new Error('Invalid invitation key.');
  const hash = await crypto.subtle.digest('SHA-256', encoder.encode(token + ':deskany-frame-v1'));
  return crypto.subtle.importKey('raw', hash, 'AES-GCM', false, ['encrypt', 'decrypt']);
}
export async function sealFrame(key, jpeg, sequence, nonce = crypto.getRandomValues(new Uint8Array(12))) {
  const plain = new Uint8Array(8 + jpeg.byteLength);
  new DataView(plain.buffer).setBigUint64(0, BigInt(sequence));
  plain.set(new Uint8Array(jpeg), 8);
  const encrypted = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce, additionalData: AAD }, key, plain);
  const packed = new Uint8Array(12 + encrypted.byteLength);
  packed.set(nonce); packed.set(new Uint8Array(encrypted), 12);
  return packed;
}
export async function openFrame(key, packed, expectedSequence) {
  const bytes = new Uint8Array(packed);
  if (bytes.length < 40 || bytes.length > 4 * 1024 * 1024 + 36) throw new Error('Invalid frame size.');
  const decrypted = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes.slice(0, 12), additionalData: AAD }, key, bytes.slice(12));
  if (new DataView(decrypted).getBigUint64(0) !== BigInt(expectedSequence)) throw new Error('Out-of-order or replayed frame.');
  return new Uint8Array(decrypted, 8);
}
export function relayURL(input) {
  const url = new URL(input);
  if (url.username || url.password || url.hash || url.search || url.pathname !== '/relay') throw new Error('Use a relay URL ending in /relay, without credentials or query parameters.');
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'wss:' && !(url.protocol === 'ws:' && loopback)) throw new Error('Internet relays require wss://. ws:// is allowed only on localhost.');
  return url.href;
}
export function jpegDimensions(bytes) {
  if (bytes.length < 4 || bytes.length > 4 * 1024 * 1024 || bytes[0] !== 255 || bytes[1] !== 216) throw new Error('Invalid JPEG frame.');
  let offset = 2;
  while (offset + 4 <= bytes.length) {
    if (bytes[offset++] !== 255) throw new Error('Invalid JPEG marker.');
    while (bytes[offset] === 255) offset++;
    const marker = bytes[offset++];
    if (marker === 217 || marker === 218) break;
    const size = bytes[offset] * 256 + bytes[offset + 1];
    if (size < 2 || offset + size > bytes.length) break;
    if ([192, 193, 194].includes(marker) && size >= 8) {
      const height = bytes[offset + 3] * 256 + bytes[offset + 4];
      const width = bytes[offset + 5] * 256 + bytes[offset + 6];
      if (width < 1 || height < 1 || width > 1600 || height > 1200) throw new Error('Frame dimensions exceed the limit.');
      return {width, height};
    }
    offset += size;
  }
  throw new Error('Unsupported JPEG frame.');
}
