// One sendNativeMessage invocation per process. Both supported Mac architectures
// use little-endian native order. Never wait for Chrome to close the input pipe.
const maxInput=512,maxOutput=4096;

async function readDiscovery(input,timeoutMs){
  const frame=Buffer.alloc(4+maxInput);
  let used=0;
  const timer=setTimeout(()=>input.destroy(),timeoutMs);
  try{
    for await(const chunk of input){
      if(!(chunk instanceof Uint8Array)||used+chunk.length>frame.length)return false;
      frame.set(chunk,used);
      used+=chunk.length;
      if(used<4)continue;
      const length=frame.readUInt32LE();
      if(!length||length>maxInput||used>length+4)return false;
      if(used<length+4)continue;
      // Give the stream one turn to expose trailing bytes already queued in
      // another chunk, without waiting for a second message or for EOF.
      input.read(0);
      await new Promise(resolve=>setImmediate(resolve));
      if(input.readableLength||input.errored)return false;
      const text=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(frame.subarray(4,used));
      const body=JSON.parse(text);
      // Both key orders are legal. The two literal fields contain no whitespace.
      // Round-trip comparison rejects duplicate keys hidden by JSON.parse.
      return body?.version===1&&body.action==='discover'&&Object.keys(body).length===2&&
        text.replace(/[ \r\n\t]/g,'')===JSON.stringify(body);
    }
    return false;
  }finally{clearTimeout(timer);}
}

function encode(body){
  const payload=Buffer.from(JSON.stringify(body));
  if(payload.length>maxOutput)throw Error('oversize');
  const frame=Buffer.alloc(4+payload.length);
  frame.writeUInt32LE(payload.length);
  frame.set(payload,4);
  return frame;
}

export async function serveNativeMessage({input=process.stdin,output=process.stdout,discover,timeoutMs=2500}){
  let frame;
  try{
    if(await readDiscovery(input,timeoutMs))frame=encode(await discover());
  }catch{}
  frame??=encode({error:'unavailable'});
  // A closed pipe can fail after write() has returned. Never retry an uncertain
  // delivery, print a diagnostic to stdout, or repeat the ticket request.
  await new Promise(done=>{
    const timer=setTimeout(()=>{output.destroy();done();},timeoutMs);
    const finish=()=>{clearTimeout(timer);done();};
    output.once('error',finish);
    try{
      output.write(frame,error=>{
        if(!error)output.off('error',finish);
        finish();
      });
    }catch{finish();}
  });
}
