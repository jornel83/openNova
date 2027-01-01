import AppKit
@preconcurrency import WebKit

/// Service polling may briefly lose contact without the Bot instance changing.
/// The existing pages already reconnect and let the user continue editing.
struct ProductConnection {
    enum Change: Equatable {
        case keepPages
        case load(URL)
        case wait(canRetry: Bool)
    }

    private(set) var origin: URL?
    private var runtimeID: String?

    mutating func update(state: String, url: URL?, runtime: String?) -> Change {
        if state == "ready", let url, let runtime, !runtime.isEmpty,
           url.scheme == "http", url.host == "127.0.0.1", url.port != nil,
           url.user == nil, url.password == nil, url.path.isEmpty || url.path == "/" {
            guard runtimeID != runtime || origin != url else { return .keepPages }
            origin = url
            runtimeID = runtime
            return .load(url)
        }
        if origin != nil && (state == "unavailable" || state == "starting") {
            return .keepPages
        }
        origin = nil
        runtimeID = nil
        return .wait(canRetry: state != "starting")
    }
}

/// Late callbacks from a timed out or superseded controller or page must not replace a retry.
final class StartupDeadline<Attempt: AnyObject> {
    private var current: Attempt?
    var isWaiting: Bool { current != nil }

    func begin(_ attempt: Attempt, seconds: TimeInterval, onTimeout: @escaping () -> Void) {
        current = attempt
        DispatchQueue.main.asyncAfter(deadline: .now() + seconds) { [weak self, weak attempt] in
            guard let self, self.finish(attempt) else { return }
            onTimeout()
        }
    }

    func finish(_ attempt: Attempt?) -> Bool {
        guard let attempt, current === attempt else { return false }
        current = nil
        return true
    }

    func cancel() { current = nil }
}

private final class DirectoryPickerHandler: NSObject, WKScriptMessageHandlerWithReply {
    weak var owner: ProductWindows?

    func userContentController(_ userContentController: WKUserContentController,
                               didReceive message: WKScriptMessage,
                               replyHandler: @escaping (Any?, String?) -> Void) {
        guard let owner, message.frameInfo.isMainFrame,
              let url = message.frameInfo.request.url, owner.isLocalWorkbench(url) else {
            replyHandler(nil, "unauthorized")
            return
        }
        let panel = NSOpenPanel()
        panel.canChooseFiles = false
        panel.canChooseDirectories = true
        panel.allowsMultipleSelection = false
        panel.canCreateDirectories = true
        panel.prompt = "选择"
        panel.message = "选择项目本地目录"
        panel.beginSheetModal(for: owner.workWindow) { response in
            if response == .OK, let path = panel.url?.path {
                replyHandler(["directory": path], nil)
            } else {
                replyHandler(["cancelled": true], nil)
            }
        }
    }
}

/// Native AppKit product windows sharing one WebKit session and one authenticated local Bot.
final class ProductWindows: NSObject, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler {
    private final class Page {
        let window: NSWindow
        let web: WKWebView
        let status = NSTextField(wrappingLabelWithString: "正在启动 OpenNova…")
        let retry = NSButton(title: "重试", target: nil, action: nil)
        let settings = NSButton(title: "设置与诊断", target: nil, action: nil)
        let placeholder = NSStackView()
        let deadline = StartupDeadline<WKNavigation>()
        var url: URL?

