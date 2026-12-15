// Synthetic references only. No AX queries or application interaction.
import ApplicationServices
import Foundation
import Testing
@testable import CuaNative

private func field() -> AXTextNode {
    AXTextNode(index: nil, role: "AXTextField", title: "Example", value: "before", description: nil,
               actions: [], enabled: true, valueWritable: true, selectionWritable: true,
               selected: nil, selectedRange: nil, selectedText: nil, placeholder: "placeholder", help: "help",
               identifier: "field", bounds: WindowBounds(x: 10, y: 20, width: 200, height: 22))
}

private func synthetic(_ element: AXUIElement, _ node: AXTextNode, enabled: Bool = true) throws -> AXProjection {
    try AXTreeProjection.project(roots: AXObservedChildren(entries: [element]), focusedWindowID: nil,
                                 windowScoped: true, maxElements: 20, maxDepth: 10, includeMenus: false,
                                 details: true, opennova: enabled, checkCancellation: {}) { _ in
        AXReadNode(text: node, children: AXObservedChildren())
    }
}

@Test func OpenNovaGuardRequiresSameIndexAndReference() throws {
    let element = AXUIElementCreateApplication(2000000000)
    var a = try synthetic(element, field())
    let targets = try a.openNovaTargets(previous: nil)
    let first = try #require(targets[0]?.guardID)
    #expect(a.elements[0]["guardId"] == .string(first))
    #expect(a.elements[0]["placeholder"] == .string("placeholder"))
    #expect(a.elements[0]["help"] == .string("help"))
    #expect(a.elements[0].object?["subrole"] == .null)
    #expect(a.elements[0].object?["url"] == .null)
    let old = NativeSnapshot(id: "one", scope: SnapshotScope(appHandle: "a", windowID: 1),
                             elements: a.indexed, tree: nil, targets: targets)
    var b = try synthetic(element, field())
    #expect(try b.openNovaTargets(previous: old)[0]?.guardID == first)
    var c = try synthetic(AXUIElementCreateApplication(2000000001), field())
    #expect(try c.openNovaTargets(previous: old)[0]?.guardID != first)
    let otherIndex = NativeSnapshot(id: "two", scope: old.scope, elements: [1: element], tree: nil, targets: [1: targets[0]!])
    #expect(try b.openNovaTargets(previous: otherIndex)[0]?.guardID != first)
}

@Test func OpenNovaSecureFieldsNeverEnterProjection() throws {
    var node = field()
    node.subrole = "AXSecureTextField"
    node.selectedText = "synthetic-secret"
    let ax = AXUIElementCreateApplication(2000000000)
    let secure = try synthetic(ax, node)
    #expect(secure.hasSecureElements)
    #expect(secure.elements.isEmpty && secure.indexed.isEmpty && secure.openNovaNodes.isEmpty)
    #expect(!secure.tree.contains("before") && !secure.tree.contains("synthetic-secret"))
    let plain = try synthetic(ax, node, enabled: false)
    #expect(!plain.hasSecureElements && plain.tree.contains("before") && plain.openNovaNodes.isEmpty)
    #expect(plain.elements.first?.object?["guardId"] == nil)
}

@Test func OpenNovaGuardsRejectChangedOrAmbiguousTargets() throws {
    let target = OpenNovaTarget(guardID: "test", node: field())
    try target.validate(field(), method: "setValue")
    let alterations: [(inout AXTextNode) -> Void] = [
        { $0.role = "AXTextArea" }, { $0.subrole = "AXSecureTextField" }, { $0.value = "changed" },
        { $0.valueWritable = false }, { $0.enabled = nil }, { $0.identifier = "other" }, { $0.bounds = nil },
        { $0.title = "Password" }, { $0.placeholder = "other" }, { $0.help = "other" },
    ]
    for alter in alterations {
        var live = field()
        alter(&live)
        #expect(throws: NativeFailure.self) { try target.validate(live, method: "setValue") }
    }
    var button = field()
    button.role = "AXButton"
    button.actions = ["AXPress"]
    let press = OpenNovaTarget(guardID: "press", node: button)
    try press.validate(button, method: "invoke")
    button.actions = ["AXPick"]
    #expect(throws: NativeFailure.self) { try press.validate(button, method: "invoke") }
    #expect(throws: NativeFailure.self) { try press.validate(button, method: "setValue") }
}
