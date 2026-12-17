import {randomUUID} from 'node:crypto';

// One outstanding operation per Bot home. Never store the target, text,
// screenshot, approval or anything that would let us replay the operation.
export function computerReview(db){
  db.exec(`CREATE TABLE IF NOT EXISTS computer_review (
    slot INTEGER PRIMARY KEY CHECK (slot=1),
    id TEXT NOT NULL, action TEXT NOT NULL CHECK (action IN ('fill','click'))
  )`);
  const read=db.prepare('SELECT id,action FROM computer_review WHERE slot=1');
  const reserve=db.prepare('INSERT INTO computer_review(slot,id,action) VALUES (1,?,?)');
  const remove=db.prepare('DELETE FROM computer_review WHERE slot=1 AND id=?');
  return {
    pending:()=>read.get()??null,
    begin(action){
      const id=randomUUID();
      // A synchronous, committed reservation must precede native dispatch.
      // Uniqueness also prevents a second owner replacing a pending review.
      if(db.isTransaction)throw Error('computer_review_unavailable');
      reserve.run(id,action);
      return {id,action};
    },
    clear(id){
      if(db.isTransaction||remove.run(id).changes!==1)throw Error('computer_expired');
    },
  };
}
