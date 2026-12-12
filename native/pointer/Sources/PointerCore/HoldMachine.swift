import CoreGraphics

/// The modifier keys the gestures are made of; caps lock, fn and the numeric pad flag are never part of a gesture.
public struct Modifiers: OptionSet, Hashable, Sendable {
    public let rawValue: UInt8
    public init(rawValue: UInt8) { self.rawValue = rawValue }

    public static let control = Modifiers(rawValue: 1 << 0)
    public static let option = Modifiers(rawValue: 1 << 1)
    public static let shift = Modifiers(rawValue: 1 << 2)
    public static let command = Modifiers(rawValue: 1 << 3)

    /// From a `CGEventFlags` raw value.
    public init(eventFlags: UInt64) {
        var modifiers: Modifiers = []
        if eventFlags & 0x40000 != 0 { modifiers.insert(.control) }
        if eventFlags & 0x80000 != 0 { modifiers.insert(.option) }
        if eventFlags & 0x20000 != 0 { modifiers.insert(.shift) }
        if eventFlags & 0x100000 != 0 { modifiers.insert(.command) }
        self = modifiers
    }
}

public enum HoldInput: Equatable, Sendable {
    case modifiers(Modifiers, at: Double, point: CGPoint)
    case key(code: UInt16, at: Double)
    case moved(CGPoint, at: Double)
    case tick(at: Double)
}

public enum CancelReason: String, Sendable {
    case key, escape, modifier
}

public enum HoldOutput: Equatable, Sendable {
    /// The hold lasted the dwell: the outline shows.
    case began(CGPoint)
    case moved(CGPoint)
    /// Let go after the outline showed: the input opens.
    case released(CGPoint)
    /// The outline goes without opening anything.
    case cancelled(CancelReason)
    /// Escape with no modifier held and no hold going on.
    case escape
    case tripleTap
}

/// The hold-to-point gesture and the triple tap of Control, fed key and pointer events in order with their times in
/// seconds. A hold shows nothing until it has lasted `dwell`, so a quick tap opens nothing; a key typed during a hold
/// (⌃⌥Space, a shortcut) ends it quietly and nothing more happens until every modifier is let go.
public struct HoldMachine: Sendable {
    public static let dwell: Double = 0.4
    public static let tapMaxHold: Double = 0.4
    public static let tripleTapWindow: Double = 1.0
    public static let escapeKeyCode: UInt16 = 53

    private enum Phase: Equatable {
        case idle
        case pending(since: Double)
        case holding
        /// Waiting for every modifier to be let go.
        case latched
    }

    public let gesture: Modifiers
    private var phase: Phase = .idle
    private var held: Modifiers = []
    private var point: CGPoint = .zero
    private var controlDownAt: Double?
    private var taps: [Double] = []

    public init(gesture: Modifiers = [.control, .option]) {
        self.gesture = gesture
    }

    /// When a `tick` would end the dwell, while one is running.
    public var dwellEndsAt: Double? {
        if case .pending(let since) = phase { return since + Self.dwell }
        return nil
    }

    public var isHolding: Bool { phase == .holding }

    /// Whether pointer moves matter now: a hold is starting or showing.
    public var wantsMoves: Bool {
        switch phase {
        case .pending, .holding: return true
        case .idle, .latched: return false
        }
    }

    public mutating func handle(_ input: HoldInput) -> [HoldOutput] {
        switch input {
        case .modifiers(let modifiers, let time, let at):
            point = at
            var outputs = trackTripleTap(modifiers, at: time)
            held = modifiers
            outputs += modifiersChanged(modifiers, at: time)
            return outputs
        case .key(let code, _):
            controlDownAt = nil
            taps.removeAll()
            return keyDown(code)
        case .moved(let at, let time):
            point = at
            if phase == .holding { return [.moved(at)] }
            return dwell(at: time)
        case .tick(let time):
            return dwell(at: time)
        }
    }

    /// Another shortcut took these keys: a hold starting or showing ends quietly, and nothing more happens until every
    /// modifier is let go.
    public mutating func cancel() -> [HoldOutput] {
        switch phase {
        case .pending:
            phase = held.isEmpty ? .idle : .latched
            return []
        case .holding:
            phase = held.isEmpty ? .idle : .latched
            return [.cancelled(.key)]
        case .idle, .latched:
            return []
        }
    }

    /// Everything stops, as when the key watch goes away.
    public mutating func reset() -> [HoldOutput] {
        let wasHolding = phase == .holding
        phase = .idle
        held = []
        controlDownAt = nil
        taps.removeAll()
        return wasHolding ? [.cancelled(.modifier)] : []
    }

    private mutating func dwell(at time: Double) -> [HoldOutput] {
        guard case .pending(let since) = phase, time >= since + Self.dwell - 1e-9 else { return [] }
        phase = .holding
        return [.began(point)]
    }

    private mutating func modifiersChanged(_ modifiers: Modifiers, at time: Double) -> [HoldOutput] {
        switch phase {
        case .idle:
            if modifiers == gesture { phase = .pending(since: time) }
            return []
        case .pending:
            if modifiers == gesture { return dwell(at: time) }
            phase = modifiers.isEmpty ? .idle : .latched
            return []
        case .holding:
            if modifiers == gesture { return [] }
            phase = modifiers.isEmpty ? .idle : .latched
            return modifiers.isStrictSubset(of: gesture) ? [.released(point)] : [.cancelled(.modifier)]
        case .latched:
            if modifiers.isEmpty { phase = .idle }
            return []
        }
    }

    private mutating func keyDown(_ code: UInt16) -> [HoldOutput] {
        switch phase {
        case .pending:
            phase = .latched
            return []
        case .holding:
            phase = .latched
            return [.cancelled(code == Self.escapeKeyCode ? .escape : .key)]
        case .idle:
            return code == Self.escapeKeyCode && held.isEmpty ? [.escape] : []
        case .latched:
            return []
        }
    }

    /// Control pressed and let go alone, three times, each press at most `tapMaxHold` long and all within
    /// `tripleTapWindow`. Another modifier, or a key typed with Control, starts the count again.
    private mutating func trackTripleTap(_ modifiers: Modifiers, at time: Double) -> [HoldOutput] {
        let before = held
        if !modifiers.subtracting(.control).isEmpty {
            controlDownAt = nil
            taps.removeAll()
            return []
        }
        if modifiers.contains(.control), !before.contains(.control) {
            controlDownAt = time
            return []
        }
        guard !modifiers.contains(.control), before.contains(.control) else { return [] }
        defer { controlDownAt = nil }
        guard let downAt = controlDownAt, time - downAt <= Self.tapMaxHold else {
            taps.removeAll()
            return []
        }
        taps.append(time)
        taps.removeAll { time - $0 > Self.tripleTapWindow }
        guard taps.count >= 3 else { return [] }
        taps.removeAll()
        return [.tripleTap]
    }
}
