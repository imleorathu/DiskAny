import Foundation
import AppKit
import CoreGraphics
import Network
import Observation
@preconcurrency import ScreenCaptureKit

enum ICEPolicy: String, CaseIterable, Identifiable {
    case auto = "auto"
    case direct = "direct"
    case relay = "relay"

    var id: String { rawValue }
    var label: String {
        switch self {
        case .auto: "Auto (Direct P2P → TURN fallback)"
        case .direct: "Direct P2P only"
        case .relay: "Force TURN relay (dev)"
        }
    }
}

struct PendingSessionRequest: Identifiable {
    let id: String
    let fromDeviceId: String
    let fromPublicKey: String
    let fromName: String
    let authMode: String
    let requestedControl: Bool
}

struct RemoteMonitorInfo: Identifiable, Equatable {
    let id: Int
    let name: String
    let width: Int
    let height: Int
}

@Observable
final class SignalingV2Model {
    let identity = DeviceIdentity.loadOrCreate()
    let bridge = WebRTCBridge()
    var transfer = DataTransferCoordinator()
    let sessionPasswords = SessionPasswordManager()
    let trustedStore = TrustedDevicesStore()
    private let injector = MacInputInjector()
    private let streamer = ScreenStreamer()
    private let pathMonitor = NWPathMonitor()

    var status = "Offline"
    var errorMessage: String?
    var isOnline = false
    var isConnecting = false
    var policy: ICEPolicy = .auto
    var qualityPreset: QualityPreset = .auto {
        didSet {
            bridge.setQualityPreset(qualityPreset.rawValue)
            Task { await reconfigureStreamerQuality() }
        }
    }

    // Session password UI state
    var sessionPasswordText = ""
    var sessionPasswordExpiresAt: Date?

    // Pending & active session state
    var pendingRequest: PendingSessionRequest?
    var displays: [SCDisplay] = []
    var remoteMonitors: [RemoteMonitorInfo] = []
    var selectedDisplay: CGDirectDisplayID = 0

    // macOS permission state (Screen Recording + Accessibility)
    var hasScreenRecordingPermission = CGPreflightScreenCaptureAccess()
    var hasAccessibilityPermission = MacInputInjector.hasAccessibilityPermission
    var displayLoadError: String?

    var activeSessionId: String?
    var role: String?
    var peerName: String?
    var peerDeviceId: String?
    var controlGranted = false
    var stats = WebRTCStats()

    // Unattended & Audit UI snapshot
    var unattendedEnabled = false
    var unattendedControl = false
    var trustedDevices: [TrustedDeviceRecord] = []
    var auditEntries: [String] = []

    private var socket: URLSessionWebSocketTask?
    private var urlSession: URLSession?
    private var readTask: Task<Void, Never>?
    private var heartbeatTask: Task<Void, Never>?
    private var reconnectTask: Task<Void, Never>?
    private var turnRefreshTask: Task<Void, Never>?
    private var generation = UUID()
    private var iceServers: [[String: Any]] = []
    private var turnExpiresAt: TimeInterval = 0
    private var isRelayedPath = false
    private var manualOffline = true
    private var lastEndpoint = ""
    private var lastAccessKey = ""
    private var connectPassword = ""
    private var pendingAuthChallenge: (req: PendingSessionRequest, nonce: String, method: String)?
    private var hasAutoConnected = false
    private var foregroundObserver: NSObjectProtocol?

    init() {
        refreshSecuritySnapshot()
        refreshPermissions()

        foregroundObserver = NotificationCenter.default.addObserver(
            forName: NSApplication.didBecomeActiveNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor [weak self] in
                guard let self else { return }
                self.refreshPermissions()
                if self.hasScreenRecordingPermission && self.displays.isEmpty && self.pendingRequest != nil {
                    _ = await self.refreshDisplays()
                }
            }
        }

        streamer.onEncodedFrame = { [weak self] b64, w, h in
            self?.bridge.pushHostFrame(jpegBase64: b64, width: w, height: h)
        }
        streamer.onError = { [weak self] msg in
            self?.errorMessage = "Screen capture stopped: \(msg)"
        }

