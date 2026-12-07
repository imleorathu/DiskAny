import SwiftUI
import AppKit
import UniformTypeIdentifiers

struct InternetView: View {
    @Bindable var relay: RelayModel
    @Bindable var v2: SignalingV2Model
    @AppStorage("relayEndpoint") private var endpoint = ""
    @State private var remoteDeviceId = ""
    @State private var connectPassword = ""
    @State private var useUnattended = false
    @State private var requestControl = true
    @State private var grantControl = true
    @State private var trustPeer = false
    @State private var unattendedPasswordDraft = ""
    @State private var chatDraft = ""
    @State private var showFileImporter = false
    @State private var invitation = ""
    @State private var accessKey = ""
    @State private var showServerSettings = !BuildConfig.shared.isConfigured

    var body: some View {
        VStack(alignment: .leading, spacing: 24) {
            VStack(alignment: .leading, spacing: 10) {
                Text("Different computers.\nOne shared screen.").font(.system(size: 34, weight: .semibold)).tracking(-1)
                Text("Connect Windows, Linux, and Mac over direct P2P or automatic TURN relay.").foregroundStyle(.secondary)
            }

            DisclosureGroup("Signaling & Connection Settings", isExpanded: $showServerSettings) {
                VStack(alignment: .leading, spacing: 8) {
                    TextField("wss://signal.your-domain.example/relay", text: $endpoint).textFieldStyle(.roundedBorder).disabled(v2.isOnline || relay.isActive)
                    SecureField(BuildConfig.shared.hasBundledKey ? "Configured by build (leave blank to use bundled key)" : "Server access key (if configured)", text: $accessKey).textFieldStyle(.roundedBorder).disabled(v2.isOnline || relay.isActive)
                    HStack(spacing: 12) {
                        if v2.isOnline {
                            Button("Go Offline") { v2.goOffline() }.buttonStyle(.bordered)
                        } else {
                            Button(v2.isConnecting ? "Connecting…" : "Go Online") {
                                Task { await v2.goOnline(endpoint: endpoint, accessKey: accessKey) }
                            }.buttonStyle(.borderedProminent).disabled(v2.isConnecting || relay.isActive)
                        }
                        Picker("ICE policy", selection: $v2.policy) {
                            ForEach(ICEPolicy.allCases) { p in Text(p.label).tag(p) }
                        }.frame(maxWidth: 260)
                        Picker("Quality", selection: $v2.qualityPreset) {
                            ForEach(QualityPreset.allCases) { q in Text(q.label).tag(q) }
                        }.frame(maxWidth: 230)
                    }
                    Text("For local testing: ws://127.0.0.1:8787/relay").font(.caption).foregroundStyle(.secondary)
                }.padding(.top, 8)
            }
            .onAppear {
                v2.refreshPermissions()
                if endpoint.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && !BuildConfig.shared.relayEndpoint.isEmpty {
                    endpoint = BuildConfig.shared.relayEndpoint
                }
            }

            permissionsBanner

            if v2.activeSessionId != nil && (v2.role == "host" || v2.role == "controller") {
                activeWebRTCSection
            } else {
                HStack(alignment: .top, spacing: 18) {
                    panel {
                        Label("THIS COMPUTER", systemImage: "arrow.up.right").font(.caption.bold()).foregroundStyle(.red)
                        Text("Your Device ID").font(.title2.bold())
                        Text(v2.identity.formattedId)
                            .font(.system(size: 28, weight: .bold, design: .monospaced))
                            .textSelection(.enabled)
                        Text("Share this ID with someone you trust. Generate a temporary session password or approve manually.").foregroundStyle(.secondary)
                        HStack {
                            Button("Copy ID", systemImage: "doc.on.doc") {
                                NSPasteboard.general.clearContents()
                                NSPasteboard.general.setString(v2.identity.deviceId, forType: .string)
                            }
                            Button("New Session Password") { v2.generateSessionPassword() }
                            if !v2.sessionPasswordText.isEmpty {
                                Button("Disable") { v2.clearSessionPassword() }
                            }
                        }
                        if !v2.sessionPasswordText.isEmpty {
                            HStack {
                                Text("Password: \(v2.sessionPasswordText)").font(.system(.callout, design: .monospaced).bold()).textSelection(.enabled)
                                if let exp = v2.sessionPasswordExpiresAt {
                                    Text("(exp \(exp, style: .time))").font(.caption).foregroundStyle(.secondary)
                                }
                            }
                        }
                    }
                    panel {
                        Label("CONNECT TO A COMPUTER", systemImage: "arrow.down.left").font(.caption.bold()).foregroundStyle(.red)
                        Text("Remote Device ID").font(.title2.bold())
                        Text("Enter the remote computer’s 9-digit Deskany ID to request a WebRTC session.").foregroundStyle(.secondary)
                        TextField("842 931 576", text: $remoteDeviceId).textFieldStyle(.roundedBorder)
                        SecureField("Session or Unattended Password (optional)", text: $connectPassword).textFieldStyle(.roundedBorder)
                        Toggle("Request mouse & keyboard control", isOn: $requestControl)
                        Toggle("Unattended / Trusted access", isOn: $useUnattended)
                        Button("Connect") {
                            Task { await v2.requestSession(targetDeviceId: remoteDeviceId, requestControl: requestControl, password: connectPassword, unattended: useUnattended) }
                        }.buttonStyle(.borderedProminent).disabled(!v2.isOnline || v2.activeSessionId != nil)
                    }
                }

                if let req = v2.pendingRequest {
                    VStack(alignment: .leading, spacing: 12) {
                        Text("Allow remote connection?").font(.headline)
                        Text("\(req.fromName) (ID: \(req.fromDeviceId)) wants to \(req.requestedControl ? "view and control" : "view") your screen.").foregroundStyle(.secondary)
                        if !v2.displays.isEmpty {
                            Picker("Display to share", selection: $v2.selectedDisplay) {
                                ForEach(v2.displays, id: \.displayID) { display in
                                    Text("Display \(display.displayID) · \(display.width) × \(display.height)").tag(display.displayID)
                                }
                            }.frame(maxWidth: 440)
                        } else {
                            VStack(alignment: .leading, spacing: 8) {
                                Label(v2.displayLoadError ?? "Screen Recording permission is required to share your screen.", systemImage: "exclamationmark.triangle.fill")
                                    .font(.callout)
                                    .foregroundStyle(.orange)
                                HStack {
                                    Button("Open Screen Recording Settings") { v2.requestScreenRecordingPermission() }
                                        .buttonStyle(.borderedProminent)
                                    Button("Retry Display Check") { Task { await v2.recheckPermissionsAndDisplays() } }
                                        .buttonStyle(.bordered)
                                }
                            }
                        }
                        if req.requestedControl {
                            Toggle("Allow remote mouse & keyboard control", isOn: $grantControl)
                        }
                        Toggle("Trust this device for unattended access", isOn: $trustPeer)
                        HStack {
                            Button("Approve") { Task { await v2.approveRequest(allowControl: grantControl, trustPeer: trustPeer) } }
                                .buttonStyle(.borderedProminent)
                                .disabled(v2.displays.isEmpty)
                            Button("Decline") { Task { await v2.declineRequest() } }.buttonStyle(.bordered)
                        }
                    }.padding(20).background(.red.opacity(0.05), in: RoundedRectangle(cornerRadius: 12))
                }

                Label(v2.status, systemImage: v2.isOnline ? "network" : "lock.shield").font(.callout).foregroundStyle(.secondary)
            }

            DisclosureGroup("Unattended Access & Trusted Devices") {
                unattendedSection.padding(.top, 10)
            }

            DisclosureGroup("Legacy Invitation Key mode (Protocol v1)") {
                legacySection.padding(.top, 12)
            }
        }
        .alert("Deskany Internet", isPresented: Binding(get: { (v2.errorMessage ?? relay.errorMessage) != nil }, set: { if !$0 { v2.errorMessage = nil; relay.errorMessage = nil } })) {
            Button("OK") { v2.errorMessage = nil; relay.errorMessage = nil }
        } message: { Text(v2.errorMessage ?? relay.errorMessage ?? "") }
    }

