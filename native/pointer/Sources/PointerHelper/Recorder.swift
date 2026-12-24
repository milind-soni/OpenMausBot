import AppKit
import ApplicationServices
import AVFoundation
import Carbon.HIToolbox
import ImageIO
import PointerCore
import QuartzCore
import UniformTypeIdentifiers

/// A recording of the display the pointer is on: the video, and what the person did while it ran (clicks, typing,
/// shortcuts, scrolls, app switches and Control-Option pointing), then frames taken from the video at the moments that
/// matter. Everything goes into the folder Electron named; Electron reads it and deletes it.
final class Recorder {
    static let frameLimit = 10
    /// Electron stops a recording at 15 minutes; this stops one Electron lost track of.
    private static let longest: TimeInterval = 15 * 60 + 30
    private static let frameWidest: CGFloat = 1_280
    private static let frameQuality = 0.7

    private(set) var isRecording = false
    private var starting = false
    private var timeline = RecordingTimeline()
    private var video: ScreenVideo?
    private let pill = RecordingPill()
    private let hits: HitTester
    private var tap: ActionTap?
    private var directory: URL?
    private var display = CGRect.zero
    private var place = RecordedPlace(app: nil, window: nil)
    private var appWatch: NSObjectProtocol?
    private var safety: Timer?
    private var excluded: Set<CGWindowID> = []
    /// A start cancelled before its video began is not carried on with.
    private var generation = 0

    init(hits: HitTester) {
        self.hits = hits
    }

    var isBusy: Bool { isRecording || starting }

    /// Security: without Screen Recording nothing is asked of ScreenCaptureKit; Electron asks for it the way pictures do.
    func start(directory: URL, stop: String, excluded windows: Set<CGWindowID>) {
        guard !isBusy else { return }
        guard CGPreflightScreenCaptureAccess() else {
            Pipe.send(.recording(.failed(noAccess: true)))
            return
        }
        starting = true
        generation += 1
        let mine = generation
        self.directory = directory
        let screen = Screens.screen(containing: Screens.pointer())
        let displayID = (screen?.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber).map { CGDirectDisplayID($0.uint32Value) } ?? CGMainDisplayID()
        display = CGDisplayBounds(displayID)
        // Shown first, so the recording can leave it out by its number.
        pill.show(on: screen, stop: stop) { Pipe.send(.recording(.stopAsked)) }
        excluded = windows
        let left = windows.union(pill.windowNumber.map { [$0] } ?? [])
        let file = directory.appendingPathComponent("recording.mp4")
        let video = ScreenVideo()
        Task {
            let started = await video.start(to: file, display: displayID, excluding: left)
            await MainActor.run { [weak self] in
                guard let self, mine == self.generation else {
                    if started { Task { _ = await video.stop() } }
                    return
                }
                self.video = started ? video : nil
                self.began(started)
            }
        }
    }

    private func began(_ started: Bool) {
        starting = false
        guard started else {
            pill.hide()
            directory = nil
            Pipe.send(.recording(.failed(noAccess: false)))
            return
        }
        isRecording = true
        timeline = RecordingTimeline()
        refreshPlace()
        timeline.appSwitch(at: CACurrentMediaTime(), place: place)
        tap = ActionTap.start { [weak self] actions in self?.handle(actions) }
        if tap == nil { Pipe.send(.log("recording sees no clicks or typing: the event tap would not start")) }
        appWatch = NSWorkspace.shared.notificationCenter.addObserver(forName: NSWorkspace.didActivateApplicationNotification, object: nil, queue: .main) { [weak self] note in
            guard let self, self.isRecording, let app = note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication, app.processIdentifier != getpid() else { return }
            self.refreshPlace()
            let now = CACurrentMediaTime()
            self.noteSecureFocus(at: now)
            self.timeline.appSwitch(at: now, place: self.place)
        }
        safety = Timer.scheduledTimer(withTimeInterval: Self.longest, repeats: false) { [weak self] _ in self?.stop() }
        Pipe.send(.recording(.started(at: CACurrentMediaTime())))
    }

    func exclude(_ windows: Set<CGWindowID>) {
        excluded = windows
        guard isRecording else { return }
        let left = windows.union(pill.windowNumber.map { [$0] } ?? [])
        Task { [video] in await video?.exclude(left) }
    }

