import CoreGraphics
import Foundation

/// One thing the person did while a recording ran. `at` is on the host clock (CACurrentMediaTime seconds), the clock
/// ScreenCaptureKit stamps the video's frames with.
public struct RecordedStep: Equatable, Sendable {
    public enum Kind: String, Sendable {
        case click, type, key, scroll, app, point, mark
    }

    public var kind: Kind
    public var at: Double
    public var app: String?
    public var window: String?
    public var text: String?
    public var role: String?
    public var point: CGPoint?

    public init(kind: Kind, at: Double, app: String? = nil, window: String? = nil, text: String? = nil, role: String? = nil, point: CGPoint? = nil) {
        self.kind = kind
        self.at = at
        self.app = app
        self.window = window
        self.text = text
        self.role = role
        self.point = point
    }
}

/// Where the person was: the app in front and its window's title.
public struct RecordedPlace: Equatable, Sendable {
    public var app: String?
    public var window: String?
    public init(app: String?, window: String?) {
        self.app = app
        self.window = window
    }
}

/// A key typed while recording. `chord`: the shortcut's name ("⌘S") when Command or Control was held. `secure`: a
/// password field had the keys, as far as accessibility or secure input could tell.
public struct RecordedKey: Equatable, Sendable {
    public var keyCode: UInt16
    public var characters: String?
    public var chord: String?
    public var secure: Bool
    public init(keyCode: UInt16, characters: String?, chord: String?, secure: Bool) {
        self.keyCode = keyCode
        self.characters = characters
        self.chord = chord
        self.secure = secure
    }
}

/// The steps of a recording as they happen: typing is summarised per field, scrolling per run, and the whole is held
/// to what a send may carry (shared/demonstration.ts DEMONSTRATION_LIMITS).
public struct RecordingTimeline: Sendable {
    public static let stepLimit = 200
    public static let textLimit = 200
    public static let hidden = "(hidden)"
    static let scrollGap = 1.2
    /// A frame this close to a password field's typing is never taken.
    static let secureMargin = 1.0
    static let beforeLetGo = 0.15

    public private(set) var steps: [RecordedStep] = []
    /// Times when a password field had the keys: no frame is taken from them.
    public private(set) var secureSpans: [ClosedRange<Double>] = []
    private var typing: (at: Double, last: Double, place: RecordedPlace, role: String?, text: String, secure: Bool)?
    private var scrolling: (at: Double, last: Double, point: CGPoint, place: RecordedPlace, dx: Double, dy: Double)?

    public init() {}

    public var isFull: Bool { steps.count >= Self.stepLimit }

    public mutating func click(at time: Double, point: CGPoint, place: RecordedPlace, label: String?, role: String?) {
        flush()
        if PointedElement.isSecure(role: role, subrole: nil) { secure(at: time) }
        append(RecordedStep(kind: .click, at: time, app: place.app, window: place.window, text: label, role: role, point: point))
    }

    /// `fieldRole`: the role of the field that has the keys, when known.
    public mutating func key(at time: Double, _ key: RecordedKey, place: RecordedPlace, fieldRole: String? = nil) {
        flushScroll()
        if key.secure { secure(at: time) }
        if let chord = key.chord {
            flushTyping()
            append(RecordedStep(kind: .key, at: time, app: place.app, window: place.window, text: chord))
            return
        }
        // Tab, Return and Escape leave the field: what follows is another field's.
        if Self.leavesField(key.keyCode) {
            if key.secure, var run = typing { run.secure = true; typing = run }
            flushTyping()
            return
        }
        if let current = typing, current.place != place || current.secure != key.secure { flushTyping() }
        var run = typing ?? (at: time, last: time, place: place, role: fieldRole, text: "", secure: key.secure)
        run.last = time
        if !run.secure, let characters = key.characters { run.text = Self.typed(run.text, characters) }
        typing = run
    }

    public mutating func scroll(at time: Double, point: CGPoint, place: RecordedPlace, dx: Double, dy: Double) {
        flushTyping()
        if let run = scrolling, time - run.last <= Self.scrollGap {
            scrolling = (run.at, time, run.point, run.place, run.dx + dx, run.dy + dy)
            return
        }
        flushScroll()
        scrolling = (time, time, point, place, dx, dy)
    }