        init(title: String, frame: NSRect, configuration: WKWebViewConfiguration, seamless: Bool = false, minSize: NSSize? = nil) {
            var mask: NSWindow.StyleMask = [.titled, .closable, .miniaturizable, .resizable]
            if seamless { mask.insert(.fullSizeContentView) }
            window = NSWindow(contentRect: .zero, styleMask: mask, backing: .buffered, defer: false)
            window.title = title
            window.tabbingMode = .disallowed
            window.isReleasedWhenClosed = false
            if seamless {
                window.titlebarAppearsTransparent = true
                window.titleVisibility = .hidden
                window.backgroundColor = NSColor(calibratedRed: 0.945, green: 0.961, blue: 0.988, alpha: 1.0)
                window.minSize = minSize ?? NSSize(width: min(780, frame.width), height: min(560, frame.height))
            } else {
                window.minSize = minSize ?? NSSize(width: min(320, frame.width), height: min(320, frame.height))
            }
            window.setFrame(frame, display: false)
            web = WKWebView(frame: .zero, configuration: configuration)
            web.setValue(false, forKey: "drawsBackground")
            let content = NSView()
            window.contentView = content
            web.translatesAutoresizingMaskIntoConstraints = false
            content.addSubview(web)
            status.alignment = .center
            let actions = NSStackView(views: [retry, settings])
            placeholder.orientation = .vertical
            placeholder.spacing = 12
            placeholder.addArrangedSubview(status)
            placeholder.addArrangedSubview(actions)
            placeholder.translatesAutoresizingMaskIntoConstraints = false
            content.addSubview(placeholder)
            NSLayoutConstraint.activate([
                web.leadingAnchor.constraint(equalTo: content.leadingAnchor), web.trailingAnchor.constraint(equalTo: content.trailingAnchor),
                web.topAnchor.constraint(equalTo: content.topAnchor), web.bottomAnchor.constraint(equalTo: content.bottomAnchor),
                placeholder.centerXAnchor.constraint(equalTo: content.centerXAnchor), placeholder.centerYAnchor.constraint(equalTo: content.centerYAnchor),
                placeholder.widthAnchor.constraint(lessThanOrEqualTo: content.widthAnchor, constant: -32)
            ])
            waiting(status.stringValue, canRetry: false)
        }
        func waiting(_ text: String, canRetry: Bool) {
            web.isHidden = true
            placeholder.isHidden = false
            status.stringValue = text
            retry.isHidden = !canRetry
            settings.isHidden = !canRetry
        }
        func load(_ entry: URL) {
            deadline.cancel()
            waiting("正在载入页面…", canRetry: false)
            guard let navigation = web.load(URLRequest(url: entry)) else {
                waiting("无法载入页面，请重试。", canRetry: true)
                return
            }
            deadline.begin(navigation, seconds: 30) { [weak self] in
                guard let self else { return }
                self.web.stopLoading()
                self.waiting("页面载入超时。请重试，或打开「设置与诊断」检查本地服务。", canRetry: true)
            }
        }
        func present() {
            if window.isMiniaturized { window.deminiaturize(nil) }
            window.makeKeyAndOrderFront(nil)
            NSApp.activate(ignoringOtherApps: true)
        }
    }

    private let work: Page
    private let chat: Page
    private let directoryPicker = DirectoryPickerHandler()
    private var connection = ProductConnection()
    private let onRetry: () -> Void
    private let onSettings: () -> Void

    var workWindow: NSWindow { work.window }

    init(screen: NSScreen, storeID: UUID? = nil, spaceTitle: String? = nil,
         onRetry: @escaping () -> Void, onSettings: @escaping () -> Void) {
        let frame = screen.visibleFrame.insetBy(dx: 16, dy: 16)
        let workWidth = min(1320, max(960, floor(frame.width * 0.84)))
        let workHeight = min(860, max(660, floor(frame.height * 0.88)))
        let workRect = NSRect(
            x: frame.minX + floor((frame.width - workWidth) / 2),
            y: frame.minY + floor((frame.height - workHeight) / 2),
            width: workWidth,
            height: workHeight
        )
        let chatWidth = min(max(400, floor(frame.width * 0.30)), 480)
        let chatHeight = min(760, max(580, floor(frame.height * 0.82)))
        let chatRect = NSRect(
            x: frame.maxX - chatWidth - 12,
            y: frame.minY + floor((frame.height - chatHeight) / 2),
            width: chatWidth,
            height: chatHeight
        )
        let workConfig = WKWebViewConfiguration(), chatConfig = WKWebViewConfiguration()
        workConfig.preferences.isElementFullscreenEnabled = true
        // Cookies on loopback are shared across ports unless each library
        // owns a separate website data store. Both windows share just theirs.
        let store = storeID.map { WKWebsiteDataStore(forIdentifier: $0) } ?? WKWebsiteDataStore.default()
        workConfig.websiteDataStore = store
        chatConfig.websiteDataStore = store
        let desktopMarker = WKUserScript(
            source: "document.documentElement.dataset.desktopApp = 'macos';",
            injectionTime: .atDocumentStart,
            forMainFrameOnly: true
        )
        workConfig.userContentController.addUserScript(desktopMarker)
        chatConfig.userContentController.addUserScript(desktopMarker)
        let appName = Bundle.main.object(forInfoDictionaryKey: "CFBundleDisplayName") as? String ?? "OpenNova"
        let name = spaceTitle.map { appName + " · " + $0 } ?? appName
        work = Page(
            title: name,
            frame: workRect,
            configuration: workConfig,
            seamless: true,
            minSize: NSSize(width: min(780, workRect.width), height: min(560, workRect.height))
        )
        chat = Page(
            title: name + " · 对话",
            frame: chatRect,
            configuration: chatConfig,
            seamless: true,
            minSize: NSSize(width: min(340, chatRect.width), height: min(460, chatRect.height))
        )
        self.onRetry = onRetry
        self.onSettings = onSettings
        super.init()
        directoryPicker.owner = self
        work.web.configuration.userContentController.add(self, name: "openNovaWindow")
        work.web.configuration.userContentController.addScriptMessageHandler(directoryPicker, contentWorld: .page, name: "openNovaDirectoryPicker")
        chat.web.configuration.userContentController.add(self, name: "openNovaWindow")
        chat.web.configuration.userContentController.add(self, name: "openNovaWorkbench")
        for page in [work, chat] {
            page.web.navigationDelegate = self
            page.web.uiDelegate = self
            page.retry.target = self
            page.retry.action = #selector(retryPage(_:))
            page.settings.target = self
            page.settings.action = #selector(showSettings)
        }
    }

