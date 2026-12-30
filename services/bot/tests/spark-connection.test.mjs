import {PassThrough} from 'node:stream';
import assert from 'node:assert/strict';
import test from 'node:test';
import {observeSpark,videoConnection,withSparkVideo} from '../spark-connection.mjs';
import {filmProgress} from '../tasks/film-progress.mjs';
import {recastProgress} from '../recast-activity.mjs';
import {vedaFailure} from '../skills/veda.mjs';
import {errorText} from '../web/api.mjs';

test('Spark executor forwards only bounded stages even when diagnostics or split messages arrive',()=>{
  const stream=new PassThrough(),phases=[];
  observeSpark(stream,p=>phases.push(p));
  stream.write('private\nOPENNOVA_SPARK {"phase":"conn');
  stream.write('ecting","attempt":0}\nOPENNOVA_SPARK {"phase":"retrying","attempt":2,"detail":"private"}\n');
  for(const phase of ['__proto__','private','<b>spark</b>'])stream.write('OPENNOVA_SPARK '+JSON.stringify({phase,attempt:2})+'\n');
  stream.write('OPENNOVA_SPARK {"phase":"retrying","attempt":4}\nOPENNOVA_SPARK }\n');
  stream.end('OPENNOVA_SPARK {"phase":"checking","attempt":1}\n');
  assert.deepEqual(phases,['connecting','reconnecting2','checking']);
});

const download={downloadedBytes:65536,totalBytes:131072,bytesPerSecond:4096};
const progressLine=patch=>'OPENNOVA_SPARK '+JSON.stringify({phase:'downloading',attempt:0,...download,...patch});

test('Spark download reports absolute offsets and unknown totals across partial stderr writes',()=>{
  const stream=new PassThrough(),events=[];
  observeSpark(stream,(phase,transfer)=>events.push({phase,...transfer}));
  const line=progressLine({}).padEnd(256);
  stream.write(line.slice(0,37));
  assert.deepEqual(events,[]);
  stream.write(line.slice(37)+'\n'+progressLine({totalBytes:0,bytesPerSecond:0})+'\n');
  stream.end(progressLine({downloadedBytes:download.totalBytes})+'\r\n');
  assert.deepEqual(events,[
    {phase:'downloading',...download},
    {phase:'downloading',...download,totalBytes:0,bytesPerSecond:0},
    {phase:'downloading',...download,downloadedBytes:download.totalBytes},
  ]);
});

test('Spark download ignores unsafe counters, diagnostics, retry claims and overlong or incomplete lines',()=>{
  const stream=new PassThrough(),events=[];
  observeSpark(stream,(phase,transfer)=>events.push({phase,...transfer}));
  for(const key of ['attempt',...Object.keys(download)])
    for(const invalid of [undefined,null,false,{},[0],'1',0.5,-1,Number.MAX_SAFE_INTEGER+1])
      stream.write(progressLine({[key]:invalid})+'\n');
  for(const invalid of [{attempt:1},{downloadedBytes:download.totalBytes+1},{details:'private'}])
    stream.write(progressLine(invalid)+'\n');
  stream.write('private '+progressLine({})+'\nOPENNOVA_SPARK {broken}\n'+progressLine({}).padEnd(257)+'\n');
  stream.write('x'.repeat(257));
  stream.write(progressLine({})+'\n');
  stream.end(progressLine({downloadedBytes:0})+'\n'+progressLine({}));
  assert.deepEqual(events,[{phase:'downloading',...download,downloadedBytes:0}]);
});

