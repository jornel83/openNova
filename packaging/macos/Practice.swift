import AppKit

// Only draw the challenge. Its value is never assigned to a label, accessibility
// attribute or preference. The first four swatches are a fixed colour reference.
@MainActor
private final class PracticeMarker: NSView {
    private let value = UInt32.random(in: .min ... .max)

    func matches(_ text: String) -> Bool {
        text == String(format: "NOVA-%08X", value)
    }

    override func draw(_ dirtyRect: NSRect) {
        let palette = [
            NSColor(srgbRed: 0.196, green: 0.416, blue: 0.780, alpha: 1),
            NSColor(srgbRed: 0.082, green: 0.643, blue: 0.533, alpha: 1),
            NSColor(srgbRed: 0.925, green: 0.624, blue: 0.192, alpha: 1),
            NSColor(srgbRed: 0.800, green: 0.329, blue: 0.482, alpha: 1)
        ]
        var check: UInt8 = 0xB7
        for shift in [24, 16, 8, 0] { check ^= UInt8(truncatingIfNeeded: value >> shift) }
        var bits: UInt64 = 0x1B
        bits = (bits << 32) | UInt64(value)
        bits = (bits << 8) | UInt64(check)
        for i in 0..<24 {
            let index = Int((bits >> (46 - i * 2)) & 3)
            palette[index].setFill()
            let cell = NSRect(x: CGFloat(i * 10), y: 0, width: 8, height: 12)
            NSBezierPath(roundedRect: cell, xRadius: 2.5, yRadius: 2.5).fill()
        }
    }
}

// A single, local practice surface. Closing its only window discards the input.
@MainActor
private final class Practice: NSObject, NSApplicationDelegate, NSTextFieldDelegate {
    private var window: NSWindow?
    private let marker = PracticeMarker()
    private let caption = NSTextField(labelWithString: "预览结果")
    private let field = NSTextField()
    private let result = NSTextField(wrappingLabelWithString: "等待预览")

    func applicationDidFinishLaunching(_ notification: Notification) {
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 496, height: 285),
                              styleMask: [.titled, .closable], backing: .buffered, defer: false)
        self.window = window
        window.title = "OpenNova Practice"
        window.setAccessibilityIdentifier("practice.window")
        window.isReleasedWhenClosed = false
        window.isRestorable = false
        window.tabbingMode = .disallowed

        let heading = NSTextField(labelWithString: "练习输入和预览")
        heading.font = .systemFont(ofSize: 22, weight: .semibold)
        let note = NSTextField(labelWithString: "文字只显示在这个窗口里，关闭后即清除。")
        note.textColor = .secondaryLabelColor
        field.setAccessibilityIdentifier("practice.input")
        field.setAccessibilityLabel("练习短句")
        field.placeholderString = "输入一句话，最多 64 个字"
        field.usesSingleLineMode = true
        field.controlSize = .large
        field.font = .systemFont(ofSize: 15)
        field.delegate = self

        let button = NSButton(title: "本地预览", target: self, action: #selector(preview))
        button.setAccessibilityIdentifier("practice.preview")
        button.controlSize = .large
        button.bezelStyle = .rounded
        let row = NSStackView(views: [field, button])
        row.spacing = 10
        button.setContentHuggingPriority(.required, for: .horizontal)

        caption.font = .systemFont(ofSize: 12, weight: .medium)
        caption.textColor = .secondaryLabelColor
        result.font = .systemFont(ofSize: 16)
        result.setAccessibilityIdentifier("practice.result")
        result.lineBreakMode = .byCharWrapping
        result.maximumNumberOfLines = 4

        let stack = NSStackView(views: [heading, note, row, caption, result])
        stack.orientation = .vertical
        stack.alignment = .leading
        stack.spacing = 7
        stack.setCustomSpacing(20, after: note)
        stack.setCustomSpacing(24, after: row)
        stack.translatesAutoresizingMaskIntoConstraints = false
        let view = window.contentView!
        view.addSubview(stack)
        marker.translatesAutoresizingMaskIntoConstraints = false
        marker.setAccessibilityElement(false)
        view.addSubview(marker)
        NSLayoutConstraint.activate([
            marker.widthAnchor.constraint(equalToConstant: 238),
            marker.heightAnchor.constraint(equalToConstant: 12),
            marker.centerYAnchor.constraint(equalTo: heading.centerYAnchor),
            marker.trailingAnchor.constraint(equalTo: stack.trailingAnchor),
            stack.topAnchor.constraint(equalTo: view.topAnchor, constant: 25),
            stack.leadingAnchor.constraint(equalTo: view.leadingAnchor, constant: 28),
            stack.trailingAnchor.constraint(equalTo: view.trailingAnchor, constant: -28),
            row.widthAnchor.constraint(equalTo: stack.widthAnchor),
            result.widthAnchor.constraint(equalTo: stack.widthAnchor)
        ])
        window.center()
        window.makeKeyAndOrderFront(nil)
        window.makeFirstResponder(field)
        NSApp.activate()
    }

    private func shortText(_ text: String) -> String {
        String(text.prefix(while: { !$0.isNewline }).prefix(64))
    }

    func controlTextDidChange(_ notification: Notification) {
        guard (field.currentEditor() as? NSTextView)?.hasMarkedText() != true else { return }
        let text = shortText(field.stringValue)
        if field.stringValue != text { field.stringValue = text }
    }

    @objc private func preview() {
        let text = shortText(field.stringValue)
        field.stringValue = text
        caption.stringValue = marker.matches(text) ? "预览结果 · 色标匹配" : "预览结果"
        result.stringValue = text.isEmpty ? "请先输入一句话" : text
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }
}

@main
private struct PracticeApp {
    @MainActor static func main() {
        let app = NSApplication.shared
        let delegate = Practice()
        app.delegate = delegate
        app.setActivationPolicy(.regular)
        withExtendedLifetime(delegate) { app.run() }
    }
}
