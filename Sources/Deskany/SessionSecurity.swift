import Foundation
import CryptoKit
import CommonCrypto
import Security

nonisolated enum PBKDF2Helper {
    static func deriveKey(password: String, saltHex: String, iterations: UInt32 = 60_000, keyByteCount: Int = 32) -> Data {
        let pwData = Data(password.utf8)
        let saltData = Data(saltHex.utf8)
        var derived = Data(count: keyByteCount)
        _ = derived.withUnsafeMutableBytes { outPtr in
            saltData.withUnsafeBytes { saltPtr in
                pwData.withUnsafeBytes { pwPtr in
                    CCKeyDerivationPBKDF(
                        CCPBKDFAlgorithm(kCCPBKDF2),
                        pwPtr.baseAddress?.assumingMemoryBound(to: Int8.self),
                        pwData.count,
                        saltPtr.baseAddress?.assumingMemoryBound(to: UInt8.self),
                        saltData.count,
                        CCPseudoRandomAlgorithm(kCCPRFHmacAlgSHA256),
                        iterations,
                        outPtr.baseAddress?.assumingMemoryBound(to: UInt8.self),
                        keyByteCount
                    )
                }
            }
        }
        return derived
    }

    static func computeProofHex(password: String, saltHex: String, nonce: String) -> String {
        let key = SymmetricKey(data: deriveKey(password: password, saltHex: saltHex))
        let mac = HMAC<SHA256>.authenticationCode(for: Data(nonce.utf8), using: key)
        return mac.map { String(format: "%02x", $0) }.joined()
    }

    static func constantTimeEqualHex(_ aHex: String, _ bData: Data) -> Bool {
        guard let aData = Data(hexString: aHex), aData.count == bData.count else { return false }
        var diff: UInt8 = 0
        for (x, y) in zip(aData, bData) { diff |= (x ^ y) }
        return diff == 0
    }

    static func randomHex(byteCount: Int) -> String {
        var bytes = [UInt8](repeating: 0, count: byteCount)
        _ = SecRandomCopyBytes(kSecRandomDefault, byteCount, &bytes)
        return bytes.map { String(format: "%02x", $0) }.joined()
    }
}

extension Data {
    nonisolated init?(hexString: String) {
        let clean = hexString.trimmingCharacters(in: .whitespacesAndNewlines)
        guard clean.count.isMultiple(of: 2) else { return nil }
        var out = Data(capacity: clean.count / 2)
        var idx = clean.startIndex
        while idx < clean.endIndex {
            let next = clean.index(idx, offsetBy: 2)
            guard let b = UInt8(clean[idx..<next], radix: 16) else { return nil }
            out.append(b)
            idx = next
        }
        self = out
    }
}

@MainActor
final class SessionPasswordManager {
    private(set) var activePassword: String?
    private(set) var activeSalt: String?
    private(set) var expiresAt: Date?
    private var derivedKey: Data?
    private var attempts: [String: (count: Int, lockedUntil: Date)] = [:]

    func generate(ttlSeconds: TimeInterval = 900) -> (password: String, salt: String, expiresAt: Date) {
        let alphabet = Array("ABCDEFGHJKLMNPQRSTUVWXYZ23456789abcdefghjkmnpqrstuvwxyz")
        var random = [UInt8](repeating: 0, count: 10)
        _ = SecRandomCopyBytes(kSecRandomDefault, 10, &random)
        let password = String(random.map { alphabet[Int($0) % alphabet.count] })
        let salt = PBKDF2Helper.randomHex(byteCount: 16)
        let key = PBKDF2Helper.deriveKey(password: password, saltHex: salt)
        let exp = Date().addingTimeInterval(ttlSeconds)
        activePassword = password
        activeSalt = salt
        derivedKey = key
        expiresAt = exp
        attempts.removeAll()
        return (password, salt, exp)
    }

    func clear() {
        activePassword = nil
        activeSalt = nil
        derivedKey = nil
        expiresAt = nil
        attempts.removeAll()
    }

