// swift-tools-version:5.9
import PackageDescription

let package = Package(
    name: "pointer",
    platforms: [.macOS(.v14)],
    products: [
        .executable(name: "pointer-helper", targets: ["PointerHelper"]),
    ],
    targets: [
        .target(name: "PointerCore"),
        .executableTarget(name: "PointerHelper", dependencies: ["PointerCore"]),
        .testTarget(name: "PointerCoreTests", dependencies: ["PointerCore"]),
    ]
)
