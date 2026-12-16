import AppKit
import CoreImage
import PointerCore
import QuartzCore

/// What a hold draws: the bot's pointer with its name beside the real one, and the trail when the pointer moves; with
/// the area keys, a crosshair on the real pointer and the box while one is dragged. One click-through panel per display,
/// above everything, on every Space, kept out of the helper's own pictures.
final class Overlay {
    private var panels: [OverlayPanel] = []
    private var look = PointerLook()
    init() {
        rebuild()
        NotificationCenter.default.addObserver(forName: NSApplication.didChangeScreenParametersNotification, object: nil, queue: .main) { [weak self] _ in
            self?.rebuild()
        }
    }

    func setLook(_ next: PointerLook) {
        look = next
        for panel in panels { panel.setLook(next) }
    }

    /// The pointer at `point` (global top-left points) and, once it is one, the trail drawn so far.
    func draw(pointer point: CGPoint, trail: [CGPoint]) {
        for panel in panels { panel.draw(pointer: point, trail: trail) }
    }

    /// The hold ended: what was drawn fades away.
    func fade() {
        for panel in panels { panel.fade() }
    }

    /// The crosshair at `point`, with the bot's name; with `from`, the box dragged from there to `point` too.
    func area(at point: CGPoint, from start: CGPoint?) {
        for panel in panels { panel.area(at: point, from: start) }
    }

    /// The crosshair and the box go at once.
    func clearArea() {
        for panel in panels { panel.clearArea() }
    }

    private func rebuild() {
        for panel in panels { panel.orderOut(nil) }
        panels = NSScreen.screens.map { OverlayPanel(screen: $0) }
        // Kept in front and empty between holds (click-through, nothing drawn), so a hold's first frame never waits on
        // the window server to bring a window on screen.
        for panel in panels {
            panel.setLook(look)
            panel.orderFrontRegardless()
            panel.prewarm()
        }
    }
}

final class OverlayPanel: NSPanel {
    private static let pointerSize: CGFloat = 26
    /// The drawn pointer sits just past the real one, below and to the right, so neither hides the other.
    private static let pointerOffset = CGPoint(x: 9, y: 11)
    private static let pillHeight: CGFloat = 20
    private static let pillFont = NSFont.systemFont(ofSize: 11.5, weight: .semibold)

    private let canvas = FlippedView()
    private let glow: TrailView
    private let trail: TrailView
    private let pointer = CAShapeLayer()
    private let crosshair = CAShapeLayer()
    private let crosshairHalo = CAShapeLayer()
    private let box = CAShapeLayer()
    private let pill = CALayer()
    private let pillText = CATextLayer()
    private let display: CGRect
    private var look = PointerLook()

