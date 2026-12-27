/** Shared project checklist fields. These choices describe a request and never grant access. */
export const socialBriefModes = Object.freeze({
  live: {
    scene: 'social',
    title: '直播小助手',
    caption: '开播准备、场中提示和场次复盘',
    icon: 'socialLive',
    output: '开播准备、场中提醒与复盘清单',
    prompt: '这场直播有什么安排？希望我重点关注什么？',
    example: '周五晚做一场读书直播，开播前核对流程，冷场时私下提醒我接话，标记值得剪辑的问答。',
    fields: [
      { key: 'phase', name: '辅助阶段', values: ['开播准备', '直播中辅助', '下播复盘', '全程辅助'], initial: '全程辅助' },
      { key: 'source', name: '可用信息', values: ['仅使用我的描述', '已授权的音频与弹幕', '已授权的场次与粉丝数据'] },
    ],
    steps: ['核对准备事项与已授权的信息', '只向主播提供接话、节奏和风险提示，标记精彩时刻', '对比场次、互动、涨粉和礼物，缺少去重数据时不推算复访率'],
  },
  'short-video-recast': {
    scene: 'social',
    title: '短视频换角色',
    caption: '替换指定角色，保留动作与原声',
    icon: 'socialSwap',
    output: '角色授权、替换范围与音轨审阅清单',
    prompt: '原片中要替换谁？目标角色和需要保留的内容是什么？',
    example: '把视频中 00:03 到 00:08 的讲述者换成我提供的角色，保留手势、镜头节奏和原声。',
    fields: [
      { key: 'scope', name: '替换范围', values: ['指定片段', '整条视频'] },
      { key: 'audio', name: '音轨', values: ['保留原声', '按描述调整'] },
      { key: 'range', name: '起止时间', placeholder: '例如 00:03 – 00:08', when: ['scope', '指定片段'] },
    ],
    steps: ['确认原视频和目标角色素材的使用授权，标出人物与片段', '核对角色的一致性和需要保留的动作', '回放检查镜头节奏和音轨，确认导出要求'],
  },
  mv: {
    scene: 'social',
    title: 'MV 制作',
    caption: '为音乐设计分镜与同步画面',
    icon: 'socialMV',
    output: '分镜、节拍与音画同步检查清单',
    prompt: '要为哪首音乐配画面？你希望它呈现怎样的故事或舞台？',
    example: '为我提供的音乐设计一支夜景 MV，主歌用街头长镜头，副歌跟随鼓点切换舞台灯光。',
    fields: [
      { key: 'source', name: '音乐来源', values: ['我提供的音乐', '音乐生成的定稿'] },
      { key: 'visual', name: '画面方向', values: ['叙事短片', '演唱', '舞蹈', '舞台灯光', '音乐可视化'] },
    ],
    steps: ['分析歌曲结构与节拍，标注分段', '设计镜头、人物动作和舞台灯光', '按作品类型核对口型、动作和节拍，确认音画同步后交付'],
  },
});

export function visibleBriefFields(mode, values) {
  return mode.fields.filter(f => !f.when || values[f.when[0]] === f.when[1]);
}

export function socialBriefGoal({ mode, brief, choices }) {
  const spec = socialBriefModes[mode];
  const lines = visibleBriefFields(spec, choices)
    .filter(f => choices[f.key])
    .map(f => f.name + '：' + choices[f.key]);
  return ('[' + spec.title + '] ' + brief + '\n' + lines.join(' · ')).trim();
}

const record = value => value && typeof value === 'object' && !Array.isArray(value);
function valid(ok) {
  if (!ok) throw Error('invalid_project_action');
}

export function validateSocialBrief(value, previous) {
  valid(record(value) && Object.keys(value).every(k => ['mode', 'brief', 'choices', 'done', 'onlyPending'].includes(k)));
  const { mode, brief, choices, done, onlyPending } = value;
  valid(typeof mode === 'string' && Object.hasOwn(socialBriefModes, mode));
  valid(typeof brief === 'string' && brief.trim() && brief.length <= 1000 && !brief.includes('\0'));
  valid(!previous || (previous.mode === mode && previous.brief === brief));
  const spec = socialBriefModes[mode];
  valid(typeof onlyPending === 'boolean' && Array.isArray(done) && done.length <= spec.steps.length);
  valid(new Set(done).size === done.length && done.every(i => Number.isInteger(i) && i >= 0 && i < spec.steps.length));
  valid(record(choices));
  const fields = visibleBriefFields(spec, choices);
  valid(Object.keys(choices).length === fields.length);
  for (const field of fields) {
    const v = choices[field.key];
    valid(typeof v === 'string' && (field.values ? field.values.includes(v) : v.length <= 400 && !v.includes('\0')));
  }
}
