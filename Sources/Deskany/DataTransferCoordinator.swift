import Foundation
import AppKit
import CryptoKit
import Observation

struct ChatMessage: Identifiable, Sendable {
    let id: String
    let sender: String
    let text: String
    let isOutgoing: Bool
}

struct FileTransferState: Identifiable, Sendable {
    let id: String
    let name: String
    let size: UInt64
    var done: UInt64
    let isOutgoing: Bool
    var status: String
    var percent: Int { size > 0 ? Int((Double(done) / Double(size)) * 100.0) : 100 }
}

@Observable
@MainActor
final class DataTransferCoordinator {
    static let chunkSize = 64 * 1024
    private static let headerBytes = 44
    private static let highWaterMark = 512 * 1024

    var messages: [ChatMessage] = []
    var transfers: [FileTransferState] = []
    var dataChannelOpen = false
    var clipboardSyncEnabled = true

    private struct OutgoingFile {
        let id: String
        let url: URL
        let name: String
        let size: UInt64
        let sha256: String
        var offset: UInt64
        var status: String
    }

    private struct IncomingFile {
        let id: String
        let partURL: URL
        let finalURL: URL
        let name: String
        let size: UInt64
        let sha256: String
        var received: UInt64
        var handle: FileHandle?
        var status: String
    }

    private var outgoing: [String: OutgoingFile] = [:]
    private var incoming: [String: IncomingFile] = [:]
    private var pumpTasks: [String: Task<Void, Never>] = [:]
    private var clipboardTask: Task<Void, Never>?
    private var lastClipboardChangeCount = NSPasteboard.general.changeCount
    private var lastClipboardHash = ""

    var sendText: ((_ object: [String: Any]) -> Void)?
    var sendBinary: ((_ data: Data) -> Void)?
    var getBufferedAmount: (() async -> Int)?
    var onError: ((_ message: String) -> Void)?

    func setChannelOpen(_ open: Bool) {
        dataChannelOpen = open
        if open {
            startClipboardMonitor()
            for (id, item) in outgoing where item.status == "paused" || item.status == "interrupted" {
                sendOffer(item)
                updateUI(id: id, name: item.name, size: item.size, done: item.offset, outgoing: true, status: "offering")
            }
        } else {
            stopClipboardMonitor()
            for (id, var item) in outgoing where item.status == "sending" || item.status == "offering" {
                pumpTasks[id]?.cancel()
                item.status = "interrupted"
                outgoing[id] = item
                updateUI(id: id, name: item.name, size: item.size, done: item.offset, outgoing: true, status: "interrupted")
            }
            for (id, var item) in incoming where item.status == "receiving" {
                item.status = "interrupted"
                incoming[id] = item
                updateUI(id: id, name: item.name, size: item.size, done: item.received, outgoing: false, status: "interrupted")
            }
        }
    }

    func reset() {
        stopClipboardMonitor()
        for task in pumpTasks.values { task.cancel() }
        pumpTasks.removeAll()
        for item in incoming.values { try? item.handle?.close() }
        outgoing.removeAll()
        incoming.removeAll()
        messages.removeAll()
        transfers.removeAll()
        lastClipboardHash = ""
        dataChannelOpen = false
    }