    func showBoth() { chat.present(); work.present() }
    func showWorkbench() { work.present() }
    func showChat() { chat.present() }
    func reopen() {
        if let page = [work, chat].first(where: { $0.window.isKeyWindow || $0.window.isMainWindow }), page.window.isVisible { page.present() }
        else if let page = [work, chat].first(where: { $0.window.isVisible && !$0.window.isMiniaturized }) { page.present() }
        else { showWorkbench() }
    }

    func serviceStatus(_ state: String, text: String, url: URL? = nil, runtime: String? = nil) {
        switch connection.update(state: state, url: url, runtime: runtime) {
        case .keepPages:
            return
        case .load(let origin):
            for (page, path) in [(work, "workbench"), (chat, "")] {
                let entry = origin.appendingPathComponent(path)
                page.url = entry
                page.load(entry)
            }
        case .wait(let canRetry):
            for page in [work, chat] {
                page.url = nil
                page.deadline.cancel()
                page.web.stopLoading()
                page.waiting(text, canRetry: canRetry)
            }
        }
    }

    @objc private func retryPage(_ button: NSButton) {
        let page = button === work.retry ? work : chat
        if let url = page.url { page.load(url) } else { onRetry() }
    }
    @objc private func showSettings() { onSettings() }

    private func local(_ url: URL) -> Bool {
        guard let origin = connection.origin else { return false }
        return url.scheme == origin.scheme && url.host == origin.host && url.port == origin.port && url.user == nil && url.password == nil
    }
    func isLocalWorkbench(_ url: URL) -> Bool {
        local(url) && (url.path == "/workbench" || url.path == "/workbench/")
    }
    private func isLocalChat(_ url: URL) -> Bool {
        local(url) && (url.path == "/" || url.path.isEmpty)
    }
    private func applyWindowTheme(_ theme: String) {
        let appearance: NSAppearance?
        let background: NSColor
        if theme == "dark" {
            appearance = NSAppearance(named: .darkAqua)
            background = NSColor(calibratedRed: 0.043, green: 0.067, blue: 0.114, alpha: 1.0)
        } else if theme == "light" {
            appearance = NSAppearance(named: .aqua)
            background = NSColor(calibratedRed: 0.945, green: 0.961, blue: 0.988, alpha: 1.0)
        } else {
            return
        }
        for target in [work.window, chat.window] {
            target.appearance = appearance
            target.backgroundColor = background
        }
    }
    private func page(for webView: WKWebView) -> Page { webView === work.web ? work : chat }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.frameInfo.isMainFrame, let url = message.frameInfo.request.url, local(url) else { return }
        if message.name == "openNovaWindow",
           let webView = message.webView,
           (webView === work.web && isLocalWorkbench(url)) || (webView === chat.web && isLocalChat(url)) {
            let targetWindow = page(for: webView).window
            if let action = message.body as? String {
                switch action {
                case "drag":
                    if let event = NSApp.currentEvent, event.type == .leftMouseDown {
                        targetWindow.performDrag(with: event)
                    }
                case "zoom":
                    targetWindow.performZoom(nil)
                case "open-chat":
                    if webView === work.web { showChat() }
                case "open-settings":
                    if webView === work.web { onSettings() }
                default:
                    break
                }
            } else if let payload = message.body as? [String: String], let theme = payload["theme"] {
                applyWindowTheme(theme)
            }
            return
        }
        guard message.name == "openNovaWorkbench", message.webView === chat.web, isLocalChat(url) else { return }
        if let request = message.body as? [String: String] {
            func validID(_ value: String) -> Bool {
                value.range(of: #"\A[A-Za-z0-9_-]{1,128}\z"#, options: .regularExpression) != nil
            }
            let fragment: String
            if request.count == 1, let task = request["taskId"], validID(task) {
                fragment = "/tasks/all/" + task
            } else if request.count == 2, let project = request["projectId"], let delivery = request["deliveryId"],
                      validID(project), validID(delivery), delivery.hasPrefix("delivery-"), delivery.count > 9 {
                fragment = "/work/project/" + project + "/delivery/" + delivery
            } else { return }
            guard let entry = work.url, var target = URLComponents(url: entry, resolvingAgainstBaseURL: false) else { return }
            target.fragment = fragment
            guard let destination = target.url else { return }
            if !work.placeholder.isHidden { work.load(destination) }
            else if destination != work.web.url { work.web.load(URLRequest(url: destination)) }
        } else if (message.body as? String) != "open" { return }
        showWorkbench()
    }

