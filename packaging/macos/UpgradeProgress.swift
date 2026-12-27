import AppKit

/// The driver owns the installation. Its direct child only reads the atomic status receipt.
struct UpgradeMonitor {
    struct Receipt: Decodable {
        enum Status: String, Decodable { case running, installed, failed }
        let pid: pid_t
        let actionId: String
        let build: Int
        let version: String?
        let stage: String
        let status: Status
        let message: String
    }

    struct Presentation: Equatable {
        let status: Receipt.Status
        let title: String
        let message: String
        var step = ""
    }

    private let path: URL
    private let pid: pid_t
    private static let stages = ["preflight", "build", "package", "verify", "quit", "backup", "install", "restart"]
    var log: URL { path.deletingLastPathComponent().appendingPathComponent("upgrade.log") }

    init?(_ arguments: [String]) {
        guard arguments.count == 5, arguments[1] == "--status", arguments[2].hasPrefix("/"),
              arguments[3] == "--pid", let pid = pid_t(arguments[4]), pid > 1 else { return nil }
        path = URL(fileURLWithPath: arguments[2])
        guard path.lastPathComponent == "status.json" else { return nil }
        self.pid = pid
    }

    func current(parent: pid_t) -> Presentation {
        // Sample parentage before reading. A final receipt survives the driver's exit.
        if let info = try? path.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey]),
           info.isRegularFile == true, let size = info.fileSize, size <= 65536,
           let data = try? Data(contentsOf: path),
           let receipt = try? JSONDecoder().decode(Receipt.self, from: data),
           receipt.pid == pid, receipt.actionId == path.deletingLastPathComponent().lastPathComponent {
            switch receipt.status {
            case .installed where receipt.stage == "installed":
                return Presentation(status: .installed, title: "升级完成", message: receipt.message)
            case .failed:
                return Presentation(status: .failed, title: "升级未完成", message: receipt.message)
            case .running where parent == pid:
                let step = Self.stages.firstIndex(of: receipt.stage).map { "步骤 \($0 + 1) / \(Self.stages.count)" }
                let target = receipt.version.map { "正在升级至版本 " + $0 } ?? "正在升级 OpenNova"
                let title = receipt.stage == "recovery" ? "正在恢复工作台" : target
                return Presentation(status: .running, title: title, message: receipt.message, step: step ?? "")
            default: break
            }
        }
        if parent == pid {
            return Presentation(status: .running, title: "正在读取升级进度", message: "等待升级程序更新状态…")
        }
        return Presentation(status: .failed, title: "升级进程已退出", message: "未收到最终结果，请查看本次升级日志。")
    }
}

@MainActor
private final class ProgressWindow: NSObject, NSApplicationDelegate, NSWindowDelegate {
    private let monitor: UpgradeMonitor
    private let window = NSWindow(contentRect: .zero, styleMask: [.titled, .closable], backing: .buffered, defer: false)
    private let stack = NSStackView()
    private let spinner = NSProgressIndicator()
    private let result = NSImageView()
    private let title = NSTextField(labelWithString: "")
    private let step = NSTextField(labelWithString: "")
    private let detail = NSTextField(wrappingLabelWithString: "")
    private let note = NSTextField(wrappingLabelWithString: "工作台会暂时退出并自动重启，升级期间请勿手动打开。")
    private let actions = NSStackView()
    private var timer: Timer?
    private var last: UpgradeMonitor.Presentation?

    init(_ monitor: UpgradeMonitor) { self.monitor = monitor }

