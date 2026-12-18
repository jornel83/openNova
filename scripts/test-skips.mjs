/** A second Node reporter alongside the normal live spec reporter. */
export default async function* skipped(source){
  for await(const {type,data} of source){
    if(type==='test:pass'&&(data.skip||data.todo)){
      const reason=data.skip||data.todo;
      yield JSON.stringify({test:data.name,reason:typeof reason==='string'?reason:data.skip?'skipped':'todo'})+'\n';
    }
  }
}