    @ViewBuilder
    private var activeWebRTCSection: some View {
        HStack {
            Label(v2.role == "host" ? "Sharing with \(v2.peerName ?? "Peer")" : "Connected to \(v2.peerName ?? "Peer")", systemImage: "display.2").font(.title2.bold())
            Spacer()
            Toggle("Sync clipboard", isOn: $v2.transfer.clipboardSyncEnabled).toggleStyle(.checkbox)
            Text(v2.controlGranted ? "View + Remote Control" : "View only")
                .font(.caption.bold()).padding(.horizontal, 10).padding(.vertical, 5)
                .background(.primary.opacity(0.07), in: Capsule())
            if v2.role == "host" && v2.controlGranted {
                Button("Revoke Control") { Task { await v2.revokeControl() } }.buttonStyle(.bordered)
            }
            Button("Disconnect", role: .destructive) { Task { await v2.disconnectSession() } }.buttonStyle(.borderedProminent)
        }

        HStack(spacing: 16) {
            statItem("Connection Type", v2.stats.connectionType)
            statItem("Latency", v2.stats.rttMs.map { "\($0) ms" } ?? "-- ms")
            statItem("Resolution", v2.stats.width > 0 ? "\(v2.stats.width) × \(v2.stats.height)" : "-- × --")
            statItem("FPS", "\(v2.stats.fps) FPS")
            statItem("Bitrate", "\(v2.stats.bitrateKbps) kbps")
            statItem("Codec / Loss", "\(v2.stats.codec) · \(v2.stats.packetsLost)")
        }
        .padding(12)
        .background(Color(nsColor: .controlBackgroundColor), in: RoundedRectangle(cornerRadius: 10))
        .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(.primary.opacity(0.07)))