        bridge.onSignal = { [weak self] type, payload in
            guard let self, let sessionId = self.activeSessionId else { return }
            var body = payload
            body["type"] = type
            body["sessionId"] = sessionId
            Task { try? await self.send(body) }
        }
        bridge.onICEState = { [weak self] state in
            guard let self else { return }
            switch state {
            case "connected", "completed":
                self.status = "Connected"
                if let sessionId = self.activeSessionId {
                    Task { try? await self.send(["type": "session.connected", "sessionId": sessionId]) }
                }
            case "disconnected":
                self.status = "Reconnecting…"
            case "failed":
                self.status = "Failed"
                self.errorMessage = "WebRTC ICE connection failed. Try TURN relay or check firewall rules."
            default:
                break
            }
        }
        bridge.onStats = { [weak self] newStats in
            self?.stats = newStats
        }
        bridge.onRelayPathChanged = { [weak self] relayed in
            guard let self, self.isRelayedPath != relayed else { return }
            self.isRelayedPath = relayed
            Task { await self.reconfigureStreamerQuality() }
        }
        bridge.onInputEvent = { [weak self] event in
            self?.injector.inject(event)
        }
        bridge.onMonitorList = { [weak self] list, activeId in
            guard let self else { return }
            self.remoteMonitors = list.compactMap { item in
                guard let id = item["id"] as? Int else { return nil }
                return RemoteMonitorInfo(
                    id: id,
                    name: item["name"] as? String ?? "Display \(id)",
                    width: item["width"] as? Int ?? 0,
                    height: item["height"] as? Int ?? 0
                )
            }
            if activeId != 0 { self.selectedDisplay = CGDirectDisplayID(activeId) }
        }
        bridge.onMonitorSwitchRequest = { [weak self] displayId in
            guard let self, self.role == "host" else { return }
            Task { await self.switchHostDisplay(to: CGDirectDisplayID(displayId)) }
        }
        bridge.onError = { [weak self] msg in
            self?.errorMessage = msg
        }
        bridge.onDataOpen = { [weak self] in
            self?.transfer.setChannelOpen(true)
        }
        bridge.onDataClose = { [weak self] in
            self?.transfer.setChannelOpen(false)
        }
        bridge.onDataText = { [weak self] json in
            guard let self else { return }
            self.transfer.handleText(json, peerName: self.peerName ?? "Peer")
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
        transfer.onError = { [weak self] msg in
            self?.errorMessage = msg
        }

        pathMonitor.pathUpdateHandler = { [weak self] path in
            Task { @MainActor [weak self] in
                guard let self else { return }
                if path.status == .satisfied {
                    if !self.manualOffline && !self.isOnline && !self.isConnecting && !self.lastEndpoint.isEmpty {
                        await self.openSignaling(endpoint: self.lastEndpoint, accessKey: self.lastAccessKey)
                    } else if self.activeSessionId != nil && self.role == "controller" {
                        if self.turnExpiresAt > 0 && Date().timeIntervalSince1970 >= self.turnExpiresAt - 120 {
                            try? await self.send(["type": "turn.credentials"])
                        }
                        self.bridge.restartICE()
                    }
                }
            }
        }
        pathMonitor.start(queue: DispatchQueue(label: "dev.deskany.netpath"))
    }

    func refreshSecuritySnapshot() {
        unattendedEnabled = trustedStore.config.enabled
        unattendedControl = trustedStore.config.allowControl
        trustedDevices = trustedStore.config.trustedDevices
        auditEntries = trustedStore.readAudit()
    }

    func generateSessionPassword() {
        let info = sessionPasswords.generate()
        sessionPasswordText = info.password
        sessionPasswordExpiresAt = info.expiresAt
    }

    func clearSessionPassword() {
        sessionPasswords.clear()
        sessionPasswordText = ""
        sessionPasswordExpiresAt = nil
    }

