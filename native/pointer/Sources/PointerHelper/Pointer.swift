import AppKit
import ApplicationServices
import PointerCore
import QuartzCore

/// Keys in, the drawn pointer and trail out, and a capture at each let-go; with the area keys, a crosshair and a capture
/// of the box dragged. It never clicks, types or moves anything; the one press it keeps from other apps is the drag
/// that makes a box.
final class Pointer {
    private static let trustCheckSeconds = 3.0
    /// A capture is sent this long after the keys are let go at the latest: accessibility that answers later is left out.
    private static let releaseDeadline = 0.1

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
    private var accessWatch: Timer?
    private var trustWatch: Timer?
    private let clock = FrameClock()
    private var lastMove: CGPoint?
    /// Where the hold began, asked of accessibility once in the background while the hold goes on.
    private var startTarget: PointTarget?
    private var startPoint: CGPoint?
    private var timing = HoldTiming()
    private var holding = false
    private var askedForAccess = false
    private var cardOpen = false
    private var captures = 0
    private let icons = AppIcons()
    private lazy var recorder = Recorder(hits: hits)
    /// The crosshair showing: where its box began once the button went down, the display it is kept on, and whether it
    /// came from the app's menu rather than the keys.
    private var area: (start: CGPoint?, display: CGRect, menu: Bool)?
    private var areaTap: AreaTap?
    /// A crosshair from the menu goes by itself after this long with nothing pressed.
    private static let menuAreaSeconds = 30.0
    private var menuAreaTimer: Timer?

    /// `simulated`: development only; holds come over stdin and no key is watched.
    init(ownerPid: pid_t, simulated: Bool) {
        // The app's own windows can be pointed at and pictured like any other. This helper's overlay (by its process)
        // and the app's input (by the window number Electron sends) are left out of the helper's own pictures by name,
        // and stay visible to screen recordings and screen sharing.
        hits = HitTester(skipped: [getpid()])
        capturer = Capturer(skipped: [getpid()])
        overlay = Overlay()
        self.simulated = simulated
    }

