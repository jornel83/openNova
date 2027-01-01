/** Exercise the archived CLI and fd3. Replace every network and subprocess entry
 * before loading any executor code. Fake job IDs and request counts survive restarts. */
import {spawn} from 'node:child_process';
import assert from 'node:assert/strict';
import {existsSync,mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {archiveBundle,captureBundle} from '../../skills/bundle.mjs';
import {ROOT} from '../../../runtime/sources.mjs';

const wrapper=String.raw`import hashlib,json,os,sys,subprocess,socket,runpy
from pathlib import Path
def forbidden(*a, **kw):
    Path('forbidden').touch()
    raise AssertionError('unexpected network or subprocess')
socket.create_connection=socket.getaddrinfo=subprocess.Popen=forbidden
assert sys.flags.isolated and sys.flags.dont_write_bytecode
assert os.environ['OPENNOVA_SPARK_API_FD']=='3' and os.environ['OPENNOVA_SPARK_API_ONLY']=='1'
assert not any(k in os.environ for k in ('SSH_AUTH_SOCK','OPENNOVA_SPARK_SSH_HOST','ARK_API_KEY','DASHSCOPE_API_KEY','HTTPS_PROXY','PYTHONPATH'))
assert 'a'*64 not in repr((os.environ,sys.argv))
mode=sys.argv[1]
sys.argv=sys.argv[2:]
sys.path.insert(0,str(Path(sys.argv[0]).parents[1]))
import spark_api
def request(self,method,path,**kw):
    assert self._token=='a'*64
    with Path('calls').open('a') as out: print(method,path,file=out)
    if path=='capabilities':
        if mode=='revoked': raise spark_api.ApiError('spark_api_unauthorized')
        info=dict(version=1,instanceId='b'*32,userId='owner',models=['minimax-h3-veda'],vedaMemoryGiB=64)
        if mode=='landscape': info['vedaRatios']=['9:16','16:9']
        return info
    if path.startswith('uploads/'):
        if method=='GET': raise spark_api.ApiError('spark_api_missing')
        if mode=='interrupted': raise spark_api.ApiError('spark_api_unavailable')
        return dict(offset=len(kw['data']),complete=True)
    assert path.startswith('jobs/')
    remote=Path(path.split('/')[1])
    if method=='PUT':
        assert not remote.exists()
        body=json.loads(kw['data'])
        if mode=='landscape': assert body.pop('ratio')=='16:9'
        assert set(body)=={'model','seconds','prompt','references','seed'}
        job=dict(id=remote.name,status='queued',seconds=body['seconds'],seed=body['seed'],memory_limit_gib=64,
                 promptSha256=hashlib.sha256(body['prompt'].encode()).hexdigest())
        if body['references']: job.update(first_frame_sha256=body['references'][0])
        if mode=='landscape': job.update(ratio='16:9')
        remote.write_text(json.dumps(job))
        if mode=='lost': raise spark_api.ApiError('spark_api_unavailable')
        return job
    if mode=='lost': raise spark_api.ApiError('spark_api_missing')
    return dict(json.loads(remote.read_text()),status='failed' if mode=='failed' else 'in_progress')
spark_api.Client._json=request
runpy.run_path(sys.argv[0],run_name='__main__')
`;

// Tests that replace the entire transport still cross the host's
// pre-dispatch connection check. Do not give an empty home SSH authority.
const owner={endpoint:'https://video.example.ts.net:9443',token:'a'.repeat(64),instanceId:'b'.repeat(32),userId:'owner'};
export function mockVideoOwner(home){
  mkdirSync(join(home,'credentials'),{recursive:true,mode:0o700});
  writeFileSync(join(home,'credentials','spark-api.json'),JSON.stringify(owner),{flag:'wx',mode:0o600});
}

export function offlineSparkVideo(){
  let mode='running',home,workspace;
  const connection={...owner};
  const profile=overrides=>writeFileSync(join(home,'credentials','spark-api.json'),JSON.stringify(overrides?.disabled?overrides:{...connection,...overrides}),{mode:0o600});
  function setup(f){
    ({home,workspace}=f);
    mkdirSync(join(home,'credentials'),{recursive:true,mode:0o700});
    profile();
    return archiveBundle(home,captureBundle(join(ROOT,'skills/video-production'),{root:ROOT,source:'bundled'}));
  }
  return {setup,profile,connection,setMode(value){mode=value;},
    calls:()=>existsSync(join(workspace,'calls'))?readFileSync(join(workspace,'calls'),'utf8').trim().split('\n'):[],
    spawn:(_,args,options)=>{
      assert.deepEqual(args.slice(0,2),['-I','-B']);
      assert.equal(options.stdio[3],'pipe');
      return spawn('python3.11',['-I','-B','-c',wrapper,mode,...args.slice(2)],options);
    }};
}