    func saveUnattended(enabled: Bool, allowControl: Bool, newPassword: String) {
        let pw = newPassword.trimmingCharacters(in: .whitespacesAndNewlines)
        trustedStore.setUnattended(enabled: enabled, allowControl: allowControl, newPassword: pw.isEmpty ? nil : pw)
        refreshSecuritySnapshot()
    }

    func disableUnattendedImmediately() {
        trustedStore.disableImmediately()
        refreshSecuritySnapshot()
    }

    func revokeTrustedDevice(_ deviceId: String) {
        trustedStore.revokeDevice(deviceId: deviceId)
        refreshSecuritySnapshot()
    }

    func autoConnectIfConfigured(savedEndpoint: String) async {
        guard !hasAutoConnected else { return }
        hasAutoConnected = true
        let effective = savedEndpoint.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            ? BuildConfig.shared.relayEndpoint
            : savedEndpoint.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !effective.isEmpty else { return }
        await goOnline(endpoint: effective, accessKey: "")
    }

    func goOnline(endpoint: String, accessKey: String) async {
        let trimmed = endpoint.trimmingCharacters(in: .whitespacesAndNewlines)
        let effectiveEndpoint = trimmed.isEmpty ? BuildConfig.shared.relayEndpoint : trimmed
        let effectiveKey = accessKey.isEmpty ? BuildConfig.shared.accessKey : accessKey
        guard !effectiveEndpoint.isEmpty else {
            errorMessage = "Enter a signaling server URL first (for local testing: ws://127.0.0.1:8787/relay)."
            return
        }
        guard RelayCrypto.endpoint(effectiveEndpoint) != nil else {
            errorMessage = "Enter a valid URL ending in /relay. Use wss://your-signal-domain/relay (unencrypted ws:// is allowed only on localhost or 127.0.0.1)."
            return
        }
        manualOffline = false
        lastEndpoint = effectiveEndpoint
        lastAccessKey = effectiveKey
        await openSignaling(endpoint: effectiveEndpoint, accessKey: effectiveKey)
    }

    private func openSignaling(endpoint: String, accessKey: String) async {
        await teardownConnection(resetManualFlag: false)
        guard let url = RelayCrypto.endpoint(endpoint) else { return }
        let run = generation
        isConnecting = true
        status = "Connecting to signaling…"

        let config = URLSessionConfiguration.ephemeral
        config.httpCookieStorage = nil
        let session = URLSession(configuration: config)
        urlSession = session
        let task = session.webSocketTask(with: url)
        task.maximumMessageSize = 128 * 1024
        socket = task
        task.resume()

        do {
            try await send([
                "type": "device.register",
                "version": 2,
                "deviceId": identity.deviceId,
                "publicKey": identity.publicKeyBase64,
                "name": Host.current().localizedName ?? "Mac",
                "accessKey": accessKey
            ])
            guard run == generation else { return }
            readTask = Task { [weak self] in
                do {
                    while !Task.isCancelled {
                        let message = try await task.receive()
                        guard let self, run == self.generation else { return }
                        try await self.handleMessage(message, run: run)
                    }
                } catch {
                    guard !Task.isCancelled, let self, run == self.generation else { return }
                    await self.teardownConnection(resetManualFlag: false)
                    if !self.manualOffline {
                        self.status = "Reconnecting…"
                        self.scheduleReconnect(run: run)
                    } else {
                        self.errorMessage = "Signaling disconnected: \(error.localizedDescription)"
                    }
                }
            }
        } catch {
            guard run == generation else { return }
            await teardownConnection(resetManualFlag: false)
            if !manualOffline {
                status = "Reconnecting…"
                scheduleReconnect(run: run)
            } else {
                errorMessage = "Could not reach signaling server: \(error.localizedDescription)"
            }
        }
    }

