/** Capture complete skill resources into an immutable, repository-shaped archive. */
import {createHash,randomUUID} from 'node:crypto';
import {readFileSync,readdirSync,lstatSync,mkdirSync,writeFileSync,renameSync,rmSync,existsSync,realpathSync} from 'node:fs';
import {join,dirname,relative,isAbsolute} from 'node:path';
import {parse,stringify} from 'yaml';

export const skillNameValid=value=>typeof value==='string'&&value.length<=32&&/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(value);
export const SKILL_FIELD_RULES={
  name:'技能标识须为 1–32 个字符，以小写英文字母 a-z 开头，仅使用小写英文字母、数字和单个短横线分隔的词段；不能以短横线结尾，不能包含中文、空格或连续短横线。例如 csv-amount-summary。',
  description:'适用场景须为非空字符串，最多 2000 个字符；可以使用中文。',
  content:'工作方法须为非空 Markdown 字符串，最多 64000 个 UTF-8 字节，不得含 NUL 字符；可以使用中文，说明适用条件、输入参数、步骤、验证方法和边界。',
};
export const digest=value=>createHash('sha256').update(value).digest('hex');
const inside=(root,path)=>{const part=relative(root,path);return part!=='..'&&!part.startsWith('../')&&!isAbsolute(part);};
const MAX_BYTES=4*1024*1024,MAX_FILES=128;
export const SPARK_TRANSPORT_RESOURCE='tools/spark_transport.py';
export const SPARK_API_RESOURCE='tools/spark_api.py';
export const LEGACY_IMAGE_EXECUTOR_RESOURCES=Object.freeze([
  'tools/__init__.py','tools/image/__init__.py','tools/image/tool.py','tools/image/tool-definitions.json',
  'tools/image/schema.py','tools/image/operations.py','tools/image/generation.py','tools/image/gif_generation.py',
  'tools/image/bundle.py','tools/image/export.py','tools/image/video_gif.py','tools/image/review.py',
  'tools/image/providers/__init__.py','tools/image/providers/ark_provider.py','tools/image/providers/openai_provider.py',
  'tools/image/requirements.lock.txt',
]);
export const LEGACY_SPARK_IMAGE_EXECUTOR_RESOURCES=Object.freeze([
  ...LEGACY_IMAGE_EXECUTOR_RESOURCES,
  'tools/image/providers/spark_provider.py','tools/image/providers/spark_worker.py',
  ...['generate.py','portrait_stage.py','edit_probe.py','portrait_pipeline.json'].map(name=>'tools/image/providers/spark_profile/'+name),
]);
export const SSH_IMAGE_EXECUTOR_RESOURCES=Object.freeze([
  ...LEGACY_SPARK_IMAGE_EXECUTOR_RESOURCES,SPARK_TRANSPORT_RESOURCE,
]);
export const IMAGE_EXECUTOR_RESOURCES=Object.freeze([...SSH_IMAGE_EXECUTOR_RESOURCES,SPARK_API_RESOURCE]);
const VEDA_UPLOAD='tools/video/veda_upload.py';
const HAPPYWAN='tools/video/happywan.py';
const VIDEO_EXECUTOR_RESOURCES=Object.freeze([
  'tools/video/tool.py','tools/video/spark_h3.py','tools/video/spark_veda.py',
  'tools/video/veda_worker.py','tools/video/veda_workflow.json','tools/video/aesthetic_edit.py',
  'tools/video/aesthetic_timeline.ass','tools/video/tool-definitions.json',SPARK_TRANSPORT_RESOURCE,VEDA_UPLOAD,HAPPYWAN,SPARK_API_RESOURCE,
]);

export function supportsSparkVideoApi(root){
  const veda=join(root,'tools/video/spark_veda.py'),cli=join(root,'tools/video/tool.py');
  return [join(root,SPARK_API_RESOURCE),veda,cli].every(path=>lstatSync(path,{throwIfNoEntry:false})?.isFile())&&
    /\bspark_api\b/.test(readFileSync(veda,'utf8'))&&/\bOPENNOVA_SPARK_API_ONLY\b/.test(readFileSync(cli,'utf8'));
}

