// Shared by the storyboard button and the host that binds its authorization.
import {sparkVeda,isRecastVideoModel,recastVideoModelLabel} from './aesthetic-video-models.mjs';

const identifier=value=>typeof value==='string'&&/^[\p{L}\p{N}_-][\p{L}\p{N}_. -]{0,63}$/u.test(value);
export const filmEditionButton='确认分镜，生成镜头并自动合成成片';

export function isFilmEditionConfirmation(input){
  return typeof input==='string'&&/^确认分镜「[^\n]+」[^\n]*并按本版时间线自动在本地合成、导出成片（[a-f0-9]{16}）(?:$|：\n)/u.test(input);
}

export function filmEditionConfirmation(edition,motions){
  if(!edition||!identifier(edition.version)||!Array.isArray(edition.generateShots)||edition.generateShots.length>50||
      !edition.generateShots.every(identifier)||new Set(edition.generateShots).size!==edition.generateShots.length||
      !/^[a-f0-9]{64}$/.test(edition.timelineSha256??''))return null;
  const model=edition.videoModel??sparkVeda.id;
  if(!isRecastVideoModel(model))return null;
  const label=recastVideoModelLabel(model);
  // Legacy confirmations remain bound to their original generation method.
  const method=motions?.some(m=>m.route==='local'||m.route==='hybrid')?
    '按本镜需要使用本地图形处理或 '+label+' 制作 ':'使用 '+label+' 生成 ';
  const shots=edition.generateShots.length?method+[...edition.generateShots].sort().join('、'):'使用现有镜头';
  return `确认分镜「${edition.version}」，${shots}，并按本版时间线自动在本地合成、导出成片（${edition.timelineSha256.slice(0,16)}）`;
}