    private func scheduleReconnect(run: UUID) {
        reconnectTask?.cancel()
        reconnectTask = Task { [weak self] in
            for delay in [2, 4, 8, 12] {
                try? await Task.sleep(for: .seconds(delay))
                guard !Task.isCancelled, let self, !self.manualOffline, !self.isOnline else { return }
                await self.openSignaling(endpoint: self.lastEndpoint, accessKey: self.lastAccessKey)
                if self.isOnline { return }
            }
            guard !Task.isCancelled, let self, !self.manualOffline, !self.isOnline else { return }
            self.status = "Offline"
            self.errorMessage = "Signaling connection lost. Click Go Online to retry."
        }
    }

    func goOffline() {
        manualOffline = true
        reconnectTask?.cancel(); reconnectTask = nil
        Task { await teardownConnection(resetManualFlag: true) }
        status = "Offline"
    }

    func stopSync() {
        manualOffline = true
        reconnectTask?.cancel(); reconnectTask = nil
        generation = UUID()
        injector.revoke()
        transfer.reset()
        bridge.stop()
        readTask?.cancel(); readTask = nil
        heartbeatTask?.cancel(); heartbeatTask = nil
        turnRefreshTask?.cancel(); turnRefreshTask = nil
        socket?.cancel(with: .normalClosure, reason: nil); socket = nil
        urlSession?.invalidateAndCancel(); urlSession = nil
        Task { await streamer.stop() }
        activeSessionId = nil
        role = nil
        peerName = nil
        peerDeviceId = nil
        controlGranted = false
        pendingRequest = nil
        pendingAuthChallenge = nil
        isOnline = false
        isConnecting = false
        status = "Offline"
    }

    private func teardownConnection(resetManualFlag: Bool) async {
        if resetManualFlag { manualOffline = true }
        generation = UUID()
        await endSessionLocal()
        readTask?.cancel(); readTask = nil
        heartbeatTask?.cancel(); heartbeatTask = nil
        turnRefreshTask?.cancel(); turnRefreshTask = nil
        socket?.cancel(with: .normalClosure, reason: nil); socket = nil
        urlSession?.invalidateAndCancel(); urlSession = nil
        isOnline = false
        isConnecting = false
        if resetManualFlag { status = "Offline" }
    }

    func requestSession(targetDeviceId: String, requestControl: Bool, password: String = "", unattended: Bool = false) async {
        let clean = targetDeviceId.filter(\.isNumber)
        guard clean.count == 9 else {
            errorMessage = "Enter a valid 9-digit Deskany Device ID."
            return
        }
        connectPassword = password
        let mode = unattended ? "unattended" : (password.isEmpty ? "interactive" : "password")
        do {
            try await send([
                "type": "session.request",
                "targetDeviceId": clean,
                "authMode": mode,
                "permissions": ["view": true, "control": requestControl]
            ])
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    func requestScreenRecordingPermission() {
        _ = CGRequestScreenCaptureAccess()
        refreshPermissions()
        openScreenRecordingSettings()
    }

    func openScreenRecordingSettings() {
        if let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture") {
            NSWorkspace.shared.open(url)
        }
    }

    func openAccessibilitySettings() {
        _ = MacInputInjector.promptAccessibilityIfNeeded()
        if let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility") {
            NSWorkspace.shared.open(url)
        }
        refreshPermissions()
    }

    @discardableResult
    func refreshPermissions() -> Bool {
        let screenOk = CGPreflightScreenCaptureAccess()
        hasScreenRecordingPermission = screenOk
        hasAccessibilityPermission = MacInputInjector.hasAccessibilityPermission
        if screenOk && !displays.isEmpty {
            displayLoadError = nil
        }
        return screenOk
    }

    func recheckPermissionsAndDisplays() async {
        refreshPermissions()
        _ = await refreshDisplays()
    }

    @discardableResult
    func refreshDisplays() async -> Bool {
        refreshPermissions()
        do {
            let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
            displays = content.displays
            if !displays.contains(where: { $0.displayID == selectedDisplay }) {
                selectedDisplay = displays.first?.displayID ?? 0
            }
            if !displays.isEmpty {
                hasScreenRecordingPermission = true
                displayLoadError = nil
                return true
            }
            displayLoadError = "No active display is available for screen recording."
            return false
        } catch {
            refreshPermissions()
            displayLoadError = screenRecordingHelpMessage(error: error)
            return false
        }
    }