    public mutating func appSwitch(at time: Double, place: RecordedPlace) {
        flush()
        append(RecordedStep(kind: .app, at: time, app: place.app, window: place.window))
    }

    /// A Control-Option hold let go: a trail (`still` false) or a spot held still.
    public mutating func pointed(at time: Double, point: CGPoint, place: RecordedPlace, label: String?, role: String?, still: Bool) {
        flush()
        append(RecordedStep(kind: still ? .mark : .point, at: time, app: place.app, window: place.window, text: label, role: role, point: point))
    }

    /// A password field has the keys now.
    public mutating func secure(at time: Double) {
        let span = (time - Self.secureMargin)...(time + Self.secureMargin)
        if let last = secureSpans.last, last.upperBound >= span.lowerBound {
            secureSpans[secureSpans.count - 1] = last.lowerBound...max(last.upperBound, span.upperBound)
        } else {
            secureSpans.append(span)
        }
    }

    public mutating func finish() {
        flush()
    }

    public func isSecure(at time: Double) -> Bool {
        secureSpans.contains { $0.contains(time) }
    }

    /// The moments a frame is taken from, at most `limit`, in time order: every pointing moment first, then the
    /// moment before each app switch, then clicks spread across the recording; never one while a password field had
    /// the keys. Each is the index of its step and the time of its frame.
    public func frameMoments(limit: Int) -> [(step: Int, at: Double)] {
        var chosen: [(step: Int, at: Double)] = []
        let open = { (time: Double) in !self.isSecure(at: time) }
        let points = steps.indices.filter { [.point, .mark].contains(steps[$0].kind) && open(steps[$0].at - Self.beforeLetGo) }
        let switches = steps.indices.filter { steps[$0].kind == .app && $0 > 0 && open(steps[$0].at - 0.3) }
        let clicks = steps.indices.filter { steps[$0].kind == .click && open(steps[$0].at) }
        // A trail fades from the moment it is let go: its frame is from just before.
        for index in points.prefix(limit) { chosen.append((index, max(0, steps[index].at - Self.beforeLetGo))) }
        for index in switches.prefix(max(0, limit - chosen.count)) { chosen.append((index, max(0, steps[index].at - 0.3))) }
        for index in Self.spread(clicks, count: max(0, limit - chosen.count)) { chosen.append((index, steps[index].at)) }
        return chosen.sorted { $0.at < $1.at }
    }

    /// `count` of `items`, evenly spaced, first and last kept.
    static func spread(_ items: [Int], count: Int) -> [Int] {
        guard count > 0, !items.isEmpty else { return [] }
        guard items.count > count else { return items }
        guard count > 1 else { return [items[0]] }
        return (0..<count).map { items[Int((Double($0) * Double(items.count - 1) / Double(count - 1)).rounded())] }
    }

    static func leavesField(_ keyCode: UInt16) -> Bool {
        [36, 48, 53, 76].contains(keyCode)
    }

    /// Text typed so far with one more key: backspace takes a character off, line breaks are left out.
    static func typed(_ text: String, _ characters: String) -> String {
        var result = text
        for character in characters {
            switch character {
            case "\u{8}", "\u{7F}":
                if !result.isEmpty { result.removeLast() }
            case "\r", "\n":
                continue
            default:
                if character.unicodeScalars.allSatisfy({ $0.properties.generalCategory == .control || $0.properties.generalCategory == .privateUse }) { continue }
                if result.count < textLimit { result.append(character) }
            }
        }
        return result
    }

    private mutating func flush() {
        flushTyping()
        flushScroll()
    }

    private mutating func flushTyping() {
        guard let run = typing else { return }
        typing = nil
        if run.secure {
            secure(at: run.last)
            append(RecordedStep(kind: .type, at: run.at, app: run.place.app, window: run.place.window, text: Self.hidden, role: "AXSecureTextField"))
        } else if !run.text.isEmpty {
            append(RecordedStep(kind: .type, at: run.at, app: run.place.app, window: run.place.window, text: run.text, role: run.role))
        }
    }