        if v2.role == "host" && !v2.displays.isEmpty {
            HStack {
                Picker("Active Monitor", selection: $v2.selectedDisplay) {
                    ForEach(v2.displays, id: \.displayID) { d in
                        Text("Display \(d.displayID) · \(d.width) × \(d.height)").tag(d.displayID)
                    }
                }.frame(maxWidth: 360)
                Button("Switch Monitor") {
                    Task { await v2.switchDisplay(to: v2.selectedDisplay) }
                }
            }
        } else if v2.role == "controller" && !v2.remoteMonitors.isEmpty {
            HStack {
                Picker("Remote Monitor", selection: $v2.selectedDisplay) {
                    ForEach(v2.remoteMonitors) { m in
                        Text("\(m.name) · \(m.width) × \(m.height)").tag(CGDirectDisplayID(m.id))
                    }
                }.frame(maxWidth: 360)
                Button("Switch Monitor") {
                    Task { await v2.switchDisplay(to: v2.selectedDisplay) }
                }
            }
        }

        if v2.role == "controller" {
            WebRTCVideoView(bridge: v2.bridge)
                .frame(minHeight: 420)
                .clipShape(RoundedRectangle(cornerRadius: 14))
        } else {
            ZStack {
                RoundedRectangle(cornerRadius: 16).fill(.black.opacity(0.9))
                VStack(spacing: 14) {
                    Image(systemName: "display.and.arrow.up").font(.system(size: 48, weight: .ultraLight))
                    Text("Your selected display is being streamed via ScreenCaptureKit + WebRTC")
                    Text(v2.status).font(.caption).foregroundStyle(.secondary)
                }.foregroundStyle(.white.opacity(0.85))
            }.frame(minHeight: 200)
        }

