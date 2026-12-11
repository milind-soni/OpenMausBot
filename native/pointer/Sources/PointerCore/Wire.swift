import CoreGraphics
import Foundation

/// The helper's side of its stdin/stdout protocol: one JSON object per line. Points and rects are in global display
/// points with the origin at the top left of the main display, as Electron's `screen` module counts them. The Electron
/// side is electron/point-protocol.mjs.
public let wireVersion = 1

public struct PointedApp: Equatable, Sendable {
    public var name: String
    public var bundleId: String?
    public var pid: Int32
    public init(name: String, bundleId: String?, pid: Int32) {
        self.name = name
        self.bundleId = bundleId
        self.pid = pid
    }
}

public struct PointedElement: Equatable, Sendable {
    public var role: String?
    public var subrole: String?
    public var title: String?
    public var description: String?
    public var value: String?
    public var rect: CGRect
    public init(role: String?, subrole: String?, title: String?, description: String?, value: String?, rect: CGRect) {
        self.role = role
        self.subrole = subrole
        self.title = title
        self.description = description
        self.value = Self.isSecure(role: role, subrole: subrole) ? nil : value
        self.rect = rect
    }

    /// Security: a password field's value never leaves the helper, whatever it reads as.
    public static func isSecure(role: String?, subrole: String?) -> Bool {
        role == "AXSecureTextField" || subrole == "AXSecureTextField"
    }
}

public enum PointSource: String, Sendable {
    /// The element accessibility found under the pointer.
    case accessibility
    /// Accessibility gave nothing useful: a box around the pointer.
    case pointer
}

public struct PointTarget: Equatable, Sendable {
    public var app: PointedApp?
    public var element: PointedElement?
    public var windowTitle: String?
    public var rect: CGRect
    public var source: PointSource
    public init(app: PointedApp?, element: PointedElement?, windowTitle: String?, rect: CGRect, source: PointSource) {
        self.app = app
        self.element = element
        self.windowTitle = windowTitle
        self.rect = rect
        self.source = source
    }
}

public enum PointerEvent: Equatable, Sendable {
    case ready(accessibility: Bool, screenRecording: Bool)
    case access(accessibility: Bool)
    case hold(CGPoint)
    case point(CGPoint, PointTarget)
    case cancel(CancelReason)
    case escape
    case tripleTap
    case needsAccess(CGPoint)
    case allow
    case log(String)

    public var fields: [String: Any] {
        switch self {
        case .ready(let accessibility, let screenRecording):
            return ["type": "ready", "protocol": wireVersion, "accessibility": accessibility, "screenRecording": screenRecording]
        case .access(let accessibility):
            return ["type": "access", "accessibility": accessibility]
        case .hold(let point):
            return ["type": "hold", "point": Self.point(point)]
        case .point(let point, let target):
            var fields: [String: Any] = ["type": "point", "point": Self.point(point), "rect": Self.rect(target.rect), "source": target.source.rawValue]
            if let app = target.app {
                var described: [String: Any] = ["name": app.name, "pid": Int(app.pid)]
                if let bundleId = app.bundleId { described["bundleId"] = bundleId }
                fields["app"] = described
            }
            if let element = target.element {
                var described: [String: Any] = ["rect": Self.rect(element.rect)]
                for (key, value) in [("role", element.role), ("subrole", element.subrole), ("title", element.title), ("description", element.description), ("value", element.value)] {
                    if let value { described[key] = value }
                }
                fields["element"] = described
            }
            if let windowTitle = target.windowTitle { fields["windowTitle"] = windowTitle }
            return fields
        case .cancel(let reason):
            return ["type": "cancel", "reason": reason.rawValue]
        case .escape:
            return ["type": "escape"]
        case .tripleTap:
            return ["type": "triple-tap"]
        case .needsAccess(let point):
            return ["type": "needs-access", "point": Self.point(point)]
        case .allow:
            return ["type": "allow"]
        case .log(let message):
            return ["type": "log", "message": message]
        }
    }

    public var line: String {
        let data = (try? JSONSerialization.data(withJSONObject: fields, options: [.sortedKeys, .withoutEscapingSlashes])) ?? Data("{}".utf8)
        return String(decoding: data, as: UTF8.self)
    }

    private static func point(_ point: CGPoint) -> [String: Int] {
        ["x": whole(point.x), "y": whole(point.y)]
    }

    private static func rect(_ rect: CGRect) -> [String: Int] {
        ["x": whole(rect.origin.x), "y": whole(rect.origin.y), "width": whole(rect.width), "height": whole(rect.height)]
    }

    private static func whole(_ value: CGFloat) -> Int {
        value.isFinite ? Int(value.rounded()) : 0
    }
}

/// Text the helper shows, in the app's language; it ships with none of its own.
public struct PointerStrings: Equatable, Sendable {
    public var needsAccess: String
    public var allow: String
    public init(needsAccess: String = "", allow: String = "") {
        self.needsAccess = needsAccess
        self.allow = allow
    }
}

public enum PointerCommand: Equatable, Sendable {
    case strings(PointerStrings)
    /// The input closed: the outline goes.
    case clear
    /// Another shortcut took the keys (the talk shortcut): a hold ends quietly.
    case cancel
    case quit

    public static func parse(_ line: String) -> PointerCommand? {
        guard let data = line.data(using: .utf8),
              let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let type = object["type"] as? String else { return nil }
        switch type {
        case "strings":
            let text = { (key: String) -> String in String((object[key] as? String ?? "").prefix(200)) }
            return .strings(PointerStrings(needsAccess: text("needsAccess"), allow: text("allow")))
        case "clear":
            return .clear
        case "cancel":
            return .cancel
        case "quit":
            return .quit
        default:
            return nil
        }
    }
}
