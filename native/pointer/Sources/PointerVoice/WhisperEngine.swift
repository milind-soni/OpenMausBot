import Foundation
import PointerCore
import WhisperKit

/// Whisper through WhisperKit, from a folder holding the model's Core ML files and its tokenizer, so loading never
/// downloads anything. The language is detected from the speech.
public final class WhisperEngine: SpeechEngine, @unchecked Sendable {
    private var kit: WhisperKit?

    public init() {}

    public func load(folder: URL) async throws {
        // WhisperKit 1.1.1 fetches a tokenizer from the network when it finds none on disk: never let it look.
        guard FileManager.default.fileExists(atPath: folder.appendingPathComponent("tokenizer.json").path) else {
            throw SpeechEngineError.notLoaded
        }
        let config = WhisperKitConfig(
            modelFolder: folder.path, tokenizerFolder: folder, verbose: false, logLevel: .error,
            prewarm: false, load: true, download: false
        )
        kit = try await WhisperKit(config)
    }

    public func hear(_ samples: [Float]) async throws -> Heard {
        guard let kit else { throw SpeechEngineError.notLoaded }
        let options = DecodingOptions(
            verbose: false, task: .transcribe, language: nil, detectLanguage: true,
            skipSpecialTokens: true, wordTimestamps: true, suppressBlank: true
        )
        let results = try await kit.transcribe(audioArray: samples, decodeOptions: options)
        let segments = results.flatMap(\.segments)
        let words = segments.flatMap { $0.words ?? [] }.map { HeardWord(text: $0.word, start: Double($0.start), end: Double($0.end)) }
        let text = segments.map { SpeechGate.clean($0.text) }.filter { !$0.isEmpty }.joined(separator: " ")
        return Heard(text: text, words: words)
    }
}
