// swift-tools-version: 6.2
import PackageDescription

let package = Package(
    name: "sky-dive-helper",
    platforms: [.macOS(.v14)],
    dependencies: [
        // traits: [] keeps only speech recognition (no TTS or diarizer)
        .package(url: "https://github.com/FluidInference/FluidAudio", revision: "7e73ea3099706a21cf06e478c4440d1e9cdd0830", traits: [])
    ],
    targets: [
        .executableTarget(name: "sky-dive-helper", dependencies: ["FluidAudio"])
    ],
    swiftLanguageModes: [.v5]
)
