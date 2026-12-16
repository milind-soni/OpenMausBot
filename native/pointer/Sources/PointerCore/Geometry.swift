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

    /// A dragged box smaller than this either way is a click, not a box.
    public static let smallestArea: CGFloat = 8

    /// The box dragged from `start` to `end`, kept inside the display it began on, or nil when it is too small to be one.
    public static func area(from start: CGPoint, to end: CGPoint, in display: CGRect) -> CGRect? {
        let box = CGRect(x: min(start.x, end.x), y: min(start.y, end.y), width: abs(end.x - start.x), height: abs(end.y - start.y))
        let kept = display.isEmpty ? box : box.intersection(display)
        guard !kept.isNull, kept.width >= smallestArea, kept.height >= smallestArea else { return nil }
        return kept
    }

    public static func isGeneric(role: String?, rect: CGRect, window: CGRect?) -> Bool {
        if rect.width < 1 || rect.height < 1 { return true }
        guard let role, genericRoles.contains(role) else { return false }
        guard let window, window.width > 0, window.height > 0 else { return true }
        let shared = rect.intersection(window)
        guard !shared.isNull else { return true }
        return shared.width * shared.height > genericShare * window.width * window.height
    }
}
