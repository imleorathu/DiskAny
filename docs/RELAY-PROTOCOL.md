# Deskany relay protocol v1

## Scope and topology

The native Swift macOS client and the Electron Windows/Linux client use the same WebSocket protocol. Both initiate outbound connections to a self-hosted Node relay, so neither client needs an inbound port or router port forwarding. Caddy terminates public TLS and forwards `/relay` WebSockets to Node. The existing MultipeerConnectivity nearby-Mac mode remains separate.

A session supports one attended host and one viewer. Either platform can be the host or the viewer. Capture and viewing are implemented; keyboard/mouse input, file transfer, clipboard sync, sound, recording, and unattended access are outside v1.

## Invitation and encryption

1. The host generates 32 cryptographically random bytes, represented as 64 lowercase hex characters. This full string is the private invitation key. It changes whenever hosting starts again.
2. Room ID = lowercase hex SHA-256 of the UTF-8 invitation string. Only the room ID is sent in relay controls; the invitation key is never sent to the relay.
3. AES-256 key = SHA-256 of UTF-8 `invitation + ":deskany-frame-v1"`. Invitations already have 256 bits of entropy; this is domain-separated derivation from a random secret, not password hashing.
4. Frame plaintext = eight-byte big-endian sequence number (starting at 1), followed by JPEG data. Each frame uses a fresh random 12-byte nonce. AES-GCM additional authenticated data = UTF-8 `deskany-v1:frame`.
5. Binary WebSocket payload = nonce (12 bytes), ciphertext, authentication tag (16 bytes). This matches CryptoKit's AES.GCM combined representation and Web Crypto's appended tag representation.
6. The viewer rejects an invalid authentication tag or a sequence other than exactly the next expected number. The viewer also validates the JPEG dimensions before decoding. Maximum encoded image size is 4 MiB and dimensions are at most 1600 × 1200.

`fixtures/relay-crypto.json` is an artificial, public test vector. JavaScript and Swift independently verify it. No real invitation is stored in fixtures.

The relay cannot decrypt or forge screen frames without the invitation key. It does see room IDs, IP addresses, device names, timing, lengths, and approval controls. Control messages are protected by TLS to the relay; they are not end-to-end authenticated. A malicious relay can disconnect, deny, reorder, or replay traffic (replays fail frame sequence checks), forge approval/ack controls, or misrepresent peer names. Clients independently require a local approval action before starting screen capture; a relay-only approval cannot start capture. It cannot produce a decryptable screen frame or learn the encrypted screen merely from these capabilities. Anyone given the invitation can decrypt frames they obtain. Share it privately and confirm the viewer out of band. This protocol has not received an independent security review.

## Control sequence

All controls are UTF-8 JSON text frames. No invitation key is included. When the relay configures `RELAY_ACCESS_KEY`, both `host` and `join` registrations must include a matching `accessKey`. The public Compose deployment requires one. This administrator-issued key is separate from session encryption and is sent to the relay over WSS; clients keep it only in memory.

| Direction | Message | Result |
| --- | --- | --- |
| Host → relay | `{type:"host",version:1,room,name,accessKey?}` | Creates a room; relay replies `{type:"hosted",version:1}` |
| Viewer → relay | `{type:"join",version:1,room,name,accessKey?}` | Relay replies `{type:"waiting"}` and sends `{type:"request",requestId,name}` to host |
| Host → relay | `{type:"accept",requestId,allow:true}` | Matching pending request is approved; each client receives `{type:"connected",role,name}` |
| Host → relay | `{type:"accept",requestId,allow:false}` | Viewer gets `ended`; host can receive another request |
| Host → viewer via relay | Binary encrypted JPEG frame | Only allowed after approval, with no previous unacknowledged frame |
| Viewer → relay | `{type:"ack"}` | Relay forwards `{type:"ack"}` to host, permitting the next frame |
| Either → relay | `{type:"end"}` or WebSocket close | Relay sends `ended`, closes both sockets, deletes the room |

Native and Electron clients normally close the socket to end a session. Error responses use `{type:"error",message}` and close with code 1008. Normal end messages use `{type:"ended",message}` and close with code 1000. Pending viewer departure or timeout produces `{type:"cancelled"}` for the host and frees the pending slot. A connected viewer departure ends the whole session, making the invitation single-use for an approved stream.

## Resource and reliability limits

- 256 concurrent WebSocket connections, 128 rooms, 16 sockets per observed IP; new upgrades limited to 60 per IP per minute. Limit counters are bounded and expire.
- 10 seconds to register, 30 seconds for host approval, 15 seconds for a frame acknowledgement. Server ping/pong detects dead sockets.
- 2 KiB control messages, 40 controls per second, 4 MiB + 36 bytes per encrypted frame. Compression is disabled for WebSockets because JPEG and ciphertext do not benefit.
- At most one frame in flight per room; slow or disconnected viewers terminate the stream. A room may send at most 10 frames and 12 MiB within a one-second window. Clients target roughly six frames per second before capture/encoding/network latency.
- No room list, persistent room storage, screen recordings, or invitation logging. Restarting the relay ends all sessions. The default Caddy config does not enable access logs.
- Current relay rooms are in one process. Multiple replicas require sticky room routing or a shared session broker and forwarding layer. Capacity, distributed denial of service, and sustained load require further testing before running a large public service.

## API sources

Implementation references: [Electron desktopCapturer](https://www.electronjs.org/docs/latest/api/desktop-capturer), [Electron session permission and display handlers](https://www.electronjs.org/docs/latest/api/session), [Electron Packager](https://electron.github.io/packager/main/interfaces/Options.html), and [ws server and heartbeat examples](https://github.com/websockets/ws).