    /// A Control-Option hold let go while recording: a moment on the timeline, nothing more.
    func pointed(at point: CGPoint, still: Bool) {
        guard isRecording else { return }
        let time = CACurrentMediaTime()
        noteSecureFocus(at: time)
        hits.resolve(point) { [weak self] found in
            guard let self, self.isRecording else { return }
            let place = RecordedPlace(app: found?.app?.name ?? self.place.app, window: found?.windowTitle ?? self.place.window)
            self.timeline.pointed(at: time, point: point, place: place, label: Self.words(found?.element), role: found?.element?.role, still: still)
        }
    }

    func stop() {
        guard isRecording, let directory else { return }
        finishWatching()
        timeline.finish()
        let steps = timeline
        let display = self.display
        let video = self.video
        self.video = nil
        Task { [weak self] in
            guard let self else { return }
            let result = await video?.stop()
            var frames: [RecordingSummary.Frame] = []
            if let result {
                frames = await Self.frames(of: steps, from: directory.appendingPathComponent("recording.mp4"), firstFrameAt: result.firstFrameAt, display: display, into: directory)
                let summary = RecordingSummary(video: "recording.mp4", durationMs: result.durationMs, display: display, firstFrameAt: result.firstFrameAt, steps: steps.steps, frames: frames)
                let file = directory.appendingPathComponent("timeline.json")
                FileManager.default.createFile(atPath: file.path, contents: summary.json, attributes: [.posixPermissions: 0o600])
            }
            await MainActor.run {
                self.pill.hide()
                Pipe.send(.recording(.finished(directory: directory.path, ok: result != nil)))
            }
        }
    }

    func cancel() {
        generation += 1
        starting = false
        guard isRecording else { pill.hide(); return }
        finishWatching()
        pill.hide()
        let video = self.video
        self.video = nil
        Task { _ = await video?.stop() }
    }

    private func finishWatching() {
        isRecording = false
        directory = nil
        tap?.stop()
        tap = nil
        safety?.invalidate()
        safety = nil
        if let appWatch { NSWorkspace.shared.notificationCenter.removeObserver(appWatch) }
        appWatch = nil
    }

    private func handle(_ actions: [TapAction]) {
        guard isRecording else { return }
        for action in actions {
            switch action.kind {
            case .click:
                if let frame = pill.frame, frame.contains(action.location) { continue }
                refreshPlace()
                timeline.finish()
                let place = self.place
                noteSecureFocus(at: action.time)
                hits.resolve(action.location) { [weak self] found in
                    // The click has moved the keys by now: a password field that has them keeps this frame out too.
                    self?.noteSecureFocus(at: action.time)
                    guard let self, self.isRecording, let found else { return }
                    let at = RecordedPlace(app: found.app?.name ?? place.app, window: found.windowTitle ?? place.window)
                    self.timeline.click(at: action.time, point: action.location, place: at, label: Self.words(found.element), role: found.element?.role)
                }
            case .key:
                let secure = IsSecureEventInputEnabled() || Self.focusedRole() == "AXSecureTextField"
                let chord = RecordingTimeline.chord(keyCode: action.keyCode, characters: action.characters, control: action.flags.contains(.maskControl),
                                                    option: action.flags.contains(.maskAlternate), shift: action.flags.contains(.maskShift), command: action.flags.contains(.maskCommand))
                timeline.key(at: action.time, RecordedKey(keyCode: action.keyCode, characters: action.characters, chord: chord, secure: secure), place: place, fieldRole: secure ? "AXSecureTextField" : nil)
            case .scroll:
                timeline.scroll(at: action.time, point: action.location, place: place, dx: action.dx, dy: action.dy)
            }
        }
    }

    /// Security: no frame is taken from a moment a password field has the keys.
    private func noteSecureFocus(at time: Double) {
        guard isRecording, IsSecureEventInputEnabled() || Self.focusedRole() == "AXSecureTextField" else { return }
        timeline.secure(at: time)
    }

    private func refreshPlace() {
        guard let front = NSWorkspace.shared.frontmostApplication else { return }
        let app = AXUIElementCreateApplication(front.processIdentifier)
        AXUIElementSetMessagingTimeout(app, 0.25)
        var window: CFTypeRef?
        var title: CFTypeRef?
        if AXUIElementCopyAttributeValue(app, kAXFocusedWindowAttribute as CFString, &window) == .success, let window, CFGetTypeID(window) == AXUIElementGetTypeID() {
            AXUIElementCopyAttributeValue(window as! AXUIElement, kAXTitleAttribute as CFString, &title)
        }
        place = RecordedPlace(app: front.localizedName ?? front.bundleIdentifier, window: title as? String)
    }

