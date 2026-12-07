import Foundation
import AppKit
import ImageIO

nonisolated enum Wire {
    static let service = "deskany-share"
    static let maxFrameBytes = 4 * 1024 * 1024
    static let acknowledgement = Data([0x41])

    static func validCode(_ input: String) -> Bool {
        input.utf8.count == 6 && input.utf8.allSatisfy { (48...57).contains($0) }
    }

    static func invitationMatches(_ data: Data?, code: String) -> Bool {
        guard let data, let supplied = String(data: data, encoding: .utf8), validCode(supplied) else { return false }
        return supplied == code
    }

    @MainActor static func decodeFrame(_ data: Data) -> NSImage? {
        guard isJPEG(data), let source = CGImageSourceCreateWithData(data as CFData, nil),
              let props = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
              let width = props[kCGImagePropertyPixelWidth] as? Int,
              let height = props[kCGImagePropertyPixelHeight] as? Int,
              width > 0, height > 0, width <= 1600, height <= 1200,
              let frame = CGImageSourceCreateImageAtIndex(source, 0, nil) else { return nil }
        return NSImage(cgImage: frame, size: .zero)
    }

    static func isJPEG(_ data: Data) -> Bool {
        data.count >= 4 && data.count <= maxFrameBytes &&
        data.prefix(2) == Data([0xff, 0xd8]) && data.suffix(2) == Data([0xff, 0xd9])
    }
}