    func webView(_ webView: WKWebView,
                 runOpenPanelWith parameters: WKOpenPanelParameters,
                 initiatedByFrame frame: WKFrameInfo,
                 completionHandler: @escaping ([URL]?) -> Void) {
        let panel = NSOpenPanel()
        panel.canChooseFiles = !parameters.allowsDirectories
        panel.canChooseDirectories = parameters.allowsDirectories
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        panel.beginSheetModal(for: page(for: webView).window) { response in
            completionHandler(response == .OK ? panel.urls : nil)
        }
    }

    func webView(_ webView: WKWebView,
                 createWebViewWith configuration: WKWebViewConfiguration,
                 for navigationAction: WKNavigationAction,
                 windowFeatures: WKWindowFeatures) -> WKWebView? {
        if let url = navigationAction.request.url {
            if local(url) && (url.path == "/workbench" || url.path == "/workbench/") {
                showWorkbench()
            } else if ["https", "http"].contains(url.scheme ?? "") && !local(url) {
                NSWorkspace.shared.open(url)
            }
        }
        return nil
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = action.request.url else { decisionHandler(.cancel); return }
        // The workbench renders a script-free, sandboxed local preview in a child frame.
        if action.targetFrame?.isMainFrame == false && url.absoluteString == "about:srcdoc" {
            decisionHandler(.allow)
            return
        }
        // A media ticket is a resource for the player or preview, never a replacement for the app.
        if local(url) && action.targetFrame?.isMainFrame == true && url.path.hasPrefix("/web/media/") {
            decisionHandler(.cancel)
            return
        }
        if local(url) && action.targetFrame != nil { decisionHandler(.allow); return }
        if action.targetFrame == nil && local(url) && (url.path == "/workbench" || url.path == "/workbench/") { showWorkbench() }
        else if action.navigationType == .linkActivated && ["https", "http"].contains(url.scheme ?? "") && !local(url) {
            NSWorkspace.shared.open(url)
        }
        decisionHandler(.cancel)
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        guard let url = webView.url, local(url) else { return }
        let page = page(for: webView)
        guard page.deadline.finish(navigation) else { return }
        page.placeholder.isHidden = true
        page.web.isHidden = false
    }
    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        let page = page(for: webView)
        guard (error as NSError).code != NSURLErrorCancelled,
              page.deadline.finish(navigation) || page.placeholder.isHidden else { return }
        page.waiting("页面载入失败，\(error.localizedDescription)", canRetry: true)
    }
    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        self.webView(webView, didFailProvisionalNavigation: navigation, withError: error)
    }
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        let page = page(for: webView)
        guard page.url != nil else { return }
        page.deadline.cancel()
        page.waiting("页面进程已退出，请重新载入。", canRetry: true)
    }
}
