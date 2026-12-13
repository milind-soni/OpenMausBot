import CoreGraphics
import Foundation

/// The local speech engine's part of the helper's protocol (Wire.swift). Times on the host clock are seconds, as
/// CACurrentMediaTime counts them; the speech helper stamps its recordings on the same clock.
public enum VoiceEvent: Equatable, Sendable {
    /// Whether this helper can run a local model here (Apple Silicon).
    case available(Bool)
    /// A hold became a trail: the mic may open now. `startedAt`: when the hold began, the clock its path counts from.
    case trail(at: Double, startedAt: Double)
    case model(id: String, state: ModelState)
    case transcript(job: Int, SpokenTrail, ms: Int)
    case transcriptFailed(job: Int, reason: String)

    public enum ModelState: Equatable, Sendable {
        case loading
        case ready(ms: Int)
        case failed(String)
    }

    public var fields: [String: Any] {
        switch self {
        case .available(let available):
            return ["type": "voice", "available": available]
        case .trail(let at, let startedAt):
            return ["type": "trail", "at": at, "startedAt": startedAt]
        case .model(let id, .loading):
            return ["type": "voice-model", "model": id, "state": "loading"]
        case .model(let id, .ready(let ms)):
            return ["type": "voice-model", "model": id, "state": "ready", "ms": ms]
        case .model(let id, .failed(let reason)):
            return ["type": "voice-model", "model": id, "state": "failed", "reason": reason]
        case .transcript(let job, let spoken, let ms):
            return [
                // What a send may carry (shared/screen-pick.ts SCREEN_PICK_LIMITS), so a long recording still fits one line.
                "type": "transcript", "job": job, "text": String(spoken.text.prefix(4_000)), "ms": ms,
                "words": spoken.words.prefix(600).map { [$0.text, $0.startMs, $0.endMs, $0.point.map { $0 as Any } ?? NSNull()] as [Any] },
                "marks": spoken.marks.map { [$0.word, $0.kind, $0.from, $0.to] as [Any] },
            ]
        case .transcriptFailed(let job, let reason):
            return ["type": "transcript", "job": job, "error": reason]
        }
    }
}

/// A model as Electron names it: which engine, the model's id, and its folder under the app's models folder.
public struct VoiceModelRef: Equatable, Sendable {
    public var engine: SpeechEngineKind
    public var id: String
    public var folder: String
}

/// The trail a recording was made over: when its hold began (host seconds) and its sent path.
public struct VoiceTrail: Equatable, Sendable {
    public var startedAt: Double
    public var path: [TrailRecorder.Sample]
}

public enum VoiceCommand: Equatable, Sendable {
    /// Load the model now, ahead of the audio it will hear.
    case load(VoiceModelRef)
    /// Hear a recording (PcmAudio) with the model. `start`: the host time of its first sample. `trail`: the trail it
    /// was made over, if any, whose points its words are tied to.
    case transcribe(job: Int, file: String, start: Double, trail: VoiceTrail?, model: VoiceModelRef)
    case unload

    static func path(_ value: Any?) -> String? {
        guard let text = value as? String, text.hasPrefix("/"), text.count <= 1024,
              !text.split(separator: "/").contains(where: { $0 == ".." }) else { return nil }
        return text
    }

    static func model(_ object: [String: Any]) -> VoiceModelRef? {
        guard let engine = (object["engine"] as? String).flatMap(SpeechEngineKind.init(rawValue:)),
              let id = object["model"] as? String, id.range(of: #"^[a-z0-9-]{1,40}$"#, options: .regularExpression) != nil,
              let folder = path(object["folder"]) else { return nil }
        return VoiceModelRef(engine: engine, id: id, folder: folder)
    }

    /// `startedAt` and `path` as `[[x, y, ms]]`, at most the sent limit of points.
    static func trail(_ object: [String: Any]) -> VoiceTrail? {
        guard let startedAt = (object["startedAt"] as? NSNumber)?.doubleValue, startedAt.isFinite,
              let list = object["path"] as? [[NSNumber]], list.count >= 2, list.count <= TrailRecorder.sentLimit else { return nil }
        let path = list.compactMap { each -> TrailRecorder.Sample? in
            guard each.count == 3 else { return nil }
            return TrailRecorder.Sample(point: CGPoint(x: each[0].doubleValue, y: each[1].doubleValue), ms: each[2].intValue)
        }
        return path.count == list.count ? VoiceTrail(startedAt: startedAt, path: path) : nil
    }

    public static func parse(_ type: String, _ object: [String: Any]) -> VoiceCommand? {
        switch type {
        case "voice-load":
            return model(object).map { .load($0) }
        case "voice-unload":
            return .unload
        case "transcribe":
            guard let job = (object["job"] as? NSNumber)?.intValue, job > 0, let file = path(object["file"]),
                  let start = (object["start"] as? NSNumber)?.doubleValue, start.isFinite, let model = model(object) else { return nil }
            return .transcribe(job: job, file: file, start: start, trail: trail(object), model: model)
        default:
            return nil
        }
    }
}
