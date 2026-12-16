import test from 'node:test';
import assert from 'node:assert/strict';
import {computerReceiptText,computerReceipts,computerEvidence} from '../desktop/computer-receipts.mjs';
import {canOpenPractice,computerReasonText} from '../desktop/computer-outcome.mjs';

const phrase='春天 "你好" \\private';
const input='  - [1] AXTextField focused valueWritable=true selectionWritable=true = '+JSON.stringify(phrase)+
  ' placeholder="输入一句话" description="练习短句" id="practice.input" selection=[2,0] actions=["AXShowMenu","AXConfirm"]';
const result=text=>'  - [3] AXStaticText selectionWritable=false = '+JSON.stringify(text)+' id="practice.result" selection=[0,0]';
const tree=input+'\n'+result(phrase);
function pair(step,action,fields={}){
  const callId='secret-'+step,source={kind:'tool',callId};
  const receipt={source:'opennova.computer-use',app:'OpenNova Practice',windowId:'132',
    observation:'secret-observation',tree,truncated:false,dispatched:true,...fields};
  const message={role:'tool',source,toolCallId:callId,isError:false,content:[{type:'text',text:JSON.stringify(receipt)}]};
  return [
    {type:'tool/call',data:{turn:2,step,callId,name:'computer_use',arguments:JSON.stringify({action,text:phrase})}},
    {type:'tool/result',data:{turn:2,step,message}},
  ];
}

test('the failed fourth model step retains only verified, non-replayable practice outcomes',()=>{
  const events=[
    ...pair(1,'read',{dispatched:false,tree:result('等待预览')}),
    ...pair(2,'fill',{tree:input+'\n'+result('等待预览')}),
    ...pair(3,'click_preview'),
    {type:'assistant/attempt',data:{turn:2,step:4,stream:[]}},
    {type:'turn/end',data:{turn:2,reason:{kind:'error',error:{code:'model_provider_failed'}}}},
  ];
  const codes=computerReceipts(events);
  assert.deepEqual(codes,['read','fill_verified','preview_matched']);
  assert.match(computerReceiptText(codes[2]),/预览结果与输入框内容一致/);
  assert.doesNotMatch(JSON.stringify(codes.map(computerReceiptText)),/secret|春天|private|practice|132/i);
});

test('a preview click alone cannot prove that the post-click input and result match',()=>{
  for(const fields of [
    {truncated:true},{tree:input},{tree:input+'\n'+result('等待预览')},{tree:tree+'\n'+result(phrase)},
    {tree:tree.replace('AXStaticText','AXButton')},{tree:tree.replace('practice.result','practice.caption')},
    {tree:result('')+'\n'+input},{tree:'预览结果 '+phrase},
  ])assert.deepEqual(computerReceipts(pair(1,'click_preview',fields)),['preview_dispatched']);
  assert.deepEqual(computerReceipts(pair(1,'click',{app:'Private editor'})),['click_dispatched']);
  assert.match(computerReceiptText('click_dispatched'),/请核对/);
});

test('only the verified failed practice read can offer a local launch, including Build 40 sessions',()=>{
  function failed(app,reason='请先打开目标应用，并确认名称或应用标识。'){
    const events=pair(1,'read');
    events[0].data.arguments=JSON.stringify({action:'read',app});
    Object.assign(events[1].data.message,{isError:true,content:[{type:'text',text:'Error: '+reason}]});
    return events;
  }
  for(const selector of ['OpenNova Practice','local.opennova.computer-practice']){
    for(const message of [undefined,computerReasonText('app_not_running')]){
      const {computerOutcome,computerReceipts}=computerEvidence(failed(selector,message));
      assert.equal(computerOutcome.status,'not_executed');
      assert.ok(canOpenPractice(computerOutcome));
      assert.equal(computerReceipts,undefined);
    }
  }
  const unpaired=failed('OpenNova Practice');
  unpaired[1].data.message.source.callId='foreign';
  for(const events of [unpaired,failed('OpenNova Practice copy'),failed('/tmp/OpenNova Practice.app'),
    failed('OpenNova Practice','untrusted private title'),failed('OpenNova Practice',computerReasonText('window_unavailable')),
    failed('OpenNova Practice','目标应用未打开或无法核验身份。请先打开应用并确认名称。')]){
    const result=computerEvidence(events);
    assert.equal(canOpenPractice(result.computerOutcome),false);
    assert.doesNotMatch(JSON.stringify(result),/private|foreign|Practice|secret/);
  }
  for(const key of [undefined,{},'constructor','__proto__','untrusted'])assert.equal(computerReasonText(key),undefined);
});

