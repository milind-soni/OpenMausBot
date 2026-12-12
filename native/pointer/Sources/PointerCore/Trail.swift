import CoreGraphics
import Foundation

/// One hold's pointer path. Every move of at least `step` is kept as it came (what the bot is told) and through a 1€
/// filter (what is drawn). It is a trail once the pointer has gone more than `threshold` from where the hold began;
/// until then the hold points at a spot.
public struct TrailRecorder: Sendable {
    public static let threshold: CGFloat = 8
    public static let step: CGFloat = 2
    /// Points a sent trail keeps at most.
    public static let sentLimit = 64

    public struct Sample: Equatable, Sendable {
        public var point: CGPoint
        /// Milliseconds since the hold began.
        public var ms: Int
    }

    public private(set) var raw: [Sample] = []
    public private(set) var drawn: [CGPoint] = []
    public private(set) var isTrail = false
    /// When the hold began, in seconds on the host clock (CACurrentMediaTime).
    public private(set) var startedAt: Double = 0
    private var filter = OneEuroPointFilter(minCutoff: 1.0, beta: 0.007, dCutoff: 1.0)

    public init() {}

    public var start: CGPoint? { raw.first?.point }
    public var end: CGPoint? { raw.last?.point }

    /// `time` in seconds.
    public mutating func begin(at point: CGPoint, time: Double) {
        startedAt = time
        isTrail = false
        filter.reset()
        raw = [Sample(point: point, ms: 0)]
        drawn = [filter.filter(point, at: time)]
    }

    /// Whether the drawing changed.
    @discardableResult
    public mutating func add(_ point: CGPoint, time: Double) -> Bool {
        guard let first = raw.first, let last = raw.last else {
            begin(at: point, time: time)
            return false
        }
        guard hypot(point.x - last.point.x, point.y - last.point.y) >= Self.step else { return false }
        raw.append(Sample(point: point, ms: max(0, Int(((time - startedAt) * 1000).rounded()))))
        drawn.append(filter.filter(point, at: time))
        if !isTrail, hypot(point.x - first.point.x, point.y - first.point.y) > Self.threshold { isTrail = true }
        return isTrail
    }

    /// What is sent: the path simplified to at most `limit` points, in order, with their times.
    public func simplified(limit: Int = sentLimit) -> [Sample] {
        guard isTrail, raw.count >= 2 else { return [] }
        return TrailSimplifier.kept(raw.map(\.point), atMost: limit).map { raw[$0] }
    }

    public var bounds: CGRect {
        guard let first = raw.first?.point else { return .null }
        return raw.reduce(CGRect(origin: first, size: .zero)) { $0.union(CGRect(origin: $1.point, size: .zero)) }
    }
}
