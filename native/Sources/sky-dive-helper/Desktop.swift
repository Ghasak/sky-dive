import AppKit
import ApplicationServices

/// Marks our own key events, so the Esc-Esc stop listener ignores them.
let syntheticTag: Int64 = 0x534B59

/// Reads and controls the Mac. A look covers one display: the one with the front window of the app.
@MainActor
final class Desktop {
    /// The Electron app that started us. Its windows are never captured or typed into.
    private let ownPid = getppid()
    private var target: NSRunningApplication?
    private var controls: [Control] = []
    /// The display of the last look: x and y from the brain are pixels of its picture.
    private var shown = CGMainDisplayID()
    /// Process ids, the most recently used first.
    private var recent: [pid_t] = []
    private let camera = Camera(hiding: getppid())
    private let source: CGEventSource? = {
        let s = CGEventSource(stateID: .hidSystemState)
        s?.userData = syntheticTag
        return s
    }()

    // Typing into a terminal would skip the approval that shell commands need.
    private static let terminals: Set<String> = [
        "com.apple.Terminal", "com.googlecode.iterm2", "com.mitchellh.ghostty", "dev.warp.Warp-Stable",
        "net.kovidgoyal.kitty", "org.alacritty", "com.github.wez.wezterm", "co.zeit.hyper",
    ]
    // Window, tab, view and system shortcuts only: none of them can put text into a shell or run it.
    private static let terminalCommandKeys = codes("w q m h n t ` c f = - 0 1 2 3 4 5 6 7 8 9")
    private static let terminalShiftCommandKeys = codes("w [ ] = 3")
    private static let terminalControlKeys = codes("left right up down")
    private static let terminalBlocked = """
        A terminal is in front, so typing and most keys are blocked there. Allowed: cmd+w, cmd+shift+w, cmd+q, cmd+m, \
        cmd+h, cmd+n, cmd+t, cmd+`, cmd+1 to 9, cmd+0, cmd+c, cmd+f, cmd+plus, cmd+minus, cmd+shift+[, cmd+shift+], \
        cmd+shift+3, cmd+ctrl+q, ctrl with an arrow, and the sound, music and brightness keys. \
        The window tool can close or arrange it. To run a command use run_shell, which asks the user first.
        """

