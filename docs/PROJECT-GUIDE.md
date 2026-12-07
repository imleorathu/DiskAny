# Deskany project and coding-agent handoff

Deskany is an early remote screen-viewing application. Its product direction is cross-platform, attended screen sharing through a server the owner can self-host. The current implementation is version 0.2.0.

Read [AGENTS.md](../AGENTS.md) for working instructions. This guide explains the structure and how the pieces fit together; [README.md](../README.md) is the user/developer quick start.

## Current state

| Capability | Status |
| --- | --- |
| Native macOS application | Implemented, built locally, UI inspected |
| Nearby Mac-to-Mac sharing | Implemented using MultipeerConnectivity; full live capture acceptance remains pending |
| Internet mode in native Mac app | Implemented; native viewer tested against a real local relay and JavaScript host using a synthetic JPEG |
| Windows/Linux client | Electron source implemented with host and viewer roles; OS execution remains unverified |
| Windows/Linux executable archives | Not produced successfully here; Electron runtime downloads timed out |
| Self-hosted relay | Implemented and tested locally; deployment files provided |
| Public internet deployment | Not deployed; no server/domain supplied |
| Docker Compose deployment | YAML checked; stack not run here because Compose is unavailable |
| Automated verification | Recorded baseline: 21 JavaScript tests and nine Swift tests passed on 17 November 2026 |
| Release distribution | Development Mac signature only; production signing/notarization remains pending |

The application does not connect to AnyDesk IDs or servers. The original AnyDesk artifact inspection established limited metadata; it did not recover its network protocol. See [the investigation ledger](INVESTIGATION.md).

## Project structure

```text
project root/
├── AGENTS.md                       Shared instructions for coding agents
├── README.md                       Setup, supported behavior, current limitations
├── Package.swift                   Native Swift executable and test targets
├── package.json                    Relay/desktop dependencies and npm commands
├── package-lock.json               Pinned JavaScript dependency tree
├── Sources/Deskany/
│   ├── DeskanyApp.swift             App entry, menu bar, quit/disconnect cleanup
│   ├── ContentView.swift            Navigation, nearby UI, Internet view integration
│   ├── SessionModel.swift           Nearby Mac discovery, pairing, approval, capture
│   ├── Protocol.swift               Nearby constants, pairing checks, JPEG validation
│   ├── InternetView.swift           Relay settings, invitation/join, approval, viewer
│   ├── RelayModel.swift             Native WebSocket session, encrypted capture/viewing
│   └── RelayCrypto.swift            Native invitation/key derivation and AES-GCM
├── Tests/DeskanyTests/
│   ├── ProtocolTests.swift          Nearby validation and cleanup checks
│   └── RelayTests.swift             Crypto compatibility and real relay viewer test
├── desktop/
│   ├── package.json                Packaged desktop-app metadata
│   ├── main.cjs                    Electron windows, permissions, capture/IPC bridge
│   ├── preload.cjs                 Narrow API exposed to the sandboxed renderer
│   └── ui/
│       ├── index.html              Desktop Internet-mode interface and CSP
│       ├── style.css               Desktop visual styling
│       ├── renderer.mjs            Session controls, host approval, capture/viewing
│       └── crypto.mjs              Canonical JavaScript encryption/validation helpers
├── shared/
│   ├── crypto.mjs                  Re-export of desktop/ui/crypto.mjs
│   └── crypto.test.mjs             JavaScript crypto, endpoint, JPEG tests
├── fixtures/
│   └── relay-crypto.json           Public artificial Swift/JavaScript test vector
├── relay/
│   ├── server.mjs                  HTTP health check and WebSocket relay service
│   ├── Dockerfile                  Node-based relay container
│   ├── Caddyfile                   TLS reverse proxy for relay and health endpoints
│   └── test/
│       ├── relay.test.mjs          Real-socket relay behavior/security-boundary tests
│       └── native-peer.mjs         Test-only JavaScript host used by Swift tests
├── scripts/
│   ├── build-app.sh                Native release app bundle and ad-hoc signing
│   ├── Info.plist                  Native Mac app metadata/permission descriptions
│   ├── package-desktop.mjs         Portable Electron distribution generation
│   └── start-desktop.mjs           Desktop runtime launcher
├── .github/workflows/build.yml     Windows/Linux packaging and native Mac CI jobs
├── compose.yaml                   Relay + Caddy self-hosting services
├── .env.example                   Hostname/access-key configuration template
├── .dockerignore                  Restricts Docker build context
├── .gitignore                     Generated outputs and real .env exclusion
├── docs/
│   ├── PROJECT-GUIDE.md            This project map and agent handoff
│   ├── RELAY-PROTOCOL.md           Wire format, encryption, limits, trust boundaries
│   ├── SELF-HOSTING.md             Public deployment procedure
│   ├── VALIDATION.md               Recorded checks and outstanding acceptance tests
│   └── INVESTIGATION.md            Original AnyDesk inspection evidence/limitations
└── dist/                          Generated distributions; not source of truth
```

