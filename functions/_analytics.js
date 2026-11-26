// 第一方匿名统计的公共逻辑。规则见 AGENTS.md「数据统计」。
// 这里只放纯函数和 D1/ASSETS 的薄封装，方便 tools/tests/ 直接 import 测试。
//
// 隐私红线：不存 IP、不用 cookie。IP 只在内存里参与一次 HMAC，算出的 vday
// 随日期轮换（盐是 ANALYTICS_SALT Secret），第二天就无法和前一天关联。

export const PROD_HOST_RE = /(^|\.)yijian6\.com$/;
export const EVENT_TYPES = new Set(['view', 'read', 'search']);
export const MAX_SEARCH_CHARS = 40;
export const MAX_EVENTS = 30;
export const MAX_BODY_BYTES = 8192;
export const RATE_LIMIT_PER_MINUTE = 60;
export const TOKEN_TTL_MS = 30 * 24 * 3600 * 1000;
export const LOGIN_MAX_FAILURES = 5;
export const LOGIN_WINDOW_MS = 10 * 60 * 1000;

const BOT_RE = /bot|spider|crawl|slurp|headless|lighthouse|preview|facebookexternalhit|curl|wget|python-|httpclient|okhttp|monitor|pingdom|uptime/i;
const ID_RE = /^[a-z0-9]{8,32}$/i;
const SRC_RE = /^[\w-]{1,40}$/;
const DAY_MS = 24 * 3600 * 1000;
const enc = new TextEncoder();

