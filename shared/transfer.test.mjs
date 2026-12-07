import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DataTransferManager, StreamingSHA256, sanitizeFilename } from '../desktop/ui/transfer.mjs';

function createChannelPair({ dropAfterChunks = Infinity } = {}) {
  let sentChunks = 0;
  const a = {
    readyState: 'open',
    binaryType: 'arraybuffer',
    bufferedAmount: 0,
    bufferedAmountLowThreshold: 0,
    send(data) {
      if (typeof data !== 'string') {
        sentChunks++;
        if (sentChunks > dropAfterChunks) {
          a.readyState = 'closed';
          b.readyState = 'closed';
          a.onclose?.();
          b.onclose?.();
          return;
        }
      }
      queueMicrotask(() => b.onmessage?.({ data }));
    }
  };
  const b = {
    readyState: 'open',
    binaryType: 'arraybuffer',
    bufferedAmount: 0,
    bufferedAmountLowThreshold: 0,
    send(data) {
      queueMicrotask(() => a.onmessage?.({ data }));
    }
  };
  return { a, b };
}

test('DataTransferManager delivers chat and SHA-256 verified chunked files', async () => {
  const chats = [];
  const receivedFiles = [];
  const sender = new DataTransferManager({});
  const receiver = new DataTransferManager({
    onChat: m => chats.push(m),
    onFileReady: f => receivedFiles.push(f)
  });

  const { a, b } = createChannelPair();
  sender.attachChannel(a);
  receiver.attachChannel(b);

  sender.sendChat('Hello over encrypted DataChannel');
  await new Promise(r => setTimeout(r, 20));
  assert.equal(chats.length, 1);
  assert.equal(chats[0].text, 'Hello over encrypted DataChannel');

  // 150 KiB payload -> multiple 64 KiB chunks
  const payload = new Uint8Array(150 * 1024);
  for (let i = 0; i < payload.length; i++) payload[i] = i & 0xff;
  const fakeFile = new Blob([payload]);
  fakeFile.name = '../evil/report.bin';

  await sender.offerFile(fakeFile);
  await new Promise(r => setTimeout(r, 50));

  assert.equal(receivedFiles.length, 1);
  assert.equal(receivedFiles[0].name, 'report.bin');
  assert.equal(receivedFiles[0].size, payload.length);
  assert.deepEqual(receivedFiles[0].bytes, payload);
});

test('DataTransferManager resumes interrupted file transfer from partial offset', async () => {
  const receivedFiles = [];
  const updates = [];
  const sender = new DataTransferManager({ onTransferUpdate: u => updates.push(u) });
  const receiver = new DataTransferManager({ onFileReady: f => receivedFiles.push(f) });

  // Drop after 1 chunk (64 KiB of 160 KiB)
  const firstPair = createChannelPair({ dropAfterChunks: 1 });
  sender.attachChannel(firstPair.a);
  receiver.attachChannel(firstPair.b);

  const payload = new Uint8Array(160 * 1024);
  for (let i = 0; i < payload.length; i++) payload[i] = (i * 7) & 0xff;
  const fakeFile = new Blob([payload]);
  fakeFile.name = 'resume-test.dat';

  await sender.offerFile(fakeFile);
  await new Promise(r => setTimeout(r, 40));
  assert.equal(receivedFiles.length, 0);
  assert.ok(updates.some(u => u.status === 'interrupted'));

  // Reconnect with a healthy DataChannel pair -> automatic resume from 64 KiB offset
  const secondPair = createChannelPair();
  sender.attachChannel(secondPair.a);
  receiver.attachChannel(secondPair.b);
  secondPair.a.onopen();
  secondPair.b.onopen();

  await new Promise(r => setTimeout(r, 60));
  assert.equal(receivedFiles.length, 1);
  assert.deepEqual(receivedFiles[0].bytes, payload);
});

test('sanitizeFilename strips directory traversal and control characters', () => {
  assert.equal(sanitizeFilename('../../etc/passwd\n'), 'passwd_');
});

test('StreamingSHA256 matches Node crypto across arbitrary chunk boundaries', () => {
  const data = new Uint8Array(130_005);
  for (let i = 0; i < data.length; i++) data[i] = (i * 31) & 0xff;

  const hasher = new StreamingSHA256();
  hasher.update(data.subarray(0, 17));
  hasher.update(data.subarray(17, 65_553));
  hasher.update(data.subarray(65_553));
  const expected = createHash('sha256').update(data).digest('hex');
  assert.equal(hasher.digestHex(), expected);
});

test('DataTransferManager syncs clipboard with loop prevention and supports cancellation', async () => {
  const receivedClipA = [];
  const receivedClipB = [];
  const updates = [];
  const peerA = new DataTransferManager({ onClipboard: t => receivedClipA.push(t), onTransferUpdate: u => updates.push(u) });
  const peerB = new DataTransferManager({ onClipboard: t => receivedClipB.push(t), onTransferUpdate: u => updates.push(u) });

  const { a, b } = createChannelPair();
  peerA.attachChannel(a);
  peerB.attachChannel(b);

  assert.equal(peerA.sendClipboard('https://deskany.local'), true);
  assert.equal(peerA.sendClipboard('https://deskany.local'), false); // deduplicated
  await new Promise(r => setTimeout(r, 20));
  assert.deepEqual(receivedClipB, ['https://deskany.local']);
  // Echoing back the same clipboard text should be suppressed by hash
  assert.equal(peerB.sendClipboard('https://deskany.local'), false);

  const file = new Blob([new Uint8Array(100_000)]);
  file.name = 'cancel-me.bin';
  const id = await peerA.offerFile(file);
  peerA.cancelTransfer(id);
  await new Promise(r => setTimeout(r, 20));
  assert.ok(updates.some(u => u.id === id && u.status === 'cancelled'));
});
