// swift-tools-version: 6.2
import PackageDescription

let package = Package(
    name: "Deskany",
    platforms: [.macOS(.v14)],
    products: [.executable(name: "Deskany", targets: ["Deskany"])],
    targets: [
        .executableTarget(name: "Deskany", swiftSettings: [
            .defaultIsolation(MainActor.self),
            .enableUpcomingFeature("NonisolatedNonsendingByDefault")
        ]),
        .testTarget(name: "DeskanyTests", dependencies: ["Deskany"])
    ]
)
