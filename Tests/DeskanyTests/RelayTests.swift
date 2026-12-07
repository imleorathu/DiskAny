import Foundation
import Testing
import CryptoKit
import AppKit
@testable import Deskany

private struct CryptoVector: Decodable {
    let token: String
    let room: String
    let nonce: String
    let jpeg: String
    let sequence: UInt64
    let sealed: String
}
private func unhex(_ input: String) -> Data {
    let chars = Array(input)
    return Data(stride(from: 0, to: chars.count, by: 2).map { UInt8(String(chars[$0...($0 + 1)]), radix: 16)! })
}
private let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()

@Test func relayEncryptionMatchesJavaScript() throws {
    let vector = try JSONDecoder().decode(CryptoVector.self, from: Data(contentsOf: root.appendingPathComponent("fixtures/relay-crypto.json")))
    #expect(RelayCrypto.room(vector.token) == vector.room)
    let key = RelayCrypto.key(vector.token)
    let sealed = try RelayCrypto.seal(unhex(vector.jpeg), key: key, sequence: vector.sequence, nonce: AES.GCM.Nonce(data: unhex(vector.nonce)))
    #expect(sealed == unhex(vector.sealed))
    #expect(try RelayCrypto.open(sealed, key: key, sequence: vector.sequence) == unhex(vector.jpeg))
    #expect(throws: (any Error).self) { try RelayCrypto.open(sealed, key: RelayCrypto.key(String(repeating: "b", count: 64)), sequence: 1) }
    #expect(throws: (any Error).self) { try RelayCrypto.open(sealed, key: key, sequence: 2) }
    var tampered = sealed; tampered[15] ^= 1
    #expect(throws: (any Error).self) { try RelayCrypto.open(tampered, key: key, sequence: 1) }
}

@Test func relayEndpointAndKeyValidation() {
    #expect(RelayCrypto.validToken(RelayCrypto.newToken()))
    #expect(!RelayCrypto.validToken("123456"))
    #expect(RelayCrypto.endpoint("wss://relay.example/relay") != nil)
    #expect(RelayCrypto.endpoint("ws://127.0.0.1:8787/relay") != nil)
    for endpoint in ["ws://relay.example/relay", "https://relay.example/relay", "wss://a:b@relay.example/relay", "wss://relay.example/relay?key=secret", "wss://relay.example/"] {
        #expect(RelayCrypto.endpoint(endpoint) == nil)
    }
}

@MainActor @Test func nativeViewerReceivesEncryptedJavaScriptFrame() async throws {
    // Requires npm ci, as the relay is a real child Node process, not a mocked socket.
    let temp = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try FileManager.default.createDirectory(at: temp, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: temp) }
    let ready = temp.appendingPathComponent("ready"), ack = temp.appendingPathComponent("ack"), jpeg = temp.appendingPathComponent("frame.jpg")
    let bitmap = try #require(NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: 16, pixelsHigh: 16, bitsPerSample: 8, samplesPerPixel: 3, hasAlpha: false, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0))
    for y in 0..<16 { for x in 0..<16 { bitmap.setColor(NSColor(deviceRed: 1, green: 0, blue: 0, alpha: 1), atX: x, y: y) } }
    let encoded = try #require(bitmap.representation(using: .jpeg, properties: [.compressionFactor: 0.6]))
    try encoded.write(to: jpeg)
    let child = Process()
    child.executableURL = URL(fileURLWithPath: "/usr/bin/env")
    child.arguments = ["node", "relay/test/native-peer.mjs", ready.path, jpeg.path, ack.path]
    child.currentDirectoryURL = root
    let diagnostics = Pipe(); child.standardOutput = diagnostics; child.standardError = diagnostics
    try child.run()
    defer { if child.isRunning { child.terminate(); child.waitUntilExit() } }
    for _ in 0..<100 {
        if FileManager.default.fileExists(atPath: ready.path) { break }
        if !child.isRunning { break }
        try await Task.sleep(for: .milliseconds(50))
    }
    #expect(FileManager.default.fileExists(atPath: ready.path), "Node relay should become ready; run npm ci before swift test.")
    let endpoint = try String(contentsOf: ready, encoding: .utf8)
    let viewer = RelayModel()
    defer { viewer.stop() }
    await viewer.start(endpoint: endpoint, hosting: false, invitation: String(repeating: "a", count: 64))
    for _ in 0..<100 {
        if viewer.frames > 0 || viewer.errorMessage != nil { break }
        try await Task.sleep(for: .milliseconds(50))
    }
    #expect(viewer.errorMessage == nil)
    #expect(viewer.connectedName == "JavaScript test host")
    #expect(viewer.frames == 1)
    #expect(viewer.image != nil)
    for _ in 0..<50 {
        if FileManager.default.fileExists(atPath: ack.path) { break }
        try await Task.sleep(for: .milliseconds(20))
    }
    #expect(FileManager.default.fileExists(atPath: ack.path))
}