    func applicationDidFinishLaunching(_ notification: Notification) {
        window.title = "OpenNova 正式版升级"
        window.isReleasedWhenClosed = false
        window.delegate = self
        window.tabbingMode = .disallowed
        window.collectionBehavior = .moveToActiveSpace
        spinner.style = .spinning
        spinner.controlSize = .small
        spinner.startAnimation(nil)
        title.font = .systemFont(ofSize: 17, weight: .semibold)
        step.font = .monospacedDigitSystemFont(ofSize: 12, weight: .medium)
        step.textColor = .secondaryLabelColor
        note.textColor = .secondaryLabelColor
        let header = NSStackView(views: [spinner, result, title, NSView(), step])
        let log = NSButton(title: "在访达中显示日志", target: self, action: #selector(revealLog))
        let close = NSButton(title: "关闭", target: window, action: #selector(NSWindow.performClose(_:)))
        close.keyEquivalent = "\r"
        [NSView(), log, close].forEach { actions.addArrangedSubview($0) }
        stack.orientation = .vertical
        stack.alignment = .leading
        stack.spacing = 12
        for view in [header, detail, note, actions] {
            stack.addArrangedSubview(view)
            view.widthAnchor.constraint(equalToConstant: 380).isActive = true
        }
        stack.translatesAutoresizingMaskIntoConstraints = false
        let content = window.contentView!
        content.addSubview(stack)
        NSLayoutConstraint.activate([
            stack.topAnchor.constraint(equalTo: content.topAnchor, constant: 22),
            stack.leadingAnchor.constraint(equalTo: content.leadingAnchor, constant: 24),
        ])
        DistributedNotificationCenter.default().addObserver(
            self, selector: #selector(showProgress(_:)), name: Notification.Name("com.opennova.upgrade.showProgress"),
            object: nil, suspensionBehavior: .deliverImmediately)
        timer = Timer.scheduledTimer(timeInterval: 0.75, target: self, selector: #selector(refresh), userInfo: nil, repeats: true)
        refresh()
        window.center()
        present()
        window.displayIfNeeded()
        if window.isVisible {
            // FileHandle writes directly to the driver's handshake pipe without stdio buffering.
            _ = fcntl(STDOUT_FILENO, F_SETNOSIGPIPE, 1)
            try? FileHandle.standardOutput.write(contentsOf: Data("READY\n".utf8))
        }
    }

    private func present() {
        window.makeKeyAndOrderFront(nil)
        NSApp.activate()
    }

    @objc private func showProgress(_ notification: Notification) {
        guard last?.status == .running else { return }
        present()
        window.orderFrontRegardless()
    }

    @objc private func refresh() {
        let state = monitor.current(parent: getppid())
        guard state != last else { return }
        let updating = last != nil
        last = state
        let running = state.status == .running
        let failed = state.status == .failed
        title.stringValue = state.title
        step.stringValue = state.step
        detail.stringValue = state.message
        spinner.isHidden = !running
        result.isHidden = running
        note.isHidden = !running
        actions.isHidden = !failed
        window.standardWindowButton(.closeButton)?.toolTip = running ? "隐藏进度窗口，升级仍将继续" : nil
        if !running {
            timer?.invalidate()
            spinner.stopAnimation(nil)
            result.image = NSImage(systemSymbolName: failed ? "exclamationmark.triangle.fill" : "checkmark.circle.fill",
                                   accessibilityDescription: state.title)
            result.contentTintColor = failed ? .systemOrange : .systemGreen
        }
        window.setContentSize(NSSize(width: 428, height: stack.fittingSize.height + 44))
        if failed && updating { present() }
        if state.status == .installed {
            DispatchQueue.main.asyncAfter(deadline: .now() + 2.5) { NSApp.terminate(nil) }
        }
    }

    @objc private func revealLog() {
        NSWorkspace.shared.activateFileViewerSelecting([monitor.log])
    }

    func windowShouldClose(_ sender: NSWindow) -> Bool {
        if last?.status != .running { return true }
        sender.orderOut(nil)
        return false
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        // AppKit calls this even when orderOut only hid the last window.
        last?.status != .running
    }
}

#if !UPGRADE_PROGRESS_TEST
@main
enum UpgradeProgress {
    @MainActor static func main() {
        guard let monitor = UpgradeMonitor(CommandLine.arguments) else { exit(2) }
        let app = NSApplication.shared
        app.setActivationPolicy(.accessory)
        let delegate = ProgressWindow(monitor)
        app.delegate = delegate
        withExtendedLifetime(delegate) { app.run() }
    }
}
#endif