    init(screen: NSScreen) {
        display = Screens.frame(of: screen)
        glow = TrailView(frame: NSRect(origin: .zero, size: screen.frame.size), part: .glow)
        trail = TrailView(frame: NSRect(origin: .zero, size: screen.frame.size), part: .line)
        super.init(contentRect: screen.frame, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        level = NSWindow.Level(rawValue: Int(CGWindowLevelForKey(.assistiveTechHighWindow)))
        isOpaque = false
        backgroundColor = .clear
        hasShadow = false
        ignoresMouseEvents = true
        hidesOnDeactivate = false
        isReleasedWhenClosed = false
        // Seen by screen recordings and screen sharing like any window; the helper's own pictures leave it out by process.
        sharingType = .readOnly
        collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary, .ignoresCycle]
        setFrame(screen.frame, display: false)

        canvas.frame = NSRect(origin: .zero, size: screen.frame.size)
        canvas.wantsLayer = true
        // The glow is blurred as it is drawn, on the GPU, under the sharp line.
        glow.wantsLayer = true
        glow.layerUsesCoreImageFilters = true
        glow.layer?.filters = CIFilter(name: "CIGaussianBlur", parameters: [kCIInputRadiusKey: TrailPainter.liveBlur]).map { [$0] }
        trail.wantsLayer = true
        canvas.addSubview(glow)
        canvas.addSubview(trail)
        contentView = canvas
        let scale = screen.backingScaleFactor
        pointer.path = Self.pointerPath(size: Self.pointerSize)
        // The panel's view is flipped, so its layers count from the top left; the glyph's path counts from the bottom.
        pointer.bounds = CGRect(x: 0, y: 0, width: Self.pointerSize, height: Self.pointerSize)
        pointer.setAffineTransform(CGAffineTransform(scaleX: 1, y: -1))
        pointer.lineWidth = 1.5
        pointer.strokeColor = NSColor.white.cgColor
        pointer.lineJoin = .round
        pointer.shadowColor = NSColor.black.cgColor
        pointer.shadowOpacity = 0.28
        pointer.shadowRadius = 3
        pointer.shadowOffset = CGSize(width: 0, height: -1)
        pointer.opacity = 0
        pill.cornerRadius = Self.pillHeight / 2
        pill.opacity = 0
        pill.shadowColor = NSColor.black.cgColor
        pill.shadowOpacity = 0.18
        pill.shadowRadius = 4
        pill.shadowOffset = CGSize(width: 0, height: -1)
        pillText.font = Self.pillFont
        pillText.fontSize = Self.pillFont.pointSize
        pillText.foregroundColor = NSColor.white.cgColor
        pillText.contentsScale = scale
        pillText.alignmentMode = .center
        pillText.truncationMode = .end
        pill.addSublayer(pillText)
        crosshairHalo.path = Self.crosshairPath()
        crosshairHalo.strokeColor = NSColor.white.withAlphaComponent(0.9).cgColor
        crosshairHalo.lineWidth = 3.5
        crosshairHalo.lineCap = .round
        crosshair.path = Self.crosshairPath()
        crosshair.lineWidth = 1.5
        crosshair.lineCap = .round
        box.lineWidth = 1.5
        for layer in [crosshairHalo, crosshair, box] {
            layer.fillColor = nil
            layer.opacity = 0
            layer.bounds = CGRect(x: -Self.crosshairArm, y: -Self.crosshairArm, width: Self.crosshairArm * 2, height: Self.crosshairArm * 2)
        }
        box.bounds = .zero
        box.anchorPoint = .zero
        trail.layer?.addSublayer(box)
        trail.layer?.addSublayer(pointer)
        trail.layer?.addSublayer(crosshairHalo)
        trail.layer?.addSublayer(crosshair)
        trail.layer?.addSublayer(pill)
    }

    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }

    func setLook(_ next: PointerLook) {
        look = next
        let accent = Self.color(next.accent)
        pointer.fillColor = accent.cgColor
        crosshair.strokeColor = accent.cgColor
        box.strokeColor = accent.cgColor
        box.fillColor = accent.withAlphaComponent(0.1).cgColor
        pill.backgroundColor = accent.cgColor
        pillText.string = next.bot
    }

    func draw(pointer at: CGPoint, trail points: [CGPoint]) {
        let local = CGPoint(x: at.x - display.minX, y: at.y - display.minY)
        let shown = display.insetBy(dx: -40, dy: -40).contains(at)
        let drawn = points.map { CGPoint(x: $0.x - display.minX, y: $0.y - display.minY) }
        glow.show(drawn)
        trail.show(drawn)
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        let tip = CGPoint(x: local.x + Self.pointerOffset.x, y: local.y + Self.pointerOffset.y)
        let glyphTip = Self.pointerSize * 4 / 24
        pointer.position = CGPoint(x: tip.x - glyphTip + Self.pointerSize / 2, y: tip.y - glyphTip + Self.pointerSize / 2)
        pointer.opacity = shown ? 1 : 0
        placePill(at: tip, shown: shown)
        CATransaction.commit()
    }

    private func placePill(at tip: CGPoint, shown: Bool) {
        let name = look.bot
        let textWidth = min(160, ceil((name as NSString).size(withAttributes: [.font: Self.pillFont]).width))
        let pillWidth = textWidth + 16
        pill.frame = CGRect(x: tip.x + 14, y: tip.y + 12, width: pillWidth, height: Self.pillHeight)
        pillText.frame = CGRect(x: 8, y: (Self.pillHeight - 15) / 2, width: textWidth, height: 15)
        pill.opacity = shown && !name.isEmpty ? 1 : 0
    }

    private static let crosshairArm: CGFloat = 13
    private static let crosshairGap: CGFloat = 4

    /// Four short arms around a gap at the middle, centred on (0, 0).
    private static func crosshairPath() -> CGPath {
        let path = CGMutablePath()
        for (dx, dy) in [(1.0, 0.0), (-1.0, 0.0), (0.0, 1.0), (0.0, -1.0)] {
            path.move(to: CGPoint(x: dx * crosshairGap, y: dy * crosshairGap))
            path.addLine(to: CGPoint(x: dx * crosshairArm, y: dy * crosshairArm))
        }
        return path
    }

    /// The crosshair sits on the real pointer, since the box starts there; the box shows only while one is dragged.
    func area(at at: CGPoint, from start: CGPoint?) {
        // Whatever a point hold left fading goes at once.
        canvas.layer?.removeAllAnimations()
        canvas.alphaValue = 1
        glow.show([])
        trail.show([])
        let local = CGPoint(x: at.x - display.minX, y: at.y - display.minY)
        let shown = display.insetBy(dx: -40, dy: -40).contains(at)
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        pointer.opacity = 0
        for layer in [crosshairHalo, crosshair] {
            layer.position = local
            layer.opacity = shown ? 1 : 0
        }
        if let start {
            let from = CGPoint(x: start.x - display.minX, y: start.y - display.minY)
            let rect = CGRect(x: min(from.x, local.x), y: min(from.y, local.y), width: abs(local.x - from.x), height: abs(local.y - from.y))
            box.position = rect.origin
            box.path = CGPath(rect: CGRect(origin: .zero, size: rect.size), transform: nil)
            box.opacity = 1
        } else {
            box.opacity = 0
        }
        placePill(at: CGPoint(x: local.x + Self.crosshairArm - 4, y: local.y + Self.crosshairArm - 4), shown: shown)
        CATransaction.commit()
    }

    func clearArea() {
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        for layer in [crosshairHalo, crosshair, box, pill] { layer.opacity = 0 }
        CATransaction.commit()
    }

    /// The first trail a panel draws sets up its blur on the GPU; one drawn almost transparent when the panel is made
    /// keeps that from costing the first real hold a frame.
    func prewarm() {
        let sample = [CGPoint(x: 40, y: 40), CGPoint(x: 90, y: 70), CGPoint(x: 140, y: 50)]
        canvas.alphaValue = 0.01
        glow.show(sample)
        trail.show(sample)
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) { [weak self] in
            guard let self, self.pointer.opacity == 0 else { return }
            self.glow.show([])
            self.trail.show([])
            self.canvas.alphaValue = 1
        }
    }

    func fade() {
        let quick = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
        CATransaction.begin()
        CATransaction.setAnimationDuration(quick ? 0 : 0.22)
        CATransaction.setCompletionBlock { [weak self] in
            guard let self, self.pointer.opacity == 0 else { return }
            self.glow.show([])
            self.trail.show([])
            self.canvas.alphaValue = 1
        }
        pointer.opacity = 0
        pill.opacity = 0
        CATransaction.commit()
        NSAnimationContext.runAnimationGroup { context in
            context.duration = quick ? 0 : 0.35
            canvas.animator().alphaValue = 0
        }
    }

    static func color(_ rgb: UInt32) -> NSColor {
        NSColor(srgbRed: CGFloat((rgb >> 16) & 0xFF) / 255, green: CGFloat((rgb >> 8) & 0xFF) / 255, blue: CGFloat(rgb & 0xFF) / 255, alpha: 1)
    }

    /// The pointer glyph in a `size` square, its tip near the top left, in bottom-left layer coordinates.
    static func pointerPath(size: CGFloat) -> CGPath {
        let scale = size / 24
        let path = CGMutablePath()
        func p(_ x: CGFloat, _ y: CGFloat) -> CGPoint { CGPoint(x: x * scale, y: (24 - y) * scale) }
        path.move(to: p(4.037, 4.688))
        path.addQuadCurve(to: p(4.688, 4.037), control: p(3.90, 3.90))
        path.addLine(to: p(20.688, 10.537))
        path.addQuadCurve(to: p(20.625, 11.484), control: p(21.42, 10.84))
        path.addLine(to: p(14.501, 13.064))
        path.addQuadCurve(to: p(13.063, 14.499), control: p(13.43, 13.34))
        path.addLine(to: p(11.484, 20.625))
        path.addQuadCurve(to: p(10.537, 20.688), control: p(11.17, 21.42))
        path.closeSubpath()
        return path
    }
}

