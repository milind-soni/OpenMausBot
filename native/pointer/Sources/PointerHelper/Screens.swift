import AppKit
import CoreGraphics
import PointerCore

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

    static func screen(containing point: CGPoint) -> NSScreen? {
        NSScreen.screens.first { frame(of: $0).contains(point) } ?? NSScreen.main
    }

    /// The app whose ordinary window is topmost at `point`, from the window list alone (no accessibility, so no wait).
    static func app(at point: CGPoint, skipping own: pid_t) -> PointedApp? {
        guard let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else { return nil }
        for window in windows {
            guard (window[kCGWindowLayer as String] as? Int) == 0,
                  let bounds = window[kCGWindowBounds as String] as? NSDictionary,
                  let rect = CGRect(dictionaryRepresentation: bounds), rect.contains(point),
                  let pid = (window[kCGWindowOwnerPID as String] as? Int).map(pid_t.init), pid != own,
                  let running = NSRunningApplication(processIdentifier: pid) else { continue }
            return PointedApp(name: running.localizedName ?? running.bundleIdentifier ?? "", bundleId: running.bundleIdentifier, pid: pid)
        }
        return nil
    }
}