`.build/`, `node_modules/`, and `.runtime-cache/` contain generated or downloaded files and are ignored. The current source directory's name includes a trailing apostrophe (`Deskany'`); quote absolute paths correctly in shell commands. Do not assume the parent directory is an isolated Git repository.

## Architecture and connection flow

There are two independent transports.

**Internet mode** uses the same protocol for Swift/macOS and Electron/Windows/Linux. Either client initiates an outbound WebSocket connection to the relay; clients do not expose listening ports. Public connections use WSS through Caddy. The host and viewer can be different operating systems.

```mermaid
flowchart LR
    H[Host: Swift or Electron] -->|Outbound WSS| C[Caddy: TLS]
    V[Viewer: Swift or Electron] -->|Outbound WSS| C
    C -->|WebSocket proxy| R[Node relay: rooms and routing]
```

A typical session proceeds as follows:

1. Both clients use the same relay address and, when configured, its administrator access key.
2. The host creates a fresh private invitation key and registers a derived room ID with the relay.
3. The viewer enters the full invitation key and requests that room.
4. The relay sends a pending request to the host. The host selects a display and explicitly approves viewing.
5. The host captures a bounded JPEG, encrypts it locally, and sends it through the relay. The viewer decrypts, validates, renders, and acknowledges it.
6. The next frame waits for the acknowledgement. Stopping, disconnecting, or timing out clears the session; the relay stores no recording or persistent room.

**Nearby mode** is native Mac-to-Mac only. `SessionModel.swift` handles discovery, a six-digit pairing code, explicit approval, required MultipeerConnectivity transport encryption, and an acknowledgement-driven frame loop. Its pairing code is unrelated to an Internet invitation key. MultipeerConnectivity is deprecated in the current SDK, although supported on the app's deployment baseline.

## Secrets and trust boundaries

| Value | Purpose | Who receives it |
| --- | --- | --- |
| Relay access key | Authorizes use of the self-hosted service | Relay and authorized clients; transmitted over WSS |
| Internet invitation key | Identifies a session to its participants and derives screen-frame encryption | Host and viewer; never sent to the relay |
| Derived room ID | Lets the relay route peers into the same room | Relay and clients |
| Nearby six-digit code | Gates local Mac invitation requests | Nearby participants and invitation handling |

Internet invitation keys contain 256 random bits, encoded as 64 lowercase hex characters. Frames use AES-256-GCM with authenticated sequence numbers. Swift uses CryptoKit; JavaScript uses Web Crypto. Their byte layout must remain identical, as verified by the shared fixture and integration tests.

Only frame contents are end-to-end encrypted. The relay sees IPs, names, timing, sizes, and control messages. It can interfere with sessions; it does not have the frame-decryption key. Device names are self-reported. Public TLS does not by itself authenticate the person behind a viewer name. The protocol has not been independently audited.

Read [the protocol document](RELAY-PROTOCOL.md) before changing encryption, controls, sizes, sequencing, or session state. It contains exact formulas and message shapes.

## Commands and environments

Run commands from this project's root. Use Node 24, or at least Node 22.12 for Electron tooling. Mac source requires macOS 14+ and Swift 6.2+/Xcode. Windows/Linux desktop packaging does not require Swift.

| Task | Command |
| --- | --- |
| Install pinned JS dependencies | `npm ci` |
| Relay and shared-JS tests | `npm test` |
| Start loopback relay | `npm run relay` |
| Install desktop runtime | `npm run runtime:install` |
| Launch desktop client | `npm run desktop` |
| Swift tests, after `npm ci` | `swift test` |
| Build native Mac bundle | `./scripts/build-app.sh` |
| Package Windows + Linux x64 | `npm run package:desktop` |
| Package one platform on POSIX shells | `PLATFORMS=win32 npm run package:desktop` or `PLATFORMS=linux npm run package:desktop` |
| Package ARM64 on POSIX shells | `ARCH=arm64 npm run package:desktop` |

For PowerShell, set variables with `$env:PLATFORMS = 'win32'` and `$env:ARCH = 'x64'` before running the packaging command.

Packaging can also target `darwin`. It verifies downloaded runtimes against checksums in the pinned Electron package. `ELECTRON_ZIP_DIR` selects an existing runtime ZIP directory; anyone providing local ZIPs must independently verify their provenance/checksums. The packager's download timeout is three minutes. Runtime acquisition was the local packaging blocker, so target-OS CI is an alternative to retrying the same slow environment.

The local relay binds to `127.0.0.1:8787`, exposing `/relay` and `/healthz`. Public deployment uses Docker Compose plus Caddy, requires a domain and relay access key, and exposes only TCP 80/443. See [SELF-HOSTING.md](SELF-HOSTING.md) rather than inventing a default public relay.

## How to assign work to agents

Give each agent a concrete task, an allowed file area, and acceptance criteria. These boundaries describe ownership when you choose to use multiple agents; they do not require parallel execution.

| Task area | Start here | Acceptance evidence |
| --- | --- | --- |
| Native Mac UI/session work | `Sources/Deskany/`, Swift tests | Relevant Swift tests, release build, UI/permission checks when needed |
| Windows/Linux capture and UX | `desktop/`, packaging scripts | Target-OS app launch, source selection, approval, stop/disconnect behavior |
| Relay lifecycle/reliability | `relay/server.mjs`, relay tests | Real-socket tests for authorization, lifecycle, bounds, timeouts |
| Cross-language protocol/crypto | Both client crypto files, fixture, protocol doc | Swift and JS tests plus relay interoperability; explicit version plan for breaking changes |
| Deployment | Compose, Caddyfile, Dockerfile, self-hosting guide | Actual container/TLS/health checks on a suitable server |
| Release engineering | `scripts/`, CI workflow | Produced artifacts, correct architecture, target-OS launch, signing status |

Changes to protocol or cryptography span both clients and the relay. Coordinate those shared files explicitly. Do not let separate agents silently implement different message formats or key derivation rules.

The most useful next milestones are successful Windows/Linux packages and live tests on those operating systems, all six directed OS-pair sharing combinations, public WSS deployment acceptance, and production signing. Remote control is a separate future feature with its own input protocol, permissions, and consent design; it is not a small relay configuration switch.

## Copy-and-paste brief for another coding agent

```text
You are working on Deskany, a cross-platform attended screen-sharing project.

