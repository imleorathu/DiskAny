import Foundation
import CryptoKit

struct DeviceIdentity: Sendable {
    let deviceId: String
    let formattedId: String
    let publicKeyBase64: String
    private let privateKey: Curve25519.Signing.PrivateKey

    // Ed25519 SubjectPublicKeyInfo (RFC 8410) 12-byte ASN.1 header
    private static let spkiPrefix = Data([
        0x30, 0x2A, 0x30, 0x05, 0x06, 0x03, 0x2B, 0x65, 0x70, 0x03, 0x21, 0x00
    ])

    init(privateKey: Curve25519.Signing.PrivateKey = Curve25519.Signing.PrivateKey()) {
        self.privateKey = privateKey
        let spki = Self.spkiPrefix + privateKey.publicKey.rawRepresentation
        self.publicKeyBase64 = spki.base64EncodedString()
        self.deviceId = Self.deriveDeviceId(fromSPKI: spki)
        self.formattedId = Self.format(self.deviceId)
    }

    static func deriveDeviceId(fromSPKI spki: Data) -> String {
        let digest = Data(SHA256.hash(data: spki))
        let value = digest.withUnsafeBytes { ptr -> UInt32 in
            ptr.load(as: UInt32.self).bigEndian
        }
        let num = 100_000_000 + (value % 900_000_000)
        return String(num)
    }

    static func format(_ id: String) -> String {
        let digits = id.filter(\.isNumber)
        guard digits.count == 9 else { return digits }
        let a = digits.prefix(3)
        let b = digits.dropFirst(3).prefix(3)
        let c = digits.dropFirst(6)
        return "\(a) \(b) \(c)"
    }

    func signChallenge(nonce: String) throws -> String {
        let message = Data("deskany-register-v2:\(deviceId):\(nonce)".utf8)
        let signature = try privateKey.signature(for: message)
        return signature.base64EncodedString()
    }

    func signUnattendedChallenge(sessionId: String, targetDeviceId: String, nonce: String) throws -> String {
        let message = Data("deskany-unattended-v2:\(sessionId):\(targetDeviceId):\(nonce)".utf8)
        let signature = try privateKey.signature(for: message)
        return signature.base64EncodedString()
    }

    static func loadOrCreate(directory: URL? = nil) -> DeviceIdentity {
        let keychainAccount = "deskany-ed25519-identity"
        if directory == nil,
           let kcData = KeychainStore.load(account: keychainAccount),
           let record = try? JSONDecoder().decode(StoredIdentity.self, from: kcData),
           let rawKey = Data(base64Encoded: record.privateKeyBase64),
           let key = try? Curve25519.Signing.PrivateKey(rawRepresentation: rawKey) {
            return DeviceIdentity(privateKey: key)
        }

        let baseDir = directory ?? FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first!
            .appendingPathComponent("Deskany", isDirectory: true)
        let fileURL = baseDir.appendingPathComponent("device-identity.json")

        if let data = try? Data(contentsOf: fileURL),
           let record = try? JSONDecoder().decode(StoredIdentity.self, from: data),
           let rawKey = Data(base64Encoded: record.privateKeyBase64),
           let key = try? Curve25519.Signing.PrivateKey(rawRepresentation: rawKey) {
            if directory == nil { _ = KeychainStore.save(account: keychainAccount, data: data) }
            return DeviceIdentity(privateKey: key)
        }

        let created = DeviceIdentity()
        let record = StoredIdentity(
            deviceId: created.deviceId,
            privateKeyBase64: created.privateKey.rawRepresentation.base64EncodedString()
        )
        if let encoded = try? JSONEncoder().encode(record) {
            if directory == nil { _ = KeychainStore.save(account: keychainAccount, data: encoded) }
            try? FileManager.default.createDirectory(at: baseDir, withIntermediateDirectories: true)
            try? encoded.write(to: fileURL, options: [.atomic])
            try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: fileURL.path)
        }
        return created
    }

    private struct StoredIdentity: Codable {
        let deviceId: String
        let privateKeyBase64: String
    }
}
