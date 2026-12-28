import FluidAudio
import Foundation
import PointerCore

/// NVIDIA's Parakeet TDT 0.6B v3 through FluidAudio, from a folder holding its four Core ML parts and vocabulary.
/// Its words are built from the decoder's token times.
public final class ParakeetEngine: SpeechEngine, @unchecked Sendable {
    /// FluidAudio: a clip shorter than its 1.5 s chunk can fail to decode, so short clips are padded with silence.
    private static let shortest = Int(PcmAudio.sampleRate * 1.5)
    private var manager: AsrManager?

    public init() {}

    public func load(folder: URL) async throws {
        let models = try AsrModels.loadLocal(from: folder, version: .v3)
        manager = AsrManager(config: .default, models: models)
    }

    public func hear(_ samples: [Float]) async throws -> Heard {
        guard let manager else { throw SpeechEngineError.notLoaded }
        let padded = samples.count < Self.shortest ? samples + [Float](repeating: 0, count: Self.shortest - samples.count) : samples
        var state = TdtDecoderState.make(decoderLayers: await manager.decoderLayerCount)
        let result = try await manager.transcribe(padded, decoderState: &state)
        let words = buildWordTimings(from: result.tokenTimings ?? []).map { HeardWord(text: $0.word, start: $0.startTime, end: $0.endTime) }
        return Heard(text: result.text, words: words)
    }
}
