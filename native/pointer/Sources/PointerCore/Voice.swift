import Foundation

/// A word as a speech engine heard it, in seconds from the start of the audio.
public struct HeardWord: Equatable, Sendable {
    public var text: String
    public var start: Double
    public var end: Double
    public init(text: String, start: Double, end: Double) {
        self.text = text
        self.start = start
        self.end = max(start, end)
    }
}

/// What an engine heard in one recording: its own text, and the same words with their times.
public struct Heard: Equatable, Sendable {
    public var text: String
    public var words: [HeardWord]
    public init(text: String, words: [HeardWord]) {
        self.text = text
        self.words = words
    }
}

/// One local speech-to-text engine: a model loaded from a folder on this Mac, then 16 kHz mono audio in, timed words
/// out. Nothing in an engine reaches the network.
public protocol SpeechEngine: AnyObject, Sendable {
    func load(folder: URL) async throws
    func hear(_ samples: [Float]) async throws -> Heard
}

public enum SpeechEngineKind: String, Sendable {
    case whisper, parakeet
}

/// Audio as the speech helper records it: raw little-endian Float32, mono, 16 kHz.
public enum PcmAudio {
    public static let sampleRate = 16_000.0
    /// At most this much is read: five minutes.
    public static let maxSamples = 300 * 16_000

    public static func read(_ url: URL) throws -> [Float] {
        let data = try Data(contentsOf: url, options: .mappedIfSafe)
        let count = min(data.count / MemoryLayout<Float>.size, maxSamples)
        return data.withUnsafeBytes { raw in
            (0..<count).map { Float(bitPattern: UInt32(littleEndian: raw.loadUnaligned(fromByteOffset: $0 * 4, as: UInt32.self))) }
        }
    }
}

/// Speech or not, by loudness, so silence never turns into words: an engine given only room noise can still write a
/// sentence, and that sentence would land in the person's message.
public enum SpeechGate {
    public static let frameSeconds = 0.1
    public static let floorRMS: Float = 0.004
    /// A word counts when speech is heard this close to it.
    public static let padSeconds = 0.3

    public static func voicedFrames(_ samples: [Float]) -> [Bool] {
        let size = Int(PcmAudio.sampleRate * frameSeconds)
        guard size > 0 else { return [] }
        return stride(from: 0, to: samples.count, by: size).map { start in
            let frame = samples[start..<min(start + size, samples.count)]
            let power = frame.reduce(Float(0)) { $0 + $1 * $1 } / Float(max(frame.count, 1))
            return power.squareRoot() >= floorRMS
        }
    }

    public static func voiced(_ frames: [Bool], from start: Double, to end: Double) -> Bool {
        guard !frames.isEmpty else { return false }
        let first = max(0, Int(((start - padSeconds) / frameSeconds).rounded(.down)))
        let last = min(frames.count - 1, Int(((end + padSeconds) / frameSeconds).rounded(.up)))
        return first <= last && frames[first...last].contains(true)
    }

    /// A word that is only a sound or a marker ("[BLANK_AUDIO]", "(music)", "♪"), not speech.
    public static func isMarker(_ text: String) -> Bool {
        !text.contains { $0.isLetter || $0.isNumber }
            || text.range(of: #"^\s*(\([^)]*\)|\[[^\]]*\]|\*[^*]*\*|[♪♫]+)\s*$"#, options: .regularExpression) != nil
    }

    /// Engine tokens such as `<|en|>` dropped from a word.
    public static func clean(_ text: String) -> String {
        text.replacingOccurrences(of: #"<\|[^|>]*\|>"#, with: "", options: .regularExpression)
            .replacingOccurrences(of: #"\[?BLANK_AUDIO\]?"#, with: "", options: [.regularExpression, .caseInsensitive])
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }

    /// Whether there is any speech at all: an engine is not asked to hear silence, which it can take many seconds over.
    public static func anySpeech(_ samples: [Float]) -> Bool {
        voicedFrames(samples).contains(true)
    }

    /// What was heard, kept only where there was speech. The engine's own text stands when every word stood.
    public static func kept(_ heard: Heard, samples: [Float]) -> Heard {
        let frames = voicedFrames(samples)
        guard frames.contains(true) else { return Heard(text: "", words: []) }
        let words = heard.words.compactMap { word -> HeardWord? in
            let text = clean(word.text)
            guard !text.isEmpty, !isMarker(text), voiced(frames, from: word.start, to: word.end) else { return nil }
            return HeardWord(text: text, start: word.start, end: word.end)
        }
        if words.isEmpty { return Heard(text: "", words: []) }
        let all = heard.words.filter { !clean($0.text).isEmpty }.count
        let text = words.count == all ? clean(heard.text) : words.map(\.text).joined(separator: " ")
        return Heard(text: text.isEmpty ? words.map(\.text).joined(separator: " ") : text, words: words)
    }
}