/* 「一天」按北京时间算：凌晨在国内读文章的人不该被记到前一天 */
export function dayOf(ts) {
  return new Date(ts + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

export function daysAgo(ts, n) {
  return dayOf(ts - n * DAY_MS);
}

/* 站点路径规范化，和 js/script.js 的 initActiveNav 同一套口径：
   /work.html → /work，/mc/csapp/index.html → /mc/csapp/，中文路径解码成原文。
   任何可疑形态（相对路径、..、//、空白、引号）直接判无效。 */
export function normalizePath(raw) {
  if (typeof raw !== 'string') return null;
  let p = raw.split(/[?#]/, 1)[0];
  try {
    p = decodeURIComponent(p);
  } catch {
    return null;
  }
  if (!p.startsWith('/') || p.length > 200) return null;
  if (/[\s<>"'\\]/.test(p) || p.includes('//') || p.includes('..')) return null;
  return p.replace(/\/index(\.html)?$/i, '/').replace(/\.html$/i, '');
}

/* 文章 = /mc/<领域>/<篇>；领域首页 /mc/<领域>/ 不算 */
export function isArticlePath(p) {
  return /^\/mc\/[^/]+\/[^/]+$/.test(p);
}

export function isBot(ua) {
  return !ua || BOT_RE.test(ua);
}

/* 来源只留域名；站内跳转不算来源 */
export function refHost(raw, selfHost) {
  if (typeof raw !== 'string' || !raw) return null;
  try {
    const u = new URL(raw);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    const host = u.hostname.toLowerCase();
    if (host === selfHost || PROD_HOST_RE.test(host)) return null;
    return host.slice(0, 80);
  } catch {
    return null;
  }
}

function clampInt(v, min, max) {
  const n = Math.round(Number(v));
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : null;
}

function idOf(v) {
  return typeof v === 'string' && ID_RE.test(v) ? v : null;
}

/* 客户端发来的一切都不可信：白名单字段、截断、夹紧，不合格整条丢弃 */
export function sanitizeEvent(raw, selfHost) {
  if (!raw || typeof raw !== 'object' || !EVENT_TYPES.has(raw.type)) return null;
  const path = normalizePath(raw.path);
  if (!path) return null;
  const event = {
    type: raw.type,
    path,
    pv: idOf(raw.pv),
    sid: idOf(raw.sid),
    vid: idOf(raw.vid),
    ctx: raw.ctx === 'wechat' ? 'wechat' : 'browser',
    device: ['phone', 'tablet', 'desktop'].includes(raw.device) ? raw.device : null,
    ref: null,
    src: null,
    value: null,
    dur: null,
    target: null,
  };
  if (!event.pv) return null;
  if (event.type === 'view') {
    event.ref = refHost(raw.ref, selfHost);
    event.src = typeof raw.src === 'string' && SRC_RE.test(raw.src) ? raw.src.toLowerCase() : null;
  }
  if (event.type === 'read') {
    event.value = clampInt(raw.value, 0, 100);
    event.dur = clampInt(raw.dur, 0, 6 * 3600 * 1000);
  }
  // 只记「没搜到结果」的搜索词（见 AGENTS.md）：value 固定 0，词截到 40 字、去掉控制字符
  if (event.type === 'search') {
    if (typeof raw.target !== 'string') return null;
    const term = raw.target.normalize('NFKC').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
    if (!term) return null;
    event.target = term.slice(0, MAX_SEARCH_CHARS);
    event.value = 0;
  }
  return event;
}

export function parseEvents(text, selfHost) {
  if (typeof text !== 'string' || text.length > MAX_BODY_BYTES) return [];
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    return [];
  }
  if (!body || !Array.isArray(body.events)) return [];
  return body.events.slice(0, MAX_EVENTS)
    .map((raw) => sanitizeEvent(raw, selfHost))
    .filter(Boolean);
}

// ---------- 哈希与 token ----------

async function hmac(keyBytes, message) {
  const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(message)));
}

function hex(bytes) {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function base64url(bytes) {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/* 当天访客哈希：盐 + 日期 + IP + UA。只取 12 位 hex，够区分个人站的访客，
   又短到不像一个可以长期追踪的标识。 */
export async function visitorHash(salt, day, ip, ua) {
  return hex(await hmac(enc.encode(salt), `${day}\n${ip}\n${ua}`)).slice(0, 12);
}

/* 不泄露长度以外信息的比较 */
export function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  let diff = a.length ^ b.length;
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i += 1) {
    diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  }
  return diff === 0;
}

/* 看板 token = 过期时间(36 进制) . HMAC(由密码派生的密钥, 过期时间)
   不是密码的哈希，泄露了也会过期；改密码后所有旧 token 立刻失效。 */
export async function signToken(password, exp) {
  const key = await hmac(enc.encode(password), 'yijian6-stats-token-key');
  const sig = await hmac(key, `stats:${exp}`);
  return `${exp.toString(36)}.${base64url(sig)}`;
}

export async function verifyToken(token, password, now) {
  if (!password || typeof token !== 'string' || token.length > 200) return false;
  const [expPart, sig] = token.split('.');
  if (!expPart || !sig) return false;
  const exp = parseInt(expPart, 36);
  if (!Number.isFinite(exp) || exp < now) return false;
  return safeEqual(await signToken(password, exp), token);
}

// ---------- 页面元数据 ----------

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'", apos: "'" };

/* 标题去掉全站统一的后缀；「约 N 分钟」来自 mc 文章模板的 meta 行 */
export function parsePageMeta(html) {
  const rawTitle = (html.match(/<title>([\s\S]*?)<\/title>/i) || [])[1] || '';
  const title = rawTitle
    .replace(/&(amp|lt|gt|quot|#39|apos);/g, (_, name) => ENTITIES[name])
    .replace(/\s+—\s+觉(的 Minecraft)?\s*$/, '')
    .trim()
    .slice(0, 120);
  const est = html.match(/约\s*(\d{1,3})\s*分钟/);
  return { title: title || null, estMin: est ? Number(est[1]) : null };
}

/* 只认真实存在的页面：用 ASSETS 取一次静态 HTML。伪造的路径进不了数据库。
   结果按 isolate 缓存，同一个页面不会每个请求都去取。

   陷阱：站点根目录没有 404.html，Pages 会按 SPA 处理 —— 任何不存在的路径都
   200 返回首页。只看状态码，伪造路径照样能进库（本地联调实测踩到）。所以先用
   一个必然不存在的路径探一次「不存在长什么样」，内容和它一样的就当不存在。 */
const MISSING_PROBE = '/__yijian6-analytics-missing-probe__';
const pageCache = new Map();
let missingBody;   // undefined = 还没探过；null = 不存在的路径本来就不是 200 HTML

async function fetchHtml(env, origin, path) {
  try {
    const res = await env.ASSETS.fetch(new Request(origin + encodeURI(path)));
    const type = res.headers.get('content-type') || '';
    return res.status === 200 && type.includes('text/html') ? await res.text() : null;
  } catch {
    return null;
  }
}

export async function lookupPage(env, origin, path) {
  if (pageCache.has(path)) return pageCache.get(path);
  if (missingBody === undefined) missingBody = await fetchHtml(env, origin, MISSING_PROBE);
  const html = await fetchHtml(env, origin, path);
  const exists = html !== null && (path === '/' || missingBody === null || html !== missingBody);
  const meta = exists ? parsePageMeta(html) : null;
  if (pageCache.size >= 500) pageCache.clear();
  pageCache.set(path, meta);
  return meta;
}

export function resetPageCacheForTests() {
  pageCache.clear();
  missingBody = undefined;
}

// ---------- 响应 ----------

export function json(data, init = {}) {
  return new Response(JSON.stringify(data), {
    ...init,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...(init.headers || {}),
    },
  });
}

/* 采集端点只在生产域名生效；本地联调用 --binding ANALYTICS_DEV=1 放行 */
export function hostAllowed(url, env) {
  return PROD_HOST_RE.test(url.hostname) || env.ANALYTICS_DEV === '1';
}

export function clientIp(request) {
  return request.headers.get('CF-Connecting-IP') || '';
}