final class FlippedView: NSView {
    override var isFlipped: Bool { true }
}

/// One part of the live trail, the soft wide glow or the narrower line over it, both
/// fading in from there. Top-left coordinates.
final class TrailView: NSView {
    private let part: TrailPainter.Part
    private var points: [CGPoint] = []

    init(frame: NSRect, part: TrailPainter.Part) {
        self.part = part
        super.init(frame: frame)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { nil }

    override var isFlipped: Bool { true }

    func show(_ next: [CGPoint]) {
        let before = bounds(of: points)
        points = next
        let after = bounds(of: next)
        let changed = before.union(after)
        if !changed.isNull { setNeedsDisplay(changed) }
    }

    private func bounds(of list: [CGPoint]) -> CGRect {
        guard let first = list.first else { return .null }
        let box = list.reduce(CGRect(origin: first, size: .zero)) { $0.union(CGRect(origin: $1, size: .zero)) }
        return box.insetBy(dx: -40, dy: -40)
    }

    override func draw(_ dirtyRect: NSRect) {
        guard points.count > 1, let context = NSGraphicsContext.current?.cgContext else { return }
        let started = HoldTiming.measuring ? CACurrentMediaTime() : 0
        TrailPainter.paint(points, in: context, style: .live, part: part)
        if HoldTiming.measuring { HoldTiming.slowestDraw = max(HoldTiming.slowestDraw, CACurrentMediaTime() - started) }
    }
}

/// Draws a trail into a context, live on the overlay or full on the picture.
enum TrailPainter {
    struct Style {
        var glowWidth: CGFloat
        var glowOpacity: Double
        var glowBands: Int
        var lineWidth: CGFloat
        var lineOpacity: Double
        var lineBands: Int

