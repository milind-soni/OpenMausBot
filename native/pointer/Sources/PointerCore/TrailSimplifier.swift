import CoreGraphics
import Foundation

/// Ramer–Douglas–Peucker: the fewest points that keep a line within `epsilon` of where it went.
public enum TrailSimplifier {
    public static func simplify(_ points: [CGPoint], epsilon: CGFloat) -> [CGPoint] {
        guard points.count > 2 else { return points }
        return kept(points, epsilon: epsilon).map { points[$0] }
    }

    /// The indices of `points` kept at `epsilon`, first and last always.
    public static func kept(_ points: [CGPoint], epsilon: CGFloat) -> [Int] {
        guard points.count > 2 else { return Array(points.indices) }
        var isKept = [Bool](repeating: false, count: points.count)
        isKept[0] = true
        isKept[points.count - 1] = true
        var ranges: [(start: Int, end: Int)] = [(0, points.count - 1)]
        while let range = ranges.popLast() {
            guard range.end > range.start + 1 else { continue }
            var farthest: CGFloat = 0
            var index = range.start
            for candidate in (range.start + 1)..<range.end {
                let distance = perpendicular(points[candidate], points[range.start], points[range.end])
                if distance > farthest {
                    farthest = distance
                    index = candidate
                }
            }
            if farthest > epsilon {
                isKept[index] = true
                ranges.append((range.start, index))
                ranges.append((index, range.end))
            }
        }
        return isKept.enumerated().compactMap { $1 ? $0 : nil }
    }

    /// At most `limit` of the indices: a coarser epsilon each time, then an even spread if that is not enough.
    public static func kept(_ points: [CGPoint], atMost limit: Int) -> [Int] {
        guard limit >= 2 else { return [] }
        var indices = Array(points.indices)
        var epsilon: CGFloat = 1
        while indices.count > limit, epsilon <= 512 {
            indices = kept(points, epsilon: epsilon)
            epsilon *= 2
        }
        guard indices.count > limit else { return indices }
        let stride = Double(indices.count - 1) / Double(limit - 1)
        return (0..<limit).map { indices[min(indices.count - 1, Int((Double($0) * stride).rounded()))] }
    }

    private static func perpendicular(_ point: CGPoint, _ start: CGPoint, _ end: CGPoint) -> CGFloat {
        let dx = end.x - start.x, dy = end.y - start.y
        let length = hypot(dx, dy)
        guard length > 0.0001 else { return hypot(point.x - start.x, point.y - start.y) }
        return abs(dy * point.x - dx * point.y + end.x * start.y - end.y * start.x) / length
    }
}
