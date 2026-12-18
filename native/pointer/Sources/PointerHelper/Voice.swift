import Foundation
import PointerCore
import PointerVoice

/// Local speech to text (the helper started with `--voice-only`): one model loaded at a time, kept loaded for a while
/// after its last use, recordings heard one after another, and the words of a trail's recording tied to that trail.
@MainActor
final class Voice {
    /// A model unused this long is let go, to give its memory back.
    private static let idleSeconds = 600.0

    private var engine: SpeechEngine?
    private var loaded: VoiceModelRef?
    private var loading: (ref: VoiceModelRef, task: Task<SpeechEngine, Error>)?
    private var queue: Task<Void, Never>?
    private var idle: DispatchWorkItem?

    nonisolated init() {}

    /// The helper's own calls come on the main thread.
    nonisolated func start() {
        Pipe.send(.voice(.available(SpeechEngines.supported)))
    }

    nonisolated func command(_ command: VoiceCommand) {
        MainActor.assumeIsolated { run(command) }
    }

    private func run(_ command: VoiceCommand) {
        switch command {
        case .load(let ref):
            guard SpeechEngines.supported else { return }
            Task { _ = try? await self.engine(for: ref) }
        case .unload:
            unload()
        case .transcribe(let job, let file, let start, let trail, let ref):
            let previous = queue
            queue = Task {
                await previous?.value
                await self.transcribe(job: job, file: file, start: start, trail: trail, ref: ref)
            }
        }
    }

    private func transcribe(job: Int, file: String, start: Double, trail: VoiceTrail?, ref: VoiceModelRef) async {
        guard SpeechEngines.supported else {
            Pipe.send(.voice(.transcriptFailed(job: job, reason: "unsupported")))
            return
        }
        do {
            let engine = try await engine(for: ref)
            let samples = try PcmAudio.read(URL(fileURLWithPath: file))
            let began = Date()
            let heard = SpeechGate.anySpeech(samples) ? SpeechGate.kept(try await engine.hear(samples), samples: samples) : Heard(text: "", words: [])
            let offset = trail.map { Int(((start - $0.startedAt) * 1000).rounded()) } ?? 0
            let spoken = TrailWords.align(heard, audioOffsetMs: offset, path: trail?.path ?? [])
            Pipe.send(.voice(.transcript(job: job, spoken, ms: Int(Date().timeIntervalSince(began) * 1000))))
        } catch {
            Pipe.send(.voice(.transcriptFailed(job: job, reason: "failed")))
            Pipe.send(.log("transcription failed: \(error)"))
        }
        keepAwhile()
    }

    private func engine(for ref: VoiceModelRef) async throws -> SpeechEngine {
        if let engine, loaded == ref { return engine }
        if let loading, loading.ref == ref { return try await loading.task.value }
        unload()
        let began = Date()
        let task = Task { () throws -> SpeechEngine in
            Pipe.send(.voice(.model(id: ref.id, state: .loading)))
            let made = SpeechEngines.make(ref.engine)
            try await made.load(folder: URL(fileURLWithPath: ref.folder, isDirectory: true))
            return made
        }
        loading = (ref, task)
        do {
            let made = try await task.value
            if loading?.task == task {
                Pipe.send(.voice(.model(id: ref.id, state: .ready(ms: Int(Date().timeIntervalSince(began) * 1000)))))
                engine = made
                loaded = ref
                loading = nil
                keepAwhile()
            }
            return made
        } catch {
            guard loading?.task == task else { throw error }
            loading = nil
            Pipe.send(.voice(.model(id: ref.id, state: .failed("load-failed"))))
            throw error
        }
    }

    private func keepAwhile() {
        guard engine != nil, loading == nil else { return }
        idle?.cancel()
        let item = DispatchWorkItem { [weak self] in MainActor.assumeIsolated { self?.unload() } }
        idle = item
        DispatchQueue.main.asyncAfter(deadline: .now() + Self.idleSeconds, execute: item)
    }

    private func unload() {
        idle?.cancel()
        idle = nil
        loading = nil
        engine = nil
        loaded = nil
    }
}
