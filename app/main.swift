import Cocoa
import WebKit

final class WidgetWindow: NSPanel {
    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { false }
}

final class CardImageView: NSImageView {
    var onDrag: ((NSPoint) -> Void)?
    var onDrop: ((NSPoint) -> Void)?
    var onClick: ((NSPoint) -> Void)?
    var onHover: ((NSPoint?) -> Void)?
    var onMenu: ((NSEvent) -> Void)?
    private var startMouse = NSPoint.zero
    private var startOrigin = NSPoint.zero
    private var dragging = false
    private var menuClick = false

    override init(frame: NSRect) {
        super.init(frame: frame)
        // .activeAlways because the app is almost never the active one.
        addTrackingArea(NSTrackingArea(
            rect: .zero,
            options: [.activeAlways, .inVisibleRect, .mouseEnteredAndExited, .mouseMoved],
            owner: self,
            userInfo: nil
        ))
    }

    required init?(coder: NSCoder) {
        fatalError("init(coder:) is not used")
    }

    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    override func mouseEntered(with event: NSEvent) {
        onHover?(event.locationInWindow)
    }

    override func mouseMoved(with event: NSEvent) {
        onHover?(event.locationInWindow)
    }

    override func mouseExited(with event: NSEvent) {
        onHover?(nil)
    }

    override func hitTest(_ point: NSPoint) -> NSView? {
        bounds.contains(point) ? self : nil
    }

    override func rightMouseDown(with event: NSEvent) {
        onMenu?(event)
    }

    override func mouseDown(with event: NSEvent) {
        // Control-click is the other way to right-click on a Mac.
        menuClick = event.modifierFlags.contains(.control)
        if menuClick {
            onMenu?(event)
            return
        }
        startMouse = NSEvent.mouseLocation
        startOrigin = window?.frame.origin ?? .zero
        dragging = false
    }

    override func mouseDragged(with event: NSEvent) {
        if menuClick { return }
        let mouse = NSEvent.mouseLocation
        let dx = mouse.x - startMouse.x
        let dy = mouse.y - startMouse.y
        if !dragging, hypot(dx, dy) <= 3 { return }
        if !dragging {
            dragging = true
            NSCursor.closedHand.push()
        }
        window?.setFrameOrigin(NSPoint(x: startOrigin.x + dx, y: startOrigin.y + dy))
        onDrag?(window?.frame.origin ?? startOrigin)
    }

    override func mouseUp(with event: NSEvent) {
        if menuClick {
            menuClick = false
            return
        }
        if dragging {
            NSCursor.pop()
            onDrop?(window?.frame.origin ?? startOrigin)
        } else {
            onClick?(event.locationInWindow)
        }
        dragging = false
    }
}