        static let live = Style(glowWidth: 30, glowOpacity: 0.18, glowBands: 10, lineWidth: 15, lineOpacity: 0.68, lineBands: 12)

        static func picture(scale: CGFloat) -> Style {
            Style(glowWidth: 32 * scale, glowOpacity: 0.26, glowBands: 28, lineWidth: 18 * scale, lineOpacity: 0.72, lineBands: 28)
        }
    }

    /// glow: the wide band alone, for a view that blurs it; line: the line alone; all: both, the glow's blur
    /// stood in for by the wide line a few times, each a little narrower (a picture has no layer to blur).
    enum Part { case glow, line, all }

    static let liveBlur: CGFloat = 10

    static func paint(_ points: [CGPoint], in context: CGContext, style: Style, part: Part = .all) {
        let segments = TrailInk.segments(points)
        guard !segments.isEmpty else { return }
        switch part {
        case .glow:
            stroke(segments, in: context, width: style.glowWidth, opacity: style.glowOpacity, bands: style.glowBands)
            return
        case .all:
            for (index, factor) in [1.0, 0.8, 0.62].enumerated() {
                stroke(segments, in: context, width: style.glowWidth * CGFloat(factor), opacity: style.glowOpacity * (index == 0 ? 0.45 : 0.3), bands: style.glowBands)
            }
        case .line:
            break
        }
        stroke(segments, in: context, width: style.lineWidth, opacity: style.lineOpacity, bands: style.lineBands)
    }

    private static func stroke(_ segments: [TrailInk.Segment], in context: CGContext, width: CGFloat, opacity: Double, bands count: Int) {
        let starts = TrailInk.bandStarts(segments, count: count)
        let bands = TrailInk.bands(count: count, maxOpacity: opacity)
        context.saveGState()
        context.setLineCap(.round)
        context.setLineJoin(.round)
        context.setLineWidth(width)
        for (band, start) in zip(bands, starts) where start < segments.count && band.alpha > 0 {
            let path = CGMutablePath()
            path.move(to: segments[start].start)
            for segment in segments[start...] { path.addQuadCurve(to: segment.end, control: segment.control) }
            context.addPath(path)
            context.setStrokeColor(CGColor(srgbRed: band.color.red, green: band.color.green, blue: band.color.blue, alpha: band.alpha))
            context.strokePath()
        }
        context.restoreGState()
    }
}
