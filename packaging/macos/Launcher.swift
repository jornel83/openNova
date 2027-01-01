import AppKit
import Darwin
import Foundation

private let nativeWindows = Bundle.main.object(forInfoDictionaryKey: "OpenNovaNativeWindows") as? Bool == true
private let bundleID = Bundle.main.bundleIdentifier ?? ""
private let trial = bundleID == "local.opennova.workbench-trial"
private let friendsBeta = bundleID == "local.opennova.friends-beta"
private let unified = nativeWindows && bundleID == "local.opennova.workbench-candidate"
private let edition = Bundle.main.object(forInfoDictionaryKey: "CFBundleDisplayName") as? String ?? "OpenNova"

// A profile is chosen once per application process. It is never a user path,
// a license, a development permission or a Spark identity.
enum DataSpace: String, CaseIterable {
    case main, beta, test

    var title: String {
        switch self {
        case .main: return "主空间"
        case .beta: return "旧 Beta 空间"
        case .test: return "测试空间"
        }
    }

    var webStore: UUID? {
        switch self {
        case .main: return nil // Preserve the original main site data.
        case .beta: return UUID(uuidString: "4d4c8165-ae41-4422-9fc9-46f474f2e194")!
        case .test: return UUID(uuidString: "a0e884d3-e33d-47b0-9097-aa9876fe73e9")!
        }
    }

    static var preference: URL {
        accountHome.appendingPathComponent("Library/Application Support/OpenNova Data Space")
    }

    static func load(from file: URL) throws -> DataSpace {
        let fd = open(file.path, O_RDONLY | O_NONBLOCK | O_NOFOLLOW)
        if fd == -1 && errno == ENOENT { return .main }
        guard fd >= 0 else { throw POSIXError(.EACCES) }
        defer { close(fd) }
        var info = stat()
        var buffer = [UInt8](repeating: 0, count: 5)
        guard fstat(fd, &info) == 0, info.st_mode & S_IFMT == S_IFREG,
              info.st_nlink == 1, info.st_uid == getuid(), info.st_mode & 0o022 == 0,
              info.st_size == 4, Darwin.read(fd, &buffer, 5) == 4,
              let value = DataSpace(rawValue: String(decoding: buffer.prefix(4), as: UTF8.self))
        else { throw POSIXError(.EINVAL) }
        return value
    }

    func save(to file: URL) throws {
        let parent = file.deletingLastPathComponent()
        try FileManager.default.createDirectory(at: parent, withIntermediateDirectories: true)
        // Replace a preference in the same directory, never follow an alias
        // or modify any file in a workspace or credential store.
        let temp = parent.appendingPathComponent(".opennova-" + UUID().uuidString)
        let fd = open(temp.path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600)
        guard fd >= 0 else { throw POSIXError(.EACCES) }
        defer { close(fd); unlink(temp.path) }
        let bytes = Array(rawValue.utf8)
        guard bytes.withUnsafeBytes({ Darwin.write(fd, $0.baseAddress, $0.count) }) == bytes.count,
              fsync(fd) == 0, rename(temp.path, file.path) == 0 else { throw POSIXError(.EIO) }
    }
}

private let accountHome = URL(fileURLWithPath: String(cString: getpwuid(getuid()).pointee.pw_dir),
                              isDirectory: true)

// Node processes NODE_OPTIONS before runner.mjs can filter its environment.
// Only a read-only diagnostic can use a caller's synthetic HOME.
private func controllerEnvironment(diagnose: Bool = false) -> [String: String] {
    let inherited = ProcessInfo.processInfo.environment
    guard friendsBeta || unified else { return inherited }
    return packagedEnvironment(inherited, diagnose: diagnose)
}

func packagedEnvironment(_ inherited: [String: String], diagnose: Bool) -> [String: String] {
    let pass = ["LANG", "LC_ALL", "LC_CTYPE", "TZ"]
    var env = inherited.filter { pass.contains($0.key) }
    env["HOME"] = diagnose ? (inherited["HOME"] ?? "/nonexistent/opennova-preflight") : accountHome.path
    env["USER"] = NSUserName()
    env["LOGNAME"] = NSUserName()
    var temp = [CChar](repeating: 0, count: Int(PATH_MAX))
    let size = confstr(_CS_DARWIN_USER_TEMP_DIR, &temp, temp.count)
    if size > 0, size <= temp.count { env["TMPDIR"] = String(cString: temp) }
    env["PATH"] = "/usr/bin:/bin:/usr/sbin:/sbin"
    return env
}

// Probe before AppKit creates a window or a controller. The directory can stay
// on disk indefinitely. Only the driver's live kernel lock blocks a launch.
enum UpgradeLaunchGate {
    static func blocked(at directory: URL) throws -> Bool {
        let fd = open(directory.path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_NONBLOCK | O_SHLOCK)
        if fd >= 0 { close(fd); return false }
        let code = errno
        if code == ENOENT { return false }
        if code == EWOULDBLOCK { return true }
        throw NSError(domain: NSPOSIXErrorDomain, code: Int(code))
    }

    @MainActor static func redirectIfNeeded() -> Bool {
        guard bundleID == "local.opennova.workbench-candidate" else { return false }
        let gate = accountHome
            .appendingPathComponent("Library/Application Support/OpenNova Workbench Candidate/feature-upgrades/.launch-lock")
        do {
            guard try blocked(at: gate) else { return false }
            DistributedNotificationCenter.default().postNotificationName(
                Notification.Name("com.opennova.upgrade.showProgress"), object: nil, userInfo: nil, deliverImmediately: true)
        } catch {
            let alert = NSAlert()
            alert.messageText = "无法检查 OpenNova 升级状态"
            alert.informativeText = "请检查升级目录的访问权限后再打开工作台。\n" + error.localizedDescription
            alert.runModal()
        }
        return true
    }
}

