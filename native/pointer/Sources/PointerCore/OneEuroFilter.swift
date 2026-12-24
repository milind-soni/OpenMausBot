import CoreGraphics
import Foundation

/// The 1€ filter (Casiez, Roussel and Vogel): little smoothing when the pointer moves fast, more when it is slow, so a
/// drawn line follows the hand without the jitter.
public struct OneEuroFilter: Sendable {
    public let minCutoff: Double
    public let beta: Double
    public let dCutoff: Double

    private var lastRaw: Double?
    private var smoothed: Double?
    private var smoothedDerivative: Double?
    private var lastTime: Double?

    public init(minCutoff: Double, beta: Double, dCutoff: Double) {
        self.minCutoff = minCutoff
        self.beta = beta
        self.dCutoff = dCutoff
    }

    public mutating func reset() {
        lastRaw = nil
        smoothed = nil
        smoothedDerivative = nil
        lastTime = nil
    }

    private static func alpha(cutoff: Double, dt: Double) -> Double {
        let r = 2 * Double.pi * cutoff * dt
        return r / (r + 1)
    }

    /// `time` in seconds.
    public mutating func filter(_ value: Double, at time: Double) -> Double {
        guard let previousTime = lastTime, let previousRaw = lastRaw, let previous = smoothed else {
            lastTime = time
            lastRaw = value
            smoothed = value
            smoothedDerivative = 0
            return value
        }
        let dt = max(time - previousTime, 1.0 / 2000.0)
        let derivative = (value - previousRaw) / dt
        let derivativeAlpha = Self.alpha(cutoff: dCutoff, dt: dt)
        let newDerivative = derivativeAlpha * derivative + (1 - derivativeAlpha) * (smoothedDerivative ?? 0)
        let cutoff = minCutoff + beta * abs(newDerivative)
        let valueAlpha = Self.alpha(cutoff: cutoff, dt: dt)
        let next = valueAlpha * value + (1 - valueAlpha) * previous
        lastTime = time
        lastRaw = value
        smoothedDerivative = newDerivative
        smoothed = next
        return next
    }
}

public struct OneEuroPointFilter: Sendable {
    private var x: OneEuroFilter
    private var y: OneEuroFilter

    public init(minCutoff: Double, beta: Double, dCutoff: Double) {
        x = OneEuroFilter(minCutoff: minCutoff, beta: beta, dCutoff: dCutoff)
        y = OneEuroFilter(minCutoff: minCutoff, beta: beta, dCutoff: dCutoff)
    }

    public mutating func reset() {
        x.reset()
        y.reset()
    }

    public mutating func filter(_ point: CGPoint, at time: Double) -> CGPoint {
        CGPoint(x: x.filter(Double(point.x), at: time), y: y.filter(Double(point.y), at: time))
    }
}
