import fs from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const policy = JSON.parse(fs.readFileSync(path.join(root, 'tools/site-policy.json'), 'utf8'));
const ignoredHtml = policy.excludedHtml;
const errors = [];
const warnings = [];
const checkedTargets = new Set();

function discoverProductionPages() {
  const rootPages = fs.readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.html'))
    .map((entry) => entry.name)
    .filter((file) => !ignoredHtml.includes(file));

  // mc/ 为构建产物目录（Minecraft 思考空间），递归纳入检查
  const mcPages = [];
  const mcRoot = path.join(root, 'mc');
  if (fs.existsSync(mcRoot)) {
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.isFile() && entry.name.endsWith('.html')) {
          mcPages.push(path.relative(root, full).split(path.sep).join('/'));
        }
      }
    };
    walk(mcRoot);
  }

  return [...rootPages, ...mcPages].sort();
}

const pages = discoverProductionPages();
for (const requiredPage of ['offer-detail-ai.html', 'offer-detail-auto.html']) {
  if (!pages.includes(requiredPage)) {
    errors.push(`production page discovery omitted ${requiredPage}`);
  }
}

function read(file) {
  return fs.readFileSync(path.join(root, file), 'utf8');
}

function isExternal(value) {
  return /^(?:[a-z]+:|\/\/|#|%)/i.test(value);
}

/* 站内链接写的是干净网址（work、../csapp/），磁盘上却是 work.html、
   ../csapp/index.html —— Cloudflare Pages 就是按这个对应关系服务的。
   这里把干净网址映射回磁盘文件，映射不上就报错，不做任何宽容处理：
   一个拼错的链接必须在这里就被抓住，而不是留到线上变成 404。 */
function resolveTarget(clean, full) {
  const stat = fs.existsSync(full) ? fs.statSync(full) : null;
  if (stat && stat.isFile()) return { full };
  if (stat && stat.isDirectory()) {
    const index = path.join(full, 'index.html');
    if (!fs.existsSync(index)) return { error: 'directory has no index.html' };
    /* 少一个斜杠，Pages 会 308 到带斜杠的形式 —— 白白多一个往返。
       这正是这次要消灭的东西，所以在检查里就把它定成错误。 */
    if (!clean.endsWith('/')) {
      return { error: 'directory link needs a trailing slash (Pages 308-redirects otherwise)' };
    }
    return { full: index };
  }
  // 无后缀且磁盘上没有同名目录 —— 当作干净网址，找对应的 .html
  if (!/\.[a-z0-9]+$/i.test(path.basename(clean))) {
    const asHtml = `${full}.html`;
    if (fs.existsSync(asHtml) && fs.statSync(asHtml).isFile()) return { full: asHtml };
  }
  return { error: 'missing local resource' };
}

function checkTarget(owner, target) {
  const clean = target.split(/[?#]/, 1)[0];
  if (!clean || isExternal(clean) || clean.startsWith('data:')) return;
  const targetKey = `${owner}:${clean}`;
  if (checkedTargets.has(targetKey)) return;
  checkedTargets.add(targetKey);
  /* 根绝对路径（/foo）以前被 isExternal 直接放行，等于完全不校验。
     站点部署在域名根目录，从仓库根解析就是对的，顺手补上这个缺口。 */
  const base = clean.startsWith('/') ? root : path.dirname(path.join(root, owner));
  const full = path.resolve(base, clean.startsWith('/') ? `.${clean}` : clean);
  const relative = path.relative(root, full);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    errors.push(`${owner}: missing local resource ${target}`);
    return;
  }
  const resolved = resolveTarget(clean, full);
  if (resolved.error) {
    errors.push(`${owner}: ${resolved.error} ${target}`);
    return;
  }

  if (/\.(?:avif|gif|jpe?g|png|webp)$/i.test(resolved.full)) {
    const bytes = fs.statSync(resolved.full).size;
    if (bytes > policy.assetBudgetBytes.error) {
      errors.push(`${owner}: image exceeds hard budget (${bytes} bytes): ${target}`);
    } else if (bytes > policy.assetBudgetBytes.warning) {
      warnings.push(`${owner}: image exceeds warning budget (${bytes} bytes): ${target}`);
    }
  }
}

function checkCss(owner, css) {
  for (const match of css.matchAll(/url\(\s*['"]?([^'")]+)['"]?\s*\)/gi)) {
    checkTarget(owner, match[1]);
  }
  for (const block of css.matchAll(/([^{}]+)\{([\s\S]*?)\}/g)) {
    const selector = block[1].trim();
    const body = block[2];
    if (/\bbackdrop-filter\s*:/.test(body) && !/-webkit-backdrop-filter\s*:/.test(body)) {
      errors.push(`${owner}: backdrop-filter is missing -webkit-backdrop-filter`);
    }
    const usesModernViewport = /\b(?:svh|dvh|lvh)\b/.test(body);
    const hasVhFallback = /(?<![sdl])vh\b/.test(body);
    if (usesModernViewport && !hasVhFallback) {
      errors.push(`${owner}: svh/dvh/lvh declaration is missing a vh fallback`);
    }
    if (/\b(?:aspect-ratio|object-fit)\s*:/.test(body) && /\bimg\b/.test(selector)) {
      if (!/\[data-media-fit=["']cover["']\]/.test(selector)
        && !/\[data-media-fit=["']contain["']\]/.test(selector)
        && !/\[data-media-fit=["']natural["']\]/.test(selector)) {
        warnings.push(`${owner}: image sizing rule should use an explicit data-media-fit selector (${selector})`);
      }
    }
    if (/\binset\s*:/.test(body) && !/\btop\s*:/.test(body) && !/@supports/.test(selector)) {
      errors.push(`${owner}: inset: without top/right/bottom/left longhand fallback (${selector.slice(0, 60)})`);
    }
  }

  if (/\bbackdrop-filter\s*:/.test(css) && !/@supports\s+not\s*\(\s*backdrop-filter/.test(css)) {
    errors.push(`${owner}: uses backdrop-filter but missing @supports not (backdrop-filter:…) fallback block`);
  }
}

const ES5_VIOLATIONS = [
  [/\bArray\.from\s*\(/, 'Array.from() — use Array.prototype.slice.call()'],
  [/\.finally\s*\(/, '.finally() — use .then(fn, fn) pattern'],
  [/(?:^|[{;,\s])(?:const|let)\s+/m, 'const/let — use var'],
  [/=>\s*[{(]/, 'arrow function — use function()'],
  [/\?\.\s*[[(.]/, 'optional chaining (?.) — not ES5'],
  [/\?\?/, 'nullish coalescing (??) — not ES5'],
];

function checkJsCompat(owner) {
  const js = read(owner);
  for (const [pattern, message] of ES5_VIOLATIONS) {
    if (pattern.test(js)) {
      errors.push(`${owner}: ES5 violation — ${message}`);
    }
  }
}

for (const page of pages) {
  const html = read(page);
  if (/user-scalable\s*=\s*no/i.test(html)) {
    errors.push(`${page}: user-scalable=no is forbidden`);
  }

  const viewport = html.match(
    /<meta\s+name=["']viewport["'][^>]*content=["']([^"']+)["']/i
  )?.[1] || '';
  if (!/viewport-fit=cover/i.test(viewport)
    || !/interactive-widget=resizes-content/i.test(viewport)) {
    errors.push(`${page}: viewport compatibility directives are incomplete`);
  }
  if (!/<script\s+src=["'](?:\.\.\/)*js\/compat\.js["']/i.test(html)) {
    errors.push(`${page}: shared compatibility layer is not loaded`);
  }
  /* 统计脚本漏装的页面不报错、不溢出，只是在看板里永远是 0 —— 所以必须在这里拦。
     它要排在 script.js 前面：script.js 的开屏等逻辑会往 window.__jueQ 里推事件。 */
  const trackAt = html.search(/<script\s+src=["'](?:\.\.\/)*js\/track\.js["']/i);
  const scriptAt = html.search(/<script\s+src=["'](?:\.\.\/)*js\/script\.js["']/i);
  if (trackAt < 0) {
    errors.push(`${page}: analytics collector js/track.js is not loaded`);
  } else if (scriptAt >= 0 && trackAt > scriptAt) {
    errors.push(`${page}: js/track.js must load before js/script.js`);
  }
  if (/class="mca-wrap"/.test(html) && !/<span class="mca-views" data-views hidden><\/span>/.test(html)) {
    errors.push(`${page}: article page is missing the public view-count slot (data-views)`);
  }
  if (/new\s+Date\s*\([^)]*created_at/i.test(html)) {
    errors.push(`${page}: direct created_at Date parsing`);
  }

  let highPriorityImages = 0;
  for (const match of html.matchAll(/<img\b([^>]*)>/gi)) {
    const attrs = match[1];
    const src = attrs.match(/\bsrc\s*=\s*["']([^"']+)/i)?.[1] || '';
    const alt = attrs.match(/\balt\s*=\s*["']([^"']*)["']/i)?.[1];
    const width = attrs.match(/\bwidth\s*=\s*["'](\d+)["']/i)?.[1];
    const height = attrs.match(/\bheight\s*=\s*["'](\d+)["']/i)?.[1];
    const loading = attrs.match(/\bloading\s*=\s*["']([^"']+)["']/i)?.[1];
    const decoding = attrs.match(/\bdecoding\s*=\s*["']([^"']+)["']/i)?.[1];
    const fit = attrs.match(/\bdata-media-fit\s*=\s*["']([^"']+)["']/i)?.[1];
    const highPriority = /\bfetchpriority\s*=\s*["']high["']/i.test(attrs);

    if (src) checkTarget(page, src);
    if (alt === undefined || !alt.trim()) {
      errors.push(`${page}: image alt is empty (${src || 'dynamic'})`);
    }
    if (!width || !height) {
      errors.push(`${page}: image width/height is required (${src || 'dynamic'})`);
    }
    if (decoding !== 'async') {
      errors.push(`${page}: image decoding must be async (${src || 'dynamic'})`);
    }
    if (loading && !['lazy', 'eager'].includes(loading)) {
      errors.push(`${page}: invalid loading policy (${src || 'dynamic'})`);
    }
    if (fit && !['natural', 'contain', 'cover'].includes(fit)) {
      errors.push(`${page}: invalid data-media-fit (${src || 'dynamic'})`);
    }
    if (!fit) {
      errors.push(`${page}: image must declare data-media-fit (${src || 'dynamic'})`);
    }
    if (highPriority) {
      highPriorityImages += 1;
      if (loading === 'lazy') {
        errors.push(`${page}: high-priority image cannot be lazy (${src || 'dynamic'})`);
      }
    }
  }
  if (highPriorityImages > 1) {
    errors.push(`${page}: at most one image may use fetchpriority=high`);
  }

  for (const match of html.matchAll(/\b(?:href|src)=["']([^"']+)["']/gi)) {
    checkTarget(page, match[1]);
  }

  /* 站内页面链接必须写成干净网址。Cloudflare Pages 把 /x.html 308 到 /x，
     每个带后缀的链接都让用户白等一个往返，而且这个 308 不会被浏览器缓存
     （实测每次导航都要重走一遍）。src 不在此列 —— 脚本、样式、图片
     本来就该带后缀。 */
  for (const match of html.matchAll(/\bhref=["']([^"']+)["']/gi)) {
    const value = match[1];
    if (isExternal(value)) continue;
    if (/\.html(?:[?#]|$)/i.test(value)) {
      errors.push(`${page}: internal link must drop the .html suffix (Pages 308-redirects): ${value}`);
    }
  }
  for (const match of html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)) {
    checkCss(`${page} inline style`, match[1]);
  }
}

/* 导航没有公共组件，手写在 11 个根页面和两个 mc 模板里（模板再生成 mc/ 下
   的几十页）。加一项、改一个名字，漏掉一处就是某一页少一个入口 —— 不报错、
   不溢出，只有点到那一页的人才会发现。所以这里把每一页的导航都解析出来，
   和唯一的标准清单逐项比对：编号、名称、顺序、链接实际指向哪一页。 */
const NAV_ITEMS = [
  ['01', 'Work', '/work'],
  ['02', 'Me', '/me'],
  ['03', 'Passion', '/passion'],
  ['04', 'Becoming', '/prediction'],
  ['05', 'Offer', '/offer'],
  ['06', 'Minecraft', '/minecraft'],
];
const MOBILE_ITEMS = [['00', 'Home', '/'], ...NAV_ITEMS];

/* 把链接解析成站点路径：从 mc/csapp/x.html 出发的 ../../work 就是 /work */
function sitePathOf(page, href) {
  const resolved = path.posix.resolve(`/${path.posix.dirname(page)}`, href.split(/[?#]/, 1)[0]);
  return resolved.replace(/\/index$/, '/').replace(/\.html$/, '');
}

/* 这一页应该高亮哪一项：mc/ 下的都属于 Minecraft，Offer 的详情页属于 Offer */
function sectionOf(page) {
  if (page.startsWith('mc/')) return '/minecraft';
  if (page.startsWith('offer-detail')) return '/offer';
  const name = page.replace(/\.html$/, '');
  return name === 'index' ? '/' : `/${name}`;
}

function checkNavList(page, label, block, linkPattern, expected) {
  const found = [...block.matchAll(linkPattern)].map((m) => ({
    index: m[3],
    name: m[4].trim(),
    target: sitePathOf(page, m[1]),
    active: /\bactive\b/.test(m[2]),
  }));
  const actual = found.map((item) => `${item.index} ${item.name} → ${item.target}`).join(' | ');
  const wanted = expected.map(([index, name, target]) => `${index} ${name} → ${target}`).join(' | ');
  if (actual !== wanted) {
    errors.push(`${page}: ${label} does not match the site nav\n    found:    ${actual}\n    expected: ${wanted}`);
  }
  const active = found.filter((item) => item.active);
  if (active.length > 1) {
    errors.push(`${page}: ${label} has ${active.length} active items`);
  }
  if (active.length === 1 && active[0].target !== sectionOf(page)) {
    errors.push(`${page}: ${label} highlights ${active[0].target}, expected ${sectionOf(page)}`);
  }
}

for (const page of pages) {
  const html = read(page);
  const navbars = html.match(/class="navbar"/g) || [];
  if (!navbars.length) continue;
  if (navbars.length > 1) {
    errors.push(`${page}: more than one .navbar (breaks the navbar view transition)`);
  }
  const desktop = html.match(/<div class="nav-links">([\s\S]*?)<\/div>/)?.[1];
  const mobile = html.match(/<div class="mobile-menu">([\s\S]*?)<\/div>/)?.[1];
  if (!desktop || !mobile) {
    errors.push(`${page}: .navbar without both .nav-links and .mobile-menu`);
    continue;
  }
  checkNavList(page, 'desktop nav', desktop,
    /<a href="([^"]+)" class="(nav-link(?: active)?)" data-index="(\d\d)">([^<]+)<\/a>/g, NAV_ITEMS);
  checkNavList(page, 'mobile menu', mobile,
    /<a href="([^"]+)" class="(mobile-link(?: active)?)"><span class="mobile-menu-index">(\d\d)<\/span>([^<]+)<\/a>/g, MOBILE_ITEMS);
}

/* Minecraft 全文搜索：每个 mc 页面和地图页都要能打开搜索；索引必须覆盖每一篇
   已发布的文章，并且只指向真实存在的页面 —— 索引和页面是同一次构建产出的，
   对不上说明有人手改了 mc/ 或者只提交了一半。 */
const SEARCH_INDEX = 'mc/search-index.json';
for (const page of pages) {
  if (!page.startsWith('mc/') && page !== 'minecraft.html') continue;
  if (!/<script\s+src=["'](?:\.\.\/)*js\/mc-search\.js["']/i.test(read(page))) {
    errors.push(`${page}: Minecraft search script js/mc-search.js is not loaded`);
  }
}
if (!fs.existsSync(path.join(root, SEARCH_INDEX))) {
  errors.push(`${SEARCH_INDEX}: missing — run npm run build:mc`);
} else {
  let index = null;
  try {
    index = JSON.parse(read(SEARCH_INDEX));
  } catch (error) {
    errors.push(`${SEARCH_INDEX}: invalid JSON (${error.message})`);
  }
  if (index) {
    const docs = Array.isArray(index.docs) ? index.docs : [];
    if (index.v !== 1 || !docs.length) errors.push(`${SEARCH_INDEX}: unexpected format or empty`);
    const indexed = new Set();
    for (const doc of docs) {
      const ok = doc && typeof doc.t === 'string' && typeof doc.u === 'string' && typeof doc.g === 'string'
        && Array.isArray(doc.s) && doc.s.every((s) => Array.isArray(s) && s.length === 3 && s.every((v) => typeof v === 'string'));
      if (!ok) {
        errors.push(`${SEARCH_INDEX}: malformed entry ${JSON.stringify(doc).slice(0, 80)}`);
        continue;
      }
      const file = `${doc.u.replace(/^\//, '')}.html`;
      if (!pages.includes(file)) errors.push(`${SEARCH_INDEX}: entry points to a page that does not exist: ${doc.u}`);
      indexed.add(file);
    }
    for (const page of pages) {
      if (page.startsWith('mc/') && /class="mca-wrap"/.test(read(page)) && !indexed.has(page)) {
        errors.push(`${SEARCH_INDEX}: published article ${page} is not searchable`);
      }
    }
  }
}

checkCss('css/style.css', read('css/style.css'));
for (const file of ['js/script.js', 'universe.html']) {
  if (/\blocalStorage\s*\./.test(read(file))) {
    errors.push(`${file}: business code accesses localStorage directly`);
  }
}

for (const jsFile of ['js/script.js', 'js/compat.js']) {
  if (fs.existsSync(path.join(root, jsFile))) checkJsCompat(jsFile);
}
for (const jsFile of fs.readdirSync(path.join(root, 'js')).filter((f) => f.endsWith('.js'))) {
  const full = `js/${jsFile}`;
  if (!['js/script.js', 'js/compat.js'].includes(full) && fs.existsSync(path.join(root, full))) {
    checkJsCompat(full);
  }
}

for (const page of pages) {
  if (page.startsWith('mc/')) continue;
  const html = read(page);
  if (!/<link[^>]+rel=["']preload["'][^>]+noto-serif-sc/i.test(html)
    && !/<link[^>]+noto-serif-sc[^>]+rel=["']preload["']/i.test(html)) {
    errors.push(`${page}: missing CJK font preload (noto-serif-sc)`);
  }
}

for (const page of ignoredHtml) {
  if (fs.existsSync(path.join(root, page))) {
    warnings.push(`${page}: excluded prototype/test page`);
  }
}

if (errors.length) {
  console.error(errors.map((item) => `ERROR ${item}`).join('\n'));
}
if (warnings.length) {
  console.warn(warnings.map((item) => `WARN ${item}`).join('\n'));
}
console.log(`Checked ${pages.length} production pages; ${errors.length} errors, ${warnings.length} warnings`);
process.exitCode = errors.length ? 1 : 0;