    func start() {
        // The display link is made ahead and left paused.
        clock.start(on: NSScreen.main) { _ in }
        clock.stop()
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
            recorder.exclude(Set(windows))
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
        case .devArea(let rect):
            guard simulated else { return }
            boxed(rect)
        case .pointAt:
            let point = Screens.pointer()
            guard !simulated else { return }
            guard watching else { return askForAccess(at: point) }
            guard !holding, area == nil else { return }
            beginArea(at: point, menu: true)
            followPointer(true)
        case .voice:
            break
        case .record(.start(let directory, let stop)):
            recorder.start(directory: URL(fileURLWithPath: directory, isDirectory: true), stop: stop, excluded: capturer.excluded)
        case .record(.stop):
            recorder.stop()
        case .record(.cancel):
            recorder.cancel()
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
            // A key ends a crosshair from the menu, or a box still being dragged after the area keys were let go, and
            // does nothing else here.
            if event.kind == .key, area != nil, !machine.isArea {
                endArea()
                continue
            }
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
                timing.began(at: CACurrentMediaTime())
                guard watching else {
                    askForAccess(at: point)
                    continue
                }
                // The keys take over from a crosshair the menu showed.
                if area?.menu == true { endArea() }
                chip.hide()
                holding = true
                trail.begin(at: point, time: CACurrentMediaTime())
                lastMove = point
                startPoint = point
                startTarget = nil
                hits.resolve(point) { [weak self] found in
                    guard let self, self.startPoint == point else { return }
                    self.startTarget = found
                }
                overlay.draw(pointer: point, trail: [])
                // Committed now rather than at the end of this turn of the run loop: the pointer makes the next frame.
                CATransaction.flush()
                Pipe.send(.hold(point))
            case .moved(let point):
                if let area {
                    overlay.area(at: point, from: area.start)
                    continue
                }
                guard holding else { continue }
                let wasTrail = trail.isTrail
                moved(to: point)
                // While recording the mic is already the narration's.
                if !wasTrail, trail.isTrail, !recorder.isBusy {
                    timing.trailStarted(at: CACurrentMediaTime())
                    Pipe.send(.voice(.trail(at: CACurrentMediaTime(), startedAt: trail.startedAt)))
                }
            case .released(let point):
                guard holding else { continue }
                holding = false
                trail.add(point, time: CACurrentMediaTime())
                overlay.fade()
                timing.released(at: CACurrentMediaTime())
                if recorder.isRecording { recorder.pointed(at: point, still: !trail.isTrail) } else { release(at: point) }
            case .cancelled(let reason):
                guard holding else { continue }
                holding = false
                overlay.fade()
                Pipe.send(.cancel(reason))
            case .escape:
                if cardOpen { Pipe.send(.escape) }
            case .tripleTap:
                Pipe.send(.tripleTap)
            case .areaBegan(let point):
                guard watching else {
                    askForAccess(at: point)
                    continue
                }
                if area?.menu == true { endArea() }
                beginArea(at: point, menu: false)
            case .areaReleased:
                // A box being dragged carries on until the button is let go.
                if area?.menu == false, area?.start == nil { endArea() }
            case .areaCancelled:
                endArea()
            }
        }
        followPointer(watching && !simulated && (machine.wantsMoves || area != nil))
    }

    /// No Accessibility: the chip asks for it, once.
    private func askForAccess(at point: CGPoint) {
        guard !askedForAccess else { return }
        askedForAccess = true
        chip.show(at: point, strings: strings) { Pipe.send(.allow) }
        Pipe.send(.needsAccess(point))
        // The chip asks once: left alone, the modifier poll stops until Show and tell is turned on again, and only the
        // cheap grant check keeps running.
        DispatchQueue.main.asyncAfter(deadline: .now() + AccessChip.visibleFor + 1) { [weak self] in
            guard let self, !AXIsProcessTrusted() else { return }
            self.poll.stop()
        }
    }

    private func beginArea(at point: CGPoint, menu: Bool) {
        guard area == nil else { return }
        chip.hide()
        guard let tap = AreaTap.start({ [weak self] in self?.areaMouse($0) }) else {
            Pipe.send(.log("the crosshair could not take the mouse button"))
            return
        }
        areaTap = tap
        area = (start: nil, display: Screens.display(containing: point), menu: menu)
        overlay.area(at: point, from: nil)
        CATransaction.flush()
        if menu {
            menuAreaTimer = Timer.scheduledTimer(withTimeInterval: Self.menuAreaSeconds, repeats: false) { [weak self] _ in
                guard let self, self.area?.menu == true, self.area?.start == nil else { return }
                self.endArea()
            }
        }
    }

    private func areaMouse(_ event: AreaTap.Event) {
        switch event {
        case .down(let point):
            guard let menu = area?.menu else { return }
            area = (start: point, display: Screens.display(containing: point), menu: menu)
            overlay.area(at: point, from: point)
        case .drag(let point):
            guard let area, area.start != nil else { return }
            overlay.area(at: point, from: area.start)
        case .up(let point):
            guard let area, let start = area.start else { return }
            let box = PointGeometry.area(from: start, to: point, in: area.display)
            endArea()
            if let box { boxed(box) }
            // From the menu, a click with no box points at the spot clicked.
            else if area.menu { recorder.isRecording ? recorder.pointed(at: point, still: true) : release(at: point, spot: true) }
        }
    }

    private func endArea() {
        guard area != nil else { return }
        area = nil
        menuAreaTimer?.invalidate()
        menuAreaTimer = nil
        areaTap?.disarm()
        areaTap = nil
        overlay.clearArea()
        followPointer(watching && !simulated && machine.wantsMoves)
    }

    /// A box dragged: while recording, a moment at its middle; otherwise a capture whose picture is the box.
    private func boxed(_ box: CGRect) {
        let middle = CGPoint(x: box.midX, y: box.midY)
        if recorder.isRecording { recorder.pointed(at: middle, still: true) } else { release(at: middle, area: box) }
    }

    private func moved(to point: CGPoint) {
        trail.add(point, time: CACurrentMediaTime())
        overlay.draw(pointer: point, trail: trail.isTrail ? trail.drawn : [])
    }

    /// What was pointed at where the gesture ended is asked of accessibility, and where a trail began was asked when the
    /// hold began. The capture goes to Electron within `releaseDeadline` even when accessibility is slow; its picture
    /// follows.
    private func release(at point: CGPoint, area box: CGRect? = nil, spot: Bool = false) {
        captures += 1
        let id = captures
        let path = box == nil && !spot ? trail.simplified() : []
        let start = path.first?.point
        let display = Screens.display(containing: point)
        let begin = start.flatMap { hypot($0.x - point.x, $0.y - point.y) > TrailRecorder.threshold ? startTarget : nil }
        var sent = false
        let finish = { [weak self] (end: PointTarget?) in
            guard let self, !sent else { return }
            sent = true
            let app = end?.app ?? begin?.app ?? Screens.app(at: point, skipping: getpid())
            let capture = PointCapture(
                id: id, point: point, display: display, path: path,
                app: app, windowTitle: end?.windowTitle ?? begin?.windowTitle,
                element: end?.element, startElement: begin?.element == end?.element ? nil : begin?.element,
                icon: app.flatMap { self.icons.dataURL($0.pid) }, area: box
            )
            self.cardOpen = true
            Pipe.send(.capture(capture))
            self.timing.captureSent(at: CACurrentMediaTime())
            self.capturer.picture(of: capture, look: self.look) { Pipe.send(.picture(id: id, $0)) }
        }
        hits.resolve(point) { finish($0) }
        DispatchQueue.main.asyncAfter(deadline: .now() + Self.releaseDeadline) { finish(nil) }
    }

    /// While a hold shows, the pointer is read once per frame of the display it is on, so the drawn pointer and the
    /// trail keep up with the hand; nothing is read between holds.
    private func followPointer(_ wanted: Bool) {
        guard wanted else {
            clock.stop()
            lastMove = nil
            return
        }
        clock.start(on: Screens.screen(containing: Screens.pointer())) { [weak self] target in
            guard let self else { return }
            self.timing.frame(target: target)
            let point = Screens.pointer()
            guard point != self.lastMove else { return }
            self.lastMove = point
            // A crosshair from the menu has no keys held for the gesture to follow.
            if let area = self.area, area.menu { return self.overlay.area(at: point, from: area.start) }
            self.apply(self.machine.handle(.moved(point, at: CACurrentMediaTime())))
        }
    }
}

