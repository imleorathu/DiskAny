import AppKit
import Observation
@preconcurrency import MultipeerConnectivity
@preconcurrency import ScreenCaptureKit

@Observable
final class SessionModel: NSObject {
    var status = "Ready to connect"
    var errorMessage: String?
    var nearby: [MCPeerID] = []
    var displays: [SCDisplay] = []
    var selectedDisplay: CGDirectDisplayID = 0
    var image: NSImage?
    var code = ""
    var isPreparing = false
    var isHosting = false
    var isBrowsing = false
    var isConnecting = false
    var connectedName: String?
    var pendingName: String?
    var frames = 0
    var quality = 0.6
    var deviceName: String { peer.displayName }
    var active: Bool { isPreparing || isHosting || isBrowsing || isConnecting || connectedName != nil }

    private let peer = MCPeerID(displayName: String((Host.current().localizedName ?? "Mac").prefix(60)))
    private var session: MCSession?
    private var advertiser: MCNearbyServiceAdvertiser?
    private var browser: MCNearbyServiceBrowser?
    private var pendingReply: InvitationReply?
    private var approvedPeer: MCPeerID?
    private var requestedPeer: MCPeerID?
    private var captureTask: Task<Void, Never>?
    private var timeoutTask: Task<Void, Never>?
    private var awaitingAck = false
    private var sentAt = Date.distantPast
    private var generation = UUID()
    private var invalidAttempts = 0

    private func makeSession() {
        let created = MCSession(peer: peer, securityIdentity: nil, encryptionPreference: .required)
        created.delegate = self
        session = created
    }

    func startHosting() async {
        stop()
        let run = generation
        isPreparing = true
        status = "Preparing screen sharing…"
        do {
            let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
            guard generation == run else { return }
            displays = content.displays
            guard !displays.isEmpty else {
                stop(); errorMessage = "No available display was found."; return
            }
            if !displays.contains(where: { $0.displayID == selectedDisplay }) {
                selectedDisplay = displays.first?.displayID ?? 0
            }
        } catch {
            guard generation == run else { return }
            stop()
            errorMessage = "Screen access is unavailable. Allow Deskany in System Settings → Privacy & Security → Screen & System Audio Recording, then reopen the app. \(error.localizedDescription)"
            return
        }
        isPreparing = false
        code = String(Int.random(in: 100_000...999_999))
        makeSession()
        isHosting = true
        let service = MCNearbyServiceAdvertiser(peer: peer, discoveryInfo: ["version": "1"], serviceType: Wire.service)
        service.delegate = self
        advertiser = service
        service.startAdvertisingPeer()
        status = "Waiting for your approval"
    }

    func browse() {
        stop()
        makeSession()
        isBrowsing = true
        let search = MCNearbyServiceBrowser(peer: peer, serviceType: Wire.service)
        search.delegate = self
        browser = search
        search.startBrowsingForPeers()
        status = "Looking for nearby Macs"
    }

    func connect(to remote: MCPeerID, code: String) {
        guard Wire.validCode(code), let session, !isConnecting, connectedName == nil else { return }
        requestedPeer = remote
        isConnecting = true
        status = "Waiting for \(remote.displayName) to approve…"
        browser?.invitePeer(remote, to: session, withContext: Data(code.utf8), timeout: 30)
        let run = generation
        timeoutTask = Task { [weak self] in
            try? await Task.sleep(for: .seconds(32))
            guard !Task.isCancelled, let self, self.generation == run, self.isConnecting else { return }
            self.stop()
            self.errorMessage = "The connection was declined or timed out. Check the pairing code and try again."
        }
    }

    func respond(allow: Bool) {
        guard let reply = pendingReply else { return }
        pendingReply = nil
        pendingName = nil
        if allow { advertiser?.stopAdvertisingPeer(); status = "Connecting…" }
        else { approvedPeer = nil }
        reply.respond(allow, session: allow ? session : nil)
        if allow {
            let run = generation
            timeoutTask?.cancel()
            timeoutTask = Task { [weak self] in
                try? await Task.sleep(for: .seconds(30))
                guard !Task.isCancelled, let self, self.generation == run, self.connectedName == nil else { return }
                self.stop()
                self.errorMessage = "The approved viewer did not connect. Start sharing again to retry."
            }
        }
    }

