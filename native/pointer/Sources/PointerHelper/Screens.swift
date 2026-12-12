import AppKit
import CoreGraphics

/// Global display points with the origin at the top left of the main display, as accessibility, CGEvent and Electron
/// count them; AppKit counts from the bottom left.
enum Screens {
    private static var mainHeight: CGFloat {
        NSScreen.screens.first?.frame.height ?? 0
    }

    static func pointer() -> CGPoint {
        CGEvent(source: nil)?.location ?? .zero
    }

    /// Converts either way: the flip is its own inverse.
    static func flipped(_ rect: CGRect) -> CGRect {
        CGRect(x: rect.minX, y: mainHeight - rect.maxY, width: rect.width, height: rect.height)
    }

    static func frame(of screen: NSScreen) -> CGRect {
        flipped(screen.frame)
    }

    static func display(containing point: CGPoint) -> CGRect {
        let frames = NSScreen.screens.map(frame(of:))
        return frames.first { $0.contains(point) } ?? frames.first ?? .zero
    }
}
