import {realpathSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {parseArgs} from 'node:util';
import {syncFilmDownload} from '../services/bot/tasks/film-download-sync.mjs';

const {values}=parseArgs({options:{db:{type:'string'},task:{type:'string'},shot:{type:'string'},decision:{type:'string'},apply:{type:'boolean'}}});
if(![values.db,values.task,values.shot,values.decision].every(Boolean))throw Error('usage: node scripts/sync-film-download.mjs --db bridge.sqlite --task taskId --shot shotId --decision decisionId [--apply]');
const db=new DatabaseSync(realpathSync(values.db),{readOnly:!values.apply});
try {
  db.exec('PRAGMA busy_timeout=5000');
  const result=syncFilmDownload(db,{taskId:values.task,shotId:values.shot,decisionId:values.decision},{apply:!!values.apply});
  console.log(JSON.stringify(result,null,2));
} finally {db.close();}