test('execution states reflect verified effects without converting a click or an incomplete write into success',()=>{
  assert.deepEqual(computerEvidence([]).computerOutcome,{status:'not_executed',reason:'no_action'});
  const read=pair(1,'read',{dispatched:false});
  const fill=pair(2,'fill');
  assert.equal(computerEvidence([...read,...fill,...pair(3,'click_preview')]).computerOutcome.status,'completed');
  assert.equal(computerEvidence([...read,...fill,...pair(3,'click')]).computerOutcome.status,'uncertain');
  const write=pair(3,'click');
  Object.assign(write[1].data.message,{isError:true,content:[{type:'text',text:'Error: '+computerReasonText('input_uncertain')}]});
  assert.deepEqual(computerEvidence([...read,...fill,...write]),{
    computerOutcome:{status:'uncertain',reason:'input_uncertain'},computerReceipts:['read','fill_verified']});
  assert.equal(computerEvidence([...read,write[0]]).computerOutcome.status,'uncertain');
  const timeout=pair(1,'read',{dispatched:false,wait:{status:'timeout'}});
  assert.equal(computerEvidence(timeout).computerOutcome.status,'failed');
  const reread=[...timeout,...pair(2,'read',{dispatched:false})];
  assert.equal(computerEvidence([...reread,...pair(3,'fill')]).computerOutcome.status,'completed');
  assert.equal(computerEvidence([...reread,...pair(3,'click')]).computerOutcome.status,'uncertain');
  assert.equal(computerEvidence([...pair(0,'click'),...timeout]).computerOutcome.status,'uncertain');
});

test('summaries never expose target labels, captured content or text from tool messages',()=>{
  const codes=computerReceipts([
    ...pair(1,'windows',{dispatched:false,tree:'',windows:[{title:'private-title'}]}),
    ...pair(2,'screenshot',{imageRef:'private-ref',dispatched:undefined,tree:undefined}),
    ...pair(3,'read',{dispatched:false,tree:'private-tree',wait:{status:'timeout'}}),
    ...pair(4,'fill',{app:'private-app',message:'private-message'}),
    ...pair(5,'click',{app:'private-app',targets:[{label:'private-target'}]}),
  ]);
  assert.deepEqual(codes,['windows','screenshot','read_timeout','fill_verified','click_dispatched']);
  assert.ok(codes.every(code=>typeof computerReceiptText(code)==='string'));
  assert.doesNotMatch(codes.map(computerReceiptText).join(''),/private|secret|春天/);
  for(const value of ['toString','__proto__','private',null,{toString(){throw Error('coercion');}}])
    assert.equal(computerReceiptText(value),undefined);
});

test('only successful, unambiguous, ordered pairs of Harness tool events count',()=>{
  const [call,response]=pair(1,'fill');
  for(const events of [[],[call],[response],[response,call],[call,call,response],[call,response,response],
    pair(1,'fill',{dispatched:false}),pair(1,'click',{dispatched:'true'}),pair(1,'fill',{source:'untrusted'}),
    pair(1,'screenshot',{imageRef:undefined}),pair(1,'unknown')])assert.deepEqual(computerReceipts(events),[]);
  for(const change of [
    events=>{events[0].data.name='other';},
    events=>{events[0].data.arguments='{' ;},
    events=>{events[1].data.turn++;},
    events=>{events[1].data.step++;},
    events=>{events[1].data.message.toolCallId='foreign';},
    events=>{events[1].data.message.source.callId='foreign';},
    events=>{events[1].data.message.role='assistant';},
    events=>{events[1].data.message.isError=true;},
    events=>{events[1].data.message.content[0].text='not json';},
    events=>{events[1].data.message.content[0].type='image';},
  ]){
    const events=pair(1,'fill');
    change(events);
    assert.deepEqual(computerReceipts(events),[]);
  }
  const many=Array.from({length:25},(_,i)=>pair(i+1,'read',{dispatched:false})).flat();
  assert.equal(computerReceipts(many).length,24);
});