private func runnerArguments(_ runner: URL, space: DataSpace, diagnose: Bool = false) -> [String] {
    var arguments = [runner.path]
    if nativeWindows { arguments.append("--native-windows") }
    if nativeWindows || friendsBeta || bundleID.hasPrefix("local.opennova.workbench-") {
        arguments.append("--bundle-id=" + bundleID)
    }
    if unified { arguments.append("--data-profile=" + space.rawValue) }
    if diagnose { arguments.append("--diagnose") }
    return arguments
}

private func row(_ views: [NSView]) -> NSStackView {
    let stack = NSStackView(views: views)
    stack.orientation = .horizontal
    stack.alignment = .centerY
    stack.spacing = 10
    return stack
}

final class ConnectionSettings: NSObject, NSTextFieldDelegate {
    private enum Mode: String, CaseIterable {
        case system, direct, manual

        var title: String {
            switch self {
            case .system: return "跟随系统"
            case .direct: return "直接连接"
            case .manual: return "手动配置"
            }
        }

        var hint: String {
            switch self {
            case .system: return "默认使用 macOS 的 HTTP/HTTPS 代理并自动更新。无代理时直连，不读取浏览器插件。"
            case .direct: return "OpenNova 不使用应用层代理。系统 VPN 仍可能影响连接。"
            case .manual: return "请填写 HTTP/HTTPS 代理地址，不要包含账号或密码。"
            }
        }
    }

    let view = NSStackView()
    let modeControl = NSSegmentedControl(labels: Mode.allCases.map(\.title), trackingMode: .selectOne, target: nil, action: nil)
    let proxyField = NSTextField()
    let testButton = NSButton(title: "测试连接", target: nil, action: nil)
    let asrKey = NSSecureTextField()
    let ttsKey = NSSecureTextField()
    let saveButton = NSButton(title: "保存设置", target: nil, action: nil)
    let testResult = NSTextField(wrappingLabelWithString: "")
    let saveResult = NSTextField(wrappingLabelWithString: "")
    private let hint = NSTextField(wrappingLabelWithString: "")
    private let addressRow: NSStackView
    private let send: (String, [String: Any]) -> Bool
    private var loaded = false
    private var testID: String?
    private let saving = StartupDeadline<NSObject>()
    // Controller errors are shared by several operations. Accept a subsequent
    // save acknowledgement until the user starts editing a new draft.
    private var submitted = false
    private var mode: Mode { Mode.allCases[modeControl.selectedSegment] }
    private var address: String {
        mode == .manual ? proxyField.stringValue.trimmingCharacters(in: .whitespacesAndNewlines) : ""
    }

    init(send: @escaping (String, [String: Any]) -> Bool) {
        self.send = send
        func fieldRow(_ title: String, _ field: NSTextField) -> NSStackView {
            let label = NSTextField(labelWithString: title)
            label.widthAnchor.constraint(equalToConstant: 104).isActive = true
            field.setAccessibilityLabel(title)
            field.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
            field.heightAnchor.constraint(equalToConstant: 25).isActive = true
            return row([label, field])
        }
        addressRow = fieldRow("代理地址", proxyField)
        super.init()
        let title = NSTextField(labelWithString: "网络代理")
        title.font = .systemFont(ofSize: 14, weight: .semibold)
        title.widthAnchor.constraint(equalToConstant: 104).isActive = true
        modeControl.setAccessibilityLabel(title.stringValue)
        modeControl.segmentDistribution = .fillEqually
        modeControl.setContentHuggingPriority(.defaultLow, for: .horizontal)
        modeControl.selectedSegment = 0
        modeControl.target = self
        modeControl.action = #selector(proxyChanged)
        proxyField.placeholderString = "例如 http://127.0.0.1:7897"
        proxyField.delegate = self
        asrKey.delegate = self
        ttsKey.delegate = self
        testButton.target = self
        testButton.action = #selector(testConnection)
        saveButton.target = self
        saveButton.action = #selector(save)
        let keyNote = NSTextField(wrappingLabelWithString: "语音密钥仅保存在本机，留空保留已有密钥。修改后请重新开启语音。")
        for label in [hint, testResult, keyNote, saveResult] {
            label.font = .systemFont(ofSize: 12)
            label.textColor = .secondaryLabelColor
            label.setContentCompressionResistancePriority(.required, for: .vertical)
        }
        saveResult.setContentHuggingPriority(.defaultLow, for: .horizontal)
        let separator = NSBox()
        separator.boxType = .separator
        view.orientation = .vertical
        view.alignment = .leading
        view.spacing = 7
        for part in [row([title, modeControl, testButton]), addressRow, hint, testResult, separator,
                     fieldRow("豆包 ASR 密钥", asrKey), fieldRow("豆包 TTS 密钥", ttsKey), keyNote,
                     row([saveButton, saveResult])] {
            view.addArrangedSubview(part)
            part.widthAnchor.constraint(equalTo: view.widthAnchor).isActive = true
        }
        view.setCustomSpacing(12, after: testResult)
        view.setCustomSpacing(12, after: separator)
        refreshMode()
        refreshControls()
    }

    private func refreshControls() {
        let editable = loaded && !saving.isWaiting
        for control in [modeControl, proxyField, asrKey, ttsKey, saveButton] as [NSControl] {
            control.isEnabled = editable
        }
        testButton.isEnabled = editable && testID == nil
    }

