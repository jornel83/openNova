import AppKit
@preconcurrency import WebKit

/// The two product windows share a WebKit session and connect to one authenticated local Bot.
final class ProductWindows: NSObject, WKNavigationDelegate, WKScriptMessageHandler {
    private final class Page {
        let window: NSWindow
        let web: WKWebView
        let status = NSTextField(wrappingLabelWithString: "正在启动 OpenNova…")
        let retry = NSButton(title: "重试", target: nil, action: nil)
        let settings = NSButton(title: "设置与诊断", target: nil, action: nil)
        let placeholder = NSStackView()
        var url: URL?

        init(title: String, frame: NSRect, configuration: WKWebViewConfiguration) {
            window = NSWindow(contentRect: .zero, styleMask: [.titled, .closable, .miniaturizable, .resizable],
                              backing: .buffered, defer: false)
            window.title = title
            window.tabbingMode = .disallowed
            window.isReleasedWhenClosed = false
            window.minSize = NSSize(width: min(320, frame.width), height: min(320, frame.height))
            window.setFrame(frame, display: false)
            web = WKWebView(frame: .zero, configuration: configuration)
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
        }
    }

    private let work: Page
    private let chat: Page
    private var origin: URL?
    private var runtimeID: String?
    private let onRetry: () -> Void
    private let onSettings: () -> Void

    init(screen: NSScreen, onRetry: @escaping () -> Void, onSettings: @escaping () -> Void) {
        let frame = screen.visibleFrame.insetBy(dx: 6, dy: 6)
        let gap: CGFloat = 8
        let width = frame.width - gap
        let right = min(max(360, floor(width * 0.31)), floor(width * 0.45), 560)
        let left = width - right
        let workConfig = WKWebViewConfiguration(), chatConfig = WKWebViewConfiguration()
        let store = WKWebsiteDataStore.default()
        workConfig.websiteDataStore = store
        chatConfig.websiteDataStore = store
        work = Page(title: "OpenNova · 工作台", frame: NSRect(x: frame.minX, y: frame.minY, width: left, height: frame.height), configuration: workConfig)
        chat = Page(title: "OpenNova · 对话", frame: NSRect(x: frame.minX + left + gap, y: frame.minY, width: right, height: frame.height), configuration: chatConfig)
        self.onRetry = onRetry
        self.onSettings = onSettings
        super.init()
        chat.web.configuration.userContentController.add(self, name: "openNovaWorkbench")
        for page in [work, chat] {
            page.web.navigationDelegate = self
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
        else { showBoth() }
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
    private func page(for webView: WKWebView) -> Page { webView === work.web ? work : chat }
    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.webView === chat.web, message.frameInfo.isMainFrame,
              let url = message.frameInfo.request.url, local(url), url.path == "/" || url.path.isEmpty else { return }
        if let request = message.body as? [String: String], request.count == 1,
           let id = request["taskId"], id.range(of: #"\A[A-Za-z0-9_-]{1,128}\z"#, options: .regularExpression) != nil,
           let entry = work.url, var target = URLComponents(url: entry, resolvingAgainstBaseURL: false) {
            target.fragment = "/tasks/all/" + id
            guard let destination = target.url else { return }
            if destination != work.web.url { work.web.load(URLRequest(url: destination)) }
        } else if (message.body as? String) != "open" { return }
        showWorkbench()
    }
    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = action.request.url else { decisionHandler(.cancel); return }
        if local(url) && action.targetFrame != nil { decisionHandler(.allow); return }
        if action.targetFrame == nil && local(url) && url.path == "/workbench" { showWorkbench() }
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
