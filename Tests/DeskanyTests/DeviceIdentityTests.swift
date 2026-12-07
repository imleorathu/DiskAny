import Foundation
import Testing
@testable import Deskany

@MainActor
@Test
func deviceIdentityPersistsAndFormatsCorrectly() throws {
    let tempDir = FileManager.default.temporaryDirectory.appendingPathComponent("deskany-id-\(UUID().uuidString)", isDirectory: true)
    defer { try? FileManager.default.removeItem(at: tempDir) }

    let first = DeviceIdentity.loadOrCreate(directory: tempDir)
    #expect(first.deviceId.count == 9)
    let allDigits = first.deviceId.allSatisfy(\.isNumber)
    #expect(allDigits)
    #expect(first.formattedId.count == 11)

    let second = DeviceIdentity.loadOrCreate(directory: tempDir)
    #expect(second.deviceId == first.deviceId)
    #expect(second.publicKeyBase64 == first.publicKeyBase64)

    let sig = try first.signChallenge(nonce: String(repeating: "ab", count: 32))
    #expect(!sig.isEmpty)
}

@MainActor
@Test
func deviceIdentityMatchesNodeAuthVerification() throws {
    let identity = DeviceIdentity()
    let nonce = String(repeating: "cd", count: 32)
    let sig = try identity.signChallenge(nonce: nonce)

    let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
    let script = """
    import { verifyRegistrationSignature } from './relay/auth.mjs';
    const ok = verifyRegistrationSignature({
      deviceId: process.argv[1],
      publicKeyBase64: process.argv[2],
      nonce: process.argv[3],
      signatureBase64: process.argv[4]
    });
    process.exit(ok ? 0 : 1);
    """
    let process = Process()
    process.currentDirectoryURL = root
    process.executableURL = URL(fileURLWithPath: "/usr/bin/env")
    process.arguments = ["node", "--input-type=module", "-e", script, identity.deviceId, identity.publicKeyBase64, nonce, sig]
    try process.run()
    process.waitUntilExit()
    #expect(process.terminationStatus == 0)
}