    private func refreshMode() {
        addressRow.isHidden = mode != .manual
        hint.stringValue = mode.hint
        testID = nil
        testResult.stringValue = "测试仅检查 OpenAI 登录服务的连通性，不会登录或保存设置。"
        testResult.textColor = .secondaryLabelColor
    }

    func receiveSettings(_ event: [String: Any]) {
        guard !loaded || submitted else { return }
        let address = (event["proxy"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let selected = (event["proxyMode"] as? String).flatMap(Mode.init) ?? (address.isEmpty ? .system : .manual)
        let saved = submitted
        let sameProxy = selected == mode && (mode != .manual || self.address == address)
        guard !saved || saving.isWaiting || sameProxy else { return }
        saving.cancel()
        submitted = false
        modeControl.selectedSegment = Mode.allCases.firstIndex(of: selected)!
        if !loaded || selected == .manual || !address.isEmpty {
            proxyField.stringValue = Self.validAddress(address) ? address : ""
        }
        loaded = true
        asrKey.placeholderString = event["hasAsrKey"] as? Bool == true ? "已保存，留空保留" : "豆包 ASR API Key"
        ttsKey.placeholderString = event["hasTtsKey"] as? Bool == true ? "已保存，留空保留" : "选填，可使用 ASR 密钥的 TTS 权限"
        if saved {
            asrKey.stringValue = ""
            ttsKey.stringValue = ""
        }
        saveResult.stringValue = saved ? "已保存，新的网络请求将使用当前设置。" : "保存后对当前空间的新请求生效。"
        saveResult.textColor = .secondaryLabelColor
        if !saved || !sameProxy { refreshMode() }
        refreshControls()
    }

    func disconnected() {
        loaded = false
        submitted = false
        saving.cancel()
        refreshMode()
        refreshControls()
        saveResult.stringValue = "控制器已断开，请重新启动服务后再试。"
    }

    func saveFailed() {
        guard saving.isWaiting else { return }
        saving.cancel()
        saveResult.stringValue = "未能确认保存，请检查设置后重试。"
        saveResult.textColor = .systemRed
        refreshControls()
    }

    private func edited() {
        submitted = false
        saveResult.stringValue = "尚未保存。保存后对当前空间的新请求生效。"
        saveResult.textColor = .secondaryLabelColor
    }

    @objc private func proxyChanged() {
        refreshMode()
        refreshControls()
        edited()
    }

    func controlTextDidChange(_ notification: Notification) {
        if notification.object as? NSTextField === proxyField { proxyChanged() }
        else { edited() }
    }

    private static func validAddress(_ value: String) -> Bool {
        guard value.utf8.count <= 2048, let url = URLComponents(string: value),
              ["http", "https"].contains(url.scheme?.lowercased() ?? ""),
              url.host?.isEmpty == false, url.user == nil, url.password == nil,
              url.path.isEmpty || url.path == "/", url.query == nil, url.fragment == nil,
              (1...65535).contains(url.port ?? 80) else { return false }
        return true
    }

    private func parameters() -> [String: Any]? {
        guard mode != .manual || Self.validAddress(address) else {
            testResult.stringValue = "请检查代理地址。仅支持 HTTP/HTTPS 主机和端口，不能包含账号、密码、路径或参数。"
            testResult.textColor = .systemRed
            return nil
        }
        return ["proxyMode": mode.rawValue, "proxy": address]
    }

    @objc func testConnection() {
        guard testButton.isEnabled, var message = parameters() else { return }
        let id = UUID().uuidString
        message["requestId"] = id
        testID = id
        refreshControls()
        testResult.stringValue = "正在测试 OpenAI 登录服务…"
        testResult.textColor = .secondaryLabelColor
        guard send("test-proxy", message) else {
            finishTest(ok: false, text: "无法发送测试请求，请检查服务状态。")
            return
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 30) { [weak self] in
            guard let self, self.testID == id else { return }
            self.finishTest(ok: false, text: "测试超时，请检查网络后重试。")
        }
    }

    func receiveTest(_ event: [String: Any]) {
        guard let testID, event["requestId"] as? String == testID else { return }
        // The runner returns a short, sanitized diagnosis. Never log a test payload.
        guard let ok = event["ok"] as? Bool, let text = event["text"] as? String,
              !text.isEmpty, text.count <= 240,
              text.range(of: #"(?i)[\r\n@?]|://|bearer\s|authorization:|password=|token="#, options: .regularExpression) == nil
        else { finishTest(ok: false, text: "未收到有效的测试结果，请重试。"); return }
        finishTest(ok: ok, text: text)
    }

    private func finishTest(ok: Bool, text: String) {
        testID = nil
        testResult.stringValue = (ok ? "连接成功 · " : "连接失败 · ") + text
        testResult.textColor = ok ? .labelColor : .systemRed
        refreshControls()
    }

    @objc func save() {
        guard saveButton.isEnabled, var message = parameters() else { return }
        message["asrKey"] = asrKey.stringValue
        message["ttsKey"] = ttsKey.stringValue
        submitted = true
        saving.begin(NSObject(), seconds: 15) { [weak self] in
            self?.saveResult.stringValue = "保存确认超时，请重试。"
            self?.refreshControls()
        }
        saveResult.stringValue = "正在保存…"
        saveResult.textColor = .secondaryLabelColor
        refreshControls()
        if !send("save-settings", message) {
            submitted = false
            saveFailed()
        }
    }
}

// Keep controls at their natural height when the diagnostics window is short.
private final class SettingsDocument: NSView {
    override var isFlipped: Bool { true }
}

private func settingsViewport(_ stack: NSStackView) -> NSScrollView {
    let scroll = NSScrollView()
    scroll.drawsBackground = false
    scroll.hasVerticalScroller = true
    scroll.autohidesScrollers = true
    let document = SettingsDocument()
    document.translatesAutoresizingMaskIntoConstraints = false
    scroll.documentView = document
    let clip = scroll.contentView
    stack.translatesAutoresizingMaskIntoConstraints = false
    document.addSubview(stack)
    let fit = document.heightAnchor.constraint(equalTo: clip.heightAnchor)
    fit.priority = .defaultLow
    NSLayoutConstraint.activate([
        document.topAnchor.constraint(equalTo: clip.topAnchor),
        document.leadingAnchor.constraint(equalTo: clip.leadingAnchor),
        document.widthAnchor.constraint(equalTo: clip.widthAnchor),
        document.heightAnchor.constraint(greaterThanOrEqualTo: clip.heightAnchor), fit,
        stack.topAnchor.constraint(equalTo: document.topAnchor, constant: 20),
        stack.bottomAnchor.constraint(equalTo: document.bottomAnchor, constant: -20),
        stack.leadingAnchor.constraint(equalTo: document.leadingAnchor, constant: 24),
        stack.trailingAnchor.constraint(equalTo: document.trailingAnchor, constant: -24)
    ])
    return scroll
}

final class OpenNovaDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate {
    private var window: NSWindow!
    private var aboutWindow: NSWindow?
    private var product: ProductWindows?
    private let statusLabel = NSTextField(wrappingLabelWithString: "正在准备 OpenNova…")
    private lazy var settings = ConnectionSettings { [weak self] action, extra in
        self?.send(action, extra: extra) ?? false
    }
    private let logView = NSTextView()
    private var controller: Process?
    private var controllerInput: FileHandle?
    private let controllerDeadline = StartupDeadline<Process>()
    private var controllerIssue: String?
    private var retryOnExit = false
    private final class ControllerOutput { var buffer = Data() }
    private var currentOutput: ControllerOutput?
    private let outputQueue = DispatchQueue(label: "local.opennova.controller-output")
    private var pendingTermination = false
    private var logsURL: URL?
    private var dataURL: URL?
    private var runnerURL: URL
    private var nodeURL: URL
    private var statusItem: NSStatusItem?

    private let space: DataSpace
    private var nextSpace: DataSpace
    private let spaceMenu = NSMenu(title: "数据空间")

    init(space: DataSpace) {
        self.space = space
        self.nextSpace = space
        if !nativeWindows {
            let fallback = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Application Support/OpenNova")
            let data = ProcessInfo.processInfo.environment["OPENNOVA_APP_DATA"].map { URL(fileURLWithPath: $0) } ?? fallback
            dataURL = data
            logsURL = data.appendingPathComponent("logs")
        }
        let resources = Bundle.main.resourceURL!
        runnerURL = resources.appendingPathComponent("app/packaging/macos/runner.mjs")
        nodeURL = resources.appendingPathComponent("runtime/bin/node")
        super.init()
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        setupMenu()
        buildWindow()
        if nativeWindows, let screen = NSScreen.main ?? NSScreen.screens.first {
            product = ProductWindows(screen: screen, storeID: space.webStore,
                                     spaceTitle: unified && space != .main ? space.title : nil,
                                     onRetry: { [weak self] in self?.startService() },
                                     onSettings: { [weak self] in self?.showWindow() })
            product?.showWorkbench()
        }
        launchController()
        NSApp.activate(ignoringOtherApps: true)
    }

    private func setupMenu() {
        let menu = NSMenu()
        let root = NSMenuItem()
        let app = NSMenu()
        app.addItem(withTitle: "关于 " + edition, action: #selector(showAbout), keyEquivalent: "").target = self
        app.addItem(NSMenuItem.separator())
        app.addItem(withTitle: nativeWindows ? "设置与诊断…" : "显示 OpenNova 控制面板", action: #selector(showWindow), keyEquivalent: nativeWindows ? "," : "0").target = self
        if unified {
            let item = app.addItem(withTitle: "数据空间", action: nil, keyEquivalent: "")
            item.submenu = spaceMenu
            updateSpaceMenu()
        }
        app.addItem(NSMenuItem.separator())
        app.addItem(withTitle: "隐藏 OpenNova", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        app.addItem(NSMenuItem.separator())
        app.addItem(withTitle: "退出 OpenNova", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        root.submenu = app
        menu.addItem(root)
        let editRoot = NSMenuItem()
        let edit = NSMenu(title: "编辑")
        edit.addItem(withTitle: "撤销", action: Selector(("undo:")), keyEquivalent: "z")
        let redo = edit.addItem(withTitle: "重做", action: Selector(("redo:")), keyEquivalent: "z")
        redo.keyEquivalentModifierMask = [.command, .shift]
        edit.addItem(NSMenuItem.separator())
        edit.addItem(withTitle: "剪切", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        edit.addItem(withTitle: "复制", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        edit.addItem(withTitle: "粘贴", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        edit.addItem(withTitle: "全选", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        editRoot.submenu = edit
        menu.addItem(editRoot)
        if nativeWindows {
            let root = NSMenuItem(), windows = NSMenu(title: "窗口")
            windows.addItem(withTitle: "显示工作台", action: #selector(openWorkbench), keyEquivalent: "1").target = self
            windows.addItem(withTitle: "显示对话", action: #selector(openChat), keyEquivalent: "2").target = self
            windows.addItem(NSMenuItem.separator())
            windows.addItem(withTitle: "关闭窗口", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
            windows.addItem(withTitle: "最小化", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
            root.submenu = windows
            menu.addItem(root)
            NSApp.windowsMenu = windows
        }
        NSApp.mainMenu = menu
        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        statusItem?.button?.title = nativeWindows ? edition : "Nova"
        let statusMenu = NSMenu()
        if nativeWindows {
            statusMenu.addItem(withTitle: "打开 OpenNova 工作台", action: #selector(openWorkbench), keyEquivalent: "").target = self
        }
        statusMenu.addItem(withTitle: "打开 OpenNova 对话", action: #selector(openChat), keyEquivalent: "").target = self
        statusMenu.addItem(withTitle: "关于 " + edition, action: #selector(showAbout), keyEquivalent: "").target = self
        statusMenu.addItem(withTitle: nativeWindows ? "设置与诊断…" : "显示控制面板", action: #selector(showWindow), keyEquivalent: "").target = self
        statusMenu.addItem(NSMenuItem.separator())
        statusMenu.addItem(withTitle: "退出 OpenNova", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "")
        statusItem?.menu = statusMenu
    }

    private func updateSpaceMenu() {
        spaceMenu.removeAllItems()
        spaceMenu.addItem(withTitle: "当前使用" + space.title, action: nil, keyEquivalent: "")
        spaceMenu.addItem(.separator())
        for option in DataSpace.allCases {
            let selected = nextSpace == option
            let pending = selected && nextSpace != space
            let item = spaceMenu.addItem(withTitle: option.title + (pending ? "（下次启动）" : ""),
                                         action: #selector(selectSpace(_:)), keyEquivalent: "")
            item.target = self
            item.state = selected ? .on : .off
            item.representedObject = option.rawValue
        }
    }

    @MainActor @objc private func selectSpace(_ item: NSMenuItem) {
        guard unified, !pendingTermination, let raw = item.representedObject as? String,
              let choice = DataSpace(rawValue: raw), choice != nextSpace else { return }
        let alert = NSAlert()
        alert.messageText = "下次启动使用\(choice.title)？"
        let note: String
        switch choice {
        case .main: note = "打开原正式版的项目、账号和生成记录。"
        case .beta: note = "直接打开原 OpenNova Beta 的项目、账号和生成记录。请先完全退出旧 Beta。"
        case .test: note = "测试空间独立保存设置和项目，首次使用时为空。实际生成仍会消耗所选账号的额度。"
        }
        alert.informativeText = note + "\n\n当前窗口仍使用\(space.title)。不会复制项目或登录凭据。各空间打开同一外部项目时，修改的是同一份文件。\n\n请先保存工作，等待任务完成或保留回执，再按 ⌘Q 完全退出并重新打开。"
        alert.addButton(withTitle: "设为下次启动空间")
        alert.addButton(withTitle: "取消").keyEquivalent = "\u{1b}"
        guard alert.runModal() == .alertFirstButtonReturn, !pendingTermination,
              !UpgradeLaunchGate.redirectIfNeeded() else { return }
        do {
            try choice.save(to: DataSpace.preference)
            nextSpace = choice
            updateSpaceMenu()
        } catch {
            let failure = NSAlert()
            failure.messageText = "未能保存数据空间选择"
            failure.informativeText = "请检查个人应用支持目录的写入权限，当前数据空间保持不变。"
            failure.runModal()
        }
    }

    @objc private func showAbout() {
        if aboutWindow == nil {
            let panel = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 280, height: friendsBeta ? 248 : 208),
                                 styleMask: [.titled, .closable, .miniaturizable, .fullSizeContentView],
                                 backing: .buffered, defer: false)
            panel.title = "关于 " + edition
            panel.titleVisibility = .hidden
            panel.titlebarAppearsTransparent = true
            panel.isReleasedWhenClosed = false
            panel.isMovableByWindowBackground = true
            let icon = NSImageView(image: NSApp.applicationIconImage)
            icon.imageScaling = .scaleProportionallyUpOrDown
            let name = NSTextField(labelWithString: edition)
            name.font = .systemFont(ofSize: 16, weight: .semibold)
            let stack = NSStackView(views: [icon, name])
            stack.orientation = .vertical
            stack.alignment = .centerX
            stack.spacing = 2
            stack.setCustomSpacing(7, after: icon)
            stack.setCustomSpacing(11, after: name)
            func addLine(_ text: String) {
                let label = NSTextField(labelWithString: text)
                label.font = .systemFont(ofSize: 12)
                label.isSelectable = true
                label.focusRingType = .none
                stack.addArrangedSubview(label)
            }
            if let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String {
                addLine("版本 " + version)
            }
            if let day = Bundle.main.object(forInfoDictionaryKey: "OpenNovaReleaseDate") as? String {
                let parts = day.split(separator: "-").compactMap { Int($0) }
                if parts.count == 3 { addLine("发布于 \(parts[0])年\(parts[1])月\(parts[2])日") }
            }
            if friendsBeta {
                let music = button("音乐生成 · ACE Music ↗", #selector(openAceMusic))
                music.bezelStyle = .inline
                stack.addArrangedSubview(music)
            }
            let content = panel.contentView!
            stack.translatesAutoresizingMaskIntoConstraints = false
            content.addSubview(stack)
            NSLayoutConstraint.activate([
                icon.widthAnchor.constraint(equalToConstant: 62),
                icon.heightAnchor.constraint(equalToConstant: 62),
                stack.centerXAnchor.constraint(equalTo: content.centerXAnchor),
                stack.centerYAnchor.constraint(equalTo: content.centerYAnchor, constant: 9)
            ])
            panel.center()
            aboutWindow = panel
        }
        aboutWindow?.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
    }

    private func button(_ title: String, _ action: Selector) -> NSButton {
        let button = NSButton(title: title, target: self, action: action)
        button.bezelStyle = .rounded
        return button
    }

    private func buildWindow() {
        window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 680, height: 760),
                          styleMask: [.titled, .closable, .miniaturizable, .resizable], backing: .buffered, defer: false)
        window.title = nativeWindows ? (friendsBeta ? edition : trial ? "OpenNova 试用版" : "OpenNova · " + space.title) + " · 设置与诊断" : "OpenNova · 内部测试版"
        window.contentMinSize = NSSize(width: 560, height: 460)
        window.delegate = self
        window.isReleasedWhenClosed = false
        window.center()
        window.contentView = makeSettingsContent(settings)
        if !nativeWindows { window.makeKeyAndOrderFront(nil) }
    }

    func makeSettingsContent(_ settings: ConnectionSettings) -> NSScrollView {
        let title = NSTextField(labelWithString: edition)
        title.font = .systemFont(ofSize: 30, weight: .semibold)
        let intro = NSTextField(wrappingLabelWithString: "在这台 Mac 上登录、配置并启动你的助手。首次启动使用文字模式，语音由对话窗口中的开关控制。")
        intro.textColor = .secondaryLabelColor
        intro.font = .systemFont(ofSize: 13)
        statusLabel.font = .systemFont(ofSize: 13, weight: .medium)
        statusLabel.textColor = .secondaryLabelColor
        let instructions = NSTextField(wrappingLabelWithString: "首次使用：① 登录 ChatGPT  ② 启动服务并打开对话  ③ 配对 Chrome 扩展。\n需要语音时保存下方密钥，再到对话窗口点击“开启语音”。")
        if nativeWindows { instructions.stringValue = "首次对话请先登录 ChatGPT。浏览器扩展用于外部网页协作，可按需配对。" }
        instructions.font = .systemFont(ofSize: 13)
        let footer = NSTextField(wrappingLabelWithString: "关闭此窗口会保留服务；使用“退出 OpenNova”停止本次启动的服务。浏览器需安装 Google Chrome。")
        if nativeWindows {
            footer.stringValue = (trial ? "试用版单独保存数据，不会导入原版账号和历史。" : "同一通道的候选版共用数据目录。") + "按 ⌘Q 可退出并停止服务。"
        }
        footer.font = .systemFont(ofSize: 11)
        footer.textColor = .secondaryLabelColor
        let logTitle = NSTextField(labelWithString: "运行状态")
        logTitle.font = .systemFont(ofSize: 13, weight: .medium)
        let scroll = NSScrollView()
        scroll.borderType = .bezelBorder
        scroll.hasVerticalScroller = true
        scroll.autohidesScrollers = true
        logView.isEditable = false
        logView.isSelectable = true
        logView.font = .monospacedSystemFont(ofSize: 11, weight: .regular)
        logView.textContainerInset = NSSize(width: 8, height: 8)
        logView.autoresizingMask = [.width]
        logView.isVerticallyResizable = true
        logView.isHorizontallyResizable = false
        logView.textContainer?.widthTracksTextView = true
        scroll.documentView = logView
        scroll.heightAnchor.constraint(greaterThanOrEqualToConstant: 100).isActive = true
        var views: [NSView] = [title, intro, statusLabel]
        if friendsBeta {
            intro.stringValue = "在工作台的 Spark 连接设置中输入专属邀请码，即可使用本地图片、视频和音乐生成。"
            instructions.stringValue = "在工作台「设置 → 模型」中可授权自己的 ChatGPT 账号。Spark 快速创作只需邀请码。"
            footer.stringValue = "内测版单独保存项目和设备授权。按 ⌘Q 完全退出后，可用新版 DMG 手动更新。"
            views += [
                row([button("启动服务", #selector(startService)), button("打开工作台", #selector(openWorkbench)), button("停止服务", #selector(stopService))]),
                instructions
            ]
        } else {
            views += [
                row([button("启动服务", #selector(startService)), button("打开 OpenNova 对话", #selector(openChat)), button("停止服务", #selector(stopService))]),
                row([button("登录 ChatGPT", #selector(authorize)), button("连接浏览器扩展", #selector(pairBrowser))]),
                instructions, settings.view
            ]
        }
        logTitle.widthAnchor.constraint(equalToConstant: 104).isActive = true
        let logs = row([logTitle, button("打开数据目录", #selector(openData)), button("打开日志", #selector(openLogs))])
        let stack = NSStackView(views: views + [logs, scroll, footer])
        stack.orientation = .vertical
        stack.alignment = .leading
        stack.spacing = 9
        stack.setCustomSpacing(16, after: instructions)
        for item in [intro, statusLabel, instructions, footer, scroll, logs] as [NSView] {
            item.widthAnchor.constraint(equalTo: stack.widthAnchor).isActive = true
        }
        if !friendsBeta {
            settings.view.widthAnchor.constraint(equalTo: stack.widthAnchor).isActive = true
            stack.setCustomSpacing(16, after: settings.view)
        }
        return settingsViewport(stack)
    }

    private func launchController() {
        guard !pendingTermination else { return }
        controllerIssue = nil
        retryOnExit = false
        product?.serviceStatus("starting", text: "正在启动 OpenNova…")
        guard FileManager.default.isExecutableFile(atPath: nodeURL.path), FileManager.default.fileExists(atPath: runnerURL.path) else {
            statusLabel.stringValue = "安装文件不完整，请重新复制 OpenNova.app。"
            product?.serviceStatus("failed", text: statusLabel.stringValue)
            return
        }
        let process = Process()
        let input = Pipe(), output = Pipe(), errors = Pipe()
        let stream = ControllerOutput()
        currentOutput = stream
        process.executableURL = nodeURL
        process.arguments = runnerArguments(runnerURL, space: space)
        process.standardInput = input
        process.standardOutput = output
        process.standardError = errors
        process.environment = controllerEnvironment()
        process.currentDirectoryURL = runnerURL.deletingLastPathComponent()
        output.fileHandleForReading.readabilityHandler = { [weak self] handle in
            let data = handle.availableData
            guard !data.isEmpty else { handle.readabilityHandler = nil; return }
            self?.outputQueue.async { [weak self] in self?.consume(data, from: stream) }
        }
        errors.fileHandleForReading.readabilityHandler = { [weak self] handle in
            let data = handle.availableData
            guard !data.isEmpty else { handle.readabilityHandler = nil; return }
            let text = String(decoding: data, as: UTF8.self)
            DispatchQueue.main.async { [weak self] in self?.appendLog(text) }
        }
        process.terminationHandler = { [weak self] child in
            DispatchQueue.main.async {
                guard let self, self.controller === child else { return }
                self.controllerDeadline.cancel()
                self.controller = nil
                self.controllerInput = nil
                if !friendsBeta { self.settings.disconnected() }
                if self.pendingTermination { NSApp.reply(toApplicationShouldTerminate: true) }
                else if self.retryOnExit { self.launchController() }
                else {
                    self.statusLabel.stringValue = self.controllerIssue ?? "应用控制器已退出（\(child.terminationStatus)）。请重试或打开「设置与诊断」。"
                    self.product?.serviceStatus("failed", text: self.statusLabel.stringValue)
                }
            }
        }
        do {
            try process.run()
            controller = process
            controllerInput = input.fileHandleForWriting
            // Until the first status arrives, the runner may not yet have armed
            // its own Bot deadline. Only retry this child on explicit user action.
            if nativeWindows {
                controllerDeadline.begin(process, seconds: 15) { [weak self] in
                    guard let self, !self.pendingTermination else { return }
                    let message = "应用控制器启动超时。请重试或打开「设置与诊断」。"
                    self.controllerIssue = message
                    self.statusLabel.stringValue = message
                    self.appendLog(message)
                    self.product?.serviceStatus("failed", text: message)
                }
            }
        } catch {
            statusLabel.stringValue = "无法启动 OpenNova。"
            product?.serviceStatus("failed", text: statusLabel.stringValue)
            appendLog(error.localizedDescription)
        }
    }

    private func consume(_ data: Data, from stream: ControllerOutput) {
        stream.buffer.append(data)
        while let newline = stream.buffer.firstIndex(of: 10) {
            let line = Data(stream.buffer[..<newline])
            stream.buffer.removeSubrange(...newline)
            if let event = try? JSONSerialization.jsonObject(with: line) as? [String: Any] {
                DispatchQueue.main.async { [weak self] in
                    guard let self, self.currentOutput === stream, !self.retryOnExit else { return }
                    // A startup error can be delivered just after child termination.
                    if self.controller != nil { self.receive(event) }
                    else if event["type"] as? String == "error", let text = event["text"] as? String {
                        self.appendLog(text)
                        self.product?.serviceStatus("failed", text: text)
                    }
                }
            } else if !line.isEmpty {
                let text = String(decoding: line, as: UTF8.self)
                DispatchQueue.main.async { [weak self] in self?.appendLog(text) }
            }
        }
        if stream.buffer.count > 1_000_000 { stream.buffer.removeAll() }
    }

    private func receive(_ event: [String: Any]) {
        switch event["type"] as? String {
        case "status":
            controllerDeadline.cancel()
            controllerIssue = nil
            let state = event["state"] as? String ?? "failed"
            statusLabel.stringValue = event["text"] as? String ?? ""
            statusLabel.textColor = state == "ready" ? .systemGreen : .secondaryLabelColor
            product?.serviceStatus(state, text: statusLabel.stringValue,
                                   url: (event["url"] as? String).flatMap { URL(string: $0) },
                                   runtime: event["runtimeId"] as? String)
        case "settings":
            if !friendsBeta { settings.receiveSettings(event) }
        case "proxy-test":
            if !friendsBeta { settings.receiveTest(event) }
        case "paths":
            if let path = event["data"] as? String { dataURL = URL(fileURLWithPath: path) }
            if let path = event["logs"] as? String { logsURL = URL(fileURLWithPath: path) }
        case "pairing" where !friendsBeta: showPairing(event)
        case "open-url" where !friendsBeta:
            if let raw = event["url"] as? String, let url = URL(string: raw), url.scheme == "http", url.host == "127.0.0.1", url.path == "/login" {
                NSWorkspace.shared.open(url)
            }
        case "notice":
            appendLog(event["text"] as? String ?? "")
        case "error":
            if !friendsBeta { settings.saveFailed() }
            let message = event["text"] as? String ?? "操作未完成。"
            if controllerDeadline.isWaiting { controllerIssue = message }
            appendLog(message)
            statusLabel.stringValue = message
            statusLabel.textColor = .systemOrange
        default: appendLog(event["text"] as? String ?? "")
        }
    }

    private func appendLog(_ text: String) {
        guard !text.isEmpty else { return }
        let stamp = DateFormatter.localizedString(from: Date(), dateStyle: .none, timeStyle: .medium)
        logView.textStorage?.append(NSAttributedString(string: "[\(stamp)] \(text)\n", attributes: [.font: NSFont.monospacedSystemFont(ofSize: 11, weight: .regular), .foregroundColor: NSColor.textColor]))
        if logView.string.utf16.count > 80000 {
            logView.textStorage?.deleteCharacters(in: NSRange(location: 0, length: logView.string.utf16.count - 60000))
        }
        logView.scrollToEndOfDocument(nil)
    }

    @discardableResult private func send(_ action: String, extra: [String: Any] = [:]) -> Bool {
        guard let input = controllerInput, controller?.isRunning == true else {
            statusLabel.stringValue = "控制器未运行，请退出并重新打开应用。"
            return false
        }
        var message = extra
        message["action"] = action
        do {
            var data = try JSONSerialization.data(withJSONObject: message)
            data.append(10)
            try input.write(contentsOf: data)
            return true
        } catch {
            appendLog("无法发送应用操作，请重新打开 OpenNova。")
            return false
        }
    }

    private func showPairing(_ event: [String: Any]) {
        let code = event["code"] as? String ?? ""
        let service = event["url"] as? String ?? ""
        let extensionPath = event["extensionPath"] as? String ?? ""
        let alert = NSAlert()
        alert.messageText = "连接 Chrome 扩展"
        alert.informativeText = "在 Chrome 打开 chrome://extensions，开启开发者模式，点击“加载已解压的扩展程序”并选择扩展目录。\n\n在扩展的选项页面填入服务地址和一次性配对码。配对码有效期 60 秒；过期后重新点击“连接浏览器扩展”。"
        let details = NSTextView(frame: NSRect(x: 0, y: 0, width: 500, height: 130))
        details.isEditable = false
        details.isSelectable = true
        details.font = .monospacedSystemFont(ofSize: 11, weight: .regular)
        details.string = "服务地址：\(service)\n\n配对码：\(code)\n\n扩展目录：\(extensionPath)"
        alert.accessoryView = details
        alert.addButton(withTitle: "复制配对码并显示扩展目录")
        alert.addButton(withTitle: "关闭")
        alert.beginSheetModal(for: window) { response in
            if response == .alertFirstButtonReturn {
                NSPasteboard.general.clearContents()
                NSPasteboard.general.setString(code, forType: .string)
                NSWorkspace.shared.selectFile(nil, inFileViewerRootedAtPath: extensionPath)
            }
        }
    }

    @objc private func showWindow() { window.makeKeyAndOrderFront(nil); NSApp.activate(ignoringOtherApps: true) }
    @objc private func startService() {
        guard !pendingTermination, !retryOnExit else { return }
        if nativeWindows, controller == nil { launchController() }
        else if nativeWindows, controllerIssue != nil, let controller {
            retryOnExit = true
            if controller.isRunning { controller.terminate() }
        } else { send("start") }
    }
    @objc private func openChat() {
        if nativeWindows { product?.showChat(); NSApp.activate(ignoringOtherApps: true) } else { send("open") }
    }
    @objc private func openWorkbench() { product?.showWorkbench() }
    @objc private func openAceMusic() { NSWorkspace.shared.open(URL(string: "https://acemusic.ai")!) }
    @objc private func stopService() { send("stop") }
    @objc private func authorize() { send("authorize") }
    @objc private func pairBrowser() { send("pair") }
    @objc private func openData() { if let dataURL { NSWorkspace.shared.open(dataURL) } }
    @objc private func openLogs() { if let logsURL { NSWorkspace.shared.open(logsURL) } }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }
    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        if UpgradeLaunchGate.redirectIfNeeded() { return false }
        if let product { product.reopen() } else { showWindow() }
        return true
    }
    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        guard controller?.isRunning == true else { return .terminateNow }
        if pendingTermination { return .terminateLater }
        pendingTermination = true
        statusLabel.stringValue = "正在退出并清理本次启动的服务…"
        send("quit")
        DispatchQueue.main.asyncAfter(deadline: .now() + 35) { [weak self] in
            guard let self = self, self.pendingTermination else { return }
            self.controller?.terminate()
            NSApp.reply(toApplicationShouldTerminate: true)
        }
        return .terminateLater
    }
}

#if !UPGRADE_GATE_TEST
@main
enum OpenNovaApplication {
    @MainActor static func main() {
        if CommandLine.arguments.contains("--diagnose") { diagnose(); return }
        if UpgradeLaunchGate.redirectIfNeeded() { return }
        let app = NSApplication.shared
        let space: DataSpace
        do {
            space = unified ? try DataSpace.load(from: DataSpace.preference) : .main
        } catch {
            let alert = NSAlert()
            alert.messageText = "无法确认要打开的数据空间"
            alert.informativeText = "未打开任何数据库。请检查 ~/Library/Application Support/OpenNova Data Space 的内容与访问权限。确认后可将该文件移到备份位置，再打开主空间。"
            alert.runModal()
            return
        }
        let delegate = OpenNovaDelegate(space: space)
        app.delegate = delegate
        app.setActivationPolicy(.regular)
        withExtendedLifetime(delegate) { app.run() }
    }

    private static func diagnose() {
        let flags = CommandLine.arguments.dropFirst().filter { $0.hasPrefix("--data-profile") }
        var space: DataSpace = .main
        if let flag = flags.first {
            guard unified, flags.count == 1, flag.hasPrefix("--data-profile="),
                  let selected = DataSpace(rawValue: String(flag.dropFirst("--data-profile=".count)))
            else { exit(2) }
            space = selected
        }
        let resources = Bundle.main.resourceURL!
        let process = Process()
        process.executableURL = resources.appendingPathComponent("runtime/bin/node")
        process.arguments = runnerArguments(resources.appendingPathComponent("app/packaging/macos/runner.mjs"), space: space, diagnose: true)
        process.environment = controllerEnvironment(diagnose: true)
        process.standardOutput = FileHandle.standardOutput
        process.standardError = FileHandle.standardError
        do { try process.run(); process.waitUntilExit(); exit(process.terminationStatus) }
        catch { FileHandle.standardError.write(Data("OpenNova 安装文件不完整：\(error.localizedDescription)\n".utf8)); exit(1) }
    }
}
#endif
