// functions/_analytics.js 的单元测试。node --test 直接跑，不需要 wrangler。
// 这些函数决定了「什么数据能进库、谁能看看板」，改动它们必须先让这里通过。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_EVENTS,
  dayOf,
  isArticlePath,
  isBot,
  normalizePath,
  parseEvents,
  parsePageMeta,
  refHost,
  safeEqual,
  sanitizeEvent,
  signToken,
  verifyToken,
  visitorHash,
} from '../../functions/_analytics.js';

const HOST = 'yijian6.com';
const PV = 'abcd1234efgh';

test('dayOf 按北京时间切日', () => {
  // UTC 2026-10-27 15:59:59 = 北京 23:59:59
  assert.equal(dayOf(Date.parse('2026-10-27T15:59:59Z')), '2026-10-27');
  // UTC 2026-10-27 16:00:00 = 北京 10-28 00:00
  assert.equal(dayOf(Date.parse('2026-10-27T16:00:00Z')), '2026-10-28');
});

test('normalizePath 和 initActiveNav 同一套口径', () => {
  assert.equal(normalizePath('/'), '/');
  assert.equal(normalizePath('/index.html'), '/');
  assert.equal(normalizePath('/work.html'), '/work');
  assert.equal(normalizePath('/work?x=1#y'), '/work');
  assert.equal(normalizePath('/mc/csapp/index.html'), '/mc/csapp/');
  assert.equal(normalizePath('/mc/csapp/'), '/mc/csapp/');
  assert.equal(normalizePath('/mc/notes/%E7%AB%9E%E6%80%81%E6%9D%A1%E4%BB%B6'), '/mc/notes/竞态条件');
});

test('normalizePath 拒绝可疑路径', () => {
  for (const bad of ['work', '//evil.com/x', '/a/../b', '/a b', '/<script>', '/%E0%A4%A', 'x'.repeat(5), null, 42]) {
    assert.equal(normalizePath(bad), null, String(bad));
  }
  assert.equal(normalizePath(`/${'a'.repeat(250)}`), null);
});

test('isArticlePath 只认 /mc/领域/篇', () => {
  assert.ok(isArticlePath('/mc/csapp/shell-code'));
  assert.ok(isArticlePath('/mc/notes/竞态条件'));
  assert.ok(!isArticlePath('/mc/csapp/'));
  assert.ok(!isArticlePath('/minecraft'));
  assert.ok(!isArticlePath('/mc/'));
});

test('isBot：空 UA 和常见爬虫都算机器人，正常浏览器不算', () => {
  assert.ok(isBot(''));
  assert.ok(isBot('Mozilla/5.0 (compatible; Googlebot/2.1)'));
  assert.ok(isBot('Mozilla/5.0 HeadlessChrome/120.0'));
  assert.ok(isBot('Baiduspider'));
  assert.ok(!isBot('Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) MicroMessenger/8.0.50'));
});

test('refHost 只留外站域名', () => {
  assert.equal(refHost('https://github.com/Yijian6?tab=repos', HOST), 'github.com');
  assert.equal(refHost('https://yijian6.com/work', HOST), null);
  assert.equal(refHost('https://www.yijian6.com/', HOST), null);
  assert.equal(refHost('javascript:alert(1)', HOST), null);
  assert.equal(refHost('', HOST), null);
});

test('sanitizeEvent：白名单、夹紧、必须带 pv', () => {
  assert.equal(sanitizeEvent({ type: 'drop-table', path: '/', pv: PV }, HOST), null);
  assert.equal(sanitizeEvent({ type: 'view', path: '/' }, HOST), null);
  assert.equal(sanitizeEvent({ type: 'view', path: 'nope', pv: PV }, HOST), null);

  const view = sanitizeEvent({
    type: 'view', path: '/work.html', pv: PV, ref: 'https://mp.weixin.qq.com/s/x',
    src: 'Class', ctx: 'wechat', device: 'phone', extra: 'ignored',
  }, HOST);
  assert.deepEqual(
    [view.path, view.ref, view.src, view.ctx, view.device, 'extra' in view],
    ['/work', 'mp.weixin.qq.com', 'class', 'wechat', 'phone', false],
  );
  assert.equal(sanitizeEvent({ type: 'view', path: '/', pv: PV, src: 'a b' }, HOST).src, null);
  assert.equal(sanitizeEvent({ type: 'view', path: '/', pv: PV, device: 'fridge' }, HOST).device, null);
  assert.equal(sanitizeEvent({ type: 'view', path: '/', pv: PV, vid: 'short' }, HOST).vid, null);

  const read = sanitizeEvent({ type: 'read', path: '/mc/a/b', pv: PV, value: 180, dur: -5 }, HOST);
  assert.deepEqual([read.value, read.dur], [100, 0]);
});

