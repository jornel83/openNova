import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

test('native windows keep the same session across lost contact, but reset after a stop or changed runtime',
  {skip:process.platform!=='darwin'},t=>{
    // Exercise the production policy without creating NSApplication, WebKit windows or a real Bot.
    const folder=mkdtempSync(join(tmpdir(),'opennova-connection-'));
    t.after(()=>rmSync(folder,{recursive:true,force:true}));
    const source=fileURLToPath(new URL('../ProductWindows.swift',import.meta.url));
    const fixture=join(folder,'main.swift'),program=join(folder,'test');
    writeFileSync(fixture,`
      import Foundation
      let url = URL(string: "http://127.0.0.1:43210")!
      let moved = URL(string: "http://127.0.0.1:43211")!
      var connection = ProductConnection()
      func emit(_ state: String, _ id: String? = nil, _ entry: URL? = url) -> ProductConnection.Change {
          connection.update(state: state, url: entry, runtime: id)
      }
      precondition(emit("starting") == .wait(canRetry: false))
      precondition(emit("failed") == .wait(canRetry: true))
      precondition(emit("ready", "first") == .load(url))
      for _ in 0..<3 {
          precondition(emit("unavailable") == .keepPages)
          precondition(connection.origin == url)
          precondition(emit("starting") == .keepPages)
          precondition(emit("ready", "first") == .keepPages)
      }
      precondition(emit("unavailable", "first") == .keepPages)
      precondition(emit("ready", "second") == .load(url))
      precondition(emit("ready", "second", moved) == .load(moved))
      precondition(emit("stopped") == .wait(canRetry: true))
      precondition(connection.origin == nil)
      precondition(emit("ready", "second", moved) == .load(moved))
      precondition(emit("failed") == .wait(canRetry: true))
      precondition(connection.origin == nil)
      precondition(emit("ready", "second", URL(string: "http://example.invalid:1234")) == .wait(canRetry: true))
      precondition(emit("ready", "") == .wait(canRetry: true))
      precondition(connection.origin == nil)

      // Each page owns its deadline. Finishing one must not suppress the other,
      // and a delayed callback from a stopped or failed attempt cannot affect a retry.
      let work = StartupDeadline<NSObject>(), chat = StartupDeadline<NSObject>()
      let first = NSObject(), retry = NSObject(), other = NSObject()
      var failed = 0
      work.begin(first, seconds: 0.01) { failed += 1 }
      chat.begin(other, seconds: 0.01) { fatalError("already loaded") }
      precondition(chat.finish(other))
      RunLoop.main.run(until: Date().addingTimeInterval(0.1))
      precondition(failed == 1)
      work.begin(retry, seconds: 0.01) { fatalError("already retried") }
      precondition(!work.finish(first))
      precondition(work.finish(retry))
      chat.begin(first, seconds: 0.01) { fatalError("stopped") }
      chat.cancel()
      precondition(!chat.finish(first))
      RunLoop.main.run(until: Date().addingTimeInterval(0.1))
    `);
    for(const [command,args] of [['/usr/bin/xcrun',['swiftc',source,fixture,'-o',program]],[program,[]]]){
      const result=spawnSync(command,args,{cwd:folder,encoding:'utf8',timeout:60000});
      assert.ifError(result.error);
      assert.equal(result.status,0,result.stderr);
    }
  });
