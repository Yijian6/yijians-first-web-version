// POST /api/track — 接收 js/track.js 的批量事件。
// 永远回 204：不合法的事件静默丢弃，刷量脚本拿不到任何反馈；
// 统计出错也绝不能影响页面本身。
import {
  RATE_LIMIT_PER_MINUTE,
  clientIp,
  dayOf,
  daysAgo,
  hostAllowed,
  isArticlePath,
  isBot,
  lookupPage,
  parseEvents,
  visitorHash,
} from '../_analytics.js';

const EMPTY = () => new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store' } });

const INSERT_EVENT = `INSERT INTO events
  (ts, day, type, path, target, value, dur, ref, src, vday, vid, sid, pv, ctx, device, country)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

/* 去重表里插入成功（这个访客今天第一次读这篇）才 +1。
   title / est_min 每次都用真实 HTML 里的值刷新，文章改名后看板自动跟上。 */
const UPSERT_COUNT = `INSERT INTO view_counts (path, title, est_min, reads, updated_at)
  VALUES (?1, ?2, ?3, ?4, ?5)
  ON CONFLICT(path) DO UPDATE SET
    title = excluded.title, est_min = excluded.est_min,
    reads = reads + excluded.reads, updated_at = excluded.updated_at`;

export async function onRequestPost({ request, env, waitUntil }) {
  try {
    const url = new URL(request.url);
    const db = env.analytics;
    const ua = request.headers.get('User-Agent') || '';
    if (!db || !env.ANALYTICS_SALT || !hostAllowed(url, env)) return EMPTY();
    if (request.headers.get('Origin') !== url.origin) return EMPTY();
    if (isBot(ua)) return EMPTY();

    const events = parseEvents(await request.text(), url.hostname);
    if (!events.length) return EMPTY();

    const now = Date.now();
    const day = dayOf(now);
    const vday = await visitorHash(env.ANALYTICS_SALT, day, clientIp(request), ua);

    const recent = await db.prepare('SELECT COUNT(*) AS n FROM events WHERE vday = ? AND ts > ?')
      .bind(vday, now - 60 * 1000).first();
    if (recent && recent.n >= RATE_LIMIT_PER_MINUTE) return EMPTY();

    const country = (request.cf && request.cf.country) || null;
    const statements = [];
    for (const e of events) {
      const meta = await lookupPage(env, url.origin, e.path);
      if (!meta) continue;
      statements.push(db.prepare(INSERT_EVENT).bind(
        now, day, e.type, e.path, e.target, e.value, e.dur, e.ref, e.src,
        vday, e.vid, e.sid, e.pv, e.ctx, e.device, country,
      ));
      if (e.type === 'view' && isArticlePath(e.path)) {
        const fresh = await db.prepare('INSERT OR IGNORE INTO read_dedupe (path, day, vday) VALUES (?, ?, ?)')
          .bind(e.path, day, vday).run();
        statements.push(db.prepare(UPSERT_COUNT).bind(
          e.path, meta.title, meta.estMin, fresh.meta.changes > 0 ? 1 : 0, now,
        ));
      }
    }
    if (statements.length) await db.batch(statements);

    // 去重只需要「今天」，顺手清掉两天前的；不必每个请求都做
    if (Math.random() < 0.05) {
      waitUntil(db.prepare('DELETE FROM read_dedupe WHERE day < ?').bind(daysAgo(now, 2)).run());
    }
  } catch (error) {
    console.error('track failed', error);
  }
  return EMPTY();
}