    func activeInfo() -> (password: String, salt: String, expiresAt: Date)? {
        guard let pw = activePassword, let salt = activeSalt, let exp = expiresAt, exp > Date() else {
            clear()
            return nil
        }
        return (pw, salt, exp)
    }

    func verifyProof(fromDeviceId: String, nonce: String, proofHex: String) -> (ok: Bool, reason: String?) {
        guard let key = derivedKey, let exp = expiresAt, exp > Date() else {
            clear()
            return (false, "Temporary session password expired or not enabled.")
        }
        let now = Date()
        var rec = attempts[fromDeviceId] ?? (0, Date.distantPast)
        if rec.lockedUntil > now {
            return (false, "Too many failed password attempts. Try again later.")
        }

        let expected = Data(HMAC<SHA256>.authenticationCode(for: Data(nonce.utf8), using: SymmetricKey(data: key)))
        if PBKDF2Helper.constantTimeEqualHex(proofHex, expected) {
            attempts.removeValue(forKey: fromDeviceId)
            return (true, nil)
        }
        rec.count += 1
        if rec.count >= 5 { rec.lockedUntil = now.addingTimeInterval(300) }
        attempts[fromDeviceId] = rec
        return (false, "Incorrect session password.")
    }
}

struct TrustedDeviceRecord: Codable, Identifiable, Equatable {
    var id: String { deviceId }
    let deviceId: String
    let publicKey: String
    let name: String
    let addedAt: Date
}

struct UnattendedConfig: Codable {
    var enabled = false
    var allowControl = false
    var passwordSalt: String?
    var passwordHashHex: String?
    var trustedDevices: [TrustedDeviceRecord] = []
}

@MainActor
final class TrustedDevicesStore {
    private let baseDir: URL
    private let configURL: URL
    private let auditURL: URL
    private let keychainAccount = "deskany-unattended-config"
    private(set) var config = UnattendedConfig()
    private var attempts: [String: (count: Int, lockedUntil: Date)] = [:]

    init(directory: URL? = nil) {
        let dir = directory ?? FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first!
            .appendingPathComponent("Deskany", isDirectory: true)
        self.baseDir = dir
        self.configURL = dir.appendingPathComponent("unattended-config.json")
        self.auditURL = dir.appendingPathComponent("access-audit.log")
        self.config = load()
    }

    private func load() -> UnattendedConfig {
        if let kcData = KeychainStore.load(account: keychainAccount),
           let decoded = try? JSONDecoder().decode(UnattendedConfig.self, from: kcData) {
            return decoded
        }
        if let fileData = try? Data(contentsOf: configURL),
           let decoded = try? JSONDecoder().decode(UnattendedConfig.self, from: fileData) {
            return decoded
        }
        return UnattendedConfig()
    }