First read AGENTS.md and docs/PROJECT-GUIDE.md in the project root. Then read the
source files relevant to your assigned task. For network/crypto work also read
docs/RELAY-PROTOCOL.md; for hosting read docs/SELF-HOSTING.md.

Architecture: native SwiftUI macOS client + Electron Windows/Linux client +
self-hosted Node WebSocket relay with Caddy TLS. Internet clients share protocol
v1 with AES-256-GCM encrypted JPEG frames, explicit host approval, and one frame
in flight. Native Mac Nearby mode is a separate MultipeerConnectivity transport.

Current limitations: view-only; no remote input/audio/file transfer/unattended
access. No public relay is deployed. Windows/Linux source exists, but executable
packaging was blocked by runtime downloads and target-OS capture is unverified.
The recorded baseline is 21 JavaScript tests and nine Swift tests, including a
real local relay exchange with a synthetic image. This is not proof that all
physical OS combinations have been tested.

Task: [DESCRIBE THE CHANGE]
Allowed file area: [LIST FILES OR DIRECTORIES]
Acceptance criteria: [STATE EXPECTED BEHAVIOR AND REQUIRED CHECKS]

Preserve security and wire compatibility. Do not log real keys, weaken TLS or
Electron sandboxing, or capture without host approval. Before Git writes verify
the repo root: this environment currently resolves Git to the user's home
outside the project. Report changed files, verification evidence, and remaining
limitations. Update docs when behavior or verification status changes.
```

Agents that automatically read `AGENTS.md` can use it as their entry point. For tools that do not, paste the brief above and explicitly attach or provide both files. Keep the repository documentation as the common reference instead of copying divergent project descriptions into separate agent configurations.