    init() {
        // Every Accessibility call in this process, so a hung app cannot hold us for the 6 s default.
        AXUIElementSetMessagingTimeout(AXUIElementCreateSystemWide(), 1)
        // At launch our own app can be in front; the menu bar then still belongs to the user's app.
        // Windows are listed front to back, which is the best guess at the order of use before we saw any.
        let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID)
        recent = (windows as? [[String: Any]] ?? [])
            .filter { $0[kCGWindowLayer as String] as? Int == 0 }
            .compactMap { $0[kCGWindowOwnerPID as String] as? pid_t }
        noteFrontmost(NSWorkspace.shared.menuBarOwningApplication)
        noteFrontmost(NSWorkspace.shared.frontmostApplication)
        refreshApps()
        Task { [camera] in await camera.prepare() }
        for name in [
            NSWorkspace.didActivateApplicationNotification, NSWorkspace.didLaunchApplicationNotification,
            NSWorkspace.didTerminateApplicationNotification,
        ] {
            NSWorkspace.shared.notificationCenter.addObserver(forName: name, object: nil, queue: .main) { note in
                let app = note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication
                MainActor.assumeIsolated {
                    if note.name == NSWorkspace.didActivateApplicationNotification { self.noteFrontmost(app) }
                    self.refreshApps()
                }
            }
        }
        NotificationCenter.default.addObserver(
            forName: NSApplication.didChangeScreenParametersNotification, object: nil, queue: .main
        ) { _ in Task { await self.camera.forget() } }
    }

    private func noteFrontmost(_ app: NSRunningApplication?) {
        guard let app, app.processIdentifier != ownPid else { return }
        target = app
        recent.removeAll { $0 == app.processIdentifier }
        recent.insert(app.processIdentifier, at: 0)
    }

    private func refreshApps() {
        func age(_ app: NSRunningApplication) -> Int { recent.firstIndex(of: app.processIdentifier) ?? recent.count }
        // By name too, for a second copy of us that did not start this helper.
        let running = regularApps.sorted { age($0) < age($1) }.compactMap(\.localizedName).filter { $0 != AppList.ownName }
        appList.update(front: target?.localizedName ?? "", running: running)
    }

    // MARK: Seeing

    /// Where the front window of the app is. Blocks: call it on the Accessibility queue.
    nonisolated private static func frontFrame(_ pid: pid_t?) -> CGRect? {
        guard let pid else { return nil }
        let app = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(app, 0.3)  // a hung app must not hold the look
        guard let window = Snapshot.frontWindow(app), let position = axValue(window, kAXPositionAttribute),
            let size = axValue(window, kAXSizeAttribute)
        else { return nil }
        return axFrame(position, size)
    }

    /// The display with most of the app's front window, else the main one. Blocks: call it on the Accessibility queue.
    nonisolated private static func display(of pid: pid_t?) -> CGDirectDisplayID {
        let main = CGMainDisplayID()
        guard let frame = frontFrame(pid) else { return main }
        func shared(_ id: CGDirectDisplayID) -> CGFloat {
            let part = CGDisplayBounds(id).intersection(frame)
            return part.width * part.height
        }
        var ids = [CGDirectDisplayID](repeating: 0, count: 16)
        var count: UInt32 = 0
        CGGetDisplaysWithRect(frame, 16, &ids, &count)
        return ids.prefix(Int(count)).max { shared($0) < shared($1) } ?? main
    }

    /// In global coordinates with y down, as Accessibility has them. A display that is gone counts as the main one.
    nonisolated private static func bounds(_ display: CGDirectDisplayID) -> CGRect {
        // A missing display has an empty rectangle; CGDisplayIsActive answers -1 for it, which reads as yes.
        let rect = CGDisplayBounds(display)
        return rect.isEmpty ? CGDisplayBounds(CGMainDisplayID()) : rect
    }

    /// Picture pixels per point.
    nonisolated private static func imageScale(_ screen: CGRect) -> CGFloat { min(1, CGFloat(agentWidth) / screen.width) }

    nonisolated static let agentWidth = 1536
    /// With fewer useful controls than this, "auto" adds the picture.
    private static let enoughControls = 8

    private func read(
        _ app: NSRunningApplication?, on display: CGDirectDisplayID? = nil, budget: TimeInterval = 0.4
    ) async -> Snapshot {
        guard AXIsProcessTrusted(), let app else { return Snapshot() }
        let pid = app.processIdentifier
        let name = app.localizedName ?? ""
        let found = try? await onAXQueue {
            let screen = Self.bounds(display ?? Self.display(of: pid))
            return Snapshot.read(pid: pid, name: name, screen: screen, scale: Self.imageScale(screen), budget: budget)
        }
        return found ?? Snapshot()
    }

    /// A numbered list of controls, and a screenshot when asked for. All positions use screenshot pixels.
    func observe(_ a: [String: Any]) async throws -> [String: Any] {
        let mode = a["image"] as? String ?? "always"
        let app = target
        let pid = app?.processIdentifier
        // The picture and the list must show the same display, so it is chosen before both start.
        let display = (try? await onAXQueue { Self.display(of: pid) }) ?? CGMainDisplayID()
        let screen = Self.bounds(display)
        let width = Int(screen.width * Self.imageScale(screen))
        let height = Int(screen.height * Self.imageScale(screen))
        let camera = camera
        async let early: String? = mode == "always"
            ? camera.shot(of: display, width: width, height: height, quality: 0.7) : nil
        // At start our own window may not have existed yet, so try again for a later picture.
        if mode != "always" { Task { await camera.prepare() } }
        let seen = await read(app, on: display)
        controls = seen.controls
        var image = try await early
        // The list is still of use when the picture cannot be taken.
        // The list never has the text of a terminal, so there only the picture shows what is written.
        let terminal = seen.lines.firstIndex { $0.contains(" \"Terminal") && $0.contains(" focused") }
        if mode == "auto", seen.useful < Self.enoughControls || terminal != nil {
            image = try? await camera.shot(of: display, width: width, height: height, quality: 0.7)
        }
        // The whole display is made smaller, and then the letters of a terminal are hard to read.
        var zoom: String?
        if image != nil, let terminal {
            let field = seen.controls[terminal].frame
            let area = CGSize(width: min(1280, screen.width), height: min(260, screen.height))
            let x = min(max(field.midX - area.width / 2, screen.minX), screen.maxX - area.width) - screen.minX
            let y = min(max(field.midY - area.height * 0.7, screen.minY), screen.maxY - area.height) - screen.minY
            zoom = try? await camera.shot(
                of: display, width: Int(area.width), height: Int(area.height), quality: 0.8,
                area: CGRect(origin: CGPoint(x: x, y: y), size: area))
        }
        shown = display
        var reply: [String: Any] = [
            "app": app?.localizedName ?? "none",
            "title": seen.title,
            "elements": seen.lines,
            "print": seen.print,
            "width": width, "height": height,
        ]
        reply["url"] = seen.url
        reply["image"] = image
        reply["zoom"] = zoom
        return reply
    }

    /// What the mouse pointer is on, with a picture of the area around it in full size.
    func pointed() async throws -> [String: Any] {
        guard let spot = CGEvent(source: nil)?.location else { throw HelperError("The mouse pointer was not found.") }
        var display = CGMainDisplayID()
        var count: UInt32 = 0
        CGGetDisplaysWithPoint(spot, 1, &display, &count)
        let screen = Self.bounds(display)
        let size = CGSize(width: min(900, screen.width), height: min(560, screen.height))
        let x = min(max(spot.x - size.width / 2, screen.minX), screen.maxX - size.width) - screen.minX
        let y = min(max(spot.y - size.height / 2, screen.minY), screen.maxY - size.height) - screen.minY
        let own = ownPid
        async let what = try? await onAXQueue { Self.name(at: spot, except: own) }
        let image = try await camera.shot(
            of: display, width: Int(size.width), height: Int(size.height), quality: 0.8,
            area: CGRect(origin: CGPoint(x: x, y: y), size: size))
        return ["image": image, "what": (await what ?? nil) ?? ""]
    }

    /// The control at a place, or the nearest one around it that has a name, and its app. Blocks.
    nonisolated private static func name(at spot: CGPoint, except own: pid_t) -> String? {
        let system = AXUIElementCreateSystemWide()
        AXUIElementSetMessagingTimeout(system, 0.4)
        var hit: AXUIElement?
        guard AXUIElementCopyElementAtPosition(system, Float(spot.x), Float(spot.y), &hit) == .success, var element = hit else { return nil }
        var pid: pid_t = 0
        guard AXUIElementGetPid(element, &pid) == .success, pid != own else { return nil }
        let app = NSRunningApplication(processIdentifier: pid)?.localizedName ?? "an app"
        for _ in 0..<4 {
            let role = (axValue(element, kAXRoleAttribute) as? String ?? "").replacingOccurrences(of: "AX", with: "")
            let secret = axValue(element, kAXSubroleAttribute) as? String == "AXSecureTextField"
            let names = [kAXTitleAttribute, kAXDescriptionAttribute] + (secret ? [] : [kAXValueAttribute]) + [kAXHelpAttribute]
            for name in names {
                if let text = axValue(element, name) as? String, !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    return "\(role) \"\(text.replacingOccurrences(of: "\n", with: " ").prefix(200))\" in \(app)"
                }
            }
            guard let parent = axValue(element, kAXParentAttribute) else { break }
            element = parent as! AXUIElement
        }
        return "a place without a name in \(app)"
    }

    /// Returns when the window of the app stopped changing, or after the limit.
    func ready(_ a: [String: Any]) async throws {
        let limit = max(0, min(20_000, (a["ms"] as? NSNumber)?.intValue ?? 1000))
        let name = a["app"] as? String ?? ""
        let end = ContinuousClock.now + .milliseconds(limit)
        var last: String?
        while true {
            // Also before the first look: the app needs a moment to react to what was just done.
            try await Task.sleep(for: .milliseconds(40))
            let left = (end - ContinuousClock.now) / .seconds(1)
            if left <= 0 { return }
            let app = name.isEmpty ? target : try? application(name)
            let seen = await read(app, budget: min(0.4, max(0.05, left)))
            if seen.hasWindow, seen.print == last { return }
            last = seen.hasWindow ? seen.print : nil
        }
    }

    // MARK: Acting

    private func requireControl() throws {
        guard AXIsProcessTrusted() else { throw HelperError("Accessibility permission is missing.") }
    }

    /// A non-activating panel can hold the keyboard while another app stays in front.
    private func panelHasKeyboard() -> Bool {
        var focused: CFTypeRef?
        var pid: pid_t = 0
        guard AXUIElementCopyAttributeValue(AXUIElementCreateSystemWide(), kAXFocusedApplicationAttribute as CFString, &focused)
            == .success, AXUIElementGetPid(focused as! AXUIElement, &pid) == .success
        else { return false }
        return pid == ownPid
    }

    /// Activates the app and gives it the keyboard. False when that did not work.
    private func bringToFront(_ app: NSRunningApplication) async throws -> Bool {
        func inFront() -> Bool {
            NSWorkspace.shared.frontmostApplication?.processIdentifier == app.processIdentifier && !panelHasKeyboard()
        }
        if inFront() { return true }
        app.activate()
        let element = AXUIElementCreateApplication(app.processIdentifier)
        AXUIElementSetAttributeValue(element, kAXFrontmostAttribute as CFString, kCFBooleanTrue)
        if let window = axValue(element, kAXMainWindowAttribute) {
            AXUIElementSetAttributeValue(window as! AXUIElement, kAXFocusedAttribute as CFString, kCFBooleanTrue)
        }
        for _ in 0..<20 where !inFront() { try await Task.sleep(for: .milliseconds(25)) }
        return inFront()
    }

    /// Keys must reach the user's app, not sky-dive. Only harmless ones may reach a terminal.
    /// With a name they reach that app, also when the user brought another one to the front meanwhile.
    private func focusTarget(_ name: String, harmless: Bool = false) async throws {
        try requireControl()
        if !name.isEmpty, name != target?.localizedName, let app = try? application(name) { target = app }
        guard let target else { throw HelperError("No app is in front. Use open_app first.") }
        guard try await bringToFront(target) else {
            throw HelperError("Could not give the keyboard to \(target.localizedName ?? "the app"). Click in it first.")
        }
        if !harmless, Self.terminals.contains(target.bundleIdentifier ?? "") { throw HelperError(Self.terminalBlocked) }
    }

    /// The prompt of a terminal inside another app, like Orca or VS Code. Return there runs a command or sends a message.
    private func inTerminalPrompt() async -> Bool {
        guard let pid = target?.processIdentifier else { return false }
        let found = try? await onAXQueue {
            let app = AXUIElementCreateApplication(pid)
            AXUIElementSetMessagingTimeout(app, 0.3)
            guard let field = axValue(app, kAXFocusedUIElementAttribute) else { return false }
            return [kAXTitleAttribute, kAXDescriptionAttribute].contains {
                (axValue(field as! AXUIElement, $0) as? String)?.hasPrefix("Terminal") == true
            }
        }
        return found ?? false
    }

    private func point(_ a: [String: Any]) throws -> CGPoint {
        if let n = (a["element"] as? NSNumber)?.intValue {
            guard n >= 1, n <= controls.count else { throw HelperError("There is no element \(n). Look at the screen again.") }
            return CGPoint(x: controls[n - 1].frame.midX, y: controls[n - 1].frame.midY)
        }
        guard let x = (a["x"] as? NSNumber)?.doubleValue, let y = (a["y"] as? NSNumber)?.doubleValue else {
            throw HelperError("Give an element number, or x and y.")
        }
        let screen = Self.bounds(shown)
        let scale = Self.imageScale(screen)
        let p = CGPoint(x: screen.minX + x / scale, y: screen.minY + y / scale)
        guard screen.contains(p) else { throw HelperError("(\(Int(x)),\(Int(y))) is outside the screen.") }
        return p
    }

    /// Clicks without the mouse, through Accessibility. False when the control cannot do that.
    nonisolated private static func pressed(_ control: Control) -> Bool {
        let el = control.element
        // A press that opens a menu or a dialog can hold the reply until the limit, so keep the limit short.
        AXUIElementSetMessagingTimeout(el, 0.25)
        if control.input {
            return AXUIElementSetAttributeValue(el, kAXFocusedAttribute as CFString, kCFBooleanTrue) == .success
                && axValue(el, kAXFocusedAttribute) as? Bool == true
        }
        var names: CFArray?
        guard AXUIElementCopyActionNames(el, &names) == .success, (names as? [String])?.contains(kAXPressAction) == true
        else { return false }
        let menu = axValue(el, kAXRoleAttribute) as? String == "AXMenuItem" ? axValue(el, kAXParentAttribute) : nil
        let owner = menu.flatMap { axValue($0 as! AXUIElement, kAXParentAttribute) }
        let result = AXUIElementPerformAction(el, kAXPressAction as CFString)
        guard result == .success || result == .cannotComplete else { return false }
        // A chosen item blinks before the menu closes and the choice shows, so wait until the menu is gone.
        if let menu, let owner, axChildren(el).isEmpty {
            for _ in 0..<40 where axChildren(owner as! AXUIElement).contains(where: { CFEqual($0, menu) }) { usleep(25_000) }
        }
        return true
    }

    func click(_ a: [String: Any]) async throws {
        try requireControl()
        let right = a["button"] as? String == "right"
        let count = max(1, min(3, (a["count"] as? NSNumber)?.intValue ?? 1))
        if !right, count == 1, let n = (a["element"] as? NSNumber)?.intValue, controls.indices.contains(n - 1) {
            let control = controls[n - 1]
            if try await onAXQueue({ Self.pressed(control) }) { return }
        }
        let p = try point(a)
        post(.mouseMoved, p, .left)
        try await Task.sleep(for: .milliseconds(15))
        for i in 1...count {
            post(right ? .rightMouseDown : .leftMouseDown, p, right ? .right : .left, i)
            post(right ? .rightMouseUp : .leftMouseUp, p, right ? .right : .left, i)
            try await Task.sleep(for: .milliseconds(30))
        }
    }

    private func post(_ type: CGEventType, _ p: CGPoint, _ button: CGMouseButton, _ clicks: Int = 1) {
        let e = CGEvent(mouseEventSource: source, mouseType: type, mouseCursorPosition: p, mouseButton: button)
        e?.setIntegerValueField(.mouseEventClickState, value: Int64(clicks))
        e?.post(tap: .cghidEventTap)
    }

    func scroll(_ a: [String: Any]) async throws {
        try requireControl()
        if a["x"] != nil || a["element"] != nil {
            post(.mouseMoved, try point(a), .left)
        } else {
            // macOS scrolls what is under the pointer, which can be another app on another display.
            let pid = target?.processIdentifier
            let frame = try await onAXQueue { Self.frontFrame(pid) }
            if let frame, let pointer = CGEvent(source: nil)?.location, !frame.contains(pointer) {
                post(.mouseMoved, CGPoint(x: frame.midX, y: frame.midY), .left)
                try await Task.sleep(for: .milliseconds(15))
            }
        }
        let lines = Int32(max(1, min(50, (a["amount"] as? NSNumber)?.intValue ?? 8)))
        let up = a["direction"] as? String == "up"
        CGEvent(scrollWheelEvent2Source: source, units: .line, wheelCount: 1, wheel1: up ? lines : -lines, wheel2: 0, wheel3: 0)?
            .post(tap: .cghidEventTap)
    }

    func type(_ text: String, app: String = "", send: Bool = true) async throws {
        try await focusTarget(app)
        // In a terminal prompt each line break would send the text.
        let oneLine = !send && text.contains("\n") ? await inTerminalPrompt() : false
        let text = oneLine ? text.split(whereSeparator: \.isNewline).joined(separator: " ") : text
        for (i, line) in text.components(separatedBy: "\n").enumerated() {
            if i > 0 { press(36, []) }
            // One character per key press: some apps, like Calculator, ignore longer strings.
            for character in line {
                let units = Array(character.utf16)
                for down in [true, false] {
                    let e = CGEvent(
                        keyboardEventSource: source, virtualKey: Self.keyCodes[character.lowercased()] ?? 0, keyDown: down)
                    e?.flags = []
                    e?.keyboardSetUnicodeString(stringLength: units.count, unicodeString: units)
                    e?.post(tap: .cghidEventTap)
                }
                try await Task.sleep(for: .milliseconds(3))
            }
        }
    }

    // shortcut: US/JIS letter positions, use UCKeyTranslate when another keyboard layout is needed.
    private static let keyCodes: [String: CGKeyCode] = [
        "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9, "b": 11, "q": 12, "w": 13,
        "e": 14, "r": 15, "y": 16, "t": 17, "1": 18, "2": 19, "3": 20, "4": 21, "6": 22, "5": 23, "=": 24, "9": 25,
        "7": 26, "-": 27, "8": 28, "0": 29, "]": 30, "o": 31, "u": 32, "[": 33, "i": 34, "p": 35, "return": 36,
        "enter": 36, "l": 37, "j": 38, "'": 39, "k": 40, ";": 41, "\\": 42, ",": 43, "/": 44, "n": 45, "m": 46,
        ".": 47, "tab": 48, "space": 49, "`": 50, "delete": 51, "backspace": 51, "escape": 53, "esc": 53,
        "home": 115, "pageup": 116, "forwarddelete": 117, "end": 119, "pagedown": 121, "left": 123, "right": 124,
        "down": 125, "up": 126, "f1": 122, "f2": 120, "f3": 99, "f4": 118, "f5": 96, "f6": 97, "f11": 103, "f12": 111,
        "plus": 24, "minus": 27,
    ]
    private static let modifiers: [String: CGEventFlags] = [
        "cmd": .maskCommand, "command": .maskCommand, "shift": .maskShift, "alt": .maskAlternate,
        "option": .maskAlternate, "opt": .maskAlternate, "ctrl": .maskControl, "control": .maskControl,
    ]

    private static func codes(_ names: String) -> Set<CGKeyCode> {
        Set(names.split(separator: " ").map { keyCodes[String($0)]! })
    }

    static func allowedInTerminal(_ code: CGKeyCode, _ flags: CGEventFlags) -> Bool {
        (flags == .maskCommand && terminalCommandKeys.contains(code))
            || (flags == [.maskCommand, .maskShift] && terminalShiftCommandKeys.contains(code))
            || (flags == .maskControl && terminalControlKeys.contains(code))
            || (flags == [.maskCommand, .maskControl] && code == keyCodes["q"])
            || (flags.isEmpty && code == keyCodes["f11"])  // show desktop
    }

    static func parse(_ combo: String) throws -> (code: CGKeyCode, flags: CGEventFlags) {
        var flags: CGEventFlags = []
        var code: CGKeyCode?
        for part in combo.lowercased().split(separator: "+").map({ $0.trimmingCharacters(in: .whitespaces) }) {
            if let m = Self.modifiers[part] { flags.insert(m) }
            else if let k = Self.keyCodes[part] { code = k }
            else { throw HelperError("Unknown key \"\(part)\".") }
        }
        guard let code else { throw HelperError("No key in \"\(combo)\".") }
        return (code, flags)
    }

    // NX_KEYTYPE_* codes. These keys type nothing and need no focus, so a terminal in front does not matter.
    private static let mediaKeys: [String: Int] = [
        "volumeup": 0, "volumedown": 1, "brightnessup": 2, "brightnessdown": 3,
        "mute": 7, "playpause": 16, "nexttrack": 17, "previoustrack": 18,
    ]

    private func pressMedia(_ key: Int) throws {
        try requireControl()
        for state in [0xA, 0xB] {  // down, up
            NSEvent.otherEvent(
                with: .systemDefined, location: .zero, modifierFlags: NSEvent.ModifierFlags(rawValue: UInt(state << 8)),
                timestamp: 0, windowNumber: 0, context: nil, subtype: 8, data1: (key << 16) | (state << 8), data2: -1
            )?.cgEvent?.post(tap: .cghidEventTap)
        }
    }

    func keys(_ combo: String, app: String = "", send: Bool = true) async throws {
        if let media = Self.mediaKeys[combo.lowercased().trimmingCharacters(in: .whitespaces)] { return try pressMedia(media) }
        let (code, flags) = try Self.parse(combo)
        try await focusTarget(app, harmless: Self.allowedInTerminal(code, flags))
        if !send, code == 36, await inTerminalPrompt() {
            throw HelperError("Return was not pressed: the user did not ask to send or run this. Leave the text there and say that it is ready.")
        }
        press(code, flags)
    }

    private func press(_ code: CGKeyCode, _ flags: CGEventFlags) {
        for down in [true, false] {
            let e = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: down)
            // Arrow and F keys come with fn and keypad flags of their own, and the desktop shortcuts need them.
            e?.flags = flags.union(e?.flags.intersection([.maskSecondaryFn, .maskNumericPad]) ?? [])
            e?.post(tap: .cghidEventTap)
        }
    }

    // MARK: Menus

    nonisolated static func menuName(_ name: String) -> String {
        name.replacingOccurrences(of: "…", with: "").replacingOccurrences(of: "...", with: "")
            .trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    }

    /// In a terminal a menu gets the same rule as the keys: windows, tabs and views, nothing that pastes or runs text.
    nonisolated static func allowedTerminalMenu(_ path: [String], app: String) -> Bool {
        let names = path.map(menuName)
        let words = Set(names.flatMap { $0.split { !$0.isLetter }.map(String.init) })
        guard names.count >= 2,
            words.isDisjoint(with: ["paste", "run", "command", "commands", "services", "password", "send"])
        else { return false }
        switch names[0] {
        case "window", "view": return true
        case "shell", "file": return ["new window", "new tab", "close", "close window", "close tab"].contains(names[1])
        case "edit": return ["copy", "find"].contains(names[1])
        case menuName(app): return names[1].hasPrefix("quit") || names[1].hasPrefix("hide")
        default: return false
        }
    }

    /// Presses the last item of the path without opening any menu. Blocks, so call it on the Accessibility queue.
    nonisolated private static func pressMenu(_ pid: pid_t, _ path: [String]) throws {
        guard let bar = axValue(AXUIElementCreateApplication(pid), kAXMenuBarAttribute) else {
            throw HelperError("The app has no menu bar.")
        }
        func title(_ e: AXUIElement) -> String { axValue(e, kAXTitleAttribute) as? String ?? "" }
        // An item with a submenu has one child, the menu, which holds the items.
        func submenu(_ e: AXUIElement) -> [AXUIElement] { axChildren(e).first.map(axChildren) ?? [] }
        func list(_ items: [AXUIElement]) -> String { items.map(title).filter { !$0.isEmpty }.joined(separator: ", ") }

        var item = bar as! AXUIElement
        for (level, name) in path.enumerated() {
            let items = level == 0 ? axChildren(item) : submenu(item)
            // The first match, because a hidden variant without a question mark comes after it.
            guard let next = items.first(where: { menuName(title($0)) == menuName(name) }) else {
                let place = level == 0 ? "the menu bar" : path[..<level].joined(separator: " > ")
                throw HelperError("There is no \"\(name)\" in \(place). Available: \(list(items)).")
            }
            item = next
        }
        let shown = path.joined(separator: " > ")
        let below = submenu(item)
        if !below.isEmpty { throw HelperError("\(shown) is a submenu. Add one of: \(list(below)).") }
        if axValue(item, kAXEnabledAttribute) as? Bool == false { throw HelperError("\(shown) is disabled right now.") }
        AXUIElementSetMessagingTimeout(item, 0.5)
        let result = AXUIElementPerformAction(item, kAXPressAction as CFString)
        // A dialog that the item opens can hold the reply until the limit.
        guard result == .success || result == .cannotComplete else { throw HelperError("\(shown) could not be chosen.") }
    }

    func menu(_ a: [String: Any]) async throws {
        try requireControl()
        guard let path = a["path"] as? [String], path.count >= 2 else {
            throw HelperError("Give the menu path, for example File and then New Window.")
        }
        let app = try application(a["app"] as? String ?? "")
        if Self.terminals.contains(app.bundleIdentifier ?? ""),
            !Self.allowedTerminalMenu(path, app: app.localizedName ?? "") {
            throw HelperError("In a terminal only the Window and View menus, new and close window or tab, copy, find, hide and quit are allowed.")
        }
        // The app enables many items only while it is in front.
        _ = try await bringToFront(app)
        let pid = app.processIdentifier
        try await onAXQueue { try Self.pressMenu(pid, path) }
    }

    // MARK: Apps

    /// The items that fit a spoken name best: the whole name, then its end ("chrome"), then a word, then any part.
    nonisolated static func best<T>(_ spoken: String, _ items: [T], _ names: (T) -> [String]) -> [T] {
        func plain(_ s: String) -> String {
            let low = s.lowercased().trimmingCharacters(in: .whitespaces)
            return low.hasSuffix(".app") ? String(low.dropLast(4)) : low
        }
        let q = plain(spoken)
        if q.isEmpty { return [] }
        let tiers: [(String) -> Bool] = [
            { $0 == q }, { $0.hasSuffix(" \(q)") }, { " \($0) ".contains(" \(q) ") }, { $0.contains(q) },
        ]
        for fits in tiers {
            let hits = items.filter { names($0).contains { fits(plain($0)) } }
            if !hits.isEmpty { return hits }
        }
        return []
    }

    /// Running apps first, then the installed ones, each name once.
    private func choices() async -> [Choice] {
        let running = regularApps.map { app in
            Choice(
                names: [app.localizedName, app.bundleURL?.deletingPathExtension().lastPathComponent].compactMap { $0 },
                url: app.bundleURL, running: app)
        }
        var known: Set<String> = []
        return (running + (await Task.detached { appList.installedApps() }.value)).filter { app in
            let names = app.names.map { $0.lowercased() }
            defer { known.formUnion(names) }
            return known.isDisjoint(with: names)
        }
    }

    func openApp(_ name: String) async throws {
        let hits = Self.best(name, await choices(), \.names)
        // LaunchServices also knows apps outside the usual folders.
        if hits.isEmpty { return try await launch(name) }
        let pick = hits[0]
        if hits.count > 1 {
            let names = hits.prefix(10).compactMap(\.names.first).joined(separator: ", ")
            throw HelperError("More than one app matches \"\(name)\": \(names).")
        }
        // Without a window the app has to be opened again, so that it makes one.
        if let app = pick.running, AXIsProcessTrusted(),
            (axValue(AXUIElementCreateApplication(app.processIdentifier), kAXWindowsAttribute) as? [AXUIElement])?
                .contains(where: { axValue($0, kAXMinimizedAttribute) as? Bool != true }) == true {
            app.unhide()
            if try await bringToFront(app) {
                noteFrontmost(app)
                refreshApps()
                return
            }
        }
        guard let url = pick.url else { return try await launch(name) }
        noteFrontmost(try await NSWorkspace.shared.openApplication(at: url, configuration: NSWorkspace.OpenConfiguration()))
        refreshApps()
    }

    private func launch(_ name: String) async throws {
        let p = Process()
        p.executableURL = URL(fileURLWithPath: "/usr/bin/open")
        p.arguments = ["-a", name]
        p.standardError = FileHandle.nullDevice
        try p.run()
        while p.isRunning { try await Task.sleep(for: .milliseconds(15)) }
        guard p.terminationStatus == 0 else { throw HelperError("There is no app called \"\(name)\".") }
    }

    // MARK: Windows

    private var regularApps: [NSRunningApplication] {
        NSWorkspace.shared.runningApplications.filter { $0.activationPolicy == .regular && $0.processIdentifier != ownPid }
    }

    private var runningNames: String { "Running apps: \(regularApps.compactMap(\.localizedName).joined(separator: ", "))." }

    /// The running app with this name, or the app in front. Never sky-dive.
    private func application(_ name: String) throws -> NSRunningApplication {
        if name.isEmpty {
            guard let target, !target.isTerminated else { throw HelperError("No app is in front. Give the app name.") }
            return target
        }
        let hits = Self.best(name, regularApps) { [$0.localizedName ?? ""] }
        // Two copies of one app are not ambiguous.
        if let hit = hits.first, hits.allSatisfy({ $0.localizedName == hit.localizedName }) { return hit }
        throw HelperError("\(hits.isEmpty ? "\(name) is not running" : "More than one app matches \(name)"). \(runningNames)")
    }

    /// Where maximize and the halves put a window, in Accessibility coordinates (y down from the top of the first screen).
    /// NSScreen counts y up from the bottom of that screen, so its rectangles are flipped first.
    static func placement(_ action: String, _ window: CGRect, _ screens: [(frame: CGRect, visible: CGRect)]) -> CGRect? {
        guard let top = screens.first?.frame.maxY else { return nil }
        func flip(_ r: CGRect) -> CGRect { CGRect(x: r.minX, y: top - r.maxY, width: r.width, height: r.height) }
        func shared(_ r: CGRect) -> CGFloat {
            let part = flip(r).intersection(window)
            return part.width * part.height
        }
        var goal = flip(screens.max { shared($0.frame) < shared($1.frame) }!.visible)
        let half = (goal.width / 2).rounded()
        if action == "left_half" { goal.size.width = half }
        if action == "right_half" {
            goal.origin.x += half
            goal.size.width -= half
        }
        return goal
    }

    /// Goes through Accessibility, so the app need not come to the front.
    /// Returns a note when the window or app is still there afterwards.
    func window(_ action: String, app name: String) async throws -> String? {
        let app = try application(name)
        let who = app.localizedName ?? "The app"
        let question = "Look at the screen (open_app shows it). If it asks something, ask the user before you confirm."
        if action == "quit" {
            guard app.terminate() else { throw HelperError("\(who) did not accept the request to quit.") }
            for _ in 0..<20 where !app.isTerminated { try await Task.sleep(for: .milliseconds(50)) }
            return app.isTerminated ? nil : "\(who) is still running. \(question)"
        }
        try requireControl()
        let element = AXUIElementCreateApplication(app.processIdentifier)
        AXUIElementSetMessagingTimeout(element, 1)
        let found: CFTypeRef? = axValue(element, kAXFocusedWindowAttribute)
            ?? axValue(element, kAXMainWindowAttribute)
            ?? (axValue(element, kAXWindowsAttribute) as? [AXUIElement])?.first
        guard let found else { throw HelperError("\(who) has no window. \(runningNames)") }
        let window = found as! AXUIElement
        let fullScreen = axValue(window, "AXFullScreen") as? Bool == true
        if fullScreen, action != "close", action != "full_screen" {
            throw HelperError("\(who) is in full screen. Use the full_screen action first to leave it.")
        }
        func set(_ attribute: String, _ value: CFTypeRef) throws {
            guard AXUIElementSetAttributeValue(window, attribute as CFString, value) == .success else {
                throw HelperError("\(who) does not let its window do that.")
            }
        }
        switch action {
        case "close":
            guard let button = axValue(window, kAXCloseButtonAttribute) else {
                throw HelperError("That window of \(who) has no close button.")
            }
            // The result is not checked: a question can block the reply, so the window list is the proof.
            AXUIElementPerformAction(button as! AXUIElement, kAXPressAction as CFString)
            try await Task.sleep(for: .milliseconds(300))
            let left = axValue(element, kAXWindowsAttribute) as? [AXUIElement]
            if !app.isTerminated, left?.contains(where: { CFEqual($0, window) }) != false {
                return "The window is still open. \(question)"
            }
        case "minimize": try set(kAXMinimizedAttribute, kCFBooleanTrue)
        case "full_screen": try set("AXFullScreen", fullScreen ? kCFBooleanFalse : kCFBooleanTrue)
        case "maximize", "left_half", "right_half":
            if axValue(window, kAXMinimizedAttribute) as? Bool == true {
                try set(kAXMinimizedAttribute, kCFBooleanFalse)
                // The un-minimize animation overwrites a frame that is set while it runs.
                try await Task.sleep(for: .milliseconds(700))
            }
            guard let position = axValue(window, kAXPositionAttribute), let size = axValue(window, kAXSizeAttribute),
                let now = axFrame(position, size),
                let goal = Self.placement(action, now, NSScreen.screens.map { ($0.frame, $0.visibleFrame) })
            else { throw HelperError("Cannot tell where the window of \(who) is.") }
            var origin = goal.origin
            var extent = goal.size
            var sizable: DarwinBoolean = false
            AXUIElementIsAttributeSettable(window, kAXSizeAttribute as CFString, &sizable)
            if !sizable.boolValue {
                // A fixed-size window, like Calculator, can only move to its side.
                if action == "maximize" { throw HelperError("The window of \(who) has a fixed size.") }
                if action == "right_half" { origin.x = goal.maxX - now.width }
                try set(kAXPositionAttribute, AXValueCreate(.cgPoint, &origin)!)
                break
            }
            // Size, move, size: macOS limits a size by the screen the window is on at that moment.
            try set(kAXSizeAttribute, AXValueCreate(.cgSize, &extent)!)
            try set(kAXPositionAttribute, AXValueCreate(.cgPoint, &origin)!)
            try set(kAXSizeAttribute, AXValueCreate(.cgSize, &extent)!)
        default: throw HelperError("There is no window action \(action).")
        }
        return nil
    }
}
