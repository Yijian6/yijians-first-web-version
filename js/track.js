// track.js — 第一方匿名统计的采集端。规则见 AGENTS.md「数据统计」。
// 必须是 ES5：tools/mobile-compat-check.mjs 会遍历 js/ 检查。
// 加载顺序：compat.js → track.js → script.js（都是 defer，按文档顺序执行）。
//
// 一次页面浏览 = 页面真正可见的那一刻。预渲染和后台标签页不算 ——
// 开屏动画当年就是被这两种「没真正看到」的加载污染过（见 AGENTS.md）。
// 从 bfcache 恢复的页面算一次新的浏览。

(function (window, document) {
  var ENDPOINT = '/api/track';
  var IDLE_MS = 15000;      // 超过这么久没有任何操作，就不再累计有效阅读时间
  var TICK_MS = 1000;

  var compat = window.JueCompat;
  var queue = [];
  var api = {
    enabled: false,
    event: function (type, data) {
      if (!api.enabled) return;
      var e = data || {};
      e.type = type;
      queue.push(e);
    },
    flush: function () {}
  };

  // script.js 等可能比 track.js 先执行的脚本，先往 __jueQ 里放；这里接管
  var early = window.__jueQ || [];
  window.JueTrack = api;
  window.__jueQ = { push: function (item) { api.event(item[0], item[1]); } };

  function isProduction() {
    return /(^|\.)yijian6\.com$/.test(window.location.hostname);
  }

  function optedOut() {
    var nav = window.navigator;
    return nav.doNotTrack === '1' || window.doNotTrack === '1' || nav.globalPrivacyControl === true;
  }

  function isOwner() {
    return Boolean(compat && compat.storage.get('jue.owner') === '1');
  }

  if (!compat || !isProduction() || optedOut() || isOwner()) return;
  api.enabled = true;
  for (var i = 0; i < early.length; i += 1) api.event(early[i][0], early[i][1]);

  function newId() {
    var out = '';
    var bytes = null;
    var cryptoObj = window.crypto || window.msCrypto;
    if (cryptoObj && cryptoObj.getRandomValues) {
      bytes = new Uint8Array(12);
      cryptoObj.getRandomValues(bytes);
    }
    for (var j = 0; j < 12; j += 1) {
      var n = bytes ? bytes[j] : Math.floor(Math.random() * 256);
      out += (n % 36).toString(36);
    }
    return out;
  }

  function persistentId(store, key) {
    var value = store.get(key);
    if (!/^[a-z0-9]{8,32}$/.test(value || '')) {
      value = newId();
      store.set(key, value);
    }
    return value;
  }

  var vid = persistentId(compat.storage, 'jue.vid');
  var sid = persistentId(compat.session, 'jue.sid');
  var path = window.location.pathname;
  var isArticle = /^\/mc\/[^/]+\/[^/]+$/.test(path);

  function shareTag() {
    var m = /[?&]from=([\w-]{1,40})(?:&|$)/.exec(window.location.search);
    return m ? m[1] : null;
  }

  function deviceClass() {
    var w = Math.min(window.innerWidth || 0, (window.screen && window.screen.width) || 99999);
    if (w < 600) return 'phone';
    if (w < 1025) return 'tablet';
    return 'desktop';
  }

  function base(type) {
    return {
      type: type,
      path: path,
      pv: pv,
      vid: vid,
      sid: sid,
      ctx: document.documentElement.getAttribute('data-browser-context') === 'wechat' ? 'wechat' : 'browser',
      device: deviceClass()
    };
  }

  function send(events) {
    if (!events.length) return;
    var body = JSON.stringify({ events: events });
    try {
      if (window.navigator.sendBeacon
        && window.navigator.sendBeacon(ENDPOINT, new Blob([body], { type: 'application/json' }))) return;
    } catch (err) { /* 落到下一种方式 */ }
    try {
      if (window.fetch) {
        window.fetch(ENDPOINT, {
          method: 'POST',
          body: body,
          keepalive: true,
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' }
        })['catch'](function () {});
        return;
      }
    } catch (err2) { /* 落到 XHR */ }
    try {
      var xhr = new XMLHttpRequest();
      xhr.open('POST', ENDPOINT, true);
      xhr.setRequestHeader('Content-Type', 'application/json');
      xhr.send(body);
    } catch (err3) { /* 统计失败绝不影响页面 */ }
  }

  // ---------- 阅读深度与有效时长 ----------

  var pv = null;
  var depth = 0;
  var activeMs = 0;
  var lastInput = 0;
  var lastTick = 0;
  var ticker = null;
  var sentDepth = -1;
  var sentActive = -1;
  var articleBody = document.querySelector('.mca-body');

  function now() { return new Date().getTime(); }

  function measureDepth() {
    var seen;
    var vh = window.innerHeight || document.documentElement.clientHeight;
    if (isArticle && articleBody) {
      var rect = articleBody.getBoundingClientRect();
      seen = rect.height > 0 ? (vh - rect.top) / rect.height : 1;
    } else {
      var doc = document.documentElement;
      var scrolled = window.pageYOffset || doc.scrollTop || 0;
      seen = doc.scrollHeight > 0 ? (scrolled + vh) / doc.scrollHeight : 1;
    }
    var bucket = seen >= 0.98 ? 100 : Math.floor(Math.max(0, Math.min(1, seen)) * 4) * 25;
    if (bucket > depth) depth = bucket;
  }

  function tick() {
    var t = now();
    if (document.visibilityState === 'visible' && t - lastInput < IDLE_MS) {
      activeMs += Math.min(t - lastTick, TICK_MS * 2);
    }
    lastTick = t;
    measureDepth();
  }

  function onInput() { lastInput = now(); }

  function startView() {
    pv = newId();
    depth = 0;
    activeMs = 0;
    sentDepth = sentActive = -1;
    lastInput = lastTick = now();
    measureDepth();
    var view = base('view');
    view.ref = document.referrer || null;
    view.src = shareTag();
    send([view]);   // 单独立刻发：公开阅读数不能因为页面被直接关掉而丢
    if (!ticker) ticker = window.setInterval(tick, TICK_MS);
  }

  function flush() {
    if (!pv) return;
    tick();
    // 离开页面时 visibilitychange(hidden) 和 pagehide 往往前后脚触发，没变化就不重发
    if (!queue.length && depth === sentDepth && activeMs === sentActive) return;
    sentDepth = depth;
    sentActive = activeMs;
    var events = queue.splice(0, queue.length);
    // JueTrack.event() 只带了事件自己的字段；页面、浏览 ID、访客这些在发送时统一补上，
    // 否则服务端因为缺 pv 会把整条丢掉
    for (var q = 0; q < events.length; q += 1) {
      var common = base(events[q].type);
      for (var key in common) {
        if (Object.prototype.hasOwnProperty.call(common, key) && events[q][key] === undefined) {
          events[q][key] = common[key];
        }
      }
    }
    var read = base('read');
    read.value = depth;
    read.dur = activeMs;
    events.unshift(read);
    send(events);
  }
  api.flush = flush;

  function visibleNow() {
    return document.visibilityState === 'visible' && !document.prerendering;
  }

  var inputEvents = ['scroll', 'touchstart', 'keydown', 'mousedown', 'wheel'];
  for (var k = 0; k < inputEvents.length; k += 1) {
    window.addEventListener(inputEvents[k], onInput, { passive: true, capture: true });
  }

  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'hidden') {
      flush();
    } else if (!pv && visibleNow()) {
      startView();
    } else {
      lastInput = lastTick = now();
    }
  });
  document.addEventListener('prerenderingchange', function () {
    if (!pv && visibleNow()) startView();
  });
  window.addEventListener('pagehide', flush);
  window.addEventListener('pageshow', function (e) {
    if (e.persisted) startView();
  });

  if (visibleNow()) startView();
})(window, document);
