import {mapAiNumbers,sparkSpec} from '../images/ai-edit-spec.mjs';

export const maxRefs = 15;
const MiB = 1024 ** 2;
const slot = refs => {
  let number = 2;
  while (refs.some(item => item.number === number)) number++;
  return number;
};

export function attachRefs(current, assets, replace) {
  const refs = current.filter(item => item.number !== replace);
  for (const asset of assets) {
    if (refs.length === maxRefs) throw Error('每轮最多使用 15 张参考图。');
    refs.push({...asset, number:replace || slot(refs)});
  }
  return refs.sort((a,b) => a.number - b.number);
}

// Only renumber the inserted text. Existing references and the original
// history retain their numbers, even when an old number is now occupied.
export function mergePrevious(draft, includeRefs, append) {
  const refs = [...draft.refs];
  const numbers = new Map();
  if (includeRefs) {
    for (const item of draft.parent.refs || []) {
      const same = refs.find(ref => ref.sha256 && ref.sha256 === item.sha256);
      let number = same?.number;
      if (!same) {
        if (refs.length === maxRefs) throw Error('合计超过 15 张参考图，请先移除部分图片。');
        number = refs.some(ref => ref.number === item.number) ? slot(refs) : item.number;
        refs.push({...item, number});
      }
      numbers.set(item.number, number);
    }
  }
  const previous = mapAiNumbers(draft.parent.brief, (n, original) =>
    numbers.has(n) && numbers.get(n) !== n ? '图 ' + numbers.get(n) : original);
  const brief = [append && draft.brief.trim(), previous].filter(Boolean).join('\n');
  if (brief.length > 1000) throw Error('合计超过 1000 字，请先精简当前想法。');
  return {brief, refs:refs.sort((a,b) => a.number - b.number), removed:null};
}

export async function localAsset(file, reference, title = reference ? '参考图' : '底图') {
  const limit = reference ? 8 : 20;
  if (!/^image\/(jpeg|png|webp)$/i.test(file.type) || !/\.(jpe?g|png|webp)$/i.test(file.name) || !file.size)
    throw Error('请选择静态 JPG、PNG 或 WebP 图片。');
  if (file.size > limit * MiB) throw Error(`${title}不能超过 ${limit} MiB。`);
  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    return {file, name:file.name, width:image.naturalWidth, height:image.naturalHeight};
  } catch {
    throw Error('无法读取图片，请更换文件。');
  } finally {
    URL.revokeObjectURL(url);
  }
}

export function newBase(base) {
  return {base, source:null, parent:null};
}

export async function readImages({base, refs, removed}, files, target) {
  const issues = [];
  const next = {};
  for (const file of files) {
    const asBase = target === 1 || (target === 'paste' && !base);
    const replace = target > 1 ? target : null;
    if (!asBase && !replace && refs.length >= maxRefs) {
      issues.push('每轮最多添加 15 张参考图，多出的图片未添加。');
      break;
    }
    try {
      const item = await localAsset(file, !asBase);
      if (asBase) {
        base = item;
        Object.assign(next, newBase(base));
      } else {
        refs = attachRefs(refs, [item], replace);
        next.refs = refs;
        if (refs.some(ref => ref.number === removed?.number)) next.removed = null;
      }
      if (replace || target === 1) break;
    } catch (e) {
      issues.push(`「${file.name}」${e.message}`);
    }
  }
  return {...next,error:issues.join(' ')};
}

function descriptor({name, path, sha256}) {
  return {name,path,sha256};
}

// A project, each upload and the workflow request have separate idempotency
// keys. Retain successful uploads even if the user changes the prompt on retry.
export async function prepareImageProject(api, draft, patch, {projectId, selectProject, title}) {
  const {base, brief, directory} = draft;
  const session = draft.submission ?? {
    projectId, uploads:new WeakMap(),
    creation:projectId ? null : {
      action:'create', actionId:crypto.randomUUID(), sceneId:'film', directory:directory.trim(),
      name:title + ' · ' + base.name.replace(/\.[^.]+$/, '').slice(0,120), goal:brief.trim(),
    },
  };
  patch({submission:session, status:'正在准备项目…', error:''});
  if (!session.projectId) {
    const created = await api.call('project-action', session.creation);
    session.projectId = created.result.id;
  }
  const id = session.projectId;
  async function save(item, slot, purpose, label) {
    if (!item.file) return descriptor(item);
    const upload = session.uploads.get(item.file) || {actionId:crypto.randomUUID()};
    session.uploads.set(item.file, upload);
    if (!upload.result) {
      patch({status:`正在保存${label}…`});
      const data = await api.uploadProjectAsset({
        projectId:id, file:item.file, actionId:upload.actionId, slot, purpose,
      });
      upload.result = {name:data.originalName, path:data.relativePath, sha256:data.sha256};
    }
    return upload.result;
  }
  async function submit(endpoint, payload, status = '正在提交本轮…') {
    patch({status});
    const expectedProject = await selectProject(id, (await api.call('projects', {})).state);
    const key = JSON.stringify(payload);
    if (session.key !== key) Object.assign(session, {key,actionId:crypto.randomUUID()});
    const {workflow} = await api.call(endpoint, {...payload, expectedProject, actionId:session.actionId});
    return {id,workflow};
  }
  return {save,submit};
}

export async function generateRound(api, draft, patch, {projectId, revision, selectProject, provider}) {
  const {base, refs, brief, quality, count, ratio, source} = draft;
  if(provider==='spark'){
    patch({status:'正在核对生成尺寸…',error:''});
    const {h3Image}=await api.call('ai-edit-config',{action:'h3'});
    if(!sparkSpec(draft,h3Image))throw Error('ai_edit_spark_unsupported');
  }
  const {save,submit} = await prepareImageProject(api, draft, patch, {projectId, selectProject, title:'AI 改图'});
  const saved = await save(base, 'ai-base', 'AI 改图底图', '图 1'), references = [];
  for (const ref of refs) {
    const item = await save(ref, 'ai-ref', 'AI 改图参考图', '图 ' + ref.number);
    references.push({...item, number:ref.number});
  }
  return submit('ai-edit-action', {
    action:'generate', revision, base:saved, refs:references, brief:brief.trim(), quality, ratio, count,
    ...(source && {source}), provider, allowGeneration:true,
  });
}
