// swift-tools-version:6.2
import PackageDescription

// The speech engines are compiled into both slices of the universal helper; they run on Apple Silicon only.
let package = Package(
    name: "pointer",
    platforms: [.macOS(.v14)],
    products: [
        .executable(name: "pointer-helper", targets: ["PointerHelper"]),
        .executable(name: "pointer-voice-bench", targets: ["PointerVoiceBench"]),
    ],
    dependencies: [
        .package(url: "https://github.com/argmaxinc/argmax-oss-swift.git", exact: "1.1.1"),
        // No traits: speech to text only, without its text-to-speech, diarization and prebuilt text-normalization parts.
        .package(url: "https://github.com/FluidInference/FluidAudio.git", exact: "0.18.6", traits: []),
    ],
    targets: [
        .target(name: "PointerCore"),
        .target(name: "PointerVoice", dependencies: [
            "PointerCore",
            .product(name: "WhisperKit", package: "argmax-oss-swift"),
            .product(name: "FluidAudio", package: "FluidAudio"),
        ]),
        .executableTarget(name: "PointerHelper", dependencies: ["PointerCore", "PointerVoice"]),
        .executableTarget(name: "PointerVoiceBench", dependencies: ["PointerCore", "PointerVoice"]),
        .testTarget(name: "PointerCoreTests", dependencies: ["PointerCore"]),
    ],
    swiftLanguageModes: [.v5]
)
