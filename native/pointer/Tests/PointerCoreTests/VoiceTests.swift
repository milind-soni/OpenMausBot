import CoreGraphics
import Foundation
import XCTest
@testable import PointerCore

final class TrailWordsTests: XCTestCase {
    /// A 1.5 s trail sampled every 100 ms, left to right.
    private let path = (0...15).map { TrailRecorder.Sample(point: CGPoint(x: Double($0) * 10, y: 0), ms: $0 * 100) }
    private let heard = Heard(text: "Move this button over here.", words: [
        HeardWord(text: " Move", start: 0.08, end: 0.38),
        HeardWord(text: " this", start: 0.38, end: 0.68),
        HeardWord(text: " button", start: 0.68, end: 0.88),
        HeardWord(text: " over", start: 0.88, end: 1.2),
        HeardWord(text: " here.", start: 1.2, end: 1.44),
    ])

    func testEachWordIsTiedToThePointDrawnWhenItWasSaid() {
        let spoken = TrailWords.align(heard, audioOffsetMs: 0, path: path)
        XCTAssertEqual(spoken.text, "Move this button over here.")
        XCTAssertEqual(spoken.words.map(\.startMs), [80, 380, 680, 880, 1200])
        XCTAssertEqual(spoken.words.map(\.point), [2, 5, 8, 10, 13])
    }

    func testAMoveFromThisToHereNamesASourceAndADestination() {
        let spoken = TrailWords.align(heard, audioOffsetMs: 0, path: path)
        XCTAssertEqual(spoken.marks.map(\.kind), ["source", "destination"])
        XCTAssertEqual(spoken.marks.map(\.word), ["this", "here"])
        // "this" was said 380–680 ms: 60–1000 ms of the trail with the window either side.
        XCTAssertEqual(spoken.marks[0].from, 1)
        XCTAssertEqual(spoken.marks[0].to, 10)
        XCTAssertEqual(spoken.marks[1].from, 9)
        XCTAssertEqual(spoken.marks[1].to, 15)
    }

    func testTheMicOpeningLateShiftsWordsOntoTheTrailsClock() {
        let spoken = TrailWords.align(heard, audioOffsetMs: 250, path: path)
        XCTAssertEqual(spoken.words.map(\.startMs), [330, 630, 930, 1130, 1450])
        XCTAssertEqual(spoken.words[1].point, 8)
    }

    func testOnePointingWordIsTheTargetAndSeveralAreReferences() {
        let one = Heard(text: "what is that", words: [HeardWord(text: "what", start: 0, end: 0.2), HeardWord(text: "is", start: 0.2, end: 0.3), HeardWord(text: "that", start: 0.3, end: 0.6)])
        XCTAssertEqual(TrailWords.align(one, audioOffsetMs: 0, path: path).marks.map(\.kind), ["target"])
        let three = Heard(text: "this that and it", words: [
            HeardWord(text: "this", start: 0, end: 0.2), HeardWord(text: "that", start: 0.4, end: 0.6),
            HeardWord(text: "and", start: 0.6, end: 0.7), HeardWord(text: "it", start: 1.0, end: 1.1),
        ])
        XCTAssertEqual(TrailWords.align(three, audioOffsetMs: 0, path: path).marks.map(\.kind), ["target", "reference", "reference"])
    }

    func testASpotHasWordsButNoPoints() {
        let spoken = TrailWords.align(heard, audioOffsetMs: 0, path: [])
        XCTAssertEqual(spoken.words.count, 5)
        XCTAssertTrue(spoken.words.allSatisfy { $0.point == nil })
        XCTAssertTrue(spoken.marks.isEmpty)
    }

    func testWordsLongAfterTheHoldEndedAreNotTiedToIt() {
        let late = Heard(text: "and there", words: [HeardWord(text: "there", start: 4, end: 4.3)])
        let spoken = TrailWords.align(late, audioOffsetMs: 0, path: path)
        XCTAssertNil(spoken.words[0].point)
        XCTAssertTrue(spoken.marks.isEmpty, "a pointing word said after the trail names no part of it")
    }
}

final class SpeechGateTests: XCTestCase {
    private func tone(_ seconds: Double, level: Float) -> [Float] {
        (0..<Int(seconds * PcmAudio.sampleRate)).map { level * sin(Float($0) * 0.2) }
    }

    func testSilenceIsNeverWords() {
        let quiet = tone(2, level: 0.001)
        let invented = Heard(text: "Thank you for watching.", words: [HeardWord(text: "Thank", start: 0.2, end: 0.5)])
        XCTAssertEqual(SpeechGate.kept(invented, samples: quiet), Heard(text: "", words: []))
    }

