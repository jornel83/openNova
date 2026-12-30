/** Only the separately assembled bundle carries this marker. No request or environment override. */
import {existsSync} from 'node:fs';
import {join} from 'node:path';
import {ROOT} from '../runtime/sources.mjs';

export const friendsBeta=existsSync(join(ROOT,'packaging/macos/friends-beta.json'));

// Called on both loopback interfaces. The native controller still uses
// authenticated /voice/publish, /voice/poll and /voice-device-settings in standby.
export function betaRestricted(path,body) {
  return path==='/spark-access'||path==='/background-task-feature-upgrade'||
    path.startsWith('/desktop/')||path==='/desktop-open'||path.startsWith('/computer-')||
    path==='/voice-control'||path==='/voice-devices'||path==='/voice-devices-select'||
    path==='/short-video-state'&&body?.pairVideo===true||
    path==='/project-development-open'&&body?.kind==='opennova'||
    path==='/background-task-start'&&body?.selfDevelopment===true||
    path==='/model-chatgpt-account-select'||path.startsWith('/model-')&&body?.id==='chatgpt';
}