    func startClipboardMonitor() {
        stopClipboardMonitor()
        lastClipboardChangeCount = NSPasteboard.general.changeCount
        clipboardTask = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .milliseconds(800))
                guard !Task.isCancelled, let self, self.dataChannelOpen, self.clipboardSyncEnabled else { continue }
                let pb = NSPasteboard.general
                if pb.changeCount != self.lastClipboardChangeCount {
                    self.lastClipboardChangeCount = pb.changeCount
                    if let text = pb.string(forType: .string), !text.isEmpty {
                        let clipped = String(text.prefix(65_536))
                        let hash = Self.sha256HexString(Data(clipped.utf8))
                        if hash != self.lastClipboardHash {
                            self.lastClipboardHash = hash
                            self.sendText?([
                                "kind": "clipboard.sync",
                                "text": clipped,
                                "sha256": hash,
                                "sentAt": Int(Date().timeIntervalSince1970 * 1000)
                            ])
                        }
                    }
                }
            }
        }
    }

    func stopClipboardMonitor() {
        clipboardTask?.cancel()
        clipboardTask = nil
    }

    func sendChat(_ text: String) {
        let clean = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty, clean.count <= 4096, dataChannelOpen else { return }
        let id = UUID().uuidString.lowercased()
        sendText?(["kind": "chat", "id": id, "text": clean, "sentAt": Int(Date().timeIntervalSince1970 * 1000)])
        messages.append(ChatMessage(id: id, sender: "You", text: clean, isOutgoing: true))
    }

    func offerFile(at url: URL) {
        guard dataChannelOpen else { onError?("Data channel is not open."); return }
        do {
            let attrs = try FileManager.default.attributesOfItem(atPath: url.path)
            let size = (attrs[.size] as? NSNumber)?.uint64Value ?? 0
            let sha = try Self.streamingSHA256(url: url)
            let id = UUID().uuidString.lowercased()
            let name = Self.sanitize(url.lastPathComponent)
            let item = OutgoingFile(id: id, url: url, name: name, size: size, sha256: sha, offset: 0, status: "offering")
            outgoing[id] = item
            updateUI(id: id, name: name, size: size, done: 0, outgoing: true, status: "offering")
            sendOffer(item)
        } catch {
            onError?("Could not read file: \(error.localizedDescription)")
        }
    }

    func cancelTransfer(_ id: String) {
        pumpTasks[id]?.cancel()
        if var out = outgoing[id] {
            out.status = "cancelled"
            outgoing[id] = out
            updateUI(id: id, name: out.name, size: out.size, done: out.offset, outgoing: true, status: "cancelled")
        }
        if var inc = incoming[id] {
            try? inc.handle?.close()
            inc.handle = nil
            inc.status = "cancelled"
            incoming[id] = inc
            updateUI(id: id, name: inc.name, size: inc.size, done: inc.received, outgoing: false, status: "cancelled")
        }
        if dataChannelOpen {
            sendText?(["kind": "file.cancel", "transferId": id])
        }
    }

    private func sendOffer(_ item: OutgoingFile) {
        sendText?([
            "kind": "file.offer",
            "transferId": item.id,
            "name": item.name,
            "size": item.size,
            "sha256": item.sha256,
            "chunkSize": Self.chunkSize
        ])
    }

    func handleText(_ msg: [String: Any], peerName: String) {
        guard let kind = msg["kind"] as? String else { return }
        switch kind {
        case "chat":
            let id = msg["id"] as? String ?? UUID().uuidString.lowercased()
            let text = String((msg["text"] as? String ?? "").prefix(4096))
            messages.append(ChatMessage(id: id, sender: peerName, text: text, isOutgoing: false))
            sendText?(["kind": "chat.ack", "id": id])

        case "clipboard.sync":
            guard clipboardSyncEnabled, let text = msg["text"] as? String, !text.isEmpty else { return }
            let clipped = String(text.prefix(65_536))
            let hash = Self.sha256HexString(Data(clipped.utf8))
            guard hash != lastClipboardHash else { return }
            lastClipboardHash = hash
            let pb = NSPasteboard.general
            pb.clearContents()
            pb.setString(clipped, forType: .string)
            lastClipboardChangeCount = pb.changeCount

        case "file.offer":
            guard let id = msg["transferId"] as? String, id.utf8.count == 36,
                  let sha = msg["sha256"] as? String else { return }
            let name = Self.sanitize(msg["name"] as? String ?? "file")
            let size = (msg["size"] as? NSNumber)?.uint64Value ?? 0

            if var existing = incoming[id], existing.sha256 == sha {
                existing.status = "receiving"
                incoming[id] = existing
                updateUI(id: id, name: existing.name, size: existing.size, done: existing.received, outgoing: false, status: "receiving")
                sendText?(["kind": "file.accept", "transferId": id, "offset": existing.received])
                return
            }

            let downloads = FileManager.default.urls(for: .downloadsDirectory, in: .userDomainMask).first
                ?? FileManager.default.temporaryDirectory
            let dir = downloads.appendingPathComponent("Deskany", isDirectory: true)
            try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
            let partURL = dir.appendingPathComponent("\(id).part")
            let finalURL = Self.uniqueDestURL(dir: dir, name: name)
            FileManager.default.createFile(atPath: partURL.path, contents: nil)
            let handle = try? FileHandle(forWritingTo: partURL)
            let item = IncomingFile(id: id, partURL: partURL, finalURL: finalURL, name: name, size: size, sha256: sha, received: 0, handle: handle, status: "receiving")
            incoming[id] = item
            updateUI(id: id, name: name, size: size, done: 0, outgoing: false, status: "receiving")
            sendText?(["kind": "file.accept", "transferId": id, "offset": 0])

        case "file.accept":
            guard let id = msg["transferId"] as? String, var item = outgoing[id] else { return }
            let offset = min(item.size, (msg["offset"] as? NSNumber)?.uint64Value ?? 0)
            item.offset = offset
            item.status = "sending"
            outgoing[id] = item
            updateUI(id: id, name: item.name, size: item.size, done: offset, outgoing: true, status: "sending")
            pumpFile(id: id)

        case "file.complete":
            guard let id = msg["transferId"] as? String, var item = incoming[id] else { return }
            try? item.handle?.close()
            item.handle = nil
            let actual = (try? Self.streamingSHA256(url: item.partURL)) ?? ""
            let ok = (actual == item.sha256 && item.received == item.size)
            if ok {
                try? FileManager.default.moveItem(at: item.partURL, to: item.finalURL)
                item.status = "completed"
            } else {
                item.status = "corrupted"
                onError?("SHA-256 integrity check failed for \(item.name).")
            }
            incoming[id] = item
            updateUI(id: id, name: item.name, size: item.size, done: item.received, outgoing: false, status: item.status)
            sendText?(["kind": "file.verified", "transferId": id, "ok": ok])

        case "file.verified":
            guard let id = msg["transferId"] as? String, var item = outgoing[id] else { return }
            let ok = msg["ok"] as? Bool ?? false
            item.status = ok ? "completed" : "failed"
            outgoing[id] = item
            updateUI(id: id, name: item.name, size: item.size, done: item.offset, outgoing: true, status: item.status)

        case "file.cancel":
            guard let id = msg["transferId"] as? String else { return }
            pumpTasks[id]?.cancel()
            if var out = outgoing[id] {
                out.status = "cancelled"
                outgoing[id] = out
                updateUI(id: id, name: out.name, size: out.size, done: out.offset, outgoing: true, status: "cancelled")
            }
            if var inc = incoming[id] {
                try? inc.handle?.close()
                inc.handle = nil
                inc.status = "cancelled"
                incoming[id] = inc
                updateUI(id: id, name: inc.name, size: inc.size, done: inc.received, outgoing: false, status: "cancelled")
            }

        default:
            break
        }
    }

    func handleBinary(_ data: Data) {
        guard data.count >= Self.headerBytes else { return }
        guard let id = String(data: data.prefix(36), encoding: .utf8),
              var item = incoming[id], item.status == "receiving" else { return }
        let offset = data[36..<44].reduce(UInt64(0)) { ($0 << 8) | UInt64($1) }
        guard offset == item.received else { return }
        let payload = data.dropFirst(Self.headerBytes)
        guard item.received + UInt64(payload.count) <= item.size else {
            item.status = "corrupted"
            try? item.handle?.close()
            item.handle = nil
            incoming[id] = item
            updateUI(id: id, name: item.name, size: item.size, done: item.received, outgoing: false, status: "corrupted")
            return
        }
        try? item.handle?.write(contentsOf: payload)
        item.received += UInt64(payload.count)
        incoming[id] = item
        updateUI(id: id, name: item.name, size: item.size, done: item.received, outgoing: false, status: "receiving")
    }

    private func pumpFile(id: String) {
        pumpTasks[id]?.cancel()
        pumpTasks[id] = Task { [weak self] in
            guard let self, let item = self.outgoing[id],
                  let handle = try? FileHandle(forReadingFrom: item.url) else { return }
            defer { try? handle.close() }
            try? handle.seek(toOffset: item.offset)
            var offset = item.offset

            while !Task.isCancelled, let current = self.outgoing[id], current.status == "sending", offset < current.size {
                guard self.dataChannelOpen else {
                    var paused = current
                    paused.status = "interrupted"
                    self.outgoing[id] = paused
                    self.updateUI(id: id, name: paused.name, size: paused.size, done: offset, outgoing: true, status: "interrupted")
                    return
                }
                if let getBuf = self.getBufferedAmount {
                    let buffered = await getBuf()
                    if buffered > Self.highWaterMark {
                        try? await Task.sleep(for: .milliseconds(30))
                        continue
                    }
                }
                let chunk = (try? handle.read(upToCount: Self.chunkSize)) ?? Data()
                if chunk.isEmpty { break }
                var frame = Data(current.id.utf8)
                var be = offset.bigEndian
                frame.append(Data(bytes: &be, count: 8))
                frame.append(chunk)
                self.sendBinary?(frame)
                offset += UInt64(chunk.count)
                var updated = current
                updated.offset = offset
                self.outgoing[id] = updated
                self.updateUI(id: id, name: updated.name, size: updated.size, done: offset, outgoing: true, status: "sending")
            }

            if !Task.isCancelled, var finished = self.outgoing[id], finished.status == "sending", offset >= finished.size {
                finished.status = "verifying"
                self.outgoing[id] = finished
                self.updateUI(id: id, name: finished.name, size: finished.size, done: offset, outgoing: true, status: "verifying")
                self.sendText?(["kind": "file.complete", "transferId": finished.id, "sha256": finished.sha256])
            }
        }
    }

    private func updateUI(id: String, name: String, size: UInt64, done: UInt64, outgoing: Bool, status: String) {
        if let idx = transfers.firstIndex(where: { $0.id == id }) {
            transfers[idx].done = done
            transfers[idx].status = status
        } else {
            transfers.append(FileTransferState(id: id, name: name, size: size, done: done, isOutgoing: outgoing, status: status))
        }
    }

    static func sha256HexString(_ data: Data) -> String {
        SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
    }

    static func streamingSHA256(url: URL) throws -> String {
        let handle = try FileHandle(forReadingFrom: url)
        defer { try? handle.close() }
        var hasher = SHA256()
        while true {
            let chunk = try handle.read(upToCount: chunkSize) ?? Data()
            if chunk.isEmpty { break }
            hasher.update(data: chunk)
        }
        return hasher.finalize().map { String(format: "%02x", $0) }.joined()
    }

    static func uniqueDestURL(dir: URL, name: String) -> URL {
        let ext = (name as NSString).pathExtension
        let stem = (name as NSString).deletingPathExtension
        var candidate = dir.appendingPathComponent(name)
        var i = 1
        while FileManager.default.fileExists(atPath: candidate.path) {
            let nextName = ext.isEmpty ? "\(stem) (\(i))" : "\(stem) (\(i)).\(ext)"
            candidate = dir.appendingPathComponent(nextName)
            i += 1
        }
        return candidate
    }

    static func sanitize(_ name: String) -> String {
        let base = (name as NSString).lastPathComponent
        let clean = base.replacingOccurrences(of: #"[\x00-\x1f\x7f]"#, with: "_", options: .regularExpression)
        return clean.isEmpty ? "file" : String(clean.prefix(180))
    }
}
