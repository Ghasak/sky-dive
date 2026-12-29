import AppKit
import ApplicationServices
import ScreenCaptureKit

/// Takes screenshots on its own actor, so one runs while the controls are read and never waits for the main actor.
actor Camera {
    private let hidden: pid_t
    private var filters: [CGDirectDisplayID: SCContentFilter] = [:]

    init(hiding pid: pid_t) { hidden = pid }

    func forget() { filters = [:] }

    /// Listing the windows takes about 70 ms, so do it before a picture is wanted.
    func prepare() async {
        // Without the permission this would open the system's question.
        if CGPreflightScreenCaptureAccess() { _ = try? await makeFilter(CGMainDisplayID()) }
    }

    private func makeFilter(_ id: CGDirectDisplayID) async throws -> SCContentFilter {
        if let filter = filters[id] { return filter }
        let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false)
        let own = content.applications.filter { $0.processID == hidden }
        // One listing serves every display, so a window that moves to another one costs no time.
        var made: [CGDirectDisplayID: SCContentFilter] = [:]
        for display in content.displays {
            made[display.displayID] = SCContentFilter(display: display, excludingApplications: own, exceptingWindows: [])
        }
        // Only keep the filters once they really hide our own window.
        if !own.isEmpty { filters = made }
        guard let filter = made[id] ?? made[CGMainDisplayID()] else { throw HelperError("No display found.") }
        return filter
    }

    /// One display, or an area of it, as a base64 JPEG.
    func shot(of display: CGDirectDisplayID, width: Int, height: Int, quality: Double, area: CGRect? = nil) async throws -> String {
        guard CGPreflightScreenCaptureAccess() else { throw HelperError("Screen Recording permission is missing.") }
        do {
            let config = SCStreamConfiguration()
            config.width = width
            config.height = height
            config.showsCursor = true
            if let area { config.sourceRect = area }
            let filter = try await makeFilter(display)
            let image = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: config)
            let rep = NSBitmapImageRep(cgImage: image)
            guard let jpeg = rep.representation(using: .jpeg, properties: [.compressionFactor: quality]) else {
                throw HelperError("Could not encode the screenshot.")
            }
            return jpeg.base64EncodedString()
        } catch {
            filters = [:]
            throw error
        }
    }
}

/// The one thread for blocking Accessibility calls, so the main actor stays free.
private let axQueue = DispatchQueue(label: "sky-dive.accessibility", qos: .userInitiated)

func onAXQueue<T>(_ work: @escaping () throws -> T) async throws -> T {
    try await withCheckedThrowingContinuation { c in axQueue.async { c.resume(with: Result(catching: work)) } }
}

func axValue(_ element: AXUIElement, _ name: String) -> CFTypeRef? {
    var value: CFTypeRef?
    return AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success ? value : nil
}

func axChildren(_ element: AXUIElement) -> [AXUIElement] { axValue(element, kAXChildrenAttribute) as? [AXUIElement] ?? [] }

func axFrame(_ pos: AnyObject, _ size: AnyObject) -> CGRect? {
    guard CFGetTypeID(pos) == AXValueGetTypeID(), CFGetTypeID(size) == AXValueGetTypeID() else { return nil }
    var p = CGPoint.zero
    var s = CGSize.zero
    guard AXValueGetValue(pos as! AXValue, .cgPoint, &p), AXValueGetValue(size as! AXValue, .cgSize, &s) else { return nil }
    return CGRect(origin: p, size: s)
}

/// A listed control: what a click needs.
struct Control {
    let element: AXUIElement
    let frame: CGRect
    /// A text field that a click only has to focus.
    let input: Bool
}

/// What the Accessibility tree of one app shows right now.
struct Snapshot {
    var title = ""
    var url: String?
    var lines: [String] = []
    var controls: [Control] = []
    var useful = 0
    var print = ""
    var hasWindow = false