    private func save() {
        guard let encoded = try? JSONEncoder().encode(config) else { return }
        // Store sensitive unattended config in macOS Keychain when available, with 0600 fallback
        _ = KeychainStore.save(account: keychainAccount, data: encoded)
        try? FileManager.default.createDirectory(at: baseDir, withIntermediateDirectories: true)
        try? encoded.write(to: configURL, options: [.atomic])
        try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: configURL.path)
    }

    func setUnattended(enabled: Bool, allowControl: Bool, newPassword: String?) {
        config.enabled = enabled
        config.allowControl = allowControl
        if let pw = newPassword, pw.count >= 8 {
            let salt = PBKDF2Helper.randomHex(byteCount: 16)
            let derived = PBKDF2Helper.deriveKey(password: pw, saltHex: salt)
            config.passwordSalt = salt
            config.passwordHashHex = derived.map { String(format: "%02x", $0) }.joined()
        }
        save()
        appendAudit("unattended.config_updated", details: ["enabled": "\(enabled)", "control": "\(allowControl)"])
    }

    func disableImmediately() {
        config.enabled = false
        config.allowControl = false
        save()
        appendAudit("unattended.disabled_immediately")
    }

    func trustDevice(deviceId: String, publicKey: String, name: String) {
        config.trustedDevices.removeAll { $0.deviceId == deviceId }
        config.trustedDevices.append(TrustedDeviceRecord(deviceId: deviceId, publicKey: publicKey, name: String(name.prefix(80)), addedAt: Date()))
        save()
        appendAudit("device.trusted", details: ["deviceId": deviceId, "name": name])
    }

    func revokeDevice(deviceId: String) {
        config.trustedDevices.removeAll { $0.deviceId == deviceId }
        save()
        appendAudit("device.revoked", details: ["deviceId": deviceId])
    }

    func verifyTrustedSignature(deviceId: String, publicKeyBase64: String, hostDeviceId: String, sessionId: String, nonce: String, signatureBase64: String) -> Bool {
        guard config.enabled,
              config.trustedDevices.contains(where: { $0.deviceId == deviceId && $0.publicKey == publicKeyBase64 }),
              let spki = Data(base64Encoded: publicKeyBase64), spki.count > 12,
              let sig = Data(base64Encoded: signatureBase64) else {
            appendAudit("unattended.denied_key", details: ["deviceId": deviceId])
            return false
        }
        do {
            let rawPub = spki.suffix(32)
            let pubKey = try Curve25519.Signing.PublicKey(rawRepresentation: rawPub)
            let msg = Data("deskany-unattended-v2:\(sessionId):\(hostDeviceId):\(nonce)".utf8)
            let ok = pubKey.isValidSignature(sig, for: msg)
            appendAudit(ok ? "unattended.approved_key" : "unattended.denied_key", details: ["deviceId": deviceId])
            return ok
        } catch {
            return false
        }
    }

    func verifyUnattendedPassword(fromDeviceId: String, nonce: String, proofHex: String) -> (ok: Bool, reason: String?) {
        guard config.enabled, let hashHex = config.passwordHashHex, let keyData = Data(hexString: hashHex) else {
            return (false, "Unattended access is disabled.")
        }
        let now = Date()
        var rec = attempts[fromDeviceId] ?? (0, Date.distantPast)
        if rec.lockedUntil > now {
            return (false, "Too many failed unattended attempts.")
        }
        let expected = Data(HMAC<SHA256>.authenticationCode(for: Data(nonce.utf8), using: SymmetricKey(data: keyData)))
        if PBKDF2Helper.constantTimeEqualHex(proofHex, expected) {
            attempts.removeValue(forKey: fromDeviceId)
            appendAudit("unattended.approved_password", details: ["deviceId": fromDeviceId])
            return (true, nil)
        }
        rec.count += 1
        if rec.count >= 5 { rec.lockedUntil = now.addingTimeInterval(300) }
        attempts[fromDeviceId] = rec
        appendAudit("unattended.denied_password", details: ["deviceId": fromDeviceId])
        return (false, "Incorrect unattended password.")
    }

    func appendAudit(_ event: String, details: [String: String] = [:]) {
        try? FileManager.default.createDirectory(at: baseDir, withIntermediateDirectories: true)
        var entry = details
        entry["event"] = event
        entry["ts"] = ISO8601DateFormatter().string(from: Date())
        guard let data = try? JSONSerialization.data(withJSONObject: entry),
              var line = String(data: data, encoding: .utf8) else { return }
        line.append("\n")
        if !FileManager.default.fileExists(atPath: auditURL.path) {
            FileManager.default.createFile(atPath: auditURL.path, contents: nil, attributes: [.posixPermissions: 0o600])
        }
        if let fh = try? FileHandle(forWritingTo: auditURL) {
            _ = try? fh.seekToEnd()
            try? fh.write(contentsOf: Data(line.utf8))
            try? fh.close()
        }
    }

    func readAudit(limit: Int = 25) -> [String] {
        guard let text = try? String(contentsOf: auditURL, encoding: .utf8) else { return [] }
        return Array(text.split(separator: "\n").map(String.init).suffix(limit).reversed())
    }
}
