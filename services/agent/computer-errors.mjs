// The model and both windows receive only fixed descriptions, never a native
// diagnostic, a selector, a window title or text copied from a tool result.
const descriptions=Object.freeze({
  denied:'未获得授权，本次电脑操作已结束。',
  timeout:'确认超时，本次电脑操作已停止。',
  invalid_wait:'仅普通应用的控件读取可指定等待目标，请填写 1 到 160 字的准确控件名称，首尾不留空格。',
  wait_timeout:'等待控件时辅助程序响应超时。请核对窗口后重新读取。',
  locked:'无法确认桌面已解锁。请解锁 Mac 后重新发起请求。',
  system_permission:'需要系统授权。请在电脑操作面板中打开系统权限，按提示为辅助程序授权。',
  app_unavailable:'当时未找到目标应用。请先打开目标应用，并确认名称或应用标识。',
  window_unavailable:'当时未找到当前桌面可见的应用窗口。请恢复最小化的窗口，或切换到它所在的桌面。',
  app_changed:'应用身份发生变化，原授权已失效。',
  window_changed:'窗口发生变化，请重新读取窗口后再操作。',
  read_only:'本次观察仅支持读取。请确认窗口已完整显示，且控件可用。截图后操作普通应用需先重新读取控件。',
  invalid_target:'目标控件无效。请重新读取窗口，选择该次观察列出的目标和动作。',
  target_changed:'控件或内容发生变化，原确认已失效。请重新检查目标。',
  sensitive:'当前窗口包含受保护的控件，本次操作已停止。请勿提供密码或验证码。',
  observation_required:'观察已失效，请重新读取目标窗口。',
  titles_only:'本轮仅授权查看窗口标题和单独确认的截图。如需读取控件或练习输入，请重新发起请求。',
  vision_unavailable:'当前模型不支持窗口截图。可以使用可读控件，不会自动切换模型。',
  input_uncertain:'未能确认操作结果，已停止。请手动核对，勿重复操作。',
  review_unavailable:'无法记录操作状态，未发送输入或点击。请检查本地存储。',
  practice_missing:'练习应用尚未构建，请使用带电脑操作组件的候选包。',
  image_too_large:'截图超出大小限制，请缩小窗口后重新发起请求。',
  invalid_text:'只允许非空单行文本。普通应用最多 256 个字符，练习应用最多 64 个字符。',
  app_not_running:'当时目标应用尚未运行。请先打开应用并等待窗口显示。',
  app_identity:'无法核验目标应用的身份。请确认应用来源及名称。',
  app_ambiguous:'找到多个匹配的应用。请关闭多余的同名实例，或用准确的应用标识指定目标。',
  no_action:'本轮没有发起电脑操作。',
  incomplete:'缺少完整的操作回执，请先检查目标窗口，勿重复操作。',
  failed:'本次电脑操作失败，未取得可核实的结果。请检查目标窗口。',
  stopped:'本次电脑操作已停止。',
  permission_denied:'macOS 拒绝了本次操作。请核对 DSH Computer Use 的辅助功能权限，截图还需屏幕录制权限。若开关已打开，请结束本次请求并重新启动应用后再试。',
  session_unavailable:'当前无法确认桌面状态。请检查 Mac 登录状态后重新发起请求。',
});
export const computerReasonText=code=>typeof code==='string'&&Object.hasOwn(descriptions,code)?descriptions[code]:undefined;

const nativeCodes=new Map([
  ['APP_UNAVAILABLE','app_unavailable'],['AMBIGUOUS_APP','app_ambiguous'],['STALE_APP','app_changed'],
  ['WINDOW_UNAVAILABLE','window_unavailable'],['STALE_WINDOW','window_changed'],
  ['PERMISSION_DENIED','permission_denied'],['SESSION_LOCKED','locked'],['SESSION_UNAVAILABLE','session_unavailable'],
]);
export function computerReason(error){
  const native=nativeCodes.get(error?.code)??nativeCodes.get(error?.message);
  if(native)return native;
  for(const code of [error?.code,error?.message]){
    if(typeof code==='string'&&code.startsWith('computer_')&&computerReasonText(code.slice(9)))return code.slice(9);
  }
  return 'failed';
}

// Historical classification is local only. It can never grant model access.
const recorded=new Map(Object.entries(descriptions).map(([code,text])=>['Error: '+text,code]));
recorded.set('Error: 请先打开目标应用，并确认名称或应用标识。','app_unavailable');
recorded.set('Error: 目标应用未打开或无法核验身份。请先打开应用并确认名称。','app_identity');
recorded.set('Error: 未找到当前桌面可见的应用窗口，请恢复窗口后重新发起请求。','window_unavailable');
export const recordedComputerReason=text=>recorded.get(text);