    func stop() {
        generation = UUID()
        captureTask?.cancel(); captureTask = nil
        timeoutTask?.cancel(); timeoutTask = nil
        pendingReply?.respond(false, session: nil); pendingReply = nil; pendingName = nil
        advertiser?.stopAdvertisingPeer(); advertiser = nil
        browser?.stopBrowsingForPeers(); browser = nil
        session?.delegate = nil
        session?.disconnect(); session = nil
        nearby = []; approvedPeer = nil; requestedPeer = nil
        isPreparing = false; isHosting = false; isBrowsing = false; isConnecting = false
        connectedName = nil; image = nil; frames = 0; code = ""
        awaitingAck = false; invalidAttempts = 0
        status = "Ready to connect"
    }

    private func capture() {
        guard let display = displays.first(where: { $0.displayID == selectedDisplay }) else {
            stop(); errorMessage = "The selected display is no longer available."; return
        }
        let filter = SCContentFilter(display: display, excludingWindows: [])
        let config = SCStreamConfiguration()
        let scale = min(1, 1600.0 / Double(display.width), 1200.0 / Double(display.height))
        config.width = Int(Double(display.width) * scale)
        config.height = Int(Double(display.height) * scale)
        config.showsCursor = true
        let run = generation
        captureTask = Task { [weak self] in
            while !Task.isCancelled {
                guard let self, self.generation == run, self.connectedName != nil else { return }
                if self.awaitingAck {
                    if Date().timeIntervalSince(self.sentAt) > 15 {
                        self.stop(); self.errorMessage = "The viewer stopped responding. Sharing has ended."; return
                    }
                } else {
                    do {
                        let frame = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: config)
                        guard !Task.isCancelled, self.generation == run, let remote = self.approvedPeer, let session = self.session else { return }
                        let bitmap = NSBitmapImageRep(cgImage: frame)
                        guard let bytes = bitmap.representation(using: .jpeg, properties: [.compressionFactor: self.quality]), Wire.isJPEG(bytes) else {
                            throw CaptureError.encoding
                        }
                        self.awaitingAck = true
                        self.sentAt = Date()
                        try session.send(bytes, toPeers: [remote], with: .reliable)
                        self.frames += 1
                    } catch {
                        guard self.generation == run else { return }
                        self.stop(); self.errorMessage = "Sharing stopped: \(error.localizedDescription)"; return
                    }
                }
                do { try await Task.sleep(for: .milliseconds(160)) } catch { return }
            }
        }
    }

    private func received(_ data: Data, from remote: MCPeerID, in incoming: MCSession) {
        guard incoming === session, connectedName != nil else { return }
        if isHosting {
            if remote == approvedPeer, data == Wire.acknowledgement { awaitingAck = false }
        } else if remote == requestedPeer, let decoded = Wire.decodeFrame(data) {
            image = decoded
            frames += 1
            do { try incoming.send(Wire.acknowledgement, toPeers: [remote], with: .reliable) }
            catch { stop(); errorMessage = "The connection was lost: \(error.localizedDescription)" }
        }
    }

    private enum CaptureError: LocalizedError {
        case encoding
        var errorDescription: String? { "The screen frame could not be encoded within the size limit." }
    }
}

