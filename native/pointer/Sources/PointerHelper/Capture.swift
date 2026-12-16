import AppKit
import CoreGraphics
import ImageIO
import PointerCore
import ScreenCaptureKit
import UniformTypeIdentifiers

/// The picture of a capture: the display the gesture ended on, as it was when the keys were let go, without this
/// helper's windows (the overlay) or the windows Electron named (the input and its chat), with the trail (or a pointer
/// mark at a spot) drawn on it; for a box dragged with the area keys, that box alone, with nothing drawn on it. The app's
/// other windows are pictured like any other app's. Written as a JPEG at most `widest` pixels wide into the folder
/// Electron named.
final class Capturer {
    static let widest = 1_600
    private static let quality = 0.8

    var directory: URL?
    /// Window numbers left out of every picture.
    var excluded: Set<CGWindowID> = []
    private let skipped: Set<pid_t>

    init(skipped: Set<pid_t>) {
        self.skipped = skipped
    }

    /// Security: without Screen Recording nothing is asked of ScreenCaptureKit, which could put up the system's own
    /// dialog; the card asks the person first.
    func picture(of capture: PointCapture, look: PointerLook, done: @escaping (CapturePicture) -> Void) {
        guard CGPreflightScreenCaptureAccess() else { return done(.noAccess) }
        guard let directory else { return done(.failed) }
        Task {
            let result = await Self.take(capture, look: look, directory: directory, skipped: skipped, excluded: excluded)
            await MainActor.run { done(result) }
        }
    }

    private static func take(_ capture: PointCapture, look: PointerLook, directory: URL, skipped: Set<pid_t>, excluded: Set<CGWindowID>) async -> CapturePicture {
        do {
            let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
            guard let display = content.displays.first(where: { CGDisplayBounds($0.displayID).contains(capture.point) })
                ?? content.displays.first(where: { CGDisplayBounds($0.displayID).intersects(capture.display) }) else { return .failed }
            let bounds = CGDisplayBounds(display.displayID)
            let left = content.windows.filter { window in
                excluded.contains(window.windowID) || window.owningApplication.map { skipped.contains($0.processID) } == true
            }
            let filter = SCContentFilter(display: display, excludingWindows: left)
            let pixelsWide = CGFloat(CGDisplayPixelsWide(display.displayID))
            var width = min(CGFloat(widest), pixelsWide > 0 ? pixelsWide : bounds.width * 2)
            var height = (width * bounds.height / max(bounds.width, 1)).rounded()
            let configuration = SCStreamConfiguration()
            // A box's picture is the box alone, at the display's own pixels, from the display's top left in points.
            if let area = capture.area {
                let source = area.offsetBy(dx: -bounds.minX, dy: -bounds.minY).intersection(CGRect(origin: .zero, size: bounds.size))
                guard !source.isNull, source.width >= 1, source.height >= 1 else { return .failed }
                let pixels = CGFloat(CGDisplayCopyDisplayMode(display.displayID)?.pixelWidth ?? 0)
                let perPoint = pixels > 0 ? pixels / max(bounds.width, 1) : 2
                width = max(1, min(CGFloat(widest), (source.width * perPoint).rounded()))
                height = max(1, (width * source.height / source.width).rounded())
                configuration.sourceRect = source
            }
            configuration.width = Int(width)
            configuration.height = Int(height)
            configuration.showsCursor = false
            configuration.capturesAudio = false
            let image = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: configuration)
            guard let annotated = capture.area == nil ? annotate(image, capture: capture, display: bounds, look: look) : image else { return .failed }
            let file = directory.appendingPathComponent("screen-\(capture.id)-\(Int(Date().timeIntervalSince1970 * 1000)).jpg")
            guard write(annotated, to: file) else { return .failed }
            return .file(path: file.path, width: annotated.width, height: annotated.height)
        } catch {
            return .failed
        }
    }

    /// The trail as the overlay drew it, filtered the same way, or a pointer mark where the pointer was held still.
    static func annotate(_ image: CGImage, capture: PointCapture, display: CGRect, look: PointerLook) -> CGImage? {
        let width = image.width, height = image.height
        guard let context = CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0,
                                      space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.premultipliedFirst.rawValue) else { return nil }
        context.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
        // Top-left coordinates in display points from here on.
        let scale = CGFloat(width) / max(display.width, 1)
        context.translateBy(x: 0, y: CGFloat(height))
        context.scaleBy(x: scale, y: -scale)
        let local = { (point: CGPoint) in CGPoint(x: point.x - display.minX, y: point.y - display.minY) }
        if capture.path.count > 1 {
            var filter = OneEuroPointFilter(minCutoff: 1.0, beta: 0.007, dCutoff: 1.0)
            let drawn = capture.path.map { filter.filter(local($0.point), at: Double($0.ms) / 1000) }
            TrailPainter.paint(drawn, in: context, style: .picture(scale: 1 / max(scale, 0.5)))
        } else {
            mark(at: local(capture.point), in: context, accent: look.accent)
        }
        return context.makeImage()
    }

    /// A pointer where the person held still, with a soft ring under it.
    private static func mark(at point: CGPoint, in context: CGContext, accent: UInt32) {
        let color = OverlayPanel.color(accent)
        context.saveGState()
        context.setFillColor(color.withAlphaComponent(0.18).cgColor)
        context.fillEllipse(in: CGRect(x: point.x - 18, y: point.y - 18, width: 36, height: 36))
        context.setStrokeColor(color.withAlphaComponent(0.9).cgColor)
        context.setLineWidth(2)
        context.strokeEllipse(in: CGRect(x: point.x - 18, y: point.y - 18, width: 36, height: 36))
        // The glyph is drawn in its own bottom-left box: flip it back where it goes.
        let size: CGFloat = 28
        context.translateBy(x: point.x - size * 4 / 24, y: point.y - size * 4 / 24 + size)
        context.scaleBy(x: 1, y: -1)
        let path = OverlayPanel.pointerPath(size: size)
        context.addPath(path)
        context.setFillColor(color.cgColor)
        context.setStrokeColor(NSColor.white.cgColor)
        context.setLineWidth(2)
        context.setLineJoin(.round)
        context.drawPath(using: .fillStroke)
        context.restoreGState()
    }

    private static func write(_ image: CGImage, to file: URL) -> Bool {
        guard let destination = CGImageDestinationCreateWithURL(file as CFURL, UTType.jpeg.identifier as CFString, 1, nil) else { return false }
        CGImageDestinationAddImage(destination, image, [kCGImageDestinationLossyCompressionQuality: quality] as CFDictionary)
        guard CGImageDestinationFinalize(destination) else { return false }
        try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: file.path)
        return true
    }
}
