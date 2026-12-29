import CoreGraphics
import Foundation

/// How a trail is drawn, live and on the picture: a red-to-amber line that fades in from where it began, over a soft
/// glow. Its colour says which way it went: red where it began, amber where it was let go.
public enum TrailInk {
    public struct Color: Equatable, Sendable {
        public var red: Double
        public var green: Double
        public var blue: Double
        public init(red: Double, green: Double, blue: Double) {
            self.red = red
            self.green = green
            self.blue = blue
        }
    }

    public static let start = Color(red: 0.92, green: 0.16, blue: 0.16)
    public static let end = Color(red: 0.98, green: 0.68, blue: 0.15)

    public static func color(at progress: Double) -> Color {
        let t = min(max(progress, 0), 1)
        return Color(red: start.red + (end.red - start.red) * t, green: start.green + (end.green - start.green) * t, blue: start.blue + (end.blue - start.blue) * t)
    }

    public struct Band: Equatable, Sendable {
        /// Drawn over the bands before it at this alpha.
        public var alpha: Double
        public var color: Color
    }

    /// Strokes for a line drawn as `count` stacked suffixes, each from its band to the end, so that once all are drawn
    /// the line at a band's centre has the gradient's colour at opacity `maxOpacity × centre^1.8`: faint where it
    /// began, full where the pointer is.
    public static func bands(count: Int, maxOpacity: Double) -> [Band] {
        let count = max(1, count)
        var stackedAlpha = 0.0
        var stacked = Color(red: 0, green: 0, blue: 0)
        var bands: [Band] = []
        bands.reserveCapacity(count)
        for index in 0..<count {
            let centre = (Double(index) + 0.5) / Double(count)
            let targetAlpha = maxOpacity * pow(centre, 1.8)
            let target = color(at: centre)
            let alpha = (targetAlpha - stackedAlpha) / (1.0 - stackedAlpha)
            func solve(_ wanted: Double, over below: Double) -> Double {
                guard alpha > 0 else { return 0 }
                return min(max((wanted * targetAlpha - below * (1 - alpha)) / alpha, 0), 1)
            }
            let color = Color(red: solve(target.red, over: stacked.red), green: solve(target.green, over: stacked.green), blue: solve(target.blue, over: stacked.blue))
            stacked = Color(
                red: color.red * alpha + stacked.red * (1 - alpha),
                green: color.green * alpha + stacked.green * (1 - alpha),
                blue: color.blue * alpha + stacked.blue * (1 - alpha)
            )
            stackedAlpha = targetAlpha
            bands.append(Band(alpha: alpha, color: color))
        }
        return bands
    }

    public struct Segment: Equatable, Sendable {
        public var start: CGPoint
        public var control: CGPoint
        public var end: CGPoint
        /// The path's length from its start to this segment's end.
        public var reach: CGFloat
    }

    /// A smooth line through the points: quadratic curves between their midpoints, each point a control.
    public static func segments(_ points: [CGPoint]) -> [Segment] {
        guard points.count > 1 else { return [] }
        var segments: [Segment] = []
        var length: CGFloat = 0
        func mid(_ a: CGPoint, _ b: CGPoint) -> CGPoint { CGPoint(x: (a.x + b.x) / 2, y: (a.y + b.y) / 2) }
        func add(_ start: CGPoint, _ control: CGPoint, _ end: CGPoint) {
            length += hypot(end.x - start.x, end.y - start.y)
            segments.append(Segment(start: start, control: control, end: end, reach: length))
        }
        let last = points.count - 1
        guard last >= 2 else {
            add(points[0], mid(points[0], points[1]), points[1])
            return segments
        }
        add(points[0], mid(points[0], mid(points[0], points[1])), mid(points[0], points[1]))
        for index in 1..<last {
            add(mid(points[index - 1], points[index]), points[index], mid(points[index], points[index + 1]))
        }
        let tail = mid(points[last - 1], points[last])
        add(tail, mid(tail, points[last]), points[last])
        return segments
    }

    /// The first segment of each band, for `bands` of the line's length.
    public static func bandStarts(_ segments: [Segment], count: Int) -> [Int] {
        guard let total = segments.last?.reach, total > 0 else { return [] }
        let count = max(1, count)
        var starts = [Int](repeating: segments.count, count: count)
        var next = 0
        var before: CGFloat = 0
        for (index, segment) in segments.enumerated() {
            let centre = Double((before + segment.reach) / (2 * total))
            before = segment.reach
            while next < count, centre >= Double(next) / Double(count) {
                starts[next] = index
                next += 1
            }
        }
        return starts
    }
}
