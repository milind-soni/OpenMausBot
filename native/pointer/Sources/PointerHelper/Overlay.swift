import AppKit
import PointerCore
import QuartzCore

/// The outline and the app chip: one click-through panel per display, above everything, on every Space, and kept out
/// of screenshots and recordings.
final class Overlay {
    private var panels: [OverlayPanel] = []
    private var shown = false
    private var icons: [pid_t: CGImage] = [:]

    init() {
        rebuild()
        NotificationCenter.default.addObserver(forName: NSApplication.didChangeScreenParametersNotification, object: nil, queue: .main) { [weak self] _ in
            self?.rebuild()
        }
    }

    func show(_ target: PointTarget) {
        let animated = shown
        shown = true
        let image = target.app.flatMap { appIcon($0.pid) }
        let name = target.app?.name ?? ""
        let display = Screens.display(containing: CGPoint(x: target.rect.midX, y: target.rect.midY))
        for panel in panels {
            panel.draw(target, icon: image, name: name, display: display, animated: animated)
            panel.orderFrontRegardless()
        }
    }

    func hide() {
        guard shown else { return }
        shown = false
        for panel in panels { panel.fade() }
    }

    private func appIcon(_ pid: pid_t) -> CGImage? {
        if let cached = icons[pid] { return cached }
        guard let image = NSRunningApplication(processIdentifier: pid)?.icon else { return nil }
        var rect = CGRect(x: 0, y: 0, width: 32, height: 32)
        let made = image.cgImage(forProposedRect: &rect, context: nil, hints: nil)
        icons[pid] = made
        return made
    }

    private func rebuild() {
        for panel in panels { panel.orderOut(nil) }
        panels = NSScreen.screens.map(OverlayPanel.init(screen:))
        shown = false
    }
}

final class OverlayPanel: NSPanel {
    private static let outset: CGFloat = 3
    private static let chipHeight: CGFloat = 24
    private static let iconSize: CGFloat = 16
    private static let font = NSFont.systemFont(ofSize: 12, weight: .medium)

    private let outline = CALayer()
    private let chip = CALayer()
    private let icon = CALayer()
    private let label = CATextLayer()

    init(screen: NSScreen) {
        super.init(contentRect: screen.frame, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        level = NSWindow.Level(rawValue: Int(CGWindowLevelForKey(.assistiveTechHighWindow)))
        isOpaque = false
        backgroundColor = .clear
        hasShadow = false
        ignoresMouseEvents = true
        hidesOnDeactivate = false
        isReleasedWhenClosed = false
        sharingType = .none
        collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary, .ignoresCycle]
        setFrame(screen.frame, display: false)

        let view = NSView(frame: NSRect(origin: .zero, size: screen.frame.size))
        view.wantsLayer = true
        contentView = view
        let scale = screen.backingScaleFactor
        outline.borderWidth = 2
        outline.cornerRadius = 5
        outline.opacity = 0
        chip.cornerRadius = Self.chipHeight / 2
        chip.backgroundColor = NSColor(white: 0.08, alpha: 0.9).cgColor
        chip.opacity = 0
        icon.contentsGravity = .resizeAspect
        icon.contentsScale = scale
        label.font = Self.font
        label.fontSize = Self.font.pointSize
        label.foregroundColor = NSColor.white.cgColor
        label.contentsScale = scale
        label.truncationMode = .end
        chip.addSublayer(icon)
        chip.addSublayer(label)
        view.layer?.addSublayer(outline)
        view.layer?.addSublayer(chip)
    }

    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }

    func draw(_ target: PointTarget, icon image: CGImage?, name: String, display: CGRect, animated: Bool) {
        let accent = NSColor.controlAccentColor
        let soft = target.source == .pointer
        let ring = target.rect.insetBy(dx: -Self.outset, dy: -Self.outset)
        let textWidth = min(220, ceil((name as NSString).size(withAttributes: [.font: Self.font]).width))
        let chipSize = CGSize(width: 6 + Self.iconSize + 6 + textWidth + 10, height: Self.chipHeight)
        let chipOrigin = PointGeometry.chipOrigin(outline: ring, chip: chipSize, display: display)

        CATransaction.begin()
        CATransaction.setAnimationDuration(animated ? 0.14 : 0)
        CATransaction.setAnimationTimingFunction(CAMediaTimingFunction(name: .easeOut))
        outline.frame = local(ring)
        outline.borderColor = accent.withAlphaComponent(soft ? 0.5 : 1).cgColor
        outline.backgroundColor = soft ? accent.withAlphaComponent(0.08).cgColor : nil
        outline.cornerRadius = soft ? 12 : 5
        outline.opacity = 1
        chip.frame = local(CGRect(origin: chipOrigin, size: chipSize))
        chip.opacity = name.isEmpty ? 0 : 1
        icon.contents = image
        icon.frame = CGRect(x: 6, y: (Self.chipHeight - Self.iconSize) / 2, width: Self.iconSize, height: Self.iconSize)
        label.string = name
        label.frame = CGRect(x: 6 + Self.iconSize + 6, y: (Self.chipHeight - 15) / 2, width: textWidth, height: 15)
        CATransaction.commit()
    }

    func fade() {
        CATransaction.begin()
        CATransaction.setAnimationDuration(0.12)
        CATransaction.setCompletionBlock { [weak self] in
            guard let self, self.outline.opacity == 0 else { return }
            self.orderOut(nil)
        }
        outline.opacity = 0
        chip.opacity = 0
        CATransaction.commit()
    }

    /// A rect in global top-left points, in this panel's own bottom-left coordinates.
    private func local(_ rect: CGRect) -> CGRect {
        let flipped = Screens.flipped(rect)
        return flipped.offsetBy(dx: -frame.minX, dy: -frame.minY)
    }
}
