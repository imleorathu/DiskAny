import SwiftUI
import AppKit

@main
struct DeskanyApp: App {
    @NSApplicationDelegateAdaptor(AppDelegate.self) private var delegate
    @State private var model = SessionModel()
    @State private var relay = RelayModel()
    @State private var v2 = SignalingV2Model()

    var body: some Scene {
        WindowGroup {
            ContentView(model: model, relay: relay, v2: v2)
                .frame(minWidth: 920, minHeight: 650)
                .onAppear { delegate.model = model; delegate.relay = relay; delegate.v2 = v2 }
                .task {
                    let saved = UserDefaults.standard.string(forKey: "relayEndpoint") ?? ""
                    await v2.autoConnectIfConfigured(savedEndpoint: saved)
                }
        }
        .defaultSize(width: 1120, height: 760)
        .commands {
            CommandGroup(replacing: .newItem) {}
            CommandMenu("Session") {
                Button("Disconnect") { model.stop(); relay.stop(); v2.stopSync() }.keyboardShortcut("d", modifiers: [.command, .shift])
            }
        }
        MenuBarExtra("Deskany", systemImage: (model.isHosting || relay.isHosting || v2.role == "host") ? "display.and.arrow.up" : "display") {
            Text(v2.isOnline ? v2.status : (relay.isActive ? relay.status : model.status))
            Button("Stop session") { model.stop(); relay.stop(); v2.stopSync() }
            Divider()
            Button("Quit Deskany") { model.stop(); relay.stop(); v2.stopSync(); NSApp.terminate(nil) }
        }
    }
}

final class AppDelegate: NSObject, NSApplicationDelegate {
    var model: SessionModel?
    var relay: RelayModel?
    var v2: SignalingV2Model?
    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }
    func applicationWillTerminate(_ notification: Notification) { model?.stop(); relay?.stop(); v2?.stopSync() }
}
