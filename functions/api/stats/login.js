// POST /api/stats/login — 用 ADMIN_PASSWORD 换一张 30 天的看板 token。
// 同一 IP 10 分钟内失败 5 次就锁住。锁定按 IP 算（不掺 UA），换 UA 绕不过去。
import {
  LOGIN_MAX_FAILURES,
  LOGIN_WINDOW_MS,
  TOKEN_TTL_MS,
  clientIp,
  dayOf,
  json,
  safeEqual,
  signToken,
  visitorHash,
} from '../../_analytics.js';

export async function onRequestPost({ request, env }) {
  const password = env.ADMIN_PASSWORD;
  const db = env.analytics;
  if (!password || !db || !env.ANALYTICS_SALT) {
    return json({ error: '看板还没有配置好' }, { status: 503 });
  }

  const now = Date.now();
  const who = await visitorHash(env.ANALYTICS_SALT, dayOf(now), clientIp(request), '');
  const failures = await db.prepare('SELECT COUNT(*) AS n FROM login_attempts WHERE vday = ? AND ts > ?')
    .bind(who, now - LOGIN_WINDOW_MS).first();
  if (failures && failures.n >= LOGIN_MAX_FAILURES) {
    return json({ error: '尝试次数太多，10 分钟后再试' }, { status: 429 });
  }

  let body = {};
  try {
    body = await request.json();
  } catch {
    body = {};
  }

  if (safeEqual(String(body.password || ''), password)) {
    const exp = now + TOKEN_TTL_MS;
    return json({ token: await signToken(password, exp), exp });
  }

  await db.batch([
    db.prepare('INSERT INTO login_attempts (vday, ts) VALUES (?, ?)').bind(who, now),
    db.prepare('DELETE FROM login_attempts WHERE ts < ?').bind(now - LOGIN_WINDOW_MS),
  ]);
  return json({ error: '密码不对' }, { status: 401 });
}
