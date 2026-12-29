import AVFoundation
import AppKit

struct HelperError: LocalizedError {
    let errorDescription: String?
    init(_ message: String) { errorDescription = message }
}

// Protocol: one JSON object per line. In {"id","cmd",...}, out {"id","ok",...} or {"event":"stop"}.
let outputLock = NSLock()
func send(_ object: [String: Any]) {
    guard var data = try? JSONSerialization.data(withJSONObject: object) else { return }
    data.append(0x0A)
    outputLock.withLock { FileHandle.standardOutput.write(data) }
}

let transcriber = Transcriber()

@MainActor
func handle(_ cmd: String, _ a: [String: Any]) async throws -> [String: Any] {
    switch cmd {
    case "status":
        return [
            "parakeet": parakeetStatus,
            "accessibility": AXIsProcessTrusted(),
            "screen": CGPreflightScreenCaptureAccess(),
        ]
    case "request_permission":
        if a["kind"] as? String == "screen" {
            CGRequestScreenCaptureAccess()
        } else {
            _ = AXIsProcessTrustedWithOptions(["AXTrustedCheckOptionPrompt": true] as CFDictionary)
        }
        return [:]
    case "speak":
        let wav = try await speaker.wav(a["text"] as? String ?? "", voice: a["voice"] as? String)
        return ["wav": wav.base64EncodedString()]
    case "observe": return try await desktop.observe(a)
    case "ready": try await desktop.ready(a); return [:]
    case "menu": try await desktop.menu(a); return [:]
    case "click": try await desktop.click(a); return [:]
    case "scroll": try await desktop.scroll(a); return [:]
    case "point": return try await desktop.pointed()
    case "type": try await desktop.type(a["text"] as? String ?? "", app: a["app"] as? String ?? "", send: a["send"] as? Bool ?? true); return [:]
    case "keys": try await desktop.keys(a["keys"] as? String ?? "", app: a["app"] as? String ?? "", send: a["send"] as? Bool ?? true); return [:]
    case "open_app": try await desktop.openApp(a["name"] as? String ?? ""); return [:]
    case "window":
        let note = try await desktop.window(a["action"] as? String ?? "", app: a["app"] as? String ?? "")
        return note.map { ["note": $0] } ?? [:]
    default: throw HelperError("Unknown command \(cmd)")
    }
}

/// Commands that must not wait for the main actor, or that are too slow for it.
func handleAside(_ cmd: String, _ a: [String: Any]) async throws -> [String: Any] {
    if cmd == "apps" { return appList.reply() }
    if cmd == "voices" {
        return ["voices": Speaker.voices().map { ["id": $0.identifier, "label": "\($0.name) (\($0.language))"] }]
    }
    guard let pcm = Data(base64Encoded: a["pcm"] as? String ?? "") else { throw HelperError("Bad audio.") }
    return ["text": try await transcriber.transcribe(pcm)]
}

func answer(_ id: Int, _ work: () async throws -> [String: Any]) async {
    do {
        var reply = try await work()
        reply["id"] = id
        reply["ok"] = true
        send(reply)
    } catch {
        send(["id": id, "ok": false, "error": error.localizedDescription])
    }
}

/// `--selftest` checks the rules that need no screen.
func selftest() {
    let apps = ["Google Chrome", "Google Chrome Canary", "Chrome Remote Desktop", "Xcode", "Visual Studio Code", "Notes"]
    func best(_ name: String) -> [String] { Desktop.best(name, apps) { [$0] } }
    precondition(best("chrome") == ["Google Chrome"])
    precondition(best("Code") == ["Visual Studio Code"])
    precondition(best("notes.app") == ["Notes"])
    precondition(best("google") == ["Google Chrome", "Google Chrome Canary"])
    precondition(best("nothing").isEmpty && best(" ").isEmpty)

    precondition(Desktop.menuName("Export…") == Desktop.menuName("export..."))
    func terminal(_ path: String...) -> Bool { Desktop.allowedTerminalMenu(path, app: "Terminal") }
    precondition(terminal("Shell", "New Tab") && terminal("Shell", "New Window", "Basic") && terminal("Window", "Minimize"))
    precondition(terminal("View", "Show Tab Bar") && terminal("Edit", "Copy") && terminal("Terminal", "Quit Terminal"))
    precondition(!terminal("Edit", "Paste") && !terminal("Edit", "Paste Selection") && !terminal("Shell", "New Command…"))
    precondition(!terminal("Terminal", "Services", "Open") && !terminal("Apple", "Recent Items", "x.command"))
    precondition(!terminal("Shell", "New Window", "New Window with Same Command") && !terminal("Scripts", "Quit"))

    precondition(Snapshot.shortURL("vscode-file://a") == nil)
    let long = "https://example.com/a?q=" + String(repeating: "x", count: 300)
    precondition(Snapshot.shortURL(long) == "https://example.com/a")
    print("selftest ok")
}

if CommandLine.arguments.contains("--selftest") {
    selftest()
    exit(0)
}

let app = NSApplication.shared
app.setActivationPolicy(.prohibited)
let desktop = MainActor.assumeIsolated { Desktop() }
let speaker = MainActor.assumeIsolated { Speaker() }

// Esc twice stops the agent, also while another app is in front.
var lastEsc = Date.distantPast
NSEvent.addGlobalMonitorForEvents(matching: .keyDown) { event in
    guard event.keyCode == 53, event.cgEvent?.getIntegerValueField(.eventSourceUserData) != syntheticTag else { return }
    if Date().timeIntervalSince(lastEsc) < 0.45 {
        lastEsc = .distantPast
        send(["event": "stop"])
    } else {
        lastEsc = Date()
    }
}

Task.detached(priority: .userInitiated) { await transcriber.load() }
Task { @MainActor in _ = try? await speaker.wav("Ready.", voice: nil) }  // The first sentence is slow, so render it now.

Thread.detachNewThread {
    while let line = readLine() {
        guard let msg = (try? JSONSerialization.jsonObject(with: Data(line.utf8))) as? [String: Any],
            let id = msg["id"] as? Int, let cmd = msg["cmd"] as? String
        else { continue }
        if ["transcribe", "voices", "apps"].contains(cmd) {
            Task.detached(priority: .userInitiated) { await answer(id) { try await handleAside(cmd, msg) } }
        } else {
            Task { @MainActor in await answer(id) { try await handle(cmd, msg) } }
        }
    }
    exit(0)  // The app closed our input, so it is gone.
}

app.run()