extension SessionModel: MCSessionDelegate {
    nonisolated func session(_ session: MCSession, peer peerID: MCPeerID, didChange state: MCSessionState) {
        Task { @MainActor [weak self] in
            guard let self, self.session === session else { return }
            guard peerID == (self.isHosting ? self.approvedPeer : self.requestedPeer) else { return }
            switch state {
            case .connected:
                self.timeoutTask?.cancel()
                self.isConnecting = false
                self.connectedName = peerID.displayName
                self.status = self.isHosting ? "Your screen is being shared" : "Viewing \(peerID.displayName)"
                self.browser?.stopBrowsingForPeers()
                if self.isHosting { self.capture() }
            case .notConnected:
                self.stop(); self.status = "Session ended"
            case .connecting: break
            @unknown default: break
            }
        }
    }
    nonisolated func session(_ session: MCSession, didReceive data: Data, fromPeer peerID: MCPeerID) {
        // Reject oversized payloads before handing them to the image decoder.
        guard data.count <= Wire.maxFrameBytes else { return }
        Task { @MainActor [weak self] in self?.received(data, from: peerID, in: session) }
    }
    nonisolated func session(_ session: MCSession, didReceive stream: InputStream, withName streamName: String, fromPeer peerID: MCPeerID) { stream.close() }
    nonisolated func session(_ session: MCSession, didStartReceivingResourceWithName resourceName: String, fromPeer peerID: MCPeerID, with progress: Progress) { progress.cancel() }
    nonisolated func session(_ session: MCSession, didFinishReceivingResourceWithName resourceName: String, fromPeer peerID: MCPeerID, at localURL: URL?, withError error: (any Error)?) {}
}

extension SessionModel: MCNearbyServiceAdvertiserDelegate {
    nonisolated func advertiser(_ advertiser: MCNearbyServiceAdvertiser, didReceiveInvitationFromPeer peerID: MCPeerID, withContext context: Data?, invitationHandler: @escaping (Bool, MCSession?) -> Void) {
        let reply = InvitationReply(invitationHandler)
        Task { @MainActor [weak self] in
            guard let self, self.advertiser === advertiser, self.isHosting,
                  self.pendingReply == nil, self.approvedPeer == nil, self.connectedName == nil,
                  self.invalidAttempts < 5, Wire.invitationMatches(context, code: self.code) else {
                reply.respond(false, session: nil)
                if let self, self.advertiser === advertiser {
                    self.invalidAttempts += 1
                    if self.invalidAttempts >= 5 {
                        self.stop(); self.errorMessage = "Too many pairing attempts. Start sharing again for a new code."
                    }
                }
                return
            }
            self.approvedPeer = peerID
            self.pendingName = peerID.displayName
            self.pendingReply = reply
        }
    }
    nonisolated func advertiser(_ advertiser: MCNearbyServiceAdvertiser, didNotStartAdvertisingPeer error: any Error) {
        let message = error.localizedDescription
        Task { @MainActor [weak self] in
            guard let self, self.advertiser === advertiser else { return }
            self.stop(); self.errorMessage = "Discovery could not start: \(message)"
        }
    }
}

extension SessionModel: MCNearbyServiceBrowserDelegate {
    nonisolated func browser(_ browser: MCNearbyServiceBrowser, foundPeer peerID: MCPeerID, withDiscoveryInfo info: [String: String]?) {
        guard info?["version"] == "1" else { return }
        Task { @MainActor [weak self] in
            guard let self, self.browser === browser, !self.nearby.contains(peerID) else { return }
            self.nearby.append(peerID)
        }
    }
    nonisolated func browser(_ browser: MCNearbyServiceBrowser, lostPeer peerID: MCPeerID) {
        Task { @MainActor [weak self] in
            guard let self, self.browser === browser else { return }
            self.nearby.removeAll { $0 == peerID }
        }
    }
    nonisolated func browser(_ browser: MCNearbyServiceBrowser, didNotStartBrowsingForPeers error: any Error) {
        let message = error.localizedDescription
        Task { @MainActor [weak self] in
            guard let self, self.browser === browser else { return }
            self.stop(); self.errorMessage = "Nearby search failed: \(message)"
        }
    }
}

// The SDK's legacy callback is not Sendable. All access is protected by this lock;
// its sole invocation can happen on any queue, as supported by MultipeerConnectivity.
nonisolated final class InvitationReply: @unchecked Sendable {
    private let lock = NSLock()
    private var callback: ((Bool, MCSession?) -> Void)?
    init(_ callback: @escaping (Bool, MCSession?) -> Void) {
        self.callback = callback
    }
    func respond(_ allow: Bool, session: MCSession?) {
        lock.lock()
        let reply = callback
        callback = nil
        lock.unlock()
        reply?(allow, session)
    }
}
