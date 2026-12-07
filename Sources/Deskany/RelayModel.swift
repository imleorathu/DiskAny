import Foundation
import AppKit
import Observation
import CryptoKit
@preconcurrency import ScreenCaptureKit

@Observable
final class RelayModel {
    var status = "Ready for an internet session"
    var errorMessage: String?
    var token = ""
    var isHosting = false
    var isActive = false
    var connectedName: String?
    var pendingName: String?
    var image: NSImage?
    var frames = 0
    var displays: [SCDisplay] = []
    var selectedDisplay: CGDirectDisplayID = 0
    private var socket: URLSessionWebSocketTask?
    private var urlSession: URLSession?
    private var readTask: Task<Void, Never>?
    private var captureTask: Task<Void, Never>?
    private var timeoutTask: Task<Void, Never>?
    private var generation = UUID()
    private var requestID: String?
    private var key: SymmetricKey?
    private var sequence: UInt64 = 0
    private var approvedForCapture = false
    private var awaitingAck = false
    private var sentAt = Date.distantPast

    func start(endpoint: String, hosting: Bool, invitation: String = "", accessKey: String = "") async {
        stop()
        let run = generation
        guard let url = RelayCrypto.endpoint(endpoint.trimmingCharacters(in: .whitespacesAndNewlines)) else {
            errorMessage = "Use wss://your-relay-domain/relay. Unencrypted ws:// is allowed only on localhost for development."; return
        }
        let secret = hosting ? RelayCrypto.newToken() : invitation.trimmingCharacters(in: .whitespacesAndNewlines)
        guard RelayCrypto.validToken(secret) else { errorMessage = "Paste the complete 64-character invitation key."; return }
        isActive = true
        isHosting = hosting
        status = hosting ? "Preparing display access…" : "Connecting to relay…"
        if hosting {
            do {
                let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
                guard run == generation else { return }
                displays = content.displays
                guard !displays.isEmpty else { throw RelayError.message("No display is available for sharing.") }
                if !displays.contains(where: { $0.displayID == selectedDisplay }) { selectedDisplay = displays.first?.displayID ?? 0 }
            } catch {
                guard run == generation else { return }
                stop(); errorMessage = "Allow Deskany in System Settings → Privacy & Security → Screen & System Audio Recording (not General → Sharing → Screen Sharing), then Quit & Reopen the app. \(error.localizedDescription)"; return
            }
        }
        key = RelayCrypto.key(secret)
        let config = URLSessionConfiguration.ephemeral
        config.httpCookieStorage = nil
        let client = URLSession(configuration: config)
        urlSession = client
        let task = client.webSocketTask(with: url)
        task.maximumMessageSize = Wire.maxFrameBytes + 36
        socket = task; task.resume()
        status = "Connecting to relay…"
        timeoutTask = Task { [weak self] in
            try? await Task.sleep(for: .seconds(40))
            guard !Task.isCancelled, let self, run == self.generation else { return }
            self.stop(); self.errorMessage = "Relay connection or host approval timed out."
        }
        do {
            try await send(["type": hosting ? "host" : "join", "version": 1, "room": RelayCrypto.room(secret), "name": Host.current().localizedName ?? "Mac", "accessKey": accessKey])
            guard run == generation else { return }
            // Never publish the invitation until the relay acknowledges the room.
            readTask = Task { [weak self] in
                do {
                    while !Task.isCancelled {
                        let message = try await task.receive()
                        guard let self, run == self.generation else { return }
                        try await self.receive(message, secret: secret, run: run)
                    }
                } catch {
                    guard !Task.isCancelled, let self, run == self.generation else { return }
                    self.stop(); self.errorMessage = "Relay connection ended: \(error.localizedDescription)"
                }
            }
        } catch {
            guard run == generation else { return }
            stop(); errorMessage = "Could not reach the relay: \(error.localizedDescription)"
        }
    }

    func respond(allow: Bool) async {
        guard let id = requestID else { return }
        let run = generation
        requestID = nil; pendingName = nil
        approvedForCapture = allow
        do { try await send(["type": "accept", "requestId": id, "allow": allow]) }
        catch { if run == generation { stop(); errorMessage = error.localizedDescription } }
    }

    func stop() {
        generation = UUID()
        readTask?.cancel(); readTask = nil
        captureTask?.cancel(); captureTask = nil
        timeoutTask?.cancel(); timeoutTask = nil
        socket?.cancel(with: .normalClosure, reason: nil); socket = nil
        urlSession?.invalidateAndCancel(); urlSession = nil
        key = nil; token = ""; requestID = nil; pendingName = nil
        connectedName = nil; image = nil; frames = 0; sequence = 0; awaitingAck = false
        isActive = false; isHosting = false; approvedForCapture = false
        status = "Ready for an internet session"
    }

