import Foundation

struct BuildConfig: Sendable {
    let relayEndpoint: String
    let accessKey: String

    var isConfigured: Bool { !relayEndpoint.isEmpty }
    var hasBundledKey: Bool { !accessKey.isEmpty }

    static let shared = BuildConfig.load()

    static func load(from url: URL? = nil) -> BuildConfig {
        let candidate = url
            ?? Bundle.main.url(forResource: "deskany-config", withExtension: "json")
            ?? Bundle.main.bundleURL.appendingPathComponent("Contents/Resources/deskany-config.json")

        guard let data = try? Data(contentsOf: candidate),
              let decoded = try? JSONDecoder().decode(RawConfig.self, from: data) else {
            return BuildConfig(relayEndpoint: "", accessKey: "")
        }
        return BuildConfig(
            relayEndpoint: (decoded.relayEndpoint ?? "").trimmingCharacters(in: .whitespacesAndNewlines),
            accessKey: decoded.accessKey ?? ""
        )
    }

    private struct RawConfig: Decodable {
        let relayEndpoint: String?
        let accessKey: String?
    }
}
