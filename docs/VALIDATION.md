# Validation

Checked on 17 November 2026 with Node 24.21.0, Swift 6.4.2, and Xcode 27.2 on Apple Silicon.

## Passed

- `npm test`: 21 tests passed. They use real loopback WebSocket connections to the actual relay server.
- Host approval gates forwarding; a viewer cannot approve itself, a wrong room cannot join, and an old protocol or malformed control message is rejected.
- Declining frees the pending viewer slot; new requests work afterward. Host departure and viewer end delete the room. Pending approval and frame-ack timeouts behave as specified.
- Only one encrypted frame is allowed in flight; ciphertext forwards unchanged, and acknowledgements return to the host.
- A configured relay access key gates hosting and joining; missing/wrong keys are rejected before room registration.
- Room-capacity limits and the health endpoint work. Desktop file origins are accepted; unrelated web origins are rejected.
- JavaScript AES-GCM encryption/decryption matches the fixed interoperability vector. Wrong keys, tampering, replay/out-of-order sequence, and truncated ciphertext are rejected. Public non-TLS and credential-bearing relay URLs are rejected. JPEG dimensions are bounded before image decoding.
- `swift test`: nine tests passed, including the original nearby protocol/reset checks, relay endpoint validation, and independent CryptoKit verification of the JavaScript encryption vector in both directions.
- The Swift native `RelayModel` connected as a viewer to a real Node relay and JavaScript host, received/decrypted/decoded a generated JPEG, updated its viewer image and frame count, and acknowledged the frame back to the JavaScript host. This test uses a synthetic 16 × 16 image, not screen-capture permission or a physical remote desktop.
- Updated native Mac release app builds and passes code-signature and plist verification.
- Updated Mac Internet mode was launched and visually inspected: relay input, invitation/join controls, and Internet/Nearby navigation render correctly.
- JavaScript entry points pass syntax checks. Compose and CI workflow YAML parse successfully.

The original native 0.1 app was launched and visually inspected in the prior task. macOS capture permission was denied in that run. The new live Internet capture path has not been claimed verified from that earlier result.

## Environment limitations and remaining checks

- No public relay has been deployed. The user requested self-hosting preparation and supplied no server/domain. WSS through the supplied Caddy deployment, public DNS, certificate issuance, and cross-network firewalls still require deployment acceptance testing.
- Windows and Linux runtimes cannot be executed on this Mac; no cross-platform live capture session or Windows/Linux UI test is claimed. Windows/Linux binary packaging was attempted through GitHub and an alternate mirror. Transfers timed out or sustained only very low throughput; no complete runtime passed checksum verification, so no Windows/Linux binary archive is claimed. Source, a pinned lockfile, a packaging command, and target-OS CI builds are included.
- Docker Compose is not available in this environment, so the Docker image/Compose stack was not built or run here. Local Node relay tests verify the server implementation; YAML syntax checking does not establish a working deployment.
- Full desktop capture still requires user-granted OS screen permission. Multiple displays, Wayland portal variations, Linux sandbox policies, sleep/wake, high-latency links, and sustained capacity need testing.
- No independent security audit, load test, release signing, notarization, or Windows signing has been performed.

## Three-platform acceptance checklist

1. Deploy the relay to a real TLS hostname following `SELF-HOSTING.md`; verify `/healthz`.
2. On each OS, launch its app and enter the same `wss://…/relay` endpoint. Confirm the application reports useful errors for invalid URLs, unreachable servers, and invalid keys.
3. Verify all six directed combinations: Mac → Windows, Mac → Linux, Windows → Mac, Windows → Linux, Linux → Mac, Linux → Windows.
4. For each combination, verify that no frames appear before approval; a decline does not capture a screen; an approved selected display and cursor update correctly; either participant can stop; and closing the host immediately stops capture.
5. Confirm display selection works on multiple monitors and through the Wayland portal. Exercise denied screen permission and recovery.
6. Confirm network loss ends the session, a slow viewer cannot accumulate frames, and a relay restart invalidates the invitation/session.
7. Run the packaged Linux app with the OS's normal Chromium sandbox enabled; do not use a sandbox-disabling flag to bypass a distribution configuration issue.