    private static let controlRoles: Set<String> = [
        "AXButton", "AXTextField", "AXTextArea", "AXLink", "AXCheckBox", "AXRadioButton", "AXPopUpButton",
        "AXMenuButton", "AXComboBox", "AXSlider", "AXMenuItem", "AXDisclosureTriangle", "AXRow", "AXCell",
    ]
    private static let inputRoles: Set<String> = ["AXTextField", "AXTextArea", "AXComboBox"]
    private static let valueRoles: Set<String> = inputRoles.union(["AXPopUpButton", "AXMenuButton", "AXSlider"])
    // The window tool closes and sizes windows.
    private static let windowButtons: Set<String> = ["AXCloseButton", "AXMinimizeButton", "AXZoomButton", "AXFullScreenButton"]
    private static let maxElements = 120
    private static let maxTexts = 15

    private struct Found {
        let element: AXUIElement
        let frame: CGRect
        let role: String
        var label: String
        var marks = ""
        /// Uncut value, only for the print.
        var state = ""
        var input = false
        var borrows = false
        let parent: Int?
        let overlay: Bool
        let inList: Bool

        var tier: Int {
            if overlay { return 0 }
            if role == "Row" { return 2 }
            if role == "Cell" || (inList && Snapshot.inputRoles.contains("AX" + role)) { return 3 }
            if role == "StaticText" { return 5 }
            return label.isEmpty && !input ? 4 : 1
        }
    }

    private struct Node {
        var element: AXUIElement
        var clip: CGRect
        var host: Int?
        var overlay = false
        var inList = false
        var heading = false
    }

    private static func clean(_ text: String, _ limit: Int = 70) -> String {
        let flat = text.split { $0.isNewline || $0 == "\t" }.joined(separator: " ")
        return String(flat.trimmingCharacters(in: .whitespaces).prefix(limit))
    }

    private static func first(_ values: [AnyObject?], _ limit: Int = 70) -> String {
        for value in values {
            if let text = value as? String, case let short = clean(text, limit), !short.isEmpty { return short }
        }
        return ""
    }

    static func shortURL(_ url: String) -> String? {
        guard url.hasPrefix("http") || url.hasPrefix("file:") else { return nil }
        return url.count <= 200 ? url : String(url.prefix { $0 != "?" }.prefix(200))
    }

    static func frontWindow(_ app: AXUIElement) -> AXUIElement? {
        // While our panel has the keyboard, the app may report a main window but no focused one.
        if let w = axValue(app, kAXFocusedWindowAttribute) ?? axValue(app, kAXMainWindowAttribute) { return (w as! AXUIElement) }
        return (axValue(app, kAXWindowsAttribute) as? [AXUIElement])?
            .first { axValue($0, kAXMinimizedAttribute) as? Bool != true }
    }

