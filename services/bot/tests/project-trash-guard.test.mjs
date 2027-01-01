import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {lstatSync,mkdirSync,mkdtempSync,realpathSync,renameSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {DEFAULT_PROJECT_ID,ProjectStore} from '../projects/store.mjs';
import {inspectTrashTarget} from '../projects/trash-guard.mjs';

function fixture(t){
  const db=new DatabaseSync(':memory:');
  const root=realpathSync(mkdtempSync(join(tmpdir(),'opennova-trash-guard-')));
  const oldHome=process.env.HOME;
  t.after(()=>{
    if(oldHome===undefined)delete process.env.HOME;else process.env.HOME=oldHome;
    db.close();
    rmSync(root,{recursive:true,force:true});
  });
  const folder=(...parts)=>{
    const path=join(root,...parts);
    mkdirSync(path,{recursive:true});
    return path;
  };
  process.env.HOME=folder('user');
  const profile=folder('user','Library','Application Support','OpenNova Workbench Candidate');
  const store=new ProjectStore({ops:{db},developerMode:{enabled:true},home:folder('user','Library','Application Support','OpenNova Workbench Candidate','bot'),
    workspace:folder('user','Library','Application Support','OpenNova Workbench Candidate','Workspace')});
  const create=directory=>store.mutate({action:'create',actionId:randomUUID(),name:'普通项目',directory}).result;
  const modify=(project,patch)=>store.mutate({action:'update',actionId:randomUUID(),
    projectId:project.id,revision:project.revision,...patch}).result;
  const inspect=project=>inspectTrashTarget(store,project);
  return {root,profile,store,folder,create,modify,inspect};
}

test('independent siblings keep separate identities and only the managed workspace itself is eligible',t=>{
  const {folder,store,create,inspect}=fixture(t);
  const a=create(folder('项目','one')),b=create(folder('项目','two'));
  const first=inspect(a);
  assert.equal(first.directory,a.directory);
  assert.deepEqual(first,JSON.parse(JSON.stringify(first)));
  assert.notEqual(first.ino,inspect(b).ino);
  assert.equal(first.parentIno,inspect(b).parentIno);
  const managed=create(null);
  const info=inspect(managed);
  assert.equal(info.directory,join(store.home,'projects',managed.id,'workspace'));
  assert.equal(info.ino,String(lstatSync(managed.workspace,{bigint:true}).ino));
  assert.equal(info.parentDev,String(lstatSync(dirname(managed.workspace),{bigint:true}).dev));
  assert.throws(()=>inspect({...managed,workspace:a.directory}),/project_delete_changed/);
  assert.throws(()=>inspect(create(dirname(managed.workspace))),/project_delete_protected/);
  assert.throws(()=>inspect(managed),/project_delete_shared/);
});

test('default workspace, macOS bundles, profile, home and backup roots cannot be trashed',t=>{
  const {store,folder,inspect,create}=fixture(t);
  assert.throws(()=>inspect(store.get(DEFAULT_PROJECT_ID)),/project_delete_protected/);
  for(const directory of [store.workspace,store.home,dirname(store.home),folder('user'),folder('user','Documents'),
    folder('user','.local','share','opennova','backups','automatic'),folder('editor.APP','Contents'),
    folder('OpenNova.payload'),folder('user','.Trash','item'),folder('user','Library','new-config')]){
    assert.throws(()=>inspect(create(directory)),/project_delete_protected/,directory);
  }
});

test('a registered source is protected through a symbolic link, its ancestors and descendants',t=>{
  const {root,profile,folder,create,inspect}=fixture(t);
  const source=folder('work','OpenNova'),link=join(root,'source-alias');
  symlinkSync(source,link,'dir');
  mkdirSync(join(profile,'config'));
  writeFileSync(join(profile,'config','development-source.json'),JSON.stringify({version:1,source:link}));
  for(const path of [dirname(source),source,folder('work','OpenNova','src'),link]){
    assert.throws(()=>inspect(create(path)),/project_delete_protected/);
  }
});

test('temporary and cloud roots are protected without suppressing their independent projects',t=>{
  const {folder,create,inspect}=fixture(t);
  const before=process.env.TMPDIR;
  t.after(()=>{if(before===undefined)delete process.env.TMPDIR;else process.env.TMPDIR=before;});
  process.env.TMPDIR=folder('scratch','temp');
  const cloud=folder('user','Library','Mobile Documents','com~apple~CloudDocs');
  for(const root of [process.env.TMPDIR,cloud]){
    const sub=join(root,'one');
    mkdirSync(sub);
    assert.equal(inspect(create(sub)).directory,sub);
    assert.throws(()=>inspect(create(root)),/project_delete_protected/);
  }
  assert.throws(()=>inspect(create(dirname(process.env.TMPDIR))),/project_delete_protected/);
});

test('recognize a relocated OpenNova checkout independently of its filename or a project flag',t=>{
  const {folder,create,inspect}=fixture(t);
  const source=folder('ordinary');
  folder('ordinary','.git');
  writeFileSync(join(source,'package.json'),JSON.stringify({name:'opennova'}));
  writeFileSync(join(source,'pnpm-lock.yaml'),'');
  writeFileSync(join(folder('ordinary','services','bot','web'),'workbench.jsx'),'');
  writeFileSync(join(folder('ordinary','services','bot','tasks'),'manager.mjs'),'');
  assert.throws(()=>inspect(create(folder('ordinary','services','bot'))),/project_delete_protected/);
  assert.throws(()=>inspect(create(source)),/project_delete_protected/);
});

test('legacy self-development tasks still protect a checkout and its ancestors',t=>{
  const {store,folder,create,inspect}=fixture(t);
  const source=folder('workspace','checkout');
  store.db.exec('CREATE TABLE background_task (id TEXT PRIMARY KEY,body TEXT NOT NULL)');
  store.db.prepare('INSERT INTO background_task VALUES (?,?)').run('legacy-task',JSON.stringify({
    selfDevelopment:true,projectId:'old',candidateReview:{source}
  }));
  assert.throws(()=>inspect(create(dirname(source))),/project_delete_protected/);
});

test('self-development protection survives renaming, scene changes and rebinding the same row',t=>{
  const {store,folder,create,modify,inspect}=fixture(t);
  const directory=folder('source');
  const {result:original}=store.prepareDevelopment({actionId:randomUUID(),revision:store.state().revision,
    directory,selfDevelopment:true}).commit();
  const renamed=modify(original,{name:'随手记'});
  assert.throws(()=>inspect(renamed),/project_delete_protected/);
  const rebound=modify(renamed,{directory:folder('other'),sceneId:'general'});
  assert.equal(rebound.selfDevelopment,undefined);
  assert.throws(()=>inspect(rebound),/project_delete_protected/);
  assert.throws(()=>inspect(create(directory)),/project_delete_protected/);
  assert.throws(()=>inspect(create(folder('source','nested'))),/project_delete_protected/);
});

test('an archived, shared or nested project blocks removal in either direction',t=>{
  const {folder,create,modify,inspect}=fixture(t);
  const a=create(folder('shared')),b=create(folder('shared','child'));
  assert.throws(()=>inspect(b),/project_delete_shared/);
  modify(b,{action:'archive'});
  assert.throws(()=>inspect(a),/project_delete_shared/);
  const c=create(folder('another'));
  create(c.directory);
  assert.throws(()=>inspect(c),/project_delete_shared/);
  const d=create(folder('Case-Variant'));
  create(folder('case-variant'));
  assert.throws(()=>inspect(d),/project_delete_shared/);
});

test('a missing archived workspace below a redirected parent remains a conflict',t=>{
  const {root,folder,create,modify,inspect}=fixture(t);
  const a=create(folder('external')),b=create(folder('other','old'));
  modify(b,{action:'archive'});
  renameSync(join(root,'other'),join(root,'moved'));
  symlinkSync(a.directory,join(root,'other'),'dir');
  assert.throws(()=>inspect(a),/project_delete_shared/);
});

test('directory and parent replacements invalidate the snapshot, a symlink substitution fails closed',t=>{
  const {root,folder,create,inspect}=fixture(t);
  const a=create(folder('parent','target'));
  const original=inspect(a);
  renameSync(a.directory,join(root,'moved'));
  assert.throws(()=>inspect(a),/project_directory_unavailable/);
  folder('parent','target');
  const replacement=inspect(a);
  assert.notEqual(replacement.ino,original.ino);
  renameSync(dirname(a.directory),join(root,'moved-parent'));
  folder('parent');
  renameSync(join(root,'moved-parent','target'),a.directory);
  assert.equal(inspect(a).ino,replacement.ino);
  assert.notEqual(inspect(a).parentIno,replacement.parentIno);
  renameSync(a.directory,join(root,'stored'));
  symlinkSync(join(root,'stored'),a.directory,'dir');
  assert.throws(()=>inspect(a),/project_delete_changed/);
});
