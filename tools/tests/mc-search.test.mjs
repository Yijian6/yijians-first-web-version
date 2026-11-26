// Minecraft 全文搜索的单元测试：索引抽取（tools/mc-search-index.mjs）
// 和浏览器端的查找逻辑（js/mc-search.js 的纯函数部分，在 vm 里加载）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { cleanLine, markdownToSections, renderedHeadingCount, searchDoc } from '../mc-search-index.mjs';
import { sanitizeEvent } from '../../functions/_analytics.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

/* 浏览器脚本原样加载：没有 document，页面部分会自己跳过，只留下 window.MCSearch */
function loadCore() {
  const context = vm.createContext({ document: undefined });
  context.window = context;
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'js/mc-search.js'), 'utf8'), context);
  return context.MCSearch;
}
const core = loadCore();
// vm 里创建的数组属于另一个 realm，原型不同，严格 deepEqual 会因此失败；先转成本 realm 的普通值
const plain = (x) => JSON.parse(JSON.stringify(x));

function doc(t, d, sections, u = `/mc/x/${t}`) {
  return { t, u, d, g: '领域', s: sections };
}

// ---------- 索引抽取 ----------

test('cleanLine 去掉标记、保留文字', () => {
  assert.equal(cleanLine('![[图.png]]看 [[Shell实验#信号|这一节]] 和 [官网](https://x.com)').replace(/\s+/g, ' ').trim(), '看 这一节 和 官网');
  assert.equal(cleanLine('- [x] **加粗** `code` $x^2$').replace(/\s+/g, ' ').trim(), '加粗 code x^2');
  assert.equal(cleanLine('| a | b |').replace(/\s+/g, ' ').trim(), 'a b');
  assert.equal(cleanLine('|---|:---:|').trim(), '');
  assert.equal(cleanLine('int *p = &x;').trim(), 'int *p = &x;', 'C 指针的星号不能当成斜体删掉');
});

test('markdownToSections：按 h1–h3 切段，锚点编号和渲染器一致', () => {
  const body = [
    '开头一段',
    '## 第一节',
    '正文 waitpid',
    '```c',
    '## 这不是标题',
    'pid = waitpid(-1, &status, 0);',
    '```',
    '```mermaid',
    'graph TD; A-->B',
    '```',
    '#### 四级标题不编号',
    '### 第二节 ###',
    '##',
    '空标题后面的字',
  ].join('\n');
  const { headingCount, sections } = markdownToSections(body);
  assert.equal(headingCount, 3, '代码块里的 # 不算；四级不算；空标题算');
  assert.deepEqual(sections.map((s) => [s.anchor, s.heading]), [['', ''], ['s1', '第一节'], ['s2', '第二节'], ['s3', '']]);
  assert.ok(sections[1].text.includes('pid = waitpid(-1, &status, 0);'), '代码块内容要能搜到');
  assert.ok(!sections[1].text.includes('graph TD'), 'mermaid 源码不收');
  assert.ok(sections[1].text.includes('四级标题不编号'));
});

test('markdownToSections 做 NFKC：全角字母数字变半角', () => {
  const { sections } = markdownToSections('ＡＩ　时代');
  assert.equal(sections[0].text, 'AI 时代');
});

test('searchDoc：标题数和渲染结果对不上时，宁可不给锚点也不跳错', () => {
  const body = '## 一\n文字\n## 二\n文字';
  const ok = searchDoc({ title: 'T', url: '/mc/a/b', date: '2026-01-01', domainName: 'A', body, html: '<h2 id="s1">一</h2><h2 id="s2">二</h2>' });
  assert.ok(ok.anchorsOk);
  assert.deepEqual(ok.doc.s.map((s) => s[0]), ['s1', 's2']);
  const bad = searchDoc({ title: 'T', url: '/mc/a/b', date: '', domainName: 'A', body, html: '<h2 id="s1">一</h2><h2 id="s2">二</h2><h2 id="s3"></h2>' });
  assert.ok(!bad.anchorsOk);
  assert.deepEqual(bad.doc.s.map((s) => s[0]), ['', '']);
  assert.equal(renderedHeadingCount('<h1 id="s1"></h1><h4 id="s2"></h4><h3 id="s3"></h3>'), 2);
});

// ---------- 查找 ----------