    private func screenRecordingHelpMessage(error: Error?) -> String {
        let detail = error.map { " (\($0.localizedDescription))" } ?? ""
        return "Screen Recording permission is not enabled for this build of Deskany\(detail). Open System Settings → Privacy & Security → Screen & System Audio Recording (not General → Sharing → Screen Sharing). If Deskany is already toggled on after an update, toggle it off & back on, then Quit & Reopen Deskany."
    }

    func approveRequest(allowControl: Bool, trustPeer: Bool = false) async {
        guard let req = pendingRequest else { return }
        if displays.isEmpty {
            _ = await refreshDisplays()
        }
        guard !displays.isEmpty else {
            errorMessage = displayLoadError ?? screenRecordingHelpMessage(error: nil)
            return
        }
        pendingRequest = nil
        if trustPeer && !req.fromPublicKey.isEmpty {
            trustedStore.trustDevice(deviceId: req.fromDeviceId, publicKey: req.fromPublicKey, name: req.fromName)
            refreshSecuritySnapshot()
        }
        let grantControl = allowControl && req.requestedControl
        if grantControl && !MacInputInjector.hasAccessibilityPermission {
            _ = MacInputInjector.promptAccessibilityIfNeeded()
            refreshPermissions()
        }
        if grantControl {
            injector.authorize(displayID: selectedDisplay)
        } else {
            injector.revoke()
        }
        trustedStore.appendAudit("session.approved_interactive", details: ["peer": req.fromDeviceId, "control": "\(grantControl)"])
        refreshSecuritySnapshot()
        do {
            try await send([
                "type": "session.approve",
                "sessionId": req.id,
                "permissions": ["view": true, "control": grantControl]
            ])
        } catch {
            injector.revoke()
            errorMessage = error.localizedDescription
        }
    }

    func declineRequest() async {
        guard let req = pendingRequest else { return }
        pendingRequest = nil
        try? await send(["type": "session.reject", "sessionId": req.id])
        status = isOnline ? "Online · Ready" : "Offline"
    }

    func revokeControl() async {
        guard let sessionId = activeSessionId, role == "host" else { return }
        controlGranted = false
        injector.revoke()
        bridge.updatePermissions(allowControl: false)
        try? await send([
            "type": "session.permissions_update",
            "sessionId": sessionId,
            "permissions": ["view": true, "control": false]
        ])
    }

    func switchDisplay(to displayID: CGDirectDisplayID) async {
        if role == "controller" {
            selectedDisplay = displayID
            bridge.requestMonitorSwitch(displayID: Int(displayID))
            return
        }
        if role == "host" {
            await switchHostDisplay(to: displayID)
        }
    }

