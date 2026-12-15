// Summarize host records from this request chain. The native session retains the actual tool output.
export function recoveryReceipts(ops,record,originId){
  const tools=[],jobs=[],seen=new Set();
  const {projectId}=record;
  const toolRows=ops.db.prepare(`SELECT coalesce(json_extract(body,'$.tool'),json_extract(body,'$.operation')) AS tool,
    json_extract(body,'$.callId') AS callId,json_extract(body,'$.status') AS status,json_extract(body,'$.exitCode') AS exitCode
    FROM records WHERE kind='tool' AND json_extract(body,'$.projectId')=? AND json_extract(body,'$.requestId')=?
    ORDER BY rowid DESC LIMIT ?`);
  const jobRows=ops.db.prepare(`SELECT t.id AS taskId,json_extract(t.body,'$.status') AS taskStatus,
    json_extract(t.body,'$.filmProduction.version') AS version,json_extract(v.body,'$.remoteTaskId') AS remoteId,
    json_extract(v.body,'$.remoteStatus') AS remoteStatus FROM background_task t
    LEFT JOIN task_video_remote v ON json_extract(v.body,'$.taskId')=t.id
    WHERE json_extract(t.body,'$.projectId')=? AND json_extract(t.body,'$.requestId')=?
    ORDER BY t.rowid DESC,v.rowid DESC LIMIT ?`);
  while(originId&&!seen.has(originId)&&seen.size<16){
    const source=ops.request(originId);
    if(source.projectId!==projectId||source.binding?.focus!=='work')break;
    seen.add(originId);
    tools.push(...toolRows.all(projectId,originId,32-tools.length));
    jobs.push(...jobRows.all(projectId,originId,32-jobs.length));
    originId=source.continuationOf;
  }
  return {kind:'project_recovery_receipts',tools,jobs,usage:'沿用原会话已完成的工具结果。有任务编号时先查原任务状态；已提交的视频只查询原远端编号。提交结果不明时先核对记录，无法确认就告知用户，不重复提交。回执仅是历史记录，授权范围仍按用户原要求。'};
}
