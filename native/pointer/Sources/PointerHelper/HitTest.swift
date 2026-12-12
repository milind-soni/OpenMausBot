import AppKit
import ApplicationServices
import CoreGraphics
import PointerCore
import QuartzCore

/// What is under the pointer, asked of accessibility off the main thread, at most `rate` times a second.
final class HitTester: @unchecked Sendable {
    private static let timeout: Float = 0.25
    private static let rate: Double = 30
    private static let valueLimit = 200

    private let queue = DispatchQueue(label: "pointer-hit", qos: .userInteractive)
    private let skipped: Set<pid_t>
    private var manualAsked: Set<pid_t> = []
    private var latest: (point: CGPoint, done: (PointTarget?) -> Void)?
    private var scheduled = false
    private var lastRun: Double = 0

    /// `skipped`: processes whose windows are never pointed at: this helper.
    init(skipped: Set<pid_t>) {
        self.skipped = skipped
    }

    /// The newest point wins; older asks still waiting are dropped.
    func request(_ point: CGPoint, done: @escaping (PointTarget?) -> Void) {
        queue.async { [self] in
            latest = (point, done)
            guard !scheduled else { return }
            scheduled = true
            let wait = max(0, 1 / Self.rate - (CACurrentMediaTime() - lastRun))
            queue.asyncAfter(deadline: .now() + wait) { [self] in
                scheduled = false
                guard let ask = latest else { return }
                latest = nil
                lastRun = CACurrentMediaTime()
                let found = target(at: ask.point)
                DispatchQueue.main.async { ask.done(found) }
            }
        }
    }

    /// One ask now, after any waiting one.
    func resolve(_ point: CGPoint, done: @escaping (PointTarget?) -> Void) {
        queue.async { [self] in
            latest = nil
            let found = target(at: point)
            DispatchQueue.main.async { done(found) }
        }
    }

    private func target(at point: CGPoint) -> PointTarget? {
        let window = topWindow(at: point)
        if let owner = window?.pid, skipped.contains(owner) { return nil }
        let display = Screens.display(containing: point)
        guard var element = element(at: point) else { return soft(point, display: display, pid: window?.pid, windowTitle: window?.title) }
        var pid: pid_t = 0
        guard AXUIElementGetPid(element, &pid) == .success, !skipped.contains(pid) else { return nil }
        if manualAsked.insert(pid).inserted, askChromiumForTree(pid), let again = self.element(at: point) {
            element = again
        }
        element = refined(element, at: point)
        let windowElement = attribute(kAXWindowAttribute, of: element).flatMap(asElement)
        let windowFrame = windowElement.flatMap(frame(of:))
        let windowTitle = windowElement.flatMap { text(kAXTitleAttribute, of: $0) } ?? window?.title
        let role = text(kAXRoleAttribute, of: element)
        guard var rect = frame(of: element), !PointGeometry.isGeneric(role: role, rect: rect, window: windowFrame) else {
            return soft(point, display: display, pid: pid, windowTitle: windowTitle)
        }
        if let windowFrame, rect.intersects(windowFrame) { rect = rect.intersection(windowFrame) }
        let subrole = text(kAXSubroleAttribute, of: element)
        let described = PointedElement(
            role: role,
            subrole: subrole,
            title: text(kAXTitleAttribute, of: element),
            description: text(kAXDescriptionAttribute, of: element),
            // Security: text inside something the person edits (a web editor's contenteditable says so through its
            // editable ancestor) is what they typed, whatever its own role: its value is never read.
            value: PointedElement.isTyped(role: role, subrole: subrole) || attribute("AXEditableAncestor", of: element) != nil
                ? nil : text(kAXValueAttribute, of: element).map { String($0.prefix(Self.valueLimit)) },
            rect: rect
        )
        return PointTarget(app: app(pid), element: described, windowTitle: windowTitle, rect: rect, source: .accessibility)
    }

    private func soft(_ point: CGPoint, display: CGRect, pid: pid_t?, windowTitle: String?) -> PointTarget {
        PointTarget(app: pid.flatMap(app), element: nil, windowTitle: windowTitle, rect: PointGeometry.softBox(around: point, in: display), source: .pointer)
    }

    private func app(_ pid: pid_t) -> PointedApp? {
        guard let running = NSRunningApplication(processIdentifier: pid) else { return nil }
        return PointedApp(name: running.localizedName ?? running.bundleIdentifier ?? "", bundleId: running.bundleIdentifier, pid: pid)
    }

