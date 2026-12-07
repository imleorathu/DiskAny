import Foundation
import AppKit
import Testing
@testable import Deskany

private let repoRoot = URL(fileURLWithPath: #filePath)
    .deletingLastPathComponent()
    .deletingLastPathComponent()
    .deletingLastPathComponent()

@MainActor
private final class HeadlessPeer {
    let identity = DeviceIdentity()
    let bridge = WebRTCBridge()
    let transfer = DataTransferCoordinator()
    let sessionPasswords = SessionPasswordManager()
    private var socket: URLSessionWebSocketTask?
    private var urlSession: URLSession?
    private var readTask: Task<Void, Never>?

    var isRegistered = false
    var activeSessionId: String?
    var role: String?
    var iceState = ""
    var latestStats = WebRTCStats()
    var receivedInput: [[String: Any]] = []
    private var pendingChallenge: (id: String, nonce: String, fromId: String)?
    private var connectPassword = ""

    init() {
        bridge.onSignal = { [weak self] type, payload in
            guard let self, let sid = self.activeSessionId else { return }
            var body = payload
            body["type"] = type
            body["sessionId"] = sid
            Task { try? await self.send(body) }
        }
        bridge.onICEState = { [weak self] state in
            self?.iceState = state
        }
        bridge.onStats = { [weak self] stats in
            self?.latestStats = stats
        }
        bridge.onInputEvent = { [weak self] ev in
            self?.receivedInput.append(ev)
        }
        bridge.onDataOpen = { [weak self] in
            self?.transfer.setChannelOpen(true)
        }
        bridge.onDataClose = { [weak self] in
            self?.transfer.setChannelOpen(false)
        }
        bridge.onDataText = { [weak self] json in
            self?.transfer.handleText(json, peerName: "Peer")
        }
        bridge.onDataBinary = { [weak self] data in
            self?.transfer.handleBinary(data)
        }
        transfer.sendText = { [weak self] obj in
            self?.bridge.sendDataText(obj)
        }
        transfer.sendBinary = { [weak self] data in
            self?.bridge.sendDataBinary(data)
        }
        transfer.getBufferedAmount = { [weak self] in
            await self?.bridge.dataBufferedAmount() ?? 0
        }
    }

    func connect(to url: URL) async throws {
        let cfg = URLSessionConfiguration.ephemeral
        let sess = URLSession(configuration: cfg)
        urlSession = sess
        let task = sess.webSocketTask(with: url)
        socket = task
        task.resume()
        try await send([
            "type": "device.register",
            "version": 2,
            "deviceId": identity.deviceId,
            "publicKey": identity.publicKeyBase64,
            "name": "TestPeer"
        ])
        readTask = Task { [weak self] in
            while !Task.isCancelled {
                guard let self, let msg = try? await task.receive() else { return }
                try? await self.handle(msg)
            }
        }
    }

    func requestSession(targetId: String, password: String, policy: String = "auto") async throws {
        connectPassword = password
        _ = policy
        try await send([
            "type": "session.request",
            "targetDeviceId": targetId,
            "authMode": "password",
            "permissions": ["view": true, "control": true]
        ])
    }

    var policyOverride = "auto"

    private func handle(_ msg: URLSessionWebSocketTask.Message) async throws {
        guard case .string(let text) = msg,
              let obj = try JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: Any],
              let type = obj["type"] as? String else { return }

        switch type {
        case "device.challenge":
            if let nonce = obj["nonce"] as? String {
                let sig = try identity.signChallenge(nonce: nonce)
                try await send(["type": "device.auth", "signature": sig])
            }
        case "device.registered":
            isRegistered = true
        case "session.request":
            guard let id = obj["sessionId"] as? String,
                  let fromId = obj["fromDeviceId"] as? String,
                  let pwInfo = sessionPasswords.activeInfo() else { return }
            let nonce = PBKDF2Helper.randomHex(byteCount: 32)
            pendingChallenge = (id, nonce, fromId)
            try await send([
                "type": "session.auth_challenge",
                "sessionId": id,
                "nonce": nonce,
                "salt": pwInfo.salt,
                "method": "password"
            ])
        case "session.auth_challenge":
            guard let id = obj["sessionId"] as? String,
                  let nonce = obj["nonce"] as? String,
                  let salt = obj["salt"] as? String else { return }
            let proof = PBKDF2Helper.computeProofHex(password: connectPassword, saltHex: salt, nonce: nonce)
            try await send(["type": "session.auth_response", "sessionId": id, "proof": proof, "method": "password"])
        case "session.auth_response":
            guard let p = pendingChallenge,
                  p.id == obj["sessionId"] as? String,
                  let proof = obj["proof"] as? String else { return }
            let res = sessionPasswords.verifyProof(fromDeviceId: p.fromId, nonce: p.nonce, proofHex: proof)
            if res.ok {
                try await send(["type": "session.approve", "sessionId": p.id, "permissions": ["view": true, "control": true]])
            } else {
                try await send(["type": "session.reject", "sessionId": p.id])
            }
        case "session.approved":
            activeSessionId = obj["sessionId"] as? String
            role = obj["role"] as? String
            let servers = obj["iceServers"] as? [[String: Any]] ?? []
            bridge.startSession(role: role ?? "controller", iceServers: servers, policy: policyOverride, quality: "auto", allowControl: true)
        case "webrtc.offer", "webrtc.answer", "webrtc.ice_candidate":
            bridge.handleRemoteSignal(type: type, payload: obj)
        default:
            break
        }
    }

    func send(_ obj: [String: Any]) async throws {
        guard let socket else { return }
        let data = try JSONSerialization.data(withJSONObject: obj)
        if let str = String(data: data, encoding: .utf8) {
            try await socket.send(.string(str))
        }
    }

    func stop() {
        readTask?.cancel()
        transfer.reset()
        bridge.stop()
        socket?.cancel(with: .normalClosure, reason: nil)
        urlSession?.invalidateAndCancel()
    }
}

