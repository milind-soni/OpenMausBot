import CoreGraphics

public enum PointGeometry {
    public static let softBoxSize = CGSize(width: 160, height: 100)
    /// An element covering more of its window than this, with a role that names no control, points at nothing.
    public static let genericShare: CGFloat = 0.6
    public static let genericRoles: Set<String> = [
        "AXGroup", "AXScrollArea", "AXSplitGroup", "AXLayoutArea", "AXUnknown", "AXWebArea", "AXWindow", "AXApplication",
    ]

    /// The box shown when accessibility finds nothing: around the pointer, inside its display.
    public static func softBox(around point: CGPoint, in display: CGRect) -> CGRect {
        let size = softBoxSize
        var box = CGRect(x: point.x - size.width / 2, y: point.y - size.height / 2, width: size.width, height: size.height)
        box.origin.x = min(max(box.minX, display.minX), display.maxX - size.width)
        box.origin.y = min(max(box.minY, display.minY), display.maxY - size.height)
        return box
    }

    public static func isGeneric(role: String?, rect: CGRect, window: CGRect?) -> Bool {
        if rect.width < 1 || rect.height < 1 { return true }
        guard let role, genericRoles.contains(role) else { return false }
        guard let window, window.width > 0, window.height > 0 else { return true }
        let shared = rect.intersection(window)
        guard !shared.isNull else { return true }
        return shared.width * shared.height > genericShare * window.width * window.height
    }

    /// Where the app chip sits: just above the outline's left edge, below it where the display has no room above,
    /// and always inside the display. Top-left coordinates.
    public static func chipOrigin(outline: CGRect, chip: CGSize, display: CGRect, gap: CGFloat = 6) -> CGPoint {
        var y = outline.minY - gap - chip.height
        if y < display.minY { y = outline.maxY + gap }
        if y + chip.height > display.maxY { y = max(display.minY, outline.minY + gap) }
        let x = min(max(outline.minX, display.minX + gap), display.maxX - chip.width - gap)
        return CGPoint(x: x, y: y)
    }
}
