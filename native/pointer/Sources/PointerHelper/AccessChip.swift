import AppKit
import PointerCore

/// Shown at the pointer when a hold is made before Accessibility is allowed: what is missing and an Allow button.
/// It never takes the keyboard and never brings an app forward.
final class AccessChip {
    private static let visibleFor: TimeInterval = 8
    private var panel: NSPanel?
    private var hideTimer: Timer?

    func show(at point: CGPoint, strings: PointerStrings, allow: @escaping () -> Void) {
        guard !strings.needsAccess.isEmpty, !strings.allow.isEmpty else { return }
        hide()
        let text = NSTextField(labelWithString: strings.needsAccess)
        text.font = .systemFont(ofSize: 12, weight: .medium)
        text.textColor = .white
        let button = NSButton(title: strings.allow, target: nil, action: nil)
        button.bezelStyle = .rounded
        button.controlSize = .small
        let stack = NSStackView(views: [text, button])
        stack.orientation = .horizontal
        stack.spacing = 10
        stack.edgeInsets = NSEdgeInsets(top: 6, left: 12, bottom: 6, right: 8)
        let size = stack.fittingSize
        let box = NSVisualEffectView(frame: NSRect(origin: .zero, size: size))
        box.material = .hudWindow
        box.appearance = NSAppearance(named: .darkAqua)
        box.state = .active
        box.wantsLayer = true
        box.layer?.cornerRadius = size.height / 2
        box.layer?.masksToBounds = true
        stack.frame = box.bounds
        box.addSubview(stack)

        let display = Screens.display(containing: point)
        var origin = CGPoint(x: point.x + 14, y: point.y + 18)
        origin.x = min(max(origin.x, display.minX + 6), display.maxX - size.width - 6)
        origin.y = min(max(origin.y, display.minY + 6), display.maxY - size.height - 6)
        let panel = NSPanel(contentRect: Screens.flipped(CGRect(origin: origin, size: size)), styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        panel.level = NSWindow.Level(rawValue: Int(CGWindowLevelForKey(.assistiveTechHighWindow)))
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = true
        panel.hidesOnDeactivate = false
        panel.isReleasedWhenClosed = false
        panel.becomesKeyOnlyIfNeeded = true
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .ignoresCycle]
        panel.contentView = box
        button.target = ClickTarget.shared
        button.action = #selector(ClickTarget.clicked)
        ClickTarget.shared.run = { [weak self] in
            self?.hide()
            allow()
        }
        panel.orderFrontRegardless()
        self.panel = panel
        hideTimer = Timer.scheduledTimer(withTimeInterval: Self.visibleFor, repeats: false) { [weak self] _ in self?.hide() }
    }

    func hide() {
        hideTimer?.invalidate()
        hideTimer = nil
        panel?.orderOut(nil)
        panel = nil
    }
}

private final class ClickTarget: NSObject {
    static let shared = ClickTarget()
    var run: (() -> Void)?

    @objc func clicked() {
        run?()
    }
}