    private func switchHostDisplay(to displayID: CGDirectDisplayID) async {
        if let content = try? await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true) {
            displays = content.displays
        }
        guard let target = displays.first(where: { $0.displayID == displayID }) else { return }
        selectedDisplay = target.displayID
        injector.updateDisplay(target.displayID)
        try? await streamer.switchDisplay(target, maxWidth: qualityPreset.maxWidth, maxHeight: qualityPreset.maxHeight, fps: qualityPreset.targetFPS)
        sendHostMonitorList()
    }

    private func sendHostMonitorList() {
        let list = displays.map { d in
            ["id": Int(d.displayID), "name": "Display \(d.displayID)", "width": d.width, "height": d.height] as [String: Any]
        }
        bridge.sendMonitorsList(list, activeId: Int(selectedDisplay))
    }

    private func reconfigureStreamerQuality() async {
        guard role == "host", let display = displays.first(where: { $0.displayID == selectedDisplay }) else { return }
        let capFps = (isRelayedPath && qualityPreset == .auto) ? 30 : qualityPreset.targetFPS
        let jpegQ: CGFloat = (isRelayedPath && qualityPreset == .auto) ? 0.55 : (qualityPreset == .performance ? 0.52 : (qualityPreset == .quality ? 0.80 : 0.65))
        await streamer.updateQuality(
            display: display,
            maxWidth: qualityPreset.maxWidth,
            maxHeight: qualityPreset.maxHeight,
            fps: capFps,
            quality: jpegQ
        )
    }

    private func scheduleTurnRefresh(expiresAt: TimeInterval?, run: UUID) {
        turnRefreshTask?.cancel()
        guard let exp = expiresAt, exp > 0 else { return }
        turnExpiresAt = exp
        let delay = max(15.0, exp - Date().timeIntervalSince1970 - 120.0)
        turnRefreshTask = Task { [weak self] in
            try? await Task.sleep(for: .seconds(delay))
            guard !Task.isCancelled, let self, run == self.generation, self.isOnline else { return }
            try? await self.send(["type": "turn.credentials"])
        }
    }

    func disconnectSession() async {
        if let sessionId = activeSessionId {
            try? await send(["type": "session.disconnect", "sessionId": sessionId])
        }
        await endSessionLocal()
        status = isOnline ? "Online · Ready" : "Offline"
    }

    private func endSessionLocal() async {
        await streamer.stop()
        injector.revoke()
        transfer.reset()
        bridge.stop()
        activeSessionId = nil
        role = nil
        peerName = nil
        peerDeviceId = nil
        controlGranted = false
        pendingRequest = nil
        pendingAuthChallenge = nil
        remoteMonitors = []
        stats = WebRTCStats()
    }

    private func send(_ object: [String: Any]) async throws {
        guard let socket else { throw RelayError.message("Signaling server is disconnected.") }
        let data = try JSONSerialization.data(withJSONObject: object)
        guard let text = String(data: data, encoding: .utf8) else { throw RelayError.message("Invalid JSON.") }
        try await socket.send(.string(text))
    }

    private func handleMessage(_ message: URLSessionWebSocketTask.Message, run: UUID) async throws {
        guard case .string(let text) = message,
              let object = try JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: Any],
              let type = object["type"] as? String else { return }

        switch type {
        case "device.challenge":
            guard let nonce = object["nonce"] as? String else { return }
            status = "Authenticating…"
            let signature = try identity.signChallenge(nonce: nonce)
            try await send(["type": "device.auth", "signature": signature])

        case "device.registered":
            isConnecting = false
            isOnline = true
            status = "Online · Ready"
            iceServers = object["iceServers"] as? [[String: Any]] ?? []
            scheduleTurnRefresh(expiresAt: object["turnExpiresAt"] as? TimeInterval, run: run)
            let intervalMs = max(5000, object["heartbeatIntervalMs"] as? Int ?? 20_000)
            heartbeatTask?.cancel()
            heartbeatTask = Task { [weak self] in
                while !Task.isCancelled {
                    try? await Task.sleep(for: .milliseconds(intervalMs))
                    guard !Task.isCancelled, let self, run == self.generation else { return }
                    try? await self.send(["type": "device.heartbeat"])
                }
            }

        case "turn.credentials":
            if let servers = object["iceServers"] as? [[String: Any]] {
                iceServers = servers
                bridge.updateIceServers(servers)
            }
            scheduleTurnRefresh(expiresAt: object["expiresAt"] as? TimeInterval, run: run)

        case "session.pending":
            activeSessionId = object["sessionId"] as? String
            role = "controller"
            peerDeviceId = object["targetDeviceId"] as? String
            peerName = object["targetName"] as? String ?? "Remote"
            status = "Awaiting approval from \(peerName ?? "host")…"

        case "session.request":
            guard let id = object["sessionId"] as? String else { return }
            let displayOk = await refreshDisplays()

            let perms = object["permissions"] as? [String: Any]
            let req = PendingSessionRequest(
                id: id,
                fromDeviceId: object["fromDeviceId"] as? String ?? "",
                fromPublicKey: object["fromPublicKey"] as? String ?? "",
                fromName: object["fromName"] as? String ?? "Computer",
                authMode: object["authMode"] as? String ?? "interactive",
                requestedControl: perms?["control"] as? Bool ?? false
            )

            // Handle automated session-password or unattended challenge-response
            if req.authMode == "password", let pwInfo = sessionPasswords.activeInfo() {
                guard displayOk else {
                    errorMessage = displayLoadError ?? screenRecordingHelpMessage(error: nil)
                    try? await send([
                        "type": "session.reject",
                        "sessionId": id,
                        "reason": "Host Screen Recording permission is not enabled in macOS Privacy & Security → Screen & System Audio Recording."
                    ])
                    return
                }
                let nonce = PBKDF2Helper.randomHex(byteCount: 32)
                pendingAuthChallenge = (req, nonce, "password")
                try? await send([
                    "type": "session.auth_challenge",
                    "sessionId": req.id,
                    "nonce": nonce,
                    "salt": pwInfo.salt,
                    "method": "password"
                ])
                return
            }
            if req.authMode == "unattended", trustedStore.config.enabled {
                guard displayOk else {
                    errorMessage = displayLoadError ?? screenRecordingHelpMessage(error: nil)
                    try? await send([
                        "type": "session.reject",
                        "sessionId": id,
                        "reason": "Host Screen Recording permission is not enabled in macOS Privacy & Security → Screen & System Audio Recording."
                    ])
                    return
                }
                let nonce = PBKDF2Helper.randomHex(byteCount: 32)
                let method = trustedStore.config.passwordSalt != nil ? "unattended_password" : "unattended_key"
                pendingAuthChallenge = (req, nonce, method)
                var msg: [String: Any] = [
                    "type": "session.auth_challenge",
                    "sessionId": req.id,
                    "nonce": nonce,
                    "method": method
                ]
                if let salt = trustedStore.config.passwordSalt { msg["salt"] = salt }
                try? await send(msg)
                return
            }

            pendingRequest = req
            status = displayOk ? "Incoming connection request…" : "Incoming request · Enable Screen Recording to share"

        case "session.auth_challenge":
            guard let sessionId = object["sessionId"] as? String,
                  let fromId = object["fromDeviceId"] as? String,
                  let nonce = object["nonce"] as? String,
                  let method = object["method"] as? String else { return }
            let proof: String
            if method == "unattended_key" {
                proof = (try? identity.signUnattendedChallenge(sessionId: sessionId, targetDeviceId: fromId, nonce: nonce)) ?? ""
            } else {
                let salt = object["salt"] as? String ?? ""
                proof = PBKDF2Helper.computeProofHex(password: connectPassword, saltHex: salt, nonce: nonce)
            }
            try? await send([
                "type": "session.auth_response",
                "sessionId": sessionId,
                "proof": proof,
                "method": method
            ])

        case "session.auth_response":
            guard let pending = pendingAuthChallenge,
                  pending.req.id == object["sessionId"] as? String,
                  let proof = object["proof"] as? String else { return }
            pendingAuthChallenge = nil
            let req = pending.req

            let ok: Bool
            let reason: String?
            let allowCtrl: Bool
            if pending.method == "password" {
                let res = sessionPasswords.verifyProof(fromDeviceId: req.fromDeviceId, nonce: pending.nonce, proofHex: proof)
                ok = res.ok; reason = res.reason; allowCtrl = req.requestedControl
            } else if pending.method == "unattended_key" {
                ok = trustedStore.verifyTrustedSignature(
                    deviceId: req.fromDeviceId,
                    publicKeyBase64: req.fromPublicKey,
                    hostDeviceId: identity.deviceId,
                    sessionId: req.id,
                    nonce: pending.nonce,
                    signatureBase64: proof
                )
                reason = ok ? nil : "Device is not trusted for unattended access."
                allowCtrl = trustedStore.config.allowControl && req.requestedControl
            } else {
                let res = trustedStore.verifyUnattendedPassword(fromDeviceId: req.fromDeviceId, nonce: pending.nonce, proofHex: proof)
                ok = res.ok; reason = res.reason
                allowCtrl = trustedStore.config.allowControl && req.requestedControl
            }
            refreshSecuritySnapshot()

            if !ok {
                try? await send(["type": "session.reject", "sessionId": req.id, "reason": reason ?? "Authentication failed."])
                return
            }

            if displays.isEmpty {
                _ = await refreshDisplays()
            }
            if displays.isEmpty {
                errorMessage = displayLoadError ?? screenRecordingHelpMessage(error: nil)
                try? await send([
                    "type": "session.reject",
                    "sessionId": req.id,
                    "reason": "Host Screen Recording permission is not enabled in macOS Privacy & Security → Screen & System Audio Recording."
                ])
                return
            }

            if allowCtrl { injector.authorize(displayID: selectedDisplay) } else { injector.revoke() }
            try? await send([
                "type": "session.approve",
                "sessionId": req.id,
                "permissions": ["view": true, "control": allowCtrl]
            ])

        case "session.approved":
            guard let sessionId = object["sessionId"] as? String,
                  let r = object["role"] as? String else { return }
            activeSessionId = sessionId
            role = r
            peerName = object["peerName"] as? String ?? "Peer"
            peerDeviceId = object["peerDeviceId"] as? String
            let perms = object["permissions"] as? [String: Any]
            controlGranted = perms?["control"] as? Bool ?? false
            if let servers = object["iceServers"] as? [[String: Any]] {
                iceServers = servers
            }
            if let exp = object["turnExpiresAt"] as? TimeInterval {
                scheduleTurnRefresh(expiresAt: exp, run: run)
            }
            isRelayedPath = false
            status = policy == .relay ? "Connecting through relay…" : "Negotiating direct connection…"
            bridge.startSession(role: r, iceServers: iceServers, policy: policy.rawValue, quality: qualityPreset.rawValue, allowControl: controlGranted)
            if r == "host" {
                await startHostStream()
            }

        case "session.reject":
            await endSessionLocal()
            status = isOnline ? "Online · Ready" : "Offline"
            errorMessage = object["message"] as? String ?? "The remote host declined the connection request."

        case "session.cancel":
            pendingRequest = nil
            pendingAuthChallenge = nil
            status = isOnline ? "Online · Ready" : "Offline"

        case "session.permissions_update":
            let perms = object["permissions"] as? [String: Any]
            controlGranted = perms?["control"] as? Bool ?? false
            if role == "host" && !controlGranted { injector.revoke() }
            bridge.updatePermissions(allowControl: controlGranted)

        case "session.disconnected", "session.timeout":
            await endSessionLocal()
            status = isOnline ? "Online · Ready" : "Offline"

        case "session.error", "error":
            await endSessionLocal()
            status = isOnline ? "Online · Ready" : "Offline"
            errorMessage = object["message"] as? String ?? "Signaling error."

        case "webrtc.offer", "webrtc.answer", "webrtc.ice_candidate":
            bridge.handleRemoteSignal(type: type, payload: object)

        default:
            break
        }
    }

    private func startHostStream() async {
        if displays.isEmpty {
            _ = await refreshDisplays()
        }
        guard let display = displays.first(where: { $0.displayID == selectedDisplay }) ?? displays.first else {
            errorMessage = displayLoadError ?? "No display available. Enable Screen Recording in System Settings → Privacy & Security → Screen & System Audio Recording."
            return
        }
        selectedDisplay = display.displayID
        do {
            try await streamer.start(
                display: display,
                maxWidth: qualityPreset.maxWidth,
                maxHeight: qualityPreset.maxHeight,
                fps: qualityPreset.targetFPS,
                quality: qualityPreset == .performance ? 0.52 : (qualityPreset == .quality ? 0.80 : 0.65)
            )
            sendHostMonitorList()
        } catch {
            refreshPermissions()
            errorMessage = "Could not start ScreenCaptureKit stream: \(error.localizedDescription)"
        }
    }
}
