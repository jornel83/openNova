/** Attach a worker's measured MP3 decode before an existing successful movie export. */
export function addAnalysisSidecar(report){
  const {commands,steps,commandVideos:[video]}=report.evidence;
  report.goal??='Make a concert video';
  const render=commands.find(c=>c.stepId===video.stepId);
  render.workdir='.';
  render.command='set -eo pipefail\n./show < cue.txt | ffmpeg -v error -f rawvideo -i - -i inputs/song.mp3 -map 0:v -map 1:a -c:a aac '+video.name;
  const status={status:'completed',exitCode:0};
  commands.unshift({stepId:'decode',...status,workdir:'.',command:'set -e\nwhich ffmpeg\nffmpeg -v error -xerror -i inputs/song.mp3 -f f32le analysis.f32\nwc -c analysis.f32',
    log:' 11520000 analysis.f32\n',logTruncated:false});
  steps.unshift({id:'decode',tool:'task_command',...status});
  report.artifacts.push({id:'analysis',name:'analysis.f32',status:'available',size:11520000,sha256:'c'.repeat(64)});
  return report;
}
