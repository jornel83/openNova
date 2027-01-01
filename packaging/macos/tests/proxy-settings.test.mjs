import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

test('native proxy controls isolate drafts, probe results and saved voice keys', {skip:process.platform !== 'darwin'}, t => {
  const native = fileURLToPath(new URL('../', import.meta.url));
  const home = mkdtempSync(join(tmpdir(), 'opennova-proxy-settings-'));
  t.after(() => rmSync(home, {recursive:true, force:true}));
  const fixture = join(home, 'main.swift'), binary = join(home, 'proxy-settings');
  // Mount the shipping controls offscreen, without launching the app delegate or a runner.
  writeFileSync(fixture, String.raw`
import AppKit
import Foundation

let app = NSApplication.shared
app.setActivationPolicy(.prohibited)
let host = OpenNovaDelegate(space: .test)
var messages: [(String, [String: Any])] = []
var online = true
let panel = ConnectionSettings { action, data in
    messages.append((action, data))
    return online
}
let window = NSWindow(contentRect: NSRect(x:0, y:0, width:680, height:760), styleMask: [.borderless], backing:.buffered, defer:false)
window.isRestorable = false
let scroll = host.makeSettingsContent(panel)
window.contentView = scroll
func select(_ n:Int) {
    panel.modeControl.selectedSegment = n
    panel.modeControl.sendAction(panel.modeControl.action, to:panel.modeControl.target)
}
func edit(_ value:String) {
    panel.proxyField.stringValue = value
    panel.controlTextDidChange(Notification(name:NSControl.textDidChangeNotification,object:panel.proxyField))
}
func display(_ width: Int, _ height: Int, dark: Bool) {
    app.appearance = NSAppearance(named: dark ? .darkAqua : .aqua)
    window.appearance = app.appearance
    window.setContentSize(NSSize(width:width, height:height))
    window.layoutIfNeeded()
    scroll.layoutSubtreeIfNeeded()
}

func runTest(_ mode: String, address: String = "") -> String {
    let count = messages.count
    panel.testButton.performClick(nil)
    panel.testConnection()
    precondition(messages.count == count + 1 && !panel.testButton.isEnabled)
    let (action, body) = messages.last!
    precondition(action == "test-proxy")
    precondition(Set(body.keys) == ["requestId", "proxyMode", "proxy"])
    precondition(body["proxyMode"] as? String == mode && body["proxy"] as? String == address)
    return body["requestId"] as! String
}

let proxy = "http://127.0.0.1:7897"
precondition(!panel.testButton.isEnabled && !panel.saveButton.isEnabled)
panel.receiveSettings(["proxy":"", "hasAsrKey":true])
display(680,760,dark:false)
precondition(panel.modeControl.selectedSegment == 0 && panel.proxyField.isHiddenOrHasHiddenAncestor)
precondition(panel.asrKey.placeholderString!.contains("已保存"))
let compactHeight = panel.view.frame.height
panel.asrKey.stringValue = "fixture-asr"
panel.ttsKey.stringValue = "fixture-tts"
let systemID = runTest("system")
select(2)
display(560,460,dark:true)
precondition(!panel.proxyField.isHiddenOrHasHiddenAncestor && panel.view.frame.height > compactHeight)
precondition(panel.testButton.isEnabled)
for invalid in ["", "file:///test", "http://fixture:secret@example.test", "http://example.test?t=secret", "https://example.test:65536"] {
    edit(invalid)
    panel.testConnection()
    panel.save()
    precondition(messages.count == 1 && !panel.testResult.stringValue.contains("secret"))
}

edit("https://proxy.example.test:443")
let oldID = runTest("manual", address:"https://proxy.example.test:443")
edit("  " + proxy + "  ")
let currentID = runTest("manual", address:proxy)
for id in [systemID, oldID] {
    panel.receiveTest(["requestId":id, "ok":true, "text":"stale"])
}
precondition(!panel.testButton.isEnabled && !panel.testResult.stringValue.contains("stale"))
let failure = "手动代理 · HTTP 403，登录服务拒绝访问，请检查代理或切换网络后重试。请确认系统网络设置允许 OpenNova 访问 OpenAI 登录服务。"
panel.receiveTest(["requestId":currentID, "ok":false, "text":failure])
precondition(panel.testButton.isEnabled && panel.testResult.stringValue.contains("HTTP 403"))
display(560,460,dark:true)
let doc = scroll.documentView!
precondition(doc.frame.height > scroll.contentSize.height && doc.frame.width == scroll.contentSize.width)
precondition(panel.proxyField.frame.width >= 280 && panel.testResult.frame.height >= 28)
for control in [panel.modeControl, panel.testButton, panel.proxyField, panel.saveButton] as [NSView] {
    let frame = control.convert(control.bounds, to:doc)
    precondition(frame.minX >= 0 && frame.maxX <= doc.bounds.width && frame.maxY <= doc.bounds.height)
}
scroll.contentView.scroll(to: NSPoint(x:0, y:doc.frame.height - scroll.contentSize.height))
scroll.layoutSubtreeIfNeeded()
precondition(scroll.documentVisibleRect.maxY >= doc.bounds.maxY - 1)
panel.saveButton.performClick(nil)
panel.save()
let (action, saved) = messages.last!
precondition(action == "save-settings" && messages.count == 4)
precondition(saved["proxyMode"] as? String == "manual" && saved["proxy"] as? String == proxy)
precondition(saved["asrKey"] as? String == "fixture-asr" && saved["ttsKey"] as? String == "fixture-tts")
precondition(!panel.saveButton.isEnabled && !panel.modeControl.isEnabled)
panel.saveFailed()
precondition(panel.asrKey.stringValue == "fixture-asr" && panel.ttsKey.stringValue == "fixture-tts")
// An unrelated login error can arrive while the save acknowledgement is in flight.
panel.receiveSettings(["proxy":proxy, "hasAsrKey":true, "hasTtsKey":true])
precondition(panel.asrKey.stringValue.isEmpty && panel.ttsKey.stringValue.isEmpty && panel.saveButton.isEnabled)
precondition(panel.modeControl.selectedSegment == 2 && panel.testResult.stringValue.contains("HTTP 403"))
select(1)
precondition(panel.proxyField.isHiddenOrHasHiddenAncestor && !panel.testResult.stringValue.contains("HTTP 403"))
let directID = runTest("direct")
panel.receiveTest(["requestId":directID, "ok":true, "text":"直接连接 · HTTP 200"])
panel.receiveTest(["requestId":directID, "ok":false, "text":"stale"])
precondition(panel.testResult.stringValue.contains("HTTP 200"))
panel.save()
let direct = messages.last!.1
precondition(direct["proxyMode"] as? String == "direct" && direct["proxy"] as? String == "")
precondition(direct["asrKey"] as? String == "" && direct["ttsKey"] as? String == "")
panel.receiveSettings(["proxyMode":"direct", "proxy":""])
select(2)
precondition(panel.proxyField.stringValue == proxy)
select(0)
let secretID = runTest("system")
panel.receiveTest(["requestId":secretID, "ok":false, "text":"http://fixture:secret@example.test"])
precondition(!panel.testResult.stringValue.contains("secret") && panel.testButton.isEnabled)
let lost = runTest("system")
panel.disconnected()
panel.receiveTest(["requestId":lost, "ok":true, "text":"stale"])
precondition(!panel.testButton.isEnabled && !panel.testResult.stringValue.contains("stale"))
panel.receiveSettings(["proxy":proxy])
precondition(panel.modeControl.selectedSegment == 2 && panel.proxyField.stringValue == proxy)
online = false
panel.testConnection()
precondition(panel.testButton.isEnabled && panel.testResult.stringValue.contains("无法发送"))
panel.save()
precondition(panel.saveButton.isEnabled && panel.saveResult.stringValue.contains("重试"))
display(680,760,dark:false)
precondition(doc.frame.height >= scroll.contentSize.height)
panel.disconnected()
panel.receiveSettings(["proxyMode":"direct", "proxy":proxy])
precondition(panel.modeControl.selectedSegment == 1 && panel.proxyField.isHiddenOrHasHiddenAncestor)
online = true
select(0)
panel.save()
precondition(messages.last!.1["proxyMode"] as? String == "system" && messages.last!.1["proxy"] as? String == "")
panel.saveFailed()
select(2)
edit("https://new.example.test")
panel.receiveSettings(["proxyMode":"system", "proxy":""])
precondition(panel.modeControl.selectedSegment == 2 && panel.proxyField.stringValue == "https://new.example.test")
`);
  const compile = spawnSync('/usr/bin/xcrun', ['swiftc', '-D', 'UPGRADE_GATE_TEST',
    join(native, 'Launcher.swift'), join(native, 'ProductWindows.swift'), fixture, '-o', binary],
    {cwd:home, encoding:'utf8', timeout:90000});
  assert.ifError(compile.error);
  assert.equal(compile.status, 0, compile.stderr);
  const run = spawnSync(binary, [], {cwd:home, encoding:'utf8', timeout:30000,
    env:{HOME:home, CFFIXED_USER_HOME:home, TMPDIR:home, OPENNOVA_APP_DATA:home, PATH:'/usr/bin:/bin'}});
  assert.ifError(run.error);
  assert.equal(run.status, 0, run.stderr);
  assert.doesNotMatch(run.stderr, /Unable to simultaneously satisfy constraints|NSLayoutConstraint.*conflict/i);
});
