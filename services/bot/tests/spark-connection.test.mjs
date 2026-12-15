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

test('image and video connection codes present safe, specific advice',()=>{
  for(const [code,text] of [['spark_connection_timeout',/连接 Spark 超时/],['spark_auth_failed',/身份验证/],
      ['spark_submit_unconfirmed',/避免重复生成/]]){
    const message=vedaFailure('S01',{error_code:code},'private').failureMessage;
    assert.match(message,text);
    assert.doesNotMatch(message,/private/);
    assert.match(errorText(Error(code)),text);
  }
});
