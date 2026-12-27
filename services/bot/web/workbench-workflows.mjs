/** Scene definitions, initial creation card schemas, and kickoff prompt builders. */
import { aestheticVideoModelLabels, sparkVeda } from '../aesthetic-video-models.mjs';
import { socialBriefModes } from '../projects/social-brief.mjs';

export const sceneMeta = Object.freeze({
  film: {
    id: 'film',
    name: '医美影像',
    summary: '参考片换角色、图片编辑、AI 改图与角色美化',
    icon: 'film',
    placeholder: '也可以直接描述想怎么处理图片或制作视频…',
    starters: [
      '用定稿人物替换这条参考片，先核对原片的镜头和结尾',
      '生成一张柔和自然光的窗边术前/术后人物首帧',
      '给现有镜头做一个可标记重做的分镜审片表',
    ],
    cardKeys: ['recast', 'image-edit', 'ai-edit', 'beauty'],
  },
  social: {
    id: 'social',
    name: '自媒体',
    summary: '图片创作、直播辅助、短视频、音乐与 MV 制作',
    icon: 'social',
    placeholder: '也可以直接描述你想创作的内容…',
    starters: [
      '把书店的实拍素材剪成一条 30 秒的竖屏短视频',
      '用果切、气泡和绿叶做一张清爽的饮品海报',
      '给清晨的街景短片配一段轻快的吉他曲',
    ],
    cardKeys: ['write', 'live', 'short-video', 'short-video-recast', 'music', 'mv'],
  },
  development: {
    id: 'development',
    name: '软件开发',
    summary: '打开本地项目，或改进 OpenNova 工作台',
    icon: 'code',
  },
  general: {
    id: 'general',
    name: '通用',
    summary: '研究学习、方案推敲与通用文档协作',
    icon: 'spark',
    placeholder: '说说你想推进的项目、研究课题或内容想法…',
    starters: [
      '对比两份器件规格书并整理选型表',
      '拆解竞品交互方案，提炼本轮验收要点',
      '围绕已有会议纪要起草可编辑 Word 方案',
    ],
    cardKeys: null,
  },
});

export const workflowModes = Object.freeze({
  recast: {
    scene: 'film',
    title: '参考片换角色',
    caption: '用两张图替换参考片人物',
    icon: 'users',
  },
  'image-edit': {
    scene: 'film',
    title: '图片编辑',
    caption: '裁切图片，拆分前后状态',
    icon: 'image',
  },
  'ai-edit': {
    scene: 'film',
    title: 'AI 改图',
    caption: '按描述改图，一次生成 1～4 张',
    icon: 'spark',
  },
  beauty: {
    scene: 'film',
    title: '角色美化',
    caption: '按建议微调，比较前后变化',
    icon: 'beauty',
  },
  keyframe: {
    scene: 'film',
    title: '关键帧出图',
    caption: '定人物、构图和光线',
    icon: 'image',
    output: '一张人物首帧图',
    prompt: '这张人物首帧应该是什么样子？',
    example: '例如：黑色圆领上衣，窗边柔和侧光，人物平视镜头，保留自然肤质。',
    fields: [
      { key: 'framing', name: '景别', values: ['面部近景', '半身中景', '全身远景'] },
      { key: 'referencePhoto', name: '参考图（可选）', placeholder: '填写人物或构图参考图的文件名或路径' },
    ],
  },
  shot: {
    scene: 'film',
    title: '镜头生成',
    caption: '文字或首帧转视频',
    icon: 'play',
    output: '一段可预览的镜头',
    prompt: '镜头里的人物和相机要怎么动？',
    example: '例如：人物先自然眨眼，再轻轻转头；保持窗光方向，镜头缓慢靠近。',
    fields: [
      { key: 'startFrom', name: '镜头起点', values: ['文字描述', '已有首帧'] },
      { key: 'firstFrame', name: '首帧图片', placeholder: '项目中的人物首帧文件名或路径', when: ['startFrom', '已有首帧'] },
      { key: 'duration', name: '单镜时长', values: Array.from({ length: 12 }, (_, i) => `${i + 4} 秒`) },
      { key: 'model', name: '生成模型', values: aestheticVideoModelLabels },
    ],
  },
  cut: {
    scene: 'film',
    title: '剪辑成片',
    caption: '用已有镜头拼成影片',
    icon: 'scissors',
    output: '剪辑完成的视频文件',
    prompt: '想怎样排列和裁剪这些素材？',
    example: '例如：先用窗边全景，再接人物近景，结尾停留两秒。',
    fields: [
      { key: 'clips', name: '剪辑素材', placeholder: '按顺序填写已有镜头或对照图的文件名' },
      { key: 'timeline', name: '时间线', values: ['按镜头顺序拼接', '医美七段模板'] },
    ],
  },
  write: {
    scene: 'social',
    title: '图片创作',
    caption: '制作笔记配图、封面和海报',
    icon: 'image',
  },
  // 旧封面链接仍可直接进入图片创作的封面场景。
  cover: { scene: 'social', title: '封面设计', icon: 'layout' },
  ...socialBriefModes,
  'short-video': {
    scene: 'social',
    title: '短视频创作',
    caption: '从脚本、分镜到剪辑成片',
    icon: 'film',
  },
  music: {
    scene: 'social',
    title: '音乐生成',
    caption: '创作歌曲、纯音乐或背景配乐',
    icon: 'socialNote',
  },
});

