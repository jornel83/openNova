import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

test('upgrade progress follows only the current driver and keeps its final receipt after exit',
  {skip:process.platform!=='darwin'},t=>{
    // Compile the production monitor without creating an application or contacting a workbench.
    const folder=mkdtempSync(join(tmpdir(),'opennova-progress-'));
    t.after(()=>rmSync(folder,{recursive:true,force:true}));
    const source=fileURLToPath(new URL('../UpgradeProgress.swift',import.meta.url));
    const fixture=join(folder,'main.swift'),program=join(folder,'test');
    writeFileSync(fixture,`
      import Foundation
      let folder = URL(fileURLWithPath: FileManager.default.currentDirectoryPath).appendingPathComponent("action-1")
      try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
      let file = folder.appendingPathComponent("status.json")
      func publish(_ stage: String, _ status: String, pid: Int = 42, action: String = "action-1") throws {
          let receipt: [String: Any] = ["pid": pid, "actionId": action, "build": 86, "version": "26.0109.86",
                                        "stage": stage, "status": status, "message": "测试提示"]
          try JSONSerialization.data(withJSONObject: receipt).write(to: file, options: .atomic)
      }
      let monitor = UpgradeMonitor(["helper", "--status", file.path, "--pid", "42"])!
      precondition(monitor.log.path == folder.appendingPathComponent("upgrade.log").path)
      precondition(UpgradeMonitor(["helper", "--status", "status.json", "--pid", "42"]) == nil)
      precondition(UpgradeMonitor(["helper", "--status", file.path, "--pid", "0"]) == nil)
      precondition(monitor.current(parent: 42).status == .running)
      try publish("backup", "running")
      let progress = monitor.current(parent: 42)
      precondition(progress.step == "步骤 6 / 8" && progress.title == "正在升级至版本 26.0109.86")
      precondition(progress.message == "测试提示")
      precondition(monitor.current(parent: 1).status == .failed)
      try publish("recovery", "running")
      let recovery = monitor.current(parent: 42)
      precondition(recovery.status == .running && recovery.step.isEmpty && recovery.title.contains("恢复"))
      try publish("restart", "failed")
      let failure = monitor.current(parent: 1)
      precondition(failure.status == .failed && failure.message == "测试提示")
      try publish("installed", "installed")
      precondition(monitor.current(parent: 1).status == .installed)
      try publish("installed", "installed", pid: 43)
      precondition(monitor.current(parent: 1).status == .failed)
      try publish("installed", "installed", action: "action-2")
      precondition(monitor.current(parent: 1).status == .failed)
      try Data("invalid".utf8).write(to: file, options: .atomic)
      precondition(monitor.current(parent: 1).status == .failed)
    `);
    for(const [command,args] of [['/usr/bin/xcrun',['swiftc','-DUPGRADE_PROGRESS_TEST',source,fixture,'-o',program]],[program,[]]]){
      const result=spawnSync(command,args,{cwd:folder,encoding:'utf8',timeout:60000});
      assert.ifError(result.error);
      assert.equal(result.status,0,result.stderr);
    }
  });
