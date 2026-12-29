import React from 'react';
import {Btn} from './short-video-shared.jsx';
import {Progress} from './short-video-studio.jsx';
import {Review} from './short-video-review.jsx';
import {feedbackLabel} from './short-video-discussion.mjs';

// This is a native conversation card, never markup supplied by the model.
export function ShortVideoCard({session,read,onFrame,onOpen,draft,onSettingsChange,blocked}) {
  const {w,act,waiting,error,warn}=session;
  const ready=w.status==='ready';
  return <section className="sv sv-inline" aria-label="短视频审阅">
    {(error||read.error)&&<div role="alert" className="sv-warning sv-row"><span className="sv-grow">{error||read.error}</span>
      <Btn onClick={()=>{warn('');read.reload();}}>刷新状态</Btn></div>}
    <fieldset disabled={waiting || blocked}>
      {(ready||['visualReview','inspect'].includes(w.job?.kind))&&<React.Activity mode={ready?'visible':'hidden'}>
        <Review key={session.editScope} w={w} act={act} go={onOpen} onFrame={onFrame}
          initialSettings={draft?.settings} initialOutput={draft?.output} onSettingsChange={onSettingsChange}/>
      </React.Activity>}
      {!ready&&<Progress w={w} act={act}/>}
    </fieldset>
  </section>;
}

export function VideoFeedbackTarget({w,frame,remove,disabled,onReview,linked,toggle}) {
  const historical=frame && (frame.version!==w.currentVersion || w.unsavedCut);
  return <div className="wb-shot-feedback-context wb-video-target">
    <button type="button" onClick={onReview} title="定位到成片或分镜卡片">
      <strong>{frame ? feedbackLabel(frame) : w.currentVersion ? '审阅第 '+w.currentVersion+' 版' : '查看分镜与剪辑'}</strong>
    </button>
    <span role="status">{!linked ? '本轮为普通提问，不附带短片信息' : historical ? '此画面仅供讨论' : w.status!=='ready' ? '本轮结束后可发送，草稿会保留' :
      w.proposal ? '可以继续讨论或调整方案' : frame ? '画面已附上，发送后再讨论' : '可粘贴截图或暂停视频提意见'}</span>
    {frame ? <button type="button" disabled={disabled} onClick={remove}>移除画面</button> :
      <button type="button" disabled={disabled} onClick={toggle}>{linked?'本轮不关联短片':'关联短片'}</button>}
  </div>;
}
