import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {parseArgs} from 'node:util';
import {initFilmProduction, importFilm} from '../services/bot/tasks/film-production.mjs';
import {recordFilmReview} from '../services/bot/tasks/film-production-evidence.mjs';
import {prepareFilmHistory} from '../services/bot/tasks/film-production-history.mjs';

/** Dedicated connection, no task manager, queue or remote transport. The savepoint covers validation and all metadata writes. */
export function importFilmHistory(db, manifest, {apply = false} = {}) {
  db.exec('SAVEPOINT import_film_history');
  try {
    const result = prepareFilmHistory(db, manifest);
    if (apply) {
      initFilmProduction(db);
      importFilm(db, result);
      for (const review of result.reviews) recordFilmReview(db, review);
    }
    db.exec('RELEASE import_film_history');
    return result;
  } catch (error) {
    db.exec('ROLLBACK TO import_film_history');
    db.exec('RELEASE import_film_history');
    throw error;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const {values} = parseArgs({options:{db:{type:'string'},manifest:{type:'string'},'export-path':{type:'string'},apply:{type:'boolean'}}});
  if (!values.db || !values.manifest) throw Error('usage: node scripts/import-film-history.mjs --db bridge.sqlite --manifest film.json [--export-path project/relative.mp4] [--apply]');
  const db = new DatabaseSync(values.db, {readOnly:!values.apply});
  try {
    db.exec('PRAGMA busy_timeout=5000');
    const manifest = JSON.parse(readFileSync(values.manifest,'utf8'));
    if (values['export-path'] !== undefined) manifest.exportPath = values['export-path'];
    const result = importFilmHistory(db, manifest, {apply:values.apply});
    console.log(JSON.stringify({applied:!!values.apply,...result},null,2));
  } finally { db.close(); }
}
