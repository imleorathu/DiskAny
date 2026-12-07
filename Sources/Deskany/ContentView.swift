import SwiftUI
import AppKit

struct ContentView: View {
    @Bindable var model: SessionModel
    @Bindable var relay: RelayModel
    @Bindable var v2: SignalingV2Model
    @State private var pairingCode = ""
    @State private var tab = "Internet"
    private let accent = Color(red: 0.88, green: 0.22, blue: 0.23)

    var body: some View {
        HStack(spacing: 0) {
            sidebar
            VStack(alignment: .leading, spacing: 0) {
                header
                Divider()
                ScrollView {
                    VStack(alignment: .leading, spacing: 28) {
                        if tab == "Internet" { InternetView(relay: relay, v2: v2) }
                        else if tab == "How it works" { guide }
                        else if model.connectedName != nil { viewer }
                        else { connection }
                    }.padding(32)
                }
                footer
            }
        }
        .background(Color(nsColor: .windowBackgroundColor))
        .tint(accent)
        .onChange(of: relay.isActive) { _, active in if active { model.stop() } }
        .onChange(of: model.active) { _, active in if active { relay.stop(); v2.stopSync() } }
        .onChange(of: v2.activeSessionId) { _, sid in if sid != nil { model.stop() } }
        .alert("Allow screen viewing?", isPresented: Binding(get: { model.pendingName != nil }, set: { if !$0 { model.respond(allow: false) } })) {
            Button("Decline", role: .cancel) { model.respond(allow: false) }
            Button("Allow viewing") { model.respond(allow: true) }
        } message: {
            Text("\(model.pendingName ?? "A nearby Mac") entered your pairing code and wants to see your selected display. Everything on that display will be visible until you stop sharing.")
        }
        .alert("Deskany", isPresented: Binding(get: { model.errorMessage != nil }, set: { if !$0 { model.errorMessage = nil } })) {
            Button("OK") { model.errorMessage = nil }
            Button("Open Privacy Settings") { openPrivacy() }
        } message: { Text(model.errorMessage ?? "") }
    }

    private var sidebar: some View {
        VStack(alignment: .leading, spacing: 30) {
            HStack(spacing: 10) {
                Image(systemName: "rectangle.on.rectangle.angled").font(.title2.bold()).foregroundStyle(accent)
                Text("deskany").font(.system(size: 26, weight: .bold, design: .rounded))
            }.padding(.top, 28)
            VStack(spacing: 8) {
                nav("Internet", icon: "network")
                nav("Nearby", icon: "display.2")
                nav("How it works", icon: "questionmark.circle")
            }
            Spacer()
            VStack(alignment: .leading, spacing: 8) {
                Image(systemName: "lock.shield").font(.title2).foregroundStyle(accent)
                Text("Your screen.\nYour permission.").font(.headline)
                Text("Every session starts with your approval.").font(.caption).foregroundStyle(.secondary)
            }.padding(16).frame(maxWidth: .infinity, alignment: .leading)
                .background(.primary.opacity(0.035), in: RoundedRectangle(cornerRadius: 14))
            Text("DESKANY  /  0.2.0").font(.system(size: 10, weight: .medium, design: .monospaced)).foregroundStyle(.tertiary)
        }.padding(20).frame(width: 192).background(.primary.opacity(0.025))
    }

    private func nav(_ title: String, icon: String) -> some View {
        Button { tab = title } label: {
            Label(title, systemImage: icon).font(.system(size: 13, weight: .medium))
                .frame(maxWidth: .infinity, alignment: .leading).padding(12)
                .background(tab == title ? accent.opacity(0.10) : .clear, in: RoundedRectangle(cornerRadius: 9))
                .foregroundStyle(tab == title ? accent : .primary)
        }.buttonStyle(.plain)
    }

    private var header: some View {
        HStack {
            VStack(alignment: .leading, spacing: 4) {
                Text(tab != "How it works" ? "Remote workspace" : "A little closer, from anywhere nearby").font(.headline)
                Text(model.deviceName).font(.caption).foregroundStyle(.secondary)
            }
            Spacer()
            Label((model.connectedName != nil || relay.connectedName != nil) ? "Session active" : (tab == "Internet" ? "Internet relay" : "Local network"), systemImage: model.connectedName != nil ? "circle.fill" : "wifi")
                .font(.caption).foregroundStyle(model.connectedName != nil ? .green : .secondary)
                .padding(.horizontal, 12).padding(.vertical, 7)
                .background(.primary.opacity(0.04), in: Capsule())
        }.padding(.horizontal, 32).padding(.vertical, 22)
    }

