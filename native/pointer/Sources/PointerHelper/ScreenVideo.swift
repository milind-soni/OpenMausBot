import AVFoundation
import PointerCore
import QuartzCore
import CoreMedia
import ScreenCaptureKit

/// One display as an H.264 mp4, through ScreenCaptureKit: no audio (the mic is the Speech helper's), the pointer shown,
/// the windows named left out. Frames carry host-clock times, the clock CACurrentMediaTime reads.
final class ScreenVideo: NSObject, SCStreamOutput, SCStreamDelegate, @unchecked Sendable {
    private static let widest = 1_600
    private static let framesPerSecond: Int32 = 15
    private static let bitRate = 1_500_000

    private let queue = DispatchQueue(label: "pointer-recording", qos: .userInitiated)
    private var stream: SCStream?
    private var writer: AVAssetWriter?
    private var input: AVAssetWriterInput?
    private var display: SCDisplay?
    private var started = false
    private(set) var firstFrameAt: Double?
    private var lastFrameAt: Double?

    func start(to file: URL, display displayID: CGDirectDisplayID, excluding windows: Set<CGWindowID>) async -> Bool {
        do {
            let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
            guard let display = content.displays.first(where: { $0.displayID == displayID }) ?? content.displays.first else { return false }
            let filter = SCContentFilter(display: display, excludingWindows: content.windows.filter { windows.contains($0.windowID) })
            let bounds = CGDisplayBounds(display.displayID)
            let pixelsWide = CGFloat(CGDisplayPixelsWide(display.displayID))
            var width = Int(min(CGFloat(Self.widest), pixelsWide > 0 ? pixelsWide : bounds.width * 2))
            var height = Int((CGFloat(width) * bounds.height / max(bounds.width, 1)).rounded())
            width -= width % 2
            height -= height % 2
            guard width > 0, height > 0 else { return false }

            let configuration = SCStreamConfiguration()
            configuration.width = width
            configuration.height = height
            configuration.showsCursor = true
            configuration.capturesAudio = false
            configuration.pixelFormat = kCVPixelFormatType_32BGRA
            configuration.minimumFrameInterval = CMTime(value: 1, timescale: Self.framesPerSecond)
            configuration.queueDepth = 6

            try? FileManager.default.removeItem(at: file)
            let writer = try AVAssetWriter(outputURL: file, fileType: .mp4)
            let input = AVAssetWriterInput(mediaType: .video, outputSettings: [
                AVVideoCodecKey: AVVideoCodecType.h264,
                AVVideoWidthKey: width,
                AVVideoHeightKey: height,
                AVVideoCompressionPropertiesKey: [
                    AVVideoAverageBitRateKey: Self.bitRate,
                    AVVideoMaxKeyFrameIntervalKey: Int(Self.framesPerSecond) * 2,
                    AVVideoProfileLevelKey: AVVideoProfileLevelH264HighAutoLevel,
                ],
            ])
            input.expectsMediaDataInRealTime = true
            guard writer.canAdd(input) else { return false }
            writer.add(input)
            guard writer.startWriting() else { return false }

            let stream = SCStream(filter: filter, configuration: configuration, delegate: self)
            try stream.addStreamOutput(self, type: .screen, sampleHandlerQueue: queue)
            try await stream.startCapture()
            queue.sync {
                self.writer = writer
                self.input = input
                self.started = false
                self.firstFrameAt = nil
                self.lastFrameAt = nil
            }
            self.stream = stream
            self.display = display
            try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: file.path)
            return true
        } catch {
            Pipe.send(.log("recording did not start: \(error.localizedDescription)"))
            return false
        }
    }

    /// Windows made after the recording began (the app's input) are left out too.
    func exclude(_ windows: Set<CGWindowID>) async {
        guard let stream, let display else { return }
        guard let content = try? await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true) else { return }
        try? await stream.updateContentFilter(SCContentFilter(display: display, excludingWindows: content.windows.filter { windows.contains($0.windowID) }))
    }

    /// The finished file's length in milliseconds and its first frame's time, or nil when nothing was written.
    func stop() async -> (durationMs: Int, firstFrameAt: Double)? {
        guard let stream else { return nil }
        let end = CACurrentMediaTime()
        try? await stream.stopCapture()
        self.stream = nil
        display = nil
        let (writer, input, first, last) = queue.sync { () -> (AVAssetWriter?, AVAssetWriterInput?, Double?, Double?) in
            defer { self.writer = nil; self.input = nil }
            return (self.writer, self.input, self.started ? self.firstFrameAt : nil, self.lastFrameAt)
        }
        guard let writer, let input else { return nil }
        guard let first else {
            writer.cancelWriting()
            return nil
        }
        input.markAsFinished()
        // A still screen sends no frames: the video runs on to when it was stopped.
        let until = max(end, last ?? first)
        writer.endSession(atSourceTime: CMTime(seconds: until, preferredTimescale: 600))
        await writer.finishWriting()
        guard writer.status == .completed else { return nil }
        return (RecordingSummary.ms(until, from: first), first)
    }

    func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .screen, sampleBuffer.isValid, let writer, let input,
              let attachments = (CMSampleBufferGetSampleAttachmentsArray(sampleBuffer, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]])?.first,
              let raw = attachments[.status] as? Int, SCFrameStatus(rawValue: raw) == .complete else { return }
        let time = CMSampleBufferGetPresentationTimeStamp(sampleBuffer)
        if !started {
            writer.startSession(atSourceTime: time)
            firstFrameAt = CMTimeGetSeconds(time)
            started = true
        }
        if input.isReadyForMoreMediaData, input.append(sampleBuffer) { lastFrameAt = CMTimeGetSeconds(time) }
    }

    func stream(_ stream: SCStream, didStopWithError error: Error) {
        Pipe.send(.log("recording stopped: \(error.localizedDescription)"))
    }
}