test('parseEvents：坏 JSON、超大包、超条数都不会出错', () => {
  assert.deepEqual(parseEvents('{not json', HOST), []);
  assert.deepEqual(parseEvents(JSON.stringify({ events: 'x' }), HOST), []);
  assert.deepEqual(parseEvents('x'.repeat(9000), HOST), []);
  const many = { events: Array.from({ length: 50 }, () => ({ type: 'view', path: '/', pv: PV })) };
  assert.equal(parseEvents(JSON.stringify(many), HOST).length, MAX_EVENTS);
});

test('visitorHash：同一天稳定，跨天、换盐、换 IP 都会变', async () => {
  const a = await visitorHash('salt', '2026-10-28', '1.2.3.4', 'UA');
  assert.match(a, /^[0-9a-f]{12}$/);
  assert.equal(await visitorHash('salt', '2026-10-28', '1.2.3.4', 'UA'), a);
  assert.notEqual(await visitorHash('salt', '2026-10-29', '1.2.3.4', 'UA'), a);
  assert.notEqual(await visitorHash('other', '2026-10-28', '1.2.3.4', 'UA'), a);
  assert.notEqual(await visitorHash('salt', '2026-10-28', '1.2.3.5', 'UA'), a);
});

test('token：签发、过期、篡改、改密码', async () => {
  const now = Date.parse('2026-10-28T00:00:00Z');
  const exp = now + 1000;
  const token = await signToken('pw', exp);
  assert.ok(await verifyToken(token, 'pw', now));
  assert.ok(!(await verifyToken(token, 'pw', exp + 1)), '过期');
  assert.ok(!(await verifyToken(token, 'pw2', now)), '改密码后失效');
  assert.ok(!(await verifyToken(`${token.slice(0, -1)}A`, 'pw', now)), '篡改签名');
  const forged = `${(exp + 10 ** 9).toString(36)}.${token.split('.')[1]}`;
  assert.ok(!(await verifyToken(forged, 'pw', now)), '篡改过期时间');
  assert.ok(!(await verifyToken(token, '', now)), '没配置密码');
  assert.ok(!(await verifyToken(null, 'pw', now)));
  assert.ok(!(await verifyToken('garbage', 'pw', now)));
});

test('safeEqual', () => {
  assert.ok(safeEqual('abc', 'abc'));
  assert.ok(!safeEqual('abc', 'abd'));
  assert.ok(!safeEqual('abc', 'abcd'));
  assert.ok(!safeEqual('abc', undefined));
});

test('parsePageMeta：标题去后缀、实体解码、读出约 N 分钟', () => {
  const html = '<title>Shell &amp; 信号 — 觉的 Minecraft</title><p class="mca-meta">附页 · 2026-10-20 · 约 6 分钟</p>';
  assert.deepEqual(parsePageMeta(html), { title: 'Shell & 信号', estMin: 6 });
  assert.deepEqual(parsePageMeta('<title>Offer — 觉</title>'), { title: 'Offer', estMin: null });
  assert.deepEqual(parsePageMeta('<p>no title</p>'), { title: null, estMin: null });
});

test('lookupPage：Pages 对不存在的路径 200 回首页（SPA 回退），也必须判为不存在', async () => {
  const { lookupPage, resetPageCacheForTests } = await import('../../functions/_analytics.js');
  const HOME = '<title>觉 | Yijian — The Awakening</title>';
  const pages = {
    '/': HOME,
    '/mc/csapp/shell-code': '<title>Shell 实验 — 觉的 Minecraft</title><p>约 5 分钟</p>',
  };
  const env = {
    ASSETS: {
      fetch: async (request) => {
        const path = decodeURI(new URL(request.url).pathname);
        return new Response(pages[path] ?? HOME, { status: 200, headers: { 'content-type': 'text/html' } });
      },
    },
  };
  resetPageCacheForTests();
  assert.deepEqual(await lookupPage(env, 'https://yijian6.com', '/mc/csapp/shell-code'), { title: 'Shell 实验', estMin: 5 });
  assert.equal(await lookupPage(env, 'https://yijian6.com', '/mc/csapp/fake'), null);
  assert.equal(await lookupPage(env, 'https://yijian6.com', '/work'), null);
  assert.ok(await lookupPage(env, 'https://yijian6.com', '/'), '首页自己当然存在');

  // 将来加了真正的 404.html：不存在的路径返回 404，同样判为不存在
  resetPageCacheForTests();
  const env404 = {
    ASSETS: {
      fetch: async (request) => {
        const path = new URL(request.url).pathname;
        return pages[path]
          ? new Response(pages[path], { status: 200, headers: { 'content-type': 'text/html' } })
          : new Response('not found', { status: 404, headers: { 'content-type': 'text/html' } });
      },
    },
  };
  assert.equal(await lookupPage(env404, 'https://yijian6.com', '/mc/csapp/fake'), null);
  assert.ok(await lookupPage(env404, 'https://yijian6.com', '/mc/csapp/shell-code'));
});