test('connection labels belong to one transient job and clear when its observer settles',async()=>{
  const db={},record={id:'one',provider:'minimax-h3-veda',runId:'first'};
  await withSparkVideo(db,record,async({spark,onSparkProgress})=>{
    assert.equal(spark,true);
    onSparkProgress('reconnecting2');
    assert.equal(videoConnection(db,{...record,runId:'next'}),undefined);
    assert.equal(videoConnection({},record),undefined);
    const shot={id:'S01',kind:'generate',status:'unknown',connection:videoConnection(db,record)};
    const p=filmProgress({shots:[shot],taskStatus:'running'});
    assert.match(p.label,/S01.*重连.*2\/3/);
    assert.equal(p.phase,'generating');
    assert.match(recastProgress({stage:'preparing',imagePhase:shot.connection}).label,/重连.*2\/3/);
  });
  assert.equal(videoConnection(db,record),undefined);
  await withSparkVideo(db,{...record,provider:'ark'},async options=>assert.deepEqual(options,{}));
});

test('Veda reports only validated transfer counters, separate from GPU progress and durable receipts',async()=>{
  const db={},record={id:'video',provider:'minimax-h3-veda',runId:'first'};
  await withSparkVideo(db,record,async({onSparkProgress})=>{
    const stream=new PassThrough();
    observeSpark(stream,onSparkProgress);
    function emit(values){
      stream.write('OPENNOVA_SPARK '+JSON.stringify({phase:'uploading',attempt:0,uploadedBytes:637440,totalBytes:2063826,
        bytesPerSecond:7168,details:'private',...values})+'\n');
    }
    const progress=()=>filmProgress({shots:[{id:'S03',kind:'generate',status:'unknown',connection:videoConnection(db,record)}]});
    for(const invalid of [{uploadedBytes:-1},{totalBytes:0},{uploadedBytes:2063827},{bytesPerSecond:1.2},
      {uploadedBytes:'3'},{bytesPerSecond:Number.MAX_SAFE_INTEGER+1},{bytesPerSecond:-1},{totalBytes:null}])emit(invalid);
    assert.equal(videoConnection(db,record),undefined);
    emit({});
    assert.deepEqual(videoConnection(db,record),{phase:'uploading',uploadedBytes:637440,totalBytes:2063826,bytesPerSecond:7168});
    assert.equal(videoConnection(db,{...record,runId:'second'}),undefined);
    assert.match(progress().label,/S03 正在上传首帧 31%/);
    assert.match(progress().summary,/622.5 KiB \/ 1.97 MiB · 上段平均 7 KiB\/s/);
    assert.equal(progress().upload,true);
    emit({uploadedBytes:2063825,bytesPerSecond:0});
    assert.match(progress().label,/99%/);
    assert.doesNotMatch(progress().summary,/B\/s/);
    emit({phase:'verifying',uploadedBytes:2063826});
    assert.match(progress().label,/核验首帧/);
    assert.doesNotMatch(progress().label,/已接单|已生成/);
    stream.write(progressLine({})+'\n');
    assert.match(progress().label,/核验首帧/);
    stream.end('OPENNOVA_SPARK {"phase":"checking","attempt":0}\n');
    assert.equal(videoConnection(db,record),'checking');
    assert.equal(progress().upload,undefined);
  });
  assert.equal(videoConnection(db,record),undefined);
  for(const [recoveryCode,expect] of [['spark_upload_interrupted',/上传待确认/],['spark_upload_conflict',/核验未通过/],
    ['spark_upload_memory_changed',/内存设置待恢复/]]){
    const progress=filmProgress({shots:[{id:'S03',kind:'generate',status:'unknown',recoveryCode}],outputStatus:'available'});
    assert.equal(progress.phase,'generation_attention');
    assert.match(progress.label,expect);
    assert.doesNotMatch(progress.label,/恢复取回/);
  }
});

test('image and video connection codes present safe, specific advice',()=>{
  for(const [code,text] of [['spark_connection_timeout',/连接 Spark 超时/],['spark_auth_failed',/身份验证/],
      ['spark_submit_unconfirmed',/避免重复生成/],['spark_upload_interrupted',/首帧上传尚未确认/],['spark_upload_conflict',/停止续传/],
      ['spark_upload_memory_changed',/恢复原任务的内存设置/]]){
    const message=vedaFailure('S01',{error_code:code},'private').failureMessage;
    assert.match(message,text);
    assert.doesNotMatch(message,/private/);
    assert.match(errorText(Error(code)),text);
  }
});
