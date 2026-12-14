import CoreGraphics
import Foundation
import XCTest
@testable import PointerCore

final class RecordingTests: XCTestCase {
    private let notes = RecordedPlace(app: "Notes", window: "Shopping")
    private let mail = RecordedPlace(app: "Mail", window: "Sign in")

    private func key(_ characters: String, code: UInt16 = 0, secure: Bool = false) -> RecordedKey {
        RecordedKey(keyCode: code, characters: characters, chord: nil, secure: secure)
    }

    func testTypingIsOneStepPerFieldWithBackspacesApplied() {
        var timeline = RecordingTimeline()
        for (index, character) in ["m", "i", "k", "\u{7F}", "l", "k"].enumerated() {
            timeline.key(at: Double(index), key(character), place: notes, fieldRole: "AXTextArea")
        }
        timeline.key(at: 7, key("\r", code: 36), place: notes)
        timeline.key(at: 8, key("e"), place: notes)
        timeline.finish()
        XCTAssertEqual(timeline.steps.map(\.text), ["milk", "e"])
        XCTAssertEqual(timeline.steps.first?.at, 0)
        XCTAssertEqual(timeline.steps.first?.role, "AXTextArea")
    }

    func testAPasswordAfterTabIsHiddenAndKeepsFramesAway() {
        var timeline = RecordingTimeline()
        for (index, character) in "me".enumerated() { timeline.key(at: Double(index), key(String(character)), place: mail) }
        timeline.key(at: 2, key("\t", code: 48), place: mail)
        for (index, character) in "hunter2".enumerated() { timeline.key(at: 3 + Double(index) * 0.1, key(String(character), secure: true), place: mail) }
        timeline.click(at: 10, point: CGPoint(x: 5, y: 5), place: mail, label: "Sign In", role: "AXButton")
        timeline.finish()
        XCTAssertEqual(timeline.steps.map(\.kind), [.type, .type, .click])
        XCTAssertEqual(timeline.steps.map(\.text), ["me", RecordingTimeline.hidden, "Sign In"])
        XCTAssertFalse(timeline.steps.contains { $0.text?.contains("hunter") == true })
        XCTAssertTrue(timeline.isSecure(at: 3.3))
        XCTAssertFalse(timeline.isSecure(at: 10))
    }

    func testASecureKeyInTheMiddleOfARunHidesWhatFollows() {
        var timeline = RecordingTimeline()
        timeline.key(at: 0, key("a"), place: mail)
        timeline.key(at: 1, key("b", secure: true), place: mail)
        timeline.finish()
        XCTAssertEqual(timeline.steps.map(\.text), ["a", RecordingTimeline.hidden])
    }

    func testShortcutsScrollsAndAppSwitches() {
        var timeline = RecordingTimeline()
        timeline.key(at: 0, RecordedKey(keyCode: 1, characters: "s", chord: RecordingTimeline.chord(keyCode: 1, characters: "s", control: false, option: false, shift: false, command: true), secure: false), place: notes)
        timeline.scroll(at: 1, point: CGPoint(x: 1, y: 2), place: notes, dx: 0, dy: -2)
        timeline.scroll(at: 1.5, point: CGPoint(x: 1, y: 2), place: notes, dx: 0, dy: -4)
        timeline.scroll(at: 5, point: CGPoint(x: 1, y: 2), place: notes, dx: 0, dy: 1)
        timeline.appSwitch(at: 6, place: mail)
        timeline.finish()
        XCTAssertEqual(timeline.steps.map(\.kind), [.key, .scroll, .app])
        XCTAssertEqual(timeline.steps.map(\.text), ["⌘S", "down", nil])
        XCTAssertNil(RecordingTimeline.chord(keyCode: 1, characters: "s", control: false, option: true, shift: true, command: false))
        XCTAssertEqual(RecordingTimeline.chord(keyCode: 48, characters: "\t", control: true, option: false, shift: true, command: false), "⌃⇧⇥")
    }

    func testAClickDescribedLateStillSitsAtItsTime() {
        var timeline = RecordingTimeline()
        timeline.appSwitch(at: 0, place: notes)
        timeline.key(at: 2, key("a"), place: notes)
        timeline.finish()
        timeline.click(at: 1, point: .zero, place: notes, label: "Field", role: "AXTextField")
        XCTAssertEqual(timeline.steps.map(\.kind), [.app, .click, .type])
    }