// Read only already verified modules from the archived executor. Never infer an
// older format just because the shared dependency is missing from a manifest.
export function usesSparkTransport(snapshot,files,modules){
  return modules.some(path=>files.has(path)&&/\bspark_transport\b/.test(readFileSync(join(snapshot.archiveRoot,path),'utf8')));
}

export function skillDocument(name,description,content,invocation={model:true,user:true}){
  const issues=[];
  if(!skillNameValid(name))issues.push({field:'name',message:SKILL_FIELD_RULES.name});
  if(typeof description!=='string'||!description.trim()||description.length>2000)issues.push({field:'description',message:SKILL_FIELD_RULES.description});
  if(typeof content!=='string'||!content.trim()||Buffer.byteLength(content)>64000||content.includes('\0'))issues.push({field:'content',message:SKILL_FIELD_RULES.content});
  // Keep the public error code stable; model tools can surface actionable field details.
  if(issues.length)throw Object.assign(Error('invalid_skill'),{issues});
  return '---\n'+stringify({name,description:description.trim(),
    ...(invocation.model===false?{'disable-model-invocation':true}:{}),
    ...(invocation.user===false?{'user-invocable':false}:{})})+'---\n\n'+content.trim()+'\n';
}

export function parseSkill(bytes){
  if(bytes.length>64000||bytes.includes(0))throw Error('invalid_skill_document');
  const text=bytes.toString('utf8'),match=/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)([\s\S]*)$/.exec(text);
  if(!match)throw Error('invalid_skill_document');
  const meta=parse(match[1]),content=match[2].trim();
  skillDocument(meta?.name,meta?.description,content);
  const flag=(value,fallback)=>{
    if(value===undefined)return fallback;
    if(typeof value==='boolean')return value;
    if(typeof value==='string'&&/^(true|false|yes|no|on|off|1|0)$/i.test(value))return /^(true|yes|on|1)$/i.test(value);
    if(value===0||value===1)return !!value;
    throw Error('invalid_skill_invocation');
  };
  return {name:meta.name,description:meta.description.trim(),content,
    invocation:{model:!flag(meta['disable-model-invocation'],false),user:flag(meta['user-invocable'],true)}};
}

function addFile(files,path,bytes){
  if(files.has(path)||path.split('/').includes('..')||isAbsolute(path)||bytes.length>MAX_BYTES)throw Error('invalid_skill_resource');
  files.set(path,bytes);
  if(files.size>MAX_FILES||[...files.values()].reduce((sum,value)=>sum+value.length,0)>MAX_BYTES)throw Error('skill_bundle_too_large');
}

export function captureBundle(directory,{root,source='personal'}={}){
  const stat=lstatSync(directory);if(!stat.isDirectory()||stat.isSymbolicLink())throw Error('invalid_skill_directory');
  const documentStat=lstatSync(join(directory,'SKILL.md'));if(!documentStat.isFile()||documentStat.isSymbolicLink())throw Error('invalid_skill_document');
  const info=parseSkill(readFileSync(join(directory,'SKILL.md'))),files=new Map(),prefix='skills/'+info.name;
  function visit(path,rel='',depth=0){
    if(depth>8)throw Error('skill_bundle_too_deep');
    for(const entry of readdirSync(path,{withFileTypes:true}).sort((a,b)=>a.name.localeCompare(b.name))){
      if(entry.name.startsWith('.')||entry.name==='__pycache__'||entry.name==='node_modules')continue;
      const child=join(path,entry.name),name=rel?rel+'/'+entry.name:entry.name;
      if(entry.isSymbolicLink())throw Error('skill_resource_symlink');
      if(entry.isDirectory())visit(child,name,depth+1);
      else if(entry.isFile())addFile(files,prefix+'/'+name,readFileSync(child));
      else throw Error('invalid_skill_resource');
    }
  }
  visit(directory);
  // This shipped launcher locates tools/video relative to its repository root.
  // Preserve that layout in the archive so old runs never execute changed files.
  const mapped=source==='bundled'&&({
    'video-production':VIDEO_EXECUTOR_RESOURCES,
    'image-production':IMAGE_EXECUTOR_RESOURCES,
  })[info.name];
  if(mapped&&root){
    const realRoot=realpathSync(root);
    for(const name of mapped){
      const path=join(root,name),stat=lstatSync(path);
      if(!inside(root,path)||!stat.isFile()||stat.isSymbolicLink()||realpathSync(path)!==join(realRoot,name))throw Error('invalid_skill_resource');
      addFile(files,name,readFileSync(path));
    }
  }
  return {...info,files,source};
}

