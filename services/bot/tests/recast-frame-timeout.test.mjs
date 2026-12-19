import test from 'node:test';
import assert from 'node:assert/strict';
import {createNativeFileReader} from '../../agent/native-file-reader.mjs';
import {createHostFileReaders} from '../host.mjs';

test('only ChatGPT first-frame analysis uses the 180 second read deadline',async()=>{
  const text=JSON.stringify({status:'read',content:'画面内容',limitation:null});
  const clientFactory=async()=>({streamItems:async()=>({output:[{type:'message',role:'assistant',
    status:'completed',content:[{type:'output_text',text}]}]})});
  const {readNative,readRecastFrame}=createHostFileReaders({
    nativeFileReader:options=>createNativeFileReader({...options,clientFactory}),
    getProvider:ref=>ref,
  });
  const deadlines=[];
  const image={providerRef:{id:'chatgpt',model:'fixture'},bytes:Buffer.from('image'),mime:'image/png',
    filename:'template-frame.png',question:'描述画面',requireVision:true,onTiming:t=>deadlines.push(t.timeoutMs)};
  assert.equal((await readRecastFrame(image)).status,'read');
  assert.equal((await readNative({...image,filename:'first-frame.png'})).status,'read');
  assert.equal((await readNative({...image,filename:'file.pdf',mime:'application/pdf',requireVision:false})).status,'read');
  // A text-only provider exercises the shared non-ChatGPT deadline without making a network call.
  const other=await readRecastFrame({...image,providerRef:{id:'deepseek',model:'fixture'}});
  assert.equal(other.status,'unreadable');
  assert.deepEqual(deadlines,[180_000,90_000,90_000,480_000]);
});