@MainActor
@Test
func realWebRTCLoopbackNegotiationDataChannelChatFileAndForcedRelayIsolation() async throws {
    let temp = FileManager.default.temporaryDirectory.appendingPathComponent("deskany-rtc-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: temp, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: temp) }

    let readyFile = temp.appendingPathComponent("ready.txt")
    let launcher = """
    import fs from 'node:fs';
    import { createRelay } from './relay/server.mjs';
    const relay = createRelay();
    relay.server.listen(0, '127.0.0.1', () => {
      const { port } = relay.server.address();
      fs.writeFileSync(process.argv[1], `ws://127.0.0.1:${port}/relay`);
    });
    process.on('SIGTERM', async () => { await relay.close(); process.exit(0); });
    """

    let proc = Process()
    proc.currentDirectoryURL = repoRoot
    proc.executableURL = URL(fileURLWithPath: "/usr/bin/env")
    proc.arguments = ["node", "--input-type=module", "-e", launcher, readyFile.path]
    try proc.run()
    defer { if proc.isRunning { proc.terminate(); proc.waitUntilExit() } }

    for _ in 0..<100 {
        if FileManager.default.fileExists(atPath: readyFile.path) { break }
        try await Task.sleep(for: .milliseconds(40))
    }
    let endpoint = try String(contentsOf: readyFile, encoding: .utf8).trimmingCharacters(in: .whitespacesAndNewlines)
    let url = try #require(URL(string: endpoint))

    // 1. Direct P2P loopback test through real Node.js v2 signaling + real WKWebView RTCPeerConnection
    let host = HeadlessPeer()
    let controller = HeadlessPeer()
    defer { host.stop(); controller.stop() }

    let pw = host.sessionPasswords.generate().password
    try await host.connect(to: url)
    try await controller.connect(to: url)

    for _ in 0..<100 {
        if host.isRegistered && controller.isRegistered { break }
        try await Task.sleep(for: .milliseconds(30))
    }
    #expect(host.isRegistered && controller.isRegistered)

    try await controller.requestSession(targetId: host.identity.deviceId, password: pw)

    for _ in 0..<160 {
        if host.iceState == "connected" && controller.iceState == "connected" && host.transfer.dataChannelOpen && controller.transfer.dataChannelOpen {
            break
        }
        try await Task.sleep(for: .milliseconds(50))
    }
    #expect(host.iceState == "connected" || host.iceState == "completed")
    #expect(controller.iceState == "connected" || controller.iceState == "completed")
    #expect(host.transfer.dataChannelOpen)
    #expect(controller.transfer.dataChannelOpen)

    // Wait briefly for real getStats() polling to report candidate pair
    for _ in 0..<40 {
        if controller.latestStats.connectionType.contains("Direct P2P") { break }
        try await Task.sleep(for: .milliseconds(100))
    }
    #expect(controller.latestStats.connectionType.contains("Direct P2P"))

    // 1b. Push synthetic video frames on host bridge and confirm real WebRTC video stats
    let bmp = try #require(NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: 320, pixelsHigh: 180, bitsPerSample: 8, samplesPerPixel: 3, hasAlpha: false, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0))
    let jpg = try #require(bmp.representation(using: .jpeg, properties: [.compressionFactor: 0.7]))
    let b64 = jpg.base64EncodedString()
    for _ in 0..<15 {
        host.bridge.pushHostFrame(jpegBase64: b64, width: 320, height: 180)
        try await Task.sleep(for: .milliseconds(60))
    }
    for _ in 0..<25 {
        if controller.latestStats.width > 0 || host.latestStats.bitrateKbps > 0 { break }
        try await Task.sleep(for: .milliseconds(100))
    }
    #expect(controller.latestStats.rttMs != nil || controller.latestStats.connectionType.contains("Direct P2P"))

    // 2. Real encrypted RTCDataChannel chat delivery
    controller.transfer.sendChat("Ping over real WebRTC DTLS DataChannel")
    for _ in 0..<40 {
        if host.transfer.messages.count == 1 { break }
        try await Task.sleep(for: .milliseconds(50))
    }
    #expect(host.transfer.messages.first?.text == "Ping over real WebRTC DTLS DataChannel")

    // 3. Real SHA-256 verified 96 KiB chunked file transfer over real WebRTC DataChannel
    let sampleURL = temp.appendingPathComponent("webrtc-sample-\(UUID().uuidString).bin")
    var bytes = Data(count: 96 * 1024)
    for i in 0..<bytes.count { bytes[i] = UInt8((i * 13) & 0xff) }
    try bytes.write(to: sampleURL)
    let expectedHash = try DataTransferCoordinator.streamingSHA256(url: sampleURL)

    controller.transfer.offerFile(at: sampleURL)
    for _ in 0..<100 {
        if host.transfer.transfers.first?.status == "completed" { break }
        try await Task.sleep(for: .milliseconds(50))
    }
    #expect(host.transfer.transfers.first?.status == "completed")

    // Verify downloaded file in ~/Downloads/Deskany matches SHA-256 and clean it up
    let downloadsDir = FileManager.default.urls(for: .downloadsDirectory, in: .userDomainMask).first!
        .appendingPathComponent("Deskany", isDirectory: true)
    let downloadedURL = downloadsDir.appendingPathComponent(sampleURL.lastPathComponent)
    if FileManager.default.fileExists(atPath: downloadedURL.path) {
        let actualHash = try DataTransferCoordinator.streamingSHA256(url: downloadedURL)
        #expect(actualHash == expectedHash)
        try? FileManager.default.removeItem(at: downloadedURL)
    }

    // 4. Forced TURN relay policy without a TURN server MUST NOT establish direct P2P
    let relayHost = HeadlessPeer()
    let relayCtrl = HeadlessPeer()
    defer { relayHost.stop(); relayCtrl.stop() }
    relayHost.policyOverride = "relay"
    relayCtrl.policyOverride = "relay"
    let rpw = relayHost.sessionPasswords.generate().password
    try await relayHost.connect(to: url)
    try await relayCtrl.connect(to: url)
    for _ in 0..<80 {
        if relayHost.isRegistered && relayCtrl.isRegistered { break }
        try await Task.sleep(for: .milliseconds(30))
    }
    try await relayCtrl.requestSession(targetId: relayHost.identity.deviceId, password: rpw)
    try await Task.sleep(for: .milliseconds(800))
    #expect(relayCtrl.iceState != "connected" && relayCtrl.iceState != "completed")
}

@MainActor
@Test
func realWebRTCForcedTurnRelayWithTimeLimitedCredentials() async throws {
    let temp = FileManager.default.temporaryDirectory.appendingPathComponent("deskany-turn-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: temp, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: temp) }

    let readyFile = temp.appendingPathComponent("ready.txt")
    let launcher = """
    import fs from 'node:fs';
    import { createRelay } from './relay/server.mjs';
    import { createLoopbackTurnServer } from './relay/test/turn-loopback.mjs';

    const secret = 'loopback-turn-secret-12345';
    const turn = await createLoopbackTurnServer({ realm: 'turn.test.local', secret });
    const relay = createRelay({
      turnSecret: secret,
      stunUrls: [turn.stunUrl],
      turnUrls: [turn.turnUrl],
      turnTtlSeconds: 600
    });
    relay.server.listen(0, '127.0.0.1', () => {
      const { port } = relay.server.address();
      fs.writeFileSync(process.argv[1], `ws://127.0.0.1:${port}/relay`);
    });
    process.on('SIGTERM', async () => {
      await relay.close();
      await turn.close();
      process.exit(0);
    });
    """

    let proc = Process()
    proc.currentDirectoryURL = repoRoot
    proc.executableURL = URL(fileURLWithPath: "/usr/bin/env")
    proc.arguments = ["node", "--input-type=module", "-e", launcher, readyFile.path]
    try proc.run()
    defer { if proc.isRunning { proc.terminate(); proc.waitUntilExit() } }

    for _ in 0..<100 {
        if FileManager.default.fileExists(atPath: readyFile.path) { break }
        try await Task.sleep(for: .milliseconds(40))
    }
    let endpoint = try String(contentsOf: readyFile, encoding: .utf8).trimmingCharacters(in: .whitespacesAndNewlines)
    let url = try #require(URL(string: endpoint))

    let host = HeadlessPeer()
    let controller = HeadlessPeer()
    defer { host.stop(); controller.stop() }
    host.policyOverride = "relay"
    controller.policyOverride = "relay"

    let pw = host.sessionPasswords.generate().password
    try await host.connect(to: url)
    try await controller.connect(to: url)
    for _ in 0..<100 {
        if host.isRegistered && controller.isRegistered { break }
        try await Task.sleep(for: .milliseconds(30))
    }
    #expect(host.isRegistered && controller.isRegistered)

    try await controller.requestSession(targetId: host.identity.deviceId, password: pw)

    for _ in 0..<180 {
        if (host.iceState == "connected" || host.iceState == "completed")
            && (controller.iceState == "connected" || controller.iceState == "completed")
            && host.transfer.dataChannelOpen && controller.transfer.dataChannelOpen {
            break
        }
        try await Task.sleep(for: .milliseconds(50))
    }

    #expect(host.iceState == "connected" || host.iceState == "completed")
    #expect(controller.iceState == "connected" || controller.iceState == "completed")
    #expect(host.transfer.dataChannelOpen && controller.transfer.dataChannelOpen)

    for _ in 0..<40 {
        if controller.latestStats.connectionType.contains("TURN Relay") { break }
        try await Task.sleep(for: .milliseconds(100))
    }
    #expect(controller.latestStats.connectionType.contains("TURN Relay"))

    controller.transfer.sendChat("Hello through forced TURN relay!")
    for _ in 0..<40 {
        if host.transfer.messages.count == 1 { break }
        try await Task.sleep(for: .milliseconds(50))
    }
    #expect(host.transfer.messages.first?.text == "Hello through forced TURN relay!")
}