export const recastSlots = Object.freeze([
  {
    key: 'template',
    step: '01',
    role: '分镜与音轨参考',
    label: '模板视频',
    spec: '读取实际镜头、片尾与音轨',
    btnText: '+ 选择',
    accept: 'video/*',
    icon: 'play',
  },
  {
    key: 'before',
    step: '02',
    role: '角色前状态参考',
    label: '前状态图',
    spec: '正视自然光近景',
    btnText: '+ 选择',
    accept: 'image/*',
    icon: 'users',
  },
  {
    key: 'after',
    step: '03',
    role: '角色后状态参考',
    label: '后状态图',
    spec: '同人物同光向构图',
    btnText: '+ 选择',
    accept: 'image/*',
    icon: 'image',
  },
]);

// Temporary preview URLs and File references for the initial creation form only.
const sessionMediaUrls = new Map();
const sessionMediaFiles = new Map();

export function setSessionMedia(poolId, key, url, file = null) {
  const existing = sessionMediaUrls.get(poolId) || {};
  if (existing[key] && existing[key] !== url) {
    try { URL.revokeObjectURL(existing[key]); } catch {}
  }
  sessionMediaUrls.set(poolId, { ...existing, [key]: url });
  if (file) {
    const files = sessionMediaFiles.get(poolId) || {};
    sessionMediaFiles.set(poolId, { ...files, [key]: file });
  }
}

export function getSessionMedia(poolId, key) {
  return sessionMediaUrls.get(poolId)?.[key] || '';
}

export function getSessionFile(poolId, key) {
  return sessionMediaFiles.get(poolId)?.[key] || null;
}

export function clearSessionMedia(poolId) {
  const existing = sessionMediaUrls.get(poolId);
  if (existing) {
    for (const url of Object.values(existing)) {
      if (url) try { URL.revokeObjectURL(url); } catch {}
    }
    sessionMediaUrls.delete(poolId);
  }
  sessionMediaFiles.delete(poolId);
}

export function composeRecastGoal({ assets, source, brief = '' }) {
  const lines = [
    '参考片换角色制作项目：',
    `- 模板视频：${assets.template || '未指定'}`,
    `- 前状态图：${assets.before || '未指定'}`,
    `- 后状态图：${assets.after || '未指定'}`,
    `- 素材来源：${source}`,
    ...(brief.trim() ? [`- 制作要求：${brief.trim()}`] : []),
    '- 授权确认：已确认模板、音轨及人物图片可用于制作与宣传',
  ];
  return lines.join('\n').slice(0, 1950);
}

