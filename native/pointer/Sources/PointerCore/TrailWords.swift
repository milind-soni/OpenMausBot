import CoreGraphics
import Foundation

/// The words said while a trail was drawn, on the trail's own clock (milliseconds since the hold began, as its path
/// counts them), each tied to the point of the sent path nearest the moment it was said; and, for the pointing words
/// ("this", "here"…), the stretch of the path they refer to.
public struct SpokenTrail: Equatable, Sendable {
    public struct Word: Equatable, Sendable {
        public var text: String
        public var startMs: Int
        public var endMs: Int
        /// Index into the sent path; nil when there is no path (a spot) or the word fell outside the hold.
        public var point: Int?
    }

    /// A pointing word and the part of the path it names: `kind` is "source" and "destination" for a move from one
    /// place to another, else "target" and then "reference" for each further one.
    public struct Mark: Equatable, Sendable {
        public var word: String
        public var kind: String
        public var from: Int
        public var to: Int
    }

    public var text: String
    public var words: [Word]
    public var marks: [Mark]
}

public enum TrailWords {
    static let pointingWords: Set<String> = ["this", "that", "these", "those", "here", "there", "it"]
    static let destinationWords: Set<String> = ["here", "there"]
    /// A pointing word covers this much of the trail on either side of when it was said.
    static let windowMs = 320
    /// Words heard this long after the hold ended are not tied to a point.
    static let lateMs = 1_500

    struct Moment: Equatable {
        var word: String
        var startMs: Int
        var endMs: Int
        var midMs: Int { (startMs + endMs) / 2 }
    }

    /// `audioOffsetMs`: when the recording's first sample was heard, in milliseconds after the hold began (the mic opens
    /// once the trail starts, so this is usually positive).
    public static func align(_ heard: Heard, audioOffsetMs: Int, path: [TrailRecorder.Sample]) -> SpokenTrail {
        let duration = path.last?.ms ?? 0
        let words = heard.words.map { word -> SpokenTrail.Word in
            let start = audioOffsetMs + Int((word.start * 1000).rounded())
            let end = audioOffsetMs + Int((word.end * 1000).rounded())
            let middle = (start + end) / 2
            let point = path.isEmpty || middle > duration + lateMs ? nil : nearest(path, to: middle)
            return SpokenTrail.Word(text: word.text, startMs: start, endMs: end, point: point)
        }
        return SpokenTrail(text: heard.text, words: words, marks: path.count >= 2 && duration > 0 ? marks(words, path: path, duration: duration) : [])
    }

    /** Only words said while the trail was drawn, or just after, can name a part of it. */
    static func moments(_ words: [SpokenTrail.Word]) -> [Moment] {
        words.filter { $0.point != nil }.flatMap { word in
            letterRuns(word.text).filter(pointingWords.contains).map { Moment(word: $0, startMs: word.startMs, endMs: max(word.endMs, word.startMs)) }
        }.sorted { $0.midMs < $1.midMs }
    }

    /// One pointing word names where the trail is going; two or more where the last one is "here" or "there" name a
    /// source and a destination; otherwise the first is the target and up to two more are references.
    static func marks(_ words: [SpokenTrail.Word], path: [TrailRecorder.Sample], duration: Int) -> [SpokenTrail.Mark] {
        let found = moments(words)
        guard !found.isEmpty else { return [] }
        func mark(_ moment: Moment, _ kind: String) -> SpokenTrail.Mark {
            let low = min(max(moment.startMs - windowMs, 0), duration)
            let high = min(max(moment.endMs + windowMs, 0), duration)
            let inside = path.indices.filter { path[$0].ms >= low && path[$0].ms <= high }
            let from = inside.first ?? nearest(path, to: low)
            let to = inside.last ?? nearest(path, to: high)
            return SpokenTrail.Mark(word: moment.word, kind: kind, from: min(from, to), to: max(from, to))
        }
        if found.count == 1 { return [mark(found[0], "target")] }
        if let last = found.last, destinationWords.contains(last.word) {
            return [mark(found[0], "source"), mark(last, "destination")]
        }
        return found.prefix(3).enumerated().map { mark($1, $0 == 0 ? "target" : "reference") }
    }

    static func nearest(_ path: [TrailRecorder.Sample], to ms: Int) -> Int {
        path.indices.min { abs(path[$0].ms - ms) < abs(path[$1].ms - ms) } ?? 0
    }

    static func letterRuns(_ text: String) -> [String] {
        text.lowercased().split { !$0.isLetter }.map(String.init)
    }
}