export function editedBundle({name,description,content,previous}){
  const files=new Map();
  if(previous){
    verifySkillSnapshot(previous);
    for(const file of previous.resources)files.set(file.path,readFileSync(join(previous.archiveRoot,file.path)));
    if(previous.name!==name)throw Error('skill_name_changed');
  }
  const invocation={model:previous?.invocation?.model!==false,user:previous?.invocation?.user!==false};
  const document=Buffer.from(skillDocument(name,description,content,invocation));
  files.set('skills/'+name+'/SKILL.md',document);
  return {name,description:description.trim(),content:content.trim(),files,source:'personal',invocation,
    ...(previous?.programFiles?{programFiles:previous.programFiles,baseSkill:previous.baseSkill}:{})};
}

export function archiveBundle(home,bundle){
  const resources=[...bundle.files].sort(([a],[b])=>a.localeCompare(b)).map(([path,bytes])=>({path,sha256:digest(bytes),size:bytes.length}));
  if(resources.length>MAX_FILES||resources.reduce((total,item)=>total+item.size,0)>MAX_BYTES)throw Error('skill_bundle_too_large');
  const version=digest(JSON.stringify(resources)),archiveRoot=join(home,'skills','versions',version),resourceBase={kind:'directory',path:join(archiveRoot,'skills',bundle.name)};
  const value={name:bundle.name,description:bundle.description,version,content:bundle.content,source:bundle.source,
    invocation:bundle.invocation??{model:true,user:true},resourceBase,archiveRoot,resources,resourceDigest:version,
    ...(bundle.programFiles?{programFiles:bundle.programFiles,baseSkill:bundle.baseSkill}:{})};
  verifyProgramManifest(value);
  if(existsSync(archiveRoot)){verifySkillSnapshot(value);return value;}
  mkdirSync(dirname(archiveRoot),{recursive:true,mode:0o700});
  const stage=archiveRoot+'.'+randomUUID()+'.tmp';mkdirSync(stage,{mode:0o700});
  try{
    for(const [path,bytes] of bundle.files){const target=join(stage,path);mkdirSync(dirname(target),{recursive:true,mode:0o700});writeFileSync(target,bytes,{mode:0o400,flag:'wx'});}
    renameSync(stage,archiveRoot);
  }catch(error){rmSync(stage,{recursive:true,force:true});throw error;}
  return value;
}

function verifyProgramManifest(value){
  if(!value.programFiles)return;
  const prefix='skills/'+value.name+'/',entries=new Map(value.resources.map(item=>[item.path,item]));
  const manifest=JSON.stringify({programFiles:value.programFiles,baseSkill:value.baseSkill});
  if(!Array.isArray(value.programFiles)||entries.get(prefix+'program-evidence.json')?.sha256!==digest(manifest))throw Error('skill_snapshot_changed');
  for(const file of value.programFiles){
    const entry=entries.get(prefix+'programs/'+file.name);
    if(!entry||file.sha256!==entry.sha256||file.size!==entry.size)throw Error('skill_snapshot_changed');
  }
}

