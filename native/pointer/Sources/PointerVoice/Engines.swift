import Foundation
import PointerCore

/// The engine for a model, made empty; it loads when first asked.
public enum SpeechEngines {
    public static func make(_ kind: SpeechEngineKind) -> SpeechEngine {
        switch kind {
        case .whisper: return WhisperEngine()
        case .parakeet: return ParakeetEngine()
        }
    }

    /// Local models need Apple Silicon: on an Intel Mac the engines are built in but never started.
    public static var supported: Bool {
        #if arch(arm64)
        return true
        #else
        return false
        #endif
    }
}

public enum SpeechEngineError: Error {
    case notLoaded
}