        HStack(alignment: .top, spacing: 18) {
            panel {
                Label("CHAT & CLIPBOARD (ENCRYPTED DATACHANNEL)", systemImage: "bubble.left.and.bubble.right").font(.caption.bold()).foregroundStyle(.red)
                ScrollView {
                    VStack(alignment: .leading, spacing: 6) {
                        ForEach(v2.transfer.messages) { msg in
                            Text("\(msg.sender): \(msg.text)").font(.callout)
                        }
                    }.frame(maxWidth: .infinity, alignment: .leading)
                }.frame(height: 110)
                HStack {
                    TextField("Send a message…", text: $chatDraft).textFieldStyle(.roundedBorder)
                        .onSubmit { v2.transfer.sendChat(chatDraft); chatDraft = "" }
                    Button("Send") { v2.transfer.sendChat(chatDraft); chatDraft = "" }
                        .disabled(!v2.transfer.dataChannelOpen || chatDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
            }
            panel {
                Label("FILE TRANSFER (SHA-256 + STREAMING + RESUMABLE)", systemImage: "doc.badge.arrow.up").font(.caption.bold()).foregroundStyle(.red)
                Button("Choose & Send File") { showFileImporter = true }
                    .buttonStyle(.bordered).disabled(!v2.transfer.dataChannelOpen)
                ScrollView {
                    VStack(alignment: .leading, spacing: 6) {
                        ForEach(v2.transfer.transfers) { xfer in
                            HStack {
                                Text("\(xfer.isOutgoing ? "↑" : "↓") \(xfer.name) — \(xfer.percent)% (\(xfer.status))")
                                    .font(.caption.monospaced())
                                Spacer()
                                if ["sending", "receiving", "offering", "interrupted"].contains(xfer.status) {
                                    Button("Cancel") { v2.transfer.cancelTransfer(xfer.id) }.buttonStyle(.borderless)
                                }
                            }
                        }
                    }.frame(maxWidth: .infinity, alignment: .leading)
                }.frame(height: 110)
            }
        }
        .fileImporter(isPresented: $showFileImporter, allowedContentTypes: [.data]) { result in
            if case .success(let url) = result {
                let accessed = url.startAccessingSecurityScopedResource()
                defer { if accessed { url.stopAccessingSecurityScopedResource() } }
                v2.transfer.offerFile(at: url)
            }
        }
    }

    @ViewBuilder
    private var unattendedSection: some View {
        VStack(alignment: .leading, spacing: 12) {
            Toggle("Enable unattended access", isOn: $v2.unattendedEnabled)
            Toggle("Allow unattended mouse & keyboard control", isOn: $v2.unattendedControl)
            SecureField("Unattended password (min 8 chars, optional for trusted keys)", text: $unattendedPasswordDraft).textFieldStyle(.roundedBorder)
            HStack {
                Button("Save Unattended Settings") {
                    v2.saveUnattended(enabled: v2.unattendedEnabled, allowControl: v2.unattendedControl, newPassword: unattendedPasswordDraft)
                    unattendedPasswordDraft = ""
                }.buttonStyle(.borderedProminent)
                Button("Disable Immediately", role: .destructive) {
                    v2.disableUnattendedImmediately()
                }.buttonStyle(.bordered)
            }
            if !v2.trustedDevices.isEmpty {
                Text("Trusted Devices").font(.headline)
                ForEach(v2.trustedDevices) { dev in
                    HStack {
                        Text("\(dev.name) (\(dev.deviceId))").font(.caption.monospaced())
                        Spacer()
                        Button("Revoke") { v2.revokeTrustedDevice(dev.deviceId) }.buttonStyle(.borderless)
                    }
                }
            }
            if !v2.auditEntries.isEmpty {
                Text("Recent Access Audit Log").font(.headline)
                ScrollView {
                    VStack(alignment: .leading, spacing: 4) {
                        ForEach(v2.auditEntries, id: \.self) { entry in
                            Text(entry).font(.system(size: 11, design: .monospaced)).foregroundStyle(.secondary)
                        }
                    }.frame(maxWidth: .infinity, alignment: .leading)
                }.frame(height: 90)
            }
        }
        .padding(16)
        .background(Color(nsColor: .controlBackgroundColor), in: RoundedRectangle(cornerRadius: 12))
    }

    @ViewBuilder
    private var legacySection: some View {
        if let name = relay.connectedName {
            HStack {
                Label(relay.isHosting ? "Sharing with \(name)" : "Viewing \(name)", systemImage: "display.2").font(.title3.bold())
                Spacer()
                Button("End session", role: .destructive) { relay.stop() }.buttonStyle(.borderedProminent)
            }
            ZStack {
                RoundedRectangle(cornerRadius: 16).fill(.black.opacity(0.9))
                if let image = relay.image { Image(nsImage: image).resizable().aspectRatio(contentMode: .fit).padding(8) }
                else { Text(relay.isHosting ? "Sharing display…" : "Waiting for frame…").foregroundStyle(.white.opacity(0.8)) }
            }.frame(minHeight: 280)
        } else {
            HStack(alignment: .top, spacing: 18) {
                panel {
                    Label("SHARE THIS MAC (V1)", systemImage: "arrow.up.right").font(.caption.bold()).foregroundStyle(.red)
                    if !relay.token.isEmpty {
                        Text(relay.token).font(.system(.caption, design: .monospaced)).textSelection(.enabled)
                        Button("Copy invitation key") {
                            NSPasteboard.general.clearContents(); NSPasteboard.general.setString(relay.token, forType: .string)
                        }
                    } else {
                        Button("Create invitation") { Task { await relay.start(endpoint: endpoint.isEmpty ? BuildConfig.shared.relayEndpoint : endpoint, hosting: true, accessKey: accessKey.isEmpty ? BuildConfig.shared.accessKey : accessKey) } }
                            .buttonStyle(.bordered).disabled(relay.isActive)
                    }
                }
                panel {
                    Label("CONNECT (V1)", systemImage: "arrow.down.left").font(.caption.bold()).foregroundStyle(.red)
                    TextField("64-character invitation key", text: $invitation).textFieldStyle(.roundedBorder).disabled(relay.isActive)
                    Button("Request viewing") { Task { await relay.start(endpoint: endpoint.isEmpty ? BuildConfig.shared.relayEndpoint : endpoint, hosting: false, invitation: invitation, accessKey: accessKey.isEmpty ? BuildConfig.shared.accessKey : accessKey) } }
                        .buttonStyle(.bordered).disabled(relay.isActive)
                }
            }
            if let pending = relay.pendingName {
                HStack {
                    Text("\(pending) wants to view your display.")
                    Button("Allow viewing") { Task { await relay.respond(allow: true) } }.buttonStyle(.borderedProminent)
                    Button("Decline") { Task { await relay.respond(allow: false) } }.buttonStyle(.bordered)
                }
            }
            if relay.isActive { Button("End session", role: .destructive) { relay.stop() }.buttonStyle(.bordered) }
        }
    }

    @ViewBuilder
    private var permissionsBanner: some View {
        let screenOk = v2.hasScreenRecordingPermission && v2.displayLoadError == nil
        let axOk = v2.hasAccessibilityPermission
        if screenOk && axOk {
            HStack(spacing: 10) {
                Label("Screen Recording: Enabled", systemImage: "checkmark.shield.fill")
                    .font(.caption.bold())
                    .foregroundStyle(.green)
                Text("·").foregroundStyle(.secondary)
                Label("Accessibility (Remote Control): Enabled", systemImage: "checkmark.circle.fill")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                Spacer()
                Button("Recheck") { Task { await v2.recheckPermissionsAndDisplays() } }
                    .buttonStyle(.borderless)
                    .font(.caption)
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 8)
            .background(Color(nsColor: .controlBackgroundColor), in: RoundedRectangle(cornerRadius: 10))
            .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(.primary.opacity(0.07)))
        } else {
            VStack(alignment: .leading, spacing: 8) {
                HStack(spacing: 14) {
                    Label(
                        screenOk ? "Screen Recording: Enabled" : "Screen Recording: Not Enabled",
                        systemImage: screenOk ? "checkmark.shield.fill" : "exclamationmark.triangle.fill"
                    )
                    .font(.callout.bold())
                    .foregroundStyle(screenOk ? .green : .orange)

                    Label(
                        axOk ? "Accessibility: Enabled" : "Accessibility (for Remote Control): Not Enabled",
                        systemImage: axOk ? "checkmark.circle.fill" : "hand.raised.fill"
                    )
                    .font(.callout)
                    .foregroundStyle(axOk ? .green : .secondary)

                    Spacer()
                }
                if let err = v2.displayLoadError {
                    Text(err).font(.caption).foregroundStyle(.orange)
                } else if !screenOk {
                    Text("Enable Deskany under System Settings → Privacy & Security → Screen & System Audio Recording (not General → Sharing → Screen Sharing). If already checked after an update, toggle it off & back on, then Quit & Reopen Deskany.")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                HStack(spacing: 10) {
                    if !screenOk {
                        Button("Enable Screen Recording") { v2.requestScreenRecordingPermission() }
                            .buttonStyle(.borderedProminent)
                    }
                    Button("Screen Settings") { v2.openScreenRecordingSettings() }
                        .buttonStyle(.bordered)
                    if !axOk {
                        Button("Enable Accessibility") { v2.openAccessibilitySettings() }
                            .buttonStyle(.bordered)
                    }
                    Button("Recheck") { Task { await v2.recheckPermissionsAndDisplays() } }
                        .buttonStyle(.bordered)
                }
            }
            .padding(14)
            .background(screenOk ? Color(nsColor: .controlBackgroundColor) : Color.orange.opacity(0.08), in: RoundedRectangle(cornerRadius: 12))
            .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(screenOk ? Color.primary.opacity(0.07) : Color.orange.opacity(0.35)))
        }
    }

    private func statItem(_ title: String, _ value: String) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(title.uppercased()).font(.system(size: 10, weight: .semibold)).foregroundStyle(.secondary)
            Text(value).font(.system(.caption, design: .monospaced).bold())
        }.frame(maxWidth: .infinity, alignment: .leading)
    }

    private func panel<Content: View>(@ViewBuilder content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: 14, content: content)
            .padding(24).frame(maxWidth: .infinity, minHeight: 240, alignment: .topLeading)
            .background(Color(nsColor: .controlBackgroundColor), in: RoundedRectangle(cornerRadius: 18))
            .overlay(RoundedRectangle(cornerRadius: 18).strokeBorder(.primary.opacity(0.07)))
    }
}
