import AVFoundation
import FluidAudio
import Foundation

/// Outside the actor, because loading blocks the actor and "loading" must still be readable.
@MainActor var parakeetStatus = "loading"

/// Parakeet v3 from the files already on disk. `loadLocal` never downloads.
actor Transcriber {
    private var manager: AsrManager?

    static let modelDir = FileManager.default.homeDirectoryForCurrentUser
        .appendingPathComponent("Library/Application Support/FluidAudio/Models/parakeet-tdt-0.6b-v3")

    func load() async {
        do {
            let models = try AsrModels.loadLocal(from: Self.modelDir, version: .v3)
            let asr = AsrManager(models: models)
            self.manager = asr
            // First inference compiles the graph; do it now so the first real sentence is fast.
            _ = try await run([Float](repeating: 0, count: 16_000))
            await MainActor.run { parakeetStatus = "ready" }
        } catch {
            manager = nil
            let problem = "Parakeet v3 could not load from \(Self.modelDir.path): \(error.localizedDescription)"
            await MainActor.run { parakeetStatus = problem }
        }
    }

    func transcribe(_ pcm: Data) async throws -> String {
        var samples = pcm.withUnsafeBytes { raw in
            raw.bindMemory(to: Int16.self).map { Float(Int16(littleEndian: $0)) / 32768 }
        }
        // Parakeet rejects very short clips, so pad to one second.
        if samples.count < 16_000 { samples += [Float](repeating: 0, count: 16_000 - samples.count) }
        return try await run(samples)
    }

    private func run(_ samples: [Float]) async throws -> String {
        guard let manager else { throw HelperError("Parakeet is not loaded.") }
        var state = TdtDecoderState.make(decoderLayers: await manager.decoderLayerCount)
        return try await manager.transcribe(samples, decoderState: &state).text
    }
}

/// Renders one sentence at a time. Reusing one synthesizer makes it about 5 times faster.
/// A sentence ends on an empty buffer or on the delegate call, whichever macOS sends first.
private final class Renderer: NSObject, AVSpeechSynthesizerDelegate, @unchecked Sendable {
    private let synth = AVSpeechSynthesizer()
    private let lock = NSLock()
    private var pcm = Data()
    private var rate = 22_050
    private var done: CheckedContinuation<(Data, Int), Never>?

    func render(_ utterance: AVSpeechUtterance) async -> (Data, Int) {
        await withCheckedContinuation { c in
            pcm = Data()
            done = c
            synth.delegate = self
            synth.write(utterance) { [self] in append($0) }
        }
    }

    private func append(_ buffer: AVAudioBuffer) {
        guard let b = buffer as? AVAudioPCMBuffer, b.frameLength > 0 else { return finish() }
        lock.withLock {
            rate = Int(b.format.sampleRate)
            let n = Int(b.frameLength)
            if let f = b.floatChannelData?[0] {
                let ints = (0..<n).map { Int16(max(-1, min(1, f[$0])) * 32767) }
                ints.withUnsafeBytes { pcm.append(contentsOf: $0) }
            } else if let s = b.int16ChannelData?[0] {
                pcm.append(UnsafeBufferPointer(start: s, count: n))
            }
        }
    }

    private func finish() {
        let (c, result) = lock.withLock { () -> (CheckedContinuation<(Data, Int), Never>?, (Data, Int)) in
            defer { done = nil }
            return (done, (pcm, rate))
        }
        c?.resume(returning: result)
    }

    func speechSynthesizer(_ s: AVSpeechSynthesizer, didFinish u: AVSpeechUtterance) { finish() }
    func speechSynthesizer(_ s: AVSpeechSynthesizer, didCancel u: AVSpeechUtterance) { finish() }
}

/// Renders speech to WAV so the app plays it through Chromium, which can then cancel its echo.
@MainActor
final class Speaker {
    // Listing voices is slow, so do it once and away from the main actor.
    private lazy var defaultVoice = Task.detached { Self.voices().first }
    private let renderer = Renderer()
    private var last: Task<(Data, Int), Never>?

    func wav(_ text: String, voice: String?) async throws -> Data {
        let utterance = AVSpeechUtterance(string: text)
        if let chosen = voice.flatMap({ AVSpeechSynthesisVoice(identifier: $0) }) {
            utterance.voice = chosen
        } else {
            utterance.voice = await defaultVoice.value
        }
        utterance.rate = 0.53
        let previous = last
        let job = Task { [renderer] in
            _ = await previous?.value
            return await renderer.render(utterance)
        }
        last = job
        let (pcm, rate) = await job.value
        return Self.wavFile(pcm, rate: rate)
    }

    /// Voices for the user's language and English, best quality first.
    nonisolated static func voices() -> [AVSpeechSynthesisVoice] {
        AVSpeechSynthesisVoice.speechVoices()
            .filter { $0.language.hasPrefix("en") && !$0.voiceTraits.contains(.isNoveltyVoice) }
            .sorted {
                let a = ($0.quality.rawValue, $0.identifier.contains("Samantha") ? 1 : 0, $0.language == "en-US" ? 1 : 0)
                let b = ($1.quality.rawValue, $1.identifier.contains("Samantha") ? 1 : 0, $1.language == "en-US" ? 1 : 0)
                return a == b ? $0.name < $1.name : a > b
            }
    }

    nonisolated private static func wavFile(_ pcm: Data, rate: Int) -> Data {
        var d = Data()
        func u32(_ v: Int) { withUnsafeBytes(of: UInt32(v).littleEndian) { d.append(contentsOf: $0) } }
        func u16(_ v: Int) { withUnsafeBytes(of: UInt16(v).littleEndian) { d.append(contentsOf: $0) } }
        d.append(contentsOf: "RIFF".utf8); u32(36 + pcm.count); d.append(contentsOf: "WAVEfmt ".utf8)
        u32(16); u16(1); u16(1); u32(rate); u32(rate * 2); u16(2); u16(16)
        d.append(contentsOf: "data".utf8); u32(pcm.count); d.append(pcm)
        return d
    }
}