    private var connection: some View {
        VStack(alignment: .leading, spacing: 26) {
            VStack(alignment: .leading, spacing: 10) {
                Text("A shared screen.\nA simpler connection.").font(.system(size: 34, weight: .semibold)).tracking(-1)
                Text("Help someone out, or bring another Mac into view.").font(.system(size: 14)).foregroundStyle(.secondary)
            }
            HStack(alignment: .top, spacing: 18) {
                card {
                    Label("SHARE THIS MAC", systemImage: "arrow.up.right").font(.system(size: 11, weight: .bold)).foregroundStyle(accent)
                    Text("Let someone see\nyour screen").font(.title2.weight(.semibold))
                    Text("Start sharing, then give your pairing code to someone you trust.").font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                    if model.isHosting {
                        Text(model.code).font(.system(size: 36, weight: .medium, design: .monospaced)).tracking(5).textSelection(.enabled)
                            .accessibilityLabel("Pairing code \(model.code)")
                        Button("Copy pairing code", systemImage: "doc.on.doc") {
                            NSPasteboard.general.clearContents(); NSPasteboard.general.setString(model.code, forType: .string)
                        }.buttonStyle(.borderless)
                        Text("Waiting for a viewer. You will approve the request before sharing starts.").font(.caption).foregroundStyle(.secondary)
                        Button("Stop sharing", role: .destructive) { model.stop() }.buttonStyle(.bordered)
                    } else {
                        Spacer(minLength: 10)
                        Button { Task { await model.startHosting() } } label: {
                            Label("Start sharing", systemImage: "display.and.arrow.up").frame(maxWidth: .infinity).padding(.vertical, 7)
                        }.buttonStyle(.borderedProminent).disabled(model.active)
                        Text("macOS will ask for screen recording access.").font(.caption).foregroundStyle(.tertiary)
                    }
                }
                card {
                    Label("CONNECT TO A MAC", systemImage: "arrow.down.left").font(.system(size: 11, weight: .bold)).foregroundStyle(accent)
                    Text("A remote screen,\nright here").font(.title2.weight(.semibold))
                    Text("Find a nearby Mac and enter the code shown on its screen.").font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                    TextField("6-digit pairing code", text: $pairingCode).textFieldStyle(.roundedBorder)
                        .onChange(of: pairingCode) { _, value in pairingCode = String(value.filter { $0.isASCII && $0.isNumber }.prefix(6)) }
                        .disabled(model.isConnecting)
                    Button { model.browse() } label: {
                        Label(model.isBrowsing ? "Search again" : "Find nearby Macs", systemImage: "magnifyingglass").frame(maxWidth: .infinity).padding(.vertical, 7)
                    }.buttonStyle(.bordered).disabled(model.isHosting || model.isConnecting)
                    Text("Both Macs need Deskany and the same network.").font(.caption).foregroundStyle(.tertiary)
                }
            }
            if model.isHosting && !model.displays.isEmpty {
                Picker("Display to share", selection: $model.selectedDisplay) {
                    ForEach(model.displays, id: \.displayID) { display in
                        Text("Display \(display.displayID) · \(display.width) × \(display.height)").tag(display.displayID)
                    }
                }.frame(maxWidth: 400)
            }
            if model.isBrowsing {
                VStack(alignment: .leading, spacing: 14) {
                    HStack {
                        Text("NEARBY MACS").font(.system(size: 11, weight: .bold)).foregroundStyle(.secondary)
                        Spacer()
                        Button("Cancel") { model.stop() }.buttonStyle(.borderless)
                    }
                    if model.nearby.isEmpty {
                        HStack(spacing: 12) {
                            ProgressView().controlSize(.small)
                            Text("Looking for Macs that are sharing…").foregroundStyle(.secondary)
                        }.padding(.vertical, 15)
                    }
                    ForEach(model.nearby, id: \.self) { peer in
                        HStack(spacing: 14) {
                            Image(systemName: "desktopcomputer").font(.title2).foregroundStyle(.secondary)
                            VStack(alignment: .leading, spacing: 4) {
                                Text(peer.displayName).font(.headline)
                                Text("Available for screen viewing").font(.caption).foregroundStyle(.secondary)
                            }
                            Spacer()
                            Button("Connect") { model.connect(to: peer, code: pairingCode) }
                                .disabled(!Wire.validCode(pairingCode) || model.isConnecting)
                        }.padding(16).background(.primary.opacity(0.035), in: RoundedRectangle(cornerRadius: 12))
                    }
                }
            }
            if !model.active {
                Label("Built for a direct connection. No account required.", systemImage: "point.3.connected.trianglepath.dotted")
                    .font(.caption).foregroundStyle(.secondary)
            }
        }
    }