    private func element(at point: CGPoint) -> AXUIElement? {
        let systemWide = AXUIElementCreateSystemWide()
        AXUIElementSetMessagingTimeout(systemWide, Self.timeout)
        var found: AXUIElement?
        guard AXUIElementCopyElementAtPosition(systemWide, Float(point.x), Float(point.y), &found) == .success, let found else { return nil }
        AXUIElementSetMessagingTimeout(found, Self.timeout)
        return found
    }

    /// Chromium and Electron apps build their accessibility tree only when asked; once per app.
    private func askChromiumForTree(_ pid: pid_t) -> Bool {
        let app = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(app, Self.timeout)
        return AXUIElementSetAttributeValue(app, "AXManualAccessibility" as CFString, kCFBooleanTrue) == .success
    }

    /// Down while exactly one labelled or actionable child holds the point, then up past unlabelled groups.
    private func refined(_ start: AXUIElement, at point: CGPoint) -> AXUIElement {
        var current = start
        for _ in 0..<8 {
            let holding = children(of: current).filter { frame(of: $0)?.contains(point) == true && meaningful($0) }
            guard holding.count == 1 else { break }
            current = holding[0]
        }
        for _ in 0..<6 where !meaningful(current) {
            guard let parent = attribute(kAXParentAttribute, of: current).flatMap(asElement) else { break }
            let role = text(kAXRoleAttribute, of: parent)
            if role == kAXWindowRole || role == kAXApplicationRole { break }
            current = parent
        }
        return current
    }

    private func meaningful(_ element: AXUIElement) -> Bool {
        if label(of: element) != nil { return true }
        if let role = text(kAXRoleAttribute, of: element), !PointGeometry.genericRoles.contains(role) { return true }
        var actions: CFArray?
        guard AXUIElementCopyActionNames(element, &actions) == .success, let names = actions as? [String] else { return false }
        return names.contains(kAXPressAction)
    }

    private func label(of element: AXUIElement) -> String? {
        text(kAXTitleAttribute, of: element) ?? text(kAXDescriptionAttribute, of: element)
    }

    private func children(of element: AXUIElement) -> [AXUIElement] {
        guard let value = attribute(kAXChildrenAttribute, of: element), let list = value as? [AXUIElement] else { return [] }
        for child in list { AXUIElementSetMessagingTimeout(child, Self.timeout) }
        return list
    }

    private func attribute(_ name: String, of element: AXUIElement) -> CFTypeRef? {
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success else { return nil }
        return value
    }

    private func asElement(_ value: CFTypeRef) -> AXUIElement? {
        guard CFGetTypeID(value) == AXUIElementGetTypeID() else { return nil }
        let element = value as! AXUIElement
        AXUIElementSetMessagingTimeout(element, Self.timeout)
        return element
    }

    private func text(_ name: String, of element: AXUIElement) -> String? {
        guard let value = attribute(name, of: element) else { return nil }
        let raw = (value as? String) ?? (value as? NSNumber)?.stringValue
        guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else { return nil }
        return trimmed
    }

    private func frame(of element: AXUIElement) -> CGRect? {
        guard let position = attribute(kAXPositionAttribute, of: element), let size = attribute(kAXSizeAttribute, of: element),
              CFGetTypeID(position) == AXValueGetTypeID(), CFGetTypeID(size) == AXValueGetTypeID() else { return nil }
        var origin = CGPoint.zero
        var extent = CGSize.zero
        guard AXValueGetValue(position as! AXValue, .cgPoint, &origin), AXValueGetValue(size as! AXValue, .cgSize, &extent) else { return nil }
        return CGRect(origin: origin, size: extent)
    }

    /// The frontmost ordinary window under the point, as the window server lists them.
    private func topWindow(at point: CGPoint) -> (pid: pid_t, title: String?)? {
        guard let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else { return nil }
        for window in windows {
            guard (window[kCGWindowLayer as String] as? Int) == 0,
                  let bounds = window[kCGWindowBounds as String] as? NSDictionary,
                  let rect = CGRect(dictionaryRepresentation: bounds), rect.contains(point),
                  let pid = window[kCGWindowOwnerPID as String] as? Int else { continue }
            return (pid_t(pid), window[kCGWindowName as String] as? String)
        }
        return nil
    }
}
