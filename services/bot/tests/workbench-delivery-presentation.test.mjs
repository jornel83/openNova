import assert from 'node:assert/strict';
import test from 'node:test';
import { partitionDeliveries } from '../web/delivery-presentation.mjs';
import { buildConversationSpec } from '../web/workbench-conversation-spec.mjs';

const project = {id:'p'};
const source = {type:'report', reportId:'r', taskId:'master'};
const common = {projectId:project.id, groupId:'master', version:'v', createdAt:20, status:'ready', source};
const report = {...common, id:'b', kind:'report', summary:'[打开成片](file:///project/final-r5.mp4)'};
const movie = {...common, id:'c', kind:'video', name:'final-r5.mp4'};
const recipe = {...common, id:'a', kind:'file', name:'r5.json', source:{...source, artifactId:'x', workspaceSidecar:true},
  capabilities:{open:true, feedback:true, preview:true, accept:false}};

test('stable delivery categories keep ordinary files first, then reports, then workspace recipes and logs', () => {
  const data = {...recipe, id:'data', name:'results.json'};
  const config = {...recipe, id:'config', name:'render-config.yml'};
  const log = {...recipe, id:'log', name:'logs/run.log'};
  const trace = {...recipe, id:'trace', name:'stderr.txt', kind:'document'};
  const items = Object.freeze([recipe, report, movie, config, log, data, trace]);
  const {primary, technical} = partitionDeliveries(items);
  assert.deepEqual(primary, [movie, data, report]);
  assert.deepEqual(technical, [recipe, config, log, trace]);
  assert.equal(technical[0], recipe);
  assert.deepEqual(partitionDeliveries([movie, recipe]), {primary:[movie], technical:[recipe]});
});

test('standalone, user-facing, failed and actionable attachments stay in the primary list', () => {
  const userFile = {...recipe, source};
  const named = {...report, summary:'已交付 `r5.json` 和成片'};
  const unrelated = {...report, source:{...source, reportId:'another'}};
  for (const items of [
    [recipe], [recipe, unrelated], [recipe, named, movie], [userFile, report],
    [{...recipe, status:'failed'}, report],
    [{...recipe, status:'working'}, report],
    ...['accept', 'apply', 'reviewAccept', 'reviewReturn', 'answer', 'cancel'].map(key =>
      [{...recipe, capabilities:{[key]:true}}, report]),
  ]) {
    const {primary, technical} = partitionDeliveries(items);
    assert.deepEqual(technical, []);
    assert.equal(primary.length, items.length);
  }
});

test('a local movie leads the card and only its own passive engineering files fold away', () => {
  const video = {...movie, deliveryRole:'primary', source:{...source, artifactId:'movie'}};
  const script = {...recipe, name:'stage.py', deliveryRole:'supporting', source:{...source, artifactId:'script'}};
  const track = {...script, id:'music', name:'track.wav', kind:'audio'};
  const cover = {...common, id:'cover', name:'poster.jpg', kind:'image'};
  const tooLarge = {...track,status:'unavailable',capabilities:{}};
  assert.deepEqual(partitionDeliveries([video,tooLarge]),{primary:[video],technical:[tooLarge]});
  assert.deepEqual(partitionDeliveries([script,cover,track,report,video]),
    {primary:[video,cover,report], technical:[script,track]});
  const {elements} = buildConversationSpec({project, messages:[], deliveries:[script,cover,track,report,video]});
  assert.deepEqual(elements['delivery-turn-a-card'].props,{ids:['c','cover','b','a','music'],technicalCount:2});
  for(const items of [
    [script,report], [script,{...video,status:'unavailable'}],
    [script,{...video,source:{...source,reportId:'elsewhere'}}],
    [{...script,capabilities:{apply:true}},video], [{...script,status:'failed'},video],
  ]) assert.deepEqual(partitionDeliveries(items).technical,[]);
});

test('group sorting keeps chronological anchors and does not cross a user turn', () => {
  const messages = [{id:'next', createdAt:30, input:'再导出', status:'completed'}];
  const later = {...movie, id:'d', createdAt:40};
  const {elements} = buildConversationSpec({project, messages, deliveries:[later, report, movie, recipe]});
  assert.deepEqual(elements.stream.children.map(id => id.startsWith('turn-') ? elements[id].type : id),
    ['delivery-turn-a', 'UserTurn', 'NovaTurn', 'delivery-turn-d']);
  assert.deepEqual(elements['delivery-turn-a-card'].props, {ids:['c', 'b', 'a'], technicalCount:1});
  assert.deepEqual(elements['delivery-turn-d-card'].props, {ids:['d']});
});

test('a fixed-template export keeps its own player ahead of the report and companion recipe', () => {
  const recast = {projectId:project.id, taskId:'master', version:'board', previews:[{id:'S02'}]};
  const film = {...movie, createdAt:10, source:{...source, type:'film', edition:recast.version}};
  const {elements} = buildConversationSpec({
    project:{...project, sceneId:'film', recastMode:'fixed-template'}, recast, deliveries:[report, recipe, film],
  });
  assert.deepEqual(elements.stream.children, ['project-intro', 'recast-workflow', 'delivery-turn-c', 'delivery-turn-a']);
  assert.deepEqual(elements['delivery-turn-c-card'].props, {ids:['c']});
  assert.deepEqual(elements['delivery-turn-a-card'].props, {ids:['b', 'a'], technicalCount:1});
});

test('a review notice keeps its movie visible and does not repeat all engineering links',()=>{
  const video={...movie,taskId:'master',title:'灯光.mp4',deliveryRole:'primary'};
  const script={...recipe,taskId:'master',name:'show.cpp',title:'show.cpp',deliveryRole:'supporting'};
  const note={kind:'task_notification',id:'notice',taskId:'master',reportId:'r',projectId:'p',createdAt:30,text:'请核对成片'};
  const deliveries=[script,{...report,taskId:'master'},video];
  const inline=buildConversationSpec({project,messages:[note],deliveries});
  assert.equal(inline.elements.stream.children.at(-1),'delivery-turn-a');
  assert.equal(Object.values(inline.elements).filter(item=>item.type==='DeliveryLink').length,0);
  const separated=buildConversationSpec({project,messages:[{id:'next',createdAt:25,input:'后续要求',status:'completed'},note],deliveries});
  assert.equal(separated.elements.stream.children[0],'delivery-turn-a');
  const ids=Object.values(separated.elements).filter(item=>item.type==='DeliveryLink').map(i=>i.props.id);
  assert.deepEqual(ids,['c','b']);
});
