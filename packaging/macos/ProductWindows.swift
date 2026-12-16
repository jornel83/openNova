import AppKit
@preconcurrency import WebKit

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
        func present() {
            if window.isMiniaturized { window.deminiaturize(nil) }
            window.makeKeyAndOrderFront(nil)
            NSApp.activate(ignoringOtherApps: true)
        }
    }

    private let work: Page
    private let chat: Page
    private let directoryPicker = DirectoryPickerHandler()
    private var origin: URL?
    private var runtimeID: String?
    private let onRetry: () -> Void
    private let onSettings: () -> Void

    var workWindow: NSWindow { work.window }

    init(screen: NSScreen, onRetry: @escaping () -> Void, onSettings: @escaping () -> Void) {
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
        let store = WKWebsiteDataStore.default()
        workConfig.websiteDataStore = store
        chatConfig.websiteDataStore = store
        let desktopMarker = WKUserScript(
            source: "document.documentElement.dataset.desktopApp = 'macos';",
            injectionTime: .atDocumentStart,
            forMainFrameOnly: true
        )
        workConfig.userContentController.addUserScript(desktopMarker)
        chatConfig.userContentController.addUserScript(desktopMarker)
        let name = Bundle.main.object(forInfoDictionaryKey: "CFBundleDisplayName") as? String ?? "OpenNova"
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

    func connect(url: URL, runtime: String) {
        guard !runtime.isEmpty, url.scheme == "http", url.host == "127.0.0.1", url.port != nil,
              url.user == nil, url.password == nil, url.path.isEmpty || url.path == "/" else { return }
        guard runtimeID != runtime || origin != url else { return }
        origin = url
        runtimeID = runtime
        for (page, path) in [(work, "workbench"), (chat, "")] {
            let entry = url.appendingPathComponent(path)
            page.url = entry
            page.web.load(URLRequest(url: entry))
        }
    }

    func unavailable(_ text: String, canRetry: Bool) {
        origin = nil
        runtimeID = nil
        for page in [work, chat] {
            page.url = nil
            page.web.stopLoading()
            page.waiting(text, canRetry: canRetry)
        }
    }

    @objc private func retryPage(_ button: NSButton) {
        let page = button === work.retry ? work : chat
        if let url = page.url { page.web.load(URLRequest(url: url)) } else { onRetry() }
    }
    @objc private func showSettings() { onSettings() }

    private func local(_ url: URL) -> Bool {
        guard let origin else { return false }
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
            if destination != work.web.url { work.web.load(URLRequest(url: destination)) }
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
        page.placeholder.isHidden = true
        page.web.isHidden = false
    }
    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        if (error as NSError).code != NSURLErrorCancelled {
            page(for: webView).waiting("页面载入失败，\(error.localizedDescription)", canRetry: true)
        }
    }
    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        self.webView(webView, didFailProvisionalNavigation: navigation, withError: error)
    }
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        page(for: webView).waiting("页面进程已退出，请重新载入。", canRetry: true)
    }
}