    private mutating func flushScroll() {
        guard let run = scrolling else { return }
        scrolling = nil
        guard abs(run.dx) + abs(run.dy) >= 3 else { return }
        let direction = abs(run.dy) >= abs(run.dx) ? (run.dy < 0 ? "down" : "up") : (run.dx < 0 ? "right" : "left")
        append(RecordedStep(kind: .scroll, at: run.at, app: run.place.app, window: run.place.window, text: direction, point: run.point))
    }

    private mutating func append(_ step: RecordedStep) {
        guard !isFull else { return }
        var kept = step
        kept.text = step.text.map { String($0.prefix(Self.textLimit)) }
        kept.app = step.app.map { String($0.prefix(80)) }
        kept.window = step.window.map { String($0.prefix(200)) }
        // A click is described once accessibility answers, after any key typed meanwhile: steps stay in time order.
        let at = steps.lastIndex { $0.at <= kept.at }.map { $0 + 1 } ?? 0
        steps.insert(kept, at: at)
    }

    /// The name of a shortcut, as macOS writes it: "⌘S", "⌃⇧Tab". Nil without Command or Control.
    public static func chord(keyCode: UInt16, characters: String?, control: Bool, option: Bool, shift: Bool, command: Bool) -> String? {
        guard control || command else { return nil }
        let names: [UInt16: String] = [36: "↩", 76: "↩", 48: "⇥", 49: "Space", 51: "⌫", 53: "esc", 117: "⌦", 123: "←", 124: "→", 125: "↓", 126: "↑",
                                       115: "Home", 119: "End", 116: "PageUp", 121: "PageDown"]
        guard let key = names[keyCode] ?? characters?.trimmingCharacters(in: .whitespacesAndNewlines).uppercased(), !key.isEmpty,
              key.unicodeScalars.allSatisfy({ $0.properties.generalCategory != .control }) else { return nil }
        return (control ? "⌃" : "") + (option ? "⌥" : "") + (shift ? "⇧" : "") + (command ? "⌘" : "") + key
    }
}

/// What a finished recording leaves for Electron in its folder: the video, and this as `timeline.json`, with each step
/// on the video's own clock (milliseconds from its first frame) and in points from the recorded display's top left.
public struct RecordingSummary: Equatable, Sendable {
    public struct Frame: Equatable, Sendable {
        public var step: Int
        public var file: String
        public init(step: Int, file: String) {
            self.step = step
            self.file = file
        }
    }

    public var video: String?
    public var durationMs: Int
    public var display: CGRect
    public var firstFrameAt: Double
    public var steps: [RecordedStep]
    public var frames: [Frame]

    public init(video: String?, durationMs: Int, display: CGRect, firstFrameAt: Double, steps: [RecordedStep], frames: [Frame]) {
        self.video = video
        self.durationMs = durationMs
        self.display = display
        self.firstFrameAt = firstFrameAt
        self.steps = steps
        self.frames = frames
    }

    public static func ms(_ time: Double, from start: Double) -> Int {
        let value = (time - start) * 1000
        return value.isFinite ? max(0, Int(value.rounded())) : 0
    }

    public var json: Data {
        let pictured = Dictionary(frames.map { ($0.step, $0.file) }, uniquingKeysWith: { first, _ in first })
        let described: [[String: Any]] = steps.enumerated().map { index, step in
            var fields: [String: Any] = ["kind": step.kind.rawValue, "at": Self.ms(step.at, from: firstFrameAt)]
            for (key, value) in [("app", step.app), ("window", step.window), ("text", step.text), ("role", step.role)] {
                if let value, !value.isEmpty { fields[key] = value }
            }
            if let point = step.point {
                fields["x"] = PointerEvent.whole(point.x - display.minX)
                fields["y"] = PointerEvent.whole(point.y - display.minY)
            }
            if let file = pictured[index] { fields["frame"] = file }
            return fields
        }
        var object: [String: Any] = [
            "durationMs": durationMs, "steps": described,
            "display": ["width": PointerEvent.whole(display.width), "height": PointerEvent.whole(display.height)],
        ]
        if let video { object["video"] = video }
        return (try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys, .withoutEscapingSlashes])) ?? Data("{}".utf8)
    }
}
