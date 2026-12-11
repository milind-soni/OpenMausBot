import AppKit
import CoreGraphics
import Foundation
import os
import PointerCore
import QuartzCore

struct KeyEvent {
    enum Kind { case flags, key, moved, disabled }
    var kind: Kind
    var modifiers: Modifiers
    var location: CGPoint
    var keyCode: UInt16 = 0
    var time: Double
}

/// Key and pointer events, batched onto the main thread.
final class KeyInbox: @unchecked Sendable {
    private let pending = OSAllocatedUnfairLock<(events: [KeyEvent], scheduled: Bool)>(uncheckedState: ([], false))
    private let handle: ([KeyEvent]) -> Void

    init(_ handle: @escaping ([KeyEvent]) -> Void) {
        self.handle = handle
    }

    func append(_ event: KeyEvent) {
        let schedule = pending.withLockUnchecked { state -> Bool in
            state.events.append(event)
            defer { state.scheduled = true }
            return !state.scheduled
        }
        guard schedule else { return }
        DispatchQueue.main.async { [self] in
            let events = pending.withLockUnchecked { state -> [KeyEvent] in
                defer { state = ([], false) }
                return state.events
            }
            handle(events)
        }
    }
}

/// A session event tap on a thread of its own. macOS: a filtering tap needs Accessibility only, where a listen-only
/// tap of key events needs Input Monitoring, so this tap is a filter that hands every event back unchanged. It is
/// created only once Accessibility is granted, so creating it never prompts.
final class EventTapWatch: @unchecked Sendable {
    private let inbox: KeyInbox
    private let movesWanted = OSAllocatedUnfairLock(initialState: false)
    private var port: CFMachPort?

    private init(inbox: KeyInbox) {
        self.inbox = inbox
    }

    static func start(inbox: KeyInbox) -> EventTapWatch? {
        let watch = EventTapWatch(inbox: inbox)
        let ready = DispatchSemaphore(value: 0)
        var started = false
        let thread = Thread {
            started = watch.install()
            ready.signal()
            if started { CFRunLoopRun() }
        }
        thread.name = "pointer-keys"
        thread.qualityOfService = .userInteractive
        thread.start()
        ready.wait()
        return started ? watch : nil
    }

    /// Pointer moves cross to the main thread only while a hold wants them.
    func wantMoves(_ wanted: Bool) {
        movesWanted.withLock { $0 = wanted }
    }

    private func install() -> Bool {
        let types: [CGEventType] = [.flagsChanged, .keyDown, .mouseMoved, .leftMouseDragged, .rightMouseDragged, .otherMouseDragged]
        let mask = types.reduce(CGEventMask(0)) { $0 | (CGEventMask(1) << $1.rawValue) }
        let me = Unmanaged.passRetained(self)
        guard let port = CGEvent.tapCreate(
            tap: .cgSessionEventTap,
            place: .tailAppendEventTap,
            options: .defaultTap,
            eventsOfInterest: mask,
            callback: { _, type, event, info in
                if let info { Unmanaged<EventTapWatch>.fromOpaque(info).takeUnretainedValue().receive(type, event) }
                return Unmanaged.passUnretained(event)
            },
            userInfo: me.toOpaque()
        ), let source = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, port, 0) else {
            me.release()
            return false
        }
        self.port = port
        CFRunLoopAddSource(CFRunLoopGetCurrent(), source, .commonModes)
        CGEvent.tapEnable(tap: port, enable: true)
        return true
    }

    private func receive(_ type: CGEventType, _ event: CGEvent) {
        let now = CACurrentMediaTime()
        switch type {
        case .tapDisabledByTimeout, .tapDisabledByUserInput:
            if let port { CGEvent.tapEnable(tap: port, enable: true) }
            inbox.append(KeyEvent(kind: .disabled, modifiers: Modifiers(eventFlags: CGEventSource.flagsState(.combinedSessionState).rawValue), location: event.location, time: now))
        case .flagsChanged:
            inbox.append(KeyEvent(kind: .flags, modifiers: Modifiers(eventFlags: event.flags.rawValue), location: event.location, time: now))
        case .keyDown:
            guard event.getIntegerValueField(.keyboardEventAutorepeat) == 0 else { return }
            let code = UInt16(truncatingIfNeeded: event.getIntegerValueField(.keyboardEventKeycode))
            inbox.append(KeyEvent(kind: .key, modifiers: Modifiers(eventFlags: event.flags.rawValue), location: event.location, keyCode: code, time: now))
        default:
            guard movesWanted.withLock({ $0 }) else { return }
            inbox.append(KeyEvent(kind: .moved, modifiers: Modifiers(eventFlags: event.flags.rawValue), location: event.location, time: now))
        }
    }
}

/// Without Accessibility no tap may be made; the modifier state is still readable, so a hold can show where to allow it.
final class FlagsPoll {
    private var timer: Timer?
    private var last: Modifiers = []

    func start(_ deliver: @escaping (KeyEvent) -> Void) {
        timer = Timer.scheduledTimer(withTimeInterval: 0.05, repeats: true) { [weak self] _ in
            guard let self else { return }
            let modifiers = Modifiers(eventFlags: CGEventSource.flagsState(.combinedSessionState).rawValue)
            guard modifiers != last else { return }
            last = modifiers
            deliver(KeyEvent(kind: .flags, modifiers: modifiers, location: Screens.pointer(), time: CACurrentMediaTime()))
        }
    }

    func stop() {
        timer?.invalidate()
        timer = nil
    }
}
