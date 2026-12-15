import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {parseArgs} from 'node:util';
import {correctFilmSubmission} from '../services/bot/tasks/film-production.mjs';

// Like the film history importer, this maintenance CLI instantiates no host,
// workers, skill executor, or transport. Apply only with the host quiesced.
export function correctFilmHistory(db,manifest,{apply=false}={}){
  db.exec(apply?'BEGIN IMMEDIATE':'BEGIN');
  try{
    const result=correctFilmSubmission(db,manifest,{apply});
    db.exec('COMMIT');
    return result;
  }catch(error){db.exec('ROLLBACK');throw error;}
}

if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
  const {values}=parseArgs({options:{db:{type:'string'},manifest:{type:'string'},apply:{type:'boolean'}}});
  if(!values.db||!values.manifest)throw Error('usage: node scripts/correct-film-submission.mjs --db bridge.sqlite --manifest correction.json [--apply]');
  // Fail rather than create an empty SQLite file for an incorrect path.
  const path=resolve(values.db);
  if(values.apply){const probe=new DatabaseSync(path,{readOnly:true});probe.close();}
  const db=new DatabaseSync(path,{readOnly:!values.apply});
  try{
    db.exec('PRAGMA busy_timeout=5000');
    const manifest=JSON.parse(readFileSync(values.manifest,'utf8'));
    console.log(JSON.stringify(correctFilmHistory(db,manifest,{apply:!!values.apply}),null,2));
  }finally{db.close();}
}
