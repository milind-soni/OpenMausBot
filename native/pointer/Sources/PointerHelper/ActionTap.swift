import AppKit
import CoreGraphics
import os
import QuartzCore

/// A click, key or scroll seen while recording, read off its CGEvent inside the tap.
struct TapAction: Sendable {
    enum Kind: Sendable { case click, key, scroll }
    var kind: Kind
    var location: CGPoint
    var flags: CGEventFlags
    var keyCode: UInt16 = 0
    var characters: String?
    var dx: Double = 0
    var dy: Double = 0
    var time: Double

    init?(_ type: CGEventType, _ event: CGEvent, time: Double) {
        location = event.location
        flags = event.flags
        self.time = time
        switch type {
        case .leftMouseDown, .rightMouseDown:
            kind = .click
        case .keyDown:
            guard event.getIntegerValueField(.keyboardEventAutorepeat) == 0 else { return nil }
            kind = .key
            keyCode = UInt16(truncatingIfNeeded: event.getIntegerValueField(.keyboardEventKeycode))
            var length = 0
            var units = [UniChar](repeating: 0, count: 8)
            event.keyboardGetUnicodeString(maxStringLength: 8, actualStringLength: &length, unicodeString: &units)
            characters = length > 0 ? String(utf16CodeUnits: units, count: length) : nil
        case .scrollWheel:
            kind = .scroll
            dy = Double(event.getIntegerValueField(.scrollWheelEventDeltaAxis1))
            dx = Double(event.getIntegerValueField(.scrollWheelEventDeltaAxis2))
        default:
            return nil
        }
    }
}

/// Clicks, keys and scrolls while a recording runs, on a thread of its own, handed to the main thread in batches.
/// macOS: like the key watch (KeyWatch.swift) this is a filtering tap that hands every event back unchanged, because a
/// listen-only tap of key events needs Input Monitoring and a filter needs Accessibility only. It takes no pointer
/// moves, and it exists only while recording.
final class ActionTap: @unchecked Sendable {
    private let pending = OSAllocatedUnfairLock<(actions: [TapAction], scheduled: Bool)>(uncheckedState: ([], false))
    private let handle: ([TapAction]) -> Void
    private var port: CFMachPort?
    private var loop: CFRunLoop?

    private init(handle: @escaping ([TapAction]) -> Void) {
        self.handle = handle
    }

    static func start(_ handle: @escaping ([TapAction]) -> Void) -> ActionTap? {
        let tap = ActionTap(handle: handle)
        let ready = DispatchSemaphore(value: 0)
        var started = false
        let thread = Thread {
            started = tap.install()
            ready.signal()
            if started { CFRunLoopRun() }
        }
        thread.name = "pointer-recording-actions"
        thread.qualityOfService = .userInteractive
        thread.start()
        ready.wait()
        return started ? tap : nil
    }

    func stop() {
        if let port { CGEvent.tapEnable(tap: port, enable: false); CFMachPortInvalidate(port) }
        if let loop { CFRunLoopStop(loop) }
        port = nil
        loop = nil
    }

    private func install() -> Bool {
        let types: [CGEventType] = [.leftMouseDown, .rightMouseDown, .keyDown, .scrollWheel]
        let mask = types.reduce(CGEventMask(0)) { $0 | (CGEventMask(1) << $1.rawValue) }
        let me = Unmanaged.passRetained(self)
        guard let port = CGEvent.tapCreate(
            tap: .cgSessionEventTap,
            place: .tailAppendEventTap,
            options: .defaultTap,
            eventsOfInterest: mask,
            callback: { _, type, event, info in
                if let info { Unmanaged<ActionTap>.fromOpaque(info).takeUnretainedValue().receive(type, event) }
                return Unmanaged.passUnretained(event)
            },
            userInfo: me.toOpaque()
        ), let source = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, port, 0) else {
            me.release()
            return false
        }
        self.port = port
        loop = CFRunLoopGetCurrent()
        CFRunLoopAddSource(CFRunLoopGetCurrent(), source, .commonModes)
        CGEvent.tapEnable(tap: port, enable: true)
        return true
    }

    private func receive(_ type: CGEventType, _ event: CGEvent) {
        if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
            if let port { CGEvent.tapEnable(tap: port, enable: true) }
            return
        }
        guard let action = TapAction(type, event, time: CACurrentMediaTime()) else { return }
        let schedule = pending.withLockUnchecked { state -> Bool in
            state.actions.append(action)
            defer { state.scheduled = true }
            return !state.scheduled
        }
        guard schedule else { return }
        DispatchQueue.main.async { [self] in
            let actions = pending.withLockUnchecked { state -> [TapAction] in
                defer { state = ([], false) }
                return state.actions
            }
            handle(actions)
        }
    }
}
