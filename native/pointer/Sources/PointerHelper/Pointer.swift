import AppKit
import ApplicationServices
import PointerCore
import QuartzCore

/// Keys in, the drawn pointer and trail out, and a capture at each let-go. It observes only: it never clicks, types or
/// moves anything.
final class Pointer {
    /// While a hold shows, the pointer is read at the display's pace so the drawn one and the trail move smoothly.
    private static let framesPerSecond = 60.0
    private static let trustCheckSeconds = 3.0

    private var machine = HoldMachine()
    private let overlay: Overlay
    private let chip = AccessChip()
    private let hits: HitTester
    private let capturer: Capturer
    private let poll = FlagsPoll()
    private let simulated: Bool
    private var inbox: KeyInbox?
    private var tap: EventTapWatch?
    private var strings = PointerStrings()
    private var look = PointerLook()
    private var trail = TrailRecorder()
    private var dwell: DispatchWorkItem?
    private var accessWatch: Timer?
    private var trustWatch: Timer?
    private var frames: Timer?
    private var lastMove: CGPoint?
    private var holding = false
    private var askedForAccess = false
    private var cardOpen = false
    private var captures = 0
    private let icons = AppIcons()

    /// `simulated`: development only; holds come over stdin and no key is watched.
    init(ownerPid: pid_t, capturable: Bool, simulated: Bool) {
        // The app's own windows can be pointed at and pictured like any other; its input and this helper's overlay are
        // kept out of pictures by their sharing type, except in the development switch that leaves them capturable.
        hits = HitTester(skipped: [getpid()])
        capturer = Capturer(skipped: capturable ? [getpid(), ownerPid] : [getpid()])
        overlay = Overlay(capturable: capturable)
        self.simulated = simulated
    }

    func start() {
        let trusted = AXIsProcessTrusted()
        Pipe.send(.ready(accessibility: trusted, screenRecording: CGPreflightScreenCaptureAccess()))
        if simulated { return }
        let inbox = KeyInbox { [weak self] events in self?.handle(events) }
        self.inbox = inbox
        if trusted, startTap() { return }
        if trusted { Pipe.send(.log("the key watch could not start")) }
        poll.start { [weak self] event in self?.handle([event]) }
        accessWatch = Timer.scheduledTimer(withTimeInterval: 2, repeats: true) { [weak self] _ in
            guard let self, AXIsProcessTrusted() else { return }
            self.accessWatch?.invalidate()
            self.accessWatch = nil
            Pipe.send(.access(accessibility: true))
            if self.startTap() { self.poll.stop() }
        }
    }

    func command(_ command: PointerCommand) {
        switch command {
        case .strings(let next):
            strings = next
        case .look(let next):
            look = next
            overlay.setLook(next)
        case .pictures(let directory):
            capturer.directory = URL(fileURLWithPath: directory, isDirectory: true)
        case .exclude(let windows):
            capturer.excluded = Set(windows)
        case .askScreenAccess:
            // macOS asks once; after that the answer is only changed in System Settings.
            _ = CGRequestScreenCaptureAccess()
            Pipe.send(.screenAccess(CGPreflightScreenCaptureAccess()))
        case .clear:
            cardOpen = false
        case .cancel:
            apply(machine.cancel())
        case .devHold(let phase, let point):
            guard simulated else { return }
            switch phase {
            case .down: apply([.began(point)])
            case .move: apply([.moved(point)])
            case .up: apply([.released(point)])
            }
        case .quit:
            exit(0)
        }
    }

    /// macOS: a filtering tap left in place after Accessibility is taken away can hold up every key press, so the
    /// helper leaves and Electron starts one that waits for the grant again.
    private func startTap() -> Bool {
        guard let inbox, let watch = EventTapWatch.start(inbox: inbox) else { return false }
        tap = watch
        trustWatch = Timer.scheduledTimer(withTimeInterval: Self.trustCheckSeconds, repeats: true) { _ in
            guard !AXIsProcessTrusted() else { return }
            Pipe.send(.access(accessibility: false))
            exit(0)
        }
        return true
    }

    private var watching: Bool { tap != nil || simulated }

    private func handle(_ events: [KeyEvent]) {
        for event in events {
            switch event.kind {
            case .flags, .disabled:
                apply(machine.handle(.modifiers(event.modifiers, at: event.time, point: event.location)))
            case .key:
                apply(machine.handle(.key(code: event.keyCode, at: event.time)))
            }
        }
    }