    /// Blocks while it reads. Call it on the Accessibility queue.
    static func read(pid: pid_t, name: String, screen: CGRect, scale: CGFloat, budget: TimeInterval) -> Snapshot {
        var out = Snapshot()
        let deadline = Date().addingTimeInterval(budget)
        let app = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(app, 0.3)
        // Chrome and Electron apps only build their control tree after this.
        AXUIElementSetAttributeValue(app, "AXManualAccessibility" as CFString, kCFBooleanTrue)

        // Menus, sheets and popovers are read first, so the time and element limits never cut them off.
        var urgent: [Node] = []
        var normal: [Node] = []
        for child in axChildren(app) where axValue(child, kAXRoleAttribute) as? String == "AXMenu" {
            urgent.append(Node(element: child, clip: screen))
        }
        let window = frontWindow(app)
        if let window {
            out.hasWindow = true
            // A sheet has no title of its own, the window under it has.
            let main = axValue(app, kAXMainWindowAttribute).map { $0 as! AXUIElement }
            out.title = first([axValue(window, kAXTitleAttribute), main.flatMap { axValue($0, kAXTitleAttribute) }], 120)
            normal.append(Node(element: window, clip: screen))
        }
        let focused = axValue(app, kAXFocusedUIElementAttribute)

        let names = [
            kAXRoleAttribute, kAXSubroleAttribute, kAXTitleAttribute, kAXDescriptionAttribute, kAXValueAttribute,
            kAXPlaceholderValueAttribute, kAXHelpAttribute, kAXPositionAttribute, kAXSizeAttribute, kAXChildrenAttribute,
            kAXEnabledAttribute, kAXSelectedAttribute,
        ] as CFArray
        var found: [Found] = []
        var visited = 0
        // Controls that nothing found later can push off the list.
        var settled = 0

        // The app answers requests in turn, yet four at a time take about two thirds of the time of one by one.
        func attributes(_ nodes: [Node]) -> [[AnyObject]?] {
            var out = [[AnyObject]?](repeating: nil, count: nodes.count)
            out.withUnsafeMutableBufferPointer { buffer in
                let slots = buffer.baseAddress!
                DispatchQueue.concurrentPerform(iterations: min(4, nodes.count)) { lane in
                    for i in stride(from: lane, to: nodes.count, by: 4) where Date() < deadline {
                        var raw: CFArray?
                        let options = AXCopyMultipleAttributeOptions()
                        if AXUIElementCopyMultipleAttributeValues(nodes[i].element, names, options, &raw) == .success {
                            slots[i] = raw as? [AnyObject]
                        }
                    }
                }
            }
            return out
        }

        // Rows, links and buttons without a name of their own take it from the text inside them.
        func lend(_ text: String, to host: Int?) {
            var i = host
            while let j = i {
                let label = found[j].label
                if found[j].borrows, label.count < 70, !label.contains(text) {
                    found[j].label = clean(label.isEmpty ? text : "\(label) \(text)")
                }
                i = found[j].parent
            }
        }

        while !urgent.isEmpty || !normal.isEmpty, visited < 3000, settled < 150, Date() < deadline {
            let level = urgent.isEmpty ? normal : urgent
            if urgent.isEmpty { normal = [] } else { urgent = [] }
            visited += level.count
            for (var node, answer) in zip(level, attributes(level)) {
                let el = node.element
                guard let v = answer, v.count == 12, let role = v[0] as? String else { continue }
                let subrole = v[1] as? String ?? ""
                if role == "AXScrollBar" || windowButtons.contains(subrole) { continue }
                if role == "AXSheet" || role == "AXPopover" || role == "AXMenu" || subrole == "AXDialog" {
                    node.overlay = true
                    node.clip = screen
                }
                var visible: CGRect?
                if let frame = axFrame(v[7], v[8]), frame.width > 0, frame.height > 0 {
                    let part = frame.intersection(node.clip)
                    // shortcut: a box out of view hides all inside it, walk on if a page draws outside its boxes.
                    if part.isEmpty { continue }
                    if part.width > 3, part.height > 3 { visible = part }
                    if role == "AXScrollArea" { node.clip = part }
                }
                if role == "AXWebArea", out.url == nil { out.url = (axValue(el, "AXURL") as? URL).flatMap { shortURL($0.absoluteString) } }

                let secret = subrole == "AXSecureTextField"
                let value: AnyObject? = secret ? nil : v[4]
                var next = node

                if controlRoles.contains(role), let visible {
                    let input = inputRoles.contains(role)
                    var label = first([v[2], v[3], input ? v[5] : nil, v[6]])
                    if label.isEmpty, input, let t = axValue(el, kAXTitleUIElementAttribute) {
                        label = first([axValue(t as! AXUIElement, kAXValueAttribute)])
                    }
                    let shown = subrole == "AXTabButton" ? "Tab" : secret ? "SecureField" : String(role.dropFirst(2))
                    var f = Found(
                        element: el, frame: visible, role: shown, label: label,
                        parent: node.host, overlay: node.overlay, inList: node.inList)
                    f.input = input && !node.inList
                    f.borrows = label.isEmpty && !input
                    if let focused, CFEqual(el, focused) { f.marks += " focused" }
                    let ticked = (role == "AXCheckBox" || role == "AXRadioButton") && (value as? NSNumber)?.intValue == 1
                    if v[11] as? Bool == true || ticked { f.marks += " selected" }
                    if v[10] as? Bool == false { f.marks += " disabled" }
                    if valueRoles.contains(role) {
                        f.state = value as? String ?? (value as? NSNumber)?.stringValue ?? ""
                        let short = clean(f.state)
                        if !short.isEmpty { f.marks += " value=\"\(short)\"" }
                    }
                    // Only the length, so typing a password still changes the print.
                    if secret { f.state = String((v[4] as? String)?.count ?? 0) }
                    found.append(f)
                    if !f.overlay, !f.borrows, f.tier == 1 { settled += 1 }
                    next.host = found.count - 1
                    if role == "AXRow" || role == "AXCell" { next.inList = true }
                    if input, node.inList, case let text = first([value]), !text.isEmpty { lend(text, to: node.host) }
                } else if role == "AXStaticText" || role == "AXImage" {
                    let text = first(role == "AXImage" ? [v[3]] : [value, v[2], v[3]], 120)
                    if !text.isEmpty {
                        if node.host != nil {
                            lend(text, to: node.host)
                        } else if role == "AXStaticText", !node.heading, let visible {
                            var f = Found(
                                element: el, frame: visible, role: "StaticText", label: text,
                                parent: nil, overlay: node.overlay, inList: false)
                            f.state = value as? String ?? ""
                            found.append(f)
                        }
                    }
                }
                if role == "AXHeading" { next.heading = true }
                if secret { continue }

                var kids = v[9] as? [AXUIElement] ?? []
                // A long table lists every row, so ask only for the rows in view.
                if role == "AXTable" || role == "AXOutline", let rows = axValue(el, "AXVisibleRows") as? [AXUIElement] {
                    kids = rows
                    if let header = axValue(el, kAXHeaderAttribute) { kids.append(header as! AXUIElement) }
                }
                for kid in kids {
                    next.element = kid
                    if next.overlay { urgent.append(next) } else { normal.append(next) }
                }
            }
        }
        if out.url == nil, let window { out.url = (axValue(window, "AXDocument") as? String).flatMap(shortURL) }

        var hasher = Hasher()
        hasher.combine(name)
        hasher.combine(out.title)
        hasher.combine(out.url)
        // The text beside a field is already the field's name.
        let fields = Set(found.filter { Snapshot.inputRoles.contains("AX" + $0.role) || $0.role == "SecureField" }.map(\.label))
        let order = found.indices
            .filter { i in
                let f = found[i]
                if f.label.isEmpty, ["Row", "Cell", "MenuItem"].contains(f.role) { return false }
                if f.role == "StaticText" { return f.label != out.title && !fields.contains(f.label) }
                // A cell that only repeats its row is noise.
                // shortcut: one cell of a spreadsheet then needs x and y.
                if f.role == "Cell", let row = f.parent, found[row].role == "Row" { return !found[row].label.contains(f.label) }
                return true
            }
            .map { (tier: found[$0].tier, index: $0) }
            .sorted { ($0.tier, $0.index) < ($1.tier, $1.index) }
        var places: [CGPoint] = []
        var texts = 0
        for (_, i) in order {
            let f = found[i]
            let c = CGPoint(x: f.frame.midX, y: f.frame.midY)
            if places.contains(where: { abs($0.x - c.x) < 4 && abs($0.y - c.y) < 4 }) { continue }
            if f.role == "StaticText" {
                if texts == maxTexts { continue }
                texts += 1
            } else if !f.label.isEmpty || f.input {
                out.useful += 1
            }
            places.append(c)
            out.controls.append(Control(element: f.element, frame: f.frame, input: f.input))
            // Positions are pixels of this display's picture, not global points.
            let (x, y) = (Int((c.x - screen.minX) * scale), Int((c.y - screen.minY) * scale))
            let line = "[\(out.controls.count)] \(f.role) \"\(f.label)\" (\(x),\(y))\(f.marks)"
            out.lines.append(line)
            hasher.combine(line)
            hasher.combine(f.state)
            if out.controls.count == maxElements { break }
        }
        if let focused {
            let el = focused as! AXUIElement
            hasher.combine(axValue(el, kAXRoleAttribute) as? String)
            let text = axValue(el, kAXValueAttribute) as? String
            if axValue(el, kAXSubroleAttribute) as? String == "AXSecureTextField" {
                hasher.combine(text?.count)
            } else {
                hasher.combine(text)
                // Moving the cursor or selecting text must count as a change.
                var range = CFRange()
                if let r = axValue(el, kAXSelectedTextRangeAttribute), AXValueGetValue(r as! AXValue, .cfRange, &range) {
                    hasher.combine(range.location)
                    hasher.combine(range.length)
                }
            }
        }
        out.print = String(UInt(bitPattern: hasher.finalize()), radix: 16)
        return out
    }
}
