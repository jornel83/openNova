/** Explicit user decisions belong to an immutable project delivery version. */
export function initDeliveryDecisions(db){
  db.exec(`CREATE TABLE IF NOT EXISTS project_delivery_decision (
    project_id TEXT NOT NULL, delivery_id TEXT NOT NULL, version TEXT NOT NULL, accepted_at INTEGER NOT NULL,
    PRIMARY KEY(project_id,delivery_id,version));
    CREATE TABLE IF NOT EXISTS project_delivery_action (
    action_id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, result TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS project_delivery_feedback ON records(json_extract(body,'$.entryProject.projectId'))
    WHERE kind='request' AND json_type(body,'$.deliveryRef')='object'`);
}

export function deliveryDecisions(db,projectId){
  const map=new Map();
  if(db.prepare("SELECT 1 FROM sqlite_master WHERE name='project_delivery_decision'").get()){
    for(const row of db.prepare('SELECT delivery_id,version,accepted_at FROM project_delivery_decision WHERE project_id=?').all(projectId))
      map.set(JSON.stringify([row.delivery_id,row.version]),{acceptedAt:row.accepted_at});
  }
  if(db.prepare("SELECT 1 FROM sqlite_master WHERE name='records'").get()){
    const feedback=db.prepare(`SELECT json_extract(body,'$.deliveryRef.id') AS delivery, json_extract(body,'$.deliveryRef.version') AS version,
      MAX(json_extract(body,'$.createdAt')) AS at FROM records WHERE kind='request' AND json_type(body,'$.deliveryRef')='object'
      AND json_extract(body,'$.entryProject.projectId')=? GROUP BY delivery,version`).all(projectId);
    for(const row of feedback){
      const key=JSON.stringify([row.delivery,row.version]);
      map.set(key,{...map.get(key),feedbackAt:row.at});
    }
  }
  return map;
}

export function priorDeliveryAction(db,actionId,fingerprint){
  const row=db.prepare('SELECT fingerprint,result FROM project_delivery_action WHERE action_id=?').get(actionId);
  if(!row)return;
  if(row.fingerprint!==fingerprint)throw Error('delivery_action_conflict');
  return JSON.parse(row.result);
}

export function acceptDeliveryVersions(db,projectId,items,actionId,fingerprint){
  db.exec('BEGIN IMMEDIATE');
  try{
    let result=priorDeliveryAction(db,actionId,fingerprint);
    if(!result){
      const insert=db.prepare('INSERT OR IGNORE INTO project_delivery_decision VALUES(?,?,?,?)');
      const stamp=db.prepare('SELECT accepted_at FROM project_delivery_decision WHERE project_id=? AND delivery_id=? AND version=?');
      const now=Date.now();
      result={items:items.map(({id,version})=>{
        insert.run(projectId,id,version,now);
        return {id,version,acceptedAt:stamp.get(projectId,id,version).accepted_at};
      })};
      db.prepare('INSERT INTO project_delivery_action VALUES(?,?,?)').run(actionId,fingerprint,JSON.stringify(result));
    }
    db.exec('COMMIT');return result;
  }catch(e){db.exec('ROLLBACK');throw e;}
}
