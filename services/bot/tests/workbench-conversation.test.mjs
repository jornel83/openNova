import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildConversationSpec,
  extractEmbeddedJsonRender,
  summarizeEmbeddedSpec,
  validateEmbeddedSpec,
} from '../web/workbench-conversation-spec.mjs';

test('buildConversationSpec renders empty project intro card with linked tasks', () => {
  const spec = buildConversationSpec({
    project: { id: 'p1', name: '眼周演示片', goal: '整理分镜与音轨' },
    sceneLabel: '医美影像',
    messages: [],
    tasks: [{ id: 't1', title: '生成三格分镜', status: 'running' }],
    loading: false,
  });
  assert.equal(spec.root, 'stream');
  assert.deepEqual(spec.elements.stream.children, ['project-intro']);
  assert.equal(spec.elements['project-intro'].type, 'ProjectIntroCard');
  assert.equal(spec.elements['project-intro'].props.sceneLabel, '医美影像');
  assert.deepEqual(spec.elements['project-intro'].children, ['intro-task-0']);
  assert.equal(spec.elements['intro-task-0'].on.open.action, 'openTask');
});

test('buildConversationSpec handles daily-routed project turns, streaming drafts, and failures', () => {
  const spec = buildConversationSpec({
    project: { id: 'p1', name: '简单介绍下你自己' },
    messages: [
      {
        id: 'm1',
        kind: 'request',
        input: '简单介绍下你自己',
        text: '我是 OpenNova，叫我 Nova 就好。',
        source: 'web',
        status: 'completed',
        createdAt: 1700000000000,
        binding: { focus: 'daily', projectId: null, resumableProjectId: 'p1' },
      },
      {
        id: 'm2',
        kind: 'request',
        input: '继续整理下一步',
        source: 'web',
        status: 'running',
        createdAt: 1700000005000,
      },
      {
        id: 'm3',
        kind: 'request',
        input: '重试这条',
        source: 'web',
        status: 'failed',
        error: 'network',
        userMessage: '网络连接中断',
        createdAt: 1700000010000,
      },
    ],
    replyStream: {
      hostEpoch: 'e1',
      seq: 2,
      draft: { requestId: 'm2', attemptId: 'a1', revision: 1, status: 'streaming', text: '正在输出草稿…' },
    },
    online: true,
  });

  assert.equal(spec.elements['turn-0-user'].type, 'UserTurn');
  assert.equal(spec.elements['turn-0-user'].props.text, '简单介绍下你自己');
  assert.equal(spec.elements['turn-0-nova'].props.badge, '日常对话');
  assert.equal(spec.elements['turn-0-prose-0'].props.text, '我是 OpenNova，叫我 Nova 就好。');

  assert.equal(spec.elements['turn-1-nova'].props.status, 'streaming');
  assert.equal(spec.elements['turn-1-nova'].props.canCancel, false);
  assert.equal(spec.elements['turn-1-draft'].props.streaming, true);
  assert.equal(spec.elements['turn-1-draft'].props.text, '正在输出草稿…');

  assert.equal(spec.elements['turn-2-status'].props.tone, 'error');
  assert.equal(spec.elements['turn-2-retry-chip'], undefined);
});

test('extractEmbeddedJsonRender safely grafts allowlisted specs and strips disallowed actions', () => {
  const reply = [
    '已为你整理候选方案：',
    '```json-render',
    JSON.stringify({
      root: 'card',
      elements: {
        card: {
          type: 'StructuredCard',
          props: { title: '方案对照', badge: '推荐', badgeTone: 'emerald', items: [{ label: '链路', value: '本地直出' }], _projectId: 'spoofed' },
          children: ['actions'],
        },
        actions: { type: 'QuickActions', props: {}, children: ['ok', 'bad'] },
        ok: { type: 'ActionChip', props: { label: '采用方案 A' }, on: { press: { action: 'sendPrompt', params: { text: '采用方案 A' } } } },
        bad: { type: 'ActionChip', props: { label: '越权' }, on: { press: { action: 'approveOperation', params: { approvalId: 'x' } } } },
      },
    }),
    '```',
  ].join('\n');

  const segments = extractEmbeddedJsonRender(reply);
  assert.equal(segments.length, 2);
  assert.equal(segments[0].kind, 'text');
  assert.equal(segments[1].kind, 'spec');
  assert.equal(segments[1].spec.elements.card.props._projectId, undefined);
  assert.equal(summarizeEmbeddedSpec(segments[1].spec), '方案对照');
  assert.equal(segments[1].spec.elements.ok.on.press.action, 'sendPrompt');
  assert.equal(segments[1].spec.elements.bad.on, undefined);

  assert.equal(
    validateEmbeddedSpec({ root: 'x', elements: { x: { type: 'ApprovalCard', props: {} } } }),
    null
  );
});

