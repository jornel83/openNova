import test from 'node:test';
import assert from 'node:assert/strict';
import {deliveryTime,filmExports,filmReply} from '../web/film-playback.mjs';
import {validateEmbeddedSpec} from '../web/workbench-conversation-spec.mjs';

const project={id:'p',workspace:'/local/项目 A'};
const make=(id,time,digit)=>({id,projectId:'p',taskId:id,version:digit.repeat(64),kind:'video',
  source:{type:'film',edition:'edition-'+id,runId:'run-'+id,taskId:id},createdAt:time,
  status:'ready',capabilities:{preview:true},filmExport:{path:'exports/'+id+'/final.mp4'}});
const a=make('first',1,'a'),b=make('later',3,'b');
const films=filmExports([a,b,{...b,projectId:'other'},{...a,source:{...a.source,shotId:'S01'}}],project.id);
function match(input,text='好的',createdAt=5,items=films){
  return filmReply(project,{input,projectId:'p',createdAt,status:'completed'},text,items)?.id;
}

test('a reply references only the film available in its own turn, including original or previous editions',()=>{
  assert.deepEqual(films,[b,a]);
  assert.equal(match('播放成片','好的',2),a.id);
  assert.equal(match('再看修订版'),b.id);
  assert.equal(match('播放原版'),a.id);
  assert.equal(match('播放上一版成片'),a.id);
  assert.equal(match('查看交付视频','[原版](<file:///local/项目%20A/exports/first/final.mp4>)'),a.id);
  assert.equal(match('查看交付视频','[其他](</outside/final.mp4>)'),undefined);
  assert.equal(match('播放成片','好的',5,[{...b,status:'unavailable'},a]),undefined);
  for(const input of ['不要播放视频','帮我看下素材视频','查看 S03 样片','重新生成视频','查看版式'])assert.equal(match(input),undefined);
});

test('completion notifications must match the production and run, and the model cannot request an internal playback component',()=>{
  const m={projectId:'p',kind:'task_notification',taskId:b.taskId,runId:b.source.runId,createdAt:8,notificationStatus:'accepted'};
  assert.equal(deliveryTime(b,[m,{...m,createdAt:9,runId:'another'}]),8);
  assert.equal(deliveryTime(b,[{...m,notificationObsolete:true},{...m,projectId:'other'}]),b.createdAt);
  assert.equal(validateEmbeddedSpec({root:'x',elements:{x:{type:'FilmPlayback',props:{id:b.id,links:[],text:'fake'}}}}),null);
});
