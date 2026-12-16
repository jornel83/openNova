// This vocabulary is shared by the Host and both windows. Neither a summary
// nor its UI needs an app name, target, input, image, observation or tool ID.
const descriptions=new Map([
  ['read','已读取窗口控件'],
  ['read_timeout','已读取窗口，等待可操作控件超时'],
  ['windows','已读取可见窗口标题'],
  ['screenshot','已获取窗口截图'],
  ['fill_verified','已填写并回读，内容与确认文本一致'],
  ['click_dispatched','已发出点击并回读窗口，请核对实际效果'],
  ['preview_matched','已点击本地预览，回读的预览结果与输入框内容一致'],
  ['preview_dispatched','已发出本地预览点击，请核对预览结果'],
]);
export const computerReceiptText=code=>descriptions.get(code);

function parse(text,limit){
  if(typeof text!=='string'||text.length>limit)return;
  try{return JSON.parse(text);}catch{return;}
}

// Build 39 recorded only the formatted AX tree. Compare the native formatter's
// quoted values in place and fall back to "dispatched" on any ambiguity.
function previewMatches(value){
  if(value.app!=='OpenNova Practice'||value.truncated!==false)return false;
  const lines=value.tree.split('\n');
  const field=(id,role)=>{
    const rows=lines.filter(line=>line.includes(' id="practice.'+id+'"'));
    if(rows.length!==1)return;
    const match=/^ *- (?:\[\d+\] )?(AXTextField|AXStaticText) [^"]* = ("(?:[^"\\]|\\.)+") /.exec(rows[0]);
    if(match?.[1]===role)return match[2];
  };
  const input=field('input','AXTextField');
  return !!input&&input===field('result','AXStaticText');
}

function outcome(action,message){
  if(message.role!=='tool'||message.source?.kind!=='tool'||message.source.callId!==message.toolCallId||
    message.isError!==false||!Array.isArray(message.content)||message.content.length!==1||message.content[0]?.type!=='text')return;
  const value=parse(message.content[0].text,128*1024);
  if(value?.source!=='opennova.computer-use')return;
  if(action==='screenshot'){
    if(typeof value.imageRef==='string'&&value.imageRef&&!value.dispatched)return 'screenshot';
    return;
  }
  if(typeof value.tree!=='string')return;
  if(value.dispatched===false){
    if(action==='windows'&&value.tree==='')return 'windows';
    if(action==='read')return value.wait?.status==='timeout'?'read_timeout':'read';
  }
  // performComputerAction returns a successful fill only after verifying the
  // same field. An ordinary click proves dispatch, never its intended effect.
  if(value.dispatched!==true)return;
  if(action==='fill')return 'fill_verified';
  if(action==='click')return 'click_dispatched';
  if(action==='click_preview')return previewMatches(value)?'preview_matched':'preview_dispatched';
}

/** Trusted Harness events already scoped to a single admitted computer request. */
export function computerReceipts(events){
  const calls=new Map();
  for(const event of events){
    const data=event?.data;
    if(event?.type==='tool/call'){
      const id=data?.callId;
      if(typeof id!=='string'||!id)continue;
      if(calls.has(id)){calls.set(id,null);continue;}
      if(data.name!=='computer_use'||calls.size>=24)continue;
      const action=parse(data.arguments,8192)?.action;
      calls.set(id,{turn:data.turn,step:data.step,action});
    }else if(event?.type==='tool/result'){
      const id=data?.message?.toolCallId,call=calls.get(id);
      if(!call)continue;
      if(call.settled||call.turn!==data.turn||call.step!==data.step){calls.set(id,null);continue;}
      call.settled=true;
      call.code=outcome(call.action,data.message);
    }
  }
  return [...calls.values()].map(call=>call?.code).filter(Boolean);
}