    func testStepsAndTextStayWithinWhatASendCarries() {
        var timeline = RecordingTimeline()
        for index in 0..<260 {
            timeline.click(at: Double(index), point: .zero, place: RecordedPlace(app: String(repeating: "a", count: 300), window: nil), label: String(repeating: "x", count: 500), role: nil)
        }
        XCTAssertEqual(timeline.steps.count, RecordingTimeline.stepLimit)
        XCTAssertTrue(timeline.isFull)
        XCTAssertEqual(timeline.steps[0].text?.count, RecordingTimeline.textLimit)
        XCTAssertEqual(timeline.steps[0].app?.count, 80)
        var typed = RecordingTimeline()
        for index in 0..<300 { typed.key(at: Double(index) * 0.01, key("y"), place: notes) }
        typed.finish()
        XCTAssertEqual(typed.steps.first?.text?.count, RecordingTimeline.textLimit)
    }

    func testFramesComeFromPointingFirstThenAppSwitchesThenClicksNeverFromPasswords() {
        var timeline = RecordingTimeline()
        for index in 0..<20 { timeline.click(at: Double(index * 10), point: .zero, place: notes, label: "\(index)", role: nil) }
        timeline.appSwitch(at: 205, place: mail)
        timeline.pointed(at: 207, point: .zero, place: mail, label: "Inbox", role: "AXRow", still: false)
        timeline.key(at: 215, key("p", secure: true), place: mail)
        timeline.click(at: 215.5, point: .zero, place: mail, label: "Go", role: "AXButton")
        let moments = timeline.frameMoments(limit: 5)
        XCTAssertEqual(moments.count, 5)
        XCTAssertTrue(moments.contains { timeline.steps[$0.step].kind == .point })
        XCTAssertTrue(moments.contains { timeline.steps[$0.step].kind == .app && abs($0.at - 204.7) < 0.001 })
        XCTAssertFalse(moments.contains { timeline.steps[$0.step].text == "Go" })
        XCTAssertEqual(moments.map(\.at), moments.map(\.at).sorted())
        XCTAssertEqual(RecordingTimeline.spread([1, 2, 3, 4, 5], count: 3), [1, 3, 5])
    }

    func testTheSummaryCountsFromTheFirstFrameOnTheRecordedDisplay() throws {
        let summary = RecordingSummary(video: "recording.mp4", durationMs: 4_000, display: CGRect(x: 100, y: 0, width: 1512, height: 982), firstFrameAt: 10,
                                       steps: [RecordedStep(kind: .click, at: 12.5, app: "Notes", text: "Done", point: CGPoint(x: 300, y: 40)), RecordedStep(kind: .app, at: 9, app: "Mail")],
                                       frames: [.init(step: 0, file: "frame-1.jpg")])
        let object = try XCTUnwrap(JSONSerialization.jsonObject(with: summary.json) as? [String: Any])
        let steps = try XCTUnwrap(object["steps"] as? [[String: Any]])
        XCTAssertEqual(steps[0]["at"] as? Int, 2_500)
        XCTAssertEqual(steps[0]["x"] as? Int, 200)
        XCTAssertEqual(steps[0]["frame"] as? String, "frame-1.jpg")
        XCTAssertEqual(steps[1]["at"] as? Int, 0)
        XCTAssertEqual(object["video"] as? String, "recording.mp4")
    }
}

final class RecordWireTests: XCTestCase {
    func testRecordingCommandsAndEvents() {
        XCTAssertEqual(PointerCommand.parse(#"{"type":"record-start","directory":"/tmp/x","stop":"Stop"}"#), .record(.start(directory: "/tmp/x", stop: "Stop")))
        XCTAssertNil(PointerCommand.parse(#"{"type":"record-start","directory":"relative"}"#))
        XCTAssertEqual(PointerCommand.parse(#"{"type":"record-stop"}"#), .record(.stop))
        XCTAssertEqual(PointerCommand.parse(#"{"type":"record-cancel"}"#), .record(.cancel))
        XCTAssertEqual(PointerEvent.recording(.stopAsked).line, #"{"state":"stop-asked","type":"recording"}"#)
        XCTAssertEqual(PointerEvent.recording(.failed(noAccess: true)).line, #"{"reason":"no-access","state":"failed","type":"recording"}"#)
        XCTAssertEqual(PointerEvent.recording(.finished(directory: "/tmp/x", ok: true)).line, #"{"directory":"/tmp/x","ok":true,"type":"recorded"}"#)
    }
}