const INDEX = {
  v: 1,
  docs: [
    doc('Shell 实验', '2026-07-20', [['', '', '进程控制'], ['s1', '信号处理', '用 waitpid 回收子进程，SIGCHLD 信号']]),
    doc('信号与竞态', '2026-08-01', [['', '', '竞态条件出现在信号处理函数里']]),
    doc('概率论', '2026-09-01', [['', '', '随机变量 AI 时代']]),
    doc('附页', '', [['', '', '信号 信号 信号']], '/mc/notes/x'),
  ],
};
const prepared = core.prepare(INDEX);

test('termsOf：空格分词、去重、NFKC、小写', () => {
  assert.deepEqual(plain(core.termsOf('  Shell   信号 shell ')), ['shell', '信号']);
  assert.deepEqual(plain(core.termsOf('ＡＩ')), ['ai']);
  assert.deepEqual(plain(core.termsOf('   ')), []);
});

test('search：多个词全部命中才算', () => {
  assert.deepEqual(plain(core.search(prepared, 'waitpid 信号').results.map((r) => r.doc.t)), ['Shell 实验']);
  assert.equal(core.search(prepared, 'waitpid 不存在').total, 0);
  assert.equal(core.search(prepared, '').total, 0);
});

test('search：标题命中排在正文命中前面，大小写和全角不敏感', () => {
  const titles = core.search(prepared, '信号').results.map((r) => r.doc.t);
  assert.equal(titles[0], '信号与竞态', '标题命中优先');
  assert.ok(titles.includes('Shell 实验') && titles.includes('附页'));
  assert.equal(core.search(prepared, 'SHELL').results[0].doc.t, 'Shell 实验');
  assert.equal(core.search(prepared, 'ａｉ').results[0].doc.t, '概率论');
});

test('search：用户输入的正则符号只当普通字', () => {
  for (const q of ['(', '.*', '[', '\\', '$^']) {
    assert.doesNotThrow(() => core.search(prepared, q), q);
    assert.equal(core.search(prepared, q).total, 0, q);
  }
});

test('search：最多返回 30 篇，total 仍是真实篇数', () => {
  const many = core.prepare({ v: 1, docs: Array.from({ length: 45 }, (_, i) => doc(`第${i}篇`, '2026-01-01', [['', '', '共同词']])) });
  const r = core.search(many, '共同词');
  assert.equal(r.total, 45);
  assert.equal(r.results.length, core.MAX_RESULTS);
});

test('hrefFor：带上 ?q= 和命中最多的小节锚点', () => {
  const r = core.search(prepared, 'waitpid').results[0];
  assert.equal(core.hrefFor(r, ' waitpid '), '/mc/x/Shell 实验?q=waitpid#s1');
  const noAnchor = core.search(prepared, '竞态').results[0];
  assert.equal(core.hrefFor(noAnchor, '竞态'), '/mc/x/信号与竞态?q=%E7%AB%9E%E6%80%81');
});

test('snippet / markSegments：命中处前后取一小段，命中标出来，两头加省略号', () => {
  const raw = `${'甲'.repeat(60)}关键词${'乙'.repeat(80)}`;
  const segs = core.snippet(raw, raw.toLowerCase(), ['关键词']);
  assert.equal(segs[0][0], '…');
  assert.equal(segs[segs.length - 1][0], '…');
  assert.deepEqual(plain(segs.filter((s) => s[1]).map((s) => s[0])), ['关键词']);
  // 同一位置有长短两个词命中时取长的
  const text = 'waitpid';
  assert.deepEqual(plain(core.markSegments(text, text, ['wait', 'waitpid'], 0, text.length)), [['waitpid', true]]);
});

// ---------- 统计里的 search 事件 ----------

test('search 事件：只收词本身，截断、去控制字符、value 固定 0', () => {
  const base = { type: 'search', path: '/minecraft', pv: 'abcd1234efgh' };
  const e = sanitizeEvent({ ...base, target: '  ＡＩ\u0000  时代  ', value: 99 }, 'yijian6.com');
  assert.equal(e.target, 'AI 时代');
  assert.equal(e.value, 0);
  assert.equal(sanitizeEvent({ ...base, target: '   ' }, 'yijian6.com'), null);
  assert.equal(sanitizeEvent({ ...base, target: 42 }, 'yijian6.com'), null);
  assert.equal(sanitizeEvent({ ...base, target: '长'.repeat(100) }, 'yijian6.com').target.length, 40);
  assert.equal(sanitizeEvent({ type: 'view', path: '/', pv: 'abcd1234efgh', target: 'x' }, 'yijian6.com').target, null, '别的事件不收 target');
});
