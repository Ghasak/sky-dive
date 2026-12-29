import AppKit

/// One app that open_app can pick.
struct Choice {
    let names: [String]
    let url: URL?
    var running: NSRunningApplication? = nil
}

/// The running and installed apps, kept ready in memory, so an answer never waits.
final class AppList: @unchecked Sendable {
    private let lock = NSLock()
    private var installed: [Choice] = []
    private var running: [String] = []
    private var front = ""
    // Both only on `queue`.
    private var watchers: [DispatchSourceFileSystemObject] = []
    private var rescanDue = false
    private let queue = DispatchQueue(label: "sky-dive.apps", qos: .userInitiated)

    static let ownName = "sky-dive"

    init() { queue.async { self.scan() } }

    func reply() -> [String: Any] {
        lock.withLock { ["front": front, "running": running, "installed": installed.map { $0.names[0] }] }
    }

    func update(front: String, running: [String]) {
        lock.withLock { (self.front, self.running) = (front, running) }
    }

    /// Waits for a scan that is under way, so do not call it on the main actor.
    func installedApps() -> [Choice] { queue.sync { lock.withLock { installed } } }

    private func scan() {
        let files = FileManager.default
        let own = NSRunningApplication(processIdentifier: getppid())?.bundleIdentifier
        var apps: [String: Choice] = [:]
        var folders: [URL] = []
        func look(_ folder: URL, deeper: Bool) {
            // Not .skipsHiddenFiles: Safari is a hidden link.
            guard let items = try? files.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil) else { return }
            folders.append(folder)
            for url in items where !url.lastPathComponent.hasPrefix(".") {
                guard url.pathExtension == "app" else {
                    if deeper, url.hasDirectoryPath { look(url, deeper: false) }
                    continue
                }
                let file = url.deletingPathExtension().lastPathComponent
                var shown = files.displayName(atPath: url.path)
                if shown.hasSuffix(".app") { shown.removeLast(4) }
                let info = NSDictionary(contentsOf: url.appendingPathComponent("Contents/Info.plist"))
                if file == AppList.ownName || file.hasSuffix(" Helper") || info?["LSBackgroundOnly"] as? Bool == true { continue }
                if let own, info?["CFBundleIdentifier"] as? String == own { continue }
                if apps[shown] == nil { apps[shown] = Choice(names: shown == file ? [shown] : [shown, file], url: url) }
            }
        }
        // shortcut: a ~/Applications folder made later is only seen after a restart.
        for root in ["/Applications", "/System/Applications", NSHomeDirectory() + "/Applications"] {
            look(URL(fileURLWithPath: root), deeper: true)
        }
        let sorted = apps.values.sorted { $0.names[0].localizedCaseInsensitiveCompare($1.names[0]) == .orderedAscending }
        lock.withLock { installed = sorted }
        watch(folders)
    }

    private func watch(_ folders: [URL]) {
        watchers.forEach { $0.cancel() }
        watchers = folders.compactMap { folder in
            let file = open(folder.path, O_EVTONLY)
            guard file >= 0 else { return nil }
            let source = DispatchSource.makeFileSystemObjectSource(
                fileDescriptor: file, eventMask: [.write, .rename, .delete], queue: queue)
            source.setEventHandler { [weak self] in self?.scanSoon() }
            source.setCancelHandler { close(file) }
            source.resume()
            return source
        }
    }

    /// An installer changes a folder many times in a row.
    private func scanSoon() {
        guard !rescanDue else { return }
        rescanDue = true
        queue.asyncAfter(deadline: .now() + 1) {
            self.rescanDue = false
            self.scan()
        }
    }
}

let appList = AppList()
