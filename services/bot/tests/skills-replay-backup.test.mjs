import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,linkSync,writeFileSync,readFileSync,rmSync,lstatSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {backupState,verifyBackup} from '../../../tools/bot/state-backup.mjs';

test('replay movie pair is backed up as two regular files; external and incomplete links stay unsupported',async t=>{
  const root=mkdtempSync(join(tmpdir(),'nova-replay-backup-')),home=join(root,'bot-home');
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  mkdirSync(join(home,'bot'),{recursive:true});
  const db=new DatabaseSync(join(home,'bridge.sqlite'));
  db.exec('CREATE TABLE proof(name TEXT)');db.close();
  const relative='tasks/job-test/case-1-baseline',folder=join(home,relative);
  mkdirSync(folder,{recursive:true});
  const output=join(folder,'output.mp4'),alias=join(folder,'歌曲.mp4'),external=join(root,'external');
  writeFileSync(output,'offline movie fixture');linkSync(output,external);
  const destination=join(root,'backup');
  await assert.rejects(backupState({home,destination}),/unsupported_state_entry/);
  linkSync(output,alias);
  await assert.rejects(backupState({home,destination}),/unsupported_state_entry/);
  rmSync(external);
  await backupState({home,destination});
  await verifyBackup({directory:destination});
  for(const file of ['output.mp4','歌曲.mp4']){
    const dest=join(destination,'payload',relative,file);
    assert.equal(lstatSync(dest).nlink,1);
    assert.equal(readFileSync(dest,'utf8'),'offline movie fixture');
    assert.equal(lstatSync(join(folder,file)).nlink,2);
  }
  writeFileSync(output,'changed after backup');
  await verifyBackup({directory:destination});
  assert.equal(readFileSync(join(destination,'payload',relative,'output.mp4'),'utf8'),'offline movie fixture');
});