    private func card<Content: View>(@ViewBuilder content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: 17, content: content)
            .padding(24).frame(maxWidth: .infinity, minHeight: 310, alignment: .topLeading)
            .background(Color(nsColor: .controlBackgroundColor), in: RoundedRectangle(cornerRadius: 18))
            .overlay(RoundedRectangle(cornerRadius: 18).strokeBorder(.primary.opacity(0.07)))
    }

    private var viewer: some View {
        VStack(alignment: .leading, spacing: 20) {
            HStack {
                VStack(alignment: .leading, spacing: 6) {
                    Text(model.isHosting ? "You’re sharing your screen" : (model.connectedName ?? "Remote Mac")).font(.title2.bold())
                    Text(model.isHosting ? "Your selected display is visible to \(model.connectedName ?? "the viewer")." : "View only · Remote input is disabled").foregroundStyle(.secondary)
                }
                Spacer()
                Button("End session", role: .destructive) { model.stop() }.buttonStyle(.borderedProminent)
            }
            ZStack {
                RoundedRectangle(cornerRadius: 16).fill(Color.black.opacity(0.92))
                if let image = model.image {
                    Image(nsImage: image).resizable().aspectRatio(contentMode: .fit).padding(8)
                } else {
                    VStack(spacing: 18) {
                        Image(systemName: model.isHosting ? "display.and.arrow.up" : "display").font(.system(size: 56, weight: .ultraLight))
                        Text(model.isHosting ? "Screen sharing is active" : "Waiting for the first frame…").font(.headline)
                        if model.isHosting { Text("Use the End session button or menu bar to stop at any time.").font(.caption) }
                    }.foregroundStyle(.white.opacity(0.8))
                }
            }.frame(minHeight: 360)
            if model.isHosting {
                HStack {
                    Text("Image quality").font(.caption)
                    Slider(value: $model.quality, in: 0.25...0.85).frame(width: 180)
                    Text("\(Int(model.quality * 100))%").monospacedDigit().font(.caption).foregroundStyle(.secondary)
                }
            }
            Label("Encrypted connection · \(model.frames) frames \(model.isHosting ? "sent" : "received")", systemImage: "lock.fill").font(.caption).foregroundStyle(.secondary)
        }
    }

    private var guide: some View {
        VStack(alignment: .leading, spacing: 25) {
            Text("Three steps. One shared screen.").font(.largeTitle.bold())
            instructions("01", "Start on the host Mac", "Choose Start sharing and allow screen recording when macOS asks. Select the display you want to share.")
            instructions("02", "Pair the second Mac", "On the same local network, open Deskany on the viewer Mac. Enter the host’s six-digit code, find nearby Macs, and select Connect.")
            instructions("03", "Approve and share", "The host approves the request. The viewer can see the selected display. Either person can end the session at any time.")
            Divider()
            Text("Use Internet mode to share between macOS, Windows, and Linux through the same self-hosted relay. Create an invitation on the host, enter its private key on the viewer, and approve the request on the host. Nearby mode supports Mac-to-Mac sharing on a local network. This version does not connect to AnyDesk IDs or servers. Remote input, audio, file transfer, and unattended access are not included.").foregroundStyle(.secondary)
            Button("Open Screen Recording settings", action: openPrivacy)
        }
    }

    private func instructions(_ number: String, _ title: String, _ detail: String) -> some View {
        HStack(alignment: .top, spacing: 20) {
            Text(number).font(.title2.monospaced()).foregroundStyle(accent)
            VStack(alignment: .leading, spacing: 8) {
                Text(title).font(.headline)
                Text(detail).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            }
        }
    }

    private var footer: some View {
        HStack {
            Circle().fill((model.connectedName != nil || v2.activeSessionId != nil) ? .green : accent).frame(width: 6, height: 6)
            Text(v2.isOnline ? v2.status : (relay.isActive ? relay.status : model.status)).font(.caption)
            Spacer()
            Text("Permission comes first").font(.caption).foregroundStyle(.tertiary)
        }.padding(.horizontal, 32).padding(.vertical, 14).background(.primary.opacity(0.025))
    }

    private func openPrivacy() {
        if let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture") { NSWorkspace.shared.open(url) }
    }
}
