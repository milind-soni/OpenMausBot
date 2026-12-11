import AppKit
import ApplicationServices
import PointerCore
import QuartzCore

/// Keys in, outline and events out. It observes only: it never clicks, types or moves anything.
final class Pointer {
    private static let movesPerSecond = 30.0
    private static let trustCheckSeconds = 3.0

    private var machine = HoldMachine()
    private let overlay = Overlay()
    private let chip = AccessChip()
    private let hits: HitTester
    private let poll = FlagsPoll()
    private var inbox: KeyInbox?
    private var tap: EventTapWatch?
    private var strings = PointerStrings()
    private var dwell: DispatchWorkItem?
    private var accessWatch: Timer?
    private var trustWatch: Timer?
    private var moves: Timer?
    private var lastMove: CGPoint?
    private var askedForAccess = false
    private var inputOpen = false

    init(ownerPid: pid_t) {
        hits = HitTester(skipped: [getpid(), ownerPid])
    }

    func start() {
        let trusted = AXIsProcessTrusted()
        Pipe.send(.ready(accessibility: trusted, screenRecording: CGPreflightScreenCaptureAccess()))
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
        case .clear:
            inputOpen = false
            if !machine.isHolding { overlay.hide() }
        case .cancel:
            apply(machine.cancel())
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
                guard tap != nil else {
                    guard !askedForAccess else { continue }
                    askedForAccess = true
                    chip.show(at: point, strings: strings) { Pipe.send(.allow) }
                    Pipe.send(.needsAccess(point))
                    continue
                }
                chip.hide()
                Pipe.send(.hold(point))
                hover(point)
            case .moved(let point):
                hover(point)
            case .released(let point):
                guard tap != nil else { continue }
                hits.resolve(point) { [weak self] target in
                    guard let self, !self.machine.isHolding else { return }
                    guard let target else {
                        self.overlay.hide()
                        Pipe.send(.cancel(.modifier))
                        return
                    }
                    self.overlay.show(target)
                    self.inputOpen = true
                    Pipe.send(.point(point, target))
                }
            case .cancelled(let reason):
                overlay.hide()
                Pipe.send(.cancel(reason))
            case .escape:
                if inputOpen { Pipe.send(.escape) }
            case .tripleTap:
                Pipe.send(.tripleTap)
            }
        }
        followPointer(tap != nil && machine.wantsMoves)
        scheduleDwell()
    }

    /// The pointer is read only while a hold wants it, so no pointer event ever passes through this helper.
    private func followPointer(_ wanted: Bool) {
        guard wanted else {
            moves?.invalidate()
            moves = nil
            lastMove = nil
            return
        }
        guard moves == nil else { return }
        moves = Timer.scheduledTimer(withTimeInterval: 1 / Self.movesPerSecond, repeats: true) { [weak self] _ in
            guard let self else { return }
            let point = Screens.pointer()
            guard point != self.lastMove else { return }
            self.lastMove = point
            self.apply(self.machine.handle(.moved(point, at: CACurrentMediaTime())))
        }
    }

    private func hover(_ point: CGPoint) {
        hits.request(point) { [weak self] target in
            guard let self, self.machine.isHolding else { return }
            if let target { self.overlay.show(target) } else { self.overlay.hide() }
        }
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
