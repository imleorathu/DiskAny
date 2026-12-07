import Foundation
import Testing
@testable import Deskany

@MainActor
@Test
func sessionPasswordAndTrustedStoreVerifyAndLockout() throws {
    let mgr = SessionPasswordManager()
    let info = mgr.generate(ttlSeconds: 120)
    #expect(info.password.count == 10)

    let nonce = String(repeating: "ab", count: 32)
    let proof = PBKDF2Helper.computeProofHex(password: info.password, saltHex: info.salt, nonce: nonce)
    #expect(mgr.verifyProof(fromDeviceId: "123456789", nonce: nonce, proofHex: proof).ok)

    for _ in 0..<5 {
        #expect(!mgr.verifyProof(fromDeviceId: "999888777", nonce: nonce, proofHex: String(repeating: "00", count: 32)).ok)
    }
    let locked = mgr.verifyProof(fromDeviceId: "999888777", nonce: nonce, proofHex: proof)
    #expect(!locked.ok)
    #expect(locked.reason?.contains("Too many") == true)
}

@MainActor
@Test
func swiftPBKDF2ProofMatchesElectronComputePasswordProof() throws {
    let password = "DeskanyTestPassword99"
    let salt = "0123456789abcdef0123456789abcdef"
    let nonce = "deadbeef".padding(toLength: 64, withPad: "a", startingAt: 0)
    let swiftProof = PBKDF2Helper.computeProofHex(password: password, saltHex: salt, nonce: nonce)

    let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
    let script = """
    import { createRequire } from 'node:module';
    const require = createRequire(import.meta.url);
    const { computePasswordProof } = require('./desktop/trusted.cjs');
    const jsProof = computePasswordProof(process.argv[1], process.argv[2], process.argv[3]);
    process.exit(jsProof === process.argv[4] ? 0 : 1);
    """
    let process = Process()
    process.currentDirectoryURL = root
    process.executableURL = URL(fileURLWithPath: "/usr/bin/env")
    process.arguments = ["node", "--input-type=module", "-e", script, password, salt, nonce, swiftProof]
    try process.run()
    process.waitUntilExit()
    #expect(process.terminationStatus == 0)
}

@MainActor
@Test
func unattendedStorePersistsTrustedKeyAndDisablesImmediately() throws {
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent("deskany-sec-\(UUID().uuidString)", isDirectory: true)
    defer { try? FileManager.default.removeItem(at: dir) }

    let host = DeviceIdentity()
    let peer = DeviceIdentity()

    let store = TrustedDevicesStore(directory: dir)
    store.setUnattended(enabled: true, allowControl: true, newPassword: "unattended-secret-123")
    store.trustDevice(deviceId: peer.deviceId, publicKey: peer.publicKeyBase64, name: "PeerMac")

    let sessionId = UUID().uuidString.lowercased()
    let nonce = PBKDF2Helper.randomHex(byteCount: 32)
    let sig = try peer.signUnattendedChallenge(sessionId: sessionId, targetDeviceId: host.deviceId, nonce: nonce)

    let reloaded = TrustedDevicesStore(directory: dir)
    #expect(reloaded.verifyTrustedSignature(
        deviceId: peer.deviceId,
        publicKeyBase64: peer.publicKeyBase64,
        hostDeviceId: host.deviceId,
        sessionId: sessionId,
        nonce: nonce,
        signatureBase64: sig
    ))

    reloaded.disableImmediately()
    #expect(!reloaded.verifyTrustedSignature(
        deviceId: peer.deviceId,
        publicKeyBase64: peer.publicKeyBase64,
        hostDeviceId: host.deviceId,
        sessionId: sessionId,
        nonce: nonce,
        signatureBase64: sig
    ))
    #expect(!reloaded.readAudit().isEmpty)
}

@MainActor
@Test
func macInputKeyCodeMappingsExist() {
    #expect(MacInputInjector.keyCode(for: "KeyA") == 0x00)
    #expect(MacInputInjector.keyCode(for: "Enter") == 0x24)
    #expect(MacInputInjector.keyCode(for: "MetaLeft") == 0x37)
    #expect(MacInputInjector.keyCode(for: "F12") == 0x6F)
}

@MainActor
@Test
func buildConfigLoadsAndFallsBackSafely() throws {
    let missing = BuildConfig.load(from: URL(fileURLWithPath: "/nonexistent/deskany-config.json"))
    #expect(!missing.isConfigured)
    #expect(!missing.hasBundledKey)

    let tmp = FileManager.default.temporaryDirectory.appendingPathComponent("deskany-cfg-\(UUID().uuidString).json")
    defer { try? FileManager.default.removeItem(at: tmp) }
    try Data(#"{"relayEndpoint":"wss://signal.example.com/relay","accessKey":"secret-val"}"#.utf8).write(to: tmp)

    let loaded = BuildConfig.load(from: tmp)
    #expect(loaded.isConfigured)
    #expect(loaded.hasBundledKey)
    #expect(loaded.relayEndpoint == "wss://signal.example.com/relay")
    #expect(loaded.accessKey == "secret-val")
}

@MainActor
@Test
func signalingModelTracksPermissionsAndPreservesPendingRequestWithoutDisplays() async {
    let model = SignalingV2Model()
    let screenPreflight = model.refreshPermissions()
    #expect(model.hasScreenRecordingPermission == screenPreflight)

    // Ensure pendingRequest is preserved if displays are empty/denied rather than silently dropped before user sees UI
    model.pendingRequest = PendingSessionRequest(
        id: "sess-test-1",
        fromDeviceId: "123456789",
        fromPublicKey: "",
        fromName: "UbuntuPeer",
        authMode: "interactive",
        requestedControl: false
    )
    model.displays = []
    if !screenPreflight {
        await model.approveRequest(allowControl: false, trustPeer: false)
        #expect(model.pendingRequest?.id == "sess-test-1")
        #expect(model.errorMessage?.contains("Screen Recording") == true)
    }
}
