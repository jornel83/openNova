// Private, opt-in host metadata. No native references or process identifiers cross the wire.
import Foundation
import ApplicationServices

extension AXTextNode {
    var isOpenNovaSecure: Bool {
        let names = [role, subrole, identifier, placeholder, title, description, help].compactMap { $0?.lowercased() }
        return names.contains { name in
            ["securetext", "securefield", "password", "passphrase", "passwd", "passcode",
             "protectedtext", "密码", "密碼", "口令", "パスワード"].contains { name.contains($0) }
        }
    }
}

struct OpenNovaTarget {
    let guardID: String
    let node: AXTextNode
    static let changed = NativeFailure(code: "STALE_SNAPSHOT", message: "Guarded accessibility target changed. Observe the window again before requesting approval.")

    func validate(_ live: AXTextNode, method: String) throws {
        guard !live.isOpenNovaSecure, !node.isOpenNovaSecure,
              live.enabled == true, node.enabled == true, live.role == node.role, live.subrole == node.subrole,
              live.identifier == node.identifier, live.title == node.title, live.description == node.description,
              live.placeholder == node.placeholder, live.help == node.help, live.url == node.url,
              live.selected == node.selected, live.value == node.value, live.expanded == node.expanded,
              let bounds = live.bounds, bounds == node.bounds, bounds.width > 0, bounds.height > 0 else {
            throw Self.changed
        }
        switch method {
        case "setValue" where ["AXTextField", "AXTextArea"].contains(live.role):
            guard node.value != nil, live.valueWritable == true, node.valueWritable == true else { throw Self.changed }
        case "invoke" where ["AXButton", "AXCheckBox", "AXRadioButton"].contains(live.role):
            guard node.actions.contains("AXPress"), live.actions.contains("AXPress") else { throw Self.changed }
        default: throw Self.changed
        }
    }
}

extension AXProjection {
    // Called after optional diff numbering. Identity survives only an adjacent snapshot
    // of the same scope with the same effective number and the same native AX object.
    mutating func openNovaTargets(previous: NativeSnapshot?) throws -> [Int: OpenNovaTarget] {
        var targets: [Int: OpenNovaTarget] = [:]
        for i in elements.indices {
            guard var record = elements[i].object, let raw = record["elementId"]?.string,
                  let index = Int(raw), let element = indexed[index], let node = openNovaNodes[element] else {
                throw NativeFailure(code: "NATIVE_ERROR", message: "Cannot bind the projected accessibility element")
            }
            let retained = previous?.elements[index].flatMap { CFEqual($0, element) ? previous?.targets[index]?.guardID : nil }
            let id = retained ?? UUID().uuidString
            record["guardId"] = .string(id)
            record["subrole"] = node.subrole.map(JSONValue.string) ?? .null
            record["placeholder"] = node.placeholder.map(JSONValue.string) ?? .null
            record["help"] = node.help.map(JSONValue.string) ?? .null
            record["url"] = node.url.map(JSONValue.string) ?? .null
            elements[i] = .object(record)
            if !hasSecureElements && !truncated && !hasUnreadableElements {
                targets[index] = OpenNovaTarget(guardID: id, node: node)
            }
        }
        return targets
    }
}