test('generative MediaGallery, InteractiveFormCard, VideoReviewCard, and streaming skeleton work end-to-end', () => {
  // 1. Streaming unclosed fence converts to pending_card skeleton without leaking raw JSON
  const partialStream = '已完成模板视频抽帧分析，正在整理分镜卡：\n```json-render\n{"root":"form","elements":{"form":{"type":"InteractiveFormCard"';
  const streamSegs = extractEmbeddedJsonRender(partialStream, { streaming: true });
  assert.equal(streamSegs.length, 2);
  assert.equal(streamSegs[0].kind, 'text');
  assert.equal(streamSegs[1].kind, 'pending_card');

  // 2. Completed multi-card turn binds _projectId and auto-locks _settled when followed by a later user turn
  const storyboardReply = [
    '模板视频时长 13.50 秒（1080×1920, 30fps，含原声音轨），前/后状态图均为同人物正视自然光近景：',
    '```json-render',
    JSON.stringify({
      root: 'assets',
      elements: {
        assets: {
          type: 'MediaGallery',
          props: {
            title: '项目素材',
            badge: '原始素材',
            collapsible: true,
            items: [{ label: '模板视频', path: 'inputs/template.mp4', kind: 'video' }],
          },
        },
      },
    }),
    '```',
    '```json-render',
    JSON.stringify({
      root: 'form',
      elements: {
        form: {
          type: 'InteractiveFormCard',
          props: {
            title: '三格分镜核对',
            previewItems: [
              { label: '前状态', path: 'inputs/before.png' },
              { label: '后状态', path: 'inputs/after.png' },
              { label: '片尾对照', pairPaths: ['inputs/before.png', 'inputs/after.png'] },
            ],
            fields: [
              { key: 'order', label: '片尾顺序', kind: 'select', options: ['前状态在上', '后状态在上'] },
            ],
            submitLabel: '确认分镜，进入动态小样',
          },
        },
      },
    }),
    '```',
  ].join('\n');

  const reviewReply = [
    '动态小样已合成完毕，请核对衔接：',
    '```json-render',
    JSON.stringify({
      root: 'vid',
      elements: {
        vid: {
          type: 'VideoReviewCard',
          props: {
            title: '动态小样审阅',
            videoPath: 'exports/sample.mp4',
            segments: [{ start: 0, end: 2.0, label: '前状态眨眼' }],
          },
        },
      },
    }),
    '```',
  ].join('\n');

  const spec = buildConversationSpec({
    project: { id: 'proj-film-1', name: '医美手术demo' },
    messages: [
      { id: 'r1', kind: 'request', input: '开始分析', text: storyboardReply, source: 'web', status: 'completed', createdAt: 1000 },
      { id: 'r2', kind: 'request', input: '已确认分镜参数', text: reviewReply, source: 'web', status: 'completed', createdAt: 2000 },
    ],
    online: true,
  });

  // Turn 0 form card is marked _settled=true because Turn 1 has user input
  const t0Form = spec.elements['turn-0-emb-2__form'];
  assert.equal(t0Form.type, 'InteractiveFormCard');
  assert.equal(t0Form.props._projectId, 'proj-film-1');
  assert.equal(t0Form.props._settled, true);

  // Turn 1 video review card is active (_settled undefined)
  const t1Vid = spec.elements['turn-1-emb-1__vid'];
  assert.equal(t1Vid.type, 'VideoReviewCard');
  assert.equal(t1Vid.props._projectId, 'proj-film-1');
  assert.equal(t1Vid.props._settled, undefined);
});

test('an interrupted reply preserves ordinary Markdown and completed replies keep their original fallback', () => {
  for (const ordinary of [
    '普通草稿，\n最后一行仍未写完。',
    '示例标记 ```json-render 出现在句子中。',
    '```json\n{"incomplete":',
    '~~~~markdown\n```json-render\n{"root":"example"',
  ]) {
    assert.deepEqual(extractEmbeddedJsonRender(ordinary, { interrupted: true }), [{ kind: 'text', text: ordinary }]);
  }
  const unfinished = '```json-render\n{"root":"f"';
  assert.deepEqual(extractEmbeddedJsonRender(unfinished), [{ kind: 'text', text: unfinished }]);
});