export function composeProductionGoal(modeKey, brief, choices) {
  const mode = workflowModes[modeKey];
  if (!mode) return brief.slice(0, 1950);
  const meta = (mode.fields || [])
    .filter((f) => choices[f.key])
    .map((f) => `${f.name}：${choices[f.key]}`)
    .join(' · ');
  return `[${mode.title}] ${brief}${meta ? `\n${meta}` : ''}`.slice(0, 1950);
}

export function composeRecastKickoffPrompt({ title, source, uploaded, brief }) {
  return [
    `围绕当前项目「${title}」开始参考片换角色第一阶段，先实读模板并核对分镜。`,
    ...recastSlots.map(({ key, label, role }) => {
      const asset = uploaded?.[key];
      const path = asset?.relativePath || '请在本项目已关联素材中核对实际路径';
      return `- ${label}：${path}（${asset?.originalName ? '原始文件名：' + asset.originalName + '，' : ''}${role}）`;
    }),
    `- 素材来源：${source}`,
    ...(brief?.trim() ? [`- 本次制作要求：${brief.trim()}`] : []),
    `- 授权确认：已确认模板、音轨及人物图片可用于制作与宣传`,
    '',
    '请用 ffprobe 或 media_probe 检查模板时长、分辨率、帧率和音轨，抽取关键帧及末镜并用 document_read 核对实际画面。按时间顺序说明镜头、切点、构图以及原片如何结束，单独标出待核之处。前后状态图只作换角色的外观参考。',
    '沿用上传模板的单一制作方案。实景、衣服、图解和操作画面原段、片尾顺序及全段音轨都按模板保留。每个换角镜只制作一张对应状态图的首帧，动作限于原图的可用视角。跳过场景路线选择、不同角度候选图和图片选版。',
    '用 recast_plan 先 inspect，再看抽帧表，按实际镜序 prepare。普通人物用原图，需要换装或特殊造型时用本地 Spark MiniMax H3 Image 按镜头拟词。画面和动作一致时优先复用同版动态素材。仅在发布前需要单独制作特殊布局时调用 recast_first_frame({shotId, frameIndex, portrait, purpose})，原照选 before 或 after，换装选 wardrobe，特殊造型选 state。',
    '核对每格实际完成图后用 publish 发布时间线和 analysis/recast-storyboard.json。我在工作台分镜卡选择视频模型并确认整版，默认使用 '+sparkVeda.label+'，只有在分镜卡明确选择后才能使用阿里云百炼 HappyWan。确认后，由主模型按模板和修改意见逐镜判断，用所选模型生成人物动态，按需在本地跟踪人脸并叠加图形，最后自动合成。只有具体素材问题影响成片时再问我。',
  ].join('\n');
}

export function composeRecastResumePrompt({title,inputPaths}) {
  const uploaded = {};
  for (const {key} of recastSlots) {
    const path = inputPaths?.[key];
    if (typeof path !== 'string' || !/^inputs\/[^/\\\p{Cc}\p{Zl}\p{Zp}]+$/u.test(path) ||
        path === 'inputs/.' || path === 'inputs/..') throw Error('recast_input_unavailable');
    uploaded[key] = {relativePath:path};
  }
  return composeRecastKickoffPrompt({title,source:'沿用当前项目登记的素材来源',uploaded});
}

export function composeBriefKickoffPrompt(modeKey, brief, choices = {}) {
  const mode = workflowModes[modeKey];
  if (!mode) return brief;
  const metaLines = (mode.fields || [])
    .filter((f) => choices[f.key])
    .map((f) => `- ${f.name}：${choices[f.key]}`);
  const isFilm = mode.scene === 'film';
  return [
    `围绕当前「${mode.title}」项目开始第一轮规划与参数核对：`,
    `- 创作需求：${brief}`,
    ...metaLines,
    '',
    isFilm
      ? '请结合医美影像制作规范先做本地核对与分步规划（本轮暂不直接提交付费云端生成），给出清晰的制作建议，并输出一张 json-render 参数确认或执行操作卡片供我确认后启动生成。'
      : '仅以文字给出准备清单与需要确认的问题。所选信息只描述需求，不代表授权。请勿调用工具、采集数据、生成媒体或发布内容；缺少素材或数据时请明确说明。',
  ].join('\n');
}
