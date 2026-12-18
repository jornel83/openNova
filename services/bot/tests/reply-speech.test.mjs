import test from 'node:test';import assert from 'node:assert/strict';
import {createReplySpeechPrefix,replySpeechText,replySpeechPrefix} from '../reply-speech.mjs';

const examples=[
  '第一句。第二句很长，数字 12.5% 不拆散。最后一句。',
  '**说明**：[官网](https://example.com/a_(b)) 提供资料。[1] 完成。',
  '先看结果。\n```js\nconst secret=42;\n```\n接下来解释。',
  '请使用 `--help`。\n- 第一项\n- 第二项。',
  '打开[本地文件](/tmp/result.txt)。访问 https://example.com/abc?q=hello 世界。',
  '开头🌙。'+ '甲'.repeat(81)+'，随后。\n> **提示** [资料](https://example.com/a_(b))。\n结尾。',
  'One. Two.\n# Title\n[2, 3] **See** https://example.com/a?q=1！结束。',
  '句子。'.repeat(210),
];
for(const [i,text] of examples.entries())test(`speech projection ${i} stays an append-only prefix under every character split`,()=>{
  const final=replySpeechText(text),project=createReplySpeechPrefix();let previous='';
  for(let n=1;n<=text.length;n++){
    const prefix=replySpeechPrefix(text.slice(0,n));
    assert.equal(project(text.slice(0,n)),prefix);
    assert.ok(prefix.startsWith(previous),JSON.stringify({n,previous,prefix}));
    assert.ok(final.startsWith(prefix),JSON.stringify({n,prefix,final}));
    assert.ok(prefix.length<=560);previous=prefix;
  }
  assert.ok(previous.length>0);
});
test('unfinished links, citations, code fences and URLs never leak into early speech',()=>{
  for(const tail of ['[label','[label]','[label](https://exam','```js\nsecret=1','https://example.com/a','`hidden'])
    assert.equal(replySpeechPrefix('你好。'+tail),'你好。');
});
test('long research answers preserve the existing short voice summary policy',()=>{
  const text='长句子。'.repeat(200),speech=replySpeechText(text);
  assert.equal(speech,'长句子。'.repeat(140)+'。完整结果已保留在文字界面。');
});
test('a surrogate pair straddling the preview limit is never split or replaced by a later character',()=>{
  const project=createReplySpeechPrefix(),before='甲'.repeat(559),sentence=before+'🌙。';
  assert.equal(project(sentence.slice(0,560)),'');
  assert.equal(project(sentence),before);
  const complete=sentence+'乙。'.repeat(40);
  assert.equal(project(complete),before);
  assert.equal(replySpeechPrefix(complete),before);
  assert.equal(replySpeechText(complete),before+'。完整结果已保留在文字界面。');
});