/// A display link on one screen, at that screen's refresh rate, calling back on the main thread with the time the next
/// frame shows.
final class FrameClock: NSObject {
    private var link: CADisplayLink?
    private var tick: ((CFTimeInterval) -> Void)?

    private var screen: NSScreen?

    /// Made once per screen and paused between holds, so a hold's first frame is the display's next one.
    func start(on screen: NSScreen?, _ tick: @escaping (CFTimeInterval) -> Void) {
        self.tick = tick
        guard let screen else { return }
        if link == nil || self.screen != screen {
            link?.invalidate()
            let made = screen.displayLink(target: self, selector: #selector(step(_:)))
            made.add(to: .main, forMode: .common)
            link = made
            self.screen = screen
        }
        link?.isPaused = false
    }

    func stop() {
        link?.isPaused = true
        tick = nil
    }

    @objc private func step(_ link: CADisplayLink) {
        tick?(link.targetTimestamp)
    }
}

/// Development only (`OMB_POINT_TIMING=1` in a debug build): how long a hold takes to show, to draw its trail and to
/// send its capture, and the slowest frame, as one log line per hold. Times are milliseconds from the key event.
struct HoldTiming {
    #if DEBUG
    private static let on = ProcessInfo.processInfo.environment["OMB_POINT_TIMING"] == "1"
    #else
    private static let on = false
    #endif
    private var began: CFTimeInterval?
    private var firstFrame: CFTimeInterval?
    private var trailAt: CFTimeInterval?
    private var trailFrame: CFTimeInterval?
    private var lastFrame: CFTimeInterval?
    private var slowest: CFTimeInterval = 0
    private var frames = 0
    private var releasedAt: CFTimeInterval?
    /// The slowest trail draw of the hold, in seconds, noted by the overlay.
    static var slowestDraw: CFTimeInterval = 0
    static var measuring: Bool { on }

    mutating func began(at time: CFTimeInterval) {
        guard Self.on else { return }
        self = HoldTiming()
        Self.slowestDraw = 0
        began = time
    }

    mutating func frame(target: CFTimeInterval) {
        guard Self.on, began != nil else { return }
        if firstFrame == nil { firstFrame = target }
        if trailAt != nil, trailFrame == nil { trailFrame = target }
        if let lastFrame { slowest = max(slowest, target - lastFrame) }
        lastFrame = target
        frames += 1
    }

    mutating func trailStarted(at time: CFTimeInterval) {
        guard Self.on, trailAt == nil else { return }
        trailAt = time
    }

    mutating func released(at time: CFTimeInterval) {
        guard Self.on else { return }
        releasedAt = time
    }

    mutating func captureSent(at time: CFTimeInterval) {
        guard Self.on, let began else { return }
        let ms = { (value: CFTimeInterval?) in value.map { String(format: "%.1f", ($0) * 1000) } ?? "-" }
        Pipe.send(.log("timing pointer-shows \(ms(firstFrame.map { $0 - began })) trail-shows-after-threshold \(ms(trailFrame.flatMap { frame in trailAt.map { frame - $0 } })) frames \(frames) slowest-frame \(ms(slowest)) slowest-draw \(ms(Self.slowestDraw)) release-to-capture \(ms(releasedAt.map { time - $0 }))"))
        self.began = nil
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
