import Foundation
import CryptoKit

nonisolated enum RelayCrypto {
    static let aad = Data("deskany-v1:frame".utf8)
    static func validToken(_ token: String) -> Bool {
        token.utf8.count == 64 && token.utf8.allSatisfy { (48...57).contains($0) || (97...102).contains($0) }
    }
    static func newToken() -> String {
        SymmetricKey(size: .bits256).withUnsafeBytes { bytes in bytes.map { String(format: "%02x", $0) }.joined() }
    }
    static func room(_ token: String) -> String {
        SHA256.hash(data: Data(token.utf8)).map { String(format: "%02x", $0) }.joined()
    }
    static func key(_ token: String) -> SymmetricKey {
        SymmetricKey(data: SHA256.hash(data: Data((token + ":deskany-frame-v1").utf8)))
    }
    static func endpoint(_ input: String) -> URL? {
        guard let url = URL(string: input), url.path == "/relay", url.user == nil, url.password == nil,
              url.query == nil, url.fragment == nil, let host = url.host, !host.isEmpty else { return nil }
        let local = ["localhost", "127.0.0.1", "[::1]", "::1"].contains(host)
        guard url.scheme == "wss" || (url.scheme == "ws" && local) else { return nil }
        return url
    }
    static func seal(_ jpeg: Data, key: SymmetricKey, sequence: UInt64, nonce: AES.GCM.Nonce = AES.GCM.Nonce()) throws -> Data {
        var plain = Data((0..<8).reversed().map { UInt8(truncatingIfNeeded: sequence >> ($0 * 8)) })
        plain.append(jpeg)
        guard let combined = try AES.GCM.seal(plain, using: key, nonce: nonce, authenticating: aad).combined else { throw RelayError.invalidFrame }
        return combined
    }
    static func open(_ packed: Data, key: SymmetricKey, sequence: UInt64) throws -> Data {
        guard packed.count >= 40, packed.count <= Wire.maxFrameBytes + 36 else { throw RelayError.invalidFrame }
        let plain = try AES.GCM.open(AES.GCM.SealedBox(combined: packed), using: key, authenticating: aad)
        guard plain.count >= 12 else { throw RelayError.invalidFrame }
        let actual = plain.prefix(8).reduce(UInt64(0)) { ($0 << 8) | UInt64($1) }
        guard actual == sequence else { throw RelayError.invalidFrame }
        return plain.dropFirst(8)
    }
}

nonisolated enum RelayError: LocalizedError {
    case invalidFrame, message(String)
    var errorDescription: String? {
        switch self {
        case .invalidFrame: "An encrypted frame was invalid, out of order, or replayed."
        case .message(let text): text
        }
    }
}
