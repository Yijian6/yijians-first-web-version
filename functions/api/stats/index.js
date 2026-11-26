// GET /api/stats?range=7d|30d|all[&path=/mc/...] — 看板数据，需要 X-Stats-Token。
// 一次请求返回看板要的全部数据块，所有统计都从原始事件现算（个人站的量级扛得住）。
//
// 口径：
//   人   = COALESCE(vid, vday)：有匿名回访 ID 用它，没有（隐私模式、清过存储）就退回当天哈希
//   有效读者 = 在文章页读到 75% 以上，或有效阅读 30 秒以上的人
//   read 事件同一次浏览会报多次累计值，一律先按 pv 取最大值再统计
import { daysAgo, isArticlePath, json, normalizePath, verifyToken } from '../../_analytics.js';

const RANGES = { '7d': 6, '30d': 29 };
const ARTICLE = "path GLOB '/mc/*/*' AND path NOT GLOB '*/'";
const WHO = 'COALESCE(vid, vday)';

const READS = `WITH r AS (
  SELECT pv, path, MIN(day) AS day, MAX(${WHO}) AS who, MAX(value) AS depth, MAX(dur) AS dur
  FROM events WHERE type = 'read' AND day >= ?1 AND pv IS NOT NULL
  GROUP BY pv, path)`;

const EFFECTIVE = '(depth >= 75 OR dur >= 30000)';

function shanghaiStartUtc(day) {
  return new Date(Date.parse(`${day}T00:00:00+08:00`)).toISOString().replace('T', ' ').slice(0, 19);
}

function groupBy(column, extra = '') {
  return `SELECT COALESCE(${column}, '') AS k, COUNT(*) AS n FROM events
    WHERE type = 'view' AND day >= ?1 ${extra} GROUP BY k ORDER BY n DESC LIMIT 12`;
}

async function overview(db, messagesDb, start) {
  const q = (sql) => db.prepare(sql).bind(start);
  const [totals, effective, returning, daily, dailyEffective, refs, srcs, devices, ctxs, countries, pages, articles, misses] =
    await db.batch([
      q(`SELECT COUNT(*) AS views, COUNT(DISTINCT ${WHO}) AS persons FROM events WHERE type = 'view' AND day >= ?1`),
      q(`${READS} SELECT COUNT(DISTINCT who) AS n FROM r WHERE ${EFFECTIVE} AND ${ARTICLE}`),
      q(`SELECT COUNT(*) AS n FROM (SELECT vid FROM events WHERE type = 'view' AND vid IS NOT NULL AND day >= ?1
         GROUP BY vid HAVING COUNT(DISTINCT day) >= 2)`),
      q(`SELECT day, COUNT(*) AS views, COUNT(DISTINCT ${WHO}) AS persons FROM events
         WHERE type = 'view' AND day >= ?1 GROUP BY day ORDER BY day`),
      q(`${READS} SELECT day, COUNT(DISTINCT who) AS n FROM r WHERE ${EFFECTIVE} AND ${ARTICLE} GROUP BY day`),
      q(groupBy('ref')),
      q(groupBy('src', 'AND src IS NOT NULL')),
      q(groupBy('device')),
      q(groupBy('ctx')),
      q(groupBy('country')),
      q(`SELECT path, COUNT(*) AS views, COUNT(DISTINCT ${WHO}) AS persons FROM events
         WHERE type = 'view' AND day >= ?1 GROUP BY path ORDER BY views DESC LIMIT 40`),
      q(`${READS},
         a AS (SELECT path, COUNT(*) AS views, COUNT(DISTINCT ${WHO}) AS persons FROM events
               WHERE type = 'view' AND day >= ?1 GROUP BY path),
         rr AS (SELECT path, COUNT(*) AS n, AVG(dur) AS avg_dur, SUM(depth >= 100) AS done,
                       COUNT(DISTINCT CASE WHEN ${EFFECTIVE} THEN who END) AS effective
                FROM r GROUP BY path)
         SELECT v.path, v.title, v.est_min, v.reads,
                COALESCE(a.views, 0) AS views, COALESCE(a.persons, 0) AS persons,
                COALESCE(rr.n, 0) AS read_n, rr.avg_dur, COALESCE(rr.done, 0) AS done,
                COALESCE(rr.effective, 0) AS effective
         FROM view_counts v LEFT JOIN a ON a.path = v.path LEFT JOIN rr ON rr.path = v.path
         ORDER BY views DESC, v.reads DESC`),
      // 没搜到结果的词：读者想找、还没写的东西。同一个人搜同一个词只算一次
      q(`SELECT target AS k, COUNT(DISTINCT ${WHO}) AS n FROM events
         WHERE type = 'search' AND day >= ?1 AND target IS NOT NULL
         GROUP BY target ORDER BY n DESC, MAX(ts) DESC LIMIT 30`),
    ]);

  let messages = { n: 0, daily: [] };
  if (messagesDb) {
    const since = start === '0000-00-00' ? '0000-00-00 00:00:00' : shanghaiStartUtc(start);
    const [count, perDay] = await messagesDb.batch([
      messagesDb.prepare('SELECT COUNT(*) AS n FROM messages WHERE created_at >= ?').bind(since),
      messagesDb.prepare(`SELECT date(created_at, '+8 hours') AS day, COUNT(*) AS n FROM messages
        WHERE created_at >= ? GROUP BY day`).bind(since),
    ]);
    messages = { n: count.results[0].n, daily: perDay.results };
  }

  return {
    totals: totals.results[0],
    effective: effective.results[0].n,
    returning: returning.results[0].n,
    messages,
    daily: daily.results,
    dailyEffective: dailyEffective.results,
    refs: refs.results,
    srcs: srcs.results,
    devices: devices.results,
    ctxs: ctxs.results,
    countries: countries.results,
    pages: pages.results,
    articles: articles.results,
    misses: misses.results,
  };
}

