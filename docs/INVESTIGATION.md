# Investigation ledger

Target selected by the user: AnyDesk. Found one installed artifact at `/Applications/AnyDesk.app` and a downloaded `anydesk.dmg`. The workspace initially contained no source files.

## Answered: installed target identity

REA `open_binary` resolved the app to `/Applications/AnyDesk.app/Contents/MacOS/AnyDesk`, Mach-O arm64, SHA-256 `a37578f106e8f44b783c5edddcc365b0280aefa6c7034c83eadde5c9a5b94fa4`.

REA `inspect_plist` Evidence ID: `ev_0c0aedb8822e961e8e95ce781eabc8aa54995baae191331e9b7cb31bfc8dc284`.

Observed metadata: bundle identifier `com.philandro.anydesk`, version `9.8.1`, macOS minimum `11.0.0`, executable `AnyDesk`. The plist declares AnyDesk URL schemes and document types for address links and session recordings, along with camera, microphone, and Apple Events usage descriptions. These declarations do not establish implementation details or successful runtime behavior.

## Unresolved: original protocol and capture implementation

A focused REA string search for `Screen Recording` attempted native-provider analysis. REA timed out waiting for Hopper bridge readiness, reporting that a loader or license dialog may be blocking it. No string results or decompilation evidence were returned. No native runtime behavior was observed.

A subsequent `close_binary` was attempted. REA reported `cleanup_incomplete`: Hopper document closure was not acknowledged, and the private runtime at `/tmp/rea-xKmHcf` was retained. No additional targets were opened and no unrelated Hopper processes were terminated. An operator may need to dismiss or close the REA-owned Hopper document before further native analysis.

## Implemented: independent reconstruction choices

The user selected a macOS app with remote screen sharing. Deskany uses Apple's public APIs: SwiftUI for the app, ScreenCaptureKit for selected-display capture, and MultipeerConnectivity for encrypted nearby transport. Pairing, explicit approval, JPEG framing, acknowledgements, and the visual design are implementation choices, not recovered AnyDesk behavior.

The inspection did not establish AnyDesk's codec, network protocol, authentication, relay design, remote input implementation, performance, or security properties. Deskany does not claim compatibility or feature parity with AnyDesk.
