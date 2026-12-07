# Deskany

Attended screen sharing between **macOS, Windows, and Linux**, through a self-hosted internet relay. The Mac app also retains nearby Mac-to-Mac mode.

Version 0.2.0 adds the relay, a shared encrypted frame protocol, native Mac Internet mode, and Electron Windows/Linux clients. This is screen viewing; remote keyboard/mouse input is not implemented.

## Coding-agent handoff

Read [AGENTS.md](AGENTS.md) for shared working instructions and [the project guide](docs/PROJECT-GUIDE.md) for the file map, architecture, commands, current status, and a copy-and-paste brief for other coding agents.

## Apps

The native Mac app is built locally. Windows/Linux source and packaging are included; their binary packages could not be completed in this environment because runtime downloads repeatedly timed out. The paths below are the outputs of a successful `npm run package:desktop` or CI build, not currently verified local artifacts.

- **macOS:** `dist/Deskany.app`, native SwiftUI app. Choose **Internet** for cross-platform sharing or **Nearby** for local Mac-to-Mac sharing.
- **Windows:** extract `dist/Deskany-win32-x64.zip` and run `deskany.exe` inside the extracted folder. Keep its runtime files together.
- **Linux:** extract `dist/Deskany-linux-x64.tar.gz` and run `./deskany` inside the extracted folder. X11 desktop capture and Wayland/PipeWire portal capture use Electron's OS integration. A working Chromium sandbox and desktop portal are required; a headless Linux shell is not a screen-sharing desktop.

These are development builds. Windows/Linux binaries need testing on those operating systems. Native Mac builds are ad-hoc signed; production distribution needs signing/notarization on Mac and code signing on Windows. The included native Mac binary is Apple Silicon; build it on Intel for an Intel app. Desktop packaging also supports `ARCH=arm64`.

## Connect over the internet

1. Deploy the relay using [the self-hosting guide](docs/SELF-HOSTING.md). It includes Docker Compose, Caddy automatic TLS, health checks, and the required DNS/firewall settings.
2. Enter the same `wss://your-relay-domain/relay` address and administrator-provided relay access key on both computers.
3. On the host, choose **Create invitation** and share the private 64-character invitation key through a trusted channel.
4. On the viewer, paste that key and choose **Request viewing**.
5. On the host, select a display and approve the viewer. Electron shows display selection with the request; the native Mac app exposes display selection while waiting.
6. Either computer can **End session**. Closing the app stops sharing. macOS also provides a menu bar stop action.

Hosts must grant their operating system's screen-capture permission. On macOS, enable Deskany under **System Settings → Privacy & Security → Screen & System Audio Recording** (not General → Sharing → Screen Sharing); if it already appears checked after rebuilding an ad-hoc `.app`, toggle it off and back on, then quit and reopen Deskany. On Linux Wayland, Deskany enables `WebRTCPipeWireCapturer` and opens the system screen picker once when you click **Approve**; ensure PipeWire and `xdg-desktop-portal` are installed. Device names are self-reported, so confirm the viewer's identity outside the app.

A public relay has **not** been deployed automatically: you selected preparation for self-hosting and have not supplied a server/domain. Different networks require that deployment. Local development uses `ws://127.0.0.1:8787/relay`, which works only for clients on the same computer.

## Build and develop

Requires Node 22.12+ (Node 24 recommended). Native macOS development additionally requires macOS 14+ and Xcode/Swift 6.2+.

```sh
npm ci
npm test
npm run relay
```

In another terminal, install the Electron runtime and launch the cross-platform app:

```sh
npm run runtime:install
npm run desktop
```

Build portable Windows/Linux distributions:

```sh
npm run package:desktop
```

The packager downloads pinned Electron runtimes and verifies them against checksums in the pinned `electron` npm package. Default targets are Windows x64 and Linux x64. Set `PLATFORMS=win32`, `PLATFORMS=linux`, or `PLATFORMS=darwin` to select one. Set `ARCH=arm64` for ARM builds. Building on each target OS is also configured in `.github/workflows/build.yml`.

Build and open the native Mac app:

```sh
swift test
./scripts/build-app.sh
open dist/Deskany.app
```

Run `npm ci` before Swift tests: the native interoperability test starts a real Node relay and JavaScript peer. Open `Package.swift` in Xcode to edit the native app. Use a bundled app for OS permission testing.

## Design and limits

Screen frames use AES-256-GCM end-to-end encryption. The invitation key stays in the clients; the relay receives a derived room ID and encrypted frames. A sequence number detects replay/reordering. WSS protects controls between clients and the server. The relay sees IPs, names, timing, lengths, and approval metadata; these controls are not end-to-end authenticated. This protocol has not received an independent security review.

Frames are JPEG, bounded to 1600 × 1200 and 4 MiB, targeting around six frames/second before network latency. One acknowledged frame at a time bounds queues. This is suited to assistance and viewing, not high-frame-rate video or gaming. The first relay is one process with in-memory rooms; restarts end sessions. Basic rate, connection, size, and timeout limits are included.

No AnyDesk client/ID/server compatibility, remote input, audio, clipboard synchronization, file transfer, recording, unattended access, account service, auto-update, or direct-peer internet fallback is included. Nearby mode is macOS-only; use Internet mode for Windows/Linux.

- [Relay protocol, encryption, limits, and trust boundary](docs/RELAY-PROTOCOL.md)
- [Self-hosting deployment steps](docs/SELF-HOSTING.md)
- [Validation results and remaining platform checks](docs/VALIDATION.md)
- [Original, limited AnyDesk artifact investigation](docs/INVESTIGATION.md)

API references: [Electron desktop capture](https://www.electronjs.org/docs/latest/api/desktop-capturer), [Electron session handlers](https://www.electronjs.org/docs/latest/api/session), [Electron Packager](https://electron.github.io/packager/main/interfaces/Options.html), and [ws](https://github.com/websockets/ws).
