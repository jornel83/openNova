/** Offline SDK verification for a previously signature-checked Beta bundle. */
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {existsSync,mkdtempSync,readdirSync,readFileSync,realpathSync,rmSync} from 'node:fs';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {join,sep} from 'node:path';
import {pathToFileURL} from 'node:url';

const json=path=>JSON.parse(readFileSync(path,'utf8'));
const local='engine/siwc/packages/local';

export async function probeSIWC(code){
  const entry=join(code,local);
  const modules=join(code,'engine/siwc/node_modules');
  const require=createRequire(join(entry,'package.json'));
  const names=['graceful-fs','jose','openai','proper-lockfile','retry','signal-exit'];
  assert.deepEqual(readdirSync(modules).sort(),names);
  for(const name of names){
    const dir=join(modules,name);
    assert.ok(realpathSync(require.resolve(name)).startsWith(dir+sep),name);
    assert.ok(readdirSync(dir).some(file=>/^license(\.|$)/i.test(file)),name);
  }
  assert.equal(typeof require('openai/streaming').Stream,'function');
  const {siwcModule}=await import(pathToFileURL(join(code,'services/agent/siwc.mjs')));
  assert.equal(siwcModule(),join(entry,'dist/index.js'));
  const {createChatGPT}=await import(pathToFileURL(siwcModule()));
  const storage=mkdtempSync(join(tmpdir(),'beta-siwc-'));
  try{
    // No keychain access, login, callback server, credentials or model requests.
    const blocked=()=>assert.fail('Unexpected credential or browser operation');
    const client=createChatGPT({
      appId:'opennova-beta-probe',appName:'OpenNova Beta',redirectPort:0,storageDir:storage,
      credentialEncryption:{id:'test-only',isAvailable:async()=>true,encrypt:blocked,decrypt:blocked},
      openBrowser:blocked,
    });
    for(const method of ['signIn','cancelSignIn','selectProfile','streamItems','streamResponse','disconnect']){
      assert.equal(typeof client[method],'function',method);
    }
    assert.deepEqual(await client.getSession(),{status:'disconnected',sharing:false});
    assert.deepEqual(await client.listProfiles(),[]);
    client.cancelSignIn();
    assert.deepEqual(readdirSync(storage),[]);
  }finally{
    rmSync(storage,{recursive:true,force:true});
  }
}

if(process.argv[1]===import.meta.filename){
  process.umask(0o077);
  const resources=join(realpathSync(process.argv[2]),'Contents/Resources');
  const code=join(resources,'app');
  const release=json(join(resources,'release.json'));
  assert.equal(release.channel,'friends-beta');
  assert.equal(release.chatgptOAuth,true);
  assert.deepEqual(json(join(code,'packaging/macos/friends-beta.json')),
    {channel:'friends-beta',version:2,chatgptOAuth:true});
  const {artifacts}=json(join(code,'output/build/manifest.json'));
  const files=readdirSync(join(code,local,'dist'),{recursive:true}).sort();
  assert.deepEqual(files,['LICENSE','THIRD_PARTY_NOTICES.md','docs','docs/dependency-inventory.json',
    'errors.js','index.js','items.js','models.js','oauth.js','responses.js','storage.js','stream-transport.js']);
  for(const file of files){
    if(file==='docs')continue;
    const path=join(local,'dist',file);
    assert.equal(artifacts[path],createHash('sha256').update(readFileSync(join(code,path))).digest('hex'),path);
  }
  for(const file of ['LICENSE','THIRD_PARTY_NOTICES.md','docs/dependency-inventory.json']){
    const expected=readFileSync(join(code,'engine/siwc',file));
    assert.ok(expected.length>0&&readFileSync(join(code,local,'dist',file)).equals(expected),file);
  }
  for(const name of ['errors','index','items','responses','stream-transport']){
    const header=readFileSync(join(code,local,'dist',name+'.js'),'utf8').split('\n',2);
    assert.ok(header[0].startsWith('// Modified by OpenNova')&&header[1].includes('SIWC Noncommercial License'),name);
  }
  for(const path of ['services/agent/authorize.mjs',local+'/src','engine/siwc/packages/react','engine/siwc/examples']){
    assert.ok(!existsSync(join(code,path)),path);
  }
  await probeSIWC(code);
  console.log('OpenNova Beta',release.version,'ChatGPT SDK 离线加载、声明、账号隔离和 API Key 运行依赖检查通过。');
}
