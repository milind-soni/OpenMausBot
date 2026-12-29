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
}

public enum CancelReason: String, Sendable {
    case key, escape, modifier
}

public enum HoldOutput: Equatable, Sendable {
    /// The exact pair went down: the pointer shows at once.
    case began(CGPoint)
    case moved(CGPoint)
    /// Let go after the pointer moved, or after a still hold of at least `stillHold`: a capture is made.
    case released(CGPoint)
    /// The pointer goes without a capture: a key or another modifier came, or the pair was let go too soon without moving.
    case cancelled(CancelReason)
    /// Escape with no modifier held and no hold going on.
    case escape
    case tripleTap
    /// The area keys went down, arming the next drag.
    case areaBegan(CGPoint)
    /// The area keys were let go; a box being dragged carries on until the mouse button is let go.
    case areaReleased
    /// A key was typed with the area keys down, or another shortcut took them: selection ends without a capture.
    case areaCancelled
}

/// The hold-to-point gesture and the triple tap of Control, fed key and pointer events in order with their times in
/// seconds. The moment exactly Control and Option are down the hold is live and the pointer shows; every pointer
/// position from then on is kept. Let go after moving `moveDistance` or more and it is a trail; let go without moving
/// it is a spot, but only after `stillHold`, so a quick ⌃⌥ tap captures nothing. A key typed during a hold (⌃⌥Space, a
/// shortcut) ends it quietly and nothing more happens until every modifier is let go. Control, Option and Command
/// together (`area`) arm box selection instead, whether they go down at once or Command joins a Control-Option hold.
public struct HoldMachine: Sendable {
    public static let stillHold: Double = 0.4
    public static let moveDistance: CGFloat = 8
    public static let tapMaxHold: Double = 0.4
    public static let tripleTapWindow: Double = 1.0
    public static let escapeKeyCode: UInt16 = 53

    private enum Phase: Equatable {
        case idle
        case holding(since: Double, from: CGPoint)
        /// The area keys are down.
        case area
        /// Waiting for every modifier to be let go.
        case latched
    }

    public let gesture: Modifiers
    public let area: Modifiers
    private var phase: Phase = .idle
    private var held: Modifiers = []
    private var point: CGPoint = .zero
    private var travelled = false
    private var controlDownAt: Double?
    private var taps: [Double] = []

    public init(gesture: Modifiers = [.control, .option], area: Modifiers = [.control, .option, .command]) {
        self.gesture = gesture
        self.area = area
    }

    public var isHolding: Bool {
        if case .holding = phase { return true }
        return false
    }

    public var isArea: Bool { phase == .area }

    /// Whether pointer moves matter now: a point hold or an area gesture is active.
    public var wantsMoves: Bool { isHolding || isArea }

    public mutating func handle(_ input: HoldInput) -> [HoldOutput] {
        switch input {
        case .modifiers(let modifiers, let time, let at):
            if !isHolding { point = at }
            var outputs = trackTripleTap(modifiers, at: time)
            held = modifiers
            outputs += modifiersChanged(modifiers, at: time)
            return outputs
        case .key(let code, _):
            controlDownAt = nil
            taps.removeAll()
            return keyDown(code)
        case .moved(let at, _):
            if phase == .area {
                point = at
                return [.moved(at)]
            }
            guard case .holding(_, let from) = phase else { return [] }
            point = at
            if !travelled, hypot(at.x - from.x, at.y - from.y) >= Self.moveDistance { travelled = true }
            return [.moved(at)]
        }
    }

    /// Another shortcut took these keys: a hold showing ends quietly, and nothing more happens until every modifier is
    /// let go.
    public mutating func cancel() -> [HoldOutput] {
        guard isHolding || isArea else { return [] }
        let wasArea = isArea
        phase = held.isEmpty ? .idle : .latched
        return [wasArea ? .areaCancelled : .cancelled(.key)]
    }

    /// Everything stops, as when the key watch goes away.
    public mutating func reset() -> [HoldOutput] {
        let wasHolding = isHolding, wasArea = isArea
        phase = .idle
        held = []
        controlDownAt = nil
        taps.removeAll()
        return wasHolding ? [.cancelled(.modifier)] : wasArea ? [.areaCancelled] : []
    }

    private mutating func modifiersChanged(_ modifiers: Modifiers, at time: Double) -> [HoldOutput] {
        switch phase {
        case .idle:
            if modifiers == area {
                phase = .area
                return [.areaBegan(point)]
            }
            guard modifiers == gesture else { return [] }
            phase = .holding(since: time, from: point)
            travelled = false
            return [.began(point)]
        case .holding(let since, _):
            if modifiers == gesture { return [] }
            // Command joining the pair: the point goes quietly and the crosshair takes its place.
            if modifiers == area {
                phase = .area
                return [.cancelled(.modifier), .areaBegan(point)]
            }
            phase = modifiers.isEmpty ? .idle : .latched
            guard modifiers.isStrictSubset(of: gesture) else { return [.cancelled(.modifier)] }
            return travelled || time - since >= Self.stillHold - 1e-9 ? [.released(point)] : [.cancelled(.modifier)]
        case .area:
            if modifiers == area { return [] }
            phase = modifiers.isEmpty ? .idle : .latched
            return [.areaReleased]
        case .latched:
            if modifiers.isEmpty { phase = .idle }
            return []
        }
    }

    private mutating func keyDown(_ code: UInt16) -> [HoldOutput] {
        switch phase {
        case .holding:
            phase = .latched
            return [.cancelled(code == Self.escapeKeyCode ? .escape : .key)]
        case .area:
            phase = .latched
            return [.areaCancelled]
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

package struct AreaSelection {
    package let start: CGPoint?
    package let display: CGRect
    package let menu: Bool

    package init(start: CGPoint?, display: CGRect, menu: Bool) {
        self.start = start
        self.display = display
        self.menu = menu
    }

    package var showsCrosshair: Bool { menu || start != nil }
}
