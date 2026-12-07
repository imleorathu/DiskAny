import Foundation
import os
import CoreImage
import CoreMedia
import CoreVideo
@preconcurrency import ScreenCaptureKit

@MainActor
final class ScreenStreamer: NSObject {
    private var stream: SCStream?
    private let videoQueue = DispatchQueue(label: "dev.deskany.capture", qos: .userInteractive)
    private nonisolated let ciContext = CIContext(options: [.useSoftwareRenderer: false])
    private nonisolated let busyLock = OSAllocatedUnfairLock(initialState: false)
    private nonisolated let qualityLock = OSAllocatedUnfairLock(initialState: CGFloat(0.65))
    private nonisolated let activeLock = OSAllocatedUnfairLock(initialState: false)

    var onEncodedFrame: ((_ base64: String, _ width: Int, _ height: Int) -> Void)?
    var onError: ((_ message: String) -> Void)?

    func start(display: SCDisplay, maxWidth: Int = 1920, maxHeight: Int = 1080, fps: Int = 30, quality: CGFloat = 0.65) async throws {
        await stop()
        qualityLock.withLock { $0 = quality }
        activeLock.withLock { $0 = true }
        let filter = SCContentFilter(display: display, excludingWindows: [])
        let config = makeConfig(display: display, maxWidth: maxWidth, maxHeight: maxHeight, fps: fps)
        let scStream = SCStream(filter: filter, configuration: config, delegate: self)
        try scStream.addStreamOutput(self, type: .screen, sampleHandlerQueue: videoQueue)
        try await scStream.startCapture()
        self.stream = scStream
    }

    func switchDisplay(_ display: SCDisplay, maxWidth: Int = 1920, maxHeight: Int = 1080, fps: Int = 30) async throws {
        guard let stream else {
            let q = qualityLock.withLock { $0 }
            try await start(display: display, maxWidth: maxWidth, maxHeight: maxHeight, fps: fps, quality: q)
            return
        }
        let filter = SCContentFilter(display: display, excludingWindows: [])
        let config = makeConfig(display: display, maxWidth: maxWidth, maxHeight: maxHeight, fps: fps)
        try await stream.updateContentFilter(filter)
        try await stream.updateConfiguration(config)
    }

    func updateQuality(display: SCDisplay, maxWidth: Int, maxHeight: Int, fps: Int, quality: CGFloat) async {
        qualityLock.withLock { $0 = quality }
        guard let stream else { return }
        let config = makeConfig(display: display, maxWidth: maxWidth, maxHeight: maxHeight, fps: fps)
        try? await stream.updateConfiguration(config)
    }

    func stop() async {
        activeLock.withLock { $0 = false }
        if let scStream = stream {
            stream = nil
            try? await scStream.stopCapture()
        }
        busyLock.withLock { $0 = false }
    }

    private func makeConfig(display: SCDisplay, maxWidth: Int, maxHeight: Int, fps: Int) -> SCStreamConfiguration {
        let config = SCStreamConfiguration()
        let scale = min(1.0, Double(maxWidth) / Double(max(1, display.width)), Double(maxHeight) / Double(max(1, display.height)))
        let w = max(320, Int(Double(display.width) * scale) & ~1)
        let h = max(240, Int(Double(display.height) * scale) & ~1)
        config.width = w
        config.height = h
        config.minimumFrameInterval = CMTime(value: 1, timescale: CMTimeScale(max(5, min(60, fps))))
        config.queueDepth = 3
        config.showsCursor = true
        config.pixelFormat = kCVPixelFormatType_32BGRA
        return config
    }
}

extension ScreenStreamer: SCStreamOutput, SCStreamDelegate {
    nonisolated func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .screen, sampleBuffer.isValid,
              activeLock.withLock({ $0 }),
              let imageBuffer = CMSampleBufferGetImageBuffer(sampleBuffer) else { return }

        // Lock-free busy check: drop frames if previous frame is still encoding/transferring
        let acquired = busyLock.withLock { busy -> Bool in
            if busy { return false }
            busy = true
            return true
        }
        guard acquired else { return }

        let ciImage = CIImage(cvPixelBuffer: imageBuffer)
        let colorSpace = CGColorSpaceCreateDeviceRGB()
        let q = qualityLock.withLock { $0 }
        let jpegData = ciContext.jpegRepresentation(of: ciImage, colorSpace: colorSpace, options: [kCGImageDestinationLossyCompressionQuality as CIImageRepresentationOption: q])
        let w = CVPixelBufferGetWidth(imageBuffer)
        let h = CVPixelBufferGetHeight(imageBuffer)

        if let jpegData {
            let b64 = jpegData.base64EncodedString()
            Task { @MainActor [weak self] in
                guard let self else { return }
                if self.activeLock.withLock({ $0 }) {
                    self.onEncodedFrame?(b64, w, h)
                }
                self.busyLock.withLock { $0 = false }
            }
        } else {
            busyLock.withLock { $0 = false }
        }
    }

    nonisolated func stream(_ stream: SCStream, didStopWithError error: any Error) {
        let msg = error.localizedDescription
        Task { @MainActor [weak self] in
            self?.onError?(msg)
        }
    }
}