    private func send(_ object: [String: Any]) async throws {
        guard let socket else { throw RelayError.message("Relay is disconnected.") }
        let data = try JSONSerialization.data(withJSONObject: object)
        guard let text = String(data: data, encoding: .utf8) else { throw RelayError.message("Could not encode relay message.") }
        try await socket.send(.string(text))
    }

    private func receive(_ message: URLSessionWebSocketTask.Message, secret: String, run: UUID) async throws {
        switch message {
        case .data(let packed):
            guard !isHosting, connectedName != nil, let key else { throw RelayError.invalidFrame }
            let jpeg = try RelayCrypto.open(packed, key: key, sequence: sequence + 1)
            guard let decoded = Wire.decodeFrame(jpeg) else { throw RelayError.invalidFrame }
            image = decoded; sequence += 1; frames += 1
            try await send(["type": "ack"])
        case .string(let text):
            guard text.utf8.count <= 4096,
                  let object = try JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: Any],
                  let type = object["type"] as? String else { throw RelayError.message("Invalid relay response.") }
            switch type {
            case "hosted":
                guard isHosting else { throw RelayError.message("Unexpected hosting response.") }
                timeoutTask?.cancel(); token = secret; status = "Invitation ready. Waiting for a viewer."
            case "waiting": status = "Waiting for host approval…"
            case "request":
                guard isHosting, connectedName == nil, let id = object["requestId"] as? String else { throw RelayError.message("Invalid viewer request.") }
                requestID = id; pendingName = String((object["name"] as? String ?? "Computer").prefix(80))
            case "cancelled": approvedForCapture = false; requestID = nil; pendingName = nil; status = "Viewer cancelled. Waiting for another request."
            case "connected":
                guard connectedName == nil, !isHosting || approvedForCapture else { throw RelayError.message("The host did not approve screen capture.") }
                guard object["role"] as? String == (isHosting ? "host" : "viewer") else { throw RelayError.message("Unexpected session role.") }
                timeoutTask?.cancel()
                connectedName = String((object["name"] as? String ?? "Computer").prefix(80))
                status = isHosting ? "Your screen is being shared over the internet" : "Connected · View only"
                if isHosting { capture(run: run) }
            case "ack": if isHosting { awaitingAck = false }
            case "ended": stop(); status = object["message"] as? String ?? "Session ended."
            case "error": throw RelayError.message(object["message"] as? String ?? "Relay rejected the request.")
            default: throw RelayError.message("Unsupported relay response.")
            }
        @unknown default: throw RelayError.message("Unsupported relay data.")
        }
    }

    private func capture(run: UUID) {
        guard let display = displays.first(where: { $0.displayID == selectedDisplay }) else {
            stop(); errorMessage = "The selected display is unavailable."; return
        }
        let filter = SCContentFilter(display: display, excludingWindows: [])
        let config = SCStreamConfiguration()
        let scale = min(1, 1600.0 / Double(display.width), 1200.0 / Double(display.height))
        config.width = Int(Double(display.width) * scale); config.height = Int(Double(display.height) * scale); config.showsCursor = true
        captureTask = Task { [weak self] in
            while !Task.isCancelled {
                guard let self, run == self.generation, self.connectedName != nil else { return }
                do {
                    if self.awaitingAck {
                        if Date().timeIntervalSince(self.sentAt) > 15 { throw RelayError.message("The viewer stopped responding.") }
                    } else {
                        let frame = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: config)
                        guard !Task.isCancelled, run == self.generation, let key = self.key, let socket = self.socket else { return }
                        guard let jpeg = NSBitmapImageRep(cgImage: frame).representation(using: .jpeg, properties: [.compressionFactor: 0.6]), Wire.isJPEG(jpeg) else { throw RelayError.invalidFrame }
                        let packed = try RelayCrypto.seal(jpeg, key: key, sequence: self.sequence + 1)
                        self.sequence += 1; self.awaitingAck = true; self.sentAt = Date()
                        try await socket.send(.data(packed))
                        guard run == self.generation else { return }
                        self.frames += 1
                    }
                    try await Task.sleep(for: .milliseconds(160))
                } catch {
                    guard !Task.isCancelled, run == self.generation else { return }
                    self.stop(); self.errorMessage = "Screen sharing ended: \(error.localizedDescription)"; return
                }
            }
        }
    }
}
