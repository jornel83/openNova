/** Immutable report shape shared by command video review and workbench tests. */
export function recoveredProbeReport({id='report',taskId='task',runId='run',assignmentVersion=1}={}){
  const time={taskId,runId,assignmentVersion};
  const movie={id:'movie',name:'show.mp4',status:'available',deliveryRole:'primary',size:1024,sha256:'a'.repeat(64)};
  const commands=[
    {stepId:'probe',status:'failed',exitCode:1,command:"pwd; which python3 ffprobe; ffprobe -hide_banner inputs/音乐.wav; python3 -c 'import numpy,optional_lib'",
      log:'Traceback (most recent call last):\n  File "<string>", line 1, in <module>\nModuleNotFoundError: No module named \'optional_lib\'\n',logTruncated:false},
    {stepId:'export',status:'completed',exitCode:0,command:'python3 render.py'},
    {stepId:'verify',status:'completed',exitCode:0,command:'python3 verify.py'},
  ];
  const steps=commands.map(({stepId:id,status,exitCode})=>({id,tool:'task_command',status,exitCode}));
  return {id,...time,version:1,status:'completed',summary:'导出并检查了成片。',artifacts:[movie],
    evidence:{execution:{status:'completed',exitCode:0,cleanupConfirmed:true},captureIncomplete:false,steps,commands,checks:[],
      commandVideos:[{...time,stepId:'export',artifactId:movie.id,name:movie.name,size:movie.size,sha256:movie.sha256,
        duration:15,width:1920,height:1080,videoCodec:'h264',audioCodec:'aac'}]}};
}