    private func apply(_ outputs: [HoldOutput]) {
        for output in outputs {
            switch output {
            case .began(let point):
                guard watching else {
                    guard !askedForAccess else { continue }
                    askedForAccess = true
                    chip.show(at: point, strings: strings) { Pipe.send(.allow) }
                    Pipe.send(.needsAccess(point))
                    // The chip asks once: left alone, the modifier poll stops until Show and tell is turned on again,
                    // and only the cheap grant check keeps running.
                    DispatchQueue.main.asyncAfter(deadline: .now() + AccessChip.visibleFor + 1) { [weak self] in
                        guard let self, !AXIsProcessTrusted() else { return }
                        self.poll.stop()
                    }
                    continue
                }
                chip.hide()
                holding = true
                trail.begin(at: point, time: CACurrentMediaTime())
                Pipe.send(.hold(point))
                moved(to: point)
            case .moved(let point):
                guard holding else { continue }
                moved(to: point)
            case .released(let point):
                guard holding else { continue }
                holding = false
                trail.add(point, time: CACurrentMediaTime())
                overlay.fade()
                release(at: point)
            case .cancelled(let reason):
                guard holding else { continue }
                holding = false
                overlay.fade()
                Pipe.send(.cancel(reason))
            case .escape:
                if cardOpen { Pipe.send(.escape) }
            case .tripleTap:
                Pipe.send(.tripleTap)
            }
        }
        followPointer(watching && !simulated && machine.wantsMoves)
        scheduleDwell()
    }

    private func moved(to point: CGPoint) {
        trail.add(point, time: CACurrentMediaTime())
        overlay.draw(pointer: point, trail: trail.isTrail ? trail.drawn : [])
    }

    /// What was pointed at is asked of accessibility where the gesture ended and, for a trail, where it began; then the
    /// capture goes to Electron and its picture follows.
    private func release(at point: CGPoint) {
        captures += 1
        let id = captures
        let path = trail.simplified()
        let start = path.first?.point
        let display = Screens.display(containing: point)
        hits.resolve(point) { [weak self] end in
            guard let self else { return }
            let finish = { (begin: PointTarget?) in
                let capture = PointCapture(
                    id: id, point: point, display: display, path: path,
                    app: end?.app ?? begin?.app, windowTitle: end?.windowTitle ?? begin?.windowTitle,
                    element: end?.element, startElement: begin?.element == end?.element ? nil : begin?.element,
                    icon: (end?.app ?? begin?.app).flatMap { self.icons.dataURL($0.pid) }
                )
                self.cardOpen = true
                Pipe.send(.capture(capture))
                self.capturer.picture(of: capture, look: self.look) { Pipe.send(.picture(id: id, $0)) }
            }
            guard let start, hypot(start.x - point.x, start.y - point.y) > TrailRecorder.threshold else { return finish(nil) }
            self.hits.resolve(start) { finish($0) }
        }
    }

    /// The pointer is read only while a hold shows, so no pointer event ever passes through this helper.
    private func followPointer(_ wanted: Bool) {
        guard wanted else {
            frames?.invalidate()
            frames = nil
            lastMove = nil
            return
        }
        guard frames == nil else { return }
        let timer = Timer(timeInterval: 1 / Self.framesPerSecond, repeats: true) { [weak self] _ in
            guard let self else { return }
            let point = Screens.pointer()
            guard point != self.lastMove else { return }
            self.lastMove = point
            self.apply(self.machine.handle(.moved(point, at: CACurrentMediaTime())))
        }
        RunLoop.main.add(timer, forMode: .common)
        frames = timer
    }

    private func scheduleDwell() {
        dwell?.cancel()
        dwell = nil
        guard let end = machine.dwellEndsAt else { return }
        let work = DispatchWorkItem { [weak self] in
            guard let self else { return }
            self.apply(self.machine.handle(.tick(at: CACurrentMediaTime())))
        }
        dwell = work
        DispatchQueue.main.asyncAfter(deadline: .now() + max(0, end - CACurrentMediaTime()) + 0.001, execute: work)
    }
}

/// Apps' icons as small PNG data URLs, made once per app.
final class AppIcons {
    private static let side = 64
    private var made: [pid_t: String] = [:]

    func dataURL(_ pid: pid_t) -> String? {
        if let cached = made[pid] { return cached }
        guard let icon = NSRunningApplication(processIdentifier: pid)?.icon,
              let bitmap = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: Self.side, pixelsHigh: Self.side, bitsPerSample: 8, samplesPerPixel: 4,
                                            hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0) else { return nil }
        NSGraphicsContext.saveGraphicsState()
        NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: bitmap)
        icon.draw(in: NSRect(x: 0, y: 0, width: Self.side, height: Self.side))
        NSGraphicsContext.restoreGraphicsState()
        guard let png = bitmap.representation(using: .png, properties: [:]) else { return nil }
        let url = "data:image/png;base64,\(png.base64EncodedString())"
        made[pid] = url
        return url
    }
}
