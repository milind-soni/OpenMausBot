import Foundation

/// The recording's part of the helper's protocol (Wire.swift).
public enum RecordingEvent: Equatable, Sendable {
    /// The video is being written; `at` is its first moment on the host clock.
    case started(at: Double)
    /// No recording: Screen Recording is not allowed (`noAccess`), or the capture would not start.
    case failed(noAccess: Bool)
    /// The person chose Stop on the recording's pill.
    case stopAsked
    /// The recording is in `directory`: its video and `timeline.json` (RecordingSummary), or nothing usable.
    case finished(directory: String, ok: Bool)

    public var fields: [String: Any] {
        switch self {
        case .started(let at):
            return ["type": "recording", "state": "started", "at": at]
        case .failed(let noAccess):
            return ["type": "recording", "state": "failed", "reason": noAccess ? "no-access" : "failed"]
        case .stopAsked:
            return ["type": "recording", "state": "stop-asked"]
        case .finished(let directory, let ok):
            return ["type": "recorded", "directory": directory, "ok": ok]
        }
    }
}

public enum RecordCommand: Equatable, Sendable {
    /// Record into `directory`, a folder only this user can read; `stop` is the pill's Stop in the app's language.
    case start(directory: String, stop: String)
    case stop
    /// Stop and keep nothing.
    case cancel

    static func parse(_ type: String, _ object: [String: Any]) -> RecordCommand? {
        switch type {
        case "record-start":
            guard let directory = object["directory"] as? String, directory.hasPrefix("/") else { return nil }
            return .start(directory: directory, stop: String((object["stop"] as? String ?? "").prefix(40)))
        case "record-stop":
            return .stop
        case "record-cancel":
            return .cancel
        default:
            return nil
        }
    }
}
