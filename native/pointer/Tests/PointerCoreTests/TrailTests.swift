import CoreGraphics
import XCTest
@testable import PointerCore

final class TrailTests: XCTestCase {
    func testAHoldIsASpotUntilThePointerGoesPastTheThreshold() {
        var trail = TrailRecorder()
        trail.begin(at: CGPoint(x: 100, y: 100), time: 1)
        trail.add(CGPoint(x: 101, y: 100), time: 1.01)
        XCTAssertEqual(trail.raw.count, 1, "moves under two points are not kept")
        trail.add(CGPoint(x: 106, y: 100), time: 1.05)
        XCTAssertFalse(trail.isTrail)
        XCTAssertEqual(trail.simplified(), [])
        trail.add(CGPoint(x: 109, y: 100), time: 1.1)
        XCTAssertTrue(trail.isTrail)
        XCTAssertEqual(trail.raw.last?.ms, 100)
    }

    func testASentTrailKeepsItsShapeInFewPoints() {
        var trail = TrailRecorder()
        trail.begin(at: .zero, time: 0)
        for step in 1...400 {
            let t = Double(step) / 100
            trail.add(CGPoint(x: Double(step) * 2, y: step < 200 ? 0 : Double(step - 200) * 2), time: t)
        }
        let sent = trail.simplified()
        XCTAssertLessThanOrEqual(sent.count, TrailRecorder.sentLimit)
        XCTAssertEqual(sent.first?.point, .zero)
        XCTAssertEqual(sent.last?.point, trail.end)
        XCTAssertTrue(sent.contains { abs($0.point.x - 398) < 3 && $0.point.y < 3 }, "the corner stays")
        XCTAssertEqual(sent.map(\.ms), sent.map(\.ms).sorted())
    }

    func testTheFilterSmoothsJitterAndFollowsAFastMove() {
        var filter = OneEuroPointFilter(minCutoff: 1.0, beta: 0.007, dCutoff: 1.0)
        _ = filter.filter(CGPoint(x: 0, y: 0), at: 0)
        let jitter = filter.filter(CGPoint(x: 3, y: 0), at: 1.0 / 60)
        XCTAssertLessThan(jitter.x, 1.5)
        var fast = OneEuroPointFilter(minCutoff: 1.0, beta: 0.007, dCutoff: 1.0)
        var last = CGPoint.zero
        for step in 0...30 { last = fast.filter(CGPoint(x: Double(step) * 40, y: 0), at: Double(step) / 60) }
        XCTAssertGreaterThan(last.x, 1_000)
    }

    func testTheInkFadesInFromTheStartAndTurnsFromRedToAmber() {
        let bands = TrailInk.bands(count: 12, maxOpacity: 0.68)
        XCTAssertEqual(bands.count, 12)
        XCTAssertTrue(bands.allSatisfy { $0.alpha >= 0 && $0.alpha <= 1 })
        XCTAssertLessThan(bands[0].alpha, 0.01)
        XCTAssertEqual(TrailInk.color(at: 0), TrailInk.start)
        XCTAssertEqual(TrailInk.color(at: 1), TrailInk.end)
        let segments = TrailInk.segments([CGPoint(x: 0, y: 0), CGPoint(x: 10, y: 0), CGPoint(x: 20, y: 10), CGPoint(x: 30, y: 10)])
        XCTAssertEqual(segments.first?.start, .zero)
        XCTAssertEqual(segments.last?.end, CGPoint(x: 30, y: 10))
        XCTAssertEqual(segments.map(\.reach), segments.map(\.reach).sorted())
        let starts = TrailInk.bandStarts(segments, count: 4)
        XCTAssertEqual(starts.first, 0)
        XCTAssertEqual(starts, starts.sorted())
    }
}
