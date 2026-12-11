import AppKit
import ApplicationServices
import PointerCore
import ScreenCaptureKit

/// `--probe`: what this process may do, as macOS answers for it, as one JSON line; nothing here asks for a permission.
/// `--watch <seconds>` then reports each modifier change seen by each way of watching the keys.
enum Probe {
    static func run(watchSeconds: Double) -> Never {
        let accessibility = AXIsProcessTrusted()
        let screen = CGPreflightScreenCaptureAccess()
        var report: [String: Any] = [
            "pid": Int(getpid()),
            "parent": Int(getppid()),
            "accessibility": accessibility,
            "screenRecording": screen,
            "inputMonitoring": CGPreflightListenEventAccess(),
            "otherAppsWindowTitles": otherAppsWindowTitles(),
        ]
        if accessibility {
            report["filterTap"] = tapWorks(.defaultTap)
            report["listenTap"] = tapWorks(.listenOnly)
        }
        if screen { report["capture"] = capture() }
        print(json(report))
        if watchSeconds > 0 { watch(for: watchSeconds) }
        exit(0)
    }

    private static func json(_ object: [String: Any]) -> String {
        let data = (try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys])) ?? Data()
        return String(decoding: data, as: UTF8.self)
    }

    private static func otherAppsWindowTitles() -> Int {
        let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]] ?? []
        return windows.filter { ($0[kCGWindowOwnerPID as String] as? Int).map { $0 != Int(getpid()) } ?? false && (($0[kCGWindowName as String] as? String)?.isEmpty == false) }.count
    }

    private static func tapWorks(_ options: CGEventTapOptions) -> Bool {
        let mask = CGEventMask(1) << CGEventType.keyDown.rawValue | CGEventMask(1) << CGEventType.flagsChanged.rawValue
        guard let port = CGEvent.tapCreate(tap: .cgSessionEventTap, place: .tailAppendEventTap, options: options, eventsOfInterest: mask,
                                           callback: { _, _, event, _ in Unmanaged.passUnretained(event) }, userInfo: nil) else { return false }
        CFMachPortInvalidate(port)
        return true
    }

    private static func capture() -> [String: Any] {
        let done = DispatchSemaphore(value: 0)
        var result: [String: Any] = [:]
        Task.detached {
            do {
                let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
                guard let display = content.displays.first else { throw CocoaError(.featureUnsupported) }
                let configuration = SCStreamConfiguration()
                configuration.width = display.width
                configuration.height = display.height
                let image = try await SCScreenshotManager.captureImage(contentFilter: SCContentFilter(display: display, excludingWindows: []), configuration: configuration)
                result = ["windows": content.windows.count, "width": image.width, "height": image.height]
            } catch {
                result = ["error": String(describing: error)]
            }
            done.signal()
        }
        done.wait()
        return result
    }

    private static func watch(for seconds: Double) {
        _ = NSApplication.shared
        let names = { (modifiers: Modifiers) -> [String] in
            [(Modifiers.control, "control"), (.option, "option"), (.shift, "shift"), (.command, "command")].filter { modifiers.contains($0.0) }.map(\.1)
        }
        let report = { (via: String, modifiers: Modifiers) in
            print(json(["via": via, "modifiers": names(modifiers)]))
            fflush(stdout)
        }
        var polled: Modifiers = []
        Timer.scheduledTimer(withTimeInterval: 0.05, repeats: true) { _ in
            let now = Modifiers(eventFlags: CGEventSource.flagsState(.combinedSessionState).rawValue)
            if now != polled { polled = now; report("poll", now) }
        }
        NSEvent.addGlobalMonitorForEvents(matching: [.flagsChanged]) { event in
            report("monitor", Modifiers(eventFlags: UInt64(event.modifierFlags.rawValue)))
        }
        if AXIsProcessTrusted() {
            let inbox = KeyInbox { events in
                for event in events where event.kind == .flags { report("tap", event.modifiers) }
                for event in events where event.kind == .key { print(json(["via": "tap", "key": Int(event.keyCode)])); fflush(stdout) }
            }
            _ = EventTapWatch.start(inbox: inbox)
        }
        RunLoop.main.run(until: Date().addingTimeInterval(seconds))
    }
}
