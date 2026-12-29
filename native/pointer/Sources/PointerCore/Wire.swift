import CoreGraphics
import Foundation

/// The helper's side of its stdin/stdout protocol: one JSON object per line. Points and rects are in global display
/// points with the origin at the top left of the main display, as Electron's `screen` module counts them. The Electron
/// side is electron/point-protocol.mjs.
public let wireVersion = 3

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
        self.value = Self.isTyped(role: role, subrole: subrole) ? nil : value
        self.rect = rect
    }

    /// Security: a password field's value never leaves the helper, whatever it reads as.
    public static func isSecure(role: String?, subrole: String?) -> Bool {
        role == "AXSecureTextField" || subrole == "AXSecureTextField"
    }

    /// Fields whose value is what the person typed. Their value never leaves the helper either: a point says which
    /// field, not what is in it.
    public static let typedRoles: Set<String> = ["AXTextField", "AXTextArea", "AXComboBox", "AXSearchField", "AXSecureTextField"]

    public static func isTyped(role: String?, subrole: String?) -> Bool {
        isSecure(role: role, subrole: subrole) || role.map(typedRoles.contains) == true || subrole.map(typedRoles.contains) == true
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

/// One hold let go, or one box dragged with the area keys: where, the trail if the pointer moved, the box, and what
/// accessibility found where it began and ended (at the box's middle). Points are global display points.
public struct PointCapture: Equatable, Sendable {
    public var id: Int
    public var point: CGPoint
    /// The display the gesture ended on.
    public var display: CGRect
    /// Empty for a spot.
    public var path: [TrailRecorder.Sample]
    public var app: PointedApp?
    public var windowTitle: String?
    public var element: PointedElement?
    public var startElement: PointedElement?
    /** The app's icon as a PNG data URL, small, for the chat to show beside the person's line. */
    public var icon: String?
    /// The box dragged with the area keys; its picture is that box alone.
    public var area: CGRect?
    public init(id: Int, point: CGPoint, display: CGRect, path: [TrailRecorder.Sample], app: PointedApp?, windowTitle: String?, element: PointedElement?, startElement: PointedElement?, icon: String? = nil, area: CGRect? = nil) {
        self.id = id
        self.point = point
        self.display = display
        self.path = path
        self.app = app
        self.windowTitle = windowTitle
        self.element = element
        self.startElement = startElement
        self.icon = icon
        self.area = area
    }

    public var what: String { area != nil ? "area" : path.isEmpty ? "spot" : "trail" }
}

/// The picture of a capture: a JPEG file the helper wrote, or why there is none.
public enum CapturePicture: Equatable, Sendable {
    case file(path: String, width: Int, height: Int)
    /// Screen Recording is not allowed: nothing was asked for.
    case noAccess
    case failed
}

public enum PointerEvent: Equatable, Sendable {
    case ready(accessibility: Bool, screenRecording: Bool)
    case access(accessibility: Bool)
    case hold(CGPoint)
    case capture(PointCapture)
    case picture(id: Int, CapturePicture)
    case screenAccess(Bool)
    case cancel(CancelReason)
    case escape
    case tripleTap
    case needsAccess(CGPoint)
    case allow
    case log(String)
    case voice(VoiceEvent)
    case recording(RecordingEvent)

    public var fields: [String: Any] {
        switch self {
        case .ready(let accessibility, let screenRecording):
            return ["type": "ready", "protocol": wireVersion, "accessibility": accessibility, "screenRecording": screenRecording]
        case .access(let accessibility):
            return ["type": "access", "accessibility": accessibility]
        case .hold(let point):
            return ["type": "hold", "point": Self.point(point)]
        case .capture(let capture):
            var fields: [String: Any] = [
                "type": "capture", "id": capture.id, "what": capture.what,
                "point": Self.point(capture.point), "display": Self.rect(capture.display),
            ]
            if !capture.path.isEmpty { fields["path"] = capture.path.map { [Self.whole($0.point.x), Self.whole($0.point.y), $0.ms] } }
            if let area = capture.area { fields["area"] = Self.rect(area) }
            if let app = capture.app {
                var described: [String: Any] = ["name": app.name, "pid": Int(app.pid)]
                if let bundleId = app.bundleId { described["bundleId"] = bundleId }
                fields["app"] = described
            }
            if let element = capture.element { fields["element"] = Self.element(element) }
            if let element = capture.startElement { fields["startElement"] = Self.element(element) }
            if let windowTitle = capture.windowTitle { fields["windowTitle"] = windowTitle }
            if let icon = capture.icon { fields["icon"] = icon }
            return fields
        case .picture(let id, let picture):
            switch picture {
            case .file(let path, let width, let height):
                return ["type": "picture", "id": id, "file": path, "width": width, "height": height]
            case .noAccess:
                return ["type": "picture", "id": id, "error": "no-access"]
            case .failed:
                return ["type": "picture", "id": id, "error": "failed"]
            }
        case .screenAccess(let allowed):
            return ["type": "screen-access", "screenRecording": allowed]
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
        case .voice(let event):
            return event.fields
        case .recording(let event):
            return event.fields
        }
    }

    public var line: String {
        let data = (try? JSONSerialization.data(withJSONObject: fields, options: [.sortedKeys, .withoutEscapingSlashes])) ?? Data("{}".utf8)
        return String(decoding: data, as: UTF8.self)
    }

    private static func element(_ element: PointedElement) -> [String: Any] {
        var described: [String: Any] = ["rect": rect(element.rect)]
        // Security: built from the element as made, so a typed or secure value, dropped there, is never here.
        for (key, value) in [("role", element.role), ("subrole", element.subrole), ("title", element.title), ("description", element.description), ("value", element.value)] {
            if let value { described[key] = value }
        }
        return described
    }

    private static func point(_ point: CGPoint) -> [String: Int] {
        ["x": whole(point.x), "y": whole(point.y)]
    }

    private static func rect(_ rect: CGRect) -> [String: Int] {
        ["x": whole(rect.origin.x), "y": whole(rect.origin.y), "width": whole(rect.width), "height": whole(rect.height)]
    }

    static func whole(_ value: CGFloat) -> Int {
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

/// How the pointer looks: the app's accent as "#rrggbb", light or dark, and the bot's name in the pill beside it.
public struct PointerLook: Equatable, Sendable {
    public var accent: UInt32
    public var dark: Bool
    public var bot: String
    public init(accent: UInt32 = 0x1084FE, dark: Bool = false, bot: String = "") {
        self.accent = accent
        self.dark = dark
        self.bot = bot
    }

    public static func hex(_ text: String?) -> UInt32? {
        guard let text, text.count == 7, text.hasPrefix("#"), let value = UInt32(text.dropFirst(), radix: 16) else { return nil }
        return value
    }
}

/// A hold driven over stdin instead of the keys, for checking the helper's drawing in development.
public enum DevHoldPhase: String, Sendable {
    case down, move, up
}

public enum PointerCommand: Equatable, Sendable {
    case strings(PointerStrings)
    /// The input closed.
    case clear
    /// Another shortcut took the keys (the talk shortcut): a hold ends quietly.
    case cancel
    case quit
    case look(PointerLook)
    /// Where pictures are written: a folder only this user can read.
    case pictures(directory: String)
    /// The person chose Allow on the card: macOS is asked for Screen Recording.
    case askScreenAccess
    /// The app's own windows left out of every picture, by window number: the input and its chat.
    case exclude(windows: [UInt32])
    /// Development builds started with `--dev-simulated` only: a hold made over stdin instead of the keys.
    case devHold(DevHoldPhase, CGPoint)
    /// Development builds started with `--dev-simulated` only: a box dragged with the area keys, over stdin.
    case devArea(CGRect)
    /// The app's menu asked to point at something: the crosshair shows without the keys, until a click, a box, a key
    /// or a while with nothing.
    case pointAt
    case voice(VoiceCommand)
    case record(RecordCommand)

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
        case "look":
            let bot = String((object["bot"] as? String ?? "").prefix(40))
            return .look(PointerLook(accent: PointerLook.hex(object["accent"] as? String) ?? 0x1084FE, dark: object["dark"] as? Bool == true, bot: bot))
        case "pictures":
            guard let directory = object["directory"] as? String, directory.hasPrefix("/") else { return nil }
            return .pictures(directory: directory)
        case "ask-screen-access":
            return .askScreenAccess
        case "point-at":
            return .pointAt
        case "exclude":
            guard let list = object["windows"] as? [NSNumber], list.count <= 16 else { return nil }
            let windows = list.compactMap { number -> UInt32? in
                let value = number.int64Value
                return value > 0 && value <= Int64(UInt32.max) && Double(value) == number.doubleValue ? UInt32(value) : nil
            }
            return windows.count == list.count ? .exclude(windows: windows) : nil
        case "dev-hold":
            guard let phase = (object["phase"] as? String).flatMap(DevHoldPhase.init(rawValue:)),
                  let x = (object["x"] as? NSNumber)?.doubleValue, let y = (object["y"] as? NSNumber)?.doubleValue,
                  x.isFinite, y.isFinite else { return nil }
            return .devHold(phase, CGPoint(x: x, y: y))
        case "dev-area":
            let values = ["x", "y", "width", "height"].compactMap { (object[$0] as? NSNumber)?.doubleValue }
            guard values.count == 4, values.allSatisfy(\.isFinite), values[2] > 0, values[3] > 0 else { return nil }
            return .devArea(CGRect(x: values[0], y: values[1], width: values[2], height: values[3]))
        default:
            if let record = RecordCommand.parse(type, object) { return .record(record) }
            return VoiceCommand.parse(type, object).map { .voice($0) }
        }
    }
}
