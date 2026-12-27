import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {copyFileSync,existsSync,lstatSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,renameSync,
  rmSync,symlinkSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {assertTrashAvailable} from '../../../services/bot/projects/trash-native.mjs';

test('a source checkout cannot use an environment-selected Trash executable',()=>{
  assert.throws(assertTrashAvailable,/project_delete_unavailable/);
});

test('project Trash checks both directory identities and a matching system receipt',
  {skip:process.platform!=='darwin'},async t=>{
    const root=realpathSync(mkdtempSync(join(tmpdir(),'opennova-trash-')));
    t.after(()=>rmSync(root,{recursive:true,force:true}));
    const folder=join(root,'项目 folder'),trash=join(root,'simulated'),resources=join(root,'Resources');
    const helper=join(resources,'runtime/bin/opennova-project-trash');
    const code=join(resources,'app/services'),wrapper=join(code,'bot/projects/trash-native.mjs');
    for(const path of [folder,trash,dirname(helper),dirname(wrapper),join(code,'runtime'),join(code,'bot/tasks')])
      mkdirSync(path,{recursive:true});

    // Compile the real descriptor checks without compiling the system Trash call.
    const fixture=join(root,'main.swift');
    writeFileSync(fixture,`
      import Foundation
      let target = try JSONDecoder().decode(ProjectTrash.self, from: FileHandle.standardInput.readDataToEndOfFile())
      do {
          try target.move { source in
              let destination = source.deletingLastPathComponent().deletingLastPathComponent()
                  .appendingPathComponent("simulated").appendingPathComponent("renamed " + source.lastPathComponent)
              if source.lastPathComponent == "failed" { throw CocoaError(.fileWriteNoPermission) }
              if source.lastPathComponent == "not-moved" { return destination }
              try FileManager.default.moveItem(at: source, to: destination)
              if source.lastPathComponent == "missing-receipt" { return nil }
              if source.lastPathComponent == "wrong-receipt" { return source }
              if source.lastPathComponent == "late-error" { throw CocoaError(.fileWriteUnknown) }
              return destination
          }
          print("TRASHED")
      } catch let failure as ProjectTrash.Failure { exit(failure.rawValue) }
    `);
    const source=fileURLToPath(new URL('../ProjectTrash.swift',import.meta.url));
    const compiled=spawnSync('/usr/bin/xcrun',['swiftc','-D','PROJECT_TRASH_TEST',source,fixture,'-o',helper],
      {encoding:'utf8',timeout:60000});
    assert.equal(compiled.status,0,compiled.stderr);

    // Give the production Node wrapper its own isolated, simulated package.
    copyFileSync(new URL('../../../services/bot/projects/trash-native.mjs',import.meta.url),wrapper);
    writeFileSync(join(code,'runtime/sources.mjs'),'export const ROOT='+JSON.stringify(dirname(code)));
    writeFileSync(join(code,'bot/tasks/feature-release.mjs'),'export const candidateBuild=()=>76;');
    const module=await import(pathToFileURL(wrapper));
    assert.throws(module.assertTrashAvailable,/project_delete_unavailable/);
    const digest=createHash('sha256').update(readFileSync(helper)).digest('hex');
    writeFileSync(join(resources,'release.json'),JSON.stringify({runtimeFiles:{'bin/opennova-project-trash':digest}}));
    module.assertTrashAvailable();
    function project(name){
      const directory=join(folder,name);
      mkdirSync(directory);
      writeFileSync(join(directory,'keep'),'preserve');
      const stat=lstatSync(directory,{bigint:true}),parent=lstatSync(folder,{bigint:true});
      return {directory,dev:String(stat.dev),ino:String(stat.ino),parentDev:String(parent.dev),parentIno:String(parent.ino)};
    }
    const execute=module.moveProjectToTrash;
    const target=project('项目 #1');
    for(const key of ['dev','ino','parentDev','parentIno'])
      assert.throws(()=>execute({...target,[key]:'123'}),/project_delete_changed/);
    const alias=join(root,'alias');
    symlinkSync(folder,alias);
    assert.throws(()=>execute({...target,directory:join(alias,'项目 #1')}),/project_delete_changed/);
    assert.equal(existsSync(target.directory),true);
    assert.equal(execute(target),undefined);
    assert.equal(existsSync(target.directory),false);
    assert.equal(readFileSync(join(trash,'renamed 项目 #1/keep'),'utf8'),'preserve');
    assert.throws(()=>execute(target),/project_delete_changed/);
    const swapped=project('swapped');
    renameSync(swapped.directory,join(folder,'old'));
    const replacement=project('swapped');
    assert.throws(()=>execute(swapped),/project_delete_changed/);
    assert.equal(existsSync(replacement.directory),true);
    const denied=project('failed');
    assert.throws(()=>execute(denied),/project_trash_failed/);
    assert.equal(existsSync(denied.directory),true);
    for(const name of ['not-moved','late-error','missing-receipt','wrong-receipt'])
      assert.throws(()=>execute(project(name)),/project_delete_uncertain/);
  });
