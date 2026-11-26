// stats.js — /stats 看板。规则见 AGENTS.md「数据统计」。
// 必须是 ES5：tools/mobile-compat-check.mjs 会遍历 js/ 检查。
//
// 没有 token 时一个接口都不调用，只显示密码框 —— 本地冒烟测试打开这一页不能产生请求。
// 所有文字都走 textContent：标题、来源域名最终都来自外部，绝不拼进 innerHTML。

(function (window, document) {
  var compat = window.JueCompat;
  var loginForm = document.getElementById('statsLogin');
  var board = document.getElementById('statsBoard');
  if (!compat || !loginForm || !board) return;

  var KEY_TOKEN = 'jue.statsToken';
  var KEY_EXP = 'jue.statsExp';
  var KEY_OWNER = 'jue.owner';
  var SVG_NS = 'http://www.w3.org/2000/svg';
  var DAY_MS = 86400000;

  var passwordInput = document.getElementById('statsPassword');
  var errorEl = document.getElementById('statsError');
  var statusEl = document.getElementById('statsStatus');
  var content = document.getElementById('statsContent');
  var rangeButtons = Array.prototype.slice.call(document.querySelectorAll('.stats-range'));
  var range = '30d';
  var detailPath = (function () {
    var m = /[?&]path=([^&#]+)/.exec(window.location.search);
    if (!m) return null;
    try { return decodeURIComponent(m[1]); } catch (err) { return null; }
  })();

  // ---------- 小工具 ----------

  function el(tag, cls, text) {
    var node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function svg(tag, attrs) {
    var node = document.createElementNS(SVG_NS, tag);
    for (var k in attrs) {
      if (Object.prototype.hasOwnProperty.call(attrs, k)) node.setAttribute(k, attrs[k]);
    }
    return node;
  }

  function num(n) {
    return Number(n || 0).toLocaleString('zh-CN');
  }

  function pct(part, whole) {
    return whole ? Math.round(100 * part / whole) + '%' : '—';
  }

  function duration(ms) {
    if (!ms) return '—';
    var s = Math.round(ms / 1000);
    if (s < 60) return s + ' 秒';
    return Math.floor(s / 60) + ' 分 ' + (s % 60) + ' 秒';
  }

  /* 把稀疏的「有数据的日子」铺成连续日期，没数据的日子补 0。
     7 天 / 30 天固定铺满整个范围；「全部」从第一天有数据开始，但至少铺 14 天 ——
     否则刚上线只有一天数据时，那一根柱子会被拉成占满整个图的色块。 */
  function daySeries(rows, start, today) {
    var map = {};
    var first = today;
    rows.forEach(function (r) {
      map[r.day] = r;
      if (r.day < first) first = r.day;
    });
    var end = Date.parse(today + 'T00:00:00Z');
    var minFrom = new Date(end - 13 * DAY_MS).toISOString().slice(0, 10);
    var from = start !== '0000-00-00' ? start : (first < minFrom ? first : minFrom);
    var out = [];
    var t = Date.parse(from + 'T00:00:00Z');
    for (; t <= end; t += DAY_MS) {
      var day = new Date(t).toISOString().slice(0, 10);
      out.push({ day: day, row: map[day] || null });
    }
    return out;
  }

  function token() {
    var t = compat.storage.get(KEY_TOKEN);
    var exp = Number(compat.storage.get(KEY_EXP) || 0);
    return t && exp > new Date().getTime() ? t : null;
  }

  function forget() {
    compat.storage.remove(KEY_TOKEN);
    compat.storage.remove(KEY_EXP);
    compat.storage.remove(KEY_OWNER);
  }

  // ---------- 图表（内联 SVG，不引第三方库） ----------

  function sparkline(values) {
    var max = Math.max.apply(null, values.concat([1]));
    var n = values.length;
    var root = svg('svg', { viewBox: '0 0 100 24', preserveAspectRatio: 'none', 'class': 'stats-spark', 'aria-hidden': 'true' });
    if (n < 2) return root;
    var pts = values.map(function (v, i) {
      return (i * 100 / (n - 1)).toFixed(2) + ',' + (22 - v * 20 / max).toFixed(2);
    });
    root.appendChild(svg('polyline', { points: pts.join(' '), 'vector-effect': 'non-scaling-stroke' }));
    return root;
  }

  /* 每日柱状图：柱 = 浏览，柱里的实心部分 = 人数 */
  function dailyChart(series) {
    var wrap = el('div', 'stats-chart');
    var n = series.length;
    var max = 1;
    series.forEach(function (d) { if (d.row && d.row.views > max) max = d.row.views; });
    var root = svg('svg', { viewBox: '0 0 ' + (n * 10) + ' 100', preserveAspectRatio: 'none', role: 'img',
      'aria-label': '每日浏览与人数' });
    series.forEach(function (d, i) {
      var views = d.row ? d.row.views : 0;
      var persons = d.row ? d.row.persons : 0;
      var h = views * 96 / max;
      var hp = persons * 96 / max;
      var bar = svg('rect', { x: i * 10 + 1.5, y: 100 - h, width: 7, height: h, 'class': 'stats-bar' });
      var title = svg('title', {});
      title.textContent = d.day + '：' + views + ' 次浏览 / ' + persons + ' 人';
      bar.appendChild(title);
      root.appendChild(bar);
      root.appendChild(svg('rect', { x: i * 10 + 1.5, y: 100 - hp, width: 7, height: hp, 'class': 'stats-bar-fill' }));
    });
    wrap.appendChild(root);
    var axis = el('div', 'stats-axis');
    axis.appendChild(el('span', '', n ? series[0].day.slice(5) : ''));
    axis.appendChild(el('span', '', '峰值 ' + num(max)));
    axis.appendChild(el('span', '', n ? series[n - 1].day.slice(5) : ''));
    wrap.appendChild(axis);
    return wrap;
  }

  /* 横向条形榜：来源、设备这类「谁占多少」 */
  function barList(rows, labelOf) {
    if (!rows.length) return el('p', 'stats-empty', '还没有数据');
    var max = rows[0].n || 1;
    var list = el('ul', 'stats-bars');
    rows.forEach(function (r) {
      var li = el('li', 'stats-bars-row');
      li.appendChild(el('span', 'stats-bars-label', labelOf(r.k)));
      var track = el('span', 'stats-bars-track');
      var fill = el('span', 'stats-bars-fill');
      fill.style.width = Math.max(2, r.n * 100 / max) + '%';
      track.appendChild(fill);
      li.appendChild(track);
      li.appendChild(el('span', 'stats-bars-n', num(r.n)));
      list.appendChild(li);
    });
    return list;
  }

  function section(title, note) {
    var s = el('section', 'stats-section');
    s.appendChild(el('h2', 'stats-h2', title));
    if (note) s.appendChild(el('p', 'stats-note', note));
    content.appendChild(s);
    return s;
  }

  function metric(label, value, sub, values) {
    var card = el('div', 'stats-metric');
    card.appendChild(el('span', 'stats-metric-label', label));
    card.appendChild(el('span', 'stats-metric-value', value));
    if (sub) card.appendChild(el('span', 'stats-metric-sub', sub));
    if (values) card.appendChild(sparkline(values));
    return card;
  }

  var LABELS = {
    ref: function (k) { return k || '直接打开 / 站内'; },
    device: function (k) { return { phone: '手机', tablet: '平板', desktop: '电脑' }[k] || '未知'; },
    ctx: function (k) { return k === 'wechat' ? '微信内' : '浏览器'; },
    plain: function (k) { return k || '未知'; }
  };

  // ---------- 总览 ----------

  function renderOverview(data) {
    var series = daySeries(data.daily, data.start, data.today);
    var effByDay = {};
    data.dailyEffective.forEach(function (r) { effByDay[r.day] = r.n; });
    var msgByDay = {};
    data.messages.daily.forEach(function (r) { msgByDay[r.day] = r.n; });

    var core = section('三个数', '有效读者：文章读到 75% 以上，或认真读了 30 秒以上的人。');
    var grid = el('div', 'stats-metrics');
    grid.appendChild(metric('有效读者', num(data.effective), null,
      series.map(function (d) { return effByDay[d.day] || 0; })));
    grid.appendChild(metric('回访的人', num(data.returning), '不同日子来过两次以上'));
    grid.appendChild(metric('留言', num(data.messages.n), '小宇宙里的留言',
      series.map(function (d) { return msgByDay[d.day] || 0; })));
    core.appendChild(grid);

    var traffic = section('流量', num(data.totals.views) + ' 次浏览 · ' + num(data.totals.persons) + ' 人');
    traffic.appendChild(dailyChart(series));
    var cols = el('div', 'stats-cols');
    [['从哪来', data.refs, LABELS.ref], ['分享标记 ?from=', data.srcs, LABELS.plain],
      ['设备', data.devices, LABELS.device], ['打开方式', data.ctxs, LABELS.ctx],
      ['国家 / 地区', data.countries, LABELS.plain]].forEach(function (item) {
      var box = el('div', 'stats-col');
      box.appendChild(el('h3', 'stats-h3', item[0]));
      box.appendChild(barList(item[1], item[2]));
      cols.appendChild(box);
    });
    traffic.appendChild(cols);

    renderArticles(data.articles);

    var misses = section('没搜到的词', '读者在 Minecraft 里搜了、但还没有结果的词。同一个人搜同一个词只算一次。');
    misses.appendChild(barList(data.misses || [], LABELS.plain));

    var pages = section('页面', '每一页被打开的次数');
    pages.appendChild(barList(data.pages.map(function (p) { return { k: p.path, n: p.views }; }), LABELS.plain));
  }

  function renderArticles(rows) {
    var s = section('文章', '阅读 = 公开显示的数（同一人同一天只算一次）；读完 = 读到最后的浏览占比。');
    if (!rows.length) {
      s.appendChild(el('p', 'stats-empty', '还没有人读过文章'));
      return;
    }
    var scroller = el('div', 'stats-table-wrap');
    var table = el('table', 'stats-table');
    var head = el('tr');
    ['文章', '阅读', '浏览', '人', '有效读者', '平均时长', '读完'].forEach(function (h) {
      head.appendChild(el('th', '', h));
    });
    var thead = el('thead');
    thead.appendChild(head);
    table.appendChild(thead);
    var tbody = el('tbody');
    rows.forEach(function (r) {
      var tr = el('tr');
      var cell = el('td', 'stats-table-title');
      var link = el('a', '', r.title || r.path);
      link.href = '/stats?path=' + encodeURIComponent(r.path);
      cell.appendChild(link);
      tr.appendChild(cell);
      tr.appendChild(el('td', '', num(r.reads)));
      tr.appendChild(el('td', '', num(r.views)));
      tr.appendChild(el('td', '', num(r.persons)));
      tr.appendChild(el('td', '', num(r.effective)));
      tr.appendChild(el('td', '', duration(r.avg_dur) + (r.est_min ? ' / 约 ' + r.est_min + ' 分' : '')));
      tr.appendChild(el('td', '', pct(r.done, r.read_n)));
      tbody.appendChild(tr);
    });
    table.appendChild(tbody);
    scroller.appendChild(table);
    s.appendChild(scroller);
  }

  // ---------- 单篇 ----------

  function renderArticle(data) {
    var a = data.article;
    var meta = a.meta || {};
    var back = el('a', 'stats-back', '← 全部数据');
    back.href = '/stats';
    content.appendChild(back);

    var head = section(meta.title || a.path, a.path);
    var open = el('a', 'stats-open', '打开这篇 →');
    open.href = a.path;
    head.appendChild(open);

    var f = a.funnel || {};
    var grid = el('div', 'stats-metrics');
    grid.appendChild(metric('公开阅读数', num(meta.reads), '同一人同一天只算一次'));
    grid.appendChild(metric('浏览 / 人', num(a.totals.views) + ' / ' + num(a.totals.persons)));
    grid.appendChild(metric('有效读者', num(f.effective)));
    grid.appendChild(metric('平均有效时长', duration(f.avg_dur), meta.est_min ? '预估约 ' + meta.est_min + ' 分钟' : null));
    head.appendChild(grid);

    var depth = section('读到哪里', f.n ? '共 ' + num(f.n) + ' 次浏览有阅读记录' : null);
    depth.appendChild(barList(f.n ? [
      { k: '25%', n: f.d25 || 0 }, { k: '50%', n: f.d50 || 0 },
      { k: '75%', n: f.d75 || 0 }, { k: '读完', n: f.d100 || 0 }
    ].map(function (r) { return { k: r.k + '（' + pct(r.n, f.n) + '）', n: r.n }; }) : [], LABELS.plain));

    var trend = section('每天');
    trend.appendChild(dailyChart(daySeries(a.daily, data.start, data.today)));

    var cols = el('div', 'stats-cols');
    [['从哪来', a.refs, LABELS.ref], ['分享标记 ?from=', a.srcs, LABELS.plain]].forEach(function (item) {
      var box = el('div', 'stats-col');
      box.appendChild(el('h3', 'stats-h3', item[0]));
      box.appendChild(barList(item[1], item[2]));
      cols.appendChild(box);
    });
    trend.appendChild(cols);
  }

  // ---------- 加载 ----------

  function showLogin(message) {
    board.hidden = true;
    loginForm.hidden = false;
    errorEl.textContent = message || '';
  }

  function load() {
    var t = token();
    if (!t) {
      forget();
      showLogin();
      return;
    }
    // 登录过的设备就是站长设备：track.js 见到这个标记就不再计数
    compat.storage.set(KEY_OWNER, '1');
    loginForm.hidden = true;
    board.hidden = false;
    rangeButtons.forEach(function (b) {
      b.setAttribute('aria-pressed', b.getAttribute('data-range') === range ? 'true' : 'false');
    });
    statusEl.textContent = '正在读取……';
    var url = '/api/stats?range=' + range + (detailPath ? '&path=' + encodeURIComponent(detailPath) : '');
    compat.fetchWithTimeout(url, { headers: { 'X-Stats-Token': t } }, 15000).then(function (res) {
      if (res.status === 401) {
        forget();
        showLogin('登录过期了，重新输入一次密码');
        return null;
      }
      return res.json().then(function (data) {
        if (!res.ok) throw new Error(data && data.error ? data.error : '读取失败');
        content.textContent = '';
        if (data.article) renderArticle(data);
        else renderOverview(data);
        statusEl.textContent = '截至 ' + data.today;
        return null;
      });
    })['catch'](function (err) {
      statusEl.textContent = (err && err.message) || '读取失败，稍后再试';
    });
  }

  loginForm.addEventListener('submit', function (e) {
    e.preventDefault();
    errorEl.textContent = '';
    compat.fetchWithTimeout('/api/stats/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: passwordInput.value })
    }, 15000).then(function (res) {
      return res.json().then(function (data) {
        if (!res.ok || !data.token) {
          errorEl.textContent = (data && data.error) || '登录失败';
          return;
        }
        compat.storage.set(KEY_TOKEN, data.token);
        compat.storage.set(KEY_EXP, String(data.exp));
        passwordInput.value = '';
        load();
      });
    })['catch'](function () {
      errorEl.textContent = '网络出错了，稍后再试';
    });
  });

  rangeButtons.forEach(function (b) {
    b.addEventListener('click', function () {
      range = b.getAttribute('data-range');
      load();
    });
  });

  document.getElementById('statsLogout').addEventListener('click', function () {
    forget();
    content.textContent = '';
    showLogin('已退出。这台设备之后的访问会重新计入统计。');
  });

  load();
})(window, document);