/** Refuse altered archives rather than loading a later resource into an old run. */
export function verifySkillSnapshot(value){
  if(!value||!skillNameValid(value.name)||!Array.isArray(value.resources)||value.resources.length>MAX_FILES||value.resourceBase?.kind!=='directory'||!value.archiveRoot)throw Error('invalid_skill_snapshot');
  if(digest(JSON.stringify(value.resources))!==value.version)throw Error('skill_snapshot_changed');
  verifyProgramManifest(value);
  const root=realpathSync(value.archiveRoot);
  if(lstatSync(value.archiveRoot).isSymbolicLink()||value.resourceBase.path!==join(value.archiveRoot,'skills',value.name))throw Error('skill_snapshot_changed');
  for(const file of value.resources){
    const path=join(value.archiveRoot,file.path);
    if(!inside(value.archiveRoot,path))throw Error('skill_snapshot_changed');
    const stat=lstatSync(path,{throwIfNoEntry:false});
    if(!stat?.isFile()||stat.isSymbolicLink()||realpathSync(path)!==join(root,file.path)||
        stat.size!==file.size||digest(readFileSync(path))!==file.sha256)throw Error('skill_snapshot_changed');
  }
  if(value.name==='video-production'){
    const files=new Set(value.resources.map(file=>file.path));
    const shared=usesSparkTransport(value,files,['tools/video/spark_h3.py','tools/video/spark_veda.py','tools/video/tool.py']);
    // A previous Veda executor in a saved run never imported the upload module.
    const veda='tools/video/spark_veda.py';
    const resumable=files.has(veda)&&/\bveda_upload\b/.test(readFileSync(join(root,veda),'utf8'));
    if(resumable&&!files.has(VEDA_UPLOAD))throw Error('skill_snapshot_changed');
    // Old runs predate HappyWan. New runs must load their own verified provider.
    const cli='tools/video/tool.py';
    if(!files.has(HAPPYWAN)&&(files.has(cli)&&/\bhappywan\b/.test(readFileSync(join(root,cli),'utf8'))||
      lstatSync(join(root,HAPPYWAN),{throwIfNoEntry:false})))throw Error('skill_snapshot_changed');
    const api=files.has(SPARK_API_RESOURCE);
    if(!api&&(lstatSync(join(root,SPARK_API_RESOURCE),{throwIfNoEntry:false})||
      [veda,cli].some(path=>files.has(path)&&/\b(spark_api|OPENNOVA_SPARK_API_ONLY)\b/.test(readFileSync(join(root,path),'utf8')))))
      throw Error('skill_snapshot_changed');
    if(api){
      // Isolated Python adds these directories to sys.path. Reject injected
      // modules (including cached bytecode) before passing a private pipe.
      for(const dir of ['','tools','tools/video']){
        for(const entry of readdirSync(join(root,dir),{withFileTypes:true})){
          const path=join(dir,entry.name);
          if(entry.isDirectory()&&['skills','tools','tools/video'].includes(path))continue;
          if(!entry.isFile()||!files.has(path)||!VIDEO_EXECUTOR_RESOURCES.includes(path))throw Error('skill_snapshot_changed');
        }
      }
    }
    if(shared?VIDEO_EXECUTOR_RESOURCES.some(path=>![VEDA_UPLOAD,HAPPYWAN,SPARK_API_RESOURCE].includes(path)&&!files.has(path)):
        lstatSync(join(root,SPARK_TRANSPORT_RESOURCE),{throwIfNoEntry:false}))throw Error('skill_snapshot_changed');
  }
  const document=parseSkill(readFileSync(join(value.resourceBase.path,'SKILL.md')));
  if(document.name!==value.name||document.content!==value.content||document.description!==value.description||
    document.invocation.model!==(value.invocation?.model!==false)||document.invocation.user!==(value.invocation?.user!==false))throw Error('skill_snapshot_changed');
  return value;
}
