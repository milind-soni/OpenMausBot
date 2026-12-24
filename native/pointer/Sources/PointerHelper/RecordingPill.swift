import AppKit

/// While recording: a small pill at the top of the recorded display with the time so far and Stop. It is left out of
/// the recording itself by its window number, and other screen recorders and screen sharing see it like any window.
final class RecordingPill {
    private var panel: NSPanel?
    private var timer: Timer?
    private var startedAt = Date()
    private let time = NSTextField(labelWithString: "0:00")

    var windowNumber: CGWindowID? {
        panel.map { CGWindowID($0.windowNumber) }
    }

    var frame: CGRect? {
        panel.map { Screens.flipped($0.frame) }
    }

    func show(on screen: NSScreen?, stop: String, onStop: @escaping () -> Void) {
        hide()
        guard let screen = screen ?? NSScreen.main else { return }
        let target = StopTarget(onStop)
        time.font = .monospacedDigitSystemFont(ofSize: 13, weight: .medium)
        time.textColor = .white
        let button = NSButton(title: stop.isEmpty ? "Stop" : stop, target: target, action: #selector(StopTarget.stop))
        button.bezelStyle = .inline
        button.controlSize = .small
        button.contentTintColor = .white
        objc_setAssociatedObject(button, "target", target, .OBJC_ASSOCIATION_RETAIN)
        let row = NSStackView(views: [time, button])
        row.orientation = .horizontal
        row.spacing = 10
        row.edgeInsets = NSEdgeInsets(top: 6, left: 14, bottom: 6, right: 8)
        let size = row.fittingSize
        let visible = screen.visibleFrame
        let frame = NSRect(x: visible.midX - size.width / 2, y: visible.maxY - size.height - 8, width: size.width, height: size.height)
        let made = NSPanel(contentRect: frame, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        made.isFloatingPanel = true
        made.level = .statusBar
        made.collectionBehavior = [.canJoinAllSpaces, .stationary, .fullScreenAuxiliary, .ignoresCycle]
        made.isMovableByWindowBackground = true
        made.hidesOnDeactivate = false
        made.backgroundColor = .clear
        made.isOpaque = false
        made.hasShadow = true
        let background = NSVisualEffectView(frame: NSRect(origin: .zero, size: size))
        background.material = .hudWindow
        background.appearance = NSAppearance(named: .vibrantDark)
        background.state = .active
        background.wantsLayer = true
        background.layer?.cornerRadius = size.height / 2
        background.layer?.masksToBounds = true
        row.frame = background.bounds
        background.addSubview(row)
        made.contentView = background
        made.orderFrontRegardless()
        panel = made
        startedAt = Date()
        tick()
        timer = Timer.scheduledTimer(withTimeInterval: 0.5, repeats: true) { [weak self] _ in self?.tick() }
    }

    func hide() {
        timer?.invalidate()
        timer = nil
        panel?.orderOut(nil)
        panel = nil
    }

    private func tick() {
        let seconds = max(0, Int(Date().timeIntervalSince(startedAt)))
        time.stringValue = "\(seconds / 60):\(String(format: "%02d", seconds % 60))"
    }
}

private final class StopTarget: NSObject {
    private let action: () -> Void
    init(_ action: @escaping () -> Void) {
        self.action = action
    }

    @objc func stop() {
        action()
    }
}
