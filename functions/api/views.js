// GET /api/views?path=/mc/csapp/shell-code — 文章的公开阅读数（小眼睛）。
// 结果在边缘缓存 5 分钟：一篇文章被几百人同时打开，D1 也只被查一次。
// Cache API 只在自定义域名上生效，pages.dev 上会直接穿透到 D1。
import { isArticlePath, json, normalizePath } from '../_analytics.js';

export async function onRequestGet({ request, env, waitUntil }) {
  const url = new URL(request.url);
  const path = normalizePath(url.searchParams.get('path') || '');
  if (!path || !isArticlePath(path) || !env.analytics) return json({ reads: 0 });

  const cache = caches.default;
  const key = new Request(`${url.origin}/api/views?path=${encodeURIComponent(path)}`);
  const hit = await cache.match(key);
  if (hit) return hit;

  let reads = 0;
  try {
    const row = await env.analytics.prepare('SELECT reads FROM view_counts WHERE path = ?').bind(path).first();
    reads = row ? row.reads : 0;
  } catch (error) {
    console.error('views failed', error);
    return json({ reads: 0 });
  }
  const response = json({ reads }, {
    headers: { 'Cache-Control': 'public, max-age=60, s-maxage=300' },
  });
  waitUntil(cache.put(key, response.clone()));
  return response;
}