    private static func focusedRole() -> String? {
        let system = AXUIElementCreateSystemWide()
        AXUIElementSetMessagingTimeout(system, 0.25)
        var focused: CFTypeRef?
        guard AXUIElementCopyAttributeValue(system, kAXFocusedUIElementAttribute as CFString, &focused) == .success, let focused,
              CFGetTypeID(focused) == AXUIElementGetTypeID() else { return nil }
        let element = focused as! AXUIElement
        var role: CFTypeRef?
        var subrole: CFTypeRef?
        AXUIElementCopyAttributeValue(element, kAXRoleAttribute as CFString, &role)
        AXUIElementCopyAttributeValue(element, kAXSubroleAttribute as CFString, &subrole)
        return PointedElement.isSecure(role: role as? String, subrole: subrole as? String) ? "AXSecureTextField" : role as? String
    }

    /// What a step names an element by: its own words, never what was typed in it.
    private static func words(_ element: PointedElement?) -> String? {
        guard let element else { return nil }
        let found = element.title ?? element.description ?? element.value
        return found?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false ? found : nil
    }

    /// Frames from the video at the timeline's chosen moments, a ring drawn where each click was.
    private static func frames(of timeline: RecordingTimeline, from file: URL, firstFrameAt: Double, display: CGRect, into directory: URL) async -> [RecordingSummary.Frame] {
        let generator = AVAssetImageGenerator(asset: AVURLAsset(url: file))
        generator.appliesPreferredTrackTransform = true
        generator.maximumSize = CGSize(width: frameWidest, height: frameWidest)
        generator.requestedTimeToleranceBefore = CMTime(value: 1, timescale: 20)
        generator.requestedTimeToleranceAfter = CMTime(value: 1, timescale: 20)
        var frames: [RecordingSummary.Frame] = []
        for (number, moment) in timeline.frameMoments(limit: frameLimit).enumerated() {
            let ms = RecordingSummary.ms(moment.at, from: firstFrameAt)
            guard let (image, _) = try? await generator.image(at: CMTime(value: Int64(ms), timescale: 1000)) else { continue }
            let step = timeline.steps[moment.step]
            let drawn = step.kind == .click ? ring(on: image, at: step.point, display: display) ?? image : image
            let name = "frame-\(number + 1).jpg"
            if write(drawn, to: directory.appendingPathComponent(name)) { frames.append(.init(step: moment.step, file: name)) }
        }
        return frames
    }

    private static func ring(on image: CGImage, at point: CGPoint?, display: CGRect) -> CGImage? {
        guard let point, display.width > 0, display.height > 0 else { return nil }
        let x = (point.x - display.minX) / display.width, y = (point.y - display.minY) / display.height
        guard (0...1).contains(x), (0...1).contains(y) else { return nil }
        let width = image.width, height = image.height
        guard let context = CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpace(name: CGColorSpace.sRGB)!,
                                      bitmapInfo: CGImageAlphaInfo.premultipliedFirst.rawValue) else { return nil }
        context.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
        let center = CGPoint(x: x * CGFloat(width), y: CGFloat(height) - y * CGFloat(height))
        let radius = max(14, CGFloat(width) * 0.018)
        let box = CGRect(x: center.x - radius, y: center.y - radius, width: radius * 2, height: radius * 2)
        context.setFillColor(CGColor(red: 0.30, green: 0.55, blue: 1.0, alpha: 0.28))
        context.fillEllipse(in: box)
        context.setStrokeColor(CGColor(red: 0.20, green: 0.50, blue: 1.0, alpha: 0.9))
        context.setLineWidth(max(2, radius * 0.12))
        context.strokeEllipse(in: box)
        return context.makeImage()
    }

    private static func write(_ image: CGImage, to file: URL) -> Bool {
        guard let destination = CGImageDestinationCreateWithURL(file as CFURL, UTType.jpeg.identifier as CFString, 1, nil) else { return false }
        CGImageDestinationAddImage(destination, image, [kCGImageDestinationLossyCompressionQuality: frameQuality] as CFDictionary)
        guard CGImageDestinationFinalize(destination) else { return false }
        try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: file.path)
        return true
    }
}