async function article(db, start, path) {
  const q = (sql) => db.prepare(sql).bind(start, path);
  const [meta, totals, funnel, daily, refs, srcs] = await db.batch([
    db.prepare('SELECT title, est_min, reads FROM view_counts WHERE path = ?').bind(path),
    q(`SELECT COUNT(*) AS views, COUNT(DISTINCT ${WHO}) AS persons FROM events
       WHERE type = 'view' AND day >= ?1 AND path = ?2`),
    q(`${READS} SELECT COUNT(*) AS n, SUM(depth >= 25) AS d25, SUM(depth >= 50) AS d50,
       SUM(depth >= 75) AS d75, SUM(depth >= 100) AS d100, AVG(dur) AS avg_dur,
       COUNT(DISTINCT CASE WHEN ${EFFECTIVE} THEN who END) AS effective
       FROM r WHERE path = ?2`),
    q(`SELECT day, COUNT(*) AS views, COUNT(DISTINCT ${WHO}) AS persons FROM events
       WHERE type = 'view' AND day >= ?1 AND path = ?2 GROUP BY day ORDER BY day`),
    q(groupBy('ref', 'AND path = ?2')),
    q(groupBy('src', 'AND src IS NOT NULL AND path = ?2')),
  ]);
  return {
    path,
    meta: meta.results[0] || null,
    totals: totals.results[0],
    funnel: funnel.results[0],
    daily: daily.results,
    refs: refs.results,
    srcs: srcs.results,
  };
}

export async function onRequestGet({ request, env }) {
  const now = Date.now();
  if (!(await verifyToken(request.headers.get('X-Stats-Token'), env.ADMIN_PASSWORD, now))) {
    return json({ error: '登录已过期' }, { status: 401 });
  }
  const db = env.analytics;
  if (!db) return json({ error: '看板还没有配置好' }, { status: 503 });

  const url = new URL(request.url);
  const range = url.searchParams.get('range') in RANGES ? url.searchParams.get('range') : 'all';
  const start = range === 'all' ? '0000-00-00' : daysAgo(now, RANGES[range]);
  const rawPath = url.searchParams.get('path');

  try {
    if (rawPath) {
      const path = normalizePath(rawPath);
      if (!path || !isArticlePath(path)) return json({ error: '不是文章路径' }, { status: 400 });
      return json({ range, start, today: daysAgo(now, 0), article: await article(db, start, path) });
    }
    return json({ range, start, today: daysAgo(now, 0), ...(await overview(db, env.universe_messages, start)) });
  } catch (error) {
    console.error('stats failed', error);
    return json({ error: '统计查询失败' }, { status: 500 });
  }
}