    func testWordsInSilenceAreDroppedAndTheRestKept() {
        let audio = tone(1, level: 0.1) + tone(2, level: 0)
        let heard = Heard(text: "hello there you", words: [
            HeardWord(text: " hello", start: 0.1, end: 0.4), HeardWord(text: " there", start: 0.5, end: 0.8),
            HeardWord(text: " you", start: 2.5, end: 2.7),
        ])
        let kept = SpeechGate.kept(heard, samples: audio)
        XCTAssertEqual(kept.words.map(\.text), ["hello", "there"])
        XCTAssertEqual(kept.text, "hello there")
    }

    func testMarkersAndEngineTokensAreNotSpeech() {
        XCTAssertTrue(SpeechGate.isMarker("[BLANK_AUDIO]"))
        XCTAssertTrue(SpeechGate.isMarker("(music)"))
        XCTAssertTrue(SpeechGate.isMarker("♪"))
        XCTAssertFalse(SpeechGate.isMarker("hello"))
        XCTAssertEqual(SpeechGate.clean("<|en|> hi <|0.00|>"), "hi")
    }

    func testRecordingsReadAsLittleEndianFloats() throws {
        let file = FileManager.default.temporaryDirectory.appendingPathComponent("voice-\(UUID().uuidString).pcm")
        defer { try? FileManager.default.removeItem(at: file) }
        let values: [Float] = [0, 0.5, -0.25]
        try Data(values.flatMap { withUnsafeBytes(of: $0.bitPattern.littleEndian, Array.init) }).write(to: file)
        XCTAssertEqual(try PcmAudio.read(file), values)
    }
}

final class VoiceWireTests: XCTestCase {
    private func decoded(_ event: PointerEvent) throws -> [String: Any] {
        try XCTUnwrap(JSONSerialization.jsonObject(with: Data(event.line.utf8)) as? [String: Any])
    }

    func testATranscriptCarriesItsWordsAndMarks() throws {
        let spoken = SpokenTrail(text: "this here", words: [.init(text: "this", startMs: 10, endMs: 200, point: 1), .init(text: "here", startMs: 900, endMs: 1000, point: nil)],
                                 marks: [.init(word: "this", kind: "target", from: 0, to: 2)])
        let line = try decoded(.voice(.transcript(job: 3, spoken, ms: 42)))
        XCTAssertEqual(line["type"] as? String, "transcript")
        XCTAssertEqual(line["job"] as? Int, 3)
        XCTAssertEqual(line["text"] as? String, "this here")
        let words = try XCTUnwrap(line["words"] as? [[Any]])
        XCTAssertEqual(words[0][0] as? String, "this")
        XCTAssertEqual(words[0][3] as? Int, 1)
        XCTAssertTrue(words[1][3] is NSNull)
        XCTAssertEqual((line["marks"] as? [[Any]])?.first?[1] as? String, "target")
        XCTAssertEqual(try decoded(.voice(.transcriptFailed(job: 4, reason: "failed")))["error"] as? String, "failed")
        XCTAssertEqual(try decoded(.voice(.trail(at: 12.5, startedAt: 12.25)))["startedAt"] as? Double, 12.25)
    }

    func testTranscribeTakesOnlyAbsolutePathsAndKnownEngines() {
        let good = #"{"type":"transcribe","job":2,"file":"/tmp/a.pcm","start":10.5,"startedAt":10.1,"path":[[1,2,0],[30,4,250]],"engine":"whisper","model":"whisper-base","folder":"/models/whisper-base"}"#
        let trail = VoiceTrail(startedAt: 10.1, path: [.init(point: CGPoint(x: 1, y: 2), ms: 0), .init(point: CGPoint(x: 30, y: 4), ms: 250)])
        XCTAssertEqual(PointerCommand.parse(good), .voice(.transcribe(job: 2, file: "/tmp/a.pcm", start: 10.5, trail: trail,
                                                                       model: VoiceModelRef(engine: .whisper, id: "whisper-base", folder: "/models/whisper-base"))))
        if case .voice(.transcribe(_, _, _, let none, _)) = PointerCommand.parse(good.replacingOccurrences(of: #""path":[[1,2,0],[30,4,250]],"#, with: "")) {
            XCTAssertNil(none, "a dictation has no trail")
        } else {
            XCTFail("a transcribe without a trail is still one")
        }
        XCTAssertNil(PointerCommand.parse(good.replacingOccurrences(of: "/tmp/a.pcm", with: "a.pcm")))
        XCTAssertNil(PointerCommand.parse(good.replacingOccurrences(of: "/models/whisper-base", with: "/models/../etc")))
        XCTAssertNil(PointerCommand.parse(good.replacingOccurrences(of: "\"whisper\"", with: "\"other\"")))
        XCTAssertEqual(PointerCommand.parse(#"{"type":"voice-unload"}"#), .voice(.unload))
    }
}