private struct Card {
    let window: WidgetWindow
    let webView: WKWebView
    let imageWindow: NSWindow
    let imageView: CardImageView
    /// An empty window over just the card, without its shadow border. macOS
    /// always calls a window visible while its top pokes above the screen,
    /// which the card's shadow border does when the card sits at the top.
    /// This one never does, so it tells us whether anyone can see the card.
    let probe: NSWindow
}

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate, WKScriptMessageHandler, WKNavigationDelegate {
    private var card: Card?
    private var timer: Timer?
    private var fetching = false
    private var refreshStarted = false
    private var mock = false
    private var cacheDirectory: URL!
    private var runScript: URL!
    private var snapshotGeneration = 0
    private var started = false
    private var moving = false
    private var moveAgain = false

    // The right-click switches, kept next to cardPosition in this app's defaults.
    private static let showFiveHourKey = "showFiveHour"
    private static let animationsKey = "animations"
    private static let openAtLoginKey = "openAtLogin"
    private static let loginLabel = "local.claude-codex-usage"

    func applicationDidFinishLaunching(_ notification: Notification) {
        UserDefaults.standard.register(defaults: [
            Self.showFiveHourKey: true,
            Self.animationsKey: false,
            Self.openAtLoginKey: true,
        ])
        // The folder a build was made in may be deleted later. Run the copy in
        // ~/Applications instead, so the widget and its script stay in place.
        if CommandLine.arguments.contains("--mock") || isInstalledCopy() {
            if isInstalledCopy() {
                if anotherInstalledCopyIsRunning() {
                    NSApp.terminate(nil)
                    return
                }
                retireOtherCopies()
                if UserDefaults.standard.bool(forKey: Self.openAtLoginKey) {
                    registerLoginItem()
                }
            }
            start()
            return
        }
        if installedCopyIsRunning() {
            NSApp.terminate(nil)
            return
        }
        let installed = installedAppURL()
        do {
            try installCopy(to: installed)
        } catch {
            NSLog("Claude Codex Usage: could not install to \(installed.path): \(error.localizedDescription)")
            start()
            return
        }
        let config = NSWorkspace.OpenConfiguration()
        config.createsNewApplicationInstance = true
        NSWorkspace.shared.openApplication(at: installed, configuration: config) { _, error in
            Task { @MainActor in
                if let error {
                    NSLog("Claude Codex Usage: could not open \(installed.path): \(error.localizedDescription)")
                    self.start()
                    return
                }
                NSApp.terminate(nil)
            }
        }
    }

    private func start() {
        guard !started else { return }
        started = true
        mock = CommandLine.arguments.contains("--mock")
        installMenu()
        let support = FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent("Library/Application Support/Claude Codex Usage/cache", isDirectory: true)
        try? FileManager.default.createDirectory(at: support, withIntermediateDirectories: true)
        cacheDirectory = support
        runScript = Bundle.main.resourceURL!
            .appendingPathComponent("widget/run.sh")

        card = makeCard()
    }

    private func installedAppURL() -> URL {
        FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent("Applications/Claude Codex Usage.app", isDirectory: true)
    }

    private func bundlePath(_ url: URL?) -> String? {
        url?.resolvingSymlinksInPath().standardizedFileURL.path
    }

    private func isInstalledCopy() -> Bool {
        bundlePath(Bundle.main.bundleURL) == bundlePath(installedAppURL())
    }

    private func otherInstances() -> [NSRunningApplication] {
        let bundleID = Bundle.main.bundleIdentifier ?? "local.claude-codex-usage"
        let me = ProcessInfo.processInfo.processIdentifier
        return NSRunningApplication.runningApplications(withBundleIdentifier: bundleID)
            .filter { $0.processIdentifier != me }
    }

    private func installedCopyIsRunning() -> Bool {
        let installed = bundlePath(installedAppURL())
        return otherInstances().contains { bundlePath($0.bundleURL) == installed }
    }

    private func anotherInstalledCopyIsRunning() -> Bool {
        isInstalledCopy() && installedCopyIsRunning()
    }

    private func retireOtherCopies() {
        let installed = bundlePath(installedAppURL())
        for instance in otherInstances() where bundlePath(instance.bundleURL) != installed {
            instance.terminate()
        }
    }

    private func installCopy(to installed: URL) throws {
        let fm = FileManager.default
        try fm.createDirectory(at: installed.deletingLastPathComponent(), withIntermediateDirectories: true)
        if fm.fileExists(atPath: installed.path) {
            try fm.removeItem(at: installed)
        }
        try fm.copyItem(at: Bundle.main.bundleURL, to: installed)
    }

    private func loginItemURL() -> URL {
        FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent("Library/LaunchAgents/\(Self.loginLabel).plist")
    }

    private func loginServiceTarget() -> String {
        "gui/\(getuid())/\(Self.loginLabel)"
    }

    private func registerLoginItem() {
        guard let program = Bundle.main.executableURL?.path else { return }
        let url = loginItemURL()
        let plist: [String: Any] = [
            "Label": Self.loginLabel,
            "ProgramArguments": [program],
            "RunAtLoad": true,
            "LimitLoadToSessionType": "Aqua",
        ]
        guard let data = try? PropertyListSerialization.data(fromPropertyList: plist, format: .xml, options: 0) else { return }
        let fm = FileManager.default
        try? fm.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        if (try? Data(contentsOf: url)) != data {
            do { try data.write(to: url, options: .atomic) }
            catch {
                NSLog("Claude Codex Usage: could not write \(url.path): \(error.localizedDescription)")
                return
            }
        }
        let domain = "gui/\(getuid())"
        let label = loginServiceTarget()
        // Lifts an earlier "Open at login" off before loading the job.
        _ = launchctl(["enable", label])
        if launchctl(["print", label]) == 0 { return }
        _ = launchctl(["bootstrap", domain, url.path])
    }

    /// Stops the card opening at the next login and leaves this one running.
    /// No bootout: a card started at login is that very job, and bootout
    /// would quit it.
    private func removeLoginItem() {
        try? FileManager.default.removeItem(at: loginItemURL())
        _ = launchctl(["disable", loginServiceTarget()])
    }

    private func setOpenAtLogin(_ on: Bool) {
        UserDefaults.standard.set(on, forKey: Self.openAtLoginKey)
        if on { registerLoginItem() } else { removeLoginItem() }
    }

    private func launchctl(_ arguments: [String]) -> Int32 {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/bin/launchctl")
        process.arguments = arguments
        process.standardOutput = FileHandle.nullDevice
        process.standardError = FileHandle.nullDevice
        do { try process.run() }
        catch { return 1 }
        process.waitUntilExit()
        return process.terminationStatus
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        true
    }

    func userContentController(
        _ userContentController: WKUserContentController,
        didReceive message: WKScriptMessage
    ) {
        let body = message.body
        let webView = message.webView
        DispatchQueue.main.async { [weak self] in
            self?.handle(body, webView: webView)
        }
    }

    private func makeCard() -> Card {
        let content = WKUserContentController()
        content.add(self, name: "app")
        // Before the page's own script runs, so the first paint already follows
        // the switches. Later changes arrive through pushSettings().
        content.addUserScript(WKUserScript(
            source: "window.ccuSettings = \(pageSettingsJSON());",
            injectionTime: .atDocumentStart,
            forMainFrameOnly: true
        ))
        let config = WKWebViewConfiguration()
        config.userContentController = content
        let webView = WKWebView(frame: .zero, configuration: config)
        webView.setValue(false, forKey: "drawsBackground")
        webView.navigationDelegate = self

        let window = WidgetWindow(
            contentRect: NSRect(x: 0, y: 0, width: 380, height: 560),
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        window.isFloatingPanel = false
        window.isOpaque = false
        window.backgroundColor = .clear
        window.hasShadow = false
        window.hidesOnDeactivate = false
        window.ignoresMouseEvents = true
        // Just under ordinary windows, so other apps cover the card and it
        // stays above the wallpaper. .stationary keeps it put when the
        // wallpaper is clicked. WebKit does not composite into a window this
        // far back, so a snapshot is shown in the image window instead. The
        // image window is what you drag.
        let level = NSWindow.Level(rawValue: NSWindow.Level.normal.rawValue - 1)
        let behavior: NSWindow.CollectionBehavior = [.canJoinAllSpaces, .stationary, .ignoresCycle]
        window.animationBehavior = .none
        window.level = level
        window.collectionBehavior = behavior
        window.contentView = webView

        let imageView = CardImageView(frame: .zero)
        imageView.imageScaling = .scaleAxesIndependently
        imageView.autoresizingMask = [.width, .height]
        let imageWindow = NSWindow(
            contentRect: window.frame,
            styleMask: [.borderless],
            backing: .buffered,
            defer: false
        )
        imageWindow.isOpaque = false
        imageWindow.backgroundColor = .clear
        imageWindow.hasShadow = false
        imageWindow.ignoresMouseEvents = false
        imageWindow.hidesOnDeactivate = false
        imageWindow.animationBehavior = .none
        imageWindow.level = level
        imageWindow.collectionBehavior = behavior
        imageWindow.contentView = imageView

        let probe = NSWindow(contentRect: .zero, styleMask: [.borderless], backing: .buffered, defer: false)
        probe.isOpaque = false
        probe.backgroundColor = .clear
        probe.hasShadow = false
        probe.ignoresMouseEvents = true
        probe.animationBehavior = .none
        probe.level = level
        probe.collectionBehavior = behavior

        place(window)
        imageWindow.setFrame(window.frame, display: true)
        window.orderFrontRegardless()
        imageWindow.order(.above, relativeTo: window.windowNumber)
        // A child window moves with the card and stays just above it.
        imageWindow.addChildWindow(probe, ordered: .above)
        fitProbe(probe, to: imageWindow)
        imageView.onDrag = { [weak self] _ in
            guard let self else { return }
            let settled = self.clampedOrigin(for: imageWindow.frame)
            imageWindow.setFrameOrigin(settled)
            window.setFrameOrigin(settled)
            imageWindow.order(.above, relativeTo: window.windowNumber)
        }
        imageView.onDrop = { [weak self] origin in
            let frame = NSRect(origin: origin, size: imageWindow.frame.size)
            let settled = self?.clampedOrigin(for: frame) ?? origin
            imageWindow.setFrameOrigin(settled)
            window.setFrameOrigin(settled)
            self?.saveOrigin(settled, height: imageWindow.frame.height)
        }
        imageView.onClick = { [weak self] point in
            self?.forwardClick(point, to: webView)
        }
        imageView.onHover = { [weak self] point in
            self?.forwardPointer(point, to: webView)
        }
        imageView.onMenu = { [weak self, weak imageView] event in
            guard let self, let imageView else { return }
            self.showMenu(for: event, in: imageView)
        }
        // Motion stops while nobody can see the card, and picks up where it
        // would be once the card shows again.
        NotificationCenter.default.addObserver(
            forName: NSWindow.didChangeOcclusionStateNotification,
            object: probe,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor in
                guard let self, let card = self.card, self.isShowing(card) else { return }
                self.playMotion(card)
            }
        }

        let page = Bundle.main.resourceURL!.appendingPathComponent("index.html")
        webView.loadFileURL(page, allowingReadAccessTo: Bundle.main.resourceURL!)
        return Card(window: window, webView: webView, imageWindow: imageWindow, imageView: imageView, probe: probe)
    }

    private func fitProbe(_ probe: NSWindow, to imageWindow: NSWindow) {
        let card = imageWindow.frame.insetBy(dx: shadowRoom, dy: shadowRoom)
        guard probe.frame != card else { return }
        setFrameImmediately(probe, card)
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        lockScrolling(webView)
    }

    private func lockScrolling(_ view: NSView) {
        if let scroll = view as? NSScrollView {
            scroll.hasVerticalScroller = false
            scroll.hasHorizontalScroller = false
            scroll.verticalScrollElasticity = .none
            scroll.horizontalScrollElasticity = .none
        }
        view.subviews.forEach(lockScrolling)
    }

    /// `then` runs once this picture is on screen, or has been dropped for a newer one.
    private func revealSnapshot(_ card: Card, then: (() -> Void)? = nil) {
        lockScrolling(card.webView)
        card.webView.layoutSubtreeIfNeeded()
        snapshotGeneration += 1
        let generation = snapshotGeneration
        let frame = card.window.frame
        card.webView.takeSnapshot(with: WKSnapshotConfiguration()) { [weak self] image, _ in
            DispatchQueue.main.async {
                defer { then?() }
                guard let self, self.snapshotGeneration == generation, let image else { return }
                let live = card.window.frame
                let stillThere = abs(live.origin.x - frame.origin.x) < 1 && abs(live.origin.y - frame.origin.y) < 1
                // Only a drag saves the position. When a display goes away,
                // macOS moves the card to another screen; that is not a new home.
                if stillThere {
                    self.setFrameImmediately(card.imageWindow, frame)
                    self.fitProbe(card.probe, to: card.imageWindow)
                }
                card.imageView.image = image
                card.imageWindow.displayIfNeeded()
                card.imageWindow.order(.above, relativeTo: card.window.windowNumber)
            }
        }
    }

    private func isShowing(_ card: Card) -> Bool {
        card.probe.occlusionState.contains(.visible)
    }

    /// The card on screen is a picture, so to show motion the page paints one
    /// frame at a time and the app photographs each, as many a second as the
    /// page asks for (at most 60), until the page says it has settled or the
    /// card is out of sight. A request that arrives mid-way keeps the loop
    /// going rather than starting a second one.
    private func playMotion(_ card: Card) {
        guard !moving else {
            moveAgain = true
            return
        }
        moving = true
        moveAgain = false
        nextMotionFrame(card)
    }

    private func nextMotionFrame(_ card: Card) {
        let began = CACurrentMediaTime()
        card.webView.evaluateJavaScript("window.motionFrame?.() || 0") { [weak self] result, _ in
            DispatchQueue.main.async {
                guard let self else { return }
                let fps = (result as? NSNumber)?.doubleValue ?? 0
                self.revealSnapshot(card) { [weak self] in
                    guard let self else { return }
                    guard fps > 0 || self.moveAgain, self.isShowing(card) else {
                        self.moving = false
                        self.moveAgain = false
                        return
                    }
                    self.moveAgain = false
                    let rate = fps > 0 ? min(fps, 60) : 60
                    let wait = max(0, 1.0 / rate - (CACurrentMediaTime() - began))
                    DispatchQueue.main.asyncAfter(deadline: .now() + wait) { [weak self] in
                        self?.nextMotionFrame(card)
                    }
                }
            }
        }
    }

    private func place(_ window: NSWindow) {
        var frame = window.frame
        if let saved = savedOrigin(height: frame.height) {
            frame.origin = saved
        } else if let screen = NSScreen.screens.first ?? NSScreen.main {
            let visible = screen.visibleFrame
            frame.origin.x = visible.maxX - frame.width - 28
            frame.origin.y = visible.maxY - frame.height - 28
        }
        window.setFrameOrigin(clampedOrigin(for: frame))
    }

    private func savedOrigin(height: CGFloat) -> NSPoint? {
        let entry = UserDefaults.standard.dictionary(forKey: "cardPosition") as? [String: Double]
        guard let x = entry?["x"], let top = entry?["top"] else { return nil }
        return NSPoint(x: x, y: top - height)
    }

    private func saveOrigin(_ origin: NSPoint, height: CGFloat) {
        UserDefaults.standard.set(["x": origin.x, "top": origin.y + height], forKey: "cardPosition")
    }

    /// Matches the transparent padding around the card in app/index.html.
    private let shadowRoom: CGFloat = 56

    private func clampedOrigin(for frame: NSRect) -> NSPoint {
        let card = frame.insetBy(dx: shadowRoom, dy: shadowRoom)
        guard let screen = NSScreen.screens.max(by: { overlap($0.visibleFrame, card) < overlap($1.visibleFrame, card) }) else {
            return frame.origin
        }
        let visible = screen.visibleFrame
        let margin: CGFloat = 8
        var origin = frame.origin
        // The shadow padding may sit under the menu bar or off the screen.
        // Only the card itself stays inside the visible area.
        let minX = visible.minX + margin - shadowRoom
        let maxX = visible.maxX - margin - frame.width + shadowRoom
        let minY = visible.minY + margin - shadowRoom
        let maxY = visible.maxY - margin - frame.height + shadowRoom
        if maxX >= minX { origin.x = min(max(origin.x, minX), maxX) }
        if maxY >= minY { origin.y = min(max(origin.y, minY), maxY) }
        return origin
    }

    private func overlap(_ container: NSRect, _ frame: NSRect) -> CGFloat {
        let hit = container.intersection(frame)
        guard !hit.isNull else { return 0 }
        return hit.width * hit.height
    }

    private func forwardClick(_ point: NSPoint, to webView: WKWebView) {
        let x = Double(point.x)
        let y = Double(webView.bounds.height - point.y)
        let script = """
        (() => {
          const hit = document.elementFromPoint(\(x), \(y));
          const target = hit && hit.closest ? hit.closest('button') : null;
          (target || hit)?.click();
        })()
        """
        webView.evaluateJavaScript(script, completionHandler: nil)
    }

    private func forwardPointer(_ point: NSPoint?, to webView: WKWebView) {
        let args = point.map { "\(Double($0.x)), \(Double(webView.bounds.height - $0.y))" } ?? "null, null"
        webView.evaluateJavaScript("window.pointerAt?.(\(args))", completionHandler: nil)
    }

    private func installMenu() {
        let appMenu = NSMenu()
        appMenu.addItem(withTitle: "Quit Claude Codex Usage", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        let appItem = NSMenuItem()
        appItem.submenu = appMenu
        let menu = NSMenu()
        menu.addItem(appItem)
        NSApp.mainMenu = menu
    }

    // ── The right-click menu ─────────────────────────────────────────────────
    private func pageSettingsJSON() -> String {
        let defaults = UserDefaults.standard
        let fiveHour = defaults.bool(forKey: Self.showFiveHourKey)
        let animations = defaults.bool(forKey: Self.animationsKey)
        return "{\"fiveHour\":\(fiveHour),\"animations\":\(animations)}"
    }

    private func pushSettings() {
        card?.webView.evaluateJavaScript("window.applySettings?.(\(pageSettingsJSON()))", completionHandler: nil)
    }

    private func showMenu(for event: NSEvent, in view: NSView) {
        let defaults = UserDefaults.standard
        let menu = NSMenu()
        menu.autoenablesItems = false
        func toggle(_ title: String, _ action: Selector, _ key: String, enabled: Bool = true) {
            let item = NSMenuItem(title: title, action: action, keyEquivalent: "")
            item.target = self
            item.state = defaults.bool(forKey: key) ? .on : .off
            item.isEnabled = enabled
            menu.addItem(item)
        }
        toggle("Show 5-hour limit", #selector(toggleFiveHour(_:)), Self.showFiveHourKey)
        toggle("Animations", #selector(toggleAnimations(_:)), Self.animationsKey)
        // Only the copy in ~/Applications owns the login item, so a test build
        // can never switch it off by accident.
        toggle("Open at login", #selector(toggleOpenAtLogin(_:)), Self.openAtLoginKey, enabled: isInstalledCopy())
        menu.addItem(.separator())
        let quit = NSMenuItem(title: "Quit Claude Codex Usage", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "")
        quit.target = NSApp
        menu.addItem(quit)
        NSMenu.popUpContextMenu(menu, with: event, for: view)
    }

    @objc private func toggleFiveHour(_ sender: NSMenuItem) {
        flip(Self.showFiveHourKey)
        pushSettings()
    }

    @objc private func toggleAnimations(_ sender: NSMenuItem) {
        flip(Self.animationsKey)
        pushSettings()
    }

    @objc private func toggleOpenAtLogin(_ sender: NSMenuItem) {
        setOpenAtLogin(!UserDefaults.standard.bool(forKey: Self.openAtLoginKey))
    }

    private func flip(_ key: String) {
        UserDefaults.standard.set(!UserDefaults.standard.bool(forKey: key), forKey: key)
    }

    private func handle(_ body: Any, webView: WKWebView?) {
        guard let message = body as? [String: Any], let type = message["type"] as? String else { return }
        if type == "ready" {
            guard !refreshStarted else { return }
            refreshStarted = true
            let refreshMs = message["refreshMs"] as? Double ?? 30_000
            timer?.invalidate()
            timer = Timer.scheduledTimer(withTimeInterval: refreshMs / 1000, repeats: true) { [weak self] _ in
                Task { @MainActor in self?.refresh() }
            }
            refresh()
            return
        }
        if type == "log" {
            let message = message["message"] as? String ?? ""
            let log = cacheDirectory.appendingPathComponent("ui.log")
            try? message.write(to: log, atomically: true, encoding: .utf8)
            return
        }
        if type == "resize", let card, card.webView === webView {
            let width = CGFloat(message["width"] as? Double ?? 380)
            let height = CGFloat(message["height"] as? Double ?? 560)
            resize(card.window, width: width, height: height)
            return
        }
        if type == "painted", let card, card.webView === webView {
            // Let the hidden web view adopt its new size before photographing it,
            // then swap the visible card in one update.
            DispatchQueue.main.async { [weak self] in
                self?.revealSnapshot(card)
            }
            return
        }
        if type == "motion", let card, card.webView === webView {
            playMotion(card)
        }
    }

    private func resize(_ window: NSWindow, width: CGFloat, height: CGFloat) {
        let nextWidth = min(max(width, 320), 560)
        let nextHeight = min(max(height, 160), 980)
        var frame = window.frame
        let delta = nextHeight - frame.height
        guard abs(nextWidth - frame.width) > 1 || abs(delta) > 1 else { return }
        frame.size = NSSize(width: nextWidth, height: nextHeight)
        frame.origin.y -= delta
        // Resize only the hidden web view here. The visible card updates when
        // the matching snapshot arrives, so the old picture is not stretched.
        setFrameImmediately(window, frame)
    }

    private func setFrameImmediately(_ window: NSWindow, _ frame: NSRect) {
        NSAnimationContext.beginGrouping()
        NSAnimationContext.current.duration = 0
        window.setFrame(frame, display: false)
        NSAnimationContext.endGrouping()
    }

    private func refresh() {
        guard !fetching else { return }
        fetching = true
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/bin/bash")
        process.arguments = mock ? [runScript.path, "--mock"] : [runScript.path]
        var environment = ProcessInfo.processInfo.environment
        environment["CCU_CACHE_DIR"] = cacheDirectory.path
        process.environment = environment
        process.currentDirectoryURL = runScript.deletingLastPathComponent()
        let stdout = cacheDirectory.appendingPathComponent("stdout.json")
        let stderr = cacheDirectory.appendingPathComponent("stderr.log")
        FileManager.default.createFile(atPath: stdout.path, contents: nil)
        FileManager.default.createFile(atPath: stderr.path, contents: nil)
        process.standardOutput = try? FileHandle(forWritingTo: stdout)
        process.standardError = try? FileHandle(forWritingTo: stderr)
        process.terminationHandler = { [weak self] _ in
            let output = (try? String(contentsOf: stdout, encoding: .utf8)) ?? ""
            let errorText = (try? String(contentsOf: stderr, encoding: .utf8)) ?? ""
            DispatchQueue.main.async {
                self?.fetching = false
                self?.deliver(output.isEmpty ? errorText : output)
            }
        }
        do {
            try process.run()
        } catch {
            fetching = false
            deliver("{\"generated_at\":0,\"claude\":{\"ok\":false,\"error\":\"\(error.localizedDescription)\",\"bars\":[]},\"codex\":{\"ok\":false,\"error\":\"could not start\",\"bars\":[]}}")
        }
    }

    private func deliver(_ output: String) {
        let log = cacheDirectory.appendingPathComponent("ui.log")
        let encoded = Data(output.utf8).base64EncodedString()
        let script = "window.applyFetchOutput(atob('\(encoded)'))"
        card?.webView.evaluateJavaScript(script) { _, error in
            guard let error else { return }
            try? error.localizedDescription.write(to: log, atomically: true, encoding: .utf8)
        }
    }
}

@main
struct UsageApp {
    static func main() {
        let app = NSApplication.shared
        let delegate = AppDelegate()
        app.delegate = delegate
        app.setActivationPolicy(.accessory)
        app.run()
    }
}
